//! `privacy-retention` (30 3 * * *) — mazání podle lhůt ze Zásad ochrany
//! osobních údajů (`backend/src/jobs/privacy-retention.ts`, lhůty a plán
//! `lib/privacy-retention.ts`, výmaz účtu `lib/customer-erasure.ts`).
//!
//! 1. provozní deník starší než 30 dní,
//! 2. poptávky zakázek bez objednávky po roce (zvonek i e-maily k nim),
//!    hlídání dostupnosti po roce, skryté recenze rok od skrytí, záznamy lišty
//!    cookies po 3 letech, nespárovaná oznámení o odstoupení a nahlášení recenzí
//!    po 3 letech, štítky bez objednávky a e-mail o nich po 13 měsících,
//! 3. nepoužívané účty: po 3 letech upozornění, po dalších 30 dnech výmaz
//!    (jako zrušení účtu zákazníkem), návrat před výmazem upozornění zruší.
//!
//! Mazání je tvrdé (`knex.delete`), výmaz účtu jako v TS: adresy a přihlášení
//! pryč, osobní údaje přepsané, zákazník měkce smazaný; doklady objednávek
//! zůstávají. Profilová fotka se maže z úložiště (`integrations::s3`).

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::cas;
use crate::{
    email::customer_locale_of,
    provoz::{
        customer_email::{self, CustomerEmail},
        Ctx,
    },
};

const LOG_RETENTION_DAYS: i64 = 30;
const RESTOCK_RETENTION_DAYS: i64 = 365;
const HIDDEN_REVIEW_RETENTION_DAYS: i64 = 365;
const CONSENT_RECORD_RETENTION_DAYS: i64 = 3 * 365;
const STATEMENT_RETENTION_DAYS: i64 = 3 * 365;
const SHIPPING_LABEL_RETENTION_DAYS: i64 = 396;
const SHIPPING_LABEL_KEY_PREFIX: &str = "shipping-label:";
const STATEMENT_KEY_PREFIXES: &[&str] = &["mn:withdrawal-manual:", "withdrawal-received:", "mn:review-report:", "review-report-received:"];
const INQUIRY_RETENTION_DAYS: i64 = 365;
const INQUIRY_KEY_PREFIX: &str = "mn:commission-inquiry:";
const ACCOUNT_INACTIVE_DAYS: i64 = 3 * 365;
const ACCOUNT_NOTICE_DAYS: i64 = 30;

/// Escapování pro `LIKE` (knex předá vzor beze změny — `%`/`_` v klíči by se
/// chovaly jako zástupné znaky i v TS, tak je necháváme).
fn like(prefix: &str) -> String {
    format!("{prefix}%")
}

fn ms(t: Option<DateTime<Utc>>) -> i64 {
    t.map(|t| t.timestamp_millis()).unwrap_or(0)
}

fn meta_time(meta: Option<&Value>, key: &str) -> i64 {
    meta.and_then(|m| m.get(key))
        .and_then(|v| match v {
            Value::String(s) if !s.is_empty() => DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis()),
            Value::Number(n) => n.as_f64().map(|f| f as i64),
            _ => None,
        })
        .unwrap_or(0)
}

/// `inquiryDigestsToPurge(rows, now)`.
fn inquiry_digests(rows: &[(String, Option<DateTime<Utc>>, Option<DateTime<Utc>>, Option<Value>)], now: DateTime<Utc>) -> Vec<String> {
    let limit = (now - Duration::days(INQUIRY_RETENTION_DAYS)).timestamp_millis();
    let mut out: Vec<String> = vec![];
    for (key, created, updated, data) in rows {
        let Some(rest) = key.strip_prefix(INQUIRY_KEY_PREFIX) else { continue };
        let ordered = data.as_ref().and_then(|d| d.get("inquiry_order")).is_some_and(|v| match v {
            Value::Null | Value::Bool(false) => false,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64() != Some(0.0),
            _ => true,
        });
        if ordered {
            continue;
        }
        let last = ms(*updated).max(ms(*created));
        if last == 0 || last >= limit {
            continue;
        }
        let digest = rest.split(':').next().unwrap_or("").to_string();
        if !digest.is_empty() && !out.contains(&digest) {
            out.push(digest);
        }
    }
    out
}

struct Account {
    id: String,
    email: Option<String>,
    first_name: Option<String>,
    created_at: Option<DateTime<Utc>>,
    metadata: Option<Value>,
    last_order_at: Option<DateTime<Utc>>,
}

#[derive(Default, Debug, PartialEq)]
struct Plan {
    notify: Vec<String>,
    remove: Vec<String>,
    clear: Vec<String>,
}

/// `inactiveAccountPlan(rows, now)`.
fn inactive_plan(rows: &[Account], now: DateTime<Utc>) -> Plan {
    let mut plan = Plan::default();
    let inactive_since = (now - Duration::days(ACCOUNT_INACTIVE_DAYS)).timestamp_millis();
    for r in rows {
        let last_use = ms(r.created_at).max(meta_time(r.metadata.as_ref(), "last_seen_at")).max(ms(r.last_order_at));
        let notice = meta_time(r.metadata.as_ref(), "inactive_notice_at");
        if notice != 0 {
            if last_use > notice {
                plan.clear.push(r.id.clone());
            } else if now.timestamp_millis() - notice > ACCOUNT_NOTICE_DAYS * 86_400_000 {
                plan.remove.push(r.id.clone());
            }
            continue;
        }
        if last_use != 0 && last_use < inactive_since {
            plan.notify.push(r.id.clone());
        }
    }
    plan
}

/// `formatEmailDate(date, locale)` — cs „4. 1. 2027“, en „04/01/2027“ (Praha).
pub(crate) fn email_date(t: DateTime<Utc>, locale: &str) -> String {
    let p = cas::prague(t);
    if locale == "en" {
        p.format("%d/%m/%Y").to_string()
    } else {
        cas::cs_date(p)
    }
}

/// `erasedEmailFor(customerId)`.
fn erased_email(id: &str) -> String {
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    format!("smazany-{safe}@eshop.invalid")
}

/// `eraseCustomerAccount(customerId)`.
pub async fn erase_customer_account(ctx: &Ctx, id: &str, email: Option<&str>, metadata: Option<&Value>) -> Result<()> {
    // Profilová fotka — nedostupné úložiště výmaz nezastaví.
    let photo: Option<(String, String)> =
        sqlx::query_as("select id, file_id from customer_photo where customer_id = $1 and deleted_at is null order by created_at limit 1")
            .bind(id)
            .fetch_optional(&ctx.db)
            .await?;
    if let Some((photo_id, file_id)) = photo {
        let r: Result<()> = async {
            crate::integrations::s3::delete_file(ctx, &file_id).await?;
            sqlx::query("delete from customer_photo where id = $1").bind(&photo_id).execute(&ctx.db).await?;
            Ok(())
        }
        .await;
        if let Err(e) = r {
            tracing::error!("[customer-erasure] Profilovou fotku {id} se nepodařilo smazat: {e}");
        }
    }
    let mut tx = ctx.db.begin().await?;
    sqlx::query("delete from customer_address where customer_id = $1 and deleted_at is null").bind(id).execute(&mut *tx).await?;
    // Přihlášení: identita s app_metadata.customer_id, nebo e-mailová identita pod jeho adresou.
    let identities: Vec<String> = sqlx::query_scalar(
        "select a.id from auth_identity a
          where a.deleted_at is null and (
                a.app_metadata->>'customer_id' = $1
             or ($2::text is not null and $2 <> ''
                 and exists (select 1 from provider_identity p where p.auth_identity_id = a.id and p.deleted_at is null
                              and p.provider = 'emailpass' and lower(p.entity_id) = lower($2))
                 and (coalesce(a.app_metadata->>'customer_id', '') = '' or a.app_metadata->>'customer_id' = $1)))",
    )
    .bind(id)
    .bind(email)
    .fetch_all(&mut *tx)
    .await?;
    if !identities.is_empty() {
        sqlx::query("delete from provider_identity where auth_identity_id = any($1)").bind(&identities).execute(&mut *tx).await?;
        sqlx::query("delete from auth_identity where id = any($1)").bind(&identities).execute(&mut *tx).await?;
    }
    // Metadata se v Meduse slučují a klíč s prázdnou hodnotou `""` se smaže —
    // TS proto pošle každý starý klíč jako `""` a přidá `erased_at`.
    let old_keys: Vec<String> = metadata.and_then(Value::as_object).map(|m| m.keys().cloned().collect()).unwrap_or_default();
    sqlx::query(
        "update customer set email = $2, first_name = null, last_name = null, phone = null, company_name = null,
                metadata = (coalesce(metadata, '{}'::jsonb) - $3::text[]) || $4, updated_at = now() where id = $1",
    )
    .bind(id)
    .bind(erased_email(id))
    .bind(&old_keys)
    .bind(json!({"erased_at": crate::db::iso(ctx.now())}))
    .execute(&mut *tx)
    .await?;
    sqlx::query("update customer set deleted_at = now(), updated_at = now() where id = $1 and deleted_at is null").bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let before = |days: i64| now - Duration::days(days);
    let mut r = [0u64; 10];

    // 1 — provozní deník
    r[0] = sqlx::query("delete from activity_event where created_at < $1").bind(before(LOG_RETENTION_DAYS)).execute(&ctx.db).await?.rows_affected();

    // 2 — poptávky bez zakázky po roce
    let rows = sqlx::query("select idempotency_key, created_at, updated_at, data from notification where idempotency_key like $1 and channel = 'feed'")
        .bind(like(INQUIRY_KEY_PREFIX))
        .fetch_all(&ctx.db)
        .await?;
    let rows: Vec<_> = rows.iter().map(|x| (x.get::<String, _>("idempotency_key"), x.get("created_at"), x.get("updated_at"), x.get("data"))).collect();
    for d in inquiry_digests(&rows, now) {
        r[1] += sqlx::query("delete from notification where idempotency_key like $1 or idempotency_key like $2")
            .bind(format!("{INQUIRY_KEY_PREFIX}{d}%"))
            .bind(format!("commission-inquiry:{d}%"))
            .execute(&ctx.db)
            .await?
            .rows_affected();
    }
    // 2b–2d
    r[2] = sqlx::query("delete from restock_subscription where created_at < $1").bind(before(RESTOCK_RETENTION_DAYS)).execute(&ctx.db).await?.rows_affected();
    r[3] = sqlx::query("delete from review where status in ('zamítnuto', 'archivováno') and updated_at < $1")
        .bind(before(HIDDEN_REVIEW_RETENTION_DAYS))
        .execute(&ctx.db)
        .await?
        .rows_affected();
    r[4] = sqlx::query("delete from consent_record where decided_at < $1").bind(before(CONSENT_RECORD_RETENTION_DAYS)).execute(&ctx.db).await?.rows_affected();
    // 2e — oznámení o odstoupení a nahlášení recenzí
    for p in STATEMENT_KEY_PREFIXES {
        r[5] += sqlx::query("delete from notification where idempotency_key like $1 and created_at < $2")
            .bind(like(p))
            .bind(before(STATEMENT_RETENTION_DAYS))
            .execute(&ctx.db)
            .await?
            .rows_affected();
    }
    // 2f — štítky bez objednávky a e-mail o nich
    r[6] = sqlx::query("delete from shipping_label where created_at < $1").bind(before(SHIPPING_LABEL_RETENTION_DAYS)).execute(&ctx.db).await?.rows_affected();
    sqlx::query("delete from notification where idempotency_key like $1 and created_at < $2")
        .bind(like(SHIPPING_LABEL_KEY_PREFIX))
        .bind(before(SHIPPING_LABEL_RETENTION_DAYS))
        .execute(&ctx.db)
        .await?;

    // 3 — nepoužívané účty
    let accounts: Vec<Account> = sqlx::query(
        r#"select c.id, c.email, c.first_name, c.created_at, c.metadata,
                  (select max(o.created_at) from "order" o where o.customer_id = c.id and o.deleted_at is null) as last_order_at
             from customer c where c.deleted_at is null and c.has_account = true order by c.id"#,
    )
    .fetch_all(&ctx.db)
    .await?
    .iter()
    .map(|x| Account {
        id: x.get("id"),
        email: x.get("email"),
        first_name: x.get("first_name"),
        created_at: x.get("created_at"),
        metadata: x.get("metadata"),
        last_order_at: x.get("last_order_at"),
    })
    .collect();
    let plan = inactive_plan(&accounts, now);
    let by_id = |id: &str| accounts.iter().find(|a| a.id == id);
    // Chyba Medusy (zachovaná, nahlášená): `storefrontBase()` už zemi obsahuje,
    // odkaz tak vede na `/cz/cz/account`.
    let account_link = format!("{}/cz/account", customer_email::storefront_base(ctx));
    let day = now.format("%Y-%m-%d").to_string();
    let (mut notified, mut removed, mut cleared) = (0, 0, 0);

    for id in &plan.clear {
        // `{...metadata bez inactive_notice_at, inactive_notice_at: null}` — sloučení.
        sqlx::query(
            "update customer set metadata = coalesce(metadata, '{}'::jsonb) || '{\"inactive_notice_at\": null}'::jsonb, updated_at = now() where id = $1",
        )
        .bind(id)
        .execute(&ctx.db)
        .await?;
        cleared += 1;
    }
    for id in &plan.notify {
        let Some(a) = by_id(id) else { continue };
        let Some(email) = a.email.clone().filter(|e| !e.is_empty()) else { continue };
        let locale = customer_locale_of(a.metadata.as_ref()).unwrap_or("cs");
        let mut data = Map::new();
        data.insert("customerName".into(), json!(a.first_name.clone().unwrap_or_default()));
        data.insert("deletionDate".into(), json!(email_date(now + Duration::days(ACCOUNT_NOTICE_DAYS), locale)));
        data.insert("accountLink".into(), json!(account_link));
        let sent = customer_email::send_customer_email(
            ctx,
            CustomerEmail {
                template: "account-inactive".into(),
                to: Some(email),
                key: format!("account-inactive:{id}:{day}"),
                data,
                order_id: None,
                locale: Some(locale),
            },
        )
        .await?;
        if sent {
            let mut m = a.metadata.as_ref().and_then(Value::as_object).cloned().unwrap_or_default();
            m.insert("inactive_notice_at".into(), json!(crate::db::iso(now)));
            sqlx::query("update customer set metadata = coalesce(metadata, '{}'::jsonb) || $2, updated_at = now() where id = $1")
                .bind(id)
                .bind(Value::Object(m))
                .execute(&ctx.db)
                .await?;
            notified += 1;
        }
    }
    for id in &plan.remove {
        let a = by_id(id);
        erase_customer_account(ctx, id, a.and_then(|a| a.email.as_deref()), a.and_then(|a| a.metadata.as_ref())).await?;
        removed += 1;
        if let Some(email) = a.and_then(|a| a.email.clone()).filter(|e| !e.is_empty()) {
            let a = a.expect("výš");
            let locale = customer_locale_of(a.metadata.as_ref()).unwrap_or("cs");
            let mut data = Map::new();
            data.insert("customerName".into(), json!(a.first_name.clone().unwrap_or_default()));
            data.insert("email".into(), json!(email));
            data.insert("deletionDate".into(), json!(email_date(now, locale)));
            let _ = customer_email::send_customer_email(
                ctx,
                CustomerEmail {
                    template: "account-deleted".into(),
                    to: Some(email),
                    key: format!("account-deleted:{id}:{day}"),
                    data,
                    order_id: None,
                    locale: Some(locale),
                },
            )
            .await;
        }
    }
    tracing::info!(
        "[lhůty] deník −{}, poptávky −{}, hlídání −{}, recenze −{}, souhlasy −{}, oznámení −{}, štítky −{}, účty: upozorněno {notified}, zrušeno {removed}, vráceno {cleared}",
        r[0], r[1], r[2], r[3], r[4], r[5], r[6]
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn account_plan() {
        let now = at("2026-12-05T03:30:00Z");
        let acc = |id: &str, created: &str, meta: Value| Account {
            id: id.into(),
            email: None,
            first_name: None,
            created_at: Some(at(created)),
            metadata: Some(meta),
            last_order_at: None,
        };
        let rows = vec![
            acc("old", "2023-01-01T00:00:00Z", json!({})),
            acc("seen", "2023-01-01T00:00:00Z", json!({"last_seen_at": "2026-01-01T00:00:00Z"})),
            acc("noticed", "2023-01-01T00:00:00Z", json!({"inactive_notice_at": "2026-10-01T00:00:00Z"})),
            acc("back", "2023-01-01T00:00:00Z", json!({"inactive_notice_at": "2026-11-20T00:00:00Z", "last_seen_at": "2026-11-25T00:00:00Z"})),
            acc("waiting", "2023-01-01T00:00:00Z", json!({"inactive_notice_at": "2026-11-20T00:00:00Z"})),
        ];
        assert_eq!(
            inactive_plan(&rows, now),
            Plan { notify: vec!["old".into()], remove: vec!["noticed".into()], clear: vec!["back".into()] }
        );
        assert_eq!(email_date(at("2027-01-04T12:00:00Z"), "en"), "04/01/2027");
        assert_eq!(email_date(at("2027-01-04T12:00:00Z"), "cs"), "4. 1. 2027");
        assert_eq!(erased_email("cus_01AB!"), "smazany-cus_01AB@eshop.invalid");
    }
}
