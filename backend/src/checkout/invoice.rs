//! Faktura v iDokladu po zaplacení — `backend/src/lib/idoklad-invoice.ts`
//! (`ensureInvoiceForOrder`, `markInvoicePaidForOrder`, `ensureMadeToOrderInvoices`) a
//! sestavení dokladu z `modules/idoklad/utils.ts` (`buildInvoicePayload`, kontakt,
//! způsob úhrady, měna, bankovní spojení). Subscriber `idoklad-invoice` na
//! `payment.captured`: zakázka = zálohová a doplatková faktura, jinak jedna faktura
//! (u dobírky i bez plné úhrady), pak zápis úhrady. Výsledek do metadat objednávky,
//! PDF faktury do soukromého úložiště a e-mail zákazníkovi `invoice-issued`.

use serde_json::{json, Map, Value};

use super::{confirmation::commissions_with_requests, graph::Obj, workshop::voucher_note};
use crate::{
    integrations::idoklad::{self, Client, IdokladError},
    provoz::{
        customer_email::{customer_name, email_locale_of, format_money, is_packaging_line, order_link, send_customer_email, to_number, with_packaging_under_products, CustomerEmail, LocaleSource},
        notify::{self, Audience, MerchantNotification},
        Ctx,
    },
};

pub const DOBIRKA: &str = "pp_dobirka_ceska-posta";

struct Keys {
    invoice_id: &'static str,
    invoice_number: &'static str,
    pdf_url: &'static str,
    issued_at: &'static str,
    paid_at: &'static str,
    error: &'static str,
}

const KEYS: Keys = Keys {
    invoice_id: "idoklad_invoice_id",
    invoice_number: "idoklad_invoice_number",
    pdf_url: "idoklad_invoice_pdf_url",
    issued_at: "idoklad_invoice_issued_at",
    paid_at: "idoklad_invoice_paid_at",
    error: "idoklad_invoice_error",
};

const BALANCE_KEYS: Keys = Keys {
    invoice_id: "idoklad_balance_invoice_id",
    invoice_number: "idoklad_balance_invoice_number",
    pdf_url: "idoklad_balance_invoice_pdf_url",
    issued_at: "idoklad_balance_invoice_issued_at",
    paid_at: "idoklad_balance_invoice_paid_at",
    error: "idoklad_balance_invoice_error",
};

const ORDER_FIELDS: &str = "id,display_id,email,currency_code,total,shipping_total,metadata,items.*,shipping_methods.*,billing_address.*,shipping_address.*,customer.first_name,customer.last_name,payment_collections.*,payment_collections.payments.*";

fn round2(x: f64) -> f64 {
    (x * 100.0 + 0.5).floor() / 100.0
}

fn tn(v: Option<&Value>) -> f64 {
    to_number(v)
}

/// `truncate(value, max)` — `String(value ?? "")`.
fn trunc(v: Option<&Value>, max: usize) -> String {
    let s = v.filter(|v| !v.is_null()).map(crate::body::js_string).unwrap_or_default();
    s.trim().chars().take(max).collect()
}

/// `loadInvoiceOrder` — objednávka jako `getOrderDetailWorkflow` (stavy plateb i expedice).
async fn load_order(ctx: &Ctx, id: &str) -> Option<Obj> {
    let mut plan = crate::admin::orders::plan(Some(ORDER_FIELDS), false, &[])?;
    plan.packaging_under_products = false;
    let rows: Vec<Obj> = sqlx::query(r#"select t.* from "order" t where t.id = $1 and t.deleted_at is null"#).bind(id).fetch_all(&ctx.db).await.ok()?.iter().map(crate::db::row_json).collect();
    let out = crate::admin::orders::build_pool(&ctx.db, rows, &plan, None, false).await.ok()?;
    let mut order = out.into_iter().next().and_then(|v| match v {
        Value::Object(m) => Some(m),
        _ => None,
    })?;
    // Pořadí položek určuje plán dotazu Medusy (`getOrderDetailWorkflow` = jeden spojený dotaz
    // MikroORM bez řazení položek; hash / nested loop podle statistik). Rust posílá **týž text
    // dotazu** (id jako literál, bez připraveného plánu) a bere položky v pořadí řádků výsledku —
    // naměřeno v logu Postgresu (`log_min_duration_statement = 0`) u e-mailu s fakturou.
    let sql = include_str!("invoice_order.sql").replace("$1", &format!("'{}'", id.replace('\'', "''")));
    let mut physical: Vec<String> = Vec::new();
    for r in sqlx::query(&sql).persistent(false).fetch_all(&ctx.db).await.unwrap_or_default() {
        use sqlx::Row;
        if let Ok(Some(i)) = r.try_get::<Option<String>, _>("i4__id") {
            if !physical.contains(&i) {
                physical.push(i);
            }
        }
    }
    if let Some(Value::Array(items)) = order.get_mut("items") {
        items.sort_by_key(|i| physical.iter().position(|p| Some(p.as_str()) == i.get("id").and_then(Value::as_str)).unwrap_or(usize::MAX));
    }
    Some(order)
}

/// `jeZkusebniRezim` — zkušební režim obchodu = žádné faktury.
async fn test_mode(ctx: &Ctx) -> bool {
    crate::provoz::settings::load(&ctx.db).await.map(|s| s.test_mode_enabled).unwrap_or(false)
}

/// Zámek objednávky (`withOrderLock`): faktury jedné objednávky jedna po druhé.
async fn order_lock(id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    static L: std::sync::OnceLock<tokio::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = std::sync::OnceLock::new();
    let m = L.get_or_init(Default::default).lock().await.entry(id.to_string()).or_default().clone();
    m.lock_owned().await
}

fn invoice_id_of(order: &Obj, keys: &Keys) -> Option<i64> {
    let v = order.get("metadata").and_then(|m| m.get(keys.invoice_id));
    let n = match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    (n.is_finite() && n > 0.0).then_some(n as i64)
}

fn meta_text(order: &Obj, k: &str) -> Option<String> {
    order.get("metadata").and_then(|m| m.get(k)).and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_string)
}

/// `patchOrderMetadata` (`updateOrders` sloučí klíče s uloženými).
async fn patch_metadata(ctx: &Ctx, order: &mut Obj, patch: Value) -> anyhow::Result<()> {
    sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || $2, updated_at = now() where id = $1"#).bind(order["id"].as_str().unwrap_or("")).bind(&patch).execute(&ctx.db).await?;
    let meta = order.entry("metadata").or_insert(json!({}));
    if !meta.is_object() {
        *meta = json!({});
    }
    if let (Value::Object(m), Value::Object(p)) = (meta, patch) {
        for (k, v) in p {
            m.insert(k, v);
        }
    }
    Ok(())
}

async fn report_failure(ctx: &Ctx, order: &mut Obj, action: &str, message: &str) {
    let disp = order.get("display_id").map(crate::body::js_string).unwrap_or_default();
    tracing::error!("[idoklad] Objednávka #{disp}: {message}");
    let _ = patch_metadata(ctx, order, json!({ KEYS.error: message })).await;
    let id = order["id"].as_str().unwrap_or("").to_string();
    let _ = notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key: format!("idoklad-{action}:{id}"),
            title: if action == "issue" {
                format!("iDoklad: fakturu k objednávce #{} se nepodařilo vystavit", if disp.is_empty() { "?".into() } else { disp.clone() })
            } else {
                format!("iDoklad: úhradu faktury k objednávce #{} se nepodařilo zapsat", if disp.is_empty() { "?".into() } else { disp.clone() })
            },
            description: Some(message.to_string()),
            audience: Some(Audience::Dev),
            email: true,
            resource: (!id.is_empty()).then(|| (id.clone(), "order".into())),
            ..Default::default()
        },
    )
    .await;
}

fn full_name(a: Option<&Value>) -> String {
    [trunc(a.and_then(|a| a.get("first_name")), 200), trunc(a.and_then(|a| a.get("last_name")), 200)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `buildContactPayload`.
fn contact_payload(order: &Obj, country_id: Option<i64>) -> Value {
    let a = order.get("billing_address").filter(|a| !a.is_null()).or(order.get("shipping_address").filter(|a| !a.is_null()));
    let name = [trunc(a.and_then(|a| a.get("company")), 200), full_name(a).chars().take(200).collect(), full_name(order.get("customer")).chars().take(200).collect(), trunc(order.get("email"), 200)]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_else(|| "Zákazník e-shopu".into());
    let street = [a.and_then(|a| a.get("address_1")), a.and_then(|a| a.get("address_2"))].into_iter().flatten().filter(|v| crate::cart::project::truthy_js(v)).map(crate::body::js_string).collect::<Vec<_>>().join(", ");
    let meta = order.get("metadata").cloned().unwrap_or(Value::Null);
    let ico = meta.get("firma_ico").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    let dic = meta.get("firma_dic").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    let mut p = Map::new();
    p.insert("CompanyName".into(), json!(name));
    if !ico.is_empty() {
        p.insert("IdentificationNumber".into(), json!(ico.chars().take(16).collect::<String>()));
    }
    if !dic.is_empty() {
        p.insert("VatIdentificationNumber".into(), json!(dic.chars().take(16).collect::<String>()));
    }
    let has = |k: &str| a.and_then(|a| a.get(k)).is_some_and(crate::cart::project::truthy_js);
    if order.get("email").is_some_and(crate::cart::project::truthy_js) {
        p.insert("Email".into(), json!(trunc(order.get("email"), 254)));
    }
    if has("first_name") {
        p.insert("Firstname".into(), json!(trunc(a.and_then(|a| a.get("first_name")), 50)));
    }
    if has("last_name") {
        p.insert("Surname".into(), json!(trunc(a.and_then(|a| a.get("last_name")), 50)));
    }
    if !street.is_empty() {
        p.insert("Street".into(), json!(street.trim().chars().take(100).collect::<String>()));
    }
    if has("city") {
        p.insert("City".into(), json!(trunc(a.and_then(|a| a.get("city")), 50)));
    }
    if has("postal_code") {
        p.insert("PostalCode".into(), json!(trunc(a.and_then(|a| a.get("postal_code")), 11)));
    }
    if has("phone") {
        p.insert("Mobile".into(), json!(trunc(a.and_then(|a| a.get("phone")), 20)));
    }
    if let Some(c) = country_id {
        p.insert("CountryId".into(), json!(c));
    }
    Value::Object(p)
}

fn line(name: &str, amount: f64, unit_price: f64, vat_payer: bool, unit: Option<&str>) -> Value {
    let name: String = name.trim().chars().take(200).collect();
    let mut l = json!({
        "Name": if name.is_empty() { "Položka".to_string() } else { name },
        "Amount": crate::store::orders::custom::js(amount),
        "UnitPrice": crate::store::orders::custom::js(unit_price),
        "PriceType": 0,
        "VatRateType": if vat_payer { 1 } else { 2 },
        "IsTaxMovement": false,
        "DiscountPercentage": 0,
        "ItemType": 0,
    });
    if let Some(u) = unit {
        l["Unit"] = json!(u);
    }
    // pořadí klíčů jako `invoiceLine` (Unit hned za UnitPrice)
    l
}

/// `buildInvoiceItems`.
fn invoice_items(order: &Obj, vat_payer: bool) -> Vec<Value> {
    let items: Vec<Value> = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut lines: Vec<Value> = Vec::new();
    let mut balne = 0.0;
    for it in with_packaging_under_products(&items) {
        if is_packaging_line(&it) {
            balne += tn(it.get("total"));
            continue;
        }
        let q = (tn(it.get("quantity")).trunc() as i64).max(1);
        let q = if q == 0 { 1 } else { q } as f64;
        let total = tn(it.get("total"));
        let title = it.get("product_title").filter(|v| crate::cart::project::truthy_js(v)).or(it.get("title").filter(|v| crate::cart::project::truthy_js(v))).map(crate::body::js_string).unwrap_or_else(|| "Položka".into());
        lines.push(line(&title, q, round2(total / q), vat_payer, Some("ks")));
    }
    if round2(balne) > 0.0 {
        lines.push(line("Balné", 1.0, round2(balne), vat_payer, None));
    }
    let shipping = round2(tn(order.get("shipping_total")));
    if shipping > 0.0 {
        let name = order.get("shipping_methods").and_then(Value::as_array).and_then(|a| a.first()).and_then(|m| m.get("name")).filter(|v| crate::cart::project::truthy_js(v)).map(crate::body::js_string);
        lines.push(line(&name.map(|n| format!("Poštovné — {n}")).unwrap_or_else(|| "Poštovné".into()), 1.0, shipping, vat_payer, None));
    }
    let total = round2(tn(order.get("total")));
    let sum = round2(lines.iter().map(|l| tn(l.get("UnitPrice")) * tn(l.get("Amount"))).sum());
    let drift = round2(total - sum);
    if drift.abs() >= 0.01 && !lines.is_empty() {
        lines.push(line("Zaokrouhlení", 1.0, drift, vat_payer, None));
    }
    lines
}

/// `orderLanguageOf` → `invoiceFlavourFor` (evropská faktura, jazyk dokladu).
fn flavour(order: &Obj) -> (bool, i64) {
    let country = |k: &str| order.get(k).and_then(|a| a.get("country_code")).and_then(Value::as_str).map(str::to_string);
    let meta = order.get("metadata").cloned();
    // orderLanguageOf: jazyk podle metadat / země (bez sloučení cs+sk jako u e-mailů).
    let parse = |v: Option<&Value>| -> Option<String> {
        let s = v?.as_str()?.trim().to_lowercase();
        let b = s.split(['-', '_']).next().unwrap_or("").to_string();
        Some(match b.as_str() {
            "cz" | "cs" => "cs",
            "sk" => "sk",
            "pl" => "pl",
            "de" => "de",
            "en" => "en",
            _ => return None,
        }
        .to_string())
    };
    let by_country = |c: Option<String>| match c.map(|c| c.to_lowercase()).as_deref() {
        Some("cz") | None | Some("") => "cs".to_string(),
        Some("sk") => "sk".into(),
        Some("pl") => "pl".into(),
        Some("de") | Some("at") => "de".into(),
        Some(_) => "en".into(),
    };
    let locale = parse(meta.as_ref().and_then(|m| m.get("locale"))).unwrap_or_else(|| {
        let ship = country("shipping_address");
        let s = by_country(ship.clone());
        if ship.is_some() && s != "cs" { s } else { by_country(country("billing_address").or(ship)) }
    });
    let foreign = order.get("currency_code").and_then(Value::as_str).unwrap_or("czk").to_lowercase() != "czk";
    let european = locale != "cs" || foreign;
    let lang = if !european {
        idoklad::REPORT_LANGUAGE_CZ
    } else {
        match locale.as_str() {
            "sk" => 2,
            "de" => 4,
            "cs" => 1,
            _ => 3,
        }
    };
    (european, lang)
}

struct Mena {
    currency_id: Option<i64>,
    bank_account: Option<Value>,
    exchange_rate: Option<Value>,
}

async fn mena(c: &Client<'_>, currency: Option<&str>) -> Mena {
    let code = currency.unwrap_or("czk").to_uppercase();
    let none = Mena { currency_id: None, bank_account: None, exchange_rate: None };
    if code == "CZK" {
        return none;
    }
    let Some(cid) = c.find_currency_id(&code).await.ok().flatten() else { return none };
    let accounts = c.bank_accounts().await.unwrap_or_default();
    let rate = c.find_exchange_rate(cid).await.ok().flatten();
    let same: Vec<&Value> = accounts.iter().filter(|a| a.get("CurrencyId").and_then(Value::as_i64) == Some(cid)).collect();
    let account = same.iter().find(|a| a.get("IsDefault") == Some(&Value::Bool(true))).or(same.first()).map(|a| (*a).clone());
    Mena { currency_id: Some(cid), bank_account: account, exchange_rate: rate }
}

/// `pickPaymentOptionId`.
pub fn payment_option_id(options: &[Value], cod: bool, default: Option<&Value>) -> Option<Value> {
    let by = |needle: &str| {
        options
            .iter()
            .find(|o| [o.get("Name"), o.get("Code")].iter().any(|v| super::legal::fold_diacritics(&v.map(crate::body::js_string).unwrap_or_default()).to_lowercase().contains(needle)))
            .and_then(|o| o.get("Id").cloned())
    };
    let d = default.cloned().filter(|v| !v.is_null());
    if cod {
        return by("dobirk").or_else(|| by("on delivery")).or(d);
    }
    by("kart").or_else(|| by("card")).or_else(|| by("prevod")).or_else(|| by("transfer")).or(d)
}

struct Prepared {
    partner_id: Value,
    defaults: Value,
    payment_option_id: Option<Value>,
    mena: Mena,
}

async fn prepare(c: &Client<'_>, order: &Obj, cod: bool) -> Result<Prepared, IdokladError> {
    let email = order.get("email").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let mut contact = if email.is_empty() { None } else { c.find_contact_by_email(&email).await? };
    if contact.is_none() {
        let cc = order
            .get("billing_address")
            .and_then(|a| a.get("country_code"))
            .filter(|v| !v.is_null())
            .or(order.get("shipping_address").and_then(|a| a.get("country_code")).filter(|v| !v.is_null()))
            .and_then(Value::as_str)
            .unwrap_or("cz")
            .to_string();
        let country_id = c.find_country_id(&cc).await.ok().flatten();
        contact = Some(c.create_contact(&contact_payload(order, country_id)).await?);
    }
    let defaults = c.invoice_default().await?;
    let options = c.payment_options().await.unwrap_or_default();
    let payment_option_id = payment_option_id(&options, cod, defaults.get("PaymentOptionId"));
    let mena = mena(c, order.get("currency_code").and_then(Value::as_str)).await;
    Ok(Prepared { partner_id: contact.and_then(|c| c.get("Id").cloned()).unwrap_or(Value::Null), defaults, payment_option_id, mena })
}

/// `pragueDate` (sv-SE) — `YYYY-MM-DD` v Praze.
fn prague_date(t: Option<&Value>) -> String {
    super::legal::prague_date(super::legal::parse_time(t).unwrap_or_else(chrono::Utc::now))
}

/// `buildInvoicePayload`.
fn payload(order: &Obj, p: &Prepared, _vat_payer: bool, numeric_sequence: Option<i64>, items: Vec<Value>, description: String) -> Value {
    let d = &p.defaults;
    let today = prague_date(None);
    let disp = order.get("display_id").map(crate::body::js_string).unwrap_or_default();
    let vs: String = disp.chars().filter(char::is_ascii_digit).take(10).collect();
    let (european, lang) = flavour(order);
    let env = |k: &str| std::env::var(k).ok().unwrap_or_default();
    let account = p.mena.bank_account.as_ref();
    let s = |v: Option<&Value>| v.filter(|v| crate::cart::project::truthy_js(v)).map(crate::body::js_string).unwrap_or_default();
    let iban = {
        let a = s(account.and_then(|a| a.get("Iban")));
        let v = if !a.is_empty() { a } else if european && !env("IDOKLAD_EU_IBAN").is_empty() { env("IDOKLAD_EU_IBAN") } else if account.is_none() { s(d.get("Iban")) } else { String::new() };
        v.split_whitespace().collect::<String>()
    };
    let swift = {
        let a = s(account.and_then(|a| a.get("Swift")));
        let v = if !a.is_empty() { a } else if european && !env("IDOKLAD_EU_SWIFT").is_empty() { env("IDOKLAD_EU_SWIFT") } else if account.is_none() { s(d.get("Swift")) } else { String::new() };
        v.trim().to_string()
    };
    let account_number = if account.is_some() { account.and_then(|a| a.get("AccountNumber")).cloned() } else { d.get("AccountNumber").cloned() };
    let bank_id = if account.is_some() { account.and_then(|a| a.get("BankId")).cloned() } else { d.get("BankId").cloned() };
    let mut m = Map::new();
    m.insert("CurrencyId".into(), p.mena.currency_id.map(|c| json!(c)).or_else(|| d.get("CurrencyId").cloned()).unwrap_or(Value::Null));
    m.insert("DateOfIssue".into(), json!(today));
    m.insert("DateOfTaxing".into(), json!(today));
    m.insert("DateOfMaturity".into(), d.get("DateOfMaturity").filter(|v| crate::cart::project::truthy_js(v)).cloned().unwrap_or(json!(today)));
    m.insert("Description".into(), json!(if description.is_empty() { format!("Objednávka #{disp}") } else { description }));
    m.insert("DocumentSerialNumber".into(), d.get("DocumentSerialNumber").cloned().unwrap_or(Value::Null));
    m.insert("IsEet".into(), json!(false));
    m.insert("IsIncomeTax".into(), d.get("IsIncomeTax").filter(|v| !v.is_null()).cloned().unwrap_or(json!(true)));
    m.insert("Items".into(), Value::Array(items));
    m.insert("NumericSequenceId".into(), numeric_sequence.map(|n| json!(n)).or_else(|| d.get("NumericSequenceId").cloned()).unwrap_or(Value::Null));
    let on: String = disp.chars().take(25).collect();
    if !on.trim().is_empty() {
        m.insert("OrderNumber".into(), json!(on.trim()));
    }
    m.insert("PartnerId".into(), p.partner_id.clone());
    m.insert("PaymentOptionId".into(), p.payment_option_id.clone().or_else(|| d.get("PaymentOptionId").cloned()).unwrap_or(Value::Null));
    if !vs.is_empty() {
        m.insert("VariableSymbol".into(), json!(vs));
    }
    m.insert("Note".into(), json!("Vystaveno automaticky e-shopem Family of Move."));
    if let Some(r) = &p.mena.exchange_rate {
        m.insert("ExchangeRate".into(), r.get("ExchangeRateValue").cloned().unwrap_or(Value::Null));
        m.insert("ExchangeRateAmount".into(), r.get("Amount").cloned().unwrap_or(Value::Null));
    }
    m.insert("ReportLanguage".into(), json!(lang));
    if bank_id.as_ref().is_some_and(crate::cart::project::truthy_js) {
        m.insert("BankId".into(), bank_id.unwrap_or(Value::Null));
    }
    if account_number.as_ref().is_some_and(crate::cart::project::truthy_js) {
        m.insert("AccountNumber".into(), json!(trunc(account_number.as_ref(), 50)));
    }
    if !iban.is_empty() {
        m.insert("Iban".into(), json!(iban.chars().take(50).collect::<String>()));
    }
    if !swift.is_empty() {
        m.insert("Swift".into(), json!(swift.chars().take(11).collect::<String>()));
    }
    // `undefined` klíče JSON.stringify vynechá
    m.retain(|_, v| !v.is_null());
    Value::Object(m)
}

/// `storeInvoicePdf` — PDF z iDokladu do soukromého úložiště (`createFiles`, náhodný klíč).
pub async fn store_pdf(ctx: &Ctx, c: &Client<'_>, invoice_id: i64, number: &str, lang: i64) -> Option<String> {
    let r = async {
        let pdf = c.invoice_pdf(invoice_id, lang).await.map_err(|e| anyhow::anyhow!(e.message))?;
        let name = format!("faktura-{}", if number.is_empty() { invoice_id.to_string() } else { number.to_string() });
        let slug: String = {
            let f = super::legal::fold_diacritics(&name).to_lowercase();
            let mut s = String::new();
            for ch in f.chars() {
                if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
                    s.push(ch);
                } else if !s.ends_with('-') {
                    s.push('-');
                }
            }
            let s: String = s.trim_matches('-').chars().take(80).collect();
            if s.is_empty() { "soubor".into() } else { s }
        };
        let key = format!("{slug}-{}.pdf", crate::ids::ulid());
        crate::store::private_files::private_put(&ctx.http, &key, pdf, "application/pdf").await.map_err(|e| anyhow::anyhow!(e))
    }
    .await;
    match r {
        Ok(u) => Some(u),
        Err(e) => {
            tracing::warn!("[idoklad] PDF faktury {} se nepodařilo uložit: {e}", if number.is_empty() { invoice_id.to_string() } else { number.to_string() });
            None
        }
    }
}

fn invoice_attachment(number: &str, pdf: Option<&str>) -> Option<Value> {
    let pdf = pdf.filter(|p| p.to_lowercase().starts_with("https://"))?;
    let safe: String = number.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    Some(json!([{ "filename": format!("faktura-{}.pdf", if safe.is_empty() { "doklad".into() } else { safe }), "url": pdf }]))
}

fn locale_of(order: &Obj) -> &'static str {
    let country = |k: &str| order.get(k).and_then(|a| a.get("country_code")).and_then(Value::as_str).map(str::to_string);
    email_locale_of(&LocaleSource { metadata: order.get("metadata").cloned(), shipping_country: country("shipping_address"), billing_country: country("billing_address") })
}

fn common(ctx: &Ctx, order: &Obj) -> (String, String, String) {
    let nm = |k: &str, f: &str| order.get(k).and_then(|a| a.get(f)).and_then(Value::as_str).map(str::to_string);
    let name = customer_name(&[(nm("customer", "first_name"), nm("customer", "last_name")), (nm("shipping_address", "first_name"), nm("shipping_address", "last_name"))]);
    let number = format!("#{}", order.get("display_id").map(crate::body::js_string).unwrap_or_default());
    (name, number, order_link(ctx, order["id"].as_str().unwrap_or("")))
}

#[allow(clippy::too_many_arguments)]
async fn send_invoice_email(ctx: &Ctx, order: &Obj, invoice_id: i64, number: &str, pdf: Option<&str>, total: f64, kind: &str, extra: Map<String, Value>) {
    let locale = locale_of(order);
    let (name, num, link) = common(ctx, order);
    let att = invoice_attachment(number, pdf);
    let mut data = Map::new();
    data.insert("invoiceAttached".into(), json!(att.is_some()));
    data.insert("customerName".into(), json!(name));
    data.insert("orderNumber".into(), json!(num));
    data.insert("orderLink".into(), json!(link));
    data.insert("invoiceNumber".into(), json!(number));
    data.insert("invoicePdfUrl".into(), json!(pdf.unwrap_or("")));
    data.insert("totalAmount".into(), json!(format_money(total, order.get("currency_code").and_then(Value::as_str), locale)));
    data.insert("order".into(), Value::Object(order.clone()));
    data.insert("invoiceKind".into(), json!(kind));
    for (k, v) in extra {
        data.insert(k, v);
    }
    if let Some(a) = att {
        data.insert("__attachments".into(), a);
    }
    let r = send_customer_email(
        ctx,
        CustomerEmail { template: "invoice-issued".into(), to: order.get("email").and_then(Value::as_str).map(str::to_string), key: format!("invoice:{invoice_id}"), data, order_id: order["id"].as_str().map(str::to_string), locale: Some(locale) },
    )
    .await;
    if let Err(e) = r {
        tracing::warn!("[idoklad] E-mail s fakturou {number} se nepodařilo odeslat: {e}");
    }
}

fn client(ctx: &Ctx) -> Option<Client<'_>> {
    ctx.env.idoklad.as_ref().map(|cfg| Client { http: &ctx.http, cfg })
}

/// `isFullyCaptured`.
fn fully_captured(order: &Obj) -> bool {
    let captured: f64 = order.get("payment_collections").and_then(Value::as_array).map(|a| a.iter().map(|c| tn(c.get("captured_amount"))).sum()).unwrap_or(0.0);
    captured >= tn(order.get("total")) - 0.01
}

fn is_dobirka(order: &Obj) -> bool {
    order.get("payment_collections").and_then(Value::as_array).is_some_and(|a| a.iter().any(|c| c.get("payments").and_then(Value::as_array).is_some_and(|p| p.iter().any(|p| p.get("provider_id").and_then(Value::as_str) == Some(DOBIRKA)))))
}

/// Výsledek akce iDokladu (`IdokladActionResult`): `created` / `paid` / `exists` / `skipped` / `failed`,
/// důvod a stav faktury (`invoiceStateOf`) — admin ho ukazuje u tlačítek.
pub struct Outcome {
    pub status: &'static str,
    pub reason: Option<String>,
    pub state: Option<Value>,
}

impl Outcome {
    fn skip(reason: &str) -> Self {
        Outcome { status: "skipped", reason: Some(reason.into()), state: None }
    }
}

const TEST_MODE_REASON: &str = "Zkušební režim — faktura se nevystavuje.";
const NOT_CONFIGURED: &str = "iDoklad není nakonfigurován.";
const NOT_FOUND: &str = "Objednávka nebyla nalezena.";

/// `invoiceStateOf(order, keys)`.
fn state_of(order: &Obj, keys: &Keys) -> Value {
    json!({
        "invoice_id": invoice_id_of(order, keys),
        "invoice_number": meta_text(order, keys.invoice_number),
        "pdf_url": meta_text(order, keys.pdf_url),
        "issued_at": meta_text(order, keys.issued_at),
        "paid_at": meta_text(order, keys.paid_at),
        "error": meta_text(order, keys.error),
    })
}

/// Stav faktury objednávky (zálohové u zakázky) po akci — `invoiceStateOf(loadInvoiceOrder(…))`.
pub async fn invoice_state(ctx: &Ctx, order_id: &str) -> Option<Value> {
    load_order(ctx, order_id).await.map(|o| state_of(&o, &KEYS))
}

/// `ensureInvoiceForOrder(container, id, { source, requireFullyCaptured })`.
pub async fn ensure_invoice(ctx: &Ctx, order_id: &str, source: &str, require_fully_captured: bool) -> anyhow::Result<()> {
    ensure_invoice_outcome(ctx, order_id, source, require_fully_captured).await.map(|_| ())
}

pub async fn ensure_invoice_outcome(ctx: &Ctx, order_id: &str, source: &str, require_fully_captured: bool) -> anyhow::Result<Outcome> {
    super::shipping_name::ensure_international_method_name(ctx, order_id).await;
    if test_mode(ctx).await {
        tracing::info!("[idoklad] Přeskakuji fakturu pro objednávku {order_id} — je zapnutý zkušební režim.");
        return Ok(Outcome::skip(TEST_MODE_REASON));
    }
    let Some(c) = client(ctx) else {
        tracing::info!("[idoklad] Přeskakuji fakturu pro objednávku {order_id} — IDOKLAD_CLIENT_ID/SECRET nejsou nastavené.");
        return Ok(Outcome::skip(NOT_CONFIGURED));
    };
    let _lock = order_lock(order_id).await;
    let Some(mut order) = load_order(ctx, order_id).await else { return Ok(Outcome::skip(NOT_FOUND)) };
    if invoice_id_of(&order, &KEYS).is_some() {
        return Ok(Outcome { status: "exists", reason: None, state: Some(state_of(&order, &KEYS)) });
    }
    let disp = order.get("display_id").map(crate::body::js_string).unwrap_or_default();
    if require_fully_captured && !fully_captured(&order) {
        tracing::info!("[idoklad] Objednávka #{disp} zatím není plně uhrazena — faktura počká na doplatek.");
        return Ok(Outcome::skip("Objednávka není plně uhrazena."));
    }
    let issued = async {
        let p = prepare(&c, &order, is_dobirka(&order)).await?;
        let note = voucher_note(ctx, order_id).await;
        let desc = [Some(format!("Objednávka #{}", if disp.is_empty() { order_id.to_string() } else { disp.clone() })), note].into_iter().flatten().collect::<Vec<_>>().join(" · ");
        let body = payload(&order, &p, c.cfg.vat_payer, c.cfg.numeric_sequence_id, invoice_items(&order, c.cfg.vat_payer), desc);
        c.create_invoice(&body).await
    }
    .await;
    let invoice = match issued {
        Ok(i) => i,
        Err(e) => {
            report_failure(ctx, &mut order, "issue", &e.message).await;
            return Ok(Outcome { status: "failed", reason: Some(e.message.clone()), state: None });
        }
    };
    let iid = invoice.get("Id").and_then(Value::as_i64).unwrap_or(0);
    let number = invoice.get("DocumentNumber").and_then(Value::as_str).unwrap_or("").to_string();
    let issued_at = crate::db::iso(chrono::Utc::now());
    patch_metadata(ctx, &mut order, json!({ KEYS.invoice_id: iid, KEYS.invoice_number: number, KEYS.issued_at: issued_at, KEYS.error: Value::Null })).await?;
    tracing::info!("[idoklad] Faktura {number} ({iid}) vystavena k objednávce #{disp} [{source}].");
    let pdf = store_pdf(ctx, &c, iid, if number.is_empty() { "" } else { &number }, flavour(&order).1).await;
    if let Some(u) = &pdf {
        // Medusa zapíše odkaz na PDF jen do databáze — objednávka v e-mailu ho ještě nemá.
        patch_metadata(ctx, &mut order.clone(), json!({ KEYS.pdf_url: u })).await?;
    }
    let total = tn(order.get("total"));
    send_invoice_email(ctx, &order, iid, &number, pdf.as_deref(), total, "full", Map::new()).await;
    let doc_number = invoice.get("DocumentNumber").and_then(Value::as_str).map(str::to_string);
    Ok(Outcome { status: "created", reason: None, state: Some(json!({ "invoice_id": iid, "invoice_number": doc_number, "pdf_url": pdf, "issued_at": issued_at, "paid_at": null, "error": null })) })
}

/// `markInvoicePaidForOrder(container, id, paidAt)`.
pub async fn mark_paid(ctx: &Ctx, order_id: &str, paid_at: Option<&Value>) -> anyhow::Result<()> {
    mark_paid_outcome(ctx, order_id, paid_at).await.map(|_| ())
}

pub async fn mark_paid_outcome(ctx: &Ctx, order_id: &str, paid_at: Option<&Value>) -> anyhow::Result<Outcome> {
    if test_mode(ctx).await {
        return Ok(Outcome::skip(TEST_MODE_REASON));
    }
    let Some(c) = client(ctx) else { return Ok(Outcome::skip(NOT_CONFIGURED)) };
    let _lock = order_lock(order_id).await;
    let Some(mut order) = load_order(ctx, order_id).await else { return Ok(Outcome::skip(NOT_FOUND)) };
    let state = state_of(&order, &KEYS);
    let Some(iid) = invoice_id_of(&order, &KEYS) else {
        return Ok(Outcome { status: "skipped", reason: Some("Objednávka zatím nemá vystavenou fakturu.".into()), state: Some(state) });
    };
    if meta_text(&order, KEYS.paid_at).is_some() {
        return Ok(Outcome { status: "exists", reason: None, state: Some(state) });
    }
    match c.fully_pay_invoice(iid, &prague_date(paid_at)).await {
        Ok(()) => {
            let stamp = crate::db::iso(chrono::Utc::now());
            patch_metadata(ctx, &mut order, json!({ KEYS.paid_at: stamp, KEYS.error: Value::Null })).await?;
            tracing::info!("[idoklad] Faktura {} k objednávce #{} označena jako uhrazená.", meta_text(&order, KEYS.invoice_number).unwrap_or_else(|| iid.to_string()), order.get("display_id").map(crate::body::js_string).unwrap_or_default());
            let mut st = state;
            st["paid_at"] = json!(stamp);
            st["error"] = Value::Null;
            Ok(Outcome { status: "paid", reason: None, state: Some(st) })
        }
        Err(e) => {
            let message = format!("Úhrada: {}", e.message);
            report_failure(ctx, &mut order, "pay", &message).await;
            Ok(Outcome { status: "failed", reason: Some(message), state: None })
        }
    }
}

/// `ensureMadeToOrderInvoices` — zálohová faktura za zaplacené zálohy, doplatková za
/// zaplacené doplatky (až když jsou všechny živé zakázky doplacené). Obě hned uhrazené.
pub async fn ensure_made_to_order_invoices(ctx: &Ctx, order_id: &str) -> anyhow::Result<()> {
    ensure_made_to_order_outcome(ctx, order_id).await.map(|_| ())
}

pub async fn ensure_made_to_order_outcome(ctx: &Ctx, order_id: &str) -> anyhow::Result<Outcome> {
    if test_mode(ctx).await {
        return Ok(Outcome::skip(TEST_MODE_REASON));
    }
    let Some(c) = client(ctx) else { return Ok(Outcome::skip(NOT_CONFIGURED)) };
    let _lock = order_lock(order_id).await;
    let Some(mut order) = load_order(ctx, order_id).await else { return Ok(Outcome::skip(NOT_FOUND)) };
    let (pos, reqs) = commissions_with_requests(ctx, order_id).await?;
    if pos.is_empty() {
        return Ok(Outcome::skip("Objednávka není zakázka."));
    }
    let reqv: Vec<Value> = reqs.iter().cloned().map(Value::Object).collect();
    let is_dep = super::documents::is_deposit_request;
    let paid_dep: Vec<&Value> = reqv.iter().filter(|r| r["status"] == "paid" && is_dep(r)).collect();
    let paid_bal: Vec<&Value> = reqv.iter().filter(|r| r["status"] == "paid" && !is_dep(r)).collect();
    let sum = |rows: &[&Value]| round2(rows.iter().map(|r| tn(r.get("amount"))).sum());
    let settled = pos.iter().filter(|p| p.get("stage").and_then(Value::as_str) != Some("cancelled")).all(|p| {
        let own: Vec<Obj> = reqs.iter().filter(|r| r.get("production_order_id") == p.get("id")).cloned().collect();
        crate::store::orders::custom::outstanding_for(p, &own) <= 0.005
    });
    let surcharge_total = round2(pos.iter().map(|p| tn(p.get("surcharge"))).sum());
    let locale = locale_of(&order);
    let note = voucher_note(ctx, order_id).await;
    let disp = order.get("display_id").map(crate::body::js_string).unwrap_or_else(|| order_id.to_string());
    let mut prepared: Option<Prepared> = None;

    #[allow(clippy::too_many_arguments)]
    async fn phase(ctx: &Ctx, c: &Client<'_>, order: &mut Obj, prepared: &mut Option<Prepared>, keys: &Keys, amount: f64, label: &str, kind: &str, remaining: Option<f64>, surcharge: f64, note: &Option<String>, disp: &str, locale: &'static str, commission_payments: Value) -> bool {
        if invoice_id_of(order, keys).is_some() {
            return false;
        }
        let rounded = round2(amount);
        if rounded <= 0.0 {
            return false;
        }
        let vat = c.cfg.vat_payer;
        let s_line = round2(surcharge.max(0.0).min(rounded));
        let base = round2(rounded - s_line);
        let items = if s_line > 0.005 {
            let mut v = Vec::new();
            if base > 0.005 {
                v.push(line(label, 1.0, base, vat, None));
            }
            v.push(line(&format!("Příplatek — zakázka č. {disp}"), 1.0, s_line, vat, None));
            v
        } else {
            vec![line(label, 1.0, rounded, vat, None)]
        };
        let res = async {
            if prepared.is_none() {
                *prepared = Some(prepare(c, order, false).await?);
            }
            let p = prepared.as_ref().expect("připraveno");
            let desc = [Some(format!("{label} — obj. #{disp}")), note.clone()].into_iter().flatten().collect::<Vec<_>>().join(" · ");
            c.create_invoice(&payload(order, p, vat, c.cfg.numeric_sequence_id, items, desc)).await
        }
        .await;
        let invoice = match res {
            Ok(i) => i,
            Err(e) => {
                report_failure(ctx, order, "issue", &e.message).await;
                return false;
            }
        };
        let iid = invoice.get("Id").and_then(Value::as_i64).unwrap_or(0);
        let number = invoice.get("DocumentNumber").and_then(Value::as_str).unwrap_or("").to_string();
        let _ = patch_metadata(ctx, order, json!({ keys.invoice_id: iid, keys.invoice_number: number, keys.issued_at: crate::db::iso(chrono::Utc::now()), keys.error: Value::Null })).await;
        tracing::info!("[idoklad] {label} {number} ({iid}) k zakázce #{disp}.");
        let pdf = store_pdf(ctx, c, iid, &number, flavour(order).1).await;
        if let Some(u) = &pdf {
            let _ = patch_metadata(ctx, order, json!({ keys.pdf_url: u })).await;
        }
        match c.fully_pay_invoice(iid, &prague_date(None)).await {
            Ok(()) => {
                let _ = patch_metadata(ctx, order, json!({ keys.paid_at: crate::db::iso(chrono::Utc::now()) })).await;
            }
            Err(e) => tracing::warn!("[idoklad] Úhradu faktury {number} se nepodařilo zapsat: {}", e.message),
        }
        let mut extra = Map::new();
        if kind == "deposit" {
            if let Some(r) = remaining.filter(|r| *r > 0.0) {
                extra.insert("balanceRemaining".into(), json!(format_money(r, order.get("currency_code").and_then(Value::as_str), locale)));
            }
        }
        extra.insert("commissionPayments".into(), commission_payments);
        send_invoice_email(ctx, order, iid, &number, pdf.as_deref(), rounded, kind, extra).await;
        true
    }

    let mut created = false;
    if !paid_dep.is_empty() {
        let amount = sum(&paid_dep);
        let remaining = round2(tn(order.get("total")) - amount);
        created |= phase(ctx, &c, &mut order, &mut prepared, &KEYS, amount, &format!("Záloha k zakázce č. {disp}"), "deposit", Some(remaining), 0.0, &note, &disp, locale, Value::Null).await;
    }
    if !paid_bal.is_empty() && settled {
        let deposit_number = meta_text(&order, KEYS.invoice_number);
        let money = |x: f64| format_money(x, order.get("currency_code").and_then(Value::as_str), locale);
        let cp = commission_payments_text(&reqv, surcharge_total, &money, deposit_number.as_deref());
        created |= phase(ctx, &c, &mut order, &mut prepared, &BALANCE_KEYS, sum(&paid_bal), &format!("Doplatek zakázky č. {disp}"), "balance", None, surcharge_total, &note, &disp, locale, cp).await;
    }
    Ok(Outcome { status: if created { "created" } else { "exists" }, reason: None, state: None })
}

/// `commissionPaymentsText(splitCommissionPayments({ requests, surcharge }), money, depositInvoiceNumber)`.
pub fn commission_payments_text(reqs: &[Value], surcharge: f64, money: &dyn Fn(f64) -> String, deposit_number: Option<&str>) -> Value {
    let paid = |dep: bool| round2(reqs.iter().filter(|r| r["status"] == "paid" && super::documents::is_deposit_request(r) == dep).map(|r| tn(r.get("amount"))).sum());
    let deposit = paid(true);
    let balance = paid(false);
    let s = round2(surcharge.max(0.0).min(balance));
    let rest = round2(balance - s);
    let opt = |x: f64| if x > 0.005 { json!(money(x)) } else { Value::Null };
    json!({
        "deposit": opt(deposit),
        "depositInvoiceNumber": deposit_number.filter(|n| !n.is_empty()),
        "balance": opt(rest),
        "surcharge": opt(s),
        "totalPaid": money(round2(deposit + balance)),
    })
}

/// Subscriber `idoklad-invoice` na `payment.captured`.
pub async fn on_payment_captured(ctx: &Ctx, payment_id: &str) -> anyhow::Result<()> {
    let row: Option<(String, Option<chrono::DateTime<chrono::Utc>>, Option<String>)> = sqlx::query_as(
        "select p.provider_id, p.captured_at, (select l.order_id from order_payment_collection l where l.payment_collection_id = p.payment_collection_id and l.deleted_at is null limit 1)
           from payment p where p.id = $1 and p.deleted_at is null",
    )
    .bind(payment_id)
    .fetch_optional(&ctx.db)
    .await?;
    let Some((provider, captured_at, Some(order_id))) = row else { return Ok(()) };
    let Some(captured_at) = captured_at else { return Ok(()) };
    let has_po: bool = sqlx::query_scalar("select exists(select 1 from production_order where order_id = $1 and deleted_at is null)").bind(&order_id).fetch_one(&ctx.db).await.unwrap_or(false);
    if has_po {
        return ensure_made_to_order_invoices(ctx, &order_id).await;
    }
    ensure_invoice(ctx, &order_id, "payment", provider != DOBIRKA).await?;
    mark_paid(ctx, &order_id, Some(&json!(crate::db::iso(captured_at)))).await
}

// ── dobropis za refundaci (`issueCreditNoteForRefund`, `modules/idoklad/credit-note.ts`) ──

pub const TEST_MODE_CREDIT_NOTE_REASON: &str = "Zkušební režim — dobropis se vystaví až v ostrém režimu.";
const CREDIT_TOLERANCE: f64 = 0.011;

fn norm_name(v: Option<&Value>) -> String {
    super::legal::fold_diacritics(v.and_then(Value::as_str).unwrap_or("")).to_lowercase().trim().to_string()
}

fn credit_line_value(item: &Value) -> f64 {
    round2(tn(item.get("Amount")).abs() * tn(item.get("UnitPrice")))
}

fn credit_new_item(template: Option<&Value>, name: &str, quantity: f64, unit_price: f64, sign: f64, vat: i64) -> Value {
    let name: String = name.chars().take(200).collect();
    json!({
        "Name": if name.is_empty() { "Vrácení".to_string() } else { name },
        "Amount": crate::db::num_json(sign * quantity),
        "UnitPrice": crate::db::num_json(round2(unit_price)),
        "PriceType": template.and_then(|t| t.get("PriceType")).filter(|v| v.is_number()).cloned().unwrap_or(json!(0)),
        "VatRateType": template.and_then(|t| t.get("VatRateType")).filter(|v| v.is_number()).cloned().unwrap_or(json!(vat)),
        "IsTaxMovement": false,
        "DiscountPercentage": 0,
        "ItemType": 0,
    })
}

/// `buildCreditNoteItems` → (položky, strategie).
pub fn build_credit_note_items(draft: &Value, amount: f64, lines: &[Value], display: &str, vat: i64) -> (Vec<Value>, &'static str) {
    let items: Vec<Value> = draft.get("Items").and_then(Value::as_array).map(|a| a.iter().filter(|i| i.is_object()).cloned().collect()).unwrap_or_default();
    let sign = if items.iter().any(|i| tn(i.get("Amount")) < 0.0) { -1.0 } else { 1.0 };
    let template = items.iter().find(|i| norm_name(i.get("Name")) != "zaokrouhleni").or(items.first()).cloned();
    let amount = round2(amount);
    if !items.is_empty() {
        let total = round2(items.iter().map(credit_line_value).sum());
        if (total - amount).abs() <= CREDIT_TOLERANCE {
            return (items, "full");
        }
    }
    // `matchLines`.
    let matched = (|| -> Option<Vec<Value>> {
        if lines.is_empty() {
            return None;
        }
        let mut remaining: Vec<f64> = items.iter().map(|i| tn(i.get("Amount")).abs()).collect();
        let mut out = Vec::new();
        for line in lines {
            let q = tn(line.get("quantity")).trunc().max(0.0);
            let title = line.get("title");
            match line.get("type").and_then(Value::as_str) {
                Some("item") => {
                    if q < 1.0 {
                        return None;
                    }
                    let unit = round2(tn(line.get("amount")) / q);
                    let idx = items.iter().enumerate().position(|(i, it)| {
                        norm_name(it.get("Name")) != "zaokrouhleni" && norm_name(it.get("Name")) == norm_name(title) && remaining[i] >= q && (round2(tn(it.get("UnitPrice"))) - unit).abs() <= CREDIT_TOLERANCE
                    })?;
                    remaining[idx] -= q;
                    let mut it = items[idx].clone();
                    it["Amount"] = crate::db::num_json(sign * q);
                    out.push(it);
                }
                Some("shipping") => {
                    let idx: Vec<usize> = (0..items.len())
                        .filter(|&i| {
                            let n = norm_name(items[i].get("Name"));
                            (n.starts_with("postovne") || n == "balne") && remaining[i] > 0.0
                        })
                        .collect();
                    if idx.is_empty() {
                        return None;
                    }
                    let total = round2(idx.iter().map(|&i| credit_line_value(&items[i])).sum());
                    if (total - round2(tn(line.get("amount")))).abs() > CREDIT_TOLERANCE {
                        return None;
                    }
                    for i in idx {
                        let mut it = items[i].clone();
                        it["Amount"] = crate::db::num_json(sign * remaining[i]);
                        out.push(it);
                        remaining[i] = 0.0;
                    }
                }
                Some("component") => {
                    if q < 1.0 {
                        return None;
                    }
                    let t = title.and_then(Value::as_str).unwrap_or("komponenta balíčku");
                    out.push(credit_new_item(template.as_ref(), &format!("Vrácení — {t}"), q, tn(line.get("amount")) / q, sign, vat));
                }
                Some("custom") => {
                    let t = title.and_then(Value::as_str).unwrap_or("částka");
                    out.push(credit_new_item(template.as_ref(), &format!("Vrácení — {t}"), 1.0, tn(line.get("amount")), sign, vat));
                }
                _ => return None,
            }
        }
        Some(out)
    })();
    if let Some(m) = matched {
        let total = round2(m.iter().map(credit_line_value).sum());
        if (total - amount).abs() <= CREDIT_TOLERANCE {
            return (m, "matched");
        }
    }
    (vec![credit_new_item(template.as_ref(), &format!("Vrácení — objednávka #{display}"), 1.0, amount, sign, vat)], "single")
}

/// `storedCreditNotesOf`.
fn stored_credit_notes(order: &Obj) -> Vec<Value> {
    order
        .get("metadata")
        .and_then(|m| m.get("idoklad_credit_notes"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter(|e| e.get("refund_id").is_some_and(Value::is_string)).cloned().collect())
        .unwrap_or_default()
}

/// `issueCreditNoteForRefund` → výsledek `{ status, number?, pdf_url?, reason?, strategy? }`
/// (bez chybějících klíčů jako v JSON z TS). Nikdy nevyhodí.
pub async fn issue_credit_note_for_refund(ctx: &Ctx, order_id: &str, refund_id: &str, amount: f64, lines: &[Value], reason: &str) -> Value {
    issue_credit_note_for_refund_at(ctx, order_id, refund_id, amount, lines, reason, None).await
}

/// Totéž s `total` objednávky z doby PŘED vrácením peněz: `refundClaim` předává objednávku
/// načtenou na začátku (jen s čerstvými metadaty) — dobropisová řádka vrácení součet ještě
/// nesnížila a „plný dobropis“ se posuzuje proti původnímu součtu.
pub async fn issue_credit_note_for_refund_at(ctx: &Ctx, order_id: &str, refund_id: &str, amount: f64, lines: &[Value], reason: &str, total_before: Option<f64>) -> Value {
    if test_mode(ctx).await {
        return json!({ "status": "skipped", "reason": TEST_MODE_CREDIT_NOTE_REASON });
    }
    let Some(c) = client(ctx) else {
        return json!({ "status": "skipped", "reason": "iDoklad není nakonfigurován." });
    };
    let Some(order) = load_order(ctx, order_id).await else {
        return json!({ "status": "error", "reason": "Objednávka nenalezena." });
    };
    let mut out = Map::new();
    if let Some(a) = stored_credit_notes(&order).into_iter().find(|e| e.get("refund_id").and_then(Value::as_str) == Some(refund_id)) {
        out.insert("status".into(), json!("exists"));
        for (k, from) in [("number", "number"), ("pdf_url", "pdf_url"), ("strategy", "strategy")] {
            if let Some(v) = a.get(from).filter(|v| !v.is_null()) {
                out.insert(k.into(), v.clone());
            }
        }
        return Value::Object(out);
    }
    let Some(invoice_id) = invoice_id_of(&order, &KEYS) else {
        return json!({ "status": "skipped", "reason": "K objednávce není faktura — dobropis nelze vystavit." });
    };
    let amount = (amount * 100.0).round() / 100.0;
    if amount <= 0.0 {
        return json!({ "status": "skipped", "reason": "Nulová částka — není co dobropisovat." });
    }
    let currency = order.get("currency_code").and_then(Value::as_str).unwrap_or("czk").to_string();
    let total = total_before.unwrap_or_else(|| tn(order.get("total")));
    let full = amount >= total - super::refunds::epsilon_f64(&currency);
    if full && order.get("metadata").and_then(|m| m.get("idoklad_credit_note_id")).is_some_and(|v| !v.is_null() && v != &json!(0) && v != &json!("")) && stored_credit_notes(&order).is_empty() {
        out.insert("status".into(), json!("exists"));
        for (k, from) in [("number", "idoklad_credit_note_number"), ("pdf_url", "idoklad_credit_note_pdf_url")] {
            if let Some(v) = order.get("metadata").and_then(|m| m.get(from)).filter(|v| !v.is_null()) {
                out.insert(k.into(), v.clone());
            }
        }
        return Value::Object(out);
    }
    let _lock = order_lock(order_id).await;
    let disp = order.get("display_id").map(crate::body::js_string).unwrap_or_else(|| order_id.to_string());
    let reason_text: String = format!("{} — objednávka #{disp}", if reason.trim().is_empty() { "Vrácení peněz" } else { reason.trim() }).chars().take(200).collect();
    let vat = if c.cfg.vat_payer { 1 } else { 2 };
    // `createCreditNoteForInvoice`: koncept → položky podle košíku a důvod → `POST /CreditNotes`.
    let mut strategy = "single";
    let created = match c.request(reqwest::Method::GET, &format!("/CreditNotes/Default/{invoice_id}"), &[], None).await {
        Ok(draft) => {
            let (items, st) = build_credit_note_items(&draft, amount, lines, &disp, vat);
            strategy = st;
            let mut d = draft.as_object().cloned().unwrap_or_default();
            d.insert("Items".into(), Value::Array(items));
            d.insert("CreditNoteReason".into(), json!(reason_text));
            c.request(reqwest::Method::POST, "/CreditNotes", &[], Some(&Value::Object(d))).await
        }
        Err(e) => Err(e),
    };
    match created {
        Ok(cn) => {
            let id = cn.get("Id").and_then(Value::as_f64).unwrap_or(f64::NAN);
            let number = cn.get("DocumentNumber").and_then(Value::as_str).filter(|n| !n.is_empty()).map(String::from).unwrap_or_else(|| crate::body::js_string(&crate::db::num_json(id)));
            let pdf = match c.credit_note_pdf(id as i64, flavour(&order).1).await {
                Ok(bytes) => crate::store::orders::upload::create_file(&ctx.http, &format!("dobropis-{number}.pdf"), "application/pdf", bytes, true)
                    .await
                    .map_err(|e| tracing::warn!("[idoklad] PDF dobropisu {number} se nepodařilo uložit: {e}"))
                    .ok(),
                Err(e) => {
                    tracing::warn!("[idoklad] PDF dobropisu {number} se nepodařilo uložit: {}", e.message);
                    None
                }
            };
            // Metadata čerstvě (mezitím mohla přibýt stopa `refund_history`).
            let fresh: Option<Value> = sqlx::query_scalar(r#"select metadata from "order" where id = $1"#).bind(order_id).fetch_one(&ctx.db).await.ok().flatten();
            let mut list: Vec<Value> = fresh.as_ref().and_then(|m| m.get("idoklad_credit_notes")).and_then(Value::as_array).map(|a| a.iter().filter(|e| e.get("refund_id").is_some_and(Value::is_string)).cloned().collect()).unwrap_or_default();
            let issued_at = crate::db::iso(chrono::Utc::now());
            list.push(json!({ "refund_id": refund_id, "id": crate::db::num_json(id), "number": number, "pdf_url": pdf, "amount": crate::db::num_json(amount), "issued_at": issued_at, "strategy": strategy }));
            let mut patch = json!({ "idoklad_credit_notes": list });
            if full {
                patch["idoklad_credit_note_id"] = crate::db::num_json(id);
                patch["idoklad_credit_note_number"] = json!(number);
                patch["idoklad_credit_note_pdf_url"] = json!(pdf);
                patch["idoklad_credit_note_issued_at"] = json!(issued_at);
            }
            let _ = sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || $2, updated_at = now() where id = $1"#).bind(order_id).bind(&patch).execute(&ctx.db).await;
            tracing::info!("[idoklad] Dobropis {number} ({strategy}) na {amount} k objednávce #{disp} vystaven.");
            let mut out = Map::new();
            out.insert("status".into(), json!("issued"));
            out.insert("number".into(), json!(number));
            if let Some(p) = pdf {
                out.insert("pdf_url".into(), json!(p));
            }
            out.insert("strategy".into(), json!(strategy));
            Value::Object(out)
        }
        Err(e) => {
            let message = e.message.clone();
            tracing::error!("[idoklad] Dobropis k objednávce #{disp} (refundace {refund_id}) se nepodařilo vystavit: {message}");
            let _ = notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("idoklad-credit:{order_id}:{refund_id}"),
                    title: format!("iDoklad: dobropis k objednávce #{disp} se nepodařilo vystavit"),
                    description: Some(format!("{message} Vrácená částka: {}. Opravný doklad prosím vystavte ručně.", crate::body::js_string(&crate::db::num_json(amount)))),
                    audience: Some(Audience::Dev),
                    email: true,
                    resource: Some((order_id.to_string(), "order".into())),
                    ..Default::default()
                },
            )
            .await;
            json!({ "status": "error", "reason": message })
        }
    }
}
