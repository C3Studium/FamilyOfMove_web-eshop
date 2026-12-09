//! Poptávka → objednávka (`POST /admin/commission-inquiries/:id/create-order`,
//! `lib/commission-inquiry-order.ts` + `commission-inquiry-order-create.ts`, díl „feat-store“).
//!
//! Pořadí jako v Meduse:
//!  1. formulář (`CreateInquiryOrderSchema`, zod 4 — první hláška; anglická → obecná česká),
//!     poptávka (zvonek `commission-inquiry`; žádná = 404, už s objednávkou = 422),
//!     volba dopravy (`pickShippingOption`), plán (`planInquiryOrder`), region s Českem
//!     a výchozí kanál obchodu, účet zákazníka se stejným e-mailem;
//!  2. objednávka jako `createOrderWorkflow` — host podle e-mailu (`findOrCreateCustomerStep`),
//!     adresy, souhrn, řádek bez varianty za 0 Kč (`is_custom_price`), doprava za 0 Kč s daty
//!     volby; region obchodu je bez daní a řádek nejde slevit, takže daně ani slevy nevzniknou;
//!  3. snímková kolekce za 0 Kč (`production_lines`) připojená k objednávce, stav objednávky
//!     a zakázka hned (`initialize-merchant-order`);
//!  4. poptávka ← objednávka (`inquiry_order`, stav „Vyřízeno“), pak `order.placed` (potvrzení,
//!     upozornění majitelce, souhlasy… — po odpovědi jako lokální sběrnice Medusy);
//!  5. poznámka pro dílnu (cena bez odeslání) nebo domluvená cena s e-mailem (`sendAgreedPrice`).
//!
//! Odchylka: když selže krok 3, Medusa objednávku zruší (`cancelOrderWorkflow`); Rust ji
//! nechá a vrátí tutéž chybu 500 (krok 3 jen zapisuje do vlastních tabulek — nastane jen
//! při výpadku databáze).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::made_to_order::shipping::{is_pickup, method_data_for};
use crate::{
    cart::bn::Bn,
    checkout::dbx,
    error::{ApiError, ApiResult},
    ids,
    provoz::Ctx,
    AppState,
};

type Obj = Map<String, Value>;

const INVALID: &str = "Zkontrolujte prosím vyplněné údaje — něco chybí, nebo je v jiném tvaru.";
const ALREADY_ORDERED: &str = "K téhle poptávce už objednávka existuje.";
const MAX_DEPOSIT: f64 = 50.0;
const DEFAULT_DEPOSIT: f64 = 25.0;

// ── formulář ────────────────────────────────────────────────────────────────────

/// První hláška zod (pořadí klíčů schématu) + jestli ověření skončilo (chyba typu).
#[derive(Default)]
struct Z {
    first: Option<String>,
    aborted: bool,
}

impl Z {
    fn issue(&mut self, m: impl Into<String>, fatal: bool) {
        if self.first.is_none() {
            self.first = Some(m.into());
        }
        self.aborted |= fatal;
    }
}

fn received(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::String(_)) => "string",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn trim(s: &str) -> String {
    super::shipping_label_form::js_trim(s).to_string()
}

fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Textové pole: `None` = chybí (u nepovinného), jinak oříznutý text. `min` = `(1, hláška)`.
fn text(z: &mut Z, v: Option<&Value>, required: bool, nullable: bool, min: Option<&str>, max: (usize, Option<&str>)) -> Option<String> {
    match v {
        None if !required => None,
        Some(Value::Null) if nullable => None,
        Some(Value::String(s)) => {
            let t = trim(s);
            if let Some(m) = min {
                if len(&t) < 1 {
                    z.issue(m, false);
                }
            }
            if len(&t) > max.0 {
                z.issue(max.1.map(str::to_string).unwrap_or_else(|| format!("Too big: expected string to have <={} characters", max.0)), false);
            }
            Some(t)
        }
        other => {
            z.issue(format!("Invalid input: expected string, received {}", received(other)), true);
            None
        }
    }
}

/// `z.coerce.number({ message })` + `min` / `max` (+ `int`); `optional` / `nullable` jako schéma.
#[allow(clippy::too_many_arguments)]
fn number(z: &mut Z, v: Option<&Value>, optional: bool, nullable: bool, type_msg: &str, int_msg: Option<&str>, min: (f64, &str), max: (f64, &str)) -> Option<f64> {
    match v {
        None if optional => return None,
        Some(Value::Null) if nullable => return None,
        _ => {}
    }
    let n = match v {
        None => f64::NAN,
        other => crate::admin::merchant_orders::js_number(other),
    };
    if !n.is_finite() {
        z.issue(type_msg, true);
        return None;
    }
    if let Some(m) = int_msg {
        if n.fract() != 0.0 {
            z.issue(m, true);
            return None;
        }
    }
    if n < min.0 {
        z.issue(min.1, false);
    }
    if n > max.0 {
        z.issue(max.1, false);
    }
    Some(n)
}

fn boolean(z: &mut Z, v: Option<&Value>) -> Option<bool> {
    match v {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        other => {
            z.issue(format!("Invalid input: expected boolean, received {}", received(other)), true);
            None
        }
    }
}

/// Formulář po ověření (`parsed.data`).
#[derive(Default, Debug)]
struct Form {
    name: Option<String>,
    email: Option<String>,
    /// `None` = chybí (vezme se z poptávky), `Some(None)` = `null`.
    phone: Option<Option<String>>,
    title: String,
    brief: String,
    price: f64,
    deposit_percentage: Option<f64>,
    quantity: Option<f64>,
    delivery: String,
    address: Option<Obj>,
    parcel_size: Option<String>,
    fragile: Option<bool>,
    shipping_total: Option<f64>,
    packaging_total: Option<f64>,
    send_payment_link: Option<bool>,
    photo_urls: Option<Vec<String>>,
}

/// `CreateInquiryOrderSchema.safeParse(body)` → formulář, nebo hláška (`inquiryOrderIssueMessage`).
fn parse_form(body: &Value) -> Result<Form, String> {
    let mut z = Z::default();
    let Value::Object(b) = body else {
        return Err(INVALID.into());
    };
    let mut f = Form {
        name: text(&mut z, b.get("name"), false, false, Some("Doplňte jméno zákazníka."), (200, Some("Jméno je moc dlouhé."))),
        ..Default::default()
    };
    f.email = match b.get("email") {
        None => None,
        Some(Value::String(s)) => {
            let t = trim(s);
            if len(&t) > 320 {
                z.issue("E-mail je moc dlouhý.", false);
            }
            if !super::shipping_label_form::zod_email(&t) {
                z.issue("Zkontrolujte e-mail zákazníka — na něj odejde potvrzení.", false);
            }
            Some(t)
        }
        other => {
            z.issue(format!("Invalid input: expected string, received {}", received(other)), true);
            None
        }
    };
    f.phone = match b.get("phone") {
        None => None,
        Some(Value::Null) => Some(None),
        v => Some(text(&mut z, v, true, false, None, (40, Some("Telefon je moc dlouhý.")))),
    };
    f.title = text(&mut z, b.get("title"), true, false, Some("Doplňte název zakázky."), (200, Some("Název zakázky je moc dlouhý."))).unwrap_or_default();
    f.brief = text(&mut z, b.get("brief"), true, false, Some("Doplňte zadání — co se bude vyrábět."), (5000, Some("Zadání je moc dlouhé."))).unwrap_or_default();
    f.price = number(&mut z, b.get("price"), false, false, "Cena musí být číslo.", None, (0.0, "Cena nemůže být záporné."), (1_000_000.0, "Cena je nějak vysoké — zkontrolujte ho.")).unwrap_or(0.0);
    f.deposit_percentage = number(
        &mut z,
        b.get("deposit_percentage"),
        true,
        false,
        "Záloha musí být číslo.",
        None,
        (1.0, "Záloha musí být aspoň 1 %."),
        (MAX_DEPOSIT, "Záloha může být nejvýš 50 % ceny."),
    );
    f.quantity = number(&mut z, b.get("quantity"), true, false, "Počet kusů musí být číslo.", Some("Počet kusů musí být celé číslo."), (1.0, "Aspoň jeden kus."), (50.0, "Tolik kusů najednou nejde."));
    f.delivery = match b.get("delivery").and_then(Value::as_str) {
        Some(d @ ("pickup" | "post")) => d.to_string(),
        _ => {
            z.issue("Vyberte dopravu.", true);
            String::new()
        }
    };
    f.address = match b.get("address") {
        None | Some(Value::Null) => None,
        Some(Value::Object(a)) => {
            let mut o = Obj::new();
            let a1 = text(&mut z, a.get("address_1"), true, false, Some("Doplňte ulici a číslo domu."), (200, Some("Ulice je moc dlouhá.")));
            let a2 = text(&mut z, a.get("address_2"), false, true, None, (200, None));
            let city = text(&mut z, a.get("city"), true, false, Some("Doplňte město."), (120, Some("Město je moc dlouhé.")));
            let psc = match a.get("postal_code") {
                Some(Value::String(s)) => {
                    let t = trim(s);
                    if !regex::Regex::new(r"^\d{3}\s?\d{2}$").expect("regex").is_match(&t) {
                        z.issue("PSČ má pět číslic, třeba 397 01.", false);
                    }
                    Some(t)
                }
                other => {
                    z.issue(format!("Invalid input: expected string, received {}", received(other)), true);
                    None
                }
            };
            let company = text(&mut z, a.get("company"), false, true, None, (200, None));
            for (k, v) in [("address_1", a1), ("address_2", a2), ("city", city), ("postal_code", psc), ("company", company)] {
                if let Some(v) = v {
                    o.insert(k.into(), json!(v));
                }
            }
            Some(o)
        }
        other => {
            z.issue(format!("Invalid input: expected object, received {}", received(other)), true);
            None
        }
    };
    f.parcel_size = match b.get("parcel_size") {
        None => None,
        Some(Value::String(s)) if s == "male" || s == "velke" => Some(s.clone()),
        _ => {
            z.issue("Invalid option: expected one of \"male\"|\"velke\"", true);
            None
        }
    };
    f.fragile = boolean(&mut z, b.get("fragile"));
    f.shipping_total = number(&mut z, b.get("shipping_total"), true, true, "Poštovné musí být číslo.", None, (0.0, "Poštovné nemůže být záporné."), (1_000_000.0, "Poštovné je nějak vysoké — zkontrolujte ho."));
    f.packaging_total = number(&mut z, b.get("packaging_total"), true, true, "Balné musí být číslo.", None, (0.0, "Balné nemůže být záporné."), (1_000_000.0, "Balné je nějak vysoké — zkontrolujte ho."));
    f.send_payment_link = boolean(&mut z, b.get("send_payment_link"));
    f.photo_urls = match b.get("photo_urls") {
        None => None,
        Some(Value::Array(list)) => {
            let mut out = vec![];
            for u in list {
                match u {
                    Value::String(s) => {
                        let t = trim(s);
                        if url::Url::parse(&t).map(|x| x.host_str().is_none()).unwrap_or(true) {
                            z.issue("Invalid URL", false);
                        }
                        out.push(t);
                    }
                    other => z.issue(format!("Invalid input: expected string, received {}", received(Some(other))), true),
                }
            }
            if list.len() > 20 {
                z.issue("Too big: expected array to have <=20 items", false);
            }
            Some(out)
        }
        other => {
            z.issue(format!("Invalid input: expected array, received {}", received(other)), true);
            None
        }
    };
    if !z.aborted && f.delivery == "post" && f.address.is_none() {
        z.issue("Pro Českou poštu doplňte doručovací adresu.", false);
    }
    match z.first {
        None => Ok(f),
        // `inquiryOrderIssueMessage`: česká hláška, jinak obecná.
        Some(m) if m.to_lowercase().chars().any(|c| "áčďéěíňóřšťúůýž".contains(c)) => Err(m),
        Some(_) => Err(INVALID.into()),
    }
}

// ── plán ────────────────────────────────────────────────────────────────────────

fn round2(v: f64) -> f64 {
    (v * 100.0).round_ties_even_js() / 100.0
}

/// JS `Math.round` (polovina nahoru).
trait JsRound {
    fn round_ties_even_js(self) -> f64;
}
impl JsRound for f64 {
    fn round_ties_even_js(self) -> f64 {
        (self + 0.5).floor()
    }
}

/// `Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 2 })` + „ Kč“.
fn format_kc(v: f64) -> String {
    let r = round2(v);
    let neg = r < 0.0;
    let abs = r.abs();
    let int = abs.trunc() as u64;
    let frac = ((abs - abs.trunc()) * 100.0).round() as u64;
    let digits = int.to_string();
    let mut grouped = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push('\u{a0}');
        }
        grouped.push(c);
    }
    let mut s = format!("{}{grouped}", if neg { "-" } else { "" });
    if frac > 0 {
        let f = format!("{frac:02}");
        s.push(',');
        s.push_str(f.trim_end_matches('0'));
    }
    format!("{s} Kč")
}

/// `splitName`: první slovo = jméno, zbytek příjmení.
fn split_name(name: &str) -> (String, String) {
    let parts: Vec<&str> = name.split_whitespace().collect();
    match parts.split_first() {
        None => (String::new(), String::new()),
        Some((first, rest)) => (first.to_string(), rest.join(" ")),
    }
}

/// `formatPostalCode`.
fn format_psc(v: &str) -> String {
    let d: String = v.chars().filter(|c| !c.is_whitespace()).collect();
    if d.len() == 5 && d.chars().all(|c| c.is_ascii_digit()) {
        format!("{} {}", &d[..3], &d[3..])
    } else {
        trim(v)
    }
}

/// `clampContractPercentage(value, 25)`.
fn clamp_pct(v: f64) -> f64 {
    let base = if v > 0.0 { v } else { DEFAULT_DEPOSIT };
    base.clamp(1.0, MAX_DEPOSIT)
}

struct Plan {
    email: String,
    address: Obj,
    method_name: String,
    method_data: Value,
    item_title: String,
    quantity: f64,
    item_metadata: Value,
    order_metadata: Value,
    deposit_percentage: f64,
    specification: String,
    agreed: Option<(f64, f64, f64, f64)>,
    internal_note: Option<String>,
}

/// `planInquiryOrder` (čistá funkce).
fn plan(inquiry_id: &str, inquiry: &Value, form: &Form, option: &Obj) -> Plan {
    let rec = |k: &str| inquiry.get(k).and_then(Value::as_str).map(str::to_string);
    let name = trim(&form.name.clone().or_else(|| rec("name")).unwrap_or_default());
    let email = trim(&form.email.clone().or_else(|| rec("email")).unwrap_or_default());
    let phone = match &form.phone {
        None => rec("phone").map(|p| trim(&p)).unwrap_or_default(),
        Some(p) => p.clone().map(|p| trim(&p)).unwrap_or_default(),
    };
    let (first, last) = split_name(&name);
    let provider = option.get("provider_id").and_then(Value::as_str);
    let pickup = is_pickup(provider);
    let quantity = form.quantity.unwrap_or(1.0).floor().max(1.0);
    let specification = trim(&form.brief);
    let allowed: Vec<String> = inquiry.get("photo_urls").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    let photos: Vec<String> = form.photo_urls.clone().unwrap_or_else(|| allowed.clone()).into_iter().filter(|u| allowed.contains(u)).collect();
    let pct = clamp_pct(form.deposit_percentage.unwrap_or(DEFAULT_DEPOSIT));
    let a = |k: &str| form.address.as_ref().and_then(|a| a.get(k)).and_then(Value::as_str).map(trim).unwrap_or_default();
    let mut address = Obj::new();
    address.insert("first_name".into(), json!(first));
    address.insert("last_name".into(), json!(last));
    address.insert("phone".into(), json!(phone));
    address.insert("company".into(), json!(if pickup { String::new() } else { a("company") }));
    address.insert("address_1".into(), json!(if pickup { String::new() } else { a("address_1") }));
    address.insert("address_2".into(), json!(if pickup { String::new() } else { a("address_2") }));
    address.insert("city".into(), json!(if pickup { String::new() } else { a("city") }));
    address.insert("postal_code".into(), json!(if pickup { String::new() } else { format_psc(&a("postal_code")) }));
    address.insert("country_code".into(), json!("cz"));
    let parcel_size = form.parcel_size.clone().unwrap_or_else(|| "male".into());
    let fragile = form.fragile != Some(false);
    let option_data = option.get("data").cloned().unwrap_or(Value::Null);
    let shipping = if pickup {
        0.0
    } else {
        round2(form.shipping_total.unwrap_or_else(|| {
            // `postageFor` — `shipmentPrice({...DEFAULT_RATES.posta, ...data.rates}, [jeden balík])`.
            let rates = json!({ "id": "cp-address", "rates": option_data.get("rates").cloned().unwrap_or(Value::Null) });
            let line: Obj = json!({ "quantity": 1, "metadata": { "ship_class": parcel_size, "ship_fragile": fragile } }).as_object().cloned().unwrap_or_default();
            crate::cart::calc_shipping::domestic_price(&rates, &[line])
        }))
    };
    let packaging = if pickup { 0.0 } else { round2(form.packaging_total.unwrap_or(0.0)) };
    let price = round2(form.price);
    let send = price > 0.005 && form.send_payment_link != Some(false);
    let mut mto = Obj::new();
    mto.insert("specification".into(), json!(specification));
    if !photos.is_empty() {
        mto.insert("photos".into(), json!(photos));
    }
    let option_name = option.get("name").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| (if pickup { "Osobní odběr" } else { "Česká pošta" }).into());
    let internal_note = (price > 0.005 && !send).then(|| {
        format!(
            "Cena z poptávky: {}, záloha {} %{}{} — zákazníkovi zatím neodeslaná.",
            format_kc(price),
            crate::body::js_string(&crate::db::num_json(pct)),
            if shipping > 0.005 { format!(", poštovné {}", format_kc(shipping)) } else { String::new() },
            if packaging > 0.005 { format!(", balné {}", format_kc(packaging)) } else { String::new() },
        )
    });
    Plan {
        email,
        address,
        method_name: option_name.clone(),
        method_data: method_data_for(option.get("name").and_then(Value::as_str).unwrap_or(""), provider, option.get("data")),
        item_title: trim(&form.title),
        quantity,
        item_metadata: json!({
            "made_to_order": Value::Object(mto),
            "price_on_request": true,
            "commission_inquiry_id": inquiry_id,
            "ship_class": parcel_size,
            "ship_fragile": fragile,
        }),
        order_metadata: json!({ "locale": "cs", "country_code": "cz", "commission_inquiry_id": inquiry_id, "created_from": "commission-inquiry" }),
        deposit_percentage: pct,
        specification,
        agreed: send.then_some((price, pct, shipping, packaging)),
        internal_note,
    }
}

// ── doprava ─────────────────────────────────────────────────────────────────────

/// `pickShippingOption(listShippingOptions(…), delivery)` — pořadí výpisu modulu.
async fn pick_option(db: &sqlx::PgPool, delivery: &str) -> ApiResult<Option<Obj>> {
    let rows: Vec<Obj> = sqlx::query("select id, name, provider_id, data, service_zone_id from shipping_option where deleted_at is null")
        .fetch_all(db)
        .await?
        .iter()
        .map(crate::db::row_json)
        .collect();
    for o in rows {
        let data = o.get("data").cloned().unwrap_or(Value::Null);
        if data.get("is_return") == Some(&Value::Bool(true)) {
            continue;
        }
        let zones: Vec<String> = sqlx::query_scalar("select coalesce(country_code, '') from geo_zone where service_zone_id = $1 and deleted_at is null")
            .bind(o.get("service_zone_id").and_then(Value::as_str).unwrap_or(""))
            .fetch_all(db)
            .await?;
        // Bez zón neodmítat — rozhodne jen druh volby.
        if !zones.is_empty() && !zones.iter().any(|c| c.eq_ignore_ascii_case("cz")) {
            continue;
        }
        let pickup = is_pickup(o.get("provider_id").and_then(Value::as_str));
        let fits = if delivery == "pickup" {
            pickup
        } else {
            !pickup && data.get("id").map(crate::body::js_string).as_deref() == Some("cp-address") && data.get("international") != Some(&Value::Bool(true))
        };
        if fits {
            return Ok(Some(o));
        }
    }
    Ok(None)
}

// ── routa ───────────────────────────────────────────────────────────────────────

/// `POST /admin/commission-inquiries/:id/create-order`.
pub async fn create_order(State(state): State<Arc<AppState>>, Path(inquiry_id): Path<String>, req: Request) -> Response {
    let raw = super::products::raw(req).await;
    // Nečitelné tělo = 400; pole projde do schématu.
    let Some(body) = super::shipping_label_form::body_json(&raw.body) else { return ApiError::Invalid("Tělo požadavku není platný JSON objekt.".into()).into_response() };
    let form = match parse_form(&body) {
        Ok(f) => f,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    match run(&ctx, &inquiry_id, form).await {
        Ok(v) => (StatusCode::CREATED, Json(v)).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn run(ctx: &Ctx, inquiry_id: &str, form: Form) -> ApiResult<Value> {
    let db = &ctx.db;
    // 1) Poptávka.
    let row = sqlx::query("select id, created_at, data from notification where id = $1 and channel = 'feed' and trigger_type = 'commission-inquiry' and deleted_at is null limit 1")
        .bind(inquiry_id)
        .fetch_optional(db)
        .await?
        .map(|r| crate::db::row_json(&r));
    let gone = || ApiError::NotFound("Tahle poptávka už neexistuje.".into());
    let Some(row) = row else { return Err(gone()) };
    let data = row.get("data").cloned().unwrap_or(Value::Null);
    let created = row.get("created_at").and_then(Value::as_str).unwrap_or("").to_string();
    let Some(record) = super::inquiries::record(ctx, inquiry_id, &created, &data) else { return Err(gone()) };
    let ordered = data.get("inquiry_order").and_then(|r| r.get("order_id")).and_then(Value::as_str).is_some_and(|s| !trim(s).is_empty());
    if ordered {
        return Err(ApiError::Duplicate(ALREADY_ORDERED.into()));
    }
    let Some(option) = pick_option(db, &form.delivery).await? else {
        return Err(ApiError::NotFound(if form.delivery == "pickup" { "V obchodě chybí doprava „Osobní odběr“." } else { "V obchodě chybí doprava „Česká pošta — na adresu“." }.into()));
    };
    let p = plan(inquiry_id, &record, &form, &option);
    if p.email.is_empty() {
        return Err(ApiError::Invalid("Doplňte e-mail zákazníka — na něj odejde potvrzení.".into()));
    }
    // `shopContext`: region s Českem (jinak CZK), výchozí kanál obchodu (jinak první kanál).
    let regions: Vec<Obj> = sqlx::query(
        "select r.id, r.currency_code, coalesce((select bool_or(lower(c.iso_2) = 'cz') from region_country c where c.region_id = r.id and c.deleted_at is null), false) as cz
           from region r where r.deleted_at is null limit 50",
    )
    .fetch_all(db)
    .await?
    .iter()
    .map(crate::db::row_json)
    .collect();
    let region = regions
        .iter()
        .find(|r| r.get("cz") == Some(&Value::Bool(true)))
        .or_else(|| regions.iter().find(|r| r.get("currency_code").and_then(Value::as_str).is_some_and(|c| c.eq_ignore_ascii_case("czk"))))
        .cloned()
        .ok_or_else(|| ApiError::NotFound("V obchodě chybí region pro Česko.".into()))?;
    let mut channel: Option<String> = sqlx::query_scalar("select default_sales_channel_id from store where deleted_at is null limit 1").fetch_optional(db).await?.flatten();
    if channel.is_none() {
        channel = sqlx::query_scalar("select id from sales_channel where deleted_at is null limit 1").fetch_optional(db).await?;
    }
    // `accountCustomerId`: účet na webu se stejným e-mailem (hosté se přeskočí).
    let account: Option<String> = sqlx::query_scalar("select id from customer where email = $1 and has_account = true and deleted_at is null limit 1")
        .bind(p.email.to_lowercase())
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    // `findOrCreateCustomerStep` (host podle e-mailu, když účet není).
    let customer = crate::cart::flows::find_or_create_customer(db, account.as_deref(), Some(&p.email)).await?;
    let customer_id = customer.as_ref().and_then(|c| c.get("id")).cloned().unwrap_or(Value::Null);
    let currency = region.get("currency_code").and_then(Value::as_str).unwrap_or("czk").to_lowercase();

    // 2) Objednávka (`createOrdersStep`) + 3) snímková kolekce a odkaz.
    let order_id = ids::entity_id("order");
    let li_id = ids::entity_id("ordli");
    let pc_id = ids::entity_id("pay_col");
    let mut tx = db.begin().await?;
    let mut addr_ids = vec![];
    for _ in 0..2 {
        let mut a = p.address.clone();
        let id = ids::entity_id("ordaddr");
        a.insert("id".into(), json!(id));
        dbx::insert(&mut *tx, "order_address", &a).await?;
        addr_ids.push(id);
    }
    let mut order = Obj::new();
    order.insert("id".into(), json!(order_id));
    order.insert("region_id".into(), region.get("id").cloned().unwrap_or(Value::Null));
    order.insert("customer_id".into(), customer_id);
    order.insert("sales_channel_id".into(), json!(channel));
    order.insert("status".into(), json!("pending"));
    order.insert("email".into(), json!(p.email));
    order.insert("currency_code".into(), json!(currency));
    order.insert("billing_address_id".into(), json!(addr_ids[0]));
    order.insert("shipping_address_id".into(), json!(addr_ids[1]));
    order.insert("metadata".into(), p.order_metadata.clone());
    order.insert("version".into(), json!(1));
    order.insert("is_draft_order".into(), json!(false));
    dbx::insert(&mut *tx, "order", &order).await?;
    let mut totals = Obj::new();
    for k in ["paid_total", "refunded_total", "accounting_total", "credit_line_total", "transaction_total", "pending_difference", "current_order_total", "original_order_total"] {
        totals.insert(k.into(), Bn::ZERO.json());
        totals.insert(format!("raw_{k}"), Bn::ZERO.raw());
    }
    let mut sum = Obj::new();
    sum.insert("id".into(), json!(ids::entity_id("ordsum")));
    sum.insert("order_id".into(), json!(order_id));
    sum.insert("version".into(), json!(1));
    sum.insert("totals".into(), Value::Object(totals));
    dbx::insert(&mut *tx, "order_summary", &sum).await?;
    let sm_id = ids::entity_id("ordsm");
    let mut sm = Obj::new();
    sm.insert("id".into(), json!(sm_id));
    sm.insert("name".into(), json!(p.method_name));
    dbx::money(&mut sm, "amount", &Bn::ZERO);
    sm.insert("is_tax_inclusive".into(), json!(false));
    sm.insert("is_custom_amount".into(), json!(false));
    sm.insert("shipping_option_id".into(), option.get("id").cloned().unwrap_or(Value::Null));
    sm.insert("data".into(), p.method_data.clone());
    dbx::insert(&mut *tx, "order_shipping_method", &sm).await?;
    let mut link = Obj::new();
    link.insert("id".into(), json!(ids::entity_id("ordspmv")));
    link.insert("order_id".into(), json!(order_id));
    link.insert("version".into(), json!(1));
    link.insert("shipping_method_id".into(), json!(sm_id));
    dbx::insert(&mut *tx, "order_shipping", &link).await?;
    let mut li = Obj::new();
    li.insert("id".into(), json!(li_id));
    li.insert("title".into(), json!(p.item_title));
    li.insert("is_discountable".into(), json!(false));
    li.insert("is_giftcard".into(), json!(false));
    li.insert("is_custom_price".into(), json!(true));
    li.insert("is_tax_inclusive".into(), json!(false));
    li.insert("requires_shipping".into(), json!(true));
    dbx::money(&mut li, "unit_price", &Bn::ZERO);
    li.insert("metadata".into(), p.item_metadata.clone());
    dbx::insert(&mut *tx, "order_line_item", &li).await?;
    let qty = Bn::from_f64(p.quantity);
    let mut oi = Obj::new();
    oi.insert("id".into(), json!(ids::entity_id("orditem")));
    oi.insert("order_id".into(), json!(order_id));
    oi.insert("version".into(), json!(1));
    oi.insert("item_id".into(), json!(li_id));
    dbx::money(&mut oi, "quantity", &qty);
    for k in ["fulfilled", "delivered", "shipped", "return_requested", "return_received", "return_dismissed", "written_off"] {
        dbx::money(&mut oi, &format!("{k}_quantity"), &Bn::ZERO);
    }
    oi.insert("metadata".into(), p.item_metadata.clone());
    dbx::insert(&mut *tx, "order_item", &oi).await?;
    // `inquirySnapshotCollectionMetadata` — jako pokladna u výrobku s cenou po domluvě.
    let line = json!({
        "line_item_id": li_id,
        "product_id": null,
        "variant_id": null,
        "line_total": 0,
        "deposit_percentage": crate::db::num_json(p.deposit_percentage),
        "deposit_amount": 0,
        "contract_deposit_percentage": crate::db::num_json(p.deposit_percentage),
        "contract_deposit_amount": 0,
        "contract_line_base": 0,
        "production_time_min_days": null,
        "production_time_max_days": null,
        "specification": if p.specification.is_empty() { Value::Null } else { json!(p.specification) },
    });
    let mut pc = Obj::new();
    pc.insert("id".into(), json!(pc_id));
    pc.insert("currency_code".into(), json!(currency));
    dbx::money(&mut pc, "amount", &Bn::ZERO);
    pc.insert("status".into(), json!("not_paid"));
    pc.insert(
        "metadata".into(),
        json!({ "made_to_order": true, "original_cart_total": 0, "checkout_payment_amount": 0, "production_lines": [line], "commission_inquiry_id": inquiry_id }),
    );
    dbx::insert(&mut *tx, "payment_collection", &pc).await?;
    let mut opc = Obj::new();
    opc.insert("id".into(), json!(ids::entity_id("ordpay")));
    opc.insert("order_id".into(), json!(order_id));
    opc.insert("payment_collection_id".into(), json!(pc_id));
    dbx::insert(&mut *tx, "order_payment_collection", &opc).await?;
    tx.commit().await?;

    // 3) Stav objednávky a zakázka hned (`initializeMerchantOrder`).
    let init: anyhow::Result<()> = async {
        crate::checkout::effects::merchant_order_state(ctx, &order_id).await?;
        crate::checkout::commission::initialize(ctx, &order_id).await?;
        Ok(())
    }
    .await;
    if let Err(e) = init {
        tracing::error!("[poptávka] Objednávku {order_id} se nepodařilo dokončit: {e}");
        return Err(ApiError::Json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "type": "unexpected_state", "message": "Zakázku k objednávce se nepodařilo založit — objednávka je zrušená, zkuste to prosím znovu." }),
        ));
    }

    // 6) Poptávka → objednávka (dřív než e-maily: druhý klik už nic nezaloží).
    let display: Option<i64> = sqlx::query_scalar(r#"select display_id::bigint from "order" where id = $1"#).bind(&order_id).fetch_optional(db).await?.flatten();
    let display_id = display.filter(|d| *d != 0);
    let mut nd = data.as_object().cloned().unwrap_or_default();
    nd.insert("inquiry_order".into(), json!({ "order_id": order_id, "display_id": display_id, "created_at": crate::db::iso(chrono::Utc::now()) }));
    nd.insert("inquiry_status".into(), json!("done"));
    sqlx::query("update notification set data = $2, updated_at = now() where id = $1").bind(inquiry_id).bind(Value::Object(nd)).execute(db).await?;

    // 4) `order.placed` — odběratelé po odpovědi (lokální sběrnice Medusy).
    // Upozornění majitelce čte objednávku hned po `emit` (ještě bez kolekce doplatku z ceny) —
    // cena se pošle až po něm.
    let (c2, oid) = (ctx.clone(), order_id.clone());
    let (tx_up, rx_up) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        crate::checkout::effects::after_order_placed_signal(&c2, crate::checkout::effects::Placed { order_id: oid, captured_payment: None }, Some(tx_up)).await
    });
    let _ = rx_up.await;

    // 5) Domluvená cena, nebo aspoň poznámka u zakázky.
    let po: Option<Obj> = sqlx::query("select * from production_order where order_id = $1 and deleted_at is null limit 1")
        .bind(&order_id)
        .fetch_optional(db)
        .await?
        .map(|r| crate::db::row_json(&r));
    let mut emailed = false;
    let mut warning: Option<&str> = None;
    if let (Some(po), Some(note)) = (&po, &p.internal_note) {
        let mut tx = db.begin().await?;
        let mut ch = Obj::new();
        ch.insert("internal_note".into(), json!(note));
        let _ = super::wdb::update(&mut tx, "production_order", po, &ch).await;
        let _ = tx.commit().await;
    }
    if let (Some(po), Some((price, pct, shipping, packaging))) = (&po, p.agreed) {
        let mut b = Obj::new();
        b.insert("agreed_total".into(), crate::db::num_json(price));
        b.insert("deposit_percentage".into(), crate::db::num_json(pct));
        b.insert("shipping_total".into(), crate::db::num_json(shipping));
        b.insert("packaging_total".into(), crate::db::num_json(packaging));
        match super::made_to_order::money::send_agreed_price_mail(ctx, &order_id, po, &b).await {
            Ok(true) => emailed = true,
            Ok(false) => warning = Some("Objednávka je založená, ale e-mail s cenou neodešel. Pošlete ho z objednávky."),
            Err(e) => {
                tracing::warn!("[poptávka] Cenu k objednávce {order_id} se nepodařilo poslat: {e}");
                warning = Some("Objednávka je založená, ale cenu se nepodařilo poslat. Pošlete ji z objednávky.");
            }
        }
    }
    Ok(json!({ "order_id": order_id, "display_id": display_id, "emailed_price": emailed, "warning": warning }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formular_prvni_hlaska() {
        let ok = json!({ "title": " Mísa ", "brief": "Zadání", "price": "1200", "delivery": "post", "address": { "address_1": "Lipová 1", "city": "Písek", "postal_code": "39701" } });
        let f = parse_form(&ok).expect("platné");
        assert_eq!(f.title, "Mísa");
        assert_eq!(f.price, 1200.0);
        assert_eq!(parse_form(&json!({ "title": "", "brief": "x", "price": 1, "delivery": "pickup" })).unwrap_err(), "Doplňte název zakázky.");
        assert_eq!(parse_form(&json!({ "title": "x", "brief": "x", "delivery": "pickup" })).unwrap_err(), "Cena musí být číslo.");
        assert_eq!(parse_form(&json!({ "title": "x", "brief": "x", "price": 1, "delivery": "post" })).unwrap_err(), "Pro Českou poštu doplňte doručovací adresu.");
        assert_eq!(parse_form(&json!({ "title": 5, "brief": "x", "price": 1, "delivery": "pickup" })).unwrap_err(), INVALID);
        assert_eq!(parse_form(&json!({ "title": "x", "brief": "x", "price": 1, "delivery": "pickup", "quantity": 1.5 })).unwrap_err(), "Počet kusů musí být celé číslo.");
    }

    #[test]
    fn castky_a_jmena() {
        assert_eq!(format_kc(1500.0), "1\u{a0}500 Kč");
        assert_eq!(format_kc(1234567.5), "1\u{a0}234\u{a0}567,5 Kč");
        assert_eq!(format_kc(99.999), "100 Kč");
        assert_eq!(split_name("Jana Marie  Nová"), ("Jana".to_string(), "Marie Nová".to_string()));
        assert_eq!(format_psc("39701"), "397 01");
        assert_eq!(clamp_pct(80.0), 50.0);
        assert_eq!(clamp_pct(0.0), 25.0);
    }
}
