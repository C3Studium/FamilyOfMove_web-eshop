//! `request-reviews` (0 10 * * *) — jednou (nikdy připomínka) poprosí o
//! hodnocení, týden (`review_request_days`) po převzetí zásilky
//! (`backend/src/jobs/request-reviews.ts`, pravidla `lib/review-request-rules.ts`,
//! e-mail `lib/review-request.ts`).
//!
//! Převzetí: sledovaná zásilka ČP → `delivered_at`; osobní odběr → vydání;
//! jinak odeslání + 3 dny. Okno 30 dní, nejvýš 50 objednávek na běh. Ne u
//! zrušené objednávky; otevřená reklamace odloží, zamítnutá / zrušená /
//! vyřízená vrácením peněz prosbu zruší. Kdo prosby odmítl (`email_opt_out`),
//! nedostane nic.

use std::collections::HashMap;

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::abandoned_cart::{email_opt_out_url, opted_out_emails};
use crate::provoz::{
    customer_email::{self, CustomerEmail, LocaleSource},
    settings, Ctx,
};

const REVIEW_WINDOW_DAYS: i64 = 30;
const UNTRACKED_DELIVERY_PADDING_DAYS: i64 = 3;
const MAX_PER_RUN: usize = 50;

/// `claimVerdict(claims)` — „send“ | „defer“ | „never“.
pub fn claim_verdict(claims: &[(String, Option<f64>, Option<Value>)]) -> &'static str {
    let mut verdict = "send";
    for (status, refund_amount, refunds) in claims {
        let has_refund = refund_amount.is_some_and(|a| a.is_finite() && a > 0.0) || refunds.as_ref().and_then(Value::as_array).is_some_and(|a| !a.is_empty());
        match status.as_str() {
            "rejected" | "cancelled" => return "never",
            "resolved" if has_refund => return "never",
            "pending" | "approved" | "received" => verdict = "defer",
            _ => {}
        }
    }
    verdict
}

/// `isPersonalPickupOrder` — kód služby `PICKUP`, příznak, nebo poskytovatel/název.
pub fn is_pickup(methods: &[(Option<String>, Option<Value>, Option<String>)]) -> bool {
    methods.iter().any(|(name, data, provider)| {
        let data = data.clone().unwrap_or(json!({}));
        let code = match data.get("service_code") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(o) => o.to_string(),
        };
        if !code.is_empty() && code != "PICKUP" {
            return false;
        }
        if data.get("personal_pickup") == Some(&Value::Bool(true)) || code == "PICKUP" {
            return true;
        }
        let nazev = bez_diakritiky(name.as_deref().unwrap_or(""));
        provider.as_deref().unwrap_or("").contains("pickup") || nazev.contains("osobni") || nazev.contains("odber")
    })
}

/// `normalize("NFD")` bez kombinujících znaků + malá písmena (středoevropská písmena).
pub fn bez_diakritiky(s: &str) -> String {
    const Z: &str = "áàâäãåčćçďéèêëěíìîïľĺłňńñóòôöõőřŕšśťúùûüůűýÿžźżÁÀÂÄÃÅČĆÇĎÉÈÊËĚÍÌÎÏĽĹŁŇŃÑÓÒÔÖÕŐŘŔŠŚŤÚÙÛÜŮŰÝŸŽŹŻ";
    const NA: &str = "aaaaaacccdeeeeeiiiilllnnnoooooorrsstuuuuuuyyzzzAAAAAACCCDEEEEEIIIILLLNNNOOOOOORRSSTUUUUUUYYZZZ";
    let map: Vec<(char, char)> = Z.chars().zip(NA.chars()).collect();
    s.chars().map(|c| map.iter().find(|(a, _)| *a == c).map(|(_, b)| *b).unwrap_or(c)).collect::<String>().to_lowercase()
}

pub fn google_review_url() -> Option<String> {
    let v = |n: &str| std::env::var(n).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    v("GOOGLE_REVIEW_URL").or_else(|| v("GOOGLE_PLACE_ID").map(|p| format!("https://search.google.com/local/writereview?placeid={}", crate::email::encode_uri_component(&p))))
}

/// `reviewRequestKey(orderId)` — vícebalíková objednávka prosí jednou.
pub fn review_request_key(order_id: &str) -> String {
    format!("review-request:{order_id}")
}

/// `reviewRequestOptedOut` — odmítl zákazník prosby odkazem z e-mailu?
pub async fn review_request_opted_out(ctx: &Ctx, email: Option<&str>) -> Result<bool> {
    let normalized = email.unwrap_or("").trim().to_lowercase();
    Ok(!normalized.is_empty() && !opted_out_emails(ctx, &[normalized], "review_request").await?.is_empty())
}

/// `sendReviewRequest(container, order, { key })` — šablona `order-review` (`buildReviewEmailData`).
/// Adresa, která prosby odmítla, se přeskočí (`false`), stejně tak objednávka bez e-mailu.
pub async fn send_review_request(ctx: &Ctx, order_id: &str, key: &str) -> Result<bool> {
    let Some(o) = sqlx::query(
        r#"select o.id, o.email, o.display_id, o.metadata, o.version,
                  c.first_name as c_first, c.last_name as c_last, sa.first_name as s_first, sa.last_name as s_last,
                  sa.country_code as ship_cc, ba.country_code as bill_cc
             from "order" o left join customer c on c.id = o.customer_id and c.deleted_at is null
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await?
    else {
        return Ok(false);
    };
    let id = order_id.to_string();
    let email: Option<String> = o.get("email");
    if review_request_opted_out(ctx, email.as_deref()).await? {
        let disp: Option<i32> = o.get("display_id");
        tracing::info!("[reviews] Objednávka #{}: zákazník prosby o recenzi odmítl — neposílám.", disp.map(|d| d.to_string()).unwrap_or_else(|| id.clone()));
        return Ok(false);
    }
    let version: i32 = o.get("version");
    let locale = customer_email::email_locale_of(&LocaleSource {
        metadata: o.get("metadata"),
        shipping_country: o.get("ship_cc"),
        billing_country: o.get("bill_cc"),
    });
    let items: Vec<Value> = sqlx::query(
        r#"select li.id, li.title, li.product_title, li.thumbnail, li.product_id, li.variant_id, li.metadata, p.handle
             from order_item oi join order_line_item li on li.id = oi.item_id and li.deleted_at is null
             left join product_variant v on v.id = li.variant_id and v.deleted_at is null
             left join product p on p.id = v.product_id and p.deleted_at is null
            where oi.order_id = $1 and oi.version = $2 and oi.deleted_at is null order by li.id"#,
    )
    .bind(&id)
    .bind(version)
    .fetch_all(&ctx.db)
    .await?
    .iter()
    .map(|r| Value::Object(crate::db::row_json(r)))
    .collect();
    let item = items.iter().find(|i| !customer_email::is_service_line(i));
    let handle = item.and_then(|i| i.get("handle")).and_then(Value::as_str).filter(|h| !h.is_empty());
    let base = customer_email::storefront_base(ctx);
    let link = match handle {
        Some(h) if !base.is_empty() => format!("{base}/products/{h}"),
        _ => String::new(),
    };
    let display: Option<i32> = o.get("display_id");
    let mut data = Map::new();
    if locale != "cs" {
        data.insert("locale".into(), json!(locale));
    }
    data.insert(
        "customerName".into(),
        json!(customer_email::customer_name(&[(o.get("c_first"), o.get("c_last")), (o.get("s_first"), o.get("s_last"))])),
    );
    data.insert("orderNumber".into(), json!(format!("#{}", display.map(|d| d.to_string()).unwrap_or_default()).trim().to_string()));
    data.insert("orderLink".into(), json!(customer_email::order_link(ctx, &id)));
    let product_name = if locale == "cs" {
        item.and_then(|i| i.get("product_title").filter(|v| !v.is_null()).or_else(|| i.get("title")).filter(|v| !v.is_null()).cloned())
            .unwrap_or(json!("váš kousek"))
    } else {
        json!(item.map(|i| customer_email::localized_line_title(i, locale)).unwrap_or_default())
    };
    data.insert("productName".into(), product_name);
    data.insert("productImage".into(), item.and_then(|i| i.get("thumbnail")).filter(|v| !v.is_null()).cloned().unwrap_or(json!("")));
    data.insert("productLink".into(), json!(link));
    data.insert("reviewLink".into(), json!(if link.is_empty() { String::new() } else { format!("{link}#hodnoceni") }));
    data.insert("googleReviewLink".into(), json!(google_review_url().unwrap_or_default()));
    data.insert("unsubscribe_url".into(), json!(email_opt_out_url(ctx, email.as_deref(), "review_request")));
    let ok = customer_email::send_customer_email(
        ctx,
        CustomerEmail { template: "order-review".into(), to: email, key: key.to_string(), data, order_id: Some(id.clone()), locale: None },
    )
    .await?;
    Ok(ok)
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    let wait_days = settings::load(&ctx.db).await?.review_request_days;
    let now = ctx.now();
    let latest = now - Duration::days(wait_days);
    let earliest = now - Duration::days(wait_days + REVIEW_WINDOW_DAYS);

    let mut order_ids: Vec<String> = vec![];
    let push = |ids: &mut Vec<String>, id: String| {
        if !ids.contains(&id) {
            ids.push(id)
        }
    };
    let delivered: Vec<Option<String>> = sqlx::query_scalar(
        "select order_id from parcel_tracking where delivered_at >= $1 and delivered_at <= $2 and deleted_at is null order by created_at, id limit 100",
    )
    .bind(earliest)
    .bind(latest)
    .fetch_all(&ctx.db)
    .await?;
    for id in delivered.into_iter().flatten().filter(|s| !s.is_empty()) {
        push(&mut order_ids, id);
    }
    let shipped: Vec<String> = sqlx::query_scalar(
        "select x.order_id from fulfillment f join order_fulfillment x on x.fulfillment_id = f.id and x.deleted_at is null
          where f.deleted_at is null and f.canceled_at is null and f.shipped_at >= $1 and f.shipped_at <= $2 order by f.created_at, f.id",
    )
    .bind(earliest - Duration::days(UNTRACKED_DELIVERY_PADDING_DAYS))
    .bind(latest)
    .fetch_all(&ctx.db)
    .await?;
    for id in shipped {
        push(&mut order_ids, id);
    }
    if order_ids.is_empty() {
        return Ok(());
    }

    let orders = sqlx::query(
        r#"select o.id, o.status::text as status, o.email, o.display_id, o.metadata, o.version,
                  c.first_name as c_first, c.last_name as c_last, sa.first_name as s_first, sa.last_name as s_last,
                  sa.country_code as ship_cc, ba.country_code as bill_cc
             from "order" o left join customer c on c.id = o.customer_id and c.deleted_at is null
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = any($1) and o.deleted_at is null order by o.created_at, o.id"#,
    )
    .bind(&order_ids)
    .fetch_all(&ctx.db)
    .await?;
    let trackings: HashMap<String, Option<DateTime<Utc>>> = sqlx::query(
        "select order_id, delivered_at from parcel_tracking where order_id = any($1) and deleted_at is null order by created_at, id",
    )
    .bind(&order_ids)
    .fetch_all(&ctx.db)
    .await?
    .iter()
    .map(|r| (r.get::<String, _>("order_id"), r.get("delivered_at")))
    .collect();
    let mut claims: HashMap<String, Vec<(String, Option<f64>, Option<Value>)>> = HashMap::new();
    for r in sqlx::query("select order_id, status, refund_amount::float8 as refund_amount, refunds from return_request where order_id = any($1) and deleted_at is null")
        .bind(&order_ids)
        .fetch_all(&ctx.db)
        .await?
    {
        claims.entry(r.get("order_id")).or_default().push((r.get::<Option<String>, _>("status").unwrap_or_default(), r.get("refund_amount"), r.get("refunds")));
    }
    let emails: Vec<String> = orders.iter().filter_map(|o| o.get::<Option<String>, _>("email")).collect();
    let refused = opted_out_emails(ctx, &emails, "review_request").await?;

    let (mut sent, mut deferred, mut opted) = (0, 0, 0);
    for o in orders.iter().take(MAX_PER_RUN) {
        let id: String = o.get("id");
        if o.get::<String, _>("status") == "canceled" {
            continue;
        }
        let version: i32 = o.get("version");
        let methods: Vec<(Option<String>, Option<Value>, Option<String>)> = sqlx::query(
            "select sm.name, sm.data, so.provider_id from order_shipping os
               join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
               left join shipping_option so on so.id = sm.shipping_option_id
              where os.order_id = $1 and os.version = $2 and os.deleted_at is null",
        )
        .bind(&id)
        .bind(version)
        .fetch_all(&ctx.db)
        .await?
        .iter()
        .map(|r| (r.get("name"), r.get("data"), r.get("provider_id")))
        .collect();
        let latest_shipped: Option<DateTime<Utc>> = sqlx::query_scalar(
            "select max(f.shipped_at) from fulfillment f join order_fulfillment x on x.fulfillment_id = f.id and x.deleted_at is null
              where x.order_id = $1 and f.deleted_at is null and f.canceled_at is null",
        )
        .bind(&id)
        .fetch_one(&ctx.db)
        .await?;
        // `receivedAtFor`
        let received = match trackings.get(&id) {
            Some(delivered) => *delivered,
            None => latest_shipped.map(|s| if is_pickup(&methods) { s } else { s + Duration::days(UNTRACKED_DELIVERY_PADDING_DAYS) }),
        };
        let Some(received) = received else { continue };
        let due = received + Duration::days(wait_days);
        if now < due || now > due + Duration::days(REVIEW_WINDOW_DAYS) {
            continue;
        }
        match claim_verdict(claims.get(&id).map(|v| v.as_slice()).unwrap_or(&[])) {
            "defer" => {
                deferred += 1;
                continue;
            }
            "never" => continue,
            _ => {}
        }
        let email: Option<String> = o.get("email");
        let normalized = email.as_deref().unwrap_or("").trim().to_lowercase();
        if !normalized.is_empty() && refused.contains(&normalized) {
            opted += 1;
            continue;
        }
        // `sendReviewRequest` — opt-out se hlídá i tady (ruční odeslání).
        let ok = send_review_request(ctx, &id, &review_request_key(&id)).await?;
        if ok {
            sent += 1;
        }
    }
    if sent > 0 || deferred > 0 || opted > 0 {
        tracing::info!("[reviews] Odesláno {sent} proseb o recenzi, odloženo {deferred}, odmítnuto {opted}.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules() {
        let c = |s: &str, a: Option<f64>, r: Option<Value>| (s.to_string(), a, r);
        assert_eq!(claim_verdict(&[]), "send");
        assert_eq!(claim_verdict(&[c("pending", None, None)]), "defer");
        assert_eq!(claim_verdict(&[c("pending", None, None), c("rejected", None, None)]), "never");
        assert_eq!(claim_verdict(&[c("resolved", Some(0.0), Some(json!([])))]), "send");
        assert_eq!(claim_verdict(&[c("resolved", None, Some(json!([{"amount": 1}])))]), "never");
        assert!(is_pickup(&[(Some("Osobní odběr".into()), None, None)]));
        assert!(!is_pickup(&[(Some("Osobní odběr".into()), Some(json!({"service_code": "DR"})), None)]));
        assert!(is_pickup(&[(None, None, Some("pp_pickup".into()))]));
    }
}
