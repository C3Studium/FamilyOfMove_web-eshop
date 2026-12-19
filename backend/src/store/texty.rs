//! Texty obchodu a právní údaje (jen čtení):
//!
//! - `GET /store/texty` — `backend/src/api/store/texty/route.ts` (`getShopTexty`,
//!   `resolveVisibleShopTexts`): výchozí znění + uložené (`merchant_settings.shop_texts`),
//!   vypnuté věty (`shop_texts_off`) prázdné.
//! - `GET /store/legal/facts` — `legal/facts/route.ts` (`getLegalFacts`): bez obchodu
//!   503 s výchozími údaji a `no-store`.
//! - `GET /store/legal/shipping-prices` — `legal/shipping-prices/route.ts` + `prices.ts`.
//!
//! Výchozí znění se v Rustu NEPÍŠÍ. Texty obchodu: `assets/texty-obchodu.json`, generuje ho
//! `pnpm texty` ve storefrontu ze `src/lib/texts.ts`. Právní údaje: `assets/pravni-udaje.json`.

use std::{collections::HashMap, sync::{Arc, OnceLock}};

use axum::{
    extract::State,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use crate::{db::num_json, error::ApiResult, AppState};

/// Výchozí texty a právní údaje (pořadí klíčů = pořadí v definici).
pub struct Vychozi {
    pub shop_text_keys: Vec<String>,
    pub shop_texts: Vec<(String, String)>,
    pub legal_facts: Vec<(String, Option<String>)>,
    /// Klíč → (nejvyšší délka, název pole, povinné značky `(značka, popis)`).
    pub shop_text_meta: HashMap<String, (usize, String, Vec<(String, String)>)>,
}

/// Seznam textů obchodu z `defineTexts` (`meta, oblasti, skupiny, vychozi, nahledy, nahledy_nazvy`).
pub fn katalog() -> &'static Value {
    static K: OnceLock<Value> = OnceLock::new();
    K.get_or_init(|| serde_json::from_str(include_str!("../../assets/texty-obchodu.json")).expect("assets/texty-obchodu.json"))
}

/// Soubor právních údajů (`groups`, `facts`).
pub fn pravni_udaje_soubor() -> &'static Value {
    static U: OnceLock<Value> = OnceLock::new();
    U.get_or_init(|| serde_json::from_str(include_str!("../../assets/pravni-udaje.json")).expect("assets/pravni-udaje.json"))
}

/// Právní údaje, které obchod zná: klíč → popis, omezení, stránka a výchozí hodnota.
pub fn pravni_udaje() -> &'static Map<String, Value> {
    pravni_udaje_soubor()["facts"].as_object().expect("assets/pravni-udaje.json: facts")
}

pub fn vychozi() -> &'static Vychozi {
    static V: OnceLock<Vychozi> = OnceLock::new();
    V.get_or_init(|| {
        let txt = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let obchod = |k: &str| katalog()[k].as_object().expect("texty-obchodu.json");
        Vychozi {
            shop_text_keys: obchod("vychozi").keys().cloned().collect(),
            shop_texts: obchod("vychozi").iter().map(|(k, v)| (k.clone(), txt(v))).collect(),
            legal_facts: pravni_udaje().iter().map(|(k, f)| (k.clone(), f["default"].as_str().map(String::from))).collect(),
            shop_text_meta: obchod("meta")
                .iter()
                .map(|(k, m)| {
                    let z = m["znacky"].as_array().map(|z| z.iter().map(|p| (txt(&p["znacka"]), txt(&p["popis"]))).collect()).unwrap_or_default();
                    (k.clone(), (m["maxLength"].as_u64().unwrap_or(0) as usize, txt(&m["label"]), z))
                })
                .collect(),
        }
    })
}

/// Uložené nastavení obchodu (`merchant_settings`) — `Err`, když obchod není nebo DB nejde.
async fn ulozene(db: &PgPool) -> anyhow::Result<Map<String, Value>> {
    let meta: Option<Option<Value>> =
        sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1").fetch_optional(db).await?;
    let Some(meta) = meta else {
        anyhow::bail!("No store found — merchant settings are stored on the store record.");
    };
    Ok(crate::admin::merchant_settings::parse(meta.as_ref().and_then(|m| m.get("merchant_settings"))))
}

/// `resolveVisibleShopTexts(stored, off)`.
pub fn resolve_visible(stored: Option<&Value>, off: Option<&Value>) -> Map<String, Value> {
    let v = vychozi();
    let mut out = Map::new();
    for (k, t) in &v.shop_texts {
        out.insert(k.clone(), Value::String(t.clone()));
    }
    if let Some(Value::Object(src)) = stored {
        for k in &v.shop_text_keys {
            if let Some(Value::String(s)) = src.get(k) {
                out.insert(k.clone(), Value::String(s.trim().to_string()));
            }
        }
    }
    if let Some(Value::Object(src)) = off {
        for k in &v.shop_text_keys {
            if src.get(k) == Some(&Value::Bool(true)) {
                out.insert(k.clone(), Value::String(String::new()));
            }
        }
    }
    out
}

/// `GET /store/texty`.
pub async fn texty(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let texty = match ulozene(&state.db).await {
        Ok(s) => resolve_visible(s.get("shop_texts"), s.get("shop_texts_off")),
        Err(_) => resolve_visible(None, None),
    };
    Ok(Json(json!({ "texty": texty })))
}

/// `GET /store/legal/facts`.
pub async fn legal_facts(State(state): State<Arc<AppState>>) -> Response {
    match ulozene(&state.db).await {
        Ok(s) => {
            let updated = s.get("legal_facts_updated_at").and_then(Value::as_str).filter(|u| !u.is_empty());
            let body = json!({
                "facts": crate::provoz::legal_facts::resolve(s.get("legal_facts")),
                "updated_at": updated,
            });
            ([(header::CACHE_CONTROL, "public, max-age=60")], Json(body)).into_response()
        }
        Err(e) => {
            tracing::warn!("[právní údaje] Nastavení obchodu nejde přečíst ({e}) — beru výchozí údaje z kódu.");
            let body = json!({
                "message": "Právní údaje se nepodařilo načíst — posílám výchozí hodnoty.",
                "facts": crate::provoz::legal_facts::resolve(None),
                "updated_at": null,
            });
            (StatusCode::SERVICE_UNAVAILABLE, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
        }
    }
}

// ---------------------------------------------------------------------------
// Veřejný ceník dopravy (`legal/shipping-prices/prices.ts`)

/// `String(x)` z JS.
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_f64().map(|f| match num_json(f) {
            Value::Number(n) => n.to_string(),
            _ => "NaN".into(),
        }).unwrap_or_default(),
        Value::Bool(b) => b.to_string(),
        Value::Array(a) => a.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `ruleValue`: `"true"` i `true` je totéž.
fn rule_value(v: &Value) -> String {
    js_string(v).trim_start_matches('"').trim_end_matches('"').trim().to_lowercase()
}

/// `toAmount`.
fn to_amount(v: &Value) -> Option<f64> {
    match v {
        Value::Null => None,
        Value::String(s) if s.is_empty() => None,
        Value::Object(o) if o.contains_key("value") => to_amount(&o["value"]),
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::String(s) => js_number(s),
        _ => None,
    }
}

/// `Number("…")` z JS (jen konečná čísla).
fn js_number(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    t.parse::<f64>().ok().filter(|f| f.is_finite())
}

#[derive(Clone, Debug)]
struct Pravidlo {
    attribute: String,
    operator: String,
    value: Value,
}

#[derive(Clone, Debug)]
struct Cena {
    amount: Value,
    currency_code: String,
    rules: Vec<Pravidlo>,
}

#[derive(Clone, Debug)]
struct Moznost {
    id: String,
    name: String,
    price_type: String,
    rules: Vec<Pravidlo>,
    prices: Vec<Cena>,
    countries: Vec<String>,
    set_type: Option<String>,
}

struct Region {
    id: String,
    currency_code: String,
    countries: Vec<String>,
}

const OPERATORS: [&str; 5] = ["gt", "gte", "lt", "lte", "eq"];

fn is_public(o: &Moznost) -> bool {
    let has = |a: &str, e: &str| o.rules.iter().any(|r| r.attribute == a && rule_value(&r.value) == e);
    !has("is_return", "true") && !has("enabled_in_store", "false")
}

/// `pricesForRegion` → (základní cena, podmíněné sazby (amount, operator, value)).
fn prices_for_region(o: &Moznost, r: &Region) -> (Option<f64>, Vec<(f64, String, f64)>) {
    let currency = r.currency_code.to_lowercase();
    let region_rule = |p: &Cena| p.rules.iter().find(|x| x.attribute == "region_id").cloned();
    let item_total = |p: &Cena| p.rules.iter().filter(|x| x.attribute == "item_total").cloned().collect::<Vec<_>>();
    let candidates: Vec<&Cena> = o
        .prices
        .iter()
        .filter(|p| p.currency_code.to_lowercase() == currency)
        .filter(|p| region_rule(p).is_none_or(|rr| rule_value(&rr.value) == r.id.to_lowercase()))
        .collect();
    let base: Vec<&&Cena> = candidates.iter().filter(|p| item_total(p).is_empty()).collect();
    let preferred = base.iter().find(|p| region_rule(p).is_some()).or_else(|| base.iter().find(|p| region_rule(p).is_none()));
    let mut tiers = vec![];
    for p in &candidates {
        let Some(amount) = to_amount(&p.amount) else { continue };
        for rule in item_total(p) {
            let op = rule.operator.to_lowercase();
            let Some(value) = to_amount(&Value::String(rule_value(&rule.value))) else { continue };
            if !OPERATORS.contains(&op.as_str()) {
                continue;
            }
            tiers.push((amount, op, value));
        }
    }
    tiers.sort_by(|a, b| a.2.partial_cmp(&b.2).unwrap_or(std::cmp::Ordering::Equal));
    (preferred.and_then(|p| to_amount(&p.amount)), tiers)
}

fn free_from(tiers: &[(f64, String, f64)]) -> Option<f64> {
    tiers.iter().filter(|t| t.0 == 0.0 && (t.1 == "gte" || t.1 == "gt")).map(|t| t.2).reduce(f64::min)
}

fn build_shipping_prices(options: &[Moznost], regions: &[Region]) -> Vec<Value> {
    let mut region_by_country: HashMap<String, &Region> = HashMap::new();
    for r in regions {
        for c in &r.countries {
            let code = c.to_lowercase();
            if !code.is_empty() {
                region_by_country.entry(code).or_insert(r);
            }
        }
    }
    // (země, měna, region, možnosti: (typ, částka pro řazení, JSON))
    let mut by_country: Vec<(String, String, String, Vec<(String, Option<f64>, Value)>)> = vec![];
    for o in options.iter().filter(|o| is_public(o)) {
        let codes: Vec<String> = o.countries.iter().map(|c| c.to_lowercase()).filter(|c| !c.is_empty()).collect();
        let mut unique: Vec<String> = vec![];
        for c in codes {
            if !unique.contains(&c) {
                unique.push(c);
            }
        }
        for code in unique {
            let Some(region) = region_by_country.get(&code) else { continue };
            let (amount, tiers) = prices_for_region(o, region);
            let calculated = o.price_type == "calculated";
            if !calculated && amount.is_none() && tiers.is_empty() {
                continue;
            }
            let i = match by_country.iter().position(|c| c.0 == code) {
                Some(i) => i,
                None => {
                    by_country.push((code.clone(), region.currency_code.to_lowercase(), region.id.clone(), vec![]));
                    by_country.len() - 1
                }
            };
            let typ = if o.set_type.as_deref() == Some("pickup") { "pickup" } else { "shipping" };
            let shown = if calculated { None } else { amount };
            let name = o.name.trim();
            by_country[i].3.push((
                typ.into(),
                shown,
                json!({
                    "id": o.id,
                    "name": if name.is_empty() { "Doprava" } else { name },
                    "type": typ,
                    "price_type": if calculated { "calculated" } else { "flat" },
                    "amount": shown.map(num_json),
                    "free_from": free_from(&tiers).map(num_json),
                    "tiers": tiers.iter().map(|(a, op, v)| json!({"amount": num_json(*a), "operator": op, "value": num_json(*v)})).collect::<Vec<_>>(),
                }),
            ));
        }
    }
    by_country.sort_by(|a, b| match (a.0 == "cz", b.0 == "cz") {
        (true, _) => std::cmp::Ordering::Less,
        (_, true) => std::cmp::Ordering::Greater,
        _ => a.0.cmp(&b.0),
    });
    by_country
        .into_iter()
        .map(|(code, currency, region, mut opts)| {
            opts.sort_by(|a, b| {
                if a.0 != b.0 {
                    return if a.0 == "pickup" { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less };
                }
                let x = a.1.unwrap_or(9007199254740991.0);
                let y = b.1.unwrap_or(9007199254740991.0);
                x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal)
            });
            json!({"country_code": code, "currency_code": currency, "region_id": region, "options": opts.into_iter().map(|o| o.2).collect::<Vec<_>>()})
        })
        .collect()
}

/// Načte možnosti dopravy a regiony jako `query.graph` se stránkováním (`take`): MikroORM
/// pak řadí podle id (`order by "s0"."id" asc limit …`) — fyzické pořadí se po úpravě
/// volby (nová verze řádku) od id liší.
async fn nacti(db: &PgPool) -> anyhow::Result<(Vec<Moznost>, Vec<Region>)> {
    let opts = sqlx::query(
        "select o.id, o.name, o.price_type::text as price_type, fs.type as set_type,
                array(select g.country_code from geo_zone g where g.service_zone_id = o.service_zone_id and g.deleted_at is null) as countries
           from (select * from shipping_option where deleted_at is null order by id limit 200) o
           left join service_zone z on z.id = o.service_zone_id and z.deleted_at is null
           left join fulfillment_set fs on fs.id = z.fulfillment_set_id and fs.deleted_at is null
          order by o.id",
    )
    .fetch_all(db)
    .await?;
    let ids: Vec<String> = opts.iter().map(|r| r.get("id")).collect();
    let rules = sqlx::query(
        "select shipping_option_id, attribute, operator::text as operator, to_jsonb(value) as value
           from shipping_option_rule where deleted_at is null and shipping_option_id = any($1)",
    )
    .bind(&ids)
    .fetch_all(db)
    .await?;
    let prices = sqlx::query(
        "select l.shipping_option_id, p.id, p.currency_code, coalesce(to_jsonb(p.raw_amount), to_jsonb(p.amount)) as amount
           from shipping_option_price_set l
           join price p on p.price_set_id = l.price_set_id and p.deleted_at is null
          where l.deleted_at is null and l.shipping_option_id = any($1)",
    )
    .bind(&ids)
    .fetch_all(db)
    .await?;
    let price_ids: Vec<String> = prices.iter().map(|r| r.get("id")).collect();
    let price_rules = sqlx::query(
        "select price_id, attribute, operator::text as operator, to_jsonb(value) as value
           from price_rule where deleted_at is null and price_id = any($1)",
    )
    .bind(&price_ids)
    .fetch_all(db)
    .await?;
    let pravidlo = |r: &sqlx::postgres::PgRow| Pravidlo {
        attribute: r.get::<Option<String>, _>("attribute").unwrap_or_default(),
        operator: r.get::<Option<String>, _>("operator").unwrap_or_default(),
        value: r.get::<Option<Value>, _>("value").unwrap_or(Value::Null),
    };
    let moznosti = opts
        .iter()
        .map(|r| {
            let id: String = r.get("id");
            Moznost {
                rules: rules.iter().filter(|x| x.get::<String, _>("shipping_option_id") == id).map(pravidlo).collect(),
                prices: prices
                    .iter()
                    .filter(|p| p.get::<String, _>("shipping_option_id") == id)
                    .map(|p| {
                        let pid: String = p.get("id");
                        Cena {
                            amount: p.get::<Option<Value>, _>("amount").unwrap_or(Value::Null),
                            currency_code: p.get::<Option<String>, _>("currency_code").unwrap_or_default(),
                            rules: price_rules.iter().filter(|x| x.get::<String, _>("price_id") == pid).map(pravidlo).collect(),
                        }
                    })
                    .collect(),
                name: r.get::<Option<String>, _>("name").unwrap_or_default(),
                price_type: r.get::<Option<String>, _>("price_type").unwrap_or_default(),
                countries: r.get::<Option<Vec<String>>, _>("countries").unwrap_or_default(),
                set_type: r.get("set_type"),
                id,
            }
        })
        .collect();
    let regions = sqlx::query(
        "select r.id, r.currency_code,
                array(select c.iso_2 from region_country c where c.region_id = r.id and c.deleted_at is null) as countries
           from (select * from region where deleted_at is null order by id limit 50) r
          order by r.id",
    )
    .fetch_all(db)
    .await?
    .iter()
    .map(|r| Region {
        id: r.get("id"),
        currency_code: r.get::<Option<String>, _>("currency_code").unwrap_or_default(),
        countries: r.get::<Option<Vec<String>>, _>("countries").unwrap_or_default(),
    })
    .collect();
    Ok((moznosti, regions))
}

/// `GET /store/legal/shipping-prices`.
pub async fn shipping_prices(State(state): State<Arc<AppState>>) -> Response {
    match nacti(&state.db).await {
        Ok((options, regions)) => {
            let fee = ulozene(&state.db).await.ok().and_then(|s| s.get("dobirka_fee_czk").cloned()).unwrap_or(Value::Null);
            let body = json!({
                "countries": build_shipping_prices(&options, &regions),
                "dobirka_fee_czk": fee,
                "generated_at": crate::db::iso(chrono::Utc::now()),
            });
            ([(header::CACHE_CONTROL, "public, max-age=60")], Json(body)).into_response()
        }
        Err(e) => {
            tracing::error!("[legal/shipping-prices] {e}");
            (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"message": "Ceník dopravy se nepodařilo načíst."}))).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_is_complete_and_ordered() {
        let v = vychozi();
        assert_eq!(v.shop_texts.len(), 186);
        assert!(v.shop_text_keys.iter().all(|k| v.shop_text_meta.get(k).is_some_and(|m| m.0 > 0)));
        assert_eq!(v.shop_text_meta["objednavka.potvrzeni"].2[0].0, "{{email}}");
        assert_eq!(v.legal_facts.len(), 20);
        assert_eq!(v.legal_facts[0], ("seller.name".to_string(), Some("Radek Keclík".to_string())));
    }

    #[test]
    fn visible_texts_trim_and_switch_off() {
        let t = resolve_visible(
            Some(&json!({"produkt.cekani": "  Vyrábím  ", "neznamy": "x", "zakazka.panel_nadpis": 5})),
            Some(&json!({"produkt.cena_po_domluve": true, "zakazka.panel_lhuta": "ano"})),
        );
        assert_eq!(t["produkt.cekani"], "Vyrábím");
        assert_eq!(t["produkt.cena_po_domluve"], "");
        assert_eq!(t["zakazka.panel_nadpis"], "Vyrábí se na zakázku");
        assert!(t.get("neznamy").is_none());
        assert_eq!(t.keys().next().map(String::as_str), Some(vychozi().shop_texts[0].0.as_str()));
    }

    #[test]
    fn shipping_prices_like_prices_ts() {
        let rule = |a: &str, op: &str, v: Value| Pravidlo { attribute: a.into(), operator: op.into(), value: v };
        let cena = |a: f64, c: &str, rules: Vec<Pravidlo>| Cena { amount: json!(a), currency_code: c.into(), rules };
        let o = |id: &str, pt: &str, prices: Vec<Cena>, rules: Vec<Pravidlo>, set: &str| Moznost {
            id: id.into(),
            name: format!(" {id} "),
            price_type: pt.into(),
            rules,
            prices,
            countries: vec!["CZ".into(), "cz".into(), "sk".into()],
            set_type: Some(set.into()),
        };
        let options = vec![
            o("odber", "flat", vec![cena(0.0, "czk", vec![])], vec![], "pickup"),
            o("posta", "flat", vec![cena(129.0, "czk", vec![]), cena(0.0, "czk", vec![rule("item_total", "gte", json!("2000"))]), cena(99.0, "czk", vec![rule("region_id", "eq", json!("reg_cz"))])], vec![], "shipping"),
            o("vratka", "flat", vec![cena(50.0, "czk", vec![])], vec![rule("is_return", "eq", json!("\"true\""))], "shipping"),
            o("pocitana", "calculated", vec![], vec![], "shipping"),
        ];
        let regions = vec![Region { id: "reg_cz".into(), currency_code: "CZK".into(), countries: vec!["cz".into()] }];
        let out = build_shipping_prices(&options, &regions);
        assert_eq!(out.len(), 1);
        let names: Vec<&str> = out[0]["options"].as_array().unwrap().iter().map(|x| x["id"].as_str().unwrap()).collect();
        assert_eq!(names, vec!["posta", "pocitana", "odber"]);
        assert_eq!(out[0]["options"][0]["amount"], json!(99));
        assert_eq!(out[0]["options"][0]["free_from"], json!(2000));
        assert_eq!(out[0]["options"][1]["amount"], Value::Null);
    }
}
