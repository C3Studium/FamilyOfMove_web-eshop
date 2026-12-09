//! List pro dílnu (PDF) — `backend/src/lib/workshop-sheet{,/data}.ts`: data listu
//! (zákazník, doprava, položky s příznaky, zadání zakázek, platba, průvodní list k zásilce)
//! skládá Rust, vykresluje storefront (`documents::render_pdf`, doklad `workshop-sheet`).
//! Uloží se do soukromého úložiště pod klíčem s otiskem obsahu a jde v příloze prvního
//! e-mailu majitelce o nové objednávce (`merchant-notifications`).

use serde_json::{json, Value};

use super::{
    confirmation::commissions_with_requests,
    documents::{self, commission_line_of, czech_date_time, round2},
    graph::{self, Obj},
    legal::{self, Attachment},
    project,
};
use crate::{
    cart::project::is_gift_voucher_product,
    provoz::{
        customer_email::{is_service_line, line_quantity_of, to_number, with_packaging_under_products},
        Ctx,
    },
    store::private_files,
};

const NBSP: char = '\u{a0}';

pub const FIELDS: &[&str] = &[
    "id",
    "display_id",
    "email",
    "created_at",
    "currency_code",
    "total",
    "shipping_total",
    "metadata",
    "items.*",
    "items.product.metadata",
    "shipping_address.*",
    "billing_address.*",
    "customer.first_name",
    "customer.last_name",
    "customer.email",
    "customer.phone",
    "shipping_methods.*",
    "payment_collections.*",
    "payment_collections.payments.*",
    "payment_collections.payment_sessions.provider_id",
    "payment_collections.payment_sessions.status",
];

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(|s| s.trim().to_string()).unwrap_or_default()
}

fn tn(v: Option<&Value>) -> f64 {
    to_number(v)
}

fn truthy(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true))) || v.and_then(Value::as_str) == Some("true")
}

fn is_default_variant(t: &str) -> bool {
    let l = t.to_lowercase();
    t.is_empty() || l == "default" || l == "default variant" || l == "default title"
}

/// `formatSheetMoney` — celé částky bez haléřů, `1 234 Kč` (NBSP).
pub fn sheet_money(v: f64, currency: Option<&str>) -> String {
    let amount = round2(v);
    let whole = (amount % 1.0).abs() < 0.005;
    let s = crate::jobs::cas::cs_money(amount, "CZK");
    let mut number = s.trim_end_matches("Kč").trim_end_matches(NBSP).replace(['\u{202f}', ' '], "\u{a0}");
    if whole {
        if let Some(i) = number.rfind(',') {
            number.truncate(i);
        }
    }
    let code = currency.filter(|c| !c.is_empty()).unwrap_or("CZK").to_uppercase();
    format!("{number}{NBSP}{}", if code == "CZK" { "Kč".to_string() } else { code })
}

fn name_of(sources: &[Option<&Value>]) -> String {
    for s in sources {
        let n = [text(s.and_then(|s| s.get("first_name"))), text(s.and_then(|s| s.get("last_name")))].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ");
        if !n.is_empty() {
            return n;
        }
    }
    String::new()
}

fn address_lines(a: Option<&Value>) -> Vec<String> {
    let Some(a) = a.filter(|a| a.is_object()) else { return vec![] };
    let country = text(a.get("country_code")).to_lowercase();
    let cname = match country.as_str() {
        "cz" => "Česko".to_string(),
        "sk" => "Slovensko".into(),
        "pl" => "Polsko".into(),
        "de" => "Německo".into(),
        "at" => "Rakousko".into(),
        c => c.to_uppercase(),
    };
    [
        [text(a.get("address_1")), text(a.get("address_2"))].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(", "),
        [text(a.get("postal_code")), text(a.get("city"))].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" "),
        if !country.is_empty() && country != "cz" { cname } else { String::new() },
    ]
    .into_iter()
    .filter(|x| !x.is_empty())
    .collect()
}

fn address_key(a: Option<&Value>) -> String {
    let mut parts = vec![name_of(&[a]), text(a.and_then(|a| a.get("company")))];
    parts.extend(address_lines(a));
    let s = parts.join("|").to_lowercase();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn row(label: &str, value: String, bold: bool) -> Value {
    if bold { json!({ "label": label, "value": value, "bold": true }) } else { json!({ "label": label, "value": value }) }
}

/// `deliveryContext(order).method` + výdejna.
fn delivery(order: &Obj) -> (&'static str, Option<(String, String, String)>) {
    let methods: Vec<Obj> = order.get("shipping_methods").and_then(Value::as_array).map(|a| a.iter().filter_map(|m| m.as_object().cloned()).collect()).unwrap_or_default();
    let meta = order.get("metadata").cloned().unwrap_or(Value::Null);
    let balikovna = methods.iter().any(project::is_balikovna_pickup);
    let pickup = project::is_personal_pickup(&methods.iter().map(|m| (m.clone(), String::new())).collect::<Vec<_>>());
    let method = if balikovna { "balikovna" } else if pickup { "pickup" } else if !methods.is_empty() { "home" } else { "other" };
    let s = |k: &str| meta.get(k).map(crate::body::js_string).unwrap_or_default();
    let point = (balikovna && !s("balikovna_point_name").is_empty()).then(|| (s("balikovna_point_name"), s("balikovna_point_address"), s("balikovna_point_zip")));
    (method, point)
}

fn customer_rows(order: &Obj) -> Vec<Value> {
    let ship = order.get("shipping_address").filter(|a| !a.is_null());
    let bill = order.get("billing_address").filter(|a| !a.is_null());
    let cust = order.get("customer").filter(|a| !a.is_null());
    let meta = order.get("metadata").cloned().unwrap_or(Value::Null);
    let currency = order.get("currency_code").and_then(Value::as_str);
    let or_dash = |s: String| if s.is_empty() { "—".to_string() } else { s };
    let first = |xs: Vec<String>| xs.into_iter().find(|x| !x.is_empty()).unwrap_or_default();
    let mut rows = vec![
        row("Jméno", or_dash(name_of(&[ship, bill, cust])), true),
        row("E-mail", or_dash(first(vec![text(order.get("email")), text(cust.and_then(|c| c.get("email")))])), false),
        row("Telefon", or_dash(first(vec![text(ship.and_then(|a| a.get("phone"))), text(bill.and_then(|a| a.get("phone"))), text(cust.and_then(|c| c.get("phone")))])), false),
    ];
    if let Some(m) = order.get("shipping_methods").and_then(Value::as_array).and_then(|a| a.first()) {
        let price = tn(m.get("total").filter(|v| !v.is_null()).or(m.get("amount")));
        let name = Some(text(m.get("name"))).filter(|s| !s.is_empty()).unwrap_or_else(|| "Doprava".into());
        rows.push(row("Doprava", format!("{name}{}", if price > 0.005 { format!(" · {}", sheet_money(price, currency)) } else { String::new() }), true));
    }
    let (method, point) = delivery(order);
    if method == "pickup" {
        rows.push(row("Předání", "Osobní odběr v provozovně".into(), false));
    } else if method == "balikovna" {
        let lines: Vec<String> = match point {
            Some((name, address, zip)) => vec![format!("Balíkovna {name}"), address, if zip.is_empty() { String::new() } else { format!("PSČ {zip}") }],
            None => std::iter::once("Balíkovna".to_string()).chain(address_lines(ship)).collect(),
        };
        rows.push(row("Výdejna", std::iter::once(name_of(&[ship])).chain(lines).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("\n"), false));
    } else if ship.is_some() {
        rows.push(row("Doručit na", [name_of(&[ship]), text(ship.and_then(|a| a.get("company")))].into_iter().chain(address_lines(ship)).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("\n"), false));
    }
    let company = Some(text(bill.and_then(|a| a.get("company")))).filter(|s| !s.is_empty()).unwrap_or_else(|| text(ship.and_then(|a| a.get("company"))));
    let ico = text(meta.get("firma_ico"));
    let dic = text(meta.get("firma_dic"));
    if !ico.is_empty() || !dic.is_empty() {
        let firm: Vec<String> = [text(meta.get("firma_ulice")), [text(meta.get("firma_psc")), text(meta.get("firma_mesto"))].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ")].into_iter().filter(|x| !x.is_empty()).collect();
        let ids = [if ico.is_empty() { String::new() } else { format!("IČO {ico}") }, if dic.is_empty() { String::new() } else { format!("DIČ {dic}") }].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ");
        let addr = if firm.is_empty() { address_lines(bill) } else { firm };
        rows.push(row("Fakturace", [company, ids].into_iter().chain(addr).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("\n"), false));
    } else if bill.is_some() && !address_lines(bill).is_empty() && address_key(bill) != address_key(ship) {
        rows.push(row("Fakturace", [name_of(&[bill]), text(bill.and_then(|a| a.get("company")))].into_iter().chain(address_lines(bill)).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("\n"), false));
    }
    rows
}

fn items_of(order: &Obj) -> Vec<Value> {
    order.get("items").and_then(Value::as_array).map(|a| a.iter().filter(|i| !i.is_null()).cloned().collect()).unwrap_or_default()
}

fn commission_line_ids(order: &Obj, commissions: &[Value]) -> Vec<String> {
    let mut ids = Vec::new();
    for i in items_of(order).iter().filter(|i| !is_service_line(i)) {
        if i.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(crate::cart::project::truthy_js) {
            ids.push(crate::body::js_string(&i["id"]));
        }
    }
    for c in commissions {
        if let Some(l) = c.get("line_item_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            if !ids.iter().any(|x| x == l) {
                ids.push(l.to_string());
            }
        }
    }
    ids
}

fn product_meta(item: &Value) -> Value {
    item.get("product").and_then(|p| p.get("metadata")).filter(|m| m.is_object()).cloned().unwrap_or(json!({}))
}

fn item_flags(item: &Value, is_commission: bool) -> Vec<String> {
    let p = product_meta(item);
    let l = item.get("metadata").cloned().unwrap_or(json!({}));
    let mut f = Vec::new();
    if is_commission {
        f.push("Zakázka".into());
    }
    if l.get("ship_fragile") == Some(&Value::Bool(true)) || truthy(p.get("fragile")) {
        f.push("Křehké".into());
    }
    if truthy(p.get("frost_resistant")) {
        f.push("Mrazuvzdorné".into());
    }
    if l.get("ship_class").and_then(Value::as_str) == Some("velke") || p.get("shipping_class").and_then(Value::as_str) == Some("velke") {
        f.push("Velká zásilka".into());
    }
    if is_gift_voucher_product(Some(&p)) {
        f.push("Poukaz".into());
    }
    if truthy(p.get("is_personalized")) {
        f.push("Na míru".into());
    }
    if p.get("clearance") == Some(&Value::Bool(true)) {
        f.push("Poškozený kus".into());
    }
    f
}

fn js_num(n: f64) -> String {
    crate::db::num_json(n).to_string()
}

fn item_details(item: &Value) -> Vec<String> {
    let p = product_meta(item);
    let l = item.get("metadata").cloned().unwrap_or(json!({}));
    let mut d = Vec::new();
    let variant = text(item.get("variant_title"));
    if !is_default_variant(&variant) {
        d.push(variant);
    }
    let (h, w) = (tn(l.get("height")), tn(l.get("width")));
    if truthy(p.get("is_personalized")) && h > 0.0 && w > 0.0 {
        d.push(format!("Rozměr: výška {} cm × šířka {} cm", js_num(h), js_num(w)));
    }
    if is_gift_voucher_product(Some(&p)) {
        match l.get("gift_voucher_kind").and_then(Value::as_str) {
            Some("physical") => d.push("Tištěný poukaz — přibalit".into()),
            Some("electronic") => d.push("Elektronický poukaz (e-mailem)".into()),
            _ => {}
        }
        let r = text(l.get("gift_voucher_recipient_name"));
        if !r.is_empty() {
            d.push(format!("Pro: {r}"));
        }
        let ded = text(l.get("gift_voucher_dedication"));
        if !ded.is_empty() {
            d.push(format!("Věnování: „{ded}“"));
        }
    }
    if p.get("clearance") == Some(&Value::Bool(true)) {
        let damage = text(p.get("clearance_damage"));
        if !damage.is_empty() {
            d.push(format!("Vada: {damage}"));
        }
    }
    d
}

/// `lineRevenueOf`.
fn line_revenue(item: &Value) -> f64 {
    let t = tn(item.get("total"));
    if t > 0.0 { t } else { tn(item.get("unit_price")) * line_quantity_of(item) }
}

fn sheet_items(order: &Obj, commission_ids: &[String]) -> Vec<Value> {
    let currency = order.get("currency_code").and_then(Value::as_str);
    with_packaging_under_products(&items_of(order))
        .iter()
        .map(|item| {
            let service = is_service_line(item);
            let q = line_quantity_of(item);
            let q = if q == 0.0 { 1.0 } else { q };
            let unit = tn(item.get("unit_price"));
            let on_request = !service && unit <= 0.005 && (product_meta(item).get("price_on_request") == Some(&Value::Bool(true)) || item.get("metadata").and_then(|m| m.get("price_on_request")) == Some(&Value::Bool(true)));
            json!({
                "title": if service { Some(text(item.get("title"))).filter(|s| !s.is_empty()).unwrap_or_else(|| "Balné".into()) } else { Some(text(item.get("product_title"))).filter(|s| !s.is_empty()).or_else(|| Some(text(item.get("title"))).filter(|s| !s.is_empty())).unwrap_or_else(|| "Položka".into()) },
                "details": if service { vec![] } else { item_details(item) },
                "quantity": js_num(q),
                "unit_price": if on_request { "po domluvě".to_string() } else { sheet_money(unit, currency) },
                "total": if on_request { "po domluvě".to_string() } else { sheet_money(line_revenue(item), currency) },
                "flags": if service { vec![] } else { item_flags(item, commission_ids.contains(&crate::body::js_string(&item["id"]))) },
                "service": service,
            })
        })
        .collect()
}

fn stage_label(s: &str) -> &'static str {
    match s {
        "confirmed" => "Zadání potvrzeno",
        "in_production" => "Ve výrobě",
        "awaiting_balance" => "Hotová — čeká na doplatek",
        "ready_to_ship" => "Hotová a zaplacená",
        "completed" => "Dokončeno",
        "cancelled" => "Zrušeno",
        _ => "Čeká na potvrzení zadání",
    }
}

/// `readCommissionPieces(metadata, quantity)`.
pub(crate) fn read_pieces(meta: Option<&Value>, quantity: f64) -> Vec<(String, Vec<String>)> {
    let mto = meta.and_then(|m| m.get("made_to_order")).filter(|m| m.is_object());
    let count = (quantity.floor() as i64).max(1) as usize;
    let stored = mto.and_then(|m| m.get("pieces")).and_then(Value::as_array);
    let s = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
    let photos = |v: Option<&Value>| v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().filter(|s| !s.is_empty()).map(str::to_string)).collect()).unwrap_or_default();
    (0..count)
        .map(|i| {
            if let Some(raw) = stored.and_then(|a| a.get(i)).filter(|r| !r.is_null()) {
                return (s(raw.get("specification")), photos(raw.get("photos")));
            }
            if i == 0 && stored.is_none() {
                let spec = Some(s(mto.and_then(|m| m.get("specification")))).filter(|x| !x.is_empty()).unwrap_or_else(|| s(mto.and_then(|m| m.get("note"))));
                return (spec, photos(mto.and_then(|m| m.get("photos"))));
            }
            (String::new(), vec![])
        })
        .collect()
}

fn pieces_of(items: &[&Value], fallback: &str) -> Vec<Value> {
    let raw: Vec<(String, Vec<String>)> = items.iter().flat_map(|i| read_pieces(i.get("metadata"), { let q = line_quantity_of(i); if q == 0.0 { 1.0 } else { q } })).collect();
    let n = raw.len();
    let pieces: Vec<Value> = raw
        .iter()
        .enumerate()
        .map(|(i, (spec, photos))| json!({ "label": if n > 1 { format!("Kus {}", i + 1) } else { "Zadání".into() }, "specification": spec.trim(), "photos": photos }))
        .collect();
    let has = pieces.iter().any(|p| !p["specification"].as_str().unwrap_or("").is_empty() || p["photos"].as_array().is_some_and(|a| !a.is_empty()));
    if (!has && !fallback.is_empty()) || pieces.is_empty() {
        return vec![json!({ "label": "Zadání", "specification": fallback, "photos": [] })];
    }
    pieces
}

/// Částky zakázky (`commissionMoney` — co list potřebuje).
struct Money {
    item_total: f64,
    surcharge: f64,
    deposit_paid_raw: f64,
    balance_paid: f64,
    outstanding: f64,
}

fn commission_money(po: &Value) -> Money {
    let reqs: Vec<Value> = po.get("payment_requests").and_then(Value::as_array).cloned().unwrap_or_default();
    let legacy = po.get("line_item_id").is_none_or(Value::is_null);
    let checkout_extras = if legacy || po.get("line_total").is_none_or(Value::is_null) { 0.0 } else { round2(tn(po.get("original_total")) - tn(po.get("line_total"))).max(0.0) };
    let total = tn(po.get("agreed_total").filter(|v| !v.is_null()).or(po.get("original_total")));
    let paid_of = |t: &str| round2(reqs.iter().filter(|r| r.get("type").and_then(Value::as_str) == Some(t) && r.get("status").and_then(Value::as_str) == Some("paid")).map(|r| tn(r.get("amount"))).sum());
    let outstanding = if po.get("stage").and_then(Value::as_str) == Some("cancelled") {
        0.0
    } else {
        let t = total + tn(po.get("surcharge")) + tn(po.get("shipping_total")) + tn(po.get("packaging_total"));
        let p: f64 = reqs.iter().filter(|r| r.get("status").and_then(Value::as_str) == Some("paid")).map(|r| tn(r.get("amount"))).sum();
        round2((t - p).max(0.0))
    };
    Money { item_total: round2(total - checkout_extras).max(0.0), surcharge: round2(tn(po.get("surcharge"))), deposit_paid_raw: paid_of("deposit"), balance_paid: paid_of("balance"), outstanding }
}

fn production_lines(order: &Obj) -> Vec<Value> {
    order
        .get("payment_collections")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|c| c.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(crate::cart::project::truthy_js))
                .flat_map(|c| c["metadata"].get("production_lines").and_then(Value::as_array).cloned().unwrap_or_default())
                .collect()
        })
        .unwrap_or_default()
}

fn sheet_commissions(order: &Obj, commissions: &[Value], ids: &[String]) -> Vec<Value> {
    let currency = order.get("currency_code").and_then(Value::as_str);
    let money = |v: f64| sheet_money(v, currency);
    let items = items_of(order);
    if !commissions.is_empty() {
        return commissions
            .iter()
            .map(|c| {
                let line = commission_line_of(order, c).cloned();
                let source: Vec<&Value> = if c.get("line_item_id").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
                    line.iter().collect()
                } else {
                    items.iter().filter(|i| !is_service_line(i) && ids.contains(&crate::body::js_string(&i["id"]))).collect()
                };
                let q = { let x = tn(c.get("line_quantity")); if x != 0.0 { x } else { line.as_ref().map(line_quantity_of).unwrap_or(0.0) } };
                let m = commission_money(c);
                let extras = round2(tn(c.get("shipping_total")) + tn(c.get("packaging_total")));
                let mut rows = vec![
                    row("Cena zakázky", if m.item_total > 0.005 { money(m.item_total) } else { "po domluvě (zatím neurčena)".into() }, false),
                    row("Záloha zaplacena", money(m.deposit_paid_raw), false),
                ];
                if m.balance_paid > 0.005 {
                    rows.push(row("Doplatek zaplacen", money(m.balance_paid), false));
                }
                if m.surcharge > 0.005 {
                    rows.push(row("Příplatek", money(m.surcharge), false));
                }
                if extras > 0.005 {
                    rows.push(row("Poštovné a balné (domluvené)", money(extras), false));
                }
                rows.push(row("Zbývá doplatit", if m.outstanding > 0.005 { money(m.outstanding) } else { "nic — zaplaceno".into() }, true));
                let snapshot = text(c.get("line_title"));
                let title = if !snapshot.is_empty() {
                    snapshot
                } else {
                    line.as_ref().map(|l| Some(text(l.get("product_title"))).filter(|s| !s.is_empty()).unwrap_or_else(|| text(l.get("title")))).filter(|s| !s.is_empty()).unwrap_or_else(|| "Zakázka".into())
                };
                let variant = line.as_ref().map(|l| text(l.get("variant_title"))).unwrap_or_default();
                json!({
                    "title": format!("{title}{}{}", if is_default_variant(&variant) { String::new() } else { format!(" — {variant}") }, if q > 1.0 { format!(" · {} ks", js_num(q)) } else { String::new() }),
                    "stage": stage_label(c.get("stage").and_then(Value::as_str).unwrap_or("")),
                    "pieces": pieces_of(&source, &text(c.get("customer_note"))),
                    "internal_note": Some(text(c.get("internal_note"))).filter(|s| !s.is_empty()),
                    "money": rows,
                })
            })
            .collect();
    }
    let lines = production_lines(order);
    let matches = |l: &Value, i: &Value| (l.get("line_item_id").and_then(Value::as_str).is_some_and(|x| !x.is_empty() && Some(x) == i["id"].as_str())) || (l.get("variant_id").and_then(Value::as_str).is_some_and(|x| !x.is_empty() && Some(x) == i["variant_id"].as_str()));
    items
        .iter()
        .filter(|i| !is_service_line(i) && (ids.contains(&crate::body::js_string(&i["id"])) || lines.iter().any(|l| matches(l, i))))
        .map(|i| {
            let planned = lines.iter().find(|l| matches(l, i));
            let price = round2(match planned.and_then(|p| p.get("line_total")) { Some(v) => tn(Some(v)), None => line_revenue(i) });
            let deposit = round2(tn(planned.and_then(|p| p.get("deposit_amount"))));
            let outstanding = round2(price - deposit).max(0.0);
            let q = line_quantity_of(i);
            let variant = text(i.get("variant_title"));
            let title = Some(text(i.get("product_title"))).filter(|s| !s.is_empty()).or_else(|| Some(text(i.get("title"))).filter(|s| !s.is_empty())).unwrap_or_else(|| "Zakázka".into());
            json!({
                "title": format!("{title}{}{}", if is_default_variant(&variant) { String::new() } else { format!(" — {variant}") }, if q > 1.0 { format!(" · {} ks", js_num(q)) } else { String::new() }),
                "stage": stage_label("specification_pending"),
                "pieces": pieces_of(&[i], ""),
                "internal_note": Value::Null,
                "money": [
                    row("Cena zakázky", if price > 0.005 { money(price) } else { "po domluvě (zatím neurčena)".into() }, false),
                    row("Záloha zaplacena", money(deposit), false),
                    row("Zbývá doplatit", if outstanding > 0.005 { money(outstanding) } else { "nic — zaplaceno".into() }, true),
                ],
            })
        })
        .collect()
}

fn is_pickup_provider(id: &str) -> bool {
    id == "pp_osobni-odber_pickup" || id == "pp_pickup_pickup"
}

/// `paymentMethodLabel`.
fn payment_method_label(ids: &[String]) -> &'static str {
    if ids.iter().any(|i| i.starts_with("pp_dobirka")) {
        "Dobírka"
    } else if ids.iter().any(|i| is_pickup_provider(i)) {
        "Při vyzvednutí v provozovně"
    } else if ids.iter().any(|i| i.starts_with("pp_comgate")) {
        "Online — karta nebo převod (ComGate)"
    } else if ids.iter().any(|i| i.starts_with("pp_system")) {
        "Bez platby (0 Kč)"
    } else if !ids.is_empty() {
        "Online platba"
    } else {
        "—"
    }
}

fn payment_rows(order: &Obj, commissions: &[Value], voucher_note: Option<&str>) -> Vec<Value> {
    let currency = order.get("currency_code").and_then(Value::as_str);
    let money = |v: f64| sheet_money(v, currency);
    let cols: Vec<Value> = order.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
    let payments: Vec<Value> = cols.iter().flat_map(|c| c.get("payments").and_then(Value::as_array).cloned().unwrap_or_default()).filter(|p| !p.is_null() && p.get("canceled_at").is_none_or(Value::is_null)).collect();
    let sessions: Vec<Value> = cols.iter().flat_map(|c| c.get("payment_sessions").and_then(Value::as_array).cloned().unwrap_or_default()).filter(|s| !s.is_null() && s.get("status").and_then(Value::as_str) != Some("canceled")).collect();
    let mut providers: Vec<String> = Vec::new();
    for e in payments.iter().chain(sessions.iter()) {
        let p = e.get("provider_id").map(crate::body::js_string).unwrap_or_default();
        if !p.is_empty() && !providers.contains(&p) {
            providers.push(p);
        }
    }
    let total = round2(tn(order.get("total")));
    let captured = payments.iter().any(|p| p.get("captured_at").is_some_and(|v| !v.is_null())) || cols.iter().any(|c| tn(c.get("captured_amount")) > 0.005);
    let paid_at_checkout = round2(
        cols.iter()
            .filter(|c| !c.get("metadata").and_then(|m| m.get("made_to_order_balance")).is_some_and(crate::cart::project::truthy_js))
            .flat_map(|c| c.get("payments").and_then(Value::as_array).cloned().unwrap_or_default())
            .filter(|p| !p.is_null() && p.get("canceled_at").is_none_or(Value::is_null))
            .map(|p| tn(p.get("amount")))
            .sum(),
    );
    let moneys: Vec<Money> = commissions.iter().map(commission_money).collect();
    let is_commission = !commissions.is_empty() || !production_lines(order).is_empty();
    let outstanding = if commissions.is_empty() { round2(total - paid_at_checkout).max(0.0) } else { round2(moneys.iter().map(|m| m.outstanding).sum()) };
    let paid = if commissions.is_empty() { paid_at_checkout } else { round2(moneys.iter().map(|m| m.deposit_paid_raw + m.balance_paid).sum()) };
    let dobirka = providers.iter().any(|p| p.starts_with("pp_dobirka"));
    let pickup = providers.iter().any(|p| is_pickup_provider(p));
    let status = if dobirka && !captured {
        format!("Dobírka — dopravce vybere {}", money(total))
    } else if pickup && !captured {
        format!("Platí při vyzvednutí — {}", money(if outstanding > 0.005 { outstanding } else { total }))
    } else if outstanding <= 0.5 {
        "Zaplaceno".into()
    } else if is_commission {
        format!("Záloha {} zaplacena · zbývá doplatit {}", money(paid), money(outstanding))
    } else if paid > 0.005 {
        format!("Zaplaceno {} · zbývá {}", money(paid), money(outstanding))
    } else {
        "Nezaplaceno — čeká na platbu".into()
    };
    let mut rows = vec![row("Způsob", payment_method_label(&providers).into(), false), row("Stav", status, true)];
    if let Some(n) = voucher_note {
        let mut c = n.chars();
        let cap = c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default();
        rows.push(row("Poukaz", cap, false));
    }
    rows.push(row("Celkem", money(total), true));
    rows
}

fn parcel_slip(order: &Obj, facts: &Value) -> Value {
    let name = text(facts.get("seller.name"));
    let address = text(facts.get("seller.address"));
    if name.is_empty() || address.is_empty() {
        return Value::Null;
    }
    let items: Vec<Value> = items_of(order)
        .iter()
        .filter(|i| !is_service_line(i))
        .map(|i| {
            let m = product_meta(i);
            let maker: Vec<String> = [text(m.get("vyrobce_nazev")), text(m.get("vyrobce_adresa")), text(m.get("vyrobce_email"))].into_iter().filter(|x| !x.is_empty()).collect();
            json!({
                "title": Some(text(i.get("product_title"))).filter(|s| !s.is_empty()).or_else(|| Some(text(i.get("title"))).filter(|s| !s.is_empty())).unwrap_or_else(|| "Položka".into()),
                "code": Some(text(i.get("variant_sku"))).filter(|s| !s.is_empty()),
                "maker": if text(m.get("vyrobce_nazev")).is_empty() { Value::Null } else { json!(maker.join(", ")) },
            })
        })
        .collect();
    if items.is_empty() {
        return Value::Null;
    }
    json!({ "manufacturer": { "name": name, "address": address, "email": text(facts.get("seller.email")) }, "items": items })
}

/// `voucherNoteForOrder` — „uhrazeno dárkovým poukazem KOD (500 Kč)“.
pub async fn voucher_note(ctx: &Ctx, order_id: &str) -> Option<String> {
    let rows: Vec<(Option<String>, f64)> = sqlx::query_as(
        "select v.code, r.amount::float8 from gift_voucher_redemption r left join gift_voucher v on v.id = r.voucher_id where r.order_id = $1 and r.deleted_at is null and r.reversed_at is null order by r.created_at",
    )
    .bind(order_id)
    .fetch_all(&ctx.db)
    .await
    .ok()?;
    let parts: Vec<String> = rows
        .into_iter()
        .filter_map(|(code, amount)| {
            let code = code.unwrap_or_default().trim().to_string();
            if code.is_empty() {
                return None;
            }
            Some(if amount > 0.005 { format!("{code} ({} Kč)", crate::jobs::cas::cs_money((amount + 0.5).floor(), "CZK").trim_end_matches("Kč").trim_end_matches('\u{a0}').trim_end_matches(",00")) } else { code })
        })
        .collect();
    match parts.len() {
        0 => None,
        1 => Some(format!("uhrazeno dárkovým poukazem {}", parts[0])),
        _ => Some(format!("uhrazeno dárkovými poukazy {}", parts.join(", "))),
    }
}

/// `loadWorkshopSheet` → (data listu, objednávka).
pub async fn sheet(ctx: &Ctx, order_id: &str) -> anyhow::Result<Option<(Value, Obj)>> {
    let Some(order) = graph::order(&ctx.db, order_id, FIELDS).await? else { return Ok(None) };
    let (pos, reqs) = commissions_with_requests(ctx, order_id).await?;
    let commissions: Vec<Value> = pos
        .into_iter()
        .map(|mut p| {
            let own: Vec<Value> = reqs.iter().filter(|r| r.get("production_order_id") == p.get("id")).cloned().map(Value::Object).collect();
            p.insert("payment_requests".into(), Value::Array(own));
            Value::Object(p)
        })
        .collect();
    let note = voucher_note(ctx, order_id).await;
    let facts = legal::live_facts(ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
    let ids = commission_line_ids(&order, &commissions);
    let meta = order.get("metadata").cloned().unwrap_or(Value::Null);
    let customer_note = [text(meta.get("customer_note")), text(meta.get("order_note")), text(meta.get("note"))].into_iter().find(|s| !s.is_empty());
    let data = json!({
        "number": order.get("display_id").map(crate::body::js_string).unwrap_or_default(),
        "placed_at": czech_date_time(order.get("created_at")),
        "customer": customer_rows(&order),
        "items": sheet_items(&order, &ids),
        "commissions": sheet_commissions(&order, &commissions, &ids),
        "payment": payment_rows(&order, &commissions, note.as_deref()),
        "customer_note": customer_note,
        "admin_note": Some(text(meta.get("admin_note"))).filter(|s| !s.is_empty()),
        "parcel_slip": parcel_slip(&order, &facts),
    });
    Ok(Some((data, order)))
}

/// `buildWorkshopSheet` → (PDF, název souboru).
pub async fn build(ctx: &Ctx, order_id: &str) -> anyhow::Result<Option<(Vec<u8>, String)>> {
    let Some((data, order)) = sheet(ctx, order_id).await? else { return Ok(None) };
    let mut photos: Vec<String> = Vec::new();
    for c in data["commissions"].as_array().into_iter().flatten() {
        for p in c["pieces"].as_array().into_iter().flatten() {
            for u in p["photos"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                if !photos.iter().any(|x| x == u) {
                    photos.push(u.to_string());
                }
            }
        }
    }
    let images = documents::fetch_images(ctx, &photos).await;
    let created = order.get("created_at").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| crate::db::iso(chrono::Utc::now()));
    let bytes = documents::render_pdf(ctx, "workshop-sheet", &data, Some(&images), Some(&created)).await?;
    let disp: String = order.get("display_id").map(crate::body::js_string).unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    Ok(Some((bytes, format!("objednavka-{}-dilna.pdf", if disp.is_empty() { "bez-cisla".to_string() } else { disp }))))
}

/// `storeWorkshopSheet` + kontrola z `merchant-notifications` (`workshopSheetAttachments`):
/// příloha jen s https adresou, která jde stáhnout. Nikdy nevyhodí.
pub async fn attachments(ctx: &Ctx, order_id: &str) -> Vec<Attachment> {
    let stored = async {
        let Some((bytes, filename)) = build(ctx, order_id).await? else { return anyhow::Ok(None) };
        let safe: String = order_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
        let sha = documents::sha256_hex(&bytes);
        let key = format!("orders/{safe}/dilna/{}-{}.pdf", filename.trim_end_matches(".pdf"), &sha[..16]);
        let url = if private_files::private_exists(&ctx.http, &key).await.map_err(|e| anyhow::anyhow!(e))? {
            private_files::private_file_url(&key)
        } else {
            private_files::private_put(&ctx.http, &key, bytes, "application/pdf").await.map_err(|e| anyhow::anyhow!(e))?
        };
        Ok(Some(Attachment { filename, url }))
    }
    .await;
    match stored {
        Ok(None) => vec![],
        Ok(Some(a)) => {
            if !a.url.to_ascii_lowercase().starts_with("https://") {
                tracing::warn!("[list pro dílnu] PDF objednávky {order_id} nemá https adresu (úložiště bez veřejné domény) — e-mail odejde bez přílohy.");
                return vec![];
            }
            let (ok, failed) = legal::check_attachment_urls(ctx, std::slice::from_ref(&a)).await;
            for (_, reason) in failed {
                tracing::warn!("[list pro dílnu] PDF objednávky {order_id} není ke stažení ({reason}) — e-mail odejde bez přílohy.");
            }
            ok
        }
        Err(e) => {
            tracing::error!("[list pro dílnu] PDF objednávky {order_id} se nepodařilo vytvořit: {e} — e-mail odejde bez přílohy.");
            vec![]
        }
    }
}
