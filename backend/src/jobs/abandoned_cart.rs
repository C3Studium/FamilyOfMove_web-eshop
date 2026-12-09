//! `abandoned-cart-notification` (0 0 * * *) — připomenutí opuštěného košíku.
//! Přepis `backend/src/jobs/send-abandoned-cart-notification.ts`, workflow
//! `send-abandoned-carts` a kroku `send-abandoned-notifications`.
//!
//! - Vypnuté, dokud není `ABANDONED_CART_EMAILS=1` (sdílený denní strop Resendu).
//! - Košík: starší než den, s e-mailem, nedokončený, s položkami, bez razítka
//!   `metadata.abandoned_notification` a bez `metadata.preview` (ukázka z adminu).
//! - Kdo připomenutí odmítl (`email_opt_out`, druh `abandoned_cart`), dostane
//!   razítko bez e-mailu.
//! - Posílá se ve vlnách po 8 s pauzou 1,1 s (limit Resendu 10/s). Přechodná
//!   chyba (429, timeout…) = košík bez razítka, zkusí se zítra; trvalá = razítko.
//! - Názvy v cizím jazyce: jen uložený `metadata.title_<jazyk>` — Google
//!   překlad (`translateTitles`) Rust zatím nemá, bez něj zůstává český název.

use std::time::Duration as StdDuration;

use anyhow::Result;
use chrono::Duration;
use hmac::{Hmac, Mac};
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::Sha256;
use sqlx::Row;

use crate::provoz::{
    customer_email::{self, LocaleSource},
    notify::{self, NewNotification},
    Ctx,
};

pub const VLNA: usize = 8;
const PAUZA: StdDuration = StdDuration::from_millis(1_100);

/// `jePrechodna(chyba)`.
pub fn je_prechodna(chyba: &str) -> bool {
    Regex::new(r"(?i)rate_limit_exceeded|429|ETIMEDOUT|ECONNRESET|ENOTFOUND|socket hang up|fetch failed|timed out|neodpovídá")
        .expect("regex")
        .is_match(chyba)
}

/// `signToken(purpose, email)` z `lib/newsletter-link.ts`: HMAC-SHA256 hex, 32 znaků.
pub fn sign_token(secret: &str, purpose: &str, email: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC");
    mac.update(format!("{purpose}:{}", email.trim().to_lowercase()).as_bytes());
    mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect::<String>()[..32].to_string()
}

/// `emailOptOutUrl(email, kind)`.
pub fn email_opt_out_url(ctx: &Ctx, email: Option<&str>, kind: &str) -> Option<String> {
    let base = ctx.env.backend_public_url.trim_end_matches('/');
    let normalized = email.unwrap_or("").trim().to_lowercase();
    if base.is_empty() || normalized.is_empty() {
        return None;
    }
    let token = sign_token(&ctx.cfg.jwt_secret, &format!("email-optout:{kind}"), &normalized);
    Some(format!("{base}/email-optout?email={}&kind={kind}&token={token}", crate::email::encode_uri_component(&normalized)))
}

/// `optedOutEmails(store, emails, kind)` → normalizované adresy, které druh odmítly.
pub async fn opted_out_emails(ctx: &Ctx, emails: &[String], kind: &str) -> Result<Vec<String>> {
    let mut normalized: Vec<String> = emails.iter().map(|e| e.trim().to_lowercase()).filter(|e| !e.is_empty()).collect();
    normalized.sort();
    normalized.dedup();
    if normalized.is_empty() {
        return Ok(vec![]);
    }
    let rows: Vec<String> =
        sqlx::query_scalar("select email from email_opt_out where email = any($1) and kind = $2 and deleted_at is null")
            .bind(&normalized)
            .bind(kind)
            .fetch_all(&ctx.db)
            .await?;
    Ok(rows.into_iter().map(|e| e.trim().to_lowercase()).collect())
}

struct Cart {
    id: String,
    email: String,
    currency_code: String,
    metadata: Map<String, Value>,
    /// `cart.customer?.first_name || cart.shipping_address?.first_name`:
    /// `None` = undefined (klíč v JSON chybí), `Some(Null)` = null.
    first_name: Option<Value>,
    last_name: Option<Value>,
    locale: &'static str,
    items: Vec<Value>,
}

async fn load_page(ctx: &Ctx, before: chrono::DateTime<chrono::Utc>, offset: i64, limit: i64) -> Result<(Vec<Cart>, i64)> {
    let total: i64 = sqlx::query_scalar(
        "select count(*) from cart where updated_at < $1 and email is not null and completed_at is null and deleted_at is null",
    )
    .bind(before)
    .fetch_one(&ctx.db)
    .await?;
    let rows = sqlx::query(
        r#"select ca.id, ca.email, ca.currency_code, ca.metadata,
                  c.first_name as c_first, c.last_name as c_last,
                  sa.id as s_id, sa.first_name as s_first, sa.last_name as s_last, sa.country_code as ship_cc, ba.country_code as bill_cc
             from cart ca
             left join customer c on c.id = ca.customer_id and c.deleted_at is null
             left join cart_address sa on sa.id = ca.shipping_address_id and sa.deleted_at is null
             left join cart_address ba on ba.id = ca.billing_address_id and ba.deleted_at is null
            where ca.updated_at < $1 and ca.email is not null and ca.completed_at is null and ca.deleted_at is null
            order by ca.id offset $2 limit $3"#,
    )
    .bind(before)
    .bind(offset)
    .bind(limit)
    .fetch_all(&ctx.db)
    .await?;
    let mut carts = vec![];
    for r in rows {
        let id: String = r.get("id");
        let items: Vec<Value> = sqlx::query("select * from cart_line_item where cart_id = $1 and deleted_at is null order by created_at")
            .bind(&id)
            .fetch_all(&ctx.db)
            .await?
            .iter()
            .map(|r| Value::Object(crate::db::row_json(r)))
            .collect();
        let metadata: Option<Value> = r.get("metadata");
        let locale = customer_email::email_locale_of(&LocaleSource {
            metadata: metadata.clone(),
            shipping_country: r.get("ship_cc"),
            billing_country: r.get("bill_cc"),
        });
        // JS `a || b`: prázdné a → b tak, jak je (null u adresy bez jména, undefined bez adresy).
        let has_address = r.get::<Option<String>, _>("s_id").is_some();
        let pick = |a: Option<String>, b: Option<String>| match a.filter(|s| !s.is_empty()) {
            Some(a) => Some(json!(a)),
            None if has_address => Some(b.map(Value::String).unwrap_or(Value::Null)),
            None => None,
        };
        carts.push(Cart {
            id,
            email: r.get("email"),
            currency_code: r.get("currency_code"),
            metadata: metadata.and_then(|m| m.as_object().cloned()).unwrap_or_default(),
            first_name: pick(r.get("c_first"), r.get("s_first")),
            last_name: pick(r.get("c_last"), r.get("s_last")),
            locale,
            items,
        });
    }
    Ok((carts, total))
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        _ => true,
    }
}

fn zprava(ctx: &Ctx, cart: &Cart) -> NewNotification {
    let mut customer = Map::new();
    if let Some(f) = &cart.first_name {
        customer.insert("first_name".into(), f.clone());
    }
    if let Some(l) = &cart.last_name {
        customer.insert("last_name".into(), l.clone());
    }
    let items: Vec<Value> = cart
        .items
        .iter()
        .map(|item| {
            let mut it = item.clone();
            it["product_title"] = item.get("title").cloned().unwrap_or(Value::Null);
            json!({
                "product_title": customer_email::localized_line_title(&it, cart.locale),
                "quantity": item.get("quantity").cloned().unwrap_or(Value::Null),
                "unit_price": item.get("unit_price").cloned().unwrap_or(Value::Null),
                "thumbnail": item.get("thumbnail").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    let mut data = Map::new();
    data.insert("customer".into(), Value::Object(customer));
    data.insert("cart_id".into(), json!(cart.id));
    data.insert("currency_code".into(), json!(cart.currency_code));
    data.insert("items".into(), Value::Array(items));
    data.insert("unsubscribe_url".into(), json!(email_opt_out_url(ctx, Some(&cart.email), "abandoned_cart")));
    if cart.locale != "cs" {
        data.insert("locale".into(), json!(cart.locale));
    }
    NewNotification {
        to: cart.email.clone(),
        channel: "email".into(),
        template: "abandoned-cart".into(),
        data: Value::Object(data),
        idempotency_key: Some(format!("abandoned-cart:{}", cart.id)),
        ..Default::default()
    }
}

/// Krok `send-abandoned-notifications` + razítko vyřízeným (`updateCartsStep`).
async fn send_page(ctx: &Ctx, carts: Vec<Cart>) -> Result<usize> {
    let emails: Vec<String> = carts.iter().map(|c| c.email.clone()).collect();
    let odmitnute = opted_out_emails(ctx, &emails, "abandoned_cart").await?;
    let (odmitnute_kosiky, k_odeslani): (Vec<&Cart>, Vec<&Cart>) =
        carts.iter().partition(|c| odmitnute.contains(&c.email.trim().to_lowercase()));
    let mut vyrizene: Vec<String> = odmitnute_kosiky.iter().map(|c| c.id.clone()).collect();
    let mut k_zopakovani = 0usize;
    if !odmitnute_kosiky.is_empty() {
        tracing::info!("[abandoned-cart] {} košíků přeskočeno — adresa připomenutí odmítla.", odmitnute_kosiky.len());
    }
    for (i, vlna) in k_odeslani.chunks(VLNA).enumerate() {
        let vysledky = futures_join(ctx, vlna).await;
        for (cart, r) in vlna.iter().zip(vysledky) {
            match r {
                Ok(()) => vyrizene.push(cart.id.clone()),
                Err(e) => {
                    let detail = e.to_string();
                    if je_prechodna(&detail) {
                        k_zopakovani += 1;
                        tracing::warn!("[abandoned-cart] {}: přechodná chyba, zkusí se zítra znovu — {detail}", cart.email);
                    } else {
                        vyrizene.push(cart.id.clone());
                        tracing::error!("[abandoned-cart] {}: trvale se nepodařilo odeslat, košík se už upomínat nebude — {detail}", cart.email);
                    }
                }
            }
        }
        if (i + 1) * VLNA < k_odeslani.len() && ctx.clock.is_none() {
            tokio::time::sleep(PAUZA).await;
        }
    }
    tracing::info!("[abandoned-cart] hotovo: {} vyřízeno, {k_zopakovani} k zopakování zítra.", vyrizene.len());

    let stamp = crate::db::iso(ctx.now());
    for cart in carts.iter().filter(|c| vyrizene.contains(&c.id)) {
        let mut meta = cart.metadata.clone();
        meta.insert("abandoned_notification".into(), json!(stamp));
        sqlx::query("update cart set metadata = $2, updated_at = now() where id = $1")
            .bind(&cart.id)
            .bind(Value::Object(meta))
            .execute(&ctx.db)
            .await?;
    }
    Ok(k_odeslani.len() + odmitnute_kosiky.len())
}

/// Vlna souběžně (`Promise.all`).
async fn futures_join(ctx: &Ctx, vlna: &[&Cart]) -> Vec<Result<()>> {
    let mut set = tokio::task::JoinSet::new();
    for (idx, cart) in vlna.iter().enumerate() {
        let ctx = ctx.clone();
        let n = zprava(&ctx, cart);
        set.spawn(async move { (idx, notify::create_notifications(&ctx, vec![n]).await.map(|_| ())) });
    }
    let mut out: Vec<Option<Result<()>>> = (0..vlna.len()).map(|_| None).collect();
    while let Some(r) = set.join_next().await {
        match r {
            Ok((i, res)) => out[i] = Some(res),
            Err(e) => tracing::error!("[abandoned-cart] úloha vlny spadla: {e}"),
        }
    }
    out.into_iter().map(|r| r.unwrap_or_else(|| Err(anyhow::anyhow!("úloha vlny spadla")))).collect()
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    if !ctx.env.abandoned_cart_emails {
        return Ok(());
    }
    let one_day_ago = ctx.now() - Duration::days(1);
    let limit = 100;
    let mut offset = 0;
    let mut count = 0usize;
    loop {
        let (carts, total) = load_page(ctx, one_day_ago, offset, limit).await?;
        let s_polozkami: Vec<Cart> = carts
            .into_iter()
            .filter(|c| !c.items.is_empty() && !truthy(c.metadata.get("abandoned_notification")) && !truthy(c.metadata.get("preview")))
            .collect();
        if !s_polozkami.is_empty() {
            let n = s_polozkami.len();
            match send_page(ctx, s_polozkami).await {
                Ok(_) => count += n,
                Err(e) => tracing::error!("Failed to send abandoned cart notification: {e}"),
            }
        }
        offset += limit;
        if offset >= total {
            break;
        }
    }
    tracing::info!("Sent {count} abandoned cart notifications");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        integrations::mock::Reply,
        jobs::testkit::{self, Kit},
    };

    #[test]
    fn token_like_newsletter_link() {
        // node: createHmac("sha256","supersecret").update("email-optout:abandoned_cart:jana@example.test").digest("hex").slice(0,32)
        assert_eq!(sign_token("supersecret", "email-optout:abandoned_cart", " Jana@Example.test ").len(), 32);
        assert!(je_prechodna("Resend: rate_limit_exceeded"));
        assert!(!je_prechodna("Unknown template"));
    }

    #[tokio::test]
    async fn reminds_once_skips_opted_out_and_preview() {
        let kit = Kit::start(&[]).await;
        let mut ctx = kit.ctx_at("2026-12-05T00:00:00Z");
        ctx.env.abandoned_cart_emails = true;
        testkit::exec(
            &ctx,
            r#"
            insert into customer (id, email, first_name, last_name, has_account) values ('cus_1', 'petr@example.test', 'Petr', 'Novák', true);
            insert into cart_address (id, first_name, last_name, country_code) values ('caaddr_de', 'Hans', 'Muster', 'de');
            insert into cart (id, email, currency_code, customer_id, shipping_address_id, metadata, updated_at) values
              ('cart_a', 'petr@example.test', 'czk', 'cus_1', null, '{"x":1}', '2026-12-03T10:00:00Z'),
              ('cart_b', 'Hans@Example.test', 'eur', null, 'caaddr_de', null, '2026-12-03T10:00:00Z'),
              ('cart_optout', 'nechci@example.test', 'czk', null, null, null, '2026-12-03T10:00:00Z'),
              ('cart_preview', 'admin@example.test', 'czk', null, null, '{"preview":true}', '2026-12-03T10:00:00Z'),
              ('cart_fresh', 'fresh@example.test', 'czk', null, null, null, '2026-12-04T12:00:00Z'),
              ('cart_empty', 'empty@example.test', 'czk', null, null, null, '2026-12-03T10:00:00Z'),
              ('cart_done', 'done@example.test', 'czk', null, null, '{"abandoned_notification":"2026-12-01T00:00:00.000Z"}', '2026-12-03T10:00:00Z');
            insert into cart_line_item (id, cart_id, title, quantity, unit_price, raw_unit_price, thumbnail, metadata) values
              ('li_a', 'cart_a', 'Hrnek', 1, 450, '{"value":"450"}', 'https://img.test/a.jpg', null),
              ('li_b', 'cart_b', 'Mísa', 2, 20.5, '{"value":"20.5"}', null, '{"title_en":"Bowl"}'),
              ('li_o', 'cart_optout', 'Talíř', 1, 300, '{"value":"300"}', null, null),
              ('li_p', 'cart_preview', 'Talíř', 1, 300, '{"value":"300"}', null, null),
              ('li_f', 'cart_fresh', 'Talíř', 1, 300, '{"value":"300"}', null, null),
              ('li_d', 'cart_done', 'Talíř', 1, 300, '{"value":"300"}', null, null);
            insert into email_opt_out (id, email, kind) values ('eoo_1', 'nechci@example.test', 'abandoned_cart');
            "#,
        )
        .await;
        run(&ctx).await.unwrap();
        let mut mails = kit.emails();
        mails.sort_by_key(|m| m["to"].as_str().unwrap().to_string());
        assert_eq!(mails.len(), 2);
        let token_b = sign_token("s", "email-optout:abandoned_cart", "hans@example.test");
        assert_eq!(
            mails[0],
            json!({"template": "abandoned-cart", "to": "Hans@Example.test", "idempotency_key": mails[0]["idempotency_key"], "legal_facts": null,
                   "data": {"customer": {"first_name": "Hans", "last_name": "Muster"}, "cart_id": "cart_b", "currency_code": "eur",
                            "items": [{"product_title": "Bowl", "quantity": 2, "unit_price": 20.5, "thumbnail": null}],
                            "unsubscribe_url": format!("https://admin.obchod.test/email-optout?email=hans%40example.test&kind=abandoned_cart&token={token_b}"),
                            "locale": "en"}})
        );
        assert_eq!(mails[1]["data"]["customer"], json!({"first_name": "Petr", "last_name": "Novák"}));
        assert_eq!(mails[1]["data"]["items"][0]["product_title"], "Hrnek");

        let stamps = testkit::rows(&ctx, "select id, metadata from cart where metadata ? 'abandoned_notification' order by id").await;
        let ids: Vec<&str> = stamps.iter().map(|r| r["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["cart_a", "cart_b", "cart_done", "cart_optout"]);
        assert_eq!(stamps[0]["metadata"], json!({"x": 1, "abandoned_notification": "2026-12-05T00:00:00.000Z"}));

        // Vypnuto = nic.
        let kit_calls = kit.emails().len();
        ctx.env.abandoned_cart_emails = false;
        run(&ctx).await.unwrap();
        assert_eq!(kit.emails().len(), kit_calls);
    }

    #[tokio::test]
    async fn transient_failure_is_retried_tomorrow() {
        // Obchod odmítá: 429 rate limit → přechodné → bez razítka; 400 → trvalé → razítko.
        let kit = Kit::start_with_email(Reply::json("POST /api/internal/email/send", 429, json!({"message": "rate_limit_exceeded"})), &[]).await;
        let mut ctx = kit.ctx_at("2026-12-05T00:00:00Z");
        ctx.env.abandoned_cart_emails = true;
        testkit::exec(
            &ctx,
            r#"insert into cart (id, email, currency_code, updated_at) values ('cart_t', 't@example.test', 'czk', '2026-12-03T10:00:00Z');
               insert into cart_line_item (id, cart_id, title, quantity, unit_price, raw_unit_price) values ('li_t', 'cart_t', 'Hrnek', 1, 450, '{}');"#,
        )
        .await;
        run(&ctx).await.unwrap();
        assert_eq!(kit.emails().len(), 1);
        let n = testkit::notifications(&ctx).await;
        assert_eq!(n[0]["status"], "failure");
        assert!(testkit::rows(&ctx, "select 1 from cart where metadata ? 'abandoned_notification'").await.is_empty());
        // Zítra: klíč s `failure` se posílá znovu (Medusa by tu padla na update
        // neexistujícího řádku — viz provoz::notify), košík zůstává ve frontě.
        run(&ctx).await.unwrap();
        assert_eq!(kit.emails().len(), 2);
        assert_eq!(testkit::notifications(&ctx).await.len(), 1);
    }
}
