//! Společné kusy smiřovacích jobů plateb: stav u ComGate
//! (`lib/payment-provider-status.ts`), zaúčtování zaplacené relace a e-mail
//! „Platba neprošla“ (`lib/payment-failure.ts`).
//!
//! **Zaúčtování.** TS volá `processPaymentWorkflow` (dokončí košík, zachytí
//! platbu, vydá `payment.captured`). V Rustu totéž dělá pokladna
//! (`checkout::webhook::capture_verified`) — stejná cesta jako oznámení ComGate.

use anyhow::{anyhow, bail, Result};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    integrations::comgate,
    provoz::{
        customer_email::{self, CustomerEmail, LocaleSource},
        Ctx,
    },
};

/// `paymentStatusFromProvider` pro ComGate: (stav Medusy, `data` od poskytovatele).
pub async fn comgate_status(ctx: &Ctx, provider_id: &str, session_data: &Value) -> Result<(String, Map<String, Value>)> {
    let id = format!("pp_{provider_id}");
    let id = id.strip_prefix("pp_pp_").map(|r| format!("pp_{r}")).unwrap_or(id);
    if id != "pp_comgate_comgate" {
        bail!("Poskytovatel {id} v Rustu není");
    }
    let cfg = ctx.env.comgate.as_ref().ok_or_else(|| anyhow!("Comgate credentials are not configured"))?;
    let (status, details) = comgate::Client { http: &ctx.http, cfg }.payment_status(session_data).await?;
    Ok((status, details.raw))
}

/// Zaúčtuje zaplacenou relaci ComGate v Rustu (`checkout::webhook::capture_verified` —
/// ověření u brány, kontrola částky proti relaci, `processPaymentWorkflow`, odběratelé).
/// Meduse jde jen platba úpravy objednávky a doplatek kurzu (`webhook::medusa_owned`).
pub async fn capture_via_verified_notification(ctx: &Ctx, session_data: &Value) -> Result<()> {
    let trans_id = comgate::transaction_id(session_data).ok_or_else(|| anyhow!("Comgate transaction ID is required"))?;
    let by_data = ["session_id", "refId"].iter().find_map(|k| session_data.get(*k).and_then(Value::as_str).filter(|v| v.starts_with("payses_")).map(str::to_string));
    let session_id = match by_data {
        Some(s) => Some(s),
        None => sqlx::query_scalar::<_, String>("select id from payment_session where data->>'transId' = $1 and deleted_at is null limit 1")
            .bind(&trans_id)
            .fetch_optional(&ctx.db)
            .await?,
    };
    let Some(session_id) = session_id else { bail!("Relace k transakci {trans_id} nenalezena") };
    match crate::checkout::webhook::capture_verified(ctx, &session_id).await {
        Ok(true) => Ok(()),
        Ok(false) => bail!("ComGate transakci {trans_id} nepotvrdil jako zaplacenou relaci {session_id}"),
        Err(e) => bail!("Zaúčtování relace {session_id} selhalo: {e}"),
    }
}

pub const FAILED_PAYMENT_GRACE_MIN: i64 = 20;
pub const FAILED_PAYMENT_MAX_AGE_H: i64 = 24;

/// `failedPaymentEmailDue(since, now)`: 20 min až 24 h od vzniku a ne před
/// zapnutím e-mailů (14. 10. 2026 18:30 UTC).
pub fn failed_payment_email_due(since: DateTime<Utc>, now: DateTime<Utc>) -> bool {
    let from = DateTime::parse_from_rfc3339("2026-10-14T18:30:00Z").map(|d| d.with_timezone(&Utc)).unwrap_or(since);
    if since < from {
        return false;
    }
    let age = now - since;
    age >= Duration::minutes(FAILED_PAYMENT_GRACE_MIN) && age <= Duration::hours(FAILED_PAYMENT_MAX_AGE_H)
}

/// `duvodCesky(kod)`.
pub fn duvod_cesky(kod: Option<&Value>) -> Option<&'static str> {
    let k = match kod {
        Some(Value::String(s)) => s.trim().to_uppercase(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string().to_uppercase(),
    };
    Some(match k.as_str() {
        "NO_FUNDS" => "na účtu nebyl dostatek prostředků",
        "LIMIT_EXCEEDED" => "byl překročen limit karty",
        "REJECTED_BY_BANK" => "platbu zamítla banka",
        "INVALID_CARDNO_EXPIRY" => "chybně zadané číslo karty nebo platnost",
        "INVALID_CVC" => "chybně zadaný CVC kód",
        "CUSTOMER_TIMEOUT" => "vypršel časový limit platby",
        "ACS_TIMEOUT" => "vypršel časový limit ověření",
        _ => return None,
    })
}

/// `failureReasonIn(reason, locale)` — e-maily jsou `cs`/`en`.
pub fn failure_reason_in(reason: Option<&str>, locale: &str) -> Option<String> {
    let t = reason.map(str::trim).filter(|t| !t.is_empty())?;
    if locale == "cs" {
        return Some(t.to_string());
    }
    let en = match t {
        "na účtu nebyl dostatek prostředků" => "there weren't enough funds in the account",
        "byl překročen limit karty" => "the card limit was exceeded",
        "platbu zamítla banka" => "the bank declined the payment",
        "chybně zadané číslo karty nebo platnost" => "the card number or expiry date was entered incorrectly",
        "chybně zadaný CVC kód" => "the CVC code was entered incorrectly",
        "vypršel časový limit platby" => "the time limit for the payment ran out",
        "vypršel časový limit ověření" => "the time limit for verification ran out",
        "Platba byla zrušena" => "The payment was cancelled",
        "Platbu se nepodařilo dokončit" => "The payment couldn't be completed",
        "Platnost platebního odkazu vypršela" => "The payment link has expired",
        other => other,
    };
    Some(en.to_string())
}

/// Relace platby, jak ji jobs čtou (`query.graph payment_session`).
#[derive(Clone, Debug)]
pub struct Session {
    pub id: String,
    pub provider_id: String,
    pub amount: f64,
    pub data: Value,
    pub created_at: DateTime<Utc>,
    pub payment_collection_id: Option<String>,
}

fn name_pair(r: &sqlx::postgres::PgRow, first: &str, last: &str) -> (Option<String>, Option<String>) {
    (r.get(first), r.get(last))
}

/// Položky košíku/objednávky pro `paidFor` (`polozkyProEmail`): `items.*`
/// + `items.product.metadata`. Medusa u `items.*` nepočítá `total`, takže
/// částka řádku je 0 — stejně jako v TS.
async fn items_for_email(ctx: &Ctx, cart_id: Option<&str>, order_id: Option<&str>, currency: Option<&str>, locale: &str) -> Vec<Value> {
    let rows = if let Some(cid) = cart_id {
        sqlx::query(
            "select li.*, p.metadata as product_metadata from cart_line_item li left join product p on p.id = li.product_id
              where li.cart_id = $1 and li.deleted_at is null order by li.created_at",
        )
        .bind(cid)
        .fetch_all(&ctx.db)
        .await
    } else {
        sqlx::query(
            r#"select li.*, oi.quantity, oi.raw_quantity, p.metadata as product_metadata
                 from order_item oi join order_line_item li on li.id = oi.item_id
                 join "order" o on o.id = oi.order_id and oi.version = o.version
                 left join product p on p.id = li.product_id
                where oi.order_id = $1 and oi.deleted_at is null and li.deleted_at is null order by li.created_at"#,
        )
        .bind(order_id.unwrap_or(""))
        .fetch_all(&ctx.db)
        .await
    };
    let Ok(rows) = rows else { return vec![] };
    let items: Vec<Value> = rows.iter().map(|r| Value::Object(crate::db::row_json(r))).collect();
    customer_email::email_line_items(&items, currency, locale)
}

/// `emailFailedCheckoutPayment(container, session, reason)` → zařazeno?
pub async fn email_failed_checkout_payment(ctx: &Ctx, s: &Session, reason: Option<&str>) -> Result<bool> {
    if s.data.get("production_payment_request_id").is_some_and(|v| !v.is_null() && v != &json!("") && v != &json!(false) && v != &json!(0)) {
        return Ok(false);
    }
    let Some(pc_id) = s.payment_collection_id.as_deref() else { return Ok(false) };
    let pc = sqlx::query("select id, status, currency_code from payment_collection where id = $1 and deleted_at is null")
        .bind(pc_id)
        .fetch_optional(&ctx.db)
        .await?;
    let Some(pc) = pc else { return Ok(false) };
    let status: String = pc.get("status");
    if ["authorized", "partially_authorized", "completed"].contains(&status.as_str()) {
        return Ok(false);
    }
    let currency: String = pc.get("currency_code");

    let order = sqlx::query(
        r#"select o.id, o.display_id, o.email, o.status::text as status, o.metadata,
                  sa.country_code as ship_cc, ba.country_code as bill_cc,
                  c.first_name as c_first, c.last_name as c_last,
                  sa.first_name as s_first, sa.last_name as s_last, ba.first_name as b_first, ba.last_name as b_last
             from order_payment_collection opc join "order" o on o.id = opc.order_id and o.deleted_at is null
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
             left join customer c on c.id = o.customer_id and c.deleted_at is null
            where opc.payment_collection_id = $1 and opc.deleted_at is null limit 1"#,
    )
    .bind(pc_id)
    .fetch_optional(&ctx.db)
    .await?;
    let cart = sqlx::query(
        r#"select ca.id, ca.email, ca.completed_at, ca.metadata,
                  sa.country_code as ship_cc, ba.country_code as bill_cc,
                  c.first_name as c_first, c.last_name as c_last,
                  sa.first_name as s_first, sa.last_name as s_last, ba.first_name as b_first, ba.last_name as b_last
             from cart_payment_collection cpc join cart ca on ca.id = cpc.cart_id and ca.deleted_at is null
             left join cart_address sa on sa.id = ca.shipping_address_id
             left join cart_address ba on ba.id = ca.billing_address_id
             left join customer c on c.id = ca.customer_id and c.deleted_at is null
            where cpc.payment_collection_id = $1 and cpc.deleted_at is null limit 1"#,
    )
    .bind(pc_id)
    .fetch_optional(&ctx.db)
    .await?;

    let src_row = order.as_ref().or(cart.as_ref());
    let locale = match src_row {
        Some(r) => customer_email::email_locale_of(&LocaleSource {
            metadata: r.get("metadata"),
            shipping_country: r.get("ship_cc"),
            billing_country: r.get("bill_cc"),
        }),
        None => "cs",
    };
    let payment_amount = customer_email::format_money(s.amount, Some(&currency), locale);
    let failure = failure_reason_in(reason, locale);

    if let Some(o) = &order {
        let ostatus: String = o.get("status");
        if ostatus == "canceled" {
            return Ok(false);
        }
        let oid: String = o.get("id");
        let display: Option<i32> = o.get("display_id");
        let mut data = Map::new();
        data.insert(
            "customerName".into(),
            json!(customer_email::customer_name(&[name_pair(o, "c_first", "c_last"), name_pair(o, "s_first", "s_last"), name_pair(o, "b_first", "b_last")])),
        );
        data.insert("orderNumber".into(), json!(format!("#{}", display.map(|d| d.to_string()).unwrap_or_default()).trim().to_string()));
        data.insert("paymentAmount".into(), json!(payment_amount));
        data.insert("paidFor".into(), json!(items_for_email(ctx, None, Some(&oid), Some(&currency), locale).await));
        if let Some(f) = failure {
            data.insert("failureReason".into(), json!(f));
        }
        data.insert("retryLink".into(), json!(customer_email::order_link(ctx, &oid)));
        return customer_email::send_customer_email(
            ctx,
            CustomerEmail {
                template: "payment-failed".into(),
                to: o.get("email"),
                key: format!("payfail:{}", s.id),
                data,
                order_id: Some(oid),
                locale: Some(locale),
            },
        )
        .await;
    }

    if let Some(c) = &cart {
        let completed: Option<DateTime<Utc>> = c.get("completed_at");
        if completed.is_some() {
            return Ok(false);
        }
        let cid: String = c.get("id");
        let recover = customer_email::cart_recover_link(ctx, &cid);
        let mut data = Map::new();
        data.insert("checkout".into(), json!(true));
        data.insert(
            "customerName".into(),
            json!(customer_email::customer_name(&[name_pair(c, "c_first", "c_last"), name_pair(c, "s_first", "s_last"), name_pair(c, "b_first", "b_last")])),
        );
        data.insert("paymentAmount".into(), json!(payment_amount));
        data.insert("paidFor".into(), json!(items_for_email(ctx, Some(&cid), None, Some(&currency), locale).await));
        if let Some(f) = failure {
            data.insert("failureReason".into(), json!(f));
        }
        data.insert("retryLink".into(), json!(if recover.is_empty() { String::new() } else { format!("{recover}?step=payment") }));
        return customer_email::send_customer_email(
            ctx,
            CustomerEmail { template: "payment-failed".into(), to: c.get("email"), key: format!("payfail:{}", s.id), data, order_id: None, locale: Some(locale) },
        )
        .await;
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn email_window() {
        let t = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc);
        let now = t("2026-12-05T12:00:00Z");
        assert!(!failed_payment_email_due(t("2026-12-05T11:50:00Z"), now));
        assert!(failed_payment_email_due(t("2026-12-05T11:40:00Z"), now));
        assert!(failed_payment_email_due(t("2026-12-04T12:00:00Z"), now));
        assert!(!failed_payment_email_due(t("2026-12-04T11:59:59Z"), now));
        assert!(!failed_payment_email_due(t("2026-10-14T18:00:00Z"), t("2026-10-14T19:00:00Z")));
        assert_eq!(duvod_cesky(Some(&json!(" no_funds "))), Some("na účtu nebyl dostatek prostředků"));
        assert_eq!(duvod_cesky(Some(&json!("NOT_SPECIFIED"))), None);
        assert_eq!(failure_reason_in(Some("platbu zamítla banka"), "en").as_deref(), Some("the bank declined the payment"));
    }
}
