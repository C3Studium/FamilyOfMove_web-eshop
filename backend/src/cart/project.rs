//! Chování košíku, které přidává projekt (`backend/src/lib/*`, `workflows/*`, háčky):
//!
//! - balné u každého výrobku a razítka zásilky na řádcích (`lib/packaging.ts`) —
//!   srovnání při čtení košíku,
//! - kontroly přidání (`workflows/hooks/validate-personalized-product.ts`): poukaz
//!   s vlastní částkou, výrobek na míru, rezervace kusu z výprodeje na 30 minut
//!   (`lib/clearance-hold.ts`),
//! - cena položky z vlastní cesty (`workflows/steps/get-custom-price.ts`),
//! - zakázka po kusech (`workflows/custom-add-to-cart.ts`), zadání zakázky
//!   (`lib/commission-brief.ts`), nastavení poukazu (`lib/voucher.ts`),
//! - ochrana řádků balného a doběrečného (`lib/dobirka-fee.ts`),
//! - vypnuté regiony (`lib/delivery-countries.ts`).

use std::{
    collections::HashMap,
    sync::OnceLock,
    time::{Duration, Instant},
};

use chrono::Utc;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use tokio::sync::{Mutex, RwLock};

use super::{
    calc_shipping, flows,
    model::{self, s, CartGraph, Obj},
};
use crate::{
    error::{ApiError, ApiResult},
    ids,
};

pub fn truthy_js(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Null => false,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn meta_true(meta: Option<&Value>, key: &str) -> bool {
    meta.and_then(|m| m.get(key)) == Some(&Value::Bool(true))
}

fn meta_true_or_str(meta: Option<&Value>, key: &str) -> bool {
    matches!(meta.and_then(|m| m.get(key)), Some(Value::Bool(true))) || matches!(meta.and_then(|m| m.get(key)), Some(Value::String(s)) if s == "true")
}

pub fn is_international_option(data: &Value) -> bool {
    data.get("international") == Some(&Value::Bool(true))
}

pub fn is_price_on_request(meta: Option<&Value>) -> bool {
    meta_true(meta, "price_on_request")
}

pub fn is_custom_amount_voucher(meta: Option<&Value>) -> bool {
    meta_true_or_str(meta, "voucher_custom_amount")
}

pub fn is_gift_voucher_product(meta: Option<&Value>) -> bool {
    meta_true_or_str(meta, "gift_voucher") || is_custom_amount_voucher(meta)
}

pub fn is_clearance(meta: Option<&Value>) -> bool {
    meta_true(meta, "clearance")
}

/// Řádek balného: značka a žádný produkt za ním.
pub fn is_packaging_line(row: &Obj) -> bool {
    row.get("metadata").and_then(|m| m.get("packaging_fee")).is_some_and(truthy_js)
        && row.get("variant_id").is_none_or(Value::is_null)
        && row.get("product_id").is_none_or(Value::is_null)
}

pub fn is_dobirka_fee_line(row: &Obj) -> bool {
    row.get("metadata").and_then(|m| m.get("dobirka_fee")).is_some_and(truthy_js)
        && row.get("variant_id").is_none_or(Value::is_null)
        && row.get("product_id").is_none_or(Value::is_null)
}

pub fn is_service_line(row: &Obj) -> bool {
    is_packaging_line(row) || is_dobirka_fee_line(row)
}

// ── poukaz s vlastní částkou (`lib/voucher.ts`) ───────────────────────────────────

#[derive(Clone, Debug)]
pub struct VoucherConfig {
    pub min: i64,
    pub max: i64,
    pub step: i64,
    pub currency: String,
}

fn positive_int(v: Option<&Value>) -> Option<i64> {
    let f = match v? {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().ok()?
            }
        }
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        _ => return None,
    };
    (f.fract() == 0.0 && f > 0.0).then_some(f as i64)
}

pub fn voucher_config(meta: Option<&Value>) -> VoucherConfig {
    let min = positive_int(meta.and_then(|m| m.get("voucher_min"))).unwrap_or(100);
    let max_raw = positive_int(meta.and_then(|m| m.get("voucher_max"))).unwrap_or(10000);
    let max = if max_raw >= min { max_raw } else { min.max(10000) };
    let step = positive_int(meta.and_then(|m| m.get("voucher_step"))).unwrap_or(100);
    let cur = meta.and_then(|m| m.get("voucher_currency")).and_then(Value::as_str).map(str::trim).filter(|c| c.len() == 3 && c.chars().all(|x| x.is_ascii_alphabetic()));
    VoucherConfig { min, max, step, currency: cur.map(str::to_lowercase).unwrap_or_else(|| "czk".into()) }
}

fn unit_of(c: &str) -> String {
    match c {
        "czk" => "Kč".into(),
        "eur" => "€".into(),
        other => other.to_uppercase(),
    }
}

fn fmt_int(v: i64) -> String {
    let s = v.abs().to_string();
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(' ');
        }
        out.push(ch);
    }
    if v < 0 {
        format!("-{out}")
    } else {
        out
    }
}

/// `validateVoucherAmount` → částka nebo zpráva.
pub fn validate_voucher_amount(raw: Option<&Value>, cfg: &VoucherConfig, currency: Option<&str>) -> Result<i64, String> {
    let unit = unit_of(&cfg.currency);
    if let Some(c) = currency.filter(|c| !c.is_empty()) {
        if c.to_lowercase() != cfg.currency {
            return Err(format!("Dárkový poukaz s vlastní částkou lze zatím koupit jen v měně {unit}."));
        }
    }
    let text = match raw {
        Some(Value::Number(n)) => crate::body::js_string(&Value::Number(n.clone())),
        Some(Value::Null) | None => String::new(),
        Some(v) => crate::body::js_string(v).trim().split_whitespace().collect::<String>(),
    };
    if text.is_empty() {
        return Err("Zadejte prosím částku poukazu.".into());
    }
    let amount: f64 = match text.replacen(',', ".", 1).parse::<f64>() {
        Ok(a) if a.is_finite() => a,
        _ => return Err("Zadejte prosím částku poukazu číslem.".into()),
    };
    if amount.fract() != 0.0 {
        let whole = match cfg.currency.as_str() {
            "czk" => "korunách",
            "eur" => "eurech",
            _ => "jednotkách",
        };
        return Err(format!("Částku poukazu zadejte v celých {whole}."));
    }
    let a = amount as i64;
    if a < cfg.min || a > cfg.max {
        return Err(format!("Částka poukazu musí být od {} do {} {unit}.", fmt_int(cfg.min), fmt_int(cfg.max)));
    }
    if (a - cfg.min) % cfg.step != 0 {
        return Err(format!(
            "Částku poukazu zadejte po {} {unit} (např. {}, {} …).",
            fmt_int(cfg.step),
            fmt_int(cfg.min),
            fmt_int(cfg.min + cfg.step)
        ));
    }
    Ok(a)
}

pub fn voucher_amount_pending(item_meta: Option<&Value>) -> bool {
    match item_meta.and_then(|m| m.get("voucher_amount")) {
        None | Some(Value::Null) => true,
        Some(v) => crate::body::js_string(v).trim().is_empty(),
    }
}

/// `voucherLineProblem` (háček přidání do košíku).
pub fn voucher_line_problem(product_meta: Option<&Value>, item_meta: Option<&Value>, unit_price: Option<f64>, currency: Option<&str>) -> Option<String> {
    if !is_custom_amount_voucher(product_meta) {
        return None;
    }
    if voucher_amount_pending(item_meta) {
        // `Number(input.unitPrice ?? 0)` — bez ceny (nativní přidání) = 0 = v pořádku.
        return match unit_price.unwrap_or(0.0) {
            p if p == 0.0 => None,
            _ => Some("Cena poukazu nesouhlasí se zvolenou částkou. Přidejte ho prosím do košíku znovu.".into()),
        };
    }
    let amount = match validate_voucher_amount(item_meta.and_then(|m| m.get("voucher_amount")), &voucher_config(product_meta), currency) {
        Ok(a) => a,
        Err(m) => return Some(m),
    };
    match unit_price {
        None => Some("Dárkový poukaz s vlastní částkou přidejte prosím ze stránky poukazu — částku zadáte tam.".into()),
        Some(p) if p != amount as f64 => Some("Cena poukazu nesouhlasí se zvolenou částkou. Přidejte ho prosím do košíku znovu.".into()),
        _ => None,
    }
}

/// `getCustomPriceStep` — cena řádku z vlastní cesty.
pub fn custom_price(product_meta: Option<&Value>, item_meta: Option<&Value>, calculated: Option<f64>, currency: Option<&str>) -> Result<f64, ApiError> {
    if is_price_on_request(product_meta) {
        return Ok(0.0);
    }
    if is_custom_amount_voucher(product_meta) {
        if voucher_amount_pending(item_meta) {
            return Ok(0.0);
        }
        return validate_voucher_amount(item_meta.and_then(|m| m.get("voucher_amount")), &voucher_config(product_meta), Some(currency.unwrap_or("unknown")))
            .map(|a| a as f64)
            .map_err(ApiError::Invalid);
    }
    if !meta_truthy(product_meta, "is_personalized") {
        return Ok(calculated.filter(|c| *c != 0.0).unwrap_or(0.0));
    }
    let h = item_meta.and_then(|m| m.get("height")).cloned().unwrap_or(Value::Null);
    let w = item_meta.and_then(|m| m.get("width")).cloned().unwrap_or(Value::Null);
    if !truthy_js(&h) || !truthy_js(&w) {
        return Err(ApiError::Invalid("Custom price requires width and height metadata to be set.".into()));
    }
    let hf = h.as_f64().unwrap_or(0.0);
    let wf = w.as_f64().unwrap_or(0.0);
    Ok(calculated.unwrap_or(0.0) + hf * wf * 0.01)
}

fn meta_truthy(meta: Option<&Value>, key: &str) -> bool {
    meta.and_then(|m| m.get(key)).is_some_and(truthy_js)
}

/// Háček `addToCartWorkflow.hooks.validate` — poukaz a výrobek na míru (před rezervací).
pub fn validate_add(product_meta: Option<&Value>, item_meta: Option<&Value>, unit_price: Option<f64>, currency: Option<&str>) -> Result<(), ApiError> {
    if let Some(p) = voucher_line_problem(product_meta, item_meta, unit_price, currency) {
        return Err(ApiError::Invalid(p));
    }
    if !meta_truthy(product_meta, "is_personalized") {
        return Ok(());
    }
    let num = |k: &str| -> f64 {
        match item_meta.and_then(|m| m.get(k)) {
            Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    0.0
                } else {
                    t.parse().unwrap_or(f64::NAN)
                }
            }
            Some(Value::Bool(b)) => f64::from(u8::from(*b)),
            Some(Value::Null) => 0.0,
            _ => f64::NAN,
        }
    };
    let (h, w) = (num("height"), num("width"));
    if !h.is_finite() || !w.is_finite() || h <= 0.0 || w <= 0.0 || h > 300.0 || w > 300.0 {
        return Err(ApiError::Invalid("Zadejte prosím výšku a šířku v centimetrech (1–300).".into()));
    }
    Ok(())
}

/// Čas v Praze `HH:MM` (`Intl.DateTimeFormat("cs-CZ", { hour, minute })`).
fn prague_hm(t: chrono::DateTime<Utc>) -> String {
    let local = t + chrono::Duration::hours(if is_dst(t) { 2 } else { 1 });
    local.format("%H:%M").to_string()
}

fn is_dst(t: chrono::DateTime<Utc>) -> bool {
    use chrono::{Datelike, Duration as D, NaiveDate, TimeZone, Weekday};
    let last_sunday = |y: i32, m: u32| {
        let first_next = if m == 12 { NaiveDate::from_ymd_opt(y + 1, 1, 1) } else { NaiveDate::from_ymd_opt(y, m + 1, 1) };
        let mut d = first_next.unwrap_or_default() - D::days(1);
        while d.weekday() != Weekday::Sun {
            d -= D::days(1);
        }
        Utc.from_utc_datetime(&d.and_hms_opt(1, 0, 0).unwrap_or_default())
    };
    t >= last_sunday(t.year(), 3) && t < last_sunday(t.year(), 10)
}

static HOLD_LOCKS: OnceLock<Mutex<()>> = OnceLock::new();

/// `claimClearanceHolds` — kus z výprodeje si košík drží 30 minut.
pub async fn claim_clearance_holds(pool: &PgPool, cart_id: &str, variant_ids: &[String]) -> ApiResult<()> {
    if variant_ids.is_empty() {
        return Ok(());
    }
    let rows = sqlx::query(
        "select v.id, v.manage_inventory, p.title, p.metadata, \
         (select l.inventory_item_id from product_variant_inventory_item l where l.variant_id = v.id and l.deleted_at is null limit 1) as inv \
         from product_variant v join product p on p.id = v.product_id where v.id = any($1) and v.deleted_at is null",
    )
    .bind(variant_ids)
    .fetch_all(pool)
    .await?;
    let _guard = HOLD_LOCKS.get_or_init(|| Mutex::new(())).lock().await;
    for r in rows {
        let meta: Option<Value> = r.get("metadata");
        if !is_clearance(meta.as_ref()) || !r.get::<bool, _>("manage_inventory") {
            continue;
        }
        let Some(inv) = r.get::<Option<String>, _>("inv") else { continue };
        let variant_id: String = r.get("id");
        let title: String = r.get::<Option<String>, _>("title").unwrap_or_else(|| "Kus".into());
        let mut tx = pool.begin().await?;
        let item_meta: Option<Value> = sqlx::query_scalar("select metadata from inventory_item where id = $1 for update").bind(&inv).fetch_optional(&mut *tx).await?.flatten();
        let mut m = item_meta.and_then(|v| v.as_object().cloned()).unwrap_or_default();
        if let Some(hold) = m.get("shop_cart_hold").and_then(Value::as_object) {
            let other = hold.get("cart_id").and_then(Value::as_str).unwrap_or("");
            let until = hold.get("until").and_then(Value::as_str).unwrap_or("");
            let until_t = chrono::DateTime::parse_from_rfc3339(until).ok().map(|t| t.with_timezone(&Utc));
            let blocks = !other.is_empty() && other != cart_id && until_t.is_some_and(|u| u > Utc::now());
            if blocks {
                let hv = hold.get("variant_id").and_then(Value::as_str).unwrap_or(&variant_id).to_string();
                let still: bool = sqlx::query_scalar(
                    "select exists(select 1 from cart c join cart_line_item i on i.cart_id = c.id and i.deleted_at is null \
                     where c.id = $1 and c.deleted_at is null and c.completed_at is null and i.variant_id = $2)",
                )
                .bind(other)
                .bind(&hv)
                .fetch_one(pool)
                .await?;
                if still {
                    return Err(ApiError::NotAllowed(format!(
                        "„{title}\" je jediný kus a právě ho má v košíku jiný zákazník. Pokud ho nekoupí, uvolní se nejpozději v {}.",
                        prague_hm(until_t.unwrap_or_else(Utc::now))
                    )));
                }
            }
        }
        let until = crate::db::iso(Utc::now() + chrono::Duration::minutes(30));
        m.insert("shop_cart_hold".into(), json!({ "cart_id": cart_id, "variant_id": variant_id, "until": until }));
        sqlx::query("update inventory_item set metadata = $2, updated_at = now() where id = $1").bind(&inv).bind(Value::Object(m)).execute(&mut *tx).await?;
        tx.commit().await?;
    }
    Ok(())
}

// ── vypnuté regiony ─────────────────────────────────────────────────────────────

pub const REGION_OFF_MESSAGE: &str = "Nákup v této části obchodu je dočasně vypnutý. Přepněte prosím obchod na Česko — doručujeme na adresy v České republice, do Balíkovny i k osobnímu odběru v provozovně.";

/// `refuseSwitchedOffRegionCart` — region s `metadata.sales_disabled`.
pub async fn region_switched_off(pool: &PgPool, region_id: &str) -> ApiResult<bool> {
    let meta: Option<Option<Value>> = sqlx::query_scalar("select metadata from region where id = $1 and deleted_at is null").bind(region_id).fetch_optional(pool).await?;
    Ok(meta.flatten().is_some_and(|m| meta_true_or_str(Some(&m), "sales_disabled")))
}

// ── balné (`lib/packaging.ts`) ──────────────────────────────────────────────────

pub(crate) fn packaging_price_czk(meta: Option<&Value>) -> f64 {
    let raw = meta.and_then(|m| m.get("packaging_price"));
    let n = match raw {
        None | Some(Value::Null) => return 0.0,
        Some(Value::String(s)) if s.is_empty() => return 0.0,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(if s.trim().is_empty() { 0.0 } else { f64::NAN }),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        _ => f64::NAN,
    };
    if n.is_finite() && n > 0.0 {
        (n * 100.0).round() / 100.0
    } else {
        0.0
    }
}

fn round_up_half(v: f64) -> f64 {
    if v <= 0.0 {
        return 0.0;
    }
    let cents = (v * 100.0).round();
    (cents / 50.0).ceil() / 2.0
}

/// Kurz ČNB (CZK za `amount` jednotek) s pamětí 6 h.
async fn cnb_rate(http: &reqwest::Client, code: &str) -> Option<(f64, f64)> {
    static CACHE: OnceLock<RwLock<Option<(Instant, HashMap<String, (f64, f64)>)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| RwLock::new(None));
    if let Some((at, m)) = &*cache.read().await {
        if at.elapsed() < Duration::from_secs(6 * 3600) {
            return m.get(code).copied();
        }
    }
    // `CNB_RATES_URL` jako u jobů (`provoz::env`) a přes `ext_url` — srovnávací testy tak volají
    // mock, ne skutečnou ČNB (celý test: balné v EUR z jiného kurzu než Medusa, 2,5 místo 2 €).
    let url = std::env::var("CNB_RATES_URL").ok().filter(|u| !u.trim().is_empty()).unwrap_or_else(|| crate::integrations::cnb::RATES_URL.to_string());
    let url = crate::checkout::confirmation::ext_url(&url);
    let text = http.get(&url).header("Accept", "text/plain").timeout(Duration::from_secs(15)).send().await.ok()?.text().await.ok();
    let Some(text) = text else {
        return cache.read().await.as_ref().and_then(|(_, m)| m.get(code).copied());
    };
    let mut m = HashMap::new();
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()).skip(2) {
        let cols: Vec<&str> = line.split('|').collect();
        if cols.len() != 5 {
            continue;
        }
        let amount: f64 = cols[2].parse().unwrap_or(0.0);
        let rate: f64 = cols[4].replacen(',', ".", 1).parse().unwrap_or(0.0);
        if amount > 0.0 && rate > 0.0 {
            m.insert(cols[3].trim().to_uppercase(), (amount, rate));
        }
    }
    if m.is_empty() {
        return cache.read().await.as_ref().and_then(|(_, m)| m.get(code).copied());
    }
    let hit = m.get(code).copied();
    *cache.write().await = Some((Instant::now(), m));
    hit
}

fn zero_decimal(code: &str) -> bool {
    matches!(code, "JPY" | "HUF" | "KRW" | "ISK" | "CLP" | "VND" | "XAF" | "XOF" | "UGX" | "PYG" | "RWF" | "KMF" | "GNF" | "MGA" | "BIF" | "DJF" | "VUV" | "XPF")
}

/// Cena balného za kus v měně košíku (`None` = chybí kurz).
pub(crate) async fn packaging_unit(http: &reqwest::Client, czk: f64, currency: &str) -> Option<f64> {
    if czk <= 0.0 {
        return Some(0.0);
    }
    let cur = currency.to_uppercase();
    if cur == "CZK" {
        return Some((czk * 100.0).round() / 100.0);
    }
    let (amount, rate) = cnb_rate(http, &cur).await?;
    let converted = czk / (rate / amount);
    Some(if zero_decimal(&cur) { (converted - 1e-9).ceil() } else { round_up_half(converted) })
}

pub(crate) fn packaging_title(product_title: Option<&str>) -> String {
    match product_title.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => format!("Balné — {t}"),
        None => "Balné".into(),
    }
}

fn shipping_class(meta: Option<&Value>) -> &'static str {
    match meta.and_then(|m| m.get("shipping_class")).map(crate::body::js_string).as_deref() {
        Some("male") => "male",
        Some("velke") => "velke",
        Some("poukaz") => "poukaz",
        _ if is_gift_voucher_product(meta) => "poukaz",
        _ => "male",
    }
}

/// Plán srovnání košíku (balné, razítka, překlopení `is_discountable`).
#[derive(Debug, Default)]
pub struct PackagingPlan {
    pub add: Vec<Map<String, Value>>,
    pub update: Vec<(String, Map<String, Value>)>,
    pub remove: Vec<String>,
    pub flips: Vec<(String, bool)>,
    pub stamps: Vec<(String, Value)>,
    pub has_promotions: bool,
    /// Doprava do zahraničí: nový název metody podle služby ČP (`internationalRenameFor`).
    pub rename: Option<(String, String)>,
}

impl PackagingPlan {
    pub fn is_empty(&self) -> bool {
        self.add.is_empty() && self.update.is_empty() && self.remove.is_empty() && self.flips.is_empty() && self.stamps.is_empty()
    }
    fn only_rename(&self) -> bool {
        self.is_empty() && self.rename.is_some()
    }
}

/// `planPackagingForCart`.
pub async fn plan_packaging(pool: &PgPool, http: &reqwest::Client, g: &CartGraph) -> ApiResult<Option<PackagingPlan>> {
    if g.completed() {
        return Ok(None);
    }
    let currency = g.str("currency_code").unwrap_or("czk").to_lowercase();
    let pids: Vec<String> = g.items.iter().filter_map(|l| l.str("product_id").map(str::to_string)).collect();
    let vids: Vec<String> = g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)).collect();
    let products: HashMap<String, Obj> = sqlx::query("select id, title, metadata, weight from product where id = any($1) and deleted_at is null")
        .bind(&pids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(crate::db::row_json)
        .filter_map(|p| s(&p, "id").map(|id| (id.to_string(), p.clone())))
        .collect();
    let variant_weight: HashMap<String, Value> = sqlx::query("select id, weight from product_variant where id = any($1) and deleted_at is null")
        .bind(&vids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(crate::db::row_json)
        .filter_map(|v| s(&v, "id").map(|id| (id.to_string(), v.get("weight").cloned().unwrap_or(Value::Null))))
        .collect();
    let codes: Vec<String> = model::promotion_codes(pool, g.id()).await?.into_iter().filter_map(|(_, c)| c).collect();
    let voucher = voucher_in_cart(pool, &codes).await?;

    let product_of = |l: &model::Line| l.str("product_id").and_then(|p| products.get(p));
    let mut plan = PackagingPlan { has_promotions: !codes.is_empty(), ..Default::default() };
    // Výrobky (bez ceny po domluvě), seskupené podle varianty.
    struct Prod {
        variant_id: String,
        product_id: Option<String>,
        title: String,
        quantity: i64,
        unit: Option<f64>,
    }
    let mut prods: Vec<Prod> = Vec::new();
    let considered: Vec<&model::Line> = g.items.iter().filter(|l| !is_price_on_request(product_of(l).and_then(|p| p.get("metadata")))).collect();
    for l in &considered {
        let Some(vid) = l.str("variant_id") else { continue };
        if is_packaging_line(&l.row) {
            continue;
        }
        let qty = l.row.get("quantity").and_then(Value::as_f64).unwrap_or(0.0).round().max(0.0) as i64;
        if let Some(p) = prods.iter_mut().find(|p| p.variant_id == vid) {
            p.quantity += qty;
            continue;
        }
        let product = product_of(l);
        let title_src = l.str("product_title").or_else(|| product.and_then(|p| s(p, "title"))).or_else(|| l.str("title"));
        let czk = packaging_price_czk(product.and_then(|p| p.get("metadata")));
        prods.push(Prod {
            variant_id: vid.to_string(),
            product_id: l.str("product_id").map(str::to_string),
            title: packaging_title(title_src),
            quantity: qty,
            unit: packaging_unit(http, czk, &currency).await,
        });
    }
    let mut seen: Vec<String> = Vec::new();
    for l in considered.iter().filter(|l| is_packaging_line(&l.row)) {
        let key = l.row.get("metadata").and_then(|m| m.get("packaging_variant_id")).map(crate::body::js_string).unwrap_or_default();
        let prod = prods.iter().find(|p| p.variant_id == key);
        let Some(prod) = prod.filter(|p| !seen.contains(&key) && p.quantity > 0) else {
            plan.remove.push(l.id().to_string());
            continue;
        };
        seen.push(key);
        let Some(unit) = prod.unit else { continue };
        let qty_ok = l.row.get("quantity").and_then(Value::as_f64).unwrap_or(0.0).round() as i64 == prod.quantity;
        let price_ok = (l.row.get("unit_price").and_then(Value::as_f64).unwrap_or(0.0) - unit).abs() < 0.005;
        let title_ok = l.str("title").unwrap_or("") == prod.title;
        let disc_ok = l.row.get("is_discountable").and_then(Value::as_bool).unwrap_or(false) == voucher;
        if !qty_ok || !price_ok || !title_ok || !disc_ok {
            let mut ch = Map::new();
            ch.insert("quantity".into(), json!(prod.quantity));
            ch.extend(super::pricing::money_cols("unit_price", Some(unit)));
            ch.insert("title".into(), json!(prod.title));
            ch.insert("is_discountable".into(), json!(voucher));
            plan.update.push((l.id().to_string(), ch));
        }
    }
    // Řádky balného, které nejsou mezi zvažovanými (cena po domluvě odebrána výš) — nemají výrobek.
    for l in g.items.iter().filter(|l| is_packaging_line(&l.row)) {
        if !considered.iter().any(|c| c.id() == l.id()) {
            plan.remove.push(l.id().to_string());
        }
    }
    for p in &prods {
        if seen.contains(&p.variant_id) || p.quantity <= 0 {
            continue;
        }
        let Some(unit) = p.unit.filter(|u| *u >= 0.0) else { continue };
        let mut row = Map::new();
        row.insert("title".into(), json!(p.title));
        row.insert("quantity".into(), json!(p.quantity));
        row.extend(super::pricing::money_cols("unit_price", Some(unit)));
        row.insert("is_custom_price".into(), json!(true));
        row.insert("is_discountable".into(), json!(voucher));
        row.insert("requires_shipping".into(), json!(false));
        let mut meta = Map::new();
        meta.insert("packaging_fee".into(), json!(true));
        meta.insert("packaging_variant_id".into(), json!(p.variant_id));
        if let Some(pid) = &p.product_id {
            meta.insert("packaging_product_id".into(), json!(pid));
        }
        row.insert("metadata".into(), Value::Object(meta));
        plan.add.push(row);
    }
    // `no_promo` výrobky a poukaz.
    for l in &g.items {
        let Some(p) = product_of(l) else { continue };
        let meta = p.get("metadata");
        if !meta_true(meta, "no_promo") || is_clearance(meta) || is_gift_voucher_product(meta) {
            continue;
        }
        if l.row.get("is_discountable").and_then(Value::as_bool).unwrap_or(false) != voucher {
            plan.flips.push((l.id().to_string(), voucher));
        }
    }
    // Razítka zásilky.
    for l in &g.items {
        let Some(p) = product_of(l) else { continue };
        if is_service_line(&l.row) {
            continue;
        }
        let meta = p.get("metadata");
        let class = shipping_class(meta);
        let fragile = meta_true_or_str(meta, "fragile");
        let grams = p.get("weight").filter(|w| !w.is_null()).cloned().or_else(|| l.str("variant_id").and_then(|v| variant_weight.get(v)).cloned());
        let gf = grams.as_ref().and_then(Value::as_f64).unwrap_or(0.0);
        let weight = if gf.is_finite() && gf > 0.0 { json!(gf.round() as i64) } else { Value::Null };
        let im = l.row.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
        let ok = im.get("ship_class").and_then(Value::as_str) == Some(class)
            && im.get("ship_fragile") == Some(&Value::Bool(fragile))
            && im.get("ship_weight_g").cloned().unwrap_or(Value::Null) == weight;
        if ok {
            continue;
        }
        let mut m = im;
        m.insert("ship_class".into(), json!(class));
        m.insert("ship_fragile".into(), json!(fragile));
        m.insert("ship_weight_g".into(), weight);
        plan.stamps.push((l.id().to_string(), Value::Object(m)));
    }
    // Doprava do zahraničí: název metody = vybraná služba ČP (i s právě otiskovanými razítky).
    let option_ids: Vec<String> = g.methods.iter().filter_map(|m| m.str("shipping_option_id").map(str::to_string)).collect();
    if !option_ids.is_empty() {
        let data: HashMap<String, Value> = sqlx::query("select id, data from shipping_option where id = any($1)")
            .bind(&option_ids)
            .fetch_all(pool)
            .await?
            .iter()
            .map(|r| (r.get::<String, _>(0), r.get::<Option<Value>, _>(1).unwrap_or(Value::Null)))
            .collect();
        let items: Vec<Obj> = g
            .items
            .iter()
            .map(|l| {
                let mut row = l.row.clone();
                if let Some((_, m)) = plan.stamps.iter().find(|(id, _)| id == l.id()) {
                    row.insert("metadata".into(), m.clone());
                }
                row
            })
            .collect();
        let country = g.shipping_address.as_ref().and_then(|a| s(a, "country_code"));
        for m in g.methods.iter().filter(|m| m.str("shipping_option_id").is_some()) {
            let Some(d) = m.str("shipping_option_id").and_then(|o| data.get(o)) else { continue };
            if !calc_shipping::is_international(d) {
                continue;
            }
            let kg = calc_shipping::parcel_weight(&items, d);
            let name = calc_shipping::method_name(calc_shipping::quote_for(d, country, kg).as_ref());
            if m.row.get("name").and_then(Value::as_str) != Some(name.as_str()) {
                plan.rename = Some((m.id().to_string(), name));
                break;
            }
        }
    }
    Ok(Some(plan))
}

/// Je v košíku uplatněný dárkový poukaz? (Tvar kódu + tabulka poukazů.)
async fn voucher_in_cart(pool: &PgPool, codes: &[String]) -> ApiResult<bool> {
    let candidates: Vec<String> = codes.iter().filter(|c| looks_like_voucher_code(c)).cloned().collect();
    if candidates.is_empty() {
        return Ok(false);
    }
    let found: Option<bool> = sqlx::query_scalar("select exists(select 1 from gift_voucher where code = any($1) and deleted_at is null)")
        .bind(&candidates)
        .fetch_optional(pool)
        .await
        .unwrap_or(None);
    Ok(found.unwrap_or(false))
}

/// Tvar kódu poukazu (`modules/gift-voucher/code.ts`): 8 znaků z abecedy poukazů.
pub fn looks_like_voucher_code(code: &str) -> bool {
    const ALPHABET: &str = "ABCDEFGHJKMNPQRTUVWXYZ2346789";
    let c: String = code.to_uppercase().chars().filter(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit()).collect();
    c.len() == 8 && c.chars().all(|ch| ALPHABET.contains(ch))
}

static SYNC_LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Arc<Mutex<()>>>>> = OnceLock::new();

/// `syncPackagingForCart` — srovná košík a případně ho přepočítá. Vrací, jestli se něco změnilo.
pub async fn sync_packaging(pool: &PgPool, http: &reqwest::Client, cart_id: &str) -> ApiResult<bool> {
    let lock = {
        let mut m = SYNC_LOCKS.get_or_init(|| Mutex::new(HashMap::new())).lock().await;
        m.entry(cart_id.to_string()).or_insert_with(|| std::sync::Arc::new(Mutex::new(()))).clone()
    };
    let _g = lock.lock().await;
    let Some(g) = model::load(pool, cart_id).await? else { return Ok(false) };
    let Some(plan) = plan_packaging(pool, http, &g).await? else { return Ok(false) };
    if plan.is_empty() && plan.rename.is_none() {
        return Ok(false);
    }
    if plan.only_rename() {
        rename_method(pool, &plan).await?;
        return Ok(true);
    }
    for (id, meta) in &plan.stamps {
        if let Some(l) = g.items.iter().find(|l| l.id() == id) {
            let mut ch = Map::new();
            ch.insert("metadata".into(), meta.clone());
            flows::update_row(pool, "cart_line_item", &l.row, &ch).await?;
        }
    }
    for (id, d) in &plan.flips {
        let cur: Obj = sqlx::query("select * from cart_line_item where id = $1").bind(id).fetch_one(pool).await.map(|r| crate::db::row_json(&r))?;
        let mut ch = Map::new();
        ch.insert("is_discountable".into(), json!(d));
        flows::update_row(pool, "cart_line_item", &cur, &ch).await?;
    }
    flows::hard_delete_items(pool, &plan.remove).await?;
    for (id, ch) in &plan.update {
        let cur: Obj = sqlx::query("select * from cart_line_item where id = $1").bind(id).fetch_one(pool).await.map(|r| crate::db::row_json(&r))?;
        let mut ch = ch.clone();
        if cur.get("unit_price") == ch.get("unit_price") {
            ch.remove("unit_price");
            ch.remove("raw_unit_price");
        }
        flows::update_row(pool, "cart_line_item", &cur, &ch).await?;
    }
    for row in &plan.add {
        let mut row = row.clone();
        row.insert("id".into(), json!(ids::entity_id("cali")));
        row.insert("cart_id".into(), json!(cart_id));
        flows::insert_row(pool, "cart_line_item", &row).await?;
    }
    if plan.has_promotions || !plan.stamps.is_empty() {
        // `refreshCartItemsWorkflow` s `force_refresh` — chyba se jen spolkne (jako v Meduse).
        let _ = flows::refresh(pool, cart_id, flows::RefreshOpts { force: true, ..Default::default() }).await;
    }
    rename_method(pool, &plan).await?;
    Ok(true)
}

/// Název dopravy do zahraničí až po přepočtech (ty mohou volbu přecenit). Chyba se spolkne.
async fn rename_method(pool: &PgPool, plan: &PackagingPlan) -> ApiResult<()> {
    if let Some((id, name)) = &plan.rename {
        if let Some(cur) = sqlx::query("select * from cart_shipping_method where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? {
            let cur = crate::db::row_json(&cur);
            let mut ch = Map::new();
            ch.insert("name".into(), json!(name));
            let _ = flows::update_row(pool, "cart_shipping_method", &cur, &ch).await;
        }
    }
    Ok(())
}

/// Odebrání řádku (DELETE nebo `quantity: 0`) bere s sebou balné a doběrečné (`protectDobirkaFeeLine`).
/// `Err` = řádek je balné / doběrečné a upravit nejde.
pub async fn protect_service_line(pool: &PgPool, cart_id: &str, line_id: &str, is_removal: bool) -> ApiResult<()> {
    let items = sqlx::query("select id, metadata, variant_id, product_id from cart_line_item where cart_id = $1 and deleted_at is null")
        .bind(cart_id)
        .fetch_all(pool)
        .await?
        .iter()
        .map(crate::db::row_json)
        .collect::<Vec<Obj>>();
    let line = sqlx::query("select id, metadata, variant_id, product_id from cart_line_item where id = $1 and deleted_at is null")
        .bind(line_id)
        .fetch_optional(pool)
        .await?
        .map(|r| crate::db::row_json(&r));
    if let Some(l) = &line {
        if is_dobirka_fee_line(l) {
            return Err(ApiError::NotAllowed(
                "Doběrečné patří k platbě na dobírku a nedá se upravit. Když zvolíte jiný způsob platby, zmizí samo.".into(),
            ));
        }
        if is_packaging_line(l) {
            return Err(ApiError::NotAllowed("Balné patří k výrobku a samo upravit nejde. Změní se, když upravíte počet kusů výrobku.".into()));
        }
    }
    if !is_removal || !items.iter().any(|i| s(i, "id") == Some(line_id)) {
        return Ok(());
    }
    let fees: Vec<String> = items.iter().filter(|i| is_dobirka_fee_line(i)).filter_map(|i| s(i, "id").map(str::to_string)).collect();
    let left: Vec<&Obj> = items.iter().filter(|i| !is_dobirka_fee_line(i) && !is_packaging_line(i) && s(i, "id") != Some(line_id)).collect();
    let removed = items.iter().find(|i| s(i, "id") == Some(line_id));
    let removed_vid = removed.and_then(|r| s(r, "variant_id")).map(str::to_string);
    let orphan: Vec<String> = items
        .iter()
        .filter(|i| {
            is_packaging_line(i)
                && removed_vid.as_deref().is_some_and(|rv| {
                    i.get("metadata").and_then(|m| m.get("packaging_variant_id")).map(crate::body::js_string).as_deref() == Some(rv)
                        && !left.iter().any(|l| s(l, "variant_id") == Some(rv))
                })
        })
        .filter_map(|i| s(i, "id").map(str::to_string))
        .collect();
    let mut del = Vec::new();
    if !fees.is_empty() && left.is_empty() {
        del.extend(fees);
    }
    del.extend(orphan);
    flows::hard_delete_items(pool, &del).await
}

// ── zadání zakázky (`lib/commission-brief.ts`) ──────────────────────────────────

fn as_str(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").to_string()
}

fn as_photos(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).collect()).unwrap_or_default()
}

/// `mergeCommissionBrief` → nová metadata řádku (`{ made_to_order }`).
pub fn merge_brief(current: Option<&Value>, quantity: i64, piece: Option<i64>, note: Option<&str>, photos: Option<&[String]>, ack_at: Option<&str>) -> Value {
    let count = quantity.max(1);
    let mto = current.and_then(|c| c.get("made_to_order")).filter(|m| !m.is_null());
    let stored = mto.and_then(|m| m.get("pieces")).and_then(Value::as_array);
    let mut pieces: Vec<(String, Vec<String>)> = (0..count as usize)
        .map(|i| {
            if let Some(raw) = stored.and_then(|s| s.get(i)).filter(|r| !r.is_null()) {
                return (as_str(raw.get("specification")), as_photos(raw.get("photos")));
            }
            if i == 0 && stored.is_none() {
                let spec = as_str(mto.and_then(|m| m.get("specification")));
                let spec = if spec.is_empty() { as_str(mto.and_then(|m| m.get("note"))) } else { spec };
                return (spec, as_photos(mto.and_then(|m| m.get("photos"))));
            }
            (String::new(), vec![])
        })
        .collect();
    let index = (piece.unwrap_or(0).max(0)).min(count - 1) as usize;
    if let Some(n) = note {
        let mut ph: Vec<String> = Vec::new();
        for p in photos.unwrap_or(&[]) {
            if !p.is_empty() && !ph.contains(p) {
                ph.push(p.clone());
            }
        }
        pieces[index] = (n.trim().to_string(), ph);
    }
    let filled: Vec<(usize, String)> = pieces.iter().enumerate().map(|(i, p)| (i, p.0.trim().to_string())).filter(|(_, t)| !t.is_empty()).collect();
    let spec = if filled.is_empty() {
        String::new()
    } else if pieces.len() == 1 {
        filled[0].1.clone()
    } else {
        filled.iter().map(|(i, t)| format!("Kus {}: {t}", i + 1)).collect::<Vec<_>>().join("\n\n")
    };
    let mut all_photos: Vec<String> = Vec::new();
    for p in pieces.iter().flat_map(|p| p.1.iter()) {
        if !all_photos.contains(p) {
            all_photos.push(p.clone());
        }
    }
    let ack = ack_at.map(str::to_string).unwrap_or_else(|| as_str(mto.and_then(|m| m.get("ack_at"))));
    let piece_key = as_str(mto.and_then(|m| m.get("piece_key")));
    let mut out = Map::new();
    out.insert("specification".into(), json!(spec));
    if !all_photos.is_empty() {
        out.insert("photos".into(), json!(all_photos));
    }
    if count > 1 {
        out.insert(
            "pieces".into(),
            Value::Array(pieces.into_iter().map(|(sp, ph)| json!({ "specification": sp, "photos": ph })).collect()),
        );
    }
    if !ack.is_empty() {
        out.insert("ack_at".into(), json!(ack));
    }
    if !piece_key.is_empty() {
        out.insert("piece_key".into(), json!(piece_key));
    }
    json!({ "made_to_order": Value::Object(out) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voucher_amount_rules_like_lib_voucher() {
        let meta = json!({ "voucher_custom_amount": true, "voucher_min": 500, "voucher_max": 10000, "voucher_step": 100 });
        let cfg = voucher_config(Some(&meta));
        assert_eq!(validate_voucher_amount(Some(&json!("1 500")), &cfg, Some("czk")), Ok(1500));
        assert_eq!(validate_voucher_amount(Some(&json!(450)), &cfg, Some("czk")).unwrap_err(), "Částka poukazu musí být od 500 do 10 000 Kč.");
        assert_eq!(
            validate_voucher_amount(Some(&json!(550)), &cfg, Some("czk")).unwrap_err(),
            "Částku poukazu zadejte po 100 Kč (např. 500, 600 …)."
        );
        assert!(validate_voucher_amount(Some(&json!(1000)), &cfg, Some("eur")).unwrap_err().contains("jen v měně Kč"));
        // Nenastavený poukaz bez ceny (nativní přidání) projde, s cenou ne.
        assert_eq!(voucher_line_problem(Some(&meta), Some(&json!({})), None, Some("czk")), None);
        assert!(voucher_line_problem(Some(&meta), Some(&json!({})), Some(5.0), Some("czk")).is_some());
    }

    #[test]
    fn packaging_rounding_up_to_half() {
        assert_eq!(round_up_half(12.16), 12.5);
        assert_eq!(round_up_half(12.5), 12.5);
        assert_eq!(round_up_half(12.51), 13.0);
        assert_eq!(packaging_price_czk(Some(&json!({ "packaging_price": "49" }))), 49.0);
        assert_eq!(packaging_price_czk(Some(&json!({ "packaging_price": -3 }))), 0.0);
        assert_eq!(packaging_title(Some(" Miska ")), "Balné — Miska");
        assert_eq!(packaging_title(None), "Balné");
    }

    #[test]
    fn brief_per_piece() {
        let m = merge_brief(Some(&json!({ "made_to_order": { "piece_key": "k-0" } })), 2, Some(1), Some(" Modrá "), Some(&["https://a/x.jpg".into(), "https://a/x.jpg".into()]), None);
        let mto = &m["made_to_order"];
        assert_eq!(mto["specification"], "Kus 2: Modrá");
        assert_eq!(mto["photos"], json!(["https://a/x.jpg"]));
        assert_eq!(mto["pieces"][0], json!({ "specification": "", "photos": [] }));
        assert_eq!(mto["piece_key"], "k-0");
        // Jen poučení — kusy zůstanou.
        let m2 = merge_brief(Some(&m), 2, None, None, None, Some("2026-12-05T10:00:00.000Z"));
        assert_eq!(m2["made_to_order"]["specification"], "Kus 2: Modrá");
        assert_eq!(m2["made_to_order"]["ack_at"], "2026-12-05T10:00:00.000Z");
    }

    #[test]
    fn voucher_code_shape() {
        assert!(looks_like_voucher_code("abcd-2346"));
        assert!(!looks_like_voucher_code("ABCD1346"));
        assert!(!looks_like_voucher_code("RSCART123PCT"));
    }
}
