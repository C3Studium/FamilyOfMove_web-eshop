//! Vrácení peněz k jedné žádosti (`lib/claims/refund-action.ts`, `refundClaim`) — jedna
//! cesta pro „Vrátit peníze“ i „Schválit a vrátit peníze“ (`decide` s `refund_now`).
//!
//! Pořadí jako v TS: stopa do `refund_history` → peníze (ComGate po platbách se zbytkem
//! přes `refundPaymentWorkflow`, co karta nepokryje, ručně) → záznam na žádosti → zneplatnění
//! koupených poukazů → dobropis iDokladu za tuhle refundaci → protokol → JEDEN e-mail.
//!
//! Košík (`lines`) ocení `price_lines` (položka jen jednou přes všechny žádosti, poštovné
//! jednou, celkem ≤ zbývá). U zakázky strop zakázkového řádku (zaplaceno a nevráceno) a
//! vrácení zálohy (`scope: "deposit"`, zápis `deposit_refunded` na zakázku). Komponenty
//! balíčků (`type: "component"`, ceny z `claims::bundle`) a objednávka s víc zakázkami bez
//! `production_order_id` (strop ze součtu zakázek, záloha podle řádku žádosti) od `rs/feat-admin`.

use chrono::Utc;
use serde_json::{json, Map, Value};

use super::{
    admin::{self as adm, fmt, text},
    money::{self, captured_payments, payment_remaining, MoneyState},
    request,
};
use crate::{
    error::{ApiError, ApiResult},
    provoz::{
        customer_email::{self as ce, line_quantity_of, to_number},
        Ctx,
    },
    store::orders::claims::rules::{claim_line_items_of, item_title_of, per_unit_of, request_refunds, round2, s, truthy, MONEY_EPSILON},
};

const COMGATE: &str = "pp_comgate_comgate";
pub const REFUND_LINES_REQUIRED: &str = "Sestavte košík vrácení — vyberte položky, poštovné, nebo zadejte částku.";
pub const MANUAL_AMOUNT_LABEL: &str = "Částka zadaná ručně";
const SHIPPING_TITLE: &str = "Poštovné a balné";

/// Tělo `POST /admin/return-requests/:id/refund` (`RefundClaimBody`).
#[derive(Clone, Debug, Default)]
pub struct Body {
    pub amount: Option<f64>,
    pub note: Option<String>,
    pub skip_goods_check: bool,
    pub mark_resolved: bool,
    /// `Some(None)` = rozsah zadaný, ale neplatný.
    pub scope: Option<Option<String>>,
    pub items: Option<Vec<Value>>,
    pub lines: Option<Vec<Value>>,
    pub production_order_id: Option<String>,
}

impl Body {
    /// Tvar, který Rust umí; jinak `None` (→ Medusa).
    pub fn parse(b: &Map<String, Value>) -> Option<Body> {
        let mut out = Body::default();
        for (k, v) in b {
            match (k.as_str(), v) {
                (_, Value::Null) => {}
                ("amount", Value::Number(n)) => out.amount = n.as_f64(),
                ("note", Value::String(t)) => out.note = Some(t.clone()),
                ("note", _) => {}
                ("skip_goods_check", Value::Bool(x)) => out.skip_goods_check = *x,
                ("mark_resolved", Value::Bool(x)) => out.mark_resolved = *x,
                ("scope", Value::String(t)) => out.scope = Some(matches!(t.as_str(), "items" | "all" | "deposit").then(|| t.clone())),
                ("items", Value::Array(a)) if a.iter().all(Value::is_object) => out.items = Some(a.clone()),
                ("lines", Value::Array(a)) if a.iter().all(Value::is_object) => out.lines = Some(a.clone()),
                ("production_order_id", Value::String(p)) => out.production_order_id = Some(p.clone()),
                _ => return None,
            }
        }
        Some(out)
    }
}

/// Načtená objednávka pro refundaci (`loadOrderMoney`).
pub struct Loaded {
    pub order: Value,
    pub requests: Vec<Value>,
    pub state: MoneyState,
}

pub async fn load(ctx: &Ctx, order_id: &str) -> ApiResult<Option<Loaded>> {
    let Some(mut order) = crate::store::orders::claims::order::load(&ctx.db, order_id).await? else { return Ok(None) };
    // `shipping_total` (součet dopravy se slevami a daní) jako `query.graph`.
    let plan = crate::store::orders::model::plan(Some("id,shipping_total"), false).expect("plán objednávky");
    let base = sqlx::query(r#"select *, status::text as status from "order" where id = $1"#).bind(order_id).fetch_one(&ctx.db).await?;
    let built = crate::store::orders::model::build(&ctx.db, vec![crate::db::row_json(&base)], &plan).await?.pop().unwrap_or(Value::Null);
    order["shipping_total"] = built.get("shipping_total").cloned().unwrap_or(json!(0));
    let requests = money::order_requests(&ctx.db, order_id).await?;
    let state = money::money_state(&order, &requests);
    Ok(Some(Loaded { order, requests, state }))
}


/// Popisek řádku košíku při vrácení zálohy (`DEPOSIT_LINE_LABEL`).
pub const DEPOSIT_LINE_LABEL: &str = "Záloha zakázky";

// ── košík (refund-lines.ts, order-items.ts) ──────────────────────────────────────

pub(crate) struct Item {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) unit: f64,
    pub(crate) refunded_qty: f64,
    pub(crate) refundable_qty: f64,
    pub(crate) refundable_amount: f64,
    pub(crate) selected: f64,
    pub(crate) variant_id: Option<String>,
    pub(crate) packaging_for: Option<String>,
}

/// `refundedQuantitiesOf` — kusy položek vrácené přes všechny žádosti.
fn refunded_quantities(requests: &[Value]) -> std::collections::HashMap<String, f64> {
    let mut t = std::collections::HashMap::new();
    for r in requests {
        for e in request_refunds(r) {
            let lines = e.get("lines").and_then(Value::as_array).cloned().unwrap_or_default();
            if !lines.is_empty() {
                for l in lines.iter().filter(|l| s(l, "type") == Some("item")) {
                    if let Some(id) = s(l, "line_item_id") {
                        *t.entry(id.to_string()).or_insert(0.0) += to_number(l.get("quantity")).max(0.0);
                    }
                }
                continue;
            }
            for i in e.get("items").and_then(Value::as_array).into_iter().flatten() {
                if let Some(id) = s(i, "line_item_id") {
                    *t.entry(id.to_string()).or_insert(0.0) += to_number(i.get("quantity")).max(0.0);
                }
            }
        }
    }
    t
}

/// Čeká ještě běžná vybraná položka žádosti na vrácení peněz? (`cancelProductionForClaim`:
/// `!is_made_to_order && selected_in_claim > 0 && refundable_quantity > 0 && refundable_amount > ε`.)
pub fn regular_pending(order: &Value, requests: &[Value], request: &Value) -> bool {
    let items = build_items(order, requests, request, None);
    let mto = |id: &str| order.get("items").and_then(Value::as_array).into_iter().flatten().find(|i| s(i, "id") == Some(id)).is_some_and(|i| crate::store::orders::claims::rules::is_mto_item(Some(i)));
    items.iter().any(|i| !mto(&i.id) && i.selected > 0.0 && i.refundable_qty > 0.0 && i.refundable_amount > MONEY_EPSILON)
}

/// `buildClaimOrderItems` (bez zakázky — strop zaplaceného je jen u ní).
pub(crate) fn build_items(order: &Value, requests: &[Value], request: &Value, commission_paid: Option<f64>) -> Vec<Item> {
    // Strop zakázky se čerpá napříč zakázkovými řádky (zpravidla je jeden).
    let mut commission_left = commission_paid.map(|c| round2(c).max(0.0));
    let refunded = refunded_quantities(requests);
    let selected: Vec<(String, f64)> = claim_line_items_of(request.get("line_items")).iter().map(|l| (s(l, "line_item_id").unwrap_or("").to_string(), to_number(l.get("quantity")))).collect();
    order
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|i| s(i, "id").is_some_and(|x| !x.is_empty()))
        .map(|i| {
            let id = s(i, "id").unwrap_or("").to_string();
            let q = line_quantity_of(i);
            let unit = per_unit_of(i);
            let rq = q.min(refunded.get(&id).copied().unwrap_or(0.0));
            let left = (q - rq).max(0.0);
            let mut refundable_amount = round2(unit * left);
            if let Some(cl) = commission_left.as_mut().filter(|_| crate::store::orders::claims::rules::is_mto_item(Some(i))) {
                refundable_amount = round2(refundable_amount.min(*cl));
                *cl = round2((*cl - refundable_amount).max(0.0));
            }
            Item {
                title: item_title_of(i),
                unit,
                refunded_qty: rq,
                refundable_qty: left,
                refundable_amount,
                selected: selected.iter().find(|(x, _)| *x == id).map(|(_, q)| *q).unwrap_or(0.0),
                variant_id: s(i, "variant_id").map(String::from),
                packaging_for: ce::is_packaging_line(i).then(|| i.get("metadata").and_then(|m| m.get("packaging_variant_id")).map(crate::body::js_string).unwrap_or_default()).filter(|v| !v.is_empty()),
                id,
            }
        })
        .collect()
}

pub struct Shipping {
    pub total: f64,
    /// 0, nebo celé `total`, když už poštovné jednou odešlo.
    pub refunded: f64,
    pub refundable: f64,
    pub allowed: bool,
}

fn has_shipping(lines: Option<&Value>) -> bool {
    lines.and_then(Value::as_array).is_some_and(|a| a.iter().any(|l| s(l, "type") == Some("shipping")))
}

/// `shippingStateOf`.
pub(crate) fn shipping_state(order: &Value, requests: &[Value], allowed: bool) -> Shipping {
    let total = round2(to_number(order.get("shipping_total"))).max(0.0);
    let refunded = requests.iter().any(|r| request_refunds(r).iter().any(|e| has_shipping(e.get("lines")))) || money::refund_history_of(order).iter().any(|e| has_shipping(e.get("lines")));
    let refunded = if refunded { total } else { 0.0 };
    Shipping { total, refunded, refundable: if allowed { round2(total - refunded).max(0.0) } else { 0.0 }, allowed }
}

/// `allRemainingLines`.
fn all_remaining(items: &[(String, f64, f64)], shipping: &Shipping) -> Vec<Value> {
    let mut out: Vec<Value> = items.iter().filter(|(_, q, a)| *q > 0.0 && *a > MONEY_EPSILON).map(|(id, q, _)| json!({ "type": "item", "line_item_id": id, "quantity": crate::db::num_json(*q) })).collect();
    if shipping.refundable > MONEY_EPSILON {
        out.push(json!({ "type": "shipping" }));
    }
    out
}

/// `refundAllLines`.
pub(crate) fn refund_all_lines(items: &[Item], shipping: &Shipping, remaining: f64) -> Vec<Value> {
    let base: Vec<(String, f64, f64)> = items.iter().map(|i| (i.id.clone(), i.refundable_qty, i.refundable_amount)).collect();
    if !shipping.allowed {
        let claimed: Vec<&Item> = items.iter().filter(|i| i.selected > 0.0).collect();
        if claimed.is_empty() {
            return all_remaining(&base, shipping);
        }
        let mut by_variant: Vec<(String, f64)> = Vec::new();
        for i in &claimed {
            if let Some(v) = &i.variant_id {
                let q = i.refundable_qty.min(i.selected);
                match by_variant.iter_mut().find(|(x, _)| x == v) {
                    Some(e) => e.1 += q,
                    None => by_variant.push((v.clone(), q)),
                }
            }
        }
        let mut src: Vec<(String, f64, f64)> = claimed.iter().map(|i| (i.id.clone(), i.refundable_qty.min(i.selected), i.refundable_amount)).collect();
        for i in items {
            if let Some(pv) = &i.packaging_for {
                if let Some((_, q)) = by_variant.iter().find(|(v, _)| v == pv) {
                    src.push((i.id.clone(), i.refundable_qty.min(*q), i.refundable_amount));
                }
            }
        }
        return all_remaining(&src, shipping);
    }
    let lines = all_remaining(&base, shipping);
    if lines.is_empty() && remaining > MONEY_EPSILON {
        return vec![json!({ "type": "custom", "amount": crate::db::num_json(round2(remaining)), "label": "Zbývající částka" })];
    }
    lines
}

/// `legacyBodyToLines`.
fn legacy_lines(body: &Body) -> Option<Vec<Value>> {
    if let Some(l) = body.lines.as_ref().filter(|l| !l.is_empty()) {
        return Some(l.clone());
    }
    if let Some(i) = body.items.as_ref().filter(|i| !i.is_empty()) {
        return Some(i.iter().map(|e| json!({ "type": "item", "line_item_id": e.get("line_item_id").filter(|v| !v.is_null()).or(e.get("id")).cloned().unwrap_or(Value::Null), "quantity": e.get("quantity").cloned().unwrap_or(Value::Null) })).collect());
    }
    let a = body.amount.unwrap_or(0.0);
    (a > 0.0).then(|| vec![json!({ "type": "custom", "amount": crate::db::num_json(a), "label": MANUAL_AMOUNT_LABEL })])
}

fn num_v(x: f64) -> Value {
    crate::db::num_json(x)
}

/// `priceRefundLines` → (řádky, částka, seříznuto), nebo hláška.
pub(crate) fn price_lines(items: &[Item], comps: Option<&std::collections::HashMap<String, Vec<Value>>>, shipping: &Shipping, raw: &[Value], remaining: f64, clamp: bool, currency: &str) -> Result<(Vec<Value>, f64, bool), String> {
    if raw.is_empty() {
        return Err(REFUND_LINES_REQUIRED.into());
    }
    let mut sel: Vec<(String, f64)> = Vec::new();
    // (řádek, výrobek komponenty, kusy) — stejná komponenta se sčítá.
    let mut comp_sel: Vec<(String, String, f64)> = Vec::new();
    let mut shipping_count = 0;
    let mut custom: Vec<Value> = Vec::new();
    let mut invalid_item = false;
    for r in raw {
        match s(r, "type") {
            Some("component") => {
                let li = s(r, "line_item_id").unwrap_or("").to_string();
                let pid = s(r, "product_id").unwrap_or("").to_string();
                let q = to_number(r.get("quantity"));
                if li.is_empty() || pid.is_empty() {
                    return Err("Vybraná komponenta k tomuto balíčku nepatří.".into());
                }
                if q.fract() != 0.0 || q < 1.0 {
                    return Err("Počet kusů komponenty musí být celé číslo, aspoň 1.".into());
                }
                match comp_sel.iter_mut().find(|(a, b, _)| *a == li && *b == pid) {
                    Some(e) => e.2 += q,
                    None => comp_sel.push((li, pid, q)),
                }
            }
            Some("item") => {
                let id = s(r, "line_item_id").map(String::from).or_else(|| s(r, "id").map(String::from));
                let q = to_number(r.get("quantity"));
                match id {
                    Some(id) if !id.is_empty() => {
                        if q.fract() != 0.0 || q < 1.0 || !r.get("quantity").is_some_and(|v| v.is_number() || v.is_string()) {
                            invalid_item = true;
                        }
                        match sel.iter_mut().find(|(x, _)| *x == id) {
                            Some(e) => e.1 += q,
                            None => sel.push((id, q)),
                        }
                    }
                    _ => return Err("Některá z vybraných položek k této objednávce nepatří.".into()),
                }
            }
            Some("shipping") => shipping_count += 1,
            Some("custom") => {
                let a = round2(to_number(r.get("amount")));
                if a <= MONEY_EPSILON {
                    return Err("Ruční částka musí být kladné číslo.".into());
                }
                let label = s(r, "label").map(str::trim).filter(|l| !l.is_empty()).map(|l| l.chars().take(200).collect::<String>()).unwrap_or_else(|| "Vrácení".into());
                custom.push(json!({ "type": "custom", "title": label, "quantity": 1, "unit_total": num_v(a), "amount": num_v(a) }));
            }
            _ => return Err("Košík vrácení obsahuje neplatný řádek — očekává se položka, komponenta, poštovné, nebo částka.".into()),
        }
    }
    let mut priced: Vec<Value> = Vec::new();
    if !sel.is_empty() {
        // `validateRefundItems`.
        if invalid_item {
            return Err("Počet kusů k vrácení musí být celé číslo, aspoň 1.".into());
        }
        let mut amount = 0.0;
        for (id, q) in &sel {
            let Some(item) = items.iter().find(|i| &i.id == id) else {
                return Err("Některá z vybraných položek k této objednávce nepatří.".into());
            };
            if *q > item.refundable_qty {
                return Err(format!(
                    "U položky „{}“ lze vrátit nejvýš {} ks{}.",
                    item.title,
                    crate::body::js_string(&num_v(item.refundable_qty)),
                    if item.refunded_qty > 0.0 { format!(" ({} ks už vráceno)", crate::body::js_string(&num_v(item.refunded_qty))) } else { String::new() }
                ));
            }
            let part = round2((item.unit * q).min(item.refundable_amount));
            priced.push(json!({ "type": "item", "line_item_id": id, "quantity": num_v(*q), "title": item.title, "unit_total": num_v(item.unit), "amount": num_v(part) }));
            amount = round2(amount + part);
        }
        if amount <= MONEY_EPSILON {
            return Err("Za vybrané položky není co vrátit — mají nulovou cenu, nebo už jsou vrácené.".into());
        }
    }
    // 2) komponenty balíčku (§13.5): položka musí být balíček s rozpisem, komponenta jeho.
    for (li, pid, q) in &comp_sel {
        let Some(item) = items.iter().find(|i| &i.id == li) else {
            return Err("Některá z vybraných položek k této objednávce nepatří.".into());
        };
        let Some(list) = comps.and_then(|m| m.get(li)).filter(|l| !l.is_empty()) else {
            return Err("Vybraná položka není balíček — komponenty se vrací jen u balíčku.".into());
        };
        let Some(c) = list.iter().find(|c| s(c, "product_id") == Some(pid.as_str())) else {
            return Err("Vybraná komponenta k tomuto balíčku nepatří.".into());
        };
        let refundable = to_number(c.get("refundable_quantity"));
        let refunded = to_number(c.get("refunded_quantity"));
        if *q > refundable {
            return Err(format!(
                "U komponenty „{}“ balíčku „{}“ lze vrátit nejvýš {} ks{}.",
                s(c, "title").unwrap_or(""),
                item.title,
                crate::body::js_string(&num_v(refundable)),
                if refunded > 0.0 { format!(" ({} ks už vráceno)", crate::body::js_string(&num_v(refunded))) } else { String::new() }
            ));
        }
        let share = to_number(c.get("unit_share"));
        priced.push(json!({
            "type": "component", "line_item_id": li, "product_id": pid, "variant_id": c.get("variant_id").cloned().unwrap_or(Value::Null),
            "quantity": num_v(*q), "title": c.get("title").cloned().unwrap_or(Value::Null), "unit_total": num_v(share), "amount": num_v(round2(share * q)),
        }));
    }
    if shipping_count > 1 {
        return Err("Poštovné se vrací jednou — v košíku je dvakrát.".into());
    }
    if shipping_count == 1 {
        if !shipping.allowed {
            return Err("U reklamace se vrací jen cena výrobků, poštovné ne. Náklady na zaslání zpět můžete přidat jako ruční částku.".into());
        }
        if shipping.total <= MONEY_EPSILON {
            return Err("Objednávka nemá poštovné, které by šlo vrátit.".into());
        }
        if shipping.refundable <= MONEY_EPSILON {
            return Err("Poštovné už bylo vráceno v dřívější refundaci.".into());
        }
        priced.push(json!({ "type": "shipping", "quantity": 1, "title": SHIPPING_TITLE, "unit_total": num_v(shipping.refundable), "amount": num_v(shipping.refundable) }));
    }
    priced.extend(custom);
    let total = round2(priced.iter().map(|l| to_number(l.get("amount"))).sum());
    if total <= MONEY_EPSILON {
        return Err("Za vybrané řádky není co vrátit — mají nulovou cenu, nebo už jsou vrácené.".into());
    }
    let remaining = round2(remaining).max(0.0);
    if total <= remaining + MONEY_EPSILON {
        return Ok((priced, total, false));
    }
    if !clamp {
        return Err(format!("Košík vrácení ({}) přesahuje zbývající {} — uberte řádky, nebo zadejte nižší částku.", fmt(total, currency), fmt(remaining, currency)));
    }
    let (l, a) = clamp_lines(&priced, remaining);
    Ok((l, a, true))
}

/// `clampLinesToRemaining`.
pub fn clamp_lines(lines: &[Value], remaining: f64) -> (Vec<Value>, f64) {
    let mut kept = Vec::new();
    let mut budget = round2(remaining).max(0.0);
    for l in lines {
        if budget <= MONEY_EPSILON {
            break;
        }
        let a = to_number(l.get("amount"));
        if a <= budget + MONEY_EPSILON {
            kept.push(l.clone());
            budget = round2(budget - a);
            continue;
        }
        let mut x = l.clone();
        x["amount"] = num_v(budget);
        kept.push(x);
        budget = 0.0;
    }
    let total = round2(kept.iter().map(|l| to_number(l.get("amount"))).sum());
    (kept, total)
}

/// `itemsMirrorOf`.
fn items_mirror(lines: &[Value]) -> Vec<Value> {
    lines
        .iter()
        .filter(|l| s(l, "type") == Some("item") && s(l, "line_item_id").is_some())
        .map(|l| json!({ "line_item_id": l["line_item_id"], "quantity": l.get("quantity").cloned().unwrap_or(json!(0)), "title": l.get("title").cloned().unwrap_or(Value::Null), "unit_total": l.get("unit_total").cloned().unwrap_or(json!(0)), "amount": l["amount"] }))
        .collect()
}

/// `lineItemsTotal`.
fn line_items_total(v: Option<&Value>) -> f64 {
    round2(claim_line_items_of(v).iter().map(|i| to_number(i.get("total"))).sum())
}

// ── potvrzení ComGate (comgate-confirmation.ts) ─────────────────────────────────

fn comgate_confirmation(datas: &[Option<Value>], now: &str) -> Map<String, Value> {
    let txt = |v: Option<&Value>| v.and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).map(String::from);
    let truthy_s = |v: &Value| v == &json!(true) || ["1", "true", "yes", "on"].contains(&crate::body::js_string(v).trim().to_lowercase().as_str());
    let (mut refs, mut at, mut test, mut refunded, mut saw, mut status): (Vec<String>, Option<String>, Option<bool>, f64, bool, Option<String>) = (vec![], None, None, 0.0, false, None);
    for d in datas.iter().flatten() {
        if let Some(r) = txt(d.get("lastRefundIdempotencyKey")) {
            if !refs.contains(&r) {
                refs.push(r);
            }
        }
        if let Some(a) = txt(d.get("lastRefundRequestedAt")) {
            if at.as_ref().is_none_or(|x| &a > x) {
                at = Some(a);
            }
        }
        if let Some(t) = d.get("test") {
            test = Some(truthy_s(t) || test == Some(true));
        }
        if let Some(m) = d.get("refundedAmountMinor") {
            let n = match m {
                Value::Number(n) => n.as_f64(),
                Value::String(x) => x.trim().parse::<f64>().ok().or(if x.trim().is_empty() { Some(0.0) } else { None }),
                Value::Null => Some(0.0),
                Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
                _ => None,
            };
            if let Some(n) = n.filter(|n| n.is_finite() && *n >= 0.0) {
                refunded += n / 100.0;
                saw = true;
            }
        }
        status = txt(d.get("providerStatus")).or(txt(d.get("provider_status"))).or(status);
    }
    let mut m = Map::new();
    m.insert("provider".into(), json!("comgate"));
    m.insert("provider_ref".into(), if refs.is_empty() { Value::Null } else { json!(refs.join(", ")) });
    m.insert("provider_confirmed_at".into(), json!(at.unwrap_or_else(|| now.to_string())));
    m.insert("provider_test".into(), test.map(Value::Bool).unwrap_or(Value::Null));
    m.insert("provider_refunded_total".into(), if saw { num_v((refunded * 100.0).round() / 100.0) } else { Value::Null });
    m.insert("provider_status".into(), status.map(Value::from).unwrap_or(Value::Null));
    m
}

fn manual_confirmation(now: &str) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("provider".into(), json!("manual"));
    m.insert("provider_ref".into(), Value::Null);
    m.insert("provider_confirmed_at".into(), json!(now));
    m.insert("provider_test".into(), Value::Null);
    m.insert("provider_refunded_total".into(), Value::Null);
    m.insert("provider_status".into(), Value::Null);
    m
}

/// `manualTransferText`.
fn manual_transfer_text(account: Option<&Value>, display: &str) -> String {
    match crate::store::orders::claims::rules::stored_refund_account(account) {
        Some(d) => format!("pošlete převodem na účet {d} (VS {display})."),
        None => "pošlete převodem — zákazník číslo účtu nevyplnil: doplňte ho u žádosti (pole „Účet pro vrácení“), nebo si ho vyžádejte e-mailem.".into(),
    }
}

async fn write_history(ctx: &Ctx, order_id: &str, f: impl FnOnce(Vec<Value>) -> Vec<Value>) -> ApiResult<()> {
    let fresh: Option<Value> = sqlx::query_scalar(r#"select metadata from "order" where id = $1"#).bind(order_id).fetch_one(&ctx.db).await?;
    let hist = fresh.as_ref().and_then(|m| m.get("refund_history")).and_then(Value::as_array).cloned().unwrap_or_default();
    sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('refund_history', $2::jsonb), updated_at = now() where id = $1"#)
        .bind(order_id)
        .bind(Value::Array(f(hist)))
        .execute(&ctx.db)
        .await?;
    Ok(())
}

/// Možnosti volajícího (`RefundClaimOptions`).
#[derive(Clone, Copy)]
pub struct Opts {
    pub send_email: bool,
}

/// `refundClaim` → tělo odpovědi (`RefundClaimResult`).
pub async fn refund_claim(ctx: &Ctx, request_id: &str, body: &Body, opts: Opts) -> ApiResult<Value> {
    let r = request::retrieve(&ctx.db, request_id).await?;
    let order_id = s(&r, "order_id").unwrap_or("").to_string();
    let Some(Loaded { order, requests, state }) = load(ctx, &order_id).await? else {
        return Err(ApiError::NotFound("Objednávka k této žádosti nebyla nalezena.".into()));
    };
    let currency = s(&order, "currency_code").unwrap_or("czk").to_string();
    let display = crate::body::js_string(order.get("display_id").unwrap_or(&Value::Null));
    let kind = s(&r, "kind").map(String::from);
    let status = s(&r, "status").unwrap_or("").to_string();

    let never_shipped = !crate::store::orders::claims::rules::goods_shipped(&order);
    // `canRefund`.
    let refuse = |m: &str| Err(ApiError::NotAllowed(m.into()));
    if request::is_final(Some(&status)) {
        return refuse("Žádost je už uzavřená — peníze se u ní nevracejí.");
    }
    if status == "pending" {
        return refuse("Žádost napřed schvalte (nebo zamítněte) — peníze se vrací až po rozhodnutí.");
    }
    if status != "approved" && status != "received" {
        return refuse("Žádost není ve stavu, kdy jde vracet peníze.");
    }
    let withdrawal = matches!(kind.as_deref(), Some("odstoupeni" | "vraceni"));
    if withdrawal {
        if status == "approved" && !body.skip_goods_check && !never_shipped {
            return refuse("Zboží se ještě nevrátilo. Peníze smí počkat na zboží zpět (§ 1832/4) — označte „Zboží přijato“, nebo vědomě zvolte vrácení bez čekání (např. zboží nikdy neodešlo).");
        }
    } else if status == "approved" && !matches!(s(&r, "resolution"), Some("refund" | "discount")) {
        return refuse("U opravy nebo výměny se peníze nevrací — nejdřív označte „Zboží přijato“, pokud se nakonec vrací částka (např. oprava nejde).");
    }
    if body.scope == Some(None) {
        return Err(ApiError::Invalid("Neplatný rozsah refundace — očekává se „items“, „all“, nebo „deposit“.".into()));
    }
    let scope = body.scope.clone().flatten();
    let explicit = body.amount.filter(|a| *a > 0.0);

    // Zakázka: strop zakázkového řádku (u víc zakázek součet) a záloha — ta chce jednu
    // konkrétní: z těla, nebo podle řádku vybraného v žádosti (`loadClaimProduction`).
    let production = match super::production::load_claim(&ctx.db, &order_id, body.production_order_id.as_deref()).await? {
        Some((agg, true, all)) if scope.as_deref() == Some("deposit") => match super::production::commission_from_request_lines(&r, &all) {
            Some(id) => all.into_iter().find(|l| s(&l.po, "id") == Some(id.as_str())),
            None => return Err(ApiError::Invalid("Objednávka má víc zakázek — pro vrácení zálohy uveďte production_order_id.".into())),
        }
        .or(Some(agg)),
        Some((p, _, _)) => Some(p),
        None => None,
    };
    let items = build_items(&order, &requests, &r, production.as_ref().map(|p| super::production::paid_remaining(&p.block)));
    let shipping = shipping_state(&order, &requests, withdrawal);
    let deposit_lines = if scope.as_deref() == Some("deposit") {
        let Some(p) = &production else { return refuse("Objednávka nemá zakázku — záloha se vrací jen u zakázkové výroby.") };
        let left = super::production::deposit_refundable(&p.block);
        if left <= MONEY_EPSILON {
            let paid = to_number(p.block.get("deposit_paid"));
            return Err(ApiError::Invalid(if paid > MONEY_EPSILON { format!("Záloha {} už je vrácená.", fmt(paid, &currency)) } else { "U zakázky nebyla zaplacena žádná záloha — není co vracet.".into() }));
        }
        // `clampRefundAmount(depositLeft, remaining)`.
        let (amount, clamped) = if state.remaining <= MONEY_EPSILON {
            (0.0, false)
        } else if left > state.remaining + MONEY_EPSILON {
            (round2(state.remaining), true)
        } else {
            (round2(left), false)
        };
        Some((vec![json!({ "type": "custom", "title": DEPOSIT_LINE_LABEL, "quantity": 1, "unit_total": num_v(amount), "amount": num_v(amount) })], amount, clamped))
    } else {
        None
    };
    let (raw, clamp) = if deposit_lines.is_some() {
        (Some(vec![json!({})]), false)
    } else if scope.as_deref() == Some("all") {
        let raw = match explicit {
            Some(a) => vec![json!({ "type": "custom", "amount": num_v(a), "label": MANUAL_AMOUNT_LABEL })],
            None => refund_all_lines(&items, &shipping, state.remaining),
        };
        if raw.is_empty() && !shipping.allowed {
            return refuse("Za reklamované výrobky už je všechno vrácené. Poštovné se u reklamace nevrací; jinou částku vraťte v košíku.");
        }
        (Some(raw), true)
    } else {
        (legacy_lines(body), false)
    };
    let Some(raw) = raw.filter(|r| !r.is_empty()) else {
        return Err(ApiError::Invalid(REFUND_LINES_REQUIRED.into()));
    };
    // Komponenty balíčku (§13.5) se dohledávají jen když je košík chce.
    let comps = if raw.iter().any(|l| s(l, "type") == Some("component")) {
        let src_items: Vec<&Value> = order.get("items").and_then(Value::as_array).into_iter().flatten().filter(|i| s(i, "id").is_some_and(|x| !x.is_empty())).collect();
        let mut detail: Vec<Value> = items
            .iter()
            .zip(src_items.iter())
            .map(|(it, src)| {
                json!({
                    "line_item_id": it.id,
                    "product_id": s(src, "product_id").filter(|p| !p.is_empty()),
                    "is_bundle": truthy(src.get("product").and_then(|p| p.get("metadata")).and_then(|m| m.get("is_bundle"))),
                    "unit_total": num_v(it.unit),
                    "refundable_quantity": num_v(it.refundable_qty),
                })
            })
            .collect();
        let region: Option<String> = sqlx::query_scalar(r#"select region_id from "order" where id = $1"#).bind(&order_id).fetch_optional(&ctx.db).await?.flatten();
        let src = super::bundle::sources(&ctx.db, region.as_deref(), &currency, &detail).await;
        super::bundle::attach(&mut detail, &src, &requests);
        Some(detail.into_iter().filter_map(|d| Some((s(&d, "line_item_id")?.to_string(), d.get("components")?.as_array()?.clone()))).collect::<std::collections::HashMap<String, Vec<Value>>>())
    } else {
        None
    };
    let (lines, amount, clamped) = match deposit_lines {
        Some(d) => d,
        None => price_lines(&items, comps.as_ref(), &shipping, &raw, state.remaining, clamp, &currency).map_err(ApiError::Invalid)?,
    };
    if amount <= MONEY_EPSILON {
        return Err(ApiError::Invalid(format!(
            "Není co vrátit — zachyceno {}, vráceno {}. Je-li žádost hotová, použijte „Vyřízeno\".",
            fmt(state.captured, &currency),
            fmt(state.refunded, &currency)
        )));
    }
    let existing = request_refunds(&r);
    if kind.as_deref() == Some("uprava") {
        let expected = line_items_total(r.get("line_items"));
        let here = round2(r.get("refunds").and_then(Value::as_array).map(|a| a.iter().map(|e| to_number(e.get("amount"))).sum()).unwrap_or(0.0));
        if matches!(scope.as_deref(), Some("all" | "deposit")) {
            return refuse(&format!("U rozdílu z úpravy se vrací jen rozdíl {} — zadejte ho v košíku jako částku.", fmt(expected, &currency)));
        }
        if round2(here + amount) > expected + MONEY_EPSILON {
            return refuse(&format!(
                "Rozdíl z úpravy je {}{} — víc přes tuto žádost vrátit nejde.",
                fmt(expected, &currency),
                if here > MONEY_EPSILON { format!(", vráceno už {}", fmt(here, &currency)) } else { String::new() }
            ));
        }
    }
    let mirror = items_mirror(&lines);
    let refund_items = (!mirror.is_empty()).then(|| Value::Array(mirror.clone())).unwrap_or(Value::Null);

    let user_note = body.note.as_deref().map(str::trim).filter(|n| !n.is_empty()).map(String::from);
    let skipped_goods = body.skip_goods_check && status == "approved" && withdrawal;
    let note_parts: Vec<String> = [
        user_note.clone(),
        (scope.as_deref() == Some("deposit")).then(|| "vrácena záloha zakázky".into()),
        (scope.as_deref() == Some("all")).then(|| if shipping.allowed { "celá objednávka".into() } else { "reklamované výrobky".into() }),
        skipped_goods.then(|| "vráceno bez čekání na zboží".into()),
        (never_shipped && status == "approved").then(|| "zboží neodešlo".into()),
    ]
    .into_iter()
    .flatten()
    .collect();
    let note = (!note_parts.is_empty()).then(|| note_parts.join(" — "));

    let now = Utc::now();
    let now_iso = crate::db::iso(now);
    let refund_id = format!("{request_id}:{}", existing.len() + 1);
    let cards: Vec<Value> = captured_payments(&order).into_iter().filter(|p| s(p, "provider_id") == Some(COMGATE) && payment_remaining(p) > MONEY_EPSILON).cloned().collect();
    let method = if cards.is_empty() { "manual" } else { "comgate" };
    let mut history = Map::new();
    history.insert("amount".into(), num_v(amount));
    history.insert("currency_code".into(), json!(currency));
    history.insert("reason".into(), json!(format!("return:{}", kind.as_deref().unwrap_or("vraceni"))));
    history.insert("method".into(), json!(method));
    history.insert("refunded_at".into(), json!(now_iso));
    history.insert("return_request_id".into(), json!(request_id));
    history.insert("refund_id".into(), json!(refund_id));
    if let Some(n) = &note {
        history.insert("note".into(), json!(n));
    }
    if let Some(sc) = &scope {
        history.insert("scope".into(), json!(sc));
    }
    if !mirror.is_empty() {
        history.insert("items".into(), Value::Array(mirror.clone()));
    }
    history.insert("lines".into(), Value::Array(lines.clone()));
    let history = Value::Object(history);
    let same = |e: &Value| s(e, "return_request_id") == Some(request_id) && s(e, "refunded_at") == Some(now_iso.as_str());

    // 1) stopa napřed …
    {
        let h = history.clone();
        write_history(ctx, &order_id, move |mut v| {
            v.push(h);
            v
        })
        .await?;
    }
    // 2) … pak peníze.
    let mut left = amount;
    let mut by_card = 0.0;
    let mut touched: Vec<Option<Value>> = Vec::new();
    let mut refunded_payments: Vec<String> = Vec::new();
    let mut failure: Option<ApiError> = None;
    for p in &cards {
        if left <= MONEY_EPSILON {
            break;
        }
        let part = round2(left.min(payment_remaining(p)));
        if part <= MONEY_EPSILON {
            continue;
        }
        let pid = s(p, "id").unwrap_or("").to_string();
        let input = crate::checkout::refunds::Input {
            payment_id: pid.clone(),
            amount: crate::cart::bn::Bn::parse(&crate::body::js_string(&num_v(part))),
            refund_reason_id: None,
            note: Some(user_note.clone().unwrap_or_else(|| format!("Vrácení k žádosti ({}) — objednávka #{display} [{refund_id}]", adm::kind_label(kind.as_deref())))),
            created_by: None,
        };
        match crate::checkout::refunds::refund_workflow(ctx, input).await {
            Ok(_) => {
                by_card = round2(by_card + part);
                left = round2(left - part);
                refunded_payments.push(pid.clone());
                let data: Option<Value> = sqlx::query_scalar("select data from payment where id = $1").bind(&pid).fetch_optional(&ctx.db).await.ok().flatten().flatten();
                touched.push(data.filter(Value::is_object));
            }
            Err(e) => {
                failure = Some(e);
                break;
            }
        }
    }
    for pid in &refunded_payments {
        let (c2, p2) = (ctx.clone(), pid.clone());
        tokio::spawn(async move { crate::checkout::refunds::after_payment_refunded(&c2, &p2).await });
    }
    if let Some(e) = failure {
        let lines_c = lines.clone();
        let _ = write_history(ctx, &order_id, |v| {
            if by_card > MONEY_EPSILON {
                v.into_iter()
                    .map(|mut e| {
                        if same(&e) {
                            let (pl, _) = clamp_lines(&lines_c, by_card);
                            e["amount"] = num_v(by_card);
                            e["lines"] = Value::Array(pl);
                        }
                        e
                    })
                    .collect()
            } else {
                v.into_iter().filter(|e| !same(e)).collect()
            }
        })
        .await;
        if by_card > MONEY_EPSILON {
            let (pl, _) = clamp_lines(&lines, by_card);
            let mut entry = Map::new();
            entry.insert("id".into(), json!(refund_id));
            entry.insert("amount".into(), num_v(by_card));
            entry.insert("method".into(), json!("comgate"));
            entry.insert("at".into(), json!(now_iso));
            entry.insert("note".into(), json!(note));
            entry.insert("scope".into(), json!(scope));
            entry.insert("items".into(), Value::Array(items_mirror(&pl)));
            entry.insert("lines".into(), Value::Array(pl));
            entry.extend(comgate_confirmation(&touched, &now_iso));
            let prev = adm::refunds_sum(&existing);
            let all: Vec<Value> = existing.clone().into_iter().chain([Value::Object(entry)]).collect();
            let mut p = Map::new();
            p.insert("refunds".into(), Value::Array(all));
            p.insert("refund_amount".into(), num_v(round2(prev + by_card)));
            p.insert("refund_method".into(), json!("comgate"));
            p.insert("refunded_at".into(), json!(now_iso));
            let _ = request::update(&ctx.db, request_id, p).await;
        }
        // Medusa: workflow vyhodí chybu poskytovatele jako prostý objekt (ne `Error`), takže
        // `String(error)` dá „[object Object]“ — kopírováno (jen text hlášky majitelce).
        // Chyba validace workflow (`MedusaError`) svůj text má.
        let detail = match &e {
            ApiError::Invalid(m) | ApiError::NotAllowed(m) | ApiError::NotFound(m) => m.clone(),
            _ => "[object Object]".to_string(),
        };
        return Err(ApiError::Json(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "type": "unexpected_state", "message": format!("ComGate refundaci odmítl{}: {detail}", if by_card > MONEY_EPSILON { format!(" po {} z {}", fmt(by_card, &currency), fmt(amount, &currency)) } else { String::new() }) }),
        ));
    }
    let manual_part = if method == "comgate" { left } else { amount };
    let confirmation = if method == "comgate" { comgate_confirmation(&touched, &now_iso) } else { manual_confirmation(&now_iso) };

    // 3) žádost.
    let mut entry = Map::new();
    entry.insert("id".into(), json!(refund_id));
    entry.insert("amount".into(), num_v(amount));
    entry.insert("method".into(), json!(method));
    entry.insert("at".into(), json!(now_iso));
    entry.insert("note".into(), json!(note));
    entry.insert("scope".into(), json!(scope));
    entry.insert("items".into(), refund_items.clone());
    entry.insert("lines".into(), Value::Array(lines.clone()));
    entry.extend(confirmation.clone());
    entry.insert("credit_note".into(), Value::Null);
    let mut refunds: Vec<Value> = existing.clone();
    refunds.push(Value::Object(entry));
    let refunded_sum = adm::refunds_sum(&refunds);
    let remaining_after = round2(state.remaining - amount).max(0.0);
    // 3b) záloha zakázky: kolik ze zálohy se vrátilo (krok „Záloha vrácena“, podmínka „Zrušit zakázku“).
    let mut deposit_note = String::new();
    if let (Some("deposit"), Some(p)) = (scope.as_deref(), &production) {
        let refunded_deposit = round2(to_number(p.block.get("deposit_refunded")) + amount);
        let paid = to_number(p.block.get("deposit_paid"));
        let saved = sqlx::query(
            "update production_order set deposit_refunded = $2, raw_deposit_refunded = jsonb_build_object('value', $3::text, 'precision', 20), deposit_refunded_at = $4, updated_at = now() where id = $1",
        )
        .bind(s(&p.po, "id").unwrap_or(""))
        .bind(rust_decimal::Decimal::try_from(refunded_deposit).unwrap_or_default())
        .bind(crate::body::js_string(&num_v(refunded_deposit)))
        .bind(now)
        .execute(&ctx.db)
        .await;
        deposit_note = match saved {
            Ok(_) if refunded_deposit >= paid - MONEY_EPSILON => " Záloha zakázky je vrácená celá.".into(),
            Ok(_) => format!(" Ze zálohy zakázky vráceno {} z {}.", fmt(refunded_deposit, &currency), fmt(paid, &currency)),
            Err(e) => format!(" Vrácenou zálohu se nepodařilo zapsat k zakázce ({e})."),
        };
    }
    let edit_settled = kind.as_deref() == Some("uprava") && refunded_sum >= line_items_total(r.get("line_items")) - MONEY_EPSILON;
    let claim_settled = scope.as_deref() == Some("all") && !shipping.allowed && !clamped && explicit.is_none();
    let resolve_now = remaining_after <= MONEY_EPSILON || edit_settled || claim_settled || body.mark_resolved;
    let mut patch = Map::new();
    patch.insert("refunds".into(), Value::Array(refunds.clone()));
    patch.insert("refund_amount".into(), num_v(refunded_sum));
    patch.insert("refund_method".into(), json!(method));
    patch.insert("refunded_at".into(), json!(now_iso));
    if resolve_now {
        patch.insert("status".into(), json!("resolved"));
        patch.insert("resolved_at".into(), json!(now_iso));
        patch.insert("resolution_note".into(), json!(user_note.clone().or_else(|| text(&r, "resolution_note"))));
        patch.insert("resolution".into(), json!(text(&r, "resolution").unwrap_or_else(|| "refund".into())));
    }
    let mut updated = request::update(&ctx.db, request_id, patch).await?;

    // 3b) koupené poukazy, za které odcházejí peníze.
    if let Err(e) = super::vouchers::void_for_order_refund(ctx, &order_id, &lines, &format!("Peníze vráceny k žádosti ({}) — objednávka #{display}", adm::kind_label(kind.as_deref()))).await {
        tracing::error!("[poukazy] Zneplatnění poukazů po vrácení peněz (objednávka {order_id}) selhalo: {e}");
    }

    // 4) dobropis za tuhle refundaci.
    let credit = crate::checkout::invoice::issue_credit_note_for_refund_at(ctx, &order_id, &refund_id, amount, &lines, adm::kind_label(kind.as_deref()), Some(to_number(order.get("total")))).await;
    let credit = json!({
        "status": credit["status"],
        "number": credit.get("number").cloned().unwrap_or(Value::Null),
        "pdf_url": credit.get("pdf_url").cloned().unwrap_or(Value::Null),
        "reason": credit.get("reason").cloned().unwrap_or(Value::Null),
    });
    {
        let with: Vec<Value> = refunds
            .iter()
            .map(|e| {
                let mut e = e.clone();
                if s(&e, "id") == Some(refund_id.as_str()) {
                    e["credit_note"] = credit.clone();
                }
                e
            })
            .collect();
        let mut p = Map::new();
        p.insert("refunds".into(), Value::Array(with));
        if let Ok(u) = request::update(&ctx.db, request_id, p).await {
            updated = u;
        }
    }

    // 5) protokol.
    let protocol_url = adm::regenerate_protocol(
        ctx,
        &updated,
        adm::Regen {
            outcome: adm::decision_outcome(&updated),
            note: text(&updated, "resolution_note").or_else(|| text(&r, "decision_note")),
            decided_at: now,
            confirmation: resolve_now,
            refunds: adm::protocol_refunds_of(&updated, &currency),
        },
    )
    .await;

    // 6) JEDEN e-mail.
    if !opts.send_email {
    } else if resolve_now {
        adm::send_resolved_email(ctx, &updated, protocol_url.as_deref(), &currency, text(&updated, "resolution_note").as_deref(), Some(&credit)).await;
    } else {
        // Jazyk objednávky + přeložené názvy řádků (`email-copy.ts`); česky beze změny.
        let ec = super::copy::load(ctx, Some(&order_id)).await;
        let locale = ec.locale;
        let mut data = adm::claim_email_base(ctx, &updated, protocol_url.as_deref(), &ec);
        data.insert("refundAmount".into(), json!(if ec.cs() { fmt(amount, &currency) } else { super::copy::email_money(amount, &currency, locale) }));
        data.insert("refundReason".into(), json!(super::copy::claim_kind_text(kind.as_deref(), locale)));
        data.insert("refundMethod".into(), json!(super::copy::refund_method_label_in(Some(method), r.get("refund_account"), locale)));
        if let Some(l) = super::copy::refund_lines_text_in(&lines, &currency, &ec) {
            data.insert("refundLines".into(), json!(l));
        }
        let paid_for = if ec.cs() {
            refund_email_line_items(&order, &lines, &currency, "cs")
        } else {
            // Řádky načtené s kontextem e-mailu (bez nich řádky objednávky z refundace).
            let src = if ec.items.is_empty() { order.clone() } else { json!({ "items": ec.items }) };
            refund_email_line_items(&src, &lines, &currency, locale)
        };
        data.insert("paidFor".into(), Value::Array(paid_for));
        data.extend(adm::credit_note_email_data(&refunds, Some(&credit), locale));
        let link = ce::order_link(ctx, &order_id);
        if !link.is_empty() {
            data.insert("orderLink".into(), json!(link));
        }
        let _ = ce::send_customer_email(
            ctx,
            ce::CustomerEmail {
                template: "order-refunded".into(),
                to: s(&r, "email").map(String::from),
                key: format!("return-refund:{request_id}:{}", refunds.len()),
                data,
                order_id: Some(order_id.clone()),
                locale: Some(locale),
            },
        )
        .await
        .map_err(|e| tracing::warn!("[emails] order-refunded {request_id}: {e:#}"));
    }

    // hláška pro majitelku.
    let pieces: f64 = lines.iter().filter(|l| matches!(s(l, "type"), Some("item" | "component"))).map(|l| to_number(l.get("quantity"))).sum();
    let scope_label = match scope.as_deref() {
        Some("deposit") => " (záloha zakázky)".to_string(),
        Some("all") => if shipping.allowed { " (celá objednávka)".into() } else { " (reklamované výrobky)".into() },
        _ if pieces > 0.0 => format!(" ({} ks, {} {} košíku)", crate::body::js_string(&num_v(pieces)), lines.len(), if lines.len() == 1 { "řádek" } else { "řádky" }),
        _ => String::new(),
    };
    let provider_text = (method == "comgate").then(|| {
        let mut parts = Vec::new();
        if let Some(r) = confirmation.get("provider_ref").and_then(Value::as_str) {
            parts.push(format!("ref {r}"));
        }
        if confirmation.get("provider_test") == Some(&json!(true)) {
            parts.push("test".into());
        }
        format!("ComGate přijal{}", if parts.is_empty() { String::new() } else { format!(" ({})", parts.join(", ")) })
    });
    let transfer = manual_transfer_text(r.get("refund_account"), &display);
    let base = if method == "comgate" {
        format!(
            "Vráceno {}{scope_label} na kartu přes ComGate{}.{}",
            fmt(amount - manual_part, &currency),
            provider_text.map(|t| format!(" — {t}")).unwrap_or_default(),
            if manual_part > MONEY_EPSILON { format!(" Zbývajících {} karta nepokryla — {transfer}", fmt(manual_part, &currency)) } else { String::new() }
        )
    } else {
        format!("Zaznamenáno {}{scope_label} — objednávka nebyla placená kartou, peníze teď {transfer}", fmt(amount, &currency))
    };
    let clamp_msg = if clamped { format!(" Částka seříznuta na zbývajících {}.", fmt(amount, &currency)) } else { String::new() };
    let credit_msg = match s(&credit, "status") {
        Some("issued") => format!(" Dobropis {} vystaven.", s(&credit, "number").unwrap_or("")),
        Some("exists") => " Dobropis už byl vystaven.".into(),
        Some("skipped") => format!(" Dobropis: {}", s(&credit, "reason").unwrap_or("přeskočen")),
        _ => format!(" Dobropis se nepodařilo vystavit ({}) — vystavte ho v iDokladu ručně.", s(&credit, "reason").unwrap_or("neznámá chyba")),
    };
    let close = if resolve_now { " Žádost je vyřízená, zákazník dostal potvrzení.".to_string() } else { format!(" Zbývá {}.", fmt(remaining_after, &currency)) };
    let mut rr = updated.clone();
    if let Some(u) = &protocol_url {
        rr["protocol_url"] = json!(u);
    }
    Ok(json!({
        "refunded": true,
        "refund_id": refund_id,
        "method": method,
        "amount": num_v(amount),
        "remaining": num_v(remaining_after),
        "status": updated.get("status").cloned().unwrap_or(Value::Null),
        "credit_note": credit,
        "provider": Value::Object(confirmation),
        "return_request": rr,
        "message": format!("{base}{clamp_msg}{deposit_note}{credit_msg}{close}"),
        "scope": scope,
        "items": refund_items,
        "lines": lines,
    }))
}

/// `refundEmailLineItems(order, lines, currency, locale)` — v cizím jazyce u zboží překlad
/// výrobku, servisní řádky přes známé názvy, výchozí české provedení se vynechá.
pub fn refund_email_line_items(order: &Value, lines: &[Value], currency: &str, locale: &str) -> Vec<Value> {
    let items = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let czech_locale = locale == "cs";
    let default_variant = regex::Regex::new(r"(?i)^(standardní|standard|výchozí)$").expect("regex");
    lines
        .iter()
        .filter(|l| truthy(l.get("title")) || truthy(l.get("line_item_id")))
        .map(|l| {
            let goods = matches!(s(l, "type"), Some("item" | "component"));
            let item = s(l, "line_item_id").and_then(|id| items.iter().find(|i| s(i, "id") == Some(id)));
            let amount = to_number(l.get("amount"));
            let czech = s(l, "title").map(str::trim).filter(|t| !t.is_empty()).map(String::from).or_else(|| item.and_then(|i| s(i, "product_title").or(s(i, "title"))).map(|t| t.trim().to_string())).unwrap_or_default();
            let variant = item.and_then(|i| s(i, "variant_title")).map(str::trim).unwrap_or("");
            let q = to_number(l.get("quantity"));
            let mut m = Map::new();
            let title = if czech_locale {
                if czech.is_empty() { "Položka".to_string() } else { czech }
            } else {
                match item.filter(|_| goods) {
                    Some(i) => Some(ce::localized_line_title(i, locale)).filter(|t| !t.is_empty()).unwrap_or(czech),
                    None => ce::service_title(if czech.is_empty() { "Položka" } else { &czech }, locale),
                }
            };
            m.insert("title".into(), json!(title));
            let hide_variant = !czech_locale && default_variant.is_match(variant);
            m.insert("subtitle".into(), if goods && !variant.is_empty() && !hide_variant { json!(variant) } else { Value::Null });
            m.insert("quantity".into(), if q > 0.0 { num_v(q) } else { Value::Null });
            m.insert("amount".into(), if amount != 0.0 { json!(ce::format_money(amount, Some(currency), locale)) } else { Value::Null });
            m.insert("thumbnail".into(), if goods { item.and_then(|i| i.get("thumbnail")).cloned().unwrap_or(Value::Null) } else { Value::Null });
            if !goods {
                m.insert("service".into(), json!(true));
            }
            Value::Object(m)
        })
        .collect()
}
