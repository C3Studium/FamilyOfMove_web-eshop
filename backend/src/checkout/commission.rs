//! Zakázky (výroba na míru) v pokladně a po objednávce:
//!
//! - `POST /store/carts/:id/made-to-order-payment` — `prepareMadeToOrderPaymentWorkflow`:
//!   platba z pokladny = běžné zboží + poštovné (jen když je v košíku i běžné zboží)
//!   + záloha za každou zakázkovou položku (`lib/deposit-split.ts` `commissionCharge`);
//!   čistá zakázka platí poštovné až v doplatku. Výsledek v metadatech kolekce
//!   (`production_lines`, `original_cart_total`, `checkout_payment_amount`).
//! - `GET/POST /store/carts/:id/production-payment-mode` — záloha / celá / vlastní částka.
//! - `initialize-merchant-order` (`planCommissions`): zakázka na každý zakázkový řádek,
//!   zadání zákazníka jako poznámky, zaplacená záloha jako platební požadavek, kolekce
//!   doplatku; pak `commission-confirmation` (PDF Potvrzení zakázky + potvrzení objednávky).

use std::time::Duration;

use serde_json::{json, Map, Value};

use super::{
    confirmation,
    documents::{self, round2},
    graph::{self, Obj},
    payment,
};
use crate::{
    cart::{model, project::truthy_js},
    checkout::dbx,
    error::{ApiError, ApiResult},
    ids,
    provoz::{
        customer_email::{is_service_line, line_quantity_of, to_number},
        Ctx,
    },
};

fn tn(v: Option<&Value>) -> f64 {
    to_number(v)
}

fn js(x: f64) -> Value {
    crate::store::orders::custom::js(x)
}

/// `clampContractPercentage(value, fallback = 25)` — 1 až 50 %.
pub fn clamp_percentage(v: Option<&Value>, fallback: f64) -> f64 {
    let n = tn(v);
    let base = if n > 0.0 { n } else { fallback };
    base.max(1.0).min(50.0)
}

// ── lib/deposit-split.ts ────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug)]
pub struct SplitLine {
    pub floor: f64,
    pub ceiling: f64,
}

/// `splitCustomPayment` → (použito, částky po řádcích).
fn split_custom(lines: &[SplitLine], target: f64) -> (f64, Vec<f64>) {
    let floors: Vec<f64> = lines.iter().map(|l| round2(l.floor.max(0.0))).collect();
    let ceilings: Vec<f64> = lines.iter().enumerate().map(|(i, l)| round2(floors[i].max(l.ceiling))).collect();
    let floor_sum = round2(floors.iter().sum());
    let ceiling_sum = round2(ceilings.iter().sum());
    let applied = round2(ceiling_sum.min(floor_sum.max(round2(target))));
    let surplus = round2(applied - floor_sum);
    let headrooms: Vec<f64> = (0..lines.len()).map(|i| round2(ceilings[i] - floors[i])).collect();
    let headroom_sum = round2(headrooms.iter().sum());
    let mut amounts = floors.clone();
    if surplus > 0.0 && headroom_sum > 0.0 {
        let last = headrooms.iter().rposition(|h| *h > 0.0);
        let mut distributed = 0.0;
        for i in 0..lines.len() {
            if headrooms[i] <= 0.0 {
                continue;
            }
            let share = if Some(i) == last { round2(surplus - distributed) } else { round2(surplus * headrooms[i] / headroom_sum) };
            let granted = share.min(headrooms[i]);
            amounts[i] = round2(amounts[i] + granted);
            distributed = round2(distributed + granted);
        }
        let mut remainder = round2(surplus - distributed);
        let mut i = 0;
        while remainder > 0.0 && i < lines.len() {
            let room = round2(ceilings[i] - amounts[i]);
            if room > 0.0 {
                let granted = room.min(remainder);
                amounts[i] = round2(amounts[i] + granted);
                remainder = round2(remainder - granted);
            }
            i += 1;
        }
    }
    (applied, amounts)
}

pub enum Target {
    Deposit,
    Full,
    Amount(f64),
}

pub struct Charge {
    pub postage_now: f64,
    pub postage_deferred: f64,
    pub always_now: f64,
    pub minimum: f64,
    pub maximum: f64,
    pub production_amounts: Vec<f64>,
    pub charge_now: f64,
}

/// `commissionCharge`.
pub fn commission_charge(cart_total: f64, shipping: f64, production_total: f64, lines: &[SplitLine], has_plain_goods: bool, target: Target) -> Charge {
    let shipping_all = round2(shipping.max(0.0));
    let (postage_now, postage_deferred) = if has_plain_goods { (shipping_all, 0.0) } else { (0.0, shipping_all) };
    let goods_now = round2(cart_total - production_total - shipping_all);
    let always_now = round2(goods_now + postage_now);
    let floor_sum: f64 = lines.iter().map(|l| l.floor).sum();
    let ceiling_sum: f64 = lines.iter().map(|l| l.ceiling).sum();
    let minimum = round2(always_now + floor_sum);
    let maximum = round2(always_now + ceiling_sum + postage_deferred);
    let wanted = match target {
        Target::Deposit => minimum,
        Target::Full => maximum,
        Target::Amount(a) => a,
    };
    // splitChargeNow(lines, postage.deferred, alwaysNow, wanted)
    let postage = round2(postage_deferred.max(0.0));
    let base = round2(always_now);
    let above = round2(wanted - base);
    let (applied, amounts) = split_custom(lines, above);
    let shipping_paid_now = postage.min(round2(above - applied).max(0.0));
    Charge { postage_now, postage_deferred, always_now, minimum, maximum, production_amounts: amounts, charge_now: round2(base + applied + shipping_paid_now) }
}

// ── košík ───────────────────────────────────────────────────────────────────────

struct CartLines {
    cart: Obj,
    items: Vec<Obj>,
    collection: Option<Obj>,
}

async fn cart_lines(ctx: &Ctx, cart_id: &str) -> ApiResult<CartLines> {
    let Some(mut g) = model::load(&ctx.db, cart_id).await? else { return Err(ApiError::NotFound("Košík nebyl nalezen.".into())) };
    crate::cart::totals::decorate(&mut g, false);
    let collection = match model::payment_collection_id(&ctx.db, cart_id).await? {
        Some(id) => payment::collection(&ctx.db, &id).await?,
        None => None,
    };
    Ok(CartLines { cart: g.cart.clone(), items: g.items.iter().map(|l| l.row.clone()).collect(), collection })
}

async fn profiles(ctx: &Ctx, items: &[Obj]) -> ApiResult<(Vec<Obj>, Vec<Obj>)> {
    let pids: Vec<String> = items.iter().filter_map(|i| i.get("product_id").and_then(Value::as_str).map(str::to_string)).collect();
    let vids: Vec<String> = items.iter().filter_map(|i| i.get("variant_id").and_then(Value::as_str).map(str::to_string)).collect();
    let pp = sqlx::query("select * from product_production_profile where product_id = any($1) and deleted_at is null order by created_at").bind(&pids).fetch_all(&ctx.db).await?;
    let vp = sqlx::query("select * from variant_production_profile where variant_id = any($1) and deleted_at is null order by created_at").bind(&vids).fetch_all(&ctx.db).await?;
    Ok((pp.iter().map(crate::db::row_json).collect(), vp.iter().map(crate::db::row_json).collect()))
}

/// `new Map(profiles.map(p => [p.key, p]))` — při dvou řádcích vyhraje poslední.
fn by_key<'a>(rows: &'a [Obj], key: &str, value: Option<&Value>) -> Option<&'a Obj> {
    let v = value.and_then(Value::as_str)?;
    rows.iter().rev().find(|r| r.get(key).and_then(Value::as_str) == Some(v))
}

fn line_total(i: &Obj) -> f64 {
    match i.get("total").filter(|v| !v.is_null()) {
        Some(t) => tn(Some(t)),
        None => tn(i.get("unit_price")) * tn(i.get("quantity")),
    }
}

fn line_base(i: &Obj) -> f64 {
    match i.get("subtotal").filter(|v| !v.is_null()).or(i.get("total").filter(|v| !v.is_null())) {
        Some(t) => tn(Some(t)),
        None => tn(i.get("unit_price")) * tn(i.get("quantity")),
    }
}

fn specification(meta: Option<&Value>) -> Option<String> {
    let m = meta?.get("made_to_order").filter(|m| m.is_object())?;
    m.get("specification").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn locks() -> &'static tokio::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>> {
    static L: std::sync::OnceLock<tokio::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = std::sync::OnceLock::new();
    L.get_or_init(Default::default)
}

/// `prepareMadeToOrderPaymentWorkflow` → `{ payment }` routy.
pub async fn prepare_payment(ctx: &Ctx, cart_id: &str) -> ApiResult<Value> {
    // acquireLockStep(`mto-payment:<košík>`)
    let lock = locks().lock().await.entry(cart_id.to_string()).or_default().clone();
    let _guard = tokio::time::timeout(Duration::from_secs(10), lock.lock()).await.map_err(|_| ApiError::Other(anyhow::anyhow!("Timed-out acquiring lock: mto-payment:{cart_id}")))?;

    let c = cart_lines(ctx, cart_id).await?;
    let meta = c.cart.get("metadata").cloned().unwrap_or(Value::Null);
    let mode = meta.get("production_payment_mode").and_then(Value::as_str);
    let full = mode == Some("full");
    let custom = mode == Some("custom") && tn(meta.get("production_payment_amount")) > 0.0;
    let (pp, vp) = profiles(ctx, &c.items).await?;
    let mut lines: Vec<Map<String, Value>> = Vec::new();
    let mut ceilings: Vec<f64> = Vec::new();
    let mut production_total = 0.0;
    let mut plain = false;
    for it in &c.items {
        let Some(profile) = by_key(&pp, "product_id", it.get("product_id")).filter(|p| truthy_js(&p["enabled"])) else {
            if !is_service_line(&Value::Object(it.clone())) {
                plain = true;
            }
            continue;
        };
        let ov = by_key(&vp, "variant_id", it.get("variant_id"));
        let pct = clamp_percentage(ov.and_then(|o| o.get("deposit_percentage_override")).filter(|v| !v.is_null()).or(profile.get("default_deposit_percentage")), 25.0);
        let total = line_total(it);
        let base = line_base(it);
        let spec = specification(it.get("metadata"));
        if truthy_js(&profile["specification_required"]) && spec.is_none() {
            return Err(ApiError::Invalid("Doplňte prosím krátký popis požadovaného provedení.".into()));
        }
        let deposit = round2((base * pct / 100.0).min(total));
        production_total += total;
        ceilings.push(if profile.get("allow_full_prepayment") == Some(&Value::Bool(false)) { deposit } else { total });
        let pick = |o: &str, b: &str| ov.and_then(|v| v.get(o)).filter(|x| !x.is_null()).or(profile.get(b)).cloned();
        let mut l = Map::new();
        l.insert("line_item_id".into(), it.get("id").cloned().unwrap_or(Value::Null));
        l.insert("product_id".into(), it.get("product_id").cloned().unwrap_or(Value::Null));
        l.insert("variant_id".into(), it.get("variant_id").cloned().unwrap_or(Value::Null));
        l.insert("line_total".into(), js(total));
        l.insert("deposit_percentage".into(), js(pct));
        l.insert("deposit_amount".into(), js(deposit));
        l.insert("contract_deposit_percentage".into(), js(pct));
        l.insert("contract_deposit_amount".into(), js(deposit));
        l.insert("contract_line_base".into(), js(round2(base)));
        l.insert("production_time_min_days".into(), js(tn(pick("production_time_min_days_override", "production_time_min_days").as_ref())));
        l.insert("production_time_max_days".into(), js(tn(pick("production_time_max_days_override", "production_time_max_days").as_ref())));
        l.insert("specification".into(), spec.map(Value::String).unwrap_or(Value::Null));
        lines.push(l);
    }
    let original = tn(c.cart.get("total"));
    let shipping_now = round2(tn(c.cart.get("shipping_total")).max(0.0));
    let mut amount = original;
    if !lines.is_empty() {
        let split: Vec<SplitLine> = lines.iter().zip(&ceilings).map(|(l, c)| SplitLine { floor: tn(l.get("deposit_amount")), ceiling: *c }).collect();
        let target = if full { Target::Full } else if custom { Target::Amount(tn(meta.get("production_payment_amount"))) } else { Target::Deposit };
        let b = commission_charge(original, shipping_now, production_total, &split, plain, target);
        amount = b.charge_now;
        for (l, a) in lines.iter_mut().zip(b.production_amounts) {
            l.insert("deposit_amount".into(), js(a));
            let lt = tn(l.get("line_total"));
            if lt != 0.0 {
                l.insert("deposit_percentage".into(), js(round2(a / lt * 100.0)));
            }
        }
    }
    if amount < 0.0 || !amount.is_finite() {
        return Err(ApiError::Invalid("Zálohu pro tento košík se nepodařilo vypočítat.".into()));
    }
    let (pc_id, pc_meta) = match &c.collection {
        Some(pc) => (pc["id"].as_str().unwrap_or("").to_string(), pc.get("metadata").filter(|m| m.is_object()).cloned()),
        None => (payment::create_collection_for_cart(&ctx.db, cart_id).await?, None),
    };
    let lines_json = Value::Array(lines.into_iter().map(Value::Object).collect());
    let mut new_meta = pc_meta.clone().unwrap_or(json!({}));
    new_meta["made_to_order"] = json!(!lines_json.as_array().is_some_and(Vec::is_empty));
    new_meta["original_cart_total"] = js(original);
    new_meta["checkout_payment_amount"] = js(amount);
    new_meta["production_lines"] = lines_json.clone();
    let mut ch = Map::new();
    dbx::money(&mut ch, "amount", &crate::cart::bn::Bn::from_f64(amount));
    dbx::update(&ctx.db, "payment_collection", &pc_id, &ch).await?;
    sqlx::query("update payment_collection set metadata = coalesce(metadata, '{}'::jsonb) || $2, updated_at = now() where id = $1").bind(&pc_id).bind(&new_meta).execute(&ctx.db).await?;
    Ok(json!({
        "payment": {
            "is_made_to_order": new_meta["made_to_order"],
            "original_total": js(original),
            "payment_amount": js(amount),
            "currency_code": c.cart.get("currency_code").and_then(Value::as_str).unwrap_or("czk").to_lowercase(),
            "production_lines": lines_json,
            "existing_payment_collection_id": c.collection.as_ref().map(|p| p["id"].clone()).unwrap_or(Value::Null),
            "existing_payment_collection_metadata": pc_meta.unwrap_or(Value::Null),
            "payment_collection_id": pc_id,
        }
    }))
}

/// `summarise` routy `production-payment-mode`.
pub async fn payment_mode_summary(ctx: &Ctx, cart_id: &str) -> ApiResult<Value> {
    let c = cart_lines(ctx, cart_id).await?;
    let (pp, vp) = profiles(ctx, &c.items).await?;
    let mut production_total = 0.0;
    let mut deposit_total = 0.0;
    let mut has = false;
    let mut allow_full = true;
    let mut split: Vec<SplitLine> = Vec::new();
    let mut plain = false;
    for it in &c.items {
        let Some(profile) = by_key(&pp, "product_id", it.get("product_id")).filter(|p| truthy_js(&p["enabled"])) else {
            if !is_service_line(&Value::Object(it.clone())) {
                plain = true;
            }
            continue;
        };
        has = true;
        let no_full = profile.get("allow_full_prepayment") == Some(&Value::Bool(false));
        if no_full {
            allow_full = false;
        }
        let ov = by_key(&vp, "variant_id", it.get("variant_id"));
        let pct = clamp_percentage(ov.and_then(|o| o.get("deposit_percentage_override")).filter(|v| !v.is_null()).or(profile.get("default_deposit_percentage")), 25.0);
        let total = line_total(it);
        let floor = round2((line_base(it) * pct / 100.0).min(total));
        production_total += total;
        deposit_total += floor;
        split.push(SplitLine { floor, ceiling: if no_full { floor } else { total } });
    }
    let cart_total = tn(c.cart.get("total"));
    let shipping = round2(tn(c.cart.get("shipping_total")).max(0.0));
    let meta = c.cart.get("metadata").cloned().unwrap_or(Value::Null);
    let mode = match meta.get("production_payment_mode").and_then(Value::as_str) {
        Some("full") => "full",
        Some("custom") => "custom",
        _ => "deposit",
    };
    let at = commission_charge(cart_total, shipping, production_total, &split, plain, Target::Deposit);
    let ceiling_sum: f64 = split.iter().map(|l| l.ceiling).sum();
    let deposit_now = if has { at.minimum } else { cart_total };
    let slider = if has { at.maximum } else { cart_total };
    let stored = tn(meta.get("production_payment_amount"));
    let custom_now = (mode == "custom" && stored > 0.0).then(|| commission_charge(cart_total, shipping, production_total, &split, plain, Target::Amount(stored)).charge_now);
    Ok(json!({
        "cart_id": c.cart.get("id"),
        "currency_code": c.cart.get("currency_code"),
        "has_made_to_order": has,
        "can_pay_full": has && allow_full,
        "mode": mode,
        "deposit_amount": js(deposit_now),
        "full_amount": js(cart_total),
        "balance_later": if has { js(round2(cart_total - deposit_now)) } else { json!(0) },
        "custom": if has { json!({ "minimum": js(deposit_now), "maximum": js(slider), "amount": js(custom_now.unwrap_or(deposit_now)) }) } else { Value::Null },
        "production_only": if has {
            json!({
                "minimum": js(deposit_total),
                "maximum": js(round2(ceiling_sum + at.postage_deferred)),
                "amount": js(round2(custom_now.unwrap_or(deposit_now) - at.always_now)),
                "always_now": js(at.always_now),
                "postage_now": js(at.postage_now),
                "postage_later": js(at.postage_deferred),
                "has_plain_goods": plain,
            })
        } else { Value::Null },
    }))
}

/// `POST …/production-payment-mode` (tělo už prošlo `PostProductionPaymentModeSchema`).
pub async fn set_payment_mode(ctx: &Ctx, cart_id: &str, mode: &str, amount: Option<f64>) -> ApiResult<Value> {
    let summary = payment_mode_summary(ctx, cart_id).await?;
    if summary["has_made_to_order"] != json!(true) {
        return Err(ApiError::Invalid("V košíku není žádný produkt vyráběný na zakázku.".into()));
    }
    if mode == "full" && summary["can_pay_full"] != json!(true) {
        return Err(ApiError::NotAllowed("U tohoto produktu není možné zaplatit celou částku předem.".into()));
    }
    if mode == "custom" {
        let (min, max) = (tn(summary["custom"].get("minimum")), tn(summary["custom"].get("maximum")));
        let a = amount.unwrap_or(0.0);
        if a < min || a > max {
            return Err(ApiError::Invalid(format!("Částka musí být mezi {} a {}.", crate::db::num_json(min), crate::db::num_json(max))));
        }
    }
    let patch = json!({ "production_payment_mode": mode, "production_payment_amount": if mode == "custom" { amount.map(js).unwrap_or(Value::Null) } else { Value::Null } });
    sqlx::query("update cart set metadata = coalesce(metadata, '{}'::jsonb) || $2, updated_at = now() where id = $1").bind(cart_id).bind(&patch).execute(&ctx.db).await?;
    let mut out = payment_mode_summary(ctx, cart_id).await?;
    out["mode"] = json!(mode);
    Ok(out)
}

// ── initialize-merchant-order ───────────────────────────────────────────────────

struct Planned {
    line_item_id: String,
    line_title: Option<String>,
    line_quantity: Option<f64>,
    line_total: f64,
    original_total: f64,
    order_extras_paid: f64,
    deposit_paid: f64,
    deposit_percentage: f64,
    deposit_amount: f64,
    specification: Option<String>,
    customer_note: Option<String>,
    photos: Vec<String>,
    carries_order_extras: bool,
}

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(|s| s.trim().to_string()).unwrap_or_default()
}

/// `planCommissions`.
fn plan_commissions(lines: &[Value], items: &[Value], original_total: f64, paid_now: f64, fallback: &[(String, Value)]) -> Vec<Planned> {
    let mut used: Vec<String> = Vec::new();
    let fallback_of = |pid: &Value| fallback.iter().find(|(p, _)| Some(p.as_str()) == pid.as_str()).map(|(_, v)| v.clone()).unwrap_or(Value::Null);
    let mut drafts: Vec<Planned> = lines
        .iter()
        .filter(|l| !l.is_null())
        .map(|line| {
            let s = |k: &str| line.get(k).and_then(Value::as_str).filter(|x| !x.is_empty());
            let by_id = s("line_item_id").and_then(|lid| items.iter().find(|i| !used.contains(&crate::body::js_string(&i["id"])) && i["id"].as_str() == Some(lid)));
            let item = by_id.or_else(|| {
                s("variant_id")
                    .and_then(|v| items.iter().find(|i| !used.contains(&crate::body::js_string(&i["id"])) && i["variant_id"].as_str() == Some(v)))
                    .or_else(|| s("product_id").and_then(|p| items.iter().find(|i| !used.contains(&crate::body::js_string(&i["id"])) && i["product_id"].as_str() == Some(p))))
            });
            if let Some(i) = item {
                used.push(crate::body::js_string(&i["id"]));
            }
            let lt = round2(tn(line.get("line_total").filter(|v| !v.is_null()).or(item.and_then(|i| i.get("total")))));
            let paid = round2(tn(line.get("deposit_amount")).max(0.0));
            let has_contract = line.get("contract_deposit_amount").is_some_and(|v| !v.is_null());
            let fb = fallback_of(line.get("product_id").unwrap_or(&Value::Null));
            let pct = clamp_percentage(if has_contract { line.get("contract_deposit_percentage") } else { Some(&fb) }, clamp_percentage(Some(&fb), 25.0));
            let deposit = if has_contract { round2(lt.min(tn(line.get("contract_deposit_amount")).max(0.0))) } else { round2(lt.min(lt * pct / 100.0)) };
            let mto = item.and_then(|i| i.get("metadata")).and_then(|m| m.get("made_to_order")).filter(|m| m.is_object());
            let brief_text = mto.map(|m| Some(text(m.get("specification"))).filter(|s| !s.is_empty()).unwrap_or_else(|| text(m.get("note")))).unwrap_or_default();
            let photos: Vec<String> = mto.and_then(|m| m.get("photos")).and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().filter(|s| !s.trim().is_empty()).map(str::to_string)).collect()).unwrap_or_default();
            let spec = Some(text(line.get("specification"))).filter(|s| !s.is_empty());
            let note = Some(brief_text.clone()).filter(|s| !s.is_empty()).or_else(|| spec.clone());
            Planned {
                line_item_id: item.map(|i| crate::body::js_string(&i["id"])).or_else(|| s("line_item_id").map(str::to_string)).unwrap_or_default(),
                line_title: item.map(|i| Some(text(i.get("product_title"))).filter(|s| !s.is_empty()).unwrap_or_else(|| text(i.get("title")))).filter(|s| !s.is_empty()),
                line_quantity: item.map(line_quantity_of).filter(|q| *q != 0.0),
                line_total: lt,
                original_total: lt,
                order_extras_paid: 0.0,
                deposit_paid: paid,
                deposit_percentage: pct,
                deposit_amount: deposit,
                specification: spec,
                customer_note: note,
                photos,
                carries_order_extras: false,
            }
        })
        .collect();
    if drafts.is_empty() {
        return drafts;
    }
    let lines_total = round2(drafts.iter().map(|d| d.line_total).sum());
    let paid_lines = round2(drafts.iter().map(|d| d.deposit_paid).sum());
    let extras_total = round2(original_total - lines_total).max(0.0);
    let extras_paid = round2(paid_now - paid_lines).max(0.0);
    let f = &mut drafts[0];
    f.original_total = round2(f.line_total + extras_total);
    f.deposit_paid = round2(f.deposit_paid + extras_paid);
    f.order_extras_paid = extras_paid;
    f.carries_order_extras = extras_total > 0.0;
    drafts
}

/// bigNumber sloupec + `raw_*` (`{ value, precision: 20 }`).
fn big(row: &mut Obj, key: &str, v: Option<f64>) {
    match v {
        Some(x) => {
            row.insert(key.into(), js(x));
            row.insert(format!("raw_{key}"), json!({ "value": crate::db::num_json(x).to_string(), "precision": 20 }));
        }
        None => {
            row.insert(key.into(), Value::Null);
            row.insert(format!("raw_{key}"), Value::Null);
        }
    }
}

const INIT_FIELDS: &[&str] = &[
    "id",
    "total",
    "currency_code",
    "items.*",
    "payment_collections.*",
    "payment_collections.payment_sessions.*",
    "payment_collections.payments.*",
];

/// Druhá část `initialize-merchant-order`: zakázky z platební kolekce pokladny.
/// Vrací id založených zakázek (prázdné = objednávka bez zakázky nebo už založené).
pub async fn initialize(ctx: &Ctx, order_id: &str) -> anyhow::Result<Vec<String>> {
    let Some(order) = graph::order(&ctx.db, order_id, INIT_FIELDS).await? else { return Ok(vec![]) };
    let exists: bool = sqlx::query_scalar("select exists(select 1 from production_order where order_id = $1 and deleted_at is null)").bind(order_id).fetch_one(&ctx.db).await?;
    if exists {
        return Ok(vec![]);
    }
    let collections: Vec<Value> = order.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
    let Some(pc) = collections.iter().find(|c| c.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy_js)).cloned() else { return Ok(vec![]) };
    let Some(lines) = pc["metadata"].get("production_lines").and_then(Value::as_array).filter(|a| !a.is_empty()).cloned() else { return Ok(vec![]) };
    let original_total = tn(pc["metadata"].get("original_cart_total").filter(|v| !v.is_null()).or(order.get("total")));
    let paid_now = tn(pc.get("amount"));
    let mut fallback: Vec<(String, Value)> = Vec::new();
    for l in lines.iter().filter(|l| l.get("contract_deposit_amount").is_none_or(Value::is_null)) {
        let Some(pid) = l.get("product_id").and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue };
        if fallback.iter().any(|(p, _)| p == pid) {
            continue;
        }
        let v: Option<Value> = sqlx::query_scalar("select to_jsonb(default_deposit_percentage) from product_production_profile where product_id = $1 and deleted_at is null order by created_at limit 1").bind(pid).fetch_optional(&ctx.db).await.ok().flatten();
        fallback.push((pid.to_string(), v.unwrap_or(Value::Null)));
    }
    let items: Vec<Value> = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let planned = plan_commissions(&lines, &items, original_total, paid_now, &fallback);
    let currency = order.get("currency_code").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("czk").to_lowercase();
    let session = pc.get("payment_sessions").and_then(Value::as_array).and_then(|a| a.first()).cloned();
    let pay = pc.get("payments").and_then(Value::as_array).and_then(|a| a.first()).cloned();
    let provider_data = pay.as_ref().and_then(|p| p.get("data")).filter(|d| truthy_js(d)).or(session.as_ref().and_then(|s| s.get("data")).filter(|d| truthy_js(d))).cloned().unwrap_or(json!({}));
    let status = pc.get("status").and_then(Value::as_str).unwrap_or("").to_lowercase();
    let paid = ["authorized", "completed", "captured"].contains(&status.as_str()) || pc.get("payments").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    let now = crate::db::iso(chrono::Utc::now());
    let pd = |k: &str| provider_data.get(k).filter(|v| truthy_js(v)).cloned();

    let mut created: Vec<String> = Vec::new();
    for p in &planned {
        let id = ids::ulid();
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        row.insert("order_id".into(), json!(order_id));
        row.insert("line_item_id".into(), if p.line_item_id.is_empty() { Value::Null } else { json!(p.line_item_id) });
        row.insert("line_title".into(), json!(p.line_title));
        big(&mut row, "line_quantity", p.line_quantity);
        big(&mut row, "line_total", Some(p.line_total));
        big(&mut row, "order_extras_paid", p.carries_order_extras.then_some(p.order_extras_paid));
        row.insert("stage".into(), json!(if p.specification.is_some() { "specification_pending" } else { "confirmed" }));
        row.insert("deposit_percentage".into(), js(p.deposit_percentage));
        big(&mut row, "deposit_amount", Some(p.deposit_amount));
        big(&mut row, "agreed_total", Some(p.original_total));
        big(&mut row, "original_total", Some(p.original_total));
        row.insert("currency_code".into(), json!(currency));
        row.insert("customer_note".into(), json!(p.customer_note));
        dbx::insert(&ctx.db, "production_order", &row).await?;
        created.push(id.clone());

        if p.customer_note.is_some() || !p.photos.is_empty() {
            let notes: Vec<(Value, Value)> = if p.photos.is_empty() {
                vec![(json!(p.customer_note), Value::Null)]
            } else {
                p.photos.iter().enumerate().map(|(i, u)| (if i == 0 { json!(p.customer_note) } else { Value::Null }, json!(u))).collect()
            };
            for (t, img) in notes {
                let mut n = Obj::new();
                n.insert("id".into(), json!(ids::ulid()));
                n.insert("order_id".into(), json!(order_id));
                n.insert("production_order_id".into(), json!(id));
                n.insert("text".into(), t);
                n.insert("image_url".into(), img);
                n.insert("visible_to_customer".into(), json!(true));
                n.insert("created_by".into(), json!("customer"));
                dbx::insert(&ctx.db, "production_note", &n).await?;
            }
        }

        if p.deposit_paid > 0.005 {
            let mut r = Obj::new();
            r.insert("id".into(), json!(ids::ulid()));
            r.insert("type".into(), json!("deposit"));
            r.insert("status".into(), json!(if paid { "paid" } else { "pending" }));
            big(&mut r, "amount", Some(p.deposit_paid));
            r.insert("currency_code".into(), json!(currency));
            r.insert("payment_collection_id".into(), pc.get("id").cloned().unwrap_or(Value::Null));
            r.insert("payment_session_id".into(), session.as_ref().and_then(|s| s.get("id")).filter(|v| truthy_js(v)).cloned().unwrap_or(Value::Null));
            r.insert("provider_transaction_id".into(), if created.len() == 1 { pd("transId").or_else(|| pd("trans_id")).unwrap_or(Value::Null) } else { Value::Null });
            r.insert("payment_url".into(), pd("redirect").or_else(|| pd("payment_url")).unwrap_or(Value::Null));
            r.insert("selected_method".into(), pd("method").unwrap_or(Value::Null));
            r.insert("provider_status".into(), if paid { json!("PAID") } else { json!(pd("status").map(|v| crate::body::js_string(&v)).unwrap_or_else(|| "PENDING".into())) });
            r.insert("create_state".into(), json!("created"));
            r.insert("idempotency_key".into(), json!(format!("deposit:{order_id}:{}", if p.line_item_id.is_empty() { created.len().to_string() } else { p.line_item_id.clone() })));
            r.insert("paid_at".into(), if paid { json!(now) } else { Value::Null });
            r.insert("last_checked_at".into(), json!(now));
            r.insert("production_order_id".into(), json!(id));
            dbx::insert(&ctx.db, "production_payment_request", &r).await?;
        }
    }

    // `made-to-order.production-orders-created` → commission-confirmation. Jako událost
    // Medusy běží souběžně: čeká až 3 s na záznam souhlasů a faktura nesmí čekat s ním.
    {
        let ctx = ctx.clone();
        let id = order_id.to_string();
        tokio::spawn(async move {
            if let Err(e) = confirm(&ctx, &id).await {
                tracing::error!("[potvrzení zakázky] objednávka {id}: {e}");
            }
        });
    }
    if paid {
        if let Err(e) = super::invoice::ensure_made_to_order_invoices(ctx, order_id).await {
            tracing::warn!("[iDoklad] faktury zakázky {order_id}: {e}");
        }
    }
    for (i, po) in created.iter().enumerate() {
        let p = &planned[i];
        let balance = round2((p.original_total - p.deposit_paid).max(0.0));
        if balance > 0.005 {
            if let Err(e) = ensure_balance_collection(ctx, order_id, &order, balance, Some(po)).await {
                tracing::warn!("[zakázka] Kolekci doplatku u {order_id} (zakázka {po}) se nepodařilo založit: {e}");
            }
        }
    }
    Ok(created)
}

/// Otevřená kolekce doplatku objednávky (`findOpenBalanceCollection` nad kolekcemi
/// objednávky) → id.
pub async fn open_balance_collection(db: &sqlx::PgPool, order_id: &str, po: Option<&str>) -> crate::error::ApiResult<Option<String>> {
    let cols: Vec<Value> = sqlx::query(
        "select pc.id, pc.status::text as status, pc.captured_amount, pc.metadata from order_payment_collection opc
           join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
          where opc.order_id = $1 and opc.deleted_at is null order by opc.id",
    )
    .bind(order_id)
    .fetch_all(db)
    .await?
    .iter()
    .map(|r| Value::Object(crate::db::row_json(r)))
    .collect();
    let mut order = Obj::new();
    order.insert("payment_collections".into(), Value::Array(cols));
    Ok(find_open_balance(&order, po).and_then(|c| c.get("id").and_then(Value::as_str).map(str::to_string)))
}

/// `findOpenBalanceCollection(order, productionOrderId)`.
fn find_open_balance(order: &Obj, po: Option<&str>) -> Option<Value> {
    let open: Vec<Value> = order
        .get("payment_collections")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|c| ["not_paid", "awaiting"].contains(&c.get("status").and_then(Value::as_str).unwrap_or("").to_lowercase().as_str()) && tn(c.get("captured_amount")) <= 0.005)
        .collect();
    let flag = |c: &Value| c.get("metadata").and_then(|m| m.get("made_to_order_balance")).is_some_and(truthy_js);
    let tag = |c: &Value| c.get("metadata").and_then(|m| m.get("production_order_id")).cloned().filter(|v| truthy_js(v));
    let flagged: Vec<&Value> = open.iter().filter(|c| flag(c)).collect();
    if let Some(p) = po {
        if let Some(e) = flagged.iter().find(|c| tag(c).and_then(|t| t.as_str().map(str::to_string)).as_deref() == Some(p)) {
            return Some((*e).clone());
        }
    }
    if let Some(u) = flagged.iter().find(|c| tag(c).is_none()) {
        return Some((*u).clone());
    }
    if po.is_some() {
        return open.iter().find(|c| !flag(c)).cloned();
    }
    open.first().cloned()
}

/// `ensureBalanceCollection(container, order, outstanding, productionOrderId)`.
pub async fn ensure_balance_collection(ctx: &Ctx, order_id: &str, order: &Obj, outstanding: f64, po: Option<&str>) -> anyhow::Result<String> {
    let tag = po.map(|p| json!({ "production_order_id": p })).unwrap_or(json!({}));
    if let Some(existing) = find_open_balance(order, po) {
        let id = existing["id"].as_str().unwrap_or("").to_string();
        if (tn(existing.get("amount")) - outstanding).abs() > 0.01 {
            let mut ch = Map::new();
            dbx::money(&mut ch, "amount", &crate::cart::bn::Bn::from_f64(outstanding));
            dbx::update(&ctx.db, "payment_collection", &id, &ch).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
        }
        let m = existing.get("metadata");
        if !m.and_then(|m| m.get("made_to_order_balance")).is_some_and(truthy_js) || po.is_some_and(|p| m.and_then(|m| m.get("production_order_id")).and_then(Value::as_str) != Some(p)) {
            let mut patch = m.cloned().filter(|m| m.is_object()).unwrap_or(json!({}));
            patch["made_to_order_balance"] = json!(true);
            if let Some(p) = po {
                patch["production_order_id"] = json!(p);
            }
            sqlx::query("update payment_collection set metadata = coalesce(metadata, '{}'::jsonb) || $2, updated_at = now() where id = $1").bind(&id).bind(&patch).execute(&ctx.db).await?;
        }
        return Ok(id);
    }
    // createOrderPaymentCollectionWorkflow + příznak doplatku
    let currency: String = sqlx::query_scalar(r#"select currency_code from "order" where id = $1"#).bind(order_id).fetch_one(&ctx.db).await?;
    let id = ids::entity_id("pay_col");
    let mut row = Obj::new();
    row.insert("id".into(), json!(id));
    row.insert("currency_code".into(), json!(currency));
    dbx::money(&mut row, "amount", &crate::cart::bn::Bn::from_f64(outstanding));
    row.insert("status".into(), json!("not_paid"));
    dbx::insert(&ctx.db, "payment_collection", &row).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let mut link = Obj::new();
    link.insert("id".into(), json!(ids::entity_id("ordpay")));
    link.insert("order_id".into(), json!(order_id));
    link.insert("payment_collection_id".into(), json!(id));
    dbx::insert(&ctx.db, "order_payment_collection", &link).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let mut meta = json!({ "made_to_order_balance": true });
    if let Value::Object(t) = tag {
        for (k, v) in t {
            meta[k] = v;
        }
    }
    sqlx::query("update payment_collection set metadata = coalesce(metadata, '{}'::jsonb) || $2, updated_at = now() where id = $1").bind(&id).bind(&meta).execute(&ctx.db).await?;
    Ok(id)
}

// ── commission-confirmation ─────────────────────────────────────────────────────

fn consent_ready(meta: &Value) -> bool {
    let f = |k: &str| meta.get(k).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    f("terms_accepted_at") && f("made_to_order_ack_at") && f("terms_recorded_at")
}

/// Subscriber `commission-confirmation` (`made-to-order.production-orders-created`):
/// PDF Potvrzení zakázky ke každé zakázce a potvrzení objednávky s nimi v příloze;
/// zakázkám, jejichž PDF opravdu odešlo, `confirmation_sent_at`.
pub async fn confirm(ctx: &Ctx, order_id: &str) -> anyhow::Result<()> {
    let (pos, _) = confirmation::commissions_with_requests(ctx, order_id).await?;
    if pos.is_empty() {
        tracing::error!("[potvrzení zakázky] Event made-to-order.production-orders-created pro {order_id}, ale žádná zakázka neexistuje — potvrzení objednávky posílám bez PDF.");
    } else if pos.iter().all(|p| p.get("confirmation_sent_at").is_some_and(|v| !v.is_null())) {
        return Ok(());
    }
    for attempt in 1..=3 {
        let meta: Option<Value> = sqlx::query_scalar(r#"select metadata from "order" where id = $1"#).bind(order_id).fetch_optional(&ctx.db).await?.flatten();
        if meta.as_ref().is_some_and(consent_ready) {
            break;
        }
        if attempt == 3 {
            tracing::warn!("[potvrzení zakázky] Objednávka {order_id} nemá po {attempt} pokusech všechny záznamy souhlasů — PDF vzniká s tím, co je.");
            break;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
    let mut built = Vec::new();
    for p in &pos {
        let pid = p["id"].as_str().unwrap_or("");
        match documents::build_commission_confirmation(ctx, order_id, pid).await {
            Ok(b) => built.push(b),
            Err(e) => tracing::error!("[potvrzení zakázky] PDF k objednávce {order_id} (zakázka {pid}) se nepodařilo vytvořit: {e} — potvrzení objednávky odchází bez něj."),
        }
    }
    let sent = confirmation::send_order_confirmation(ctx, order_id, built.iter().map(|b| b.attachment.clone()).collect()).await?;
    let at = crate::db::iso(chrono::Utc::now());
    for b in &built {
        if !sent.commission_attached_urls.contains(&b.attachment.url) {
            continue;
        }
        if let Some(pid) = &b.production_order_id {
            sqlx::query("update production_order set confirmation_sent_at = $2::timestamptz, updated_at = now() where id = $1").bind(pid).bind(&at).execute(&ctx.db).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn charge_mixed_and_pure() {
        // míchaný košík: běžné zboží 640 + doprava 89 hned + záloha 30 % z 2000
        let lines = [SplitLine { floor: 600.0, ceiling: 2000.0 }];
        let c = commission_charge(2729.0, 89.0, 2000.0, &lines, true, Target::Deposit);
        assert_eq!((c.always_now, c.minimum, c.charge_now), (729.0, 1329.0, 1329.0));
        // čistá zakázka: poštovné až v doplatku, celá = i poštovné
        let c = commission_charge(2089.0, 89.0, 2000.0, &lines, false, Target::Deposit);
        assert_eq!((c.charge_now, c.postage_deferred), (600.0, 89.0));
        let c = commission_charge(2089.0, 89.0, 2000.0, &lines, false, Target::Full);
        assert_eq!(c.charge_now, 2089.0);
        // vlastní částka se rozdělí podle volného místa
        let two = [SplitLine { floor: 100.0, ceiling: 300.0 }, SplitLine { floor: 100.0, ceiling: 500.0 }];
        assert_eq!(split_custom(&two, 500.0).1, vec![200.0, 300.0]);
    }
}
