//! PDF doklady k objednávce: Potvrzení objednávky a Potvrzení zakázky
//! (`backend/src/lib/potvrzeni-zakazky*.ts`), jejich uložení v soukromém úložišti
//! (`potvrzeni-zakazky/store.ts`) a adresa v objednávce (`lib/order-documents.ts`).
//!
//! ## Kde se PDF vykresluje
//!
//! Data dokladu (`confirmationFieldsFor` — čisté mapování objednávky, zakázky, profilu
//! výroby a právních údajů na texty) skládá Rust. **Vykresluje storefront**
//! (`POST /api/internal/pdf/render`, `storefront/src/lib/pdf/`) stejným kódem
//! pdf-lib, jaký měla Medusa — stejně jako e-maily. Proč ne čistý Rust: Medusa
//! vyrábí PDF deterministicky a jeho sha256 je součástí dokladu (neměnnost v úložišti:
//! stejný obsah = stejný soubor, jiný obsah = nová verze vedle staré). Jiný
//! vykreslovač by i u stejného obsahu dal jiné bajty, takže každé nové vykreslení
//! staré objednávky by založilo „novou verzi“ smlouvy. Totéž písmo (Sansation),
//! zalamování i rozvržení by v Rustu znamenalo přepsat pdf-lib + fontkit.
//!
//! Fotky zadání stahuje Rust (soukromé adresy umí podepsat jen backend) a posílá je
//! storefrontu v `images`.

use std::time::Duration;

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::{
    confirmation::{commissions_with_requests, ext_url},
    graph,
    legal::{self, Attachment},
};
use crate::{
    cart::project::truthy_js,
    provoz::{
        customer_email::{is_service_line, to_number},
        Ctx,
    },
    store::private_files,
};

type Obj = Map<String, Value>;

pub const NEUVEDENO: &str = "neuvedeno";
pub const ORDER_CONFIRMATION_SLUG: &str = "potvrzeni-objednavky";
pub const COMMISSION_CONFIRMATION_SLUG: &str = "potvrzeni-zakazky";

/// `Math.round(x * 100) / 100` (JS: polovina nahoru, i u záporných).
pub fn round2(x: f64) -> f64 {
    (x * 100.0 + 0.5).floor() / 100.0
}

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(|s| s.trim().to_string()).unwrap_or_default()
}

fn or_default(v: Option<&Value>) -> String {
    let t = text(v);
    if t.is_empty() { NEUVEDENO.into() } else { t }
}

fn tn(v: Option<&Value>) -> f64 {
    to_number(v)
}

fn present(v: Option<&Value>) -> bool {
    v.is_some_and(|v| !v.is_null())
}

/// `formatCzechMoney` — `1 234,50` (tisíce oddělené NBSP, ať se částka nezalomí).
pub fn czech_money(v: f64) -> String {
    let s = crate::jobs::cas::cs_money(v, "CZK");
    s.trim_end_matches("Kč").trim_end_matches('\u{a0}').replace('\u{202f}', "\u{a0}")
}

/// `formatCzechDateTime` — `5. 12. 2026 09:07` v Praze, jinak „neuvedeno“.
pub fn czech_date_time(v: Option<&Value>) -> String {
    match legal::parse_time(v) {
        Some(t) => {
            let l = legal::prague_local(t);
            l.format("%-d. %-m. %Y %H:%M").to_string()
        }
        None => NEUVEDENO.into(),
    }
}

fn is_default_variant_title(t: &str) -> bool {
    let l = t.to_lowercase();
    t.is_empty() || l == "default" || l == "default variant" || l == "default title"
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

fn address_line(a: Option<&Value>) -> String {
    let Some(a) = a.filter(|a| a.is_object()) else { return String::new() };
    let g = |k: &str| text(a.get(k));
    [g("company"), g("address_1"), g("address_2"), [g("postal_code"), g("city")].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ")]
        .into_iter()
        .filter(|x| !x.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

/// `vatNoteFor`.
fn vat_note(status: Option<&Value>) -> (String, Option<String>) {
    let raw = text(status);
    let v = raw.to_lowercase();
    if v.is_empty() {
        return (String::new(), Some("Právní údaj „DPH\" (vat.status) není vyplněný — Potvrzení zakázky o DPH nic neříká. Doplňte ho v administraci → Právní údaje.".into()));
    }
    if v.starts_with("ne") {
        return (", nejsme plátci DPH".into(), None);
    }
    if v.starts_with("ano") {
        return (" včetně DPH".into(), None);
    }
    (String::new(), Some(format!("Právní údaj „DPH\" („{raw}\") nezačíná „ne\" ani „ano\" — Potvrzení zakázky o DPH nic neříká.")))
}

fn provider_label(p: &str) -> Option<&'static str> {
    if p.starts_with("pp_comgate") {
        Some("online přes platební bránu ComGate")
    } else if p.starts_with("pp_dobirka") {
        Some("dobírka")
    } else if p.starts_with("pp_system") {
        Some("bez online platby")
    } else {
        None
    }
}

/// `briefPhotosOf(items, notes, 3)`.
fn brief_photos(items: &[&Value], notes: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |v: Option<&Value>| {
        let u = text(v);
        if u.to_ascii_lowercase().starts_with("https://") && !out.contains(&u) {
            out.push(u);
        }
    };
    for it in items {
        if let Some(photos) = it.get("metadata").and_then(|m| m.get("made_to_order")).filter(|m| m.is_object()).and_then(|m| m.get("photos")).and_then(Value::as_array) {
            for p in photos {
                push(Some(p));
            }
        }
    }
    for n in notes {
        if n.get("created_by").and_then(Value::as_str) != Some("customer") {
            continue;
        }
        if let Some(imgs) = n.get("images").and_then(Value::as_array) {
            for i in imgs {
                push(Some(i));
            }
        }
        push(n.get("image_url"));
    }
    out.truncate(3);
    out
}

/// `isDepositRequest`.
pub fn is_deposit_request(r: &Value) -> bool {
    r.get("type").and_then(Value::as_str) == Some("deposit") || r.get("idempotency_key").and_then(Value::as_str).is_some_and(|k| k.starts_with("deposit:"))
}

/// `commissionMoney(po, requests).deposit_paid` (`lib/made-to-order/commission-money.ts`).
pub fn commission_deposit_paid(po: &Value, requests: &[Value]) -> f64 {
    let legacy = !present(po.get("line_item_id"));
    let checkout_extras = if legacy || !present(po.get("line_total")) { 0.0 } else { round2(tn(po.get("original_total")) - tn(po.get("line_total"))).max(0.0) };
    let agreed_extras = round2(tn(po.get("shipping_total")) + tn(po.get("packaging_total")));
    let extras_total = round2(checkout_extras + agreed_extras);
    let extras_paid = extras_total.min(round2(tn(po.get("order_extras_paid"))).max(0.0));
    let deposit_raw = round2(requests.iter().filter(|r| r.get("type").and_then(Value::as_str) == Some("deposit") && r.get("status").and_then(Value::as_str) == Some("paid")).map(|r| tn(r.get("amount"))).sum());
    round2(deposit_raw - extras_paid).max(0.0)
}

/// `confirmationFieldsFor` → (pole dokladu, varování).
pub fn confirmation_fields(ctx: &Ctx, order: &Obj, po: Option<&Value>, profile: Option<&Value>, facts: &Value, notes: &[Value]) -> (Value, Vec<String>) {
    let mut warnings: Vec<String> = Vec::new();
    let meta = order.get("metadata").cloned().filter(|m| m.is_object()).unwrap_or(json!({}));
    let items: Vec<&Value> = order.get("items").and_then(Value::as_array).map(|a| a.iter().filter(|i| !i.is_null()).collect()).unwrap_or_default();
    let goods: Vec<&Value> = items.iter().copied().filter(|i| !is_service_line(i)).collect();
    let services: Vec<&Value> = items.iter().copied().filter(|i| is_service_line(i)).collect();
    let je_zakazka = po.is_some();
    let po_v = po.cloned().unwrap_or(Value::Null);
    let line_item_id = po_v.get("line_item_id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let per_commission = line_item_id.is_some();
    let own_line: Option<&Value> = line_item_id.as_ref().and_then(|lid| goods.iter().copied().find(|i| i.get("id").and_then(Value::as_str) == Some(lid.as_str())));
    let commission_lines: Vec<&Value> = if per_commission { own_line.into_iter().collect() } else { goods.iter().copied().filter(|i| legal::is_made_to_order_item(i)).collect() };
    let other_lines: Vec<&Value> = if per_commission {
        goods.iter().copied().filter(|i| own_line.is_none_or(|o| !std::ptr::eq(*i, o))).collect()
    } else {
        goods.iter().copied().filter(|i| !legal::is_made_to_order_item(i)).collect()
    };
    let per_item = per_commission && goods.len() > 1;
    if per_commission && own_line.is_none() {
        warnings.push(format!("Řádek objednávky {} k zakázce v objednávce není (odebraný úpravou?) — PDF bere název a cenu ze snímku zakázky.", line_item_id.clone().unwrap_or_default()));
    }

    let created = legal::parse_time(order.get("created_at"));
    let terms_raw = legal::order_document_version("obchodni-podminky", meta.get("terms_version"), created);
    let placed_iso = created.map(|t| t.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()).unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into());
    if created.is_none() {
        warnings.push("Objednávka nemá datum vytvoření — PDF ho uvádí jako „neuvedeno\".".into());
    }

    let register = text(facts.get("seller.register"));
    if register.is_empty() {
        warnings.push("Právní údaj „seller.register\" (úřad vedoucí živnostenský rejstřík) chybí — dokument uvede zápis bez úřadu (§ 435 OZ).".into());
    }
    let seller = json!({
        "brand": "Family of Move",
        "name": or_default(facts.get("seller.name")),
        "address": or_default(facts.get("seller.address")),
        "ico": or_default(facts.get("seller.ico")),
        "email": or_default(facts.get("seller.email")),
        "phone": or_default(facts.get("seller.phone")),
        "register": register_line(&register),
    });
    for k in ["seller.name", "seller.address", "seller.ico", "seller.email", "seller.phone"] {
        if text(facts.get(k)).is_empty() {
            warnings.push(format!("Právní údaj „{k}\" chybí — v Potvrzení zakázky je „neuvedeno\"."));
        }
    }

    let bill = order.get("billing_address").filter(|a| !a.is_null());
    let ship = order.get("shipping_address").filter(|a| !a.is_null());
    let cust = order.get("customer").filter(|a| !a.is_null());
    let first = |vals: [Option<&Value>; 3]| vals.into_iter().flatten().find(|v| v.as_str().is_some_and(|s| !s.is_empty())).cloned();
    let customer = json!({
        "name": Some(name_of(&[bill, ship, cust])).filter(|s| !s.is_empty()).unwrap_or_else(|| NEUVEDENO.into()),
        "address": Some(address_line(bill)).filter(|s| !s.is_empty()).or_else(|| Some(address_line(ship)).filter(|s| !s.is_empty())).unwrap_or_else(|| NEUVEDENO.into()),
        "email": or_default(first([order.get("email"), cust.and_then(|c| c.get("email")), None]).as_ref()),
        "phone": or_default(first([bill.and_then(|a| a.get("phone")), ship.and_then(|a| a.get("phone")), cust.and_then(|c| c.get("phone"))]).as_ref()),
    });

    let titled: Vec<(String, String)> = commission_lines
        .iter()
        .map(|i| {
            let t = Some(text(i.get("product_title"))).filter(|s| !s.is_empty()).or_else(|| Some(text(i.get("title"))).filter(|s| !s.is_empty())).unwrap_or_else(|| NEUVEDENO.into());
            let v = text(i.get("variant_title"));
            let suffix = if is_default_variant_title(&v) { String::new() } else { format!(" — {v}") };
            let q = tn(i.get("quantity"));
            (t, if q > 1.0 { format!("{suffix} · {} ks", crate::db::num_json(q)) } else { suffix })
        })
        .collect();
    let snap_q = tn(po_v.get("line_quantity"));
    let snap_t = text(po_v.get("line_title"));
    let product = if titled.len() == 1 {
        json!({ "title": titled[0].0, "variant_suffix": titled[0].1 })
    } else if titled.len() > 1 {
        json!({ "title": titled.iter().map(|(t, s)| format!("{t}{s}")).collect::<Vec<_>>().join("; "), "variant_suffix": "" })
    } else if per_commission && !snap_t.is_empty() {
        json!({ "title": snap_t, "variant_suffix": if snap_q > 1.0 { format!(" · {} ks", crate::db::num_json(snap_q)) } else { String::new() } })
    } else {
        json!({ "title": NEUVEDENO, "variant_suffix": "" })
    };
    if je_zakazka && titled.is_empty() && product["title"] == NEUVEDENO {
        warnings.push("Objednávka nemá žádný zakázkový řádek — PDF uvádí výrobek jako „neuvedeno\".".into());
    }
    let specs: Vec<String> = commission_lines
        .iter()
        .map(|i| match i.get("metadata").and_then(|m| m.get("made_to_order")).filter(|m| m.is_object()) {
            Some(m) => Some(text(m.get("specification"))).filter(|s| !s.is_empty()).unwrap_or_else(|| text(m.get("note"))),
            None => String::new(),
        })
        .filter(|s| !s.is_empty())
        .collect();
    let brief_text = Some(text(po_v.get("customer_note"))).filter(|s| !s.is_empty()).or_else(|| Some(specs.join("\n\n")).filter(|s| !s.is_empty())).unwrap_or_else(|| NEUVEDENO.into());
    let brief = json!({ "text": brief_text, "photos": brief_photos(if per_commission { &commission_lines } else { &items }, notes) });

    let currency_code = order
        .get("currency_code")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| po_v.get("currency_code").and_then(Value::as_str).filter(|s| !s.is_empty()))
        .unwrap_or("czk")
        .to_lowercase();
    let currency = if currency_code == "czk" { "Kč".to_string() } else { currency_code.to_uppercase() };
    let sum = |lines: &[&Value]| round2(lines.iter().map(|i| tn(i.get("total"))).sum());
    let item_total = if per_commission && present(po_v.get("line_total")) { round2(tn(po_v.get("line_total"))) } else { sum(&commission_lines) };
    let other_total = sum(&other_lines);
    let shipping_total = round2(tn(order.get("shipping_total")) + sum(&services));
    let total = if per_item { item_total } else { round2(tn(order.get("total"))) };
    let ship_names: Vec<String> = order.get("shipping_methods").and_then(Value::as_array).map(|a| a.iter().map(|m| text(m.get("name"))).filter(|s| !s.is_empty()).collect()).unwrap_or_default();
    let shipping = json!({ "method": if ship_names.is_empty() { NEUVEDENO.to_string() } else { ship_names.join(", ") } });

    let requests: Vec<Value> = po_v.get("payment_requests").and_then(Value::as_array).cloned().unwrap_or_default();
    let deposit_request = requests.iter().find(|r| is_deposit_request(r));
    let collections: Vec<Value> = order.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
    let checkout = if je_zakazka { collections.iter().find(|c| c.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy_js)) } else { collections.first() };
    let collection_paid = checkout.is_some_and(|c| {
        ["authorized", "completed", "captured"].contains(&c.get("status").and_then(Value::as_str).unwrap_or("").to_lowercase().as_str())
            || c.get("payments").and_then(Value::as_array).is_some_and(|p| !p.is_empty())
    });
    let deposit_paid = deposit_request.is_some_and(|r| r.get("status").and_then(Value::as_str) == Some("paid"));
    let paid = if deposit_paid {
        if per_item { commission_deposit_paid(&po_v, &requests) } else { round2(tn(deposit_request.and_then(|r| r.get("amount")))) }
    } else if collection_paid && !per_item {
        round2(tn(checkout.and_then(|c| c.get("amount"))))
    } else {
        0.0
    };
    if je_zakazka && !deposit_paid && !collection_paid {
        warnings.push("Záloha u zakázky zatím není zaplacená — PDF uvádí zaplaceno 0 a datum platby „neuvedeno\".".into());
    }
    let dep_pct = tn(po_v.get("deposit_percentage"));
    let contractual = if present(po_v.get("deposit_amount")) {
        Some(round2(tn(po_v.get("deposit_amount"))))
    } else if dep_pct > 0.0 {
        Some(item_total.min(round2(item_total * dep_pct / 100.0)))
    } else {
        None
    };
    let balance = round2((total - paid).max(0.0));
    let provider_ids: Vec<String> = collections
        .iter()
        .flat_map(|c| c.get("payment_sessions").and_then(Value::as_array).cloned().unwrap_or_default())
        .filter(|s| !s.is_null() && s.get("status").and_then(Value::as_str) != Some("canceled"))
        .map(|s| s.get("provider_id").map(crate::body::js_string).unwrap_or_default())
        .collect();
    let method = provider_ids
        .iter()
        .find_map(|p| provider_label(p))
        .map(str::to_string)
        .or_else(|| Some(text(deposit_request.and_then(|r| r.get("selected_method")))).filter(|s| !s.is_empty()).map(|m| format!("platební metoda {m}")))
        .unwrap_or_else(|| NEUVEDENO.into());
    let price = json!({
        "currency": currency,
        "item": czech_money(item_total),
        "other": if !per_item && !other_lines.is_empty() { json!(czech_money(other_total)) } else { Value::Null },
        "shipping": czech_money(shipping_total),
        "total": czech_money(total),
        "paid": czech_money(paid),
        "deposit": contractual.map(czech_money).unwrap_or_else(|| NEUVEDENO.into()),
        "balance": czech_money(balance),
        "per_item": per_item,
        "note": if per_item { json!(format!("Objednávka obsahuje další položky; doprava a balné {} {currency} se platí jednou s objednávkou.", czech_money(shipping_total))) } else { Value::Null },
    });
    if je_zakazka && contractual.is_none() {
        warnings.push("Produkční objednávka nemá smluvní zálohu (deposit_amount ani deposit_percentage) — PDF uvádí „neuvedeno\".".into());
    }
    let deposit = json!({
        "method": method,
        "paid_at": if je_zakazka {
            if deposit_paid { czech_date_time(deposit_request.and_then(|r| r.get("paid_at"))) } else { NEUVEDENO.into() }
        } else if collection_paid { czech_date_time(order.get("created_at")) } else { NEUVEDENO.into() },
    });
    let days = |v: Option<&Value>| {
        let n = tn(v);
        if n > 0.0 && present(v) { format!("{}", (n + 0.5).floor() as i64) } else { NEUVEDENO.into() }
    };
    let mto = json!({
        "deposit": if present(po_v.get("deposit_percentage")) { crate::db::num_json((dep_pct * 100.0 + 0.5).floor() / 100.0).to_string().replace('.', ",") } else { NEUVEDENO.into() },
        "lead_time_min": days(profile.and_then(|p| p.get("production_time_min_days"))),
        "lead_time_max": days(profile.and_then(|p| p.get("production_time_max_days"))),
    });
    if je_zakazka && mto["lead_time_max"] == NEUVEDENO {
        warnings.push("Profil výroby nemá lhůtu dokončení (production_time_max_days) — PDF uvádí „neuvedeno\".".into());
    }
    let (vat, vat_warning) = vat_note(facts.get("vat.status"));
    if let Some(w) = vat_warning {
        warnings.push(w);
    }
    let recorded = text(meta.get("terms_recorded_at"));
    let terms_at = if recorded.is_empty() { text(meta.get("terms_accepted_at")) } else { recorded.clone() };
    let mto_ack = text(meta.get("made_to_order_ack_at"));
    let consent = json!({
        "terms_at": if terms_at.is_empty() { NEUVEDENO.into() } else { czech_date_time(Some(&json!(terms_at))) },
        "mto_at": if mto_ack.is_empty() { NEUVEDENO.into() } else { czech_date_time(Some(&json!(if recorded.is_empty() { mto_ack.clone() } else { recorded.clone() }))) },
    });
    if terms_at.is_empty() {
        warnings.push("Objednávka nemá čas souhlasu s OP (terms_accepted_at) — PDF uvádí „neuvedeno\".".into());
    }
    if je_zakazka && mto_ack.is_empty() {
        warnings.push("Objednávka nemá poučení o zakázce (made_to_order_ack_at) — PDF uvádí „neuvedeno\".".into());
    }
    let kind = if je_zakazka { "zakazka" } else { "objednavka" };
    let confirmation_items: Vec<Value> = goods
        .iter()
        .map(|i| {
            let nazev = Some(text(i.get("product_title"))).filter(|s| !s.is_empty()).or_else(|| Some(text(i.get("title"))).filter(|s| !s.is_empty())).unwrap_or_else(|| NEUVEDENO.into());
            let varianta = text(i.get("variant_title"));
            let q = tn(i.get("quantity"));
            let m = if q == 0.0 { 1 } else { q.trunc() as i64 };
            json!({
                "title": if is_default_variant_title(&varianta) { nazev } else { format!("{nazev} — {varianta}") },
                "quantity": if m > 1 { format!("{m}×") } else { String::new() },
                "amount": czech_money(tn(i.get("total"))),
            })
        })
        .collect();
    let dispatch = Some(text(facts.get("delivery.dispatchTime"))).filter(|s| !s.is_empty()).unwrap_or_else(|| NEUVEDENO.into());
    if kind == "objednavka" && dispatch == NEUVEDENO {
        warnings.push("Chybí údaj „delivery.dispatchTime\" — potvrzení objednávky uvádí lhůtu odeslání jako „neuvedeno\".".into());
    }
    let return_cost = text(facts.get("withdrawal.returnCostEstimate"));
    if kind == "objednavka" && return_cost.is_empty() {
        warnings.push("Chybí údaj „withdrawal.returnCostEstimate\" — potvrzení objednávky neuvede odhad nákladů na vrácení (§ 1820 odst. 1 písm. g) OZ).".into());
    }
    let fields = json!({
        "kind": kind,
        "items": confirmation_items,
        "delivery": { "dispatch": dispatch, "return_cost": return_cost },
        "order": {
            "number": order.get("display_id").filter(|v| !v.is_null()).map(|d| format!("#{}", crate::body::js_string(d))).unwrap_or_else(|| NEUVEDENO.into()),
            "placed_at": czech_date_time(order.get("created_at")),
            "confirmed_at": czech_date_time(po_v.get("created_at")),
            "placed_at_iso": placed_iso,
        },
        "terms": {
            "version": terms_raw.as_deref().map(legal::format_version_date).unwrap_or_else(|| NEUVEDENO.into()),
            "version_raw": terms_raw,
        },
        "seller": seller,
        "customer": customer,
        "product": product,
        "brief": brief,
        "shipping": shipping,
        "price": price,
        "deposit": deposit,
        "mto": mto,
        "vat": { "note": vat },
        "links": { "complaints": legal::page_url(ctx, "reklamacni-rad"), "withdrawal": legal::page_url(ctx, "odstoupeni-od-smlouvy") },
        "consent": consent,
    });
    (fields, warnings)
}

// ── vykreslení a uložení ────────────────────────────────────────────────────────

/// `POST {storefront}/api/internal/pdf/render` → bajty PDF.
pub async fn render_pdf(ctx: &Ctx, document: &str, input: &Value, images: Option<&Map<String, Value>>, created_at: Option<&str>) -> anyhow::Result<Vec<u8>> {
    let base = ctx.cfg.storefront_internal_url.as_deref().or(ctx.cfg.storefront_public_url.as_deref()).map(|u| u.trim_end_matches('/').to_string());
    let (Some(base), Some(secret)) = (base, ctx.cfg.service_pair_secret.clone()) else {
        anyhow::bail!("Vykreslování PDF ve storefrontu není nastavené — chybí STOREFRONT_INTERNAL_URL/STOREFRONT_PUBLIC_URL nebo SERVICE_PAIR_SECRET.");
    };
    let mut body = json!({ "document": document, "input": input });
    if let Some(i) = images {
        body["images"] = Value::Object(i.clone());
    }
    if let Some(c) = created_at {
        body["created_at"] = json!(c);
    }
    let url = format!("{base}/api/internal/pdf/render");
    let res = ctx.http.post(&url).bearer_auth(secret).json(&body).timeout(Duration::from_secs(60)).send().await.map_err(|e| anyhow::anyhow!("Storefront nevykreslil PDF ({url}): {e}"))?;
    let status = res.status();
    let bytes = res.bytes().await?.to_vec();
    if !status.is_success() {
        anyhow::bail!("Storefront nevykreslil PDF: HTTP {} {}", status.as_u16(), String::from_utf8_lossy(&bytes).chars().take(200).collect::<String>());
    }
    Ok(bytes)
}

pub fn sha256_hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

fn line_suffix(line: Option<&str>) -> String {
    line.map(|l| format!("-{}", l.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect::<String>())).unwrap_or_default()
}

pub struct Stored {
    pub key: String,
    pub url: String,
    pub sha256: String,
    pub uploaded: bool,
}

/// `storeCommissionConfirmation` — pevný klíč `orders/<id>/<slug>[-<řádek>].pdf`; jiný obsah
/// než minule = nová verze vedle (`…-<sha8>.pdf`), nikdy přepsání.
pub async fn store_confirmation(ctx: &Ctx, order_id: &str, bytes: Vec<u8>, previous: (Option<String>, Option<String>, Option<String>), line: Option<&str>, slug: &str) -> anyhow::Result<Stored> {
    let sha = sha256_hex(&bytes);
    let fixed = format!("orders/{order_id}/{slug}{}.pdf", line_suffix(line));
    let (prev_key, prev_url, prev_sha) = previous;
    let exists = private_files::private_exists(&ctx.http, &fixed).await.map_err(|e| anyhow::anyhow!(e))?;
    if prev_sha.as_deref() == Some(sha.as_str()) {
        let key = prev_key.filter(|k| !k.is_empty()).unwrap_or(fixed);
        let url = prev_url.filter(|u| !u.is_empty()).unwrap_or_else(|| private_files::private_file_url(&key));
        return Ok(Stored { key, url, sha256: sha, uploaded: false });
    }
    let key = if !exists { fixed.clone() } else { format!("orders/{order_id}/{slug}{}-{}.pdf", line_suffix(line), &sha[..8]) };
    if key != fixed && private_files::private_exists(&ctx.http, &key).await.map_err(|e| anyhow::anyhow!(e))? {
        return Ok(Stored { url: private_files::private_file_url(&key), key, sha256: sha, uploaded: false });
    }
    let url = private_files::private_put(&ctx.http, &key, bytes, "application/pdf").await.map_err(|e| anyhow::anyhow!(e))?;
    Ok(Stored { key, url, sha256: sha, uploaded: true })
}

/// Pole objednávky pro doklady (`lib/potvrzeni-zakazky.ts` `ORDER_FIELDS`).
pub const ORDER_FIELDS: &[&str] = &[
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
    "items.product.categories.handle",
    "shipping_address.*",
    "billing_address.*",
    "customer.*",
    "shipping_methods.*",
    "payment_collections.amount",
    "payment_collections.status",
    "payment_collections.metadata",
    "payment_collections.payments.id",
    "payment_collections.payment_sessions.provider_id",
    "payment_collections.payment_sessions.status",
];

pub struct Context {
    pub order: Obj,
    pub production_order: Option<Value>,
    pub profile: Option<Value>,
    pub notes: Vec<Value>,
    pub commissions: Vec<Value>,
}

/// `commissionLineOf(order, po)`.
pub fn commission_line_of<'a>(order: &'a Obj, po: &Value) -> Option<&'a Value> {
    let items: Vec<&Value> = order.get("items").and_then(Value::as_array).map(|a| a.iter().filter(|i| !i.is_null() && !is_service_line(i)).collect()).unwrap_or_default();
    if let Some(lid) = po.get("line_item_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        return items.into_iter().find(|i| i.get("id").and_then(Value::as_str) == Some(lid));
    }
    items.iter().copied().find(|i| i.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy_js)).or(items.first().copied())
}

/// `loadConfirmationContext`.
pub async fn load_context(ctx: &Ctx, order_id: &str, production_order_id: Option<&str>) -> anyhow::Result<Option<Context>> {
    let Some(order) = graph::order(&ctx.db, order_id, ORDER_FIELDS).await? else { return Ok(None) };
    let (pos, reqs) = commissions_with_requests(ctx, order_id).await?;
    let commissions: Vec<Value> = pos.into_iter().map(Value::Object).collect();
    let picked = match production_order_id {
        Some(id) => Some(commissions.iter().find(|c| c["id"].as_str() == Some(id)).cloned().ok_or_else(|| anyhow::anyhow!("Zakázka k této objednávce nebyla nalezena."))?),
        None if commissions.is_empty() => None,
        None if commissions.len() == 1 => Some(commissions[0].clone()),
        None => anyhow::bail!("Objednávka má víc zakázek — vyberte, které se to týká."),
    };
    let production_order = picked.map(|mut p| {
        let own: Vec<Value> = reqs.iter().filter(|r| r.get("production_order_id") == p.get("id")).cloned().map(Value::Object).collect();
        p["payment_requests"] = Value::Array(own);
        p
    });
    let own_line = production_order.as_ref().and_then(|p| commission_line_of(&order, p)).cloned();
    let items: Vec<Value> = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let mto_items: Vec<Value> = match &own_line {
        Some(l) => vec![l.clone()],
        None => items.iter().filter(|i| i.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy_js)).cloned().collect(),
    };
    let mut profile = None;
    for it in if mto_items.is_empty() { &items } else { &mto_items } {
        let Some(pid) = it.get("product_id").and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue };
        let Some(pp) = sqlx::query("select * from product_production_profile where product_id = $1 and deleted_at is null order by created_at limit 1").bind(pid).fetch_optional(&ctx.db).await?.as_ref().map(crate::db::row_json) else { continue };
        let vp = match it.get("variant_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(vid) => sqlx::query("select * from variant_production_profile where variant_id = $1 and deleted_at is null order by created_at limit 1").bind(vid).fetch_optional(&ctx.db).await?.as_ref().map(crate::db::row_json),
            None => None,
        };
        let pick = |o: &str, b: &str| vp.as_ref().and_then(|v| v.get(o)).filter(|x| !x.is_null()).cloned().unwrap_or_else(|| pp.get(b).cloned().unwrap_or(Value::Null));
        profile = Some(json!({
            "production_time_min_days": pick("production_time_min_days_override", "production_time_min_days"),
            "production_time_max_days": pick("production_time_max_days_override", "production_time_max_days"),
        }));
        break;
    }
    let notes: Vec<Value> = sqlx::query("select * from production_note where order_id = $1 and created_by = 'customer' and deleted_at is null order by created_at asc")
        .bind(order_id)
        .fetch_all(&ctx.db)
        .await
        .map(|rows| rows.iter().map(|r| Value::Object(crate::db::row_json(r))).collect())
        .unwrap_or_default();
    let notes = notes
        .into_iter()
        .filter(|n| match &production_order {
            None => true,
            Some(p) => n.get("production_order_id").and_then(Value::as_str).is_none_or(|x| x.is_empty() || Some(x) == p["id"].as_str()),
        })
        .collect();
    Ok(Some(Context { order, production_order, profile, notes, commissions }))
}

/// Povolení hostitelé fotek (`allowedImageHosts`).
fn allowed_image_hosts() -> Vec<String> {
    ["R2_PUBLIC_URL", "MINIO_ENDPOINT", "STOREFRONT_PUBLIC_URL", "MEDUSA_STOREFRONT_URL", "MEDUSA_BACKEND_URL"]
        .iter()
        .filter_map(|k| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()))
        .filter_map(|raw| {
            let u = if raw.to_ascii_lowercase().starts_with("http://") || raw.to_ascii_lowercase().starts_with("https://") { raw } else { format!("https://{raw}") };
            url::Url::parse(&u).ok().map(|u| match u.port() {
                Some(p) => format!("{}:{p}", u.host_str().unwrap_or("")),
                None => u.host_str().unwrap_or("").to_string(),
            })
        })
        .map(|h| h.to_lowercase())
        .collect()
}

/// `fetchConfirmationImage` — jen https z našich domén, 8 s, nejvýš 10 MB; soukromá adresa
/// se podepíše (`toFetchableUrl`). Výsledek pro `images` požadavku na vykreslení.
pub async fn fetch_images(ctx: &Ctx, urls: &[String]) -> Map<String, Value> {
    let hosts = allowed_image_hosts();
    let mut out = Map::new();
    for u in urls {
        let Ok(parsed) = url::Url::parse(u) else { out.insert(u.clone(), Value::Null); continue };
        let host = match parsed.port() {
            Some(p) => format!("{}:{p}", parsed.host_str().unwrap_or("")),
            None => parsed.host_str().unwrap_or("").to_string(),
        }
        .to_lowercase();
        if parsed.scheme() != "https" || !hosts.contains(&host) {
            out.insert(u.clone(), Value::Null);
            continue;
        }
        let mut v = json!(u);
        private_files::sign_value(&mut v, private_files::STORE_TTL);
        let fetch_url = ext_url(v.as_str().unwrap_or(u));
        let got = async {
            let res = ctx.http.get(&fetch_url).timeout(Duration::from_secs(8)).send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            let len = res.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
            if len > 10 * 1024 * 1024 {
                return None;
            }
            let b = res.bytes().await.ok()?;
            (b.len() <= 10 * 1024 * 1024).then(|| base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &b))
        }
        .await;
        out.insert(u.clone(), got.map(Value::String).unwrap_or(Value::Null));
    }
    out
}

pub struct Built {
    pub key: String,
    pub url: String,
    pub sha256: String,
    pub attachment: Attachment,
    pub production_order_id: Option<String>,
}

fn previous_of(v: &Value) -> (Option<String>, Option<String>, Option<String>) {
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    (s("confirmation_pdf_key"), s("confirmation_pdf_url"), s("confirmation_pdf_sha256"))
}

/// `buildOrderConfirmation` — Potvrzení objednávky (bez zakázky, bez fotek).
pub async fn build_order_confirmation(ctx: &Ctx, order_id: &str) -> anyhow::Result<Built> {
    let c = load_context(ctx, order_id, None).await?.ok_or_else(|| anyhow::anyhow!("Objednávka {order_id} neexistuje."))?;
    let facts = legal::live_facts(ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
    let disp = c.order.get("display_id").map(crate::body::js_string).unwrap_or_else(|| "?".into());
    let (fields, warnings) = confirmation_fields(ctx, &c.order, None, None, &facts, &[]);
    for w in warnings {
        tracing::warn!("[potvrzení objednávky] #{disp}: {w}");
    }
    let bytes = render_pdf(ctx, "confirmation", &fields, None, None).await?;
    let meta = c.order.get("metadata").cloned().unwrap_or(Value::Null);
    let stored = store_confirmation(ctx, order_id, bytes, previous_of(&meta), None, ORDER_CONFIRMATION_SLUG).await?;
    tracing::info!("[potvrzení objednávky] #{disp}: PDF {} ({}, sha256 {}…).", if stored.uploaded { "uloženo" } else { "beze změny" }, stored.key, &stored.sha256[..8]);
    let number: String = disp.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    let number = if number.is_empty() { "objednavka".to_string() } else { number };
    Ok(Built {
        attachment: Attachment { filename: format!("Potvrzeni-objednavky-{number}.pdf"), url: stored.url.clone() },
        key: stored.key,
        url: stored.url,
        sha256: stored.sha256,
        production_order_id: None,

    })
}

/// `saveOrderConfirmationPdf` — adresa PDF do metadat objednávky (sloučení klíčů).
pub async fn save_order_confirmation_pdf(ctx: &Ctx, order_id: &str, b: &Built) -> anyhow::Result<()> {
    let meta: Option<Value> = sqlx::query_scalar(r#"select metadata from "order" where id = $1"#).bind(order_id).fetch_optional(&ctx.db).await?.flatten();
    let meta = meta.unwrap_or(json!({}));
    if meta.get("confirmation_pdf_url").and_then(Value::as_str) == Some(b.url.as_str()) && meta.get("confirmation_pdf_sha256").and_then(Value::as_str) == Some(b.sha256.as_str()) {
        return Ok(());
    }
    sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('confirmation_pdf_key', $2::text, 'confirmation_pdf_url', $3::text, 'confirmation_pdf_sha256', $4::text), updated_at = now() where id = $1"#)
        .bind(order_id)
        .bind(&b.key)
        .bind(&b.url)
        .bind(&b.sha256)
        .execute(&ctx.db)
        .await?;
    Ok(())
}

/// `confirmationAttachmentFilename`.
fn commission_filename(display_id: Option<&Value>, index: usize, count: usize) -> String {
    let n: String = display_id.map(crate::body::js_string).unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    let n = if n.is_empty() { "objednavka".to_string() } else { n };
    format!("Potvrzeni-zakazky-{n}{}.pdf", if count > 1 { format!("-{}", index + 1) } else { String::new() })
}

/// `buildCommissionConfirmation` — PDF jedné zakázky, uložení a zápis do zakázky.
pub async fn build_commission_confirmation(ctx: &Ctx, order_id: &str, production_order_id: &str) -> anyhow::Result<Built> {
    let c = load_context(ctx, order_id, Some(production_order_id)).await?.ok_or_else(|| anyhow::anyhow!("Objednávka {order_id} neexistuje."))?;
    let po = c.production_order.clone().ok_or_else(|| anyhow::anyhow!("Objednávka {order_id} nemá produkční objednávku (zakázku)."))?;
    let facts = legal::live_facts(ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
    let disp = c.order.get("display_id").map(crate::body::js_string).unwrap_or_else(|| "?".into());
    let (fields, warnings) = confirmation_fields(ctx, &c.order, Some(&po), c.profile.as_ref(), &facts, &c.notes);
    for w in warnings {
        tracing::warn!("[potvrzení zakázky] #{disp}: {w}");
    }
    let photos: Vec<String> = fields["brief"]["photos"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let images = fetch_images(ctx, &photos).await;
    let bytes = render_pdf(ctx, "confirmation", &fields, Some(&images), None).await?;
    let line = po.get("line_item_id").and_then(Value::as_str).filter(|s| !s.is_empty());
    let stored = store_confirmation(ctx, order_id, bytes, previous_of(&po), line, COMMISSION_CONFIRMATION_SLUG).await?;
    let terms_version = fields["terms"]["version_raw"].as_str().map(str::to_string);
    let changed = Some(stored.key.as_str()) != po.get("confirmation_pdf_key").and_then(Value::as_str)
        || Some(stored.url.as_str()) != po.get("confirmation_pdf_url").and_then(Value::as_str)
        || Some(stored.sha256.as_str()) != po.get("confirmation_pdf_sha256").and_then(Value::as_str)
        || terms_version.as_deref() != po.get("confirmation_terms_version").and_then(Value::as_str);
    if changed {
        sqlx::query("update production_order set confirmation_pdf_key = $2, confirmation_pdf_url = $3, confirmation_pdf_sha256 = $4, confirmation_terms_version = $5, updated_at = now() where id = $1")
            .bind(production_order_id)
            .bind(&stored.key)
            .bind(&stored.url)
            .bind(&stored.sha256)
            .bind(&terms_version)
            .execute(&ctx.db)
            .await?;
    }
    tracing::info!("[potvrzení zakázky] #{disp}: PDF {} ({}, sha256 {}…).", if stored.uploaded { "uloženo" } else { "beze změny" }, stored.key, &stored.sha256[..8]);
    let index = c.commissions.iter().position(|x| x["id"].as_str() == Some(production_order_id)).unwrap_or(0);
    Ok(Built {
        attachment: Attachment { filename: commission_filename(c.order.get("display_id"), index, c.commissions.len()), url: stored.url.clone() },
        key: stored.key,
        url: stored.url,
        sha256: stored.sha256,
        production_order_id: Some(production_order_id.to_string()),

    })
}

/// Zápis prodávajícího (§ 435 OZ). Údaj z administrace bývá celá věta („Podnikatel zapsaný
/// v živnostenském rejstříku, Městský úřad Písek“), nebo jen úřad v sedmém pádu.
fn register_line(register: &str) -> String {
    if register.is_empty() {
        "podnikatel zapsaný v živnostenském rejstříku".into()
    } else if register.to_lowercase().contains("rejstřík") {
        register.to_string()
    } else {
        format!("podnikatel zapsaný v živnostenském rejstříku vedeném {register}")
    }
}
