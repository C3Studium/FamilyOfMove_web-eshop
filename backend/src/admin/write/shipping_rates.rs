//! `POST /admin/shipping-rates` — ceny dopravy podle druhu (Nastavení obchodu › Doprava
//! a platba; `api/admin/shipping-rates`, `lib/shipping-setup.ts`): Česká pošta a Balíkovna
//! na adresu (malá / velká / křehké), Balíkovna BOX a dopis (jedna cena) → `data.rates`
//! každé spravované volby ČP (`writeRates`), cena volby „vypočtená“.
//!
//! Před zápisem cen `ensureShippingSetup` (`ensure_setup`, `rs/feat-admin`): první uložení
//! smaže samostatnou „Křehké“, založí chybějící Balíkovnu na adresu a dopis podle šablony a
//! zbylé volby přepne na vypočtenou cenu. Neplatné ceny → 400 jako Medusa.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{products::raw, wdb, Raw};
use crate::{error::ApiError, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/shipping-rates", post(save))
}

fn price(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_f64()?;
    (n.fract() == 0.0 && (0.0..=5000.0).contains(&n)).then_some(n as i64)
}

fn row3(b: &Map<String, Value>, k: &str) -> Option<(i64, i64, i64)> {
    let o = b.get(k)?.as_object()?;
    Some((price(o.get("small"))?, price(o.get("large"))?, price(o.get("fragile"))?))
}

/// Hluboké sloučení JSON (modul plnění, `updateShippingOptions`).
fn deep_merge(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(b), Value::Object(p)) => {
            for (k, v) in p {
                match b.get_mut(k) {
                    Some(cur) if cur.is_object() && v.is_object() => deep_merge(cur, v),
                    _ => {
                        b.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (b, p) => *b = p.clone(),
    }
}

async fn save(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
    let one = |k: &str| b.get(k).and_then(Value::as_object).and_then(|o| price(o.get("price")));
    let (Some(posta), Some(adresa), Some(bx), Some(dopis)) = (row3(&b, "posta"), row3(&b, "balikovna_adresa"), one("balikovna_box"), one("dopis")) else {
        return ApiError::Invalid("Ceny dopravy musí být celá čísla od 0 do 5000 Kč.".into()).into_response();
    };
    // Nejdřív dorovnat volby (`ensureShippingSetup`), pak ceny do všech (`writeRates`).
    let setup = match ensure_setup(&state).await {
        Ok(s) => s,
        Err(e) => return e.into_response(),
    };
    let options = match crate::admin::native::cp_options(&state.db).await {
        Ok(o) => o,
        Err(e) => return e.into_response(),
    };
    let did = |o: &Map<String, Value>| o.get("data").and_then(|d| d.get("id")).and_then(Value::as_str).unwrap_or("").to_string();
    let boxr = |p: i64| json!({ "small": p, "large": p, "fragile": null, "poukaz": p });
    let r: Result<usize, ApiError> = async {
        let mut tx = state.db.begin().await?;
        for o in &options {
            let data = o.get("data").cloned().unwrap_or(json!({}));
            let id = did(o);
            let code = data.get("service_code").map(crate::body::js_string).unwrap_or_default();
            let rates = if id == "cp-letter" {
                boxr(dopis)
            } else if id == "balikovna" || code == "NB" {
                boxr(bx)
            } else {
                let (s, l, f) = if id == "balikovna-address" { adresa } else { posta };
                json!({ "small": s, "large": l, "fragile": f, "poukaz": s })
            };
            let mut merged = data.clone();
            if !merged.is_object() {
                merged = json!({});
            }
            deep_merge(&mut merged, &json!({ "rates": rates }));
            let mut ch = wdb::Obj::new();
            ch.insert("price_type".into(), json!("calculated"));
            ch.insert("data".into(), merged);
            wdb::update(&mut tx, "shipping_option", o, &ch).await?;
        }
        tx.commit().await?;
        Ok(options.len())
    }
    .await;
    match r {
        Ok(n) => Json(json!({ "ok": true, "updated": n, "setup": { "created": setup.created, "removed": setup.removed, "switched": setup.switched } })).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── první uložení: `ensureShippingSetup` (rs/feat-admin) ─────────────────────────

/// `{ created, removed, switched }` — názvy voleb v pořadí, jak je workflow prošla.
#[derive(Default)]
struct Setup {
    created: Vec<Value>,
    removed: Vec<Value>,
    switched: Vec<Value>,
}

fn data_id(o: &Map<String, Value>) -> String {
    o.get("data").and_then(|d| d.get("id")).map(crate::body::js_string).unwrap_or_default()
}

/// `DEFAULT_RATES[rateGroupOf(data)]` (`lib/shipping-rates.ts`).
fn default_rates(data: Option<&Value>) -> Value {
    let id = data.and_then(|d| d.get("id")).map(crate::body::js_string).unwrap_or_default();
    let code = data.and_then(|d| d.get("service_code")).map(crate::body::js_string).unwrap_or_default();
    if id == "balikovna" || code == "NB" {
        json!({ "small": 60, "large": 60, "fragile": null, "poukaz": 60 })
    } else {
        json!({ "small": 90, "large": 130, "fragile": 60, "poukaz": 90 })
    }
}

/// `ensureShippingSetup`: smaže „Křehké“ (`deleteShippingOptionsWorkflow`), založí chybějící
/// Balíkovnu na adresu a dopis jako kopii šablony (`createShippingOptionsWorkflow`: typ, volba,
/// pravidla šablony, prázdná sada cen) a zbylé přepne na vypočtenou cenu
/// (`updateShippingOptionsWorkflow`: data s `rates`, ceny sady natvrdo pryč).
async fn ensure_setup(state: &AppState) -> Result<Setup, ApiError> {
    let pool = &state.db;
    let mut out = Setup::default();
    let mut options = crate::admin::native::cp_options(pool).await?;
    let fragile: Vec<Map<String, Value>> = options.iter().filter(|o| data_id(o) == "cp-fragile").cloned().collect();
    if !fragile.is_empty() {
        let ids: Vec<String> = fragile.iter().filter_map(|o| wdb::s(o, "id").map(str::to_string)).collect();
        let mut tx = pool.begin().await?;
        let rules = wdb::strings(&mut tx, "select id from shipping_option_rule where shipping_option_id = any($1) and deleted_at is null", &ids).await?;
        wdb::soft_delete_ids(&mut tx, "shipping_option_rule", &rules).await?;
        wdb::soft_delete_ids(&mut tx, "shipping_option", &ids).await?;
        // `removeRemoteLinkStep`: odkaz na sadu cen a kaskáda sady (ceny i sada měkce).
        let links = wdb::rows(&mut tx, "select id, price_set_id from shipping_option_price_set where shipping_option_id = any($1) and deleted_at is null", &ids).await?;
        let psets: Vec<String> = links.iter().filter_map(|l| wdb::s(l, "price_set_id").map(str::to_string)).collect();
        let link_ids: Vec<String> = links.iter().filter_map(|l| wdb::s(l, "id").map(str::to_string)).collect();
        wdb::soft_delete_ids(&mut tx, "shipping_option_price_set", &link_ids).await?;
        let prices = wdb::strings(&mut tx, "select id from price where price_set_id = any($1) and deleted_at is null", &psets).await?;
        let price_rules = wdb::strings(&mut tx, "select id from price_rule where price_id = any($1) and deleted_at is null", &prices).await?;
        wdb::soft_delete_ids(&mut tx, "price_rule", &price_rules).await?;
        wdb::soft_delete_ids(&mut tx, "price", &prices).await?;
        wdb::soft_delete_ids(&mut tx, "price_set", &psets).await?;
        tx.commit().await?;
        out.removed.extend(fragile.iter().map(|o| o.get("name").cloned().unwrap_or(Value::Null)));
        options.retain(|o| data_id(o) != "cp-fragile");
    }
    let template = options.iter().find(|o| data_id(o) == "balikovna").or_else(|| options.iter().find(|o| data_id(o) == "cp-address")).cloned();
    if let Some(t) = template {
        let mut missing: Vec<(&str, Value)> = Vec::new();
        if !options.iter().any(|o| data_id(o) == "balikovna-address") {
            let code = std::env::var("BALIKOVNA_ADDRESS_SERVICE_CODE").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "DR".into());
            missing.push(("Balíkovna na adresu", json!({ "id": "balikovna-address", "name": "Balíkovna – na adresu", "service_code": code, "rates": { "small": 90, "large": 130, "fragile": 60, "poukaz": 90 } })));
        }
        if !options.iter().any(|o| data_id(o) == "cp-letter") {
            let code = std::env::var("CP_LETTER_SERVICE_CODE").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "RR".into());
            missing.push(("Česká pošta – dopis (jen poukazy)", json!({ "id": "cp-letter", "name": "Česká pošta – dopis", "service_code": code, "letter": true, "rates": { "small": 60, "large": 60, "fragile": null, "poukaz": 60 } })));
        }
        if !missing.is_empty() {
            let tid = wdb::s(&t, "id").unwrap_or("").to_string();
            let ty = sqlx::query("select label, description, code from shipping_option_type where id = $1").bind(wdb::s(&t, "shipping_option_type_id").unwrap_or("")).fetch_optional(pool).await?.as_ref().map(crate::db::row_json).unwrap_or_default();
            let rules = sqlx::query("select attribute, operator, value from shipping_option_rule where shipping_option_id = $1 and deleted_at is null order by id").bind(&tid).fetch_all(pool).await?.iter().map(crate::db::row_json).collect::<Vec<_>>();
            let mut tx = pool.begin().await?;
            for (name, data) in &missing {
                let type_id = crate::ids::entity_id("sotype");
                let mut tr = wdb::Obj::new();
                tr.insert("id".into(), json!(type_id));
                tr.insert("label".into(), ty.get("label").filter(|v| !v.is_null()).cloned().unwrap_or(json!("Standard")));
                tr.insert("description".into(), ty.get("description").filter(|v| !v.is_null()).cloned().unwrap_or(json!("")));
                tr.insert("code".into(), ty.get("code").filter(|v| !v.is_null()).cloned().unwrap_or(json!("standard")));
                wdb::insert(&mut tx, "shipping_option_type", &tr).await?;
                let oid = crate::ids::entity_id("so");
                let mut o = wdb::Obj::new();
                o.insert("id".into(), json!(oid));
                o.insert("name".into(), json!(name));
                o.insert("price_type".into(), json!("calculated"));
                for k in ["service_zone_id", "shipping_profile_id", "provider_id"] {
                    o.insert(k.into(), t.get(k).cloned().unwrap_or(Value::Null));
                }
                o.insert("data".into(), data.clone());
                o.insert("metadata".into(), Value::Null);
                o.insert("shipping_option_type_id".into(), json!(type_id));
                wdb::insert(&mut tx, "shipping_option", &o).await?;
                let pset = crate::ids::entity_id("pset");
                let mut ps = wdb::Obj::new();
                ps.insert("id".into(), json!(pset));
                wdb::insert(&mut tx, "price_set", &ps).await?;
                wdb::link_create(&mut tx, "shipping_option_price_set", "sops", ("shipping_option_id", &oid), ("price_set_id", &pset), &wdb::Obj::new()).await?;
                for r in &rules {
                    let mut row = wdb::Obj::new();
                    row.insert("id".into(), json!(crate::ids::entity_id("sorul")));
                    for k in ["attribute", "operator", "value"] {
                        row.insert(k.into(), r.get(k).cloned().unwrap_or(Value::Null));
                    }
                    row.insert("shipping_option_id".into(), json!(oid));
                    wdb::insert(&mut tx, "shipping_option_rule", &row).await?;
                }
            }
            tx.commit().await?;
            out.created.extend(missing.iter().map(|(n, _)| json!(n)));
            options = crate::admin::native::cp_options(pool).await?;
        }
    }
    let to_switch: Vec<Map<String, Value>> = options
        .iter()
        .filter(|o| o.get("price_type").and_then(Value::as_str) != Some("calculated") || !crate::admin::merchant_orders::truthy(o.get("data").and_then(|d| d.get("rates"))))
        .cloned()
        .collect();
    if !to_switch.is_empty() {
        let mut tx = pool.begin().await?;
        for o in &to_switch {
            let mut data = o.get("data").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
            let rates = data.get("rates").filter(|r| crate::admin::merchant_orders::truthy(Some(r))).cloned().unwrap_or_else(|| default_rates(o.get("data")));
            deep_merge(&mut data, &json!({ "rates": rates }));
            let mut ch = wdb::Obj::new();
            ch.insert("price_type".into(), json!("calculated"));
            ch.insert("data".into(), data);
            wdb::update(&mut tx, "shipping_option", o, &ch).await?;
            // Vypočtená cena: ceny sady volby natvrdo pryč (sada zůstává).
            let psets = wdb::strings(&mut tx, "select price_set_id from shipping_option_price_set where shipping_option_id = $1[1] and deleted_at is null", &[wdb::s(o, "id").unwrap_or("").to_string()]).await?;
            let prices = wdb::strings(&mut tx, "select id from price where price_set_id = any($1) and deleted_at is null", &psets).await?;
            sqlx::query("delete from price_rule where price_id = any($1)").bind(&prices).execute(&mut *tx).await?;
            wdb::hard_delete_ids(&mut tx, "price", &prices).await?;
        }
        tx.commit().await?;
        out.switched.extend(to_switch.iter().map(|o| o.get("name").cloned().unwrap_or(Value::Null)));
    }
    Ok(out)
}
