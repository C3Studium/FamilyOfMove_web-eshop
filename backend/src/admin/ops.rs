//! Provoz a přehledy (`backend/src/api/admin/operations/**`, admin díl 5):
//!
//! - `GET /admin/operations/catalog-health` — zveřejněné výrobky bez kolekce i kategorie,
//! - `GET /admin/operations/provoz` — provozní deník za posledních `hodin` (řádky + součty po
//!   druzích, bez řádků fronty alarmů); `?kontroly=1` (spuštění kontrol) → Medusa.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use serde_json::{json, Value};
use sqlx::Row as _;

use super::wb::qv;
use crate::{db::row_json, error::ApiResult, store::catalog::query_pairs, AppState};

pub async fn catalog_health(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query(
        "select p.id, p.title, p.thumbnail, p.collection_id,
                exists(select 1 from product_category_product pc join product_category c on c.id = pc.product_category_id and c.deleted_at is null where pc.product_id = p.id) has_cat
           from product p where p.deleted_at is null and p.status = 'published' order by p.id",
    )
    .fetch_all(&state.db)
    .await?;
    let unclassified: Vec<Value> = rows
        .iter()
        .filter(|r| r.get::<Option<String>, _>("collection_id").is_none_or(|c| c.is_empty()) && !r.get::<bool, _>("has_cat"))
        .map(|r| json!({ "id": r.get::<String, _>("id"), "title": r.get::<Option<String>, _>("title"), "thumbnail": r.get::<Option<String>, _>("thumbnail") }))
        .collect();
    Ok(Json(json!({ "unclassified_count": unclassified.len(), "published_count": rows.len(), "unclassified": unclassified.iter().take(20).collect::<Vec<_>>() })))
}

/// `Number(x)` → nezáporné celé (`Math.floor`), jinak výchozí.
fn cele(v: Option<Value>, d: i64) -> i64 {
    let n = match v {
        None => f64::NAN,
        v => super::merchant_orders::js_number(v.as_ref()),
    };
    if n.is_finite() && n >= 0.0 {
        n.floor() as i64
    } else {
        d
    }
}

pub async fn provoz(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    // Kontroly (`spustKontroly`) jen na vyžádání — sahají na web a do skladu.
    let kontroly = matches!(qv(&raw, "kontroly"), Some(Value::String(s)) if s == "1");
    let hodin = cele(qv(&raw, "hodin"), 24).min(24 * 7);
    let limit = cele(qv(&raw, "limit"), 100).min(500);
    let jen_chyby = matches!(qv(&raw, "stav"), Some(Value::String(s)) if s == "chyba");
    let druh = match qv(&raw, "druh") {
        Some(Value::String(s)) if !s.is_empty() => Some(s),
        _ => None,
    };
    let od = Utc::now() - Duration::hours(hodin);
    let r: ApiResult<Value> = async {
        let mut cond = String::from("deleted_at is null and created_at >= $1");
        match &druh {
            Some(_) => cond.push_str(" and kind = $2"),
            None => cond.push_str(" and kind <> 'alarm'"),
        }
        if jen_chyby {
            cond.push_str(" and status = 'chyba'");
        }
        let bind_druh = druh.clone().unwrap_or_default();
        let lim = format!(" limit {limit}");
        let q = format!("select * from activity_event where {cond} order by created_at desc, id{lim}");
        let mut qq = sqlx::query(&q).bind(od);
        if druh.is_some() {
            qq = qq.bind(&bind_druh);
        }
        let zaznamy: Vec<Value> = qq.fetch_all(&state.db).await?.iter().map(|r| Value::Object(row_json(r))).collect();
        let cq = format!("select count(*) from activity_event where {cond}");
        let mut c = sqlx::query_scalar::<_, i64>(&cq).bind(od);
        if druh.is_some() {
            c = c.bind(&bind_druh);
        }
        let celkem = c.fetch_one(&state.db).await?;
        let pro_soucty: Vec<crate::jobs::provoz_hlidka::Zaznam> = sqlx::query("select kind, action, status, summary, detail, ref_type, ref_id from activity_event where deleted_at is null and created_at >= $1 and kind <> 'alarm' order by created_at desc, id limit 5000")
            .bind(od)
            .fetch_all(&state.db)
            .await?
            .iter()
            .map(|r| crate::jobs::provoz_hlidka::Zaznam {
                kind: r.get::<Option<String>, _>("kind").unwrap_or_default(),
                action: r.get::<Option<String>, _>("action").unwrap_or_default(),
                status: r.get::<Option<String>, _>("status").unwrap_or_default(),
                summary: r.get("summary"),
                detail: r.get::<Option<Value>, _>("detail").unwrap_or(Value::Null),
                ref_type: r.get("ref_type"),
                ref_id: r.get("ref_id"),
            })
            .collect();
        let soucty: Vec<Value> = crate::jobs::provoz_hlidka::soucty(&pro_soucty).into_iter().map(|(druh, nazev, ok, chyby)| json!({ "druh": druh, "nazev": nazev, "ok": ok, "chyby": chyby })).collect();
        let mut out = json!({ "od": crate::db::iso(od), "hodin": hodin, "celkem": celkem, "soucty": soucty, "zaznamy": zaznamy });
        if kontroly {
            let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
            let list: Vec<Value> = crate::jobs::provoz_hlidka::spust_kontroly(&ctx)
                .await
                .into_iter()
                .map(|v| {
                    let mut m = serde_json::Map::new();
                    m.insert("klic".into(), json!(v.klic));
                    m.insert("nazev".into(), json!(v.nazev));
                    m.insert("stav".into(), json!(v.stav));
                    m.insert("zprava".into(), json!(v.zprava));
                    // `detail?` — nález bez podrobností klíč nemá.
                    if !v.detail.is_empty() {
                        m.insert("detail".into(), json!(v.detail));
                    }
                    Value::Object(m)
                })
                .collect();
            out["kontroly"] = Value::Array(list);
        }
        Ok(out)
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── GET /admin/operations/payments ──────────────────────────────────────────────

const PAY_FIELDS: &str = "id,display_id,created_at,email,currency_code,total,items.*,customer.first_name,customer.last_name,payment_collections.status,\
payment_collections.amount,payment_collections.captured_amount,payment_collections.refunded_amount,payment_collections.payments.provider_id,\
payment_collections.payments.captured_at,payment_collections.payments.canceled_at";

/// Platby objednávek (`getOrdersListWorkflow`, nejnovější první): zaplaceno, vráceno,
/// zbývá, problémy plateb (`isPaymentProblem`) a autorizované nezachycené.
pub async fn payments(State(state): State<Arc<AppState>>, req: Request) -> Response {
    use crate::provoz::customer_email::to_number;
    let raw = query_pairs(&req);
    let limit = cele(qv(&raw, "limit"), 50).min(100);
    let offset = cele(qv(&raw, "offset"), 0);
    let filter = match qv(&raw, "filter") {
        Some(Value::String(s)) => s,
        _ => String::new(),
    };
    let only_problems = filter == "problem";
    let scan = if only_problems { (limit * 10).min(500) } else { limit };
    let Some(mut plan) = super::orders::plan(Some(PAY_FIELDS), true, super::orders::LIST_DEFAULTS) else { return crate::error::ApiError::Other(anyhow::anyhow!("plán polí")).into_response() };
    plan.packaging_under_products = false;
    let r: ApiResult<Value> = async {
        let skip = if only_problems { 0 } else { offset };
        let rows: Vec<_> = sqlx::query(&format!(r#"select * from "order" where deleted_at is null and is_draft_order = false order by created_at desc, id limit {scan} offset {skip}"#))
            .fetch_all(&state.db)
            .await?
            .iter()
            .map(row_json)
            .collect();
        let count: i64 = sqlx::query_scalar(r#"select count(*) from "order" where deleted_at is null and is_draft_order = false"#).fetch_one(&state.db).await?;
        let orders = super::orders::build(&state, rows, &plan, None, true).await?;
        const PROBLEMS: &[&str] = &["not_paid", "awaiting", "requires_action", "canceled"];
        let mapped: Vec<(bool, bool, Value)> = orders
            .iter()
            .map(|o| {
                let cols = o.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
                let captured: f64 = cols.iter().fold(0.0, |a, c| a + to_number(c.get("captured_amount")));
                let refunded: f64 = cols.iter().fold(0.0, |a, c| a + to_number(c.get("refunded_amount")));
                let provider = cols.iter().flat_map(|c| c.get("payments").and_then(Value::as_array).cloned().unwrap_or_default()).find_map(|p| p.get("provider_id").filter(|v| super::merchant_orders::truthy(Some(v))).cloned());
                let name = [o.pointer("/customer/first_name"), o.pointer("/customer/last_name")].iter().filter(|x| super::merchant_orders::truthy(**x)).map(|x| crate::body::js_string(x.expect("pravdivé"))).collect::<Vec<_>>().join(" ").trim().to_string();
                let total = to_number(o.get("total"));
                let ps = o.get("payment_status").and_then(Value::as_str).map(str::to_string);
                let problem = ps.as_deref().is_some_and(|p| PROBLEMS.contains(&p));
                let authorized = captured - refunded <= 0.0 && ps.as_deref() == Some("authorized");
                let row = json!({
                    "order_id": o.get("id"),
                    "display_id": o.get("display_id"),
                    "created_at": o.get("created_at"),
                    "customer_name": if name.is_empty() { o.get("email").filter(|e| super::merchant_orders::truthy(Some(e))).cloned().unwrap_or(Value::Null) } else { json!(name) },
                    "currency_code": o.get("currency_code"),
                    "total": super::merchant_orders::jn(total),
                    "captured": super::merchant_orders::jn(captured),
                    "refunded": super::merchant_orders::jn(refunded),
                    "outstanding": super::merchant_orders::jn((total - (captured - refunded)).max(0.0)),
                    "payment_status": ps,
                    "is_problem": problem,
                    "is_authorized_unpaid": authorized,
                    "provider_id": provider,
                });
                (problem, authorized, row)
            })
            .collect();
        let page = |pred: &dyn Fn(&(bool, bool, Value)) -> bool| -> Vec<Value> { mapped.iter().filter(|x| pred(x)).skip(offset as usize).take(limit as usize).map(|x| x.2.clone()).collect() };
        let visible: Vec<Value> = if only_problems {
            page(&|x| x.0)
        } else if filter == "authorized" {
            page(&|x| x.1)
        } else {
            mapped.iter().map(|x| x.2.clone()).collect()
        };
        let problems = mapped.iter().filter(|x| x.0).count();
        Ok(json!({
            "payments": visible,
            "count": if only_problems { problems as i64 } else { count },
            "problem_count": problems,
            "authorized_count": mapped.iter().filter(|x| x.1).count(),
            "scanned": mapped.len(),
            "limit": limit,
            "offset": offset,
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── GET /admin/operations/products ──────────────────────────────────────────────

/// Výrobky podle druhu (běžné / zakázky / sady / poškozené) se stavem skladu, česky řazené.
pub async fn products(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let limit = cele(qv(&raw, "limit"), 100).min(5000) as usize;
    let text = |k: &str| match qv(&raw, k) {
        None => String::new(),
        Some(v) => crate::body::js_string(&v),
    };
    let search = text("q").trim().to_lowercase();
    let kind = match qv(&raw, "kind") {
        None => "standard".to_string(),
        Some(v) => crate::body::js_string(&v),
    };
    let r: ApiResult<Value> = async {
        let pool = &state.db;
        let (low, out, ok, _) = super::workbench::inventory_alerts(pool).await?;
        let mut st: std::collections::HashMap<String, &str> = Default::default();
        for (b, rows) in [("low", &low), ("out", &out), ("ok", &ok)] {
            for a in rows.iter() {
                st.insert(a.variant_id.clone(), b);
            }
        }
        let products = super::wb::load_products(pool, None, 100_000).await?;
        let mto: std::collections::HashSet<String> = sqlx::query_scalar("select product_id from product_production_profile where deleted_at is null and enabled").fetch_all(pool).await?.into_iter().collect();
        let (bundle_by, _) = super::wb::bundle_by_product(pool).await?;
        let kind_of = |p: &super::wb::GProduct| -> &'static str {
            if bundle_by.contains_key(&p.id) {
                "bundle"
            } else if mto.contains(&p.id) {
                "made-to-order"
            } else if p.metadata.as_ref().and_then(|m| m.get("clearance")) == Some(&Value::Bool(true)) {
                "clearance"
            } else {
                "standard"
            }
        };
        let mut rows: Vec<(String, Value)> = vec![];
        for p in &products {
            if kind_of(p) != kind {
                continue;
            }
            let skus: Vec<String> = p.variants.iter().filter_map(|v| v.sku.clone().filter(|s| !s.is_empty())).collect();
            if !search.is_empty() {
                let hit = |x: &Option<String>| x.as_deref().is_some_and(|t| t.to_lowercase().contains(&search));
                if !(hit(&p.title) || hit(&p.handle) || skus.iter().any(|s| s.to_lowercase().contains(&search))) {
                    continue;
                }
            }
            let mut best: Option<&str> = None;
            for v in &p.variants {
                let s = st.get(&v.id).copied();
                best = if s == Some("ok") || best == Some("ok") {
                    Some("ok")
                } else if s == Some("low") || best == Some("low") {
                    Some("low")
                } else {
                    s.or(best)
                };
            }
            rows.push((
                p.title.clone().unwrap_or_default(),
                json!({
                    "id": p.id, "title": p.title, "handle": p.handle, "status": p.status, "stock_state": best,
                    "thumbnail": p.thumbnail, "kind": kind_of(p), "collection": p.collection.as_ref().and_then(|c| c.1.clone()),
                    "categories": p.categories.iter().filter_map(|c| c.1.clone().filter(|n| !n.is_empty())).collect::<Vec<_>>(),
                    "variant_count": p.variants.len(), "skus": skus,
                }),
            ));
        }
        rows.sort_by(|a, b| crate::jobs::watches::cs_compare(&a.0, &b.0));
        let mut counts = serde_json::Map::new();
        for k in ["standard", "made-to-order", "bundle", "clearance"] {
            counts.insert(k.into(), json!(products.iter().filter(|p| kind_of(p) == k).count()));
        }
        Ok(json!({ "products": rows.iter().take(limit).map(|r| r.1.clone()).collect::<Vec<_>>(), "count": rows.len(), "counts": counts }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}
