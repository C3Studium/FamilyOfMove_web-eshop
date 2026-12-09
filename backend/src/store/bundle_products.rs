//! `GET /store/bundle-products`, `GET /store/bundle-products/:id` — balíčky
//! (`api/store/bundle-products/*`, `modules/bundled-product/presentation.ts`).
//!
//! Tvar = `query.graph` nad balíčkem (`*`, výrobek balíčku s variantami a cenou, komponenty
//! s výrobkem, variantami, možnostmi, cenou a pevnou variantou) + `presentBundle`
//! (dostupnost, rozpětí cen, cena balíčku). Ceny `QueryContext({ region_id, currency_code })`
//! z parametrů; bez měny Medusa spadne na `calculatePrices` (400), pokud je co ocenit.
//!
//! Pasti:
//! - **Mapa identit MikroORM**: výrobek komponenty se načítá s možnostmi, takže
//!   `variants[].options[].option` je CELÁ možnost (bez `values`), ne `{id}`.
//! - Graf nenačítá `inventory_quantity` → spravovaná varianta bez backorderu je vždy
//!   „nedostupná“ (kapacita 0). Medusa to tak počítá taky.
//! - Kapacita bez omezení skladem = `Infinity` → v JSONu `null`.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use sqlx::PgPool;

use crate::{
    admin::graph::{self, Opts},
    cart::bundles::{self, Bundle},
    db::{num_json, row_json},
    error::{ApiError, ApiResult},
    fields, AppState,
};

type Row = Map<String, Value>;

fn query_param(req: &Request, name: &str) -> Option<String> {
    url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

/// Řádky entity podle id přes obecný graf (`fields` jako v routě).
async fn graph_rows(pool: &PgPool, entity: &str, ids: &[String], fields_str: &str) -> ApiResult<Vec<Row>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let ent = graph::entity(entity);
    let mut rows: Vec<Row> = sqlx::query(&format!("select * from \"{}\" where id = any($1) and deleted_at is null", ent.table))
        .bind(ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let mut sel = fields::parse(Some(fields_str), &[]);
    graph::normalize(ent, &mut sel);
    graph::attach(pool, ent, &mut rows, &sel, Vec::new(), Opts::default()).await?;
    Ok(rows.into_iter().filter_map(|r| match fields::project(&Value::Object(r), &sel) {
        Value::Object(m) => Some(m),
        _ => None,
    }).collect())
}

/// `calculated_price` variant (sada cen → cena) — `null`, když v měně cena není.
async fn price_variants(pool: &PgPool, variants: &mut [&mut Row], currency: &str, region: Option<&str>) -> ApiResult<()> {
    let ids: Vec<String> = variants.iter().filter_map(|v| v.get("id").and_then(Value::as_str).map(String::from)).collect();
    let sets: HashMap<String, String> = sqlx::query_as::<_, (String, String)>(
        "select variant_id, price_set_id from product_variant_price_set where variant_id = any($1) and deleted_at is null",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    let set_ids: Vec<String> = sets.values().cloned().collect();
    let prices = crate::store::pricing::calculate(pool, &set_ids, region, currency).await?;
    for v in variants.iter_mut() {
        let p = v.get("id").and_then(Value::as_str).and_then(|id| sets.get(id)).and_then(|s| prices.get(s)).cloned().unwrap_or(Value::Null);
        v.insert("calculated_price".into(), p);
    }
    Ok(())
}

fn amount_of(variant: Option<&Value>) -> Option<f64> {
    variant.and_then(|v| v.get("calculated_price")).and_then(|c| c.get("calculated_amount")).and_then(Value::as_f64).filter(|f| f.is_finite())
}

fn flag(v: &Value, k: &str) -> bool {
    v.get(k).and_then(Value::as_bool).unwrap_or(false)
}

/// `variantCapacity` / `isVariantAvailable` (bez `inventory_quantity` → NaN → 0 / ne).
fn capacity(v: Option<&Value>) -> f64 {
    match v {
        None => 0.0,
        Some(v) if !flag(v, "manage_inventory") || flag(v, "allow_backorder") => f64::INFINITY,
        Some(_) => 0.0,
    }
}

fn available(v: Option<&Value>) -> bool {
    capacity(v) > 0.0
}

fn cap_json(c: f64) -> Value {
    if c.is_finite() {
        num_json(c)
    } else {
        Value::Null
    }
}

/// `Math.round` z JS.
fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

/// Načte a složí balíčky (tvar `query.graph` + `presentBundle`).
async fn present(pool: &PgPool, list: Vec<Bundle>, currency: Option<&str>, region: Option<&str>) -> ApiResult<Vec<Value>> {
    let item_products: Vec<String> = list.iter().flat_map(|b| b.items.iter().filter_map(|i| i.product_id.clone())).collect();
    let bundle_products: Vec<String> = list.iter().filter_map(|b| b.product_id.clone()).collect();
    let fixed: Vec<String> = list.iter().flat_map(|b| b.items.iter().filter_map(|i| i.fixed_variant_id.clone())).collect();
    let mut comp = graph_rows(pool, "product", &item_products, "*,variants.*,variants.options.*,options.*,options.values.*").await?;
    let mut own = graph_rows(pool, "product", &bundle_products, "*,variants.*").await?;
    let mut fixed_rows = graph_rows(pool, "product_variant", &fixed, "*").await?;

    // Ceny — bez měny Medusa spadne, jakmile je co ocenit.
    {
        let mut variants: Vec<&mut Row> = Vec::new();
        for p in comp.iter_mut().chain(own.iter_mut()) {
            if let Some(Value::Array(vs)) = p.get_mut("variants") {
                variants.extend(vs.iter_mut().filter_map(Value::as_object_mut));
            }
        }
        variants.extend(fixed_rows.iter_mut());
        if !variants.is_empty() {
            let Some(currency) = currency else {
                return Err(ApiError::Invalid("Method calculatePrices requires currency_code in the pricing context".into()));
            };
            price_variants(pool, &mut variants, currency, region).await?;
        }
    }
    // Mapa identit: `variants[].options[].option` = celá možnost výrobku (bez hodnot).
    for p in comp.iter_mut() {
        let options: HashMap<String, Value> = p
            .get("options")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|o| {
                        let mut o = o.as_object()?.clone();
                        o.remove("values");
                        Some((o.get("id")?.as_str()?.to_string(), Value::Object(o)))
                    })
                    .collect()
            })
            .unwrap_or_default();
        if let Some(Value::Array(vs)) = p.get_mut("variants") {
            for v in vs.iter_mut() {
                if let Some(Value::Array(vals)) = v.get_mut("options") {
                    for val in vals.iter_mut() {
                        let oid = val.get("option_id").and_then(Value::as_str).map(String::from);
                        if let (Some(oid), Some(m)) = (oid, val.as_object_mut()) {
                            if let Some(full) = options.get(&oid) {
                                m.insert("option".into(), full.clone());
                            }
                        }
                    }
                }
            }
        }
    }
    let by_id = |rows: &Vec<Row>| -> HashMap<String, Value> {
        rows.iter().filter_map(|r| Some((r.get("id")?.as_str()?.to_string(), Value::Object(r.clone())))).collect()
    };
    let comp = by_id(&comp);
    let own = by_id(&own);
    let fixed_rows = by_id(&fixed_rows);

    let mut out = Vec::new();
    for b in list {
        let mut items = b.items.clone();
        items.sort_by_key(|i| i.display_order);
        let mut rendered: Vec<(Value, f64, bool, Option<String>)> = Vec::new();
        for it in &items {
            let product = it.product_id.as_ref().and_then(|p| comp.get(p)).cloned();
            let fixed_v = it.fixed_variant_id.as_ref().and_then(|v| fixed_rows.get(v)).cloned();
            let variants: Vec<Value> = product.as_ref().and_then(|p| p.get("variants")).and_then(Value::as_array).cloned().unwrap_or_default();
            let avail_ids: Vec<Value> = variants.iter().filter(|v| available(Some(v))).filter_map(|v| v.get("id").cloned()).collect();
            let prices: Vec<f64> = variants.iter().filter_map(|v| amount_of(Some(v))).collect();
            let fixed_mode = it.variant_mode == "fixed_variant";
            let is_avail = if fixed_mode { available(fixed_v.as_ref()) } else { !avail_ids.is_empty() };
            let cap = if fixed_mode { capacity(fixed_v.as_ref()) } else { variants.iter().map(|v| capacity(Some(v))).fold(0.0, f64::max) };
            let min = prices.iter().cloned().reduce(f64::min);
            let max = prices.iter().cloned().reduce(f64::max);
            let mut m = it.row.clone();
            if let Some(p) = &product {
                m.insert("product".into(), p.clone());
            }
            if let Some(f) = &fixed_v {
                m.insert("product_variant".into(), f.clone());
            }
            m.insert("fixed_variant_id".into(), fixed_v.as_ref().and_then(|f| f.get("id")).cloned().unwrap_or(Value::Null));
            m.insert("available_variant_ids".into(), Value::Array(avail_ids));
            m.insert("is_available".into(), json!(is_avail));
            m.insert("capacity".into(), cap_json(cap));
            m.insert("price_range".into(), json!({ "min": min.map(num_json), "max": max.map(num_json) }));
            let title = product.as_ref().and_then(|p| p.get("title")).and_then(Value::as_str).map(String::from);
            rendered.push((Value::Object(m), cap, is_avail, title));
            let _ = &it.quantity;
        }
        let qty_of = |v: &Value| v.get("quantity").and_then(Value::as_f64).unwrap_or(0.0);
        let range = |v: &Value, k: &str| v.get("price_range").and_then(|r| r.get(k)).and_then(Value::as_f64).unwrap_or(0.0);
        let comp_min: f64 = rendered.iter().map(|(v, ..)| range(v, "min") * qty_of(v)).sum();
        let comp_max: f64 = rendered.iter().map(|(v, ..)| range(v, "max") * qty_of(v)).sum();
        let (mut min, mut max) = (comp_min, comp_max);
        let bundle_product = b.product_id.as_ref().and_then(|p| own.get(p)).cloned();
        if b.pricing_mode == "component_sum_discount" {
            let mult = 1.0 - b.discount_percentage.as_f64().unwrap_or(0.0) / 100.0;
            min = js_round(comp_min * mult);
            max = js_round(comp_max * mult);
        } else if b.pricing_mode == "fixed_price" {
            let first = bundle_product.as_ref().and_then(|p| p.get("variants")).and_then(Value::as_array).and_then(|a| a.first());
            let a = amount_of(first).unwrap_or(0.0);
            min = a;
            max = a;
        }
        let mut limiting: Option<&(Value, f64, bool, Option<String>)> = None;
        for r in &rendered {
            if limiting.is_none_or(|l| r.1 < l.1) {
                limiting = Some(r);
            }
        }
        let cap = if rendered.is_empty() { 0.0 } else { rendered.iter().map(|r| r.1).fold(f64::INFINITY, f64::min) };
        let mut m = b.row.clone();
        if let Some(p) = bundle_product {
            m.insert("product".into(), p);
        }
        m.insert("items".into(), Value::Array(rendered.iter().map(|r| r.0.clone()).collect()));
        m.insert(
            "availability".into(),
            json!({
                "is_available": !rendered.is_empty() && rendered.iter().all(|r| r.2),
                "available_quantity": cap_json(cap),
                "limited_by": if cap.is_finite() { limiting.and_then(|l| l.3.clone()).map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
            }),
        );
        m.insert(
            "calculated_bundle_price".into(),
            json!({ "min": num_json(min), "max": num_json(max), "pricing_mode": b.pricing_mode, "discount_percentage": b.discount_percentage }),
        );
        out.push(Value::Object(m));
    }
    Ok(out)
}

pub async fn list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let currency = query_param(&req, "currency_code");
    let region = query_param(&req, "region_id");
    let res = async {
        let list = bundles::load(&state.db, None).await?;
        let out = present(&state.db, list, currency.as_deref(), region.as_deref()).await?;
        ApiResult::Ok(json!({ "bundles": out }))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let currency = query_param(&req, "currency_code");
    let region = query_param(&req, "region_id");
    let res = async {
        let list = bundles::load(&state.db, Some(&id)).await?;
        if list.is_empty() {
            return Err(ApiError::NotFound(format!("Bundle id not found: {id}")));
        }
        let mut out = present(&state.db, list, currency.as_deref(), region.as_deref()).await?;
        ApiResult::Ok(json!({ "bundle_product": out.remove(0) }))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}
