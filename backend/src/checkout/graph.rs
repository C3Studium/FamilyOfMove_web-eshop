//! `query.graph({ entity: "order", fields, filters: { id } })` pro práci na pozadí —
//! subscribery projektu skládají e-maily a doklady z objednávky v tvaru, jaký vrací
//! dotaz Medusy (pole `items.*`, `payment_collections.payment_sessions.provider_id`…).
//!
//! Stejný kód jako detail objednávky v adminu (`admin::orders::build_pool`), jen bez
//! doplňků routy adminu (stavy plateb a expedice, kolekce a expedice navíc, balné pod
//! výrobkem).

use serde_json::{Map, Value};
use sqlx::PgPool;

use crate::{admin::orders as ao, db::row_json, fields::Sel};

pub type Obj = Map<String, Value>;

/// Plán z polí `query.graph` (`a.b.*` = celý vztah, `a.b.c` = jedno pole).
pub(crate) fn plan(fields: &[&str]) -> Option<ao::Plan> {
    let mut sel = Sel::default();
    let mut totals = false;
    for f in fields {
        if let Some(rel) = f.strip_suffix(".*") {
            ao::add(&mut sel, rel, true);
        } else {
            ao::add(&mut sel, f, false);
            if crate::store::orders::model::TOTAL_TRIGGERS.contains(f) {
                totals = true;
            }
        }
    }
    ao::add(&mut sel, "id", false);
    if !ao::supported(&sel) {
        return None;
    }
    Some(ao::Plan { sel, totals, keep_payment_collections: true, keep_fulfillments: true, admin: false, packaging_under_products: false })
}

/// Objednávka jako `query.graph` (nebo `None`, když neexistuje).
pub async fn order(pool: &PgPool, id: &str, fields: &[&str]) -> anyhow::Result<Option<Obj>> {
    let Some(plan) = plan(fields) else { anyhow::bail!("graph: nepodporovaná pole {fields:?}") };
    let rows: Vec<Obj> = sqlx::query(r#"select t.* from "order" t where t.id = $1 and t.deleted_at is null"#).bind(id).fetch_all(pool).await?.iter().map(row_json).collect();
    let out = ao::build_pool(pool, rows, &plan, None, false).await.map_err(|e| anyhow::anyhow!("graph: {e:?}"))?;
    Ok(out.into_iter().next().and_then(|v| match v {
        Value::Object(m) => Some(m),
        _ => None,
    }))
}
