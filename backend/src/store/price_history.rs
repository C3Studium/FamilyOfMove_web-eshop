//! GET /store/price-history/reference — přepis `backend/src/api/store/price-history/reference/route.ts`
//! a `lib/price-reference.ts` (nejnižší cena za 30 dní před slevou, § 12a ZOS).
//!
//! 1. Živá cena varianty (kontext: měna + první region té měny) → je ve slevě?
//!    (`price_list_type = sale` a vypočtená < původní)
//! 2. Pro zlevněné: začátek ceníku (den v Praze), název slevy (předpony `shop:` jako
//!    `lib/product-sale.ts` a `lib/vyprodej-config.ts` šablony), historie
//!    `price_history_entry` za posledních 120 dní.
//! 3. `compute_reference` — stejný postup jako `computePriceReference`.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Request, State},
    http::header,
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{json, Value};
use sqlx::Row;

use crate::{
    db::num_json,
    error::ApiResult,
    store::{catalog, pricing},
    AppState,
};

pub const REFERENCE_WINDOW_DAYS: i64 = 30;
pub const HISTORY_LOOKBACK_DAYS: i64 = 120;
pub const MAX_UNRECORDED_GAP_DAYS: i64 = 3;
const MAX_VARIANTS: usize = 100;
const PRODUCT_SALE_PREFIX: &str = "shop:product-sale:";
const VYPRODEJ_PREFIX: &str = "shop:vyprodej:";

#[derive(Clone, Debug, PartialEq)]
pub struct Point {
    pub recorded_on: String,
    pub sale: bool,
    pub amount: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Reference {
    pub lowest_30d: Option<f64>,
    pub sale_started_on: Option<String>,
    pub complete: bool,
}

fn is_day(s: &str) -> bool {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok() && s.len() == 10
}

pub fn add_days(day: &str, days: i64) -> String {
    NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .map(|d| (d + chrono::Duration::days(days)).format("%Y-%m-%d").to_string())
        .unwrap_or_else(|_| day.to_string())
}

/// `findSaleRunStart`: od dneška zpět, dokud jsou dny se slevou (mezery do 3 dnů se tolerují).
pub fn find_sale_run_start(entries: &[Point], today: &str) -> Option<String> {
    let mut days: HashMap<&str, bool> = HashMap::new();
    let mut earliest: Option<&str> = None;
    for e in entries.iter().filter(|e| is_day(&e.recorded_on)) {
        let d = days.entry(e.recorded_on.as_str()).or_insert(false);
        if e.sale {
            *d = true;
        }
        if earliest.map_or(true, |m| e.recorded_on.as_str() < m) {
            earliest = Some(&e.recorded_on);
        }
    }
    let earliest = earliest?.to_string();
    let mut run_start = None;
    let mut gap = 0;
    let mut cursor = today.to_string();
    while cursor.as_str() >= earliest.as_str() {
        match days.get(cursor.as_str()) {
            None => {
                gap += 1;
                if gap > MAX_UNRECORDED_GAP_DAYS {
                    break;
                }
            }
            Some(sale) => {
                gap = 0;
                if !sale {
                    break;
                }
                run_start = Some(cursor.clone());
            }
        }
        cursor = add_days(&cursor, -1);
    }
    run_start
}

/// `computePriceReference` pro variantu, která je právě ve slevě.
pub fn compute_reference(entries: &[Point], today: &str, price_list_starts_on: Option<&str>, current_base: Option<f64>) -> Reference {
    if !is_day(today) {
        return Reference { lowest_30d: None, sale_started_on: None, complete: false };
    }
    let entries: Vec<Point> = entries
        .iter()
        .filter(|e| is_day(&e.recorded_on) && e.recorded_on.as_str() <= today && e.amount.is_finite() && e.amount > 0.0)
        .cloned()
        .collect();
    let history_start = entries.iter().map(|e| e.recorded_on.clone()).min();
    let starts_on = price_list_starts_on.filter(|s| is_day(s) && *s <= today).map(String::from);
    let sale_start = match find_sale_run_start(&entries, today) {
        Some(run) => match (&history_start, &starts_on) {
            (Some(h), Some(s)) if *h == run && *s < run => s.clone(),
            _ => run,
        },
        None if history_start.is_none() => starts_on.unwrap_or_else(|| today.to_string()),
        None => today.to_string(),
    };
    let window_start = add_days(&sale_start, -REFERENCE_WINDOW_DAYS);
    let window_end = add_days(&sale_start, -1);
    let in_window: Vec<f64> = entries
        .iter()
        .filter(|e| e.recorded_on >= window_start && e.recorded_on <= window_end)
        .map(|e| e.amount)
        .collect();
    let complete = history_start.as_ref().is_some_and(|h| *h <= window_start) && !in_window.is_empty();
    let mut candidates = in_window;
    if let Some(b) = current_base.filter(|b| !complete && b.is_finite() && *b > 0.0) {
        candidates.push(b);
    }
    Reference {
        lowest_30d: candidates.iter().cloned().reduce(f64::min),
        sale_started_on: Some(sale_start),
        complete,
    }
}

/// `saleNameOf`: výprodej svým názvem, sezónní akce bez „– sleva N %", sleva u výrobku bez názvu.
pub fn sale_name(title: Option<&str>, description: Option<&str>) -> Option<String> {
    let desc = description.unwrap_or("");
    if is_product_sale(desc) {
        return None;
    }
    let title = title.unwrap_or("").trim();
    if title.is_empty() {
        return None;
    }
    if is_vyprodej(desc) {
        return Some(title.to_string());
    }
    let re = regex::Regex::new(r"(?i)\s+[–-]\s+sleva\s+\d+\s*%$").ok()?;
    let cut = re.replace(title, "").trim().to_string();
    (!cut.is_empty()).then_some(cut)
}

/// `parseSaleDescription(...) != null`.
fn is_product_sale(desc: &str) -> bool {
    let Some(rest) = desc.strip_prefix(PRODUCT_SALE_PREFIX) else { return false };
    let Some(split) = rest.rfind(':').filter(|i| *i > 0) else { return false };
    js_number(&rest[split + 1..]).is_some_and(|p| p.is_finite() && p > 0.0)
}

/// `parseVyprodej(...) != null`.
fn is_vyprodej(desc: &str) -> bool {
    let Some(rest) = desc.strip_prefix(VYPRODEJ_PREFIX) else { return false };
    let Ok(Value::Object(raw)) = serde_json::from_str::<Value>(rest) else { return false };
    let percent = match raw.get("percent") {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => js_number(s),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(Value::Null) => Some(0.0),
        _ => None,
    };
    percent.is_some_and(|p| p.is_finite() && p > 0.0)
}

/// JS `Number(string)` pro běžné tvary (prázdný řetězec = 0).
fn js_number(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    t.parse::<f64>().ok()
}

fn parse_variant_ids(raw: &[(String, String)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (k, v) in raw {
        let base = k.split('[').next().unwrap_or(k);
        if base != "variant_ids" {
            continue;
        }
        for id in v.split(',').map(str::trim) {
            let ok = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if ok && !out.iter().any(|x| x == id) {
                out.push(id.to_string());
            }
        }
    }
    out.truncate(MAX_VARIANTS);
    out
}

fn parse_currency(raw: &[(String, String)]) -> Option<String> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == "currency_code").map(|(_, v)| v).collect();
    // Express: opakovaný / pole parametr není string → výchozí „czk".
    let v = if vals.len() == 1 && !raw.iter().any(|(k, _)| k.starts_with("currency_code[")) {
        vals[0].trim().to_lowercase()
    } else {
        "czk".to_string()
    };
    (v.len() == 3 && v.chars().all(|c| c.is_ascii_lowercase())).then_some(v)
}

fn reference_json(sale_name: Option<String>, r: &Reference) -> Value {
    json!({
        "sale_name": sale_name,
        "lowest_30d": r.lowest_30d.map(num_json),
        "sale_started_on": r.sale_started_on,
        "complete": r.complete,
    })
}

pub async fn reference(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = catalog::query_pairs(&req);
    match run(&state, &raw).await {
        Ok(v) => ([(header::CACHE_CONTROL, "public, max-age=300")], Json(v)).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn run(state: &AppState, raw: &[(String, String)]) -> ApiResult<Value> {
    let variant_ids = parse_variant_ids(raw);
    let currency = parse_currency(raw);
    let (false, Some(currency)) = (variant_ids.is_empty(), currency) else {
        return Ok(json!({ "references": {} }));
    };
    let pool = &state.db;
    let today = catalog::prague_day(Utc::now());
    let region: Option<String> =
        sqlx::query_scalar("select id from region where currency_code = $1 and deleted_at is null order by id asc limit 1")
            .bind(&currency)
            .fetch_optional(pool)
            .await?;

    // Živá cena.
    let links = sqlx::query(
        "select l.variant_id, l.price_set_id from product_variant_price_set l \
         join product_variant v on v.id = l.variant_id and v.deleted_at is null \
         join price_set ps on ps.id = l.price_set_id and ps.deleted_at is null \
         where l.variant_id = any($1) and l.deleted_at is null",
    )
    .bind(&variant_ids)
    .fetch_all(pool)
    .await?;
    let set_of: HashMap<String, String> = links.iter().map(|r| (r.get("variant_id"), r.get("price_set_id"))).collect();
    let set_ids: Vec<String> = variant_ids.iter().filter_map(|v| set_of.get(v).cloned()).collect();
    let prices = pricing::calculate(pool, &set_ids, region.as_deref(), &currency).await?;

    struct Live {
        base: Option<f64>,
        list: Option<String>,
    }
    let mut live: HashMap<String, Live> = HashMap::new();
    for v in &variant_ids {
        let Some(p) = set_of.get(v).and_then(|s| prices.get(s)) else { continue };
        let base = p["original_amount"].as_f64();
        let current = p["calculated_amount"].as_f64();
        let on_sale = p["calculated_price"]["price_list_type"] == "sale"
            && matches!((base, current), (Some(b), Some(c)) if c < b);
        if on_sale {
            live.insert(v.clone(), Live { base, list: p["calculated_price"]["price_list_id"].as_str().map(String::from) });
        }
    }

    let list_ids: Vec<String> = live.values().filter_map(|l| l.list.clone()).collect::<HashSet<_>>().into_iter().collect();
    let mut starts_on: HashMap<String, Option<String>> = HashMap::new();
    let mut names: HashMap<String, Option<String>> = HashMap::new();
    if !list_ids.is_empty() {
        let rows = sqlx::query("select id, starts_at, title, description from price_list where id = any($1) and deleted_at is null")
            .bind(&list_ids)
            .fetch_all(pool)
            .await?;
        for r in &rows {
            let id: String = r.get("id");
            let starts: Option<DateTime<Utc>> = r.get("starts_at");
            starts_on.insert(id.clone(), starts.map(catalog::prague_day));
            names.insert(id, sale_name(r.get::<Option<String>, _>("title").as_deref(), r.get::<Option<String>, _>("description").as_deref()));
        }
    }

    let on_sale: Vec<String> = variant_ids.iter().filter(|v| live.contains_key(*v)).cloned().collect();
    let mut entries: HashMap<String, Vec<Point>> = HashMap::new();
    if !on_sale.is_empty() {
        let rows = sqlx::query(
            "select variant_id, recorded_on, kind, amount::float8 as amount from price_history_entry \
             where deleted_at is null and variant_id = any($1) and currency_code = $2 and recorded_on >= $3 order by id asc",
        )
        .bind(&on_sale)
        .bind(&currency)
        .bind(add_days(&today, -HISTORY_LOOKBACK_DAYS))
        .fetch_all(pool)
        .await?;
        for r in &rows {
            let Some(amount) = r.get::<Option<f64>, _>("amount").filter(|a| a.is_finite()) else { continue };
            entries.entry(r.get("variant_id")).or_default().push(Point {
                recorded_on: r.get("recorded_on"),
                sale: r.get::<String, _>("kind") == "sale",
                amount,
            });
        }
    }

    let mut refs = serde_json::Map::new();
    let empty = Reference { lowest_30d: None, sale_started_on: None, complete: false };
    for v in &variant_ids {
        let value = match live.get(v) {
            None => reference_json(None, &empty),
            Some(l) => {
                let name = l.list.as_ref().and_then(|id| names.get(id).cloned().flatten());
                let starts = l.list.as_ref().and_then(|id| starts_on.get(id).cloned().flatten());
                let r = compute_reference(entries.get(v).map(Vec::as_slice).unwrap_or(&[]), &today, starts.as_deref(), l.base);
                reference_json(name, &r)
            }
        };
        refs.insert(v.clone(), value);
    }
    Ok(json!({ "references": refs }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zvyseni_ceny_v_den_slevy_zustava_850() {
        // KZ 8. 12. 2026: 850 do 19. 11., týž den 1000 a výprodej −20 % (800).
        let mut e = Vec::new();
        let mut d = "2026-10-15".to_string();
        while d.as_str() <= "2026-12-08" {
            e.push(p(&d, false, if d.as_str() <= "2026-11-19" { 850.0 } else { 1000.0 }));
            if d.as_str() >= "2026-11-19" {
                e.push(p(&d, true, 800.0));
            }
            d = add_days(&d, 1);
        }
        let r = compute_reference(&e, "2026-12-08", None, Some(1000.0));
        assert_eq!(r.lowest_30d, Some(850.0));
        assert_eq!(r.sale_started_on.as_deref(), Some("2026-11-19"));
        assert!(r.complete);
    }

    fn p(day: &str, sale: bool, amount: f64) -> Point {
        Point { recorded_on: day.into(), sale, amount }
    }

    #[test]
    fn no_history_uses_list_start_and_current_base() {
        let r = compute_reference(&[], "2026-12-05", Some("2026-12-01"), Some(890.0));
        assert_eq!(r, Reference { lowest_30d: Some(890.0), sale_started_on: Some("2026-12-01".into()), complete: false });
    }

    #[test]
    fn full_window_before_sale_run() {
        let mut e = Vec::new();
        for d in 0..40 {
            e.push(p(&add_days("2026-10-20", d), false, if d == 10 { 850.0 } else { 890.0 }));
        }
        for d in 0..6 {
            let day = add_days("2026-11-29", d);
            e.push(p(&day, false, 890.0));
            e.push(p(&day, true, 712.0));
        }
        let r = compute_reference(&e, "2026-12-04", Some("2026-11-29"), Some(890.0));
        assert_eq!(r.sale_started_on.as_deref(), Some("2026-11-29"));
        assert!(r.complete);
        assert_eq!(r.lowest_30d, Some(850.0));
    }

    #[test]
    fn sale_names() {
        assert_eq!(sale_name(Some("ZK sleva 20 %"), Some("shop:product-sale:prod_1:20")), None);
        assert_eq!(sale_name(Some("ZK sleva 20 %"), Some("kz:product-sale:zk:20")), Some("ZK sleva 20 %".into()));
        assert_eq!(sale_name(Some("ZK výprodej 35 %"), Some(r#"shop:vyprodej:{"percent":35}"#)), Some("ZK výprodej 35 %".into()));
        // Výprodej bez platného procenta není výprodej → jako sezónní akce.
        assert_eq!(sale_name(Some("Jaro – sleva 15 %"), Some(r#"shop:vyprodej:{"zk":1}"#)), Some("Jaro".into()));
        assert_eq!(sale_name(Some("Vánoce - sleva 10%"), Some("x")), Some("Vánoce".into()));
    }

    #[test]
    fn prague_day_switches_at_dst() {
        use chrono::TimeZone;
        assert_eq!(catalog::prague_day(Utc.with_ymd_and_hms(2026, 12, 4, 23, 30, 0).unwrap()), "2026-12-05");
        assert_eq!(catalog::prague_day(Utc.with_ymd_and_hms(2026, 7, 4, 21, 59, 0).unwrap()), "2026-07-04");
        assert_eq!(catalog::prague_day(Utc.with_ymd_and_hms(2026, 7, 4, 22, 0, 0).unwrap()), "2026-07-05");
    }
}

/// `GET /admin/workbench/products/{id}/price-reference` — co obchod ukáže jako
/// přeškrtnutou cenu (§ 12a), když je nebo bude výrobek ve slevě: běžící sleva
/// od svého začátku, nová od dneška. Stejný výpočet jako store routa.
/// 9. 12. 2026 (KZ): cena 850 → 1000 a týž den výprodej −20 % — admin psal
/// „1 000 → 800", obchod správně „850 → 800, −5 %". Admin má ukázat totéž.
pub async fn admin_reference(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(product_id): axum::extract::Path<String>,
) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let currency = "czk".to_string();
    let today = catalog::prague_day(Utc::now());
    let region: Option<String> =
        sqlx::query_scalar("select id from region where currency_code = $1 and deleted_at is null order by id asc limit 1")
            .bind(&currency)
            .fetch_optional(pool)
            .await?;
    let links = sqlx::query(
        "select l.variant_id, l.price_set_id from product_variant_price_set l \
         join product_variant v on v.id = l.variant_id and v.deleted_at is null \
         join price_set ps on ps.id = l.price_set_id and ps.deleted_at is null \
         where v.product_id = $1 and l.deleted_at is null order by v.variant_rank asc nulls last, v.id asc",
    )
    .bind(&product_id)
    .fetch_all(pool)
    .await?;
    let pairs: Vec<(String, String)> = links.iter().map(|r| (r.get("variant_id"), r.get("price_set_id"))).collect();
    let set_ids: Vec<String> = pairs.iter().map(|(_, s)| s.clone()).collect();
    let variant_ids: Vec<String> = pairs.iter().map(|(v, _)| v.clone()).collect();
    let prices = pricing::calculate(pool, &set_ids, region.as_deref(), &currency).await?;

    let mut entries: HashMap<String, Vec<Point>> = HashMap::new();
    if !variant_ids.is_empty() {
        let rows = sqlx::query(
            "select variant_id, recorded_on, kind, amount::float8 as amount from price_history_entry \
             where deleted_at is null and variant_id = any($1) and currency_code = $2 and recorded_on >= $3 order by id asc",
        )
        .bind(&variant_ids)
        .bind(&currency)
        .bind(add_days(&today, -HISTORY_LOOKBACK_DAYS))
        .fetch_all(pool)
        .await?;
        for r in &rows {
            let Some(amount) = r.get::<Option<f64>, _>("amount").filter(|a| a.is_finite()) else { continue };
            entries.entry(r.get("variant_id")).or_default().push(Point {
                recorded_on: r.get("recorded_on"),
                sale: r.get::<String, _>("kind") == "sale",
                amount,
            });
        }
    }

    let references: Vec<Value> = pairs
        .iter()
        .map(|(v, s)| {
            let base = prices.get(s).and_then(|p| p["original_amount"].as_f64());
            let r = compute_reference(entries.get(v).map(Vec::as_slice).unwrap_or(&[]), &today, None, base);
            json!({
                "variant_id": v,
                "base": base,
                "lowest_30d": r.lowest_30d,
                "sale_started_on": r.sale_started_on,
                "complete": r.complete,
            })
        })
        .collect();
    Ok(Json(json!({ "references": references })))
}
