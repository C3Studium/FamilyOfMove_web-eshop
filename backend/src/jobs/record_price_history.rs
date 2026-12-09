//! `record-price-history` (17 * * * *) — denní záznam cen pro § 12a zákona
//! o ochraně spotřebitele (nejnižší cena za 30 dní před slevou). Přepis
//! `backend/src/jobs/record-price-history.ts` a `lib/price-reference.ts`
//! (`observationsFromCalculatedPrice`, `planDailyUpsert`).
//!
//! - Pro každou měnu první region, zveřejněné výrobky a jejich varianty;
//!   vypočtená cena stejným výpočtem jako katalog (`store::pricing::calculate`).
//! - Pozorování: `base` = původní cena, `sale` = cena z ceníku typu `sale`,
//!   když je nižší.
//! - Den = pražské datum. Na den a klíč (varianta, měna, druh) jeden řádek;
//!   opakovaný běh téhož dne zapíše jen nižší cenu (nejnižší za den).
//! - Chyba se jen zaloguje (TS ji polyká, běh v deníku je `ok`).

use std::collections::HashMap;

use anyhow::Result;
use serde_json::{json, Value};
use sqlx::Row;

use super::cas::prague_day;
use crate::{ids, provoz::Ctx, store::pricing};

#[derive(Clone, Debug, PartialEq)]
pub struct Observation {
    pub variant_id: String,
    pub currency_code: String,
    pub kind: &'static str,
    pub amount: f64,
    pub price_list_id: Option<String>,
}

/// `toAmount` — číslo, text čísla nebo `{numeric|value}`.
fn to_amount(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Null => None,
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { Some(0.0) } else { t.parse::<f64>().ok().filter(|f| f.is_finite()) }
        }
        Value::Object(o) => to_amount(o.get("numeric").filter(|v| !v.is_null()).or_else(|| o.get("value"))),
        _ => None,
    }
}

/// `observationsFromCalculatedPrice(variantId, currency, calculated)`.
pub fn observations(variant_id: &str, currency: &str, calc: &Value) -> Vec<Observation> {
    if variant_id.is_empty() || calc.is_null() {
        return vec![];
    }
    let currency = currency.to_lowercase();
    let original = to_amount(calc.get("original_amount"));
    let current = to_amount(calc.get("calculated_amount"));
    let mut out = vec![];
    if let Some(o) = original.filter(|o| *o > 0.0) {
        out.push(Observation {
            variant_id: variant_id.into(),
            currency_code: currency.clone(),
            kind: "base",
            amount: o,
            price_list_id: calc.pointer("/original_price/price_list_id").and_then(Value::as_str).map(String::from),
        });
    }
    let is_sale = calc.pointer("/calculated_price/price_list_type").and_then(Value::as_str) == Some("sale");
    if let (true, Some(c), Some(o)) = (is_sale, current, original) {
        if c > 0.0 && c < o {
            out.push(Observation {
                variant_id: variant_id.into(),
                currency_code: currency,
                kind: "sale",
                amount: c,
                price_list_id: calc.pointer("/calculated_price/price_list_id").and_then(Value::as_str).map(String::from),
            });
        }
    }
    out
}

fn raw(v: f64) -> Value {
    json!({"value": crate::db::num_json(v).to_string(), "precision": 20})
}

pub async fn record(ctx: &Ctx) -> Result<(usize, usize, usize)> {
    let day = prague_day(ctx.now());
    let regions: Vec<(String, Option<String>)> =
        sqlx::query_as("select id, currency_code from region where deleted_at is null order by created_at, id").fetch_all(&ctx.db).await?;
    let mut by_currency: Vec<(String, String)> = vec![];
    for (id, cur) in regions {
        let code = cur.unwrap_or_default().to_lowercase();
        if !code.is_empty() && !by_currency.iter().any(|(c, _)| *c == code) {
            by_currency.push((code, id));
        }
    }
    let variants = sqlx::query(
        r#"select pv.id as variant_id, pvps.price_set_id
             from product p join product_variant pv on pv.product_id = p.id and pv.deleted_at is null
             left join product_variant_price_set pvps on pvps.variant_id = pv.id and pvps.deleted_at is null
            where p.status = 'published' and p.deleted_at is null order by p.id, pv.id"#,
    )
    .fetch_all(&ctx.db)
    .await?;
    let set_ids: Vec<String> = variants.iter().filter_map(|r| r.get::<Option<String>, _>("price_set_id")).collect();
    let mut obs: Vec<Observation> = vec![];
    for (currency, region_id) in &by_currency {
        let calc = pricing::calculate(&ctx.db, &set_ids, Some(region_id), currency).await?;
        for v in &variants {
            let vid: String = v.get("variant_id");
            let Some(set) = v.get::<Option<String>, _>("price_set_id") else { continue };
            if let Some(c) = calc.get(&set) {
                obs.extend(observations(&vid, currency, c));
            }
        }
    }

    // planDailyUpsert: nejnižší pozorování na klíč; nový řádek, nebo snížit.
    let existing = sqlx::query("select id, variant_id, currency_code, kind, amount::text as amount from price_history_entry where recorded_on = $1 and deleted_at is null")
        .bind(&day)
        .fetch_all(&ctx.db)
        .await?;
    let key = |v: &str, c: &str, k: &str| format!("{v}:{}:{k}", c.to_lowercase());
    let by_key: HashMap<String, (String, Option<f64>)> = existing
        .iter()
        .map(|r| {
            let amount: Option<String> = r.get("amount");
            (
                key(&r.get::<String, _>("variant_id"), &r.get::<String, _>("currency_code"), &r.get::<String, _>("kind")),
                (r.get("id"), amount.and_then(|a| a.parse().ok())),
            )
        })
        .collect();
    let mut lowest: Vec<(String, Observation)> = vec![];
    for o in obs.iter() {
        let k = key(&o.variant_id, &o.currency_code, o.kind);
        match lowest.iter_mut().find(|(kk, _)| *kk == k) {
            Some((_, prev)) if o.amount < prev.amount => *prev = o.clone(),
            Some(_) => {}
            None => lowest.push((k, o.clone())),
        }
    }
    let (mut created, mut updated) = (0, 0);
    for (k, o) in &lowest {
        match by_key.get(k) {
            None => {
                sqlx::query(
                    "insert into price_history_entry (id, variant_id, currency_code, kind, amount, raw_amount, price_list_id, recorded_on)
                     values ($1, $2, $3, $4, $5::numeric, $6, $7, $8)",
                )
                .bind(ids::entity_id("phe"))
                .bind(&o.variant_id)
                .bind(&o.currency_code)
                .bind(o.kind)
                .bind(crate::db::num_json(o.amount).to_string())
                .bind(raw(o.amount))
                .bind(&o.price_list_id)
                .bind(&day)
                .execute(&ctx.db)
                .await?;
                created += 1;
            }
            Some((id, stored)) if stored.is_none_or(|s| o.amount < s) => {
                sqlx::query("update price_history_entry set amount = $2::numeric, raw_amount = $3, price_list_id = $4, updated_at = now() where id = $1")
                    .bind(id)
                    .bind(crate::db::num_json(o.amount).to_string())
                    .bind(raw(o.amount))
                    .bind(&o.price_list_id)
                    .execute(&ctx.db)
                    .await?;
                updated += 1;
            }
            Some(_) => {}
        }
    }
    if created > 0 || updated > 0 {
        tracing::info!("[price-history] {day}: {created} nových záznamů, {updated} snížených (pozorováno {} cen).", obs.len());
    }
    Ok((obs.len(), created, updated))
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    if let Err(e) = record(ctx).await {
        tracing::warn!("[price-history] Zápis historie cen se nepodařil: {e}");
    }
    Ok(())
}
