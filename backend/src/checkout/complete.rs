//! `completeCartWorkflow` (core-flows 2.18) — z košíku objednávka a zaplacení:
//!
//! zámek košíku → existující objednávka (idempotence přes `order_cart`) → kontroly
//! (položky, platební relace, háček projektu) → objednávka, rezervace, odkazy,
//! `completed_at`, použití akcí → autorizace platby (u ComGate PAID rovnou zachycení)
//! → transakce objednávky → `order.placed` (+ `payment.captured`) pro vedlejší účinky.
//!
//! Zápisy objednávky jdou jednou transakcí; když autorizace platby selže, transakce
//! se vrátí (Medusa totéž dělá kompenzacemi) a stav relace u poskytovatele zůstane.

use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sqlx::{pool::PoolConnection, PgPool, Postgres};

use super::{effects, order, payment, project};
use crate::{
    cart::{bn::Bn, model},
    error::{ApiError, ApiResult},
    provoz::Ctx,
};

/// Zámek košíku (`acquireLockStep`) — `pg_advisory_lock` na vlastním spojení, takže
/// platí i mezi procesy Rustu (Medusa má zámek jen v paměti svého procesu).
pub struct Lock {
    conn: Option<PoolConnection<Postgres>>,
    key: String,
}

impl Lock {
    pub async fn acquire(pool: &PgPool, key: &str, timeout: Duration) -> ApiResult<Option<Lock>> {
        let mut conn = pool.acquire().await?;
        let start = Instant::now();
        loop {
            let ok: bool = sqlx::query_scalar("select pg_try_advisory_lock(hashtextextended($1, 0))").bind(key).fetch_one(&mut *conn).await?;
            if ok {
                return Ok(Some(Lock { conn: Some(conn), key: key.to_string() }));
            }
            if start.elapsed() >= timeout {
                return Ok(None);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub async fn release(mut self) {
        if let Some(mut c) = self.conn.take() {
            if sqlx::query("select pg_advisory_unlock(hashtextextended($1, 0))").bind(&self.key).execute(&mut *c).await.is_err() {
                c.close_on_drop();
            }
        }
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        // Nevydaný zámek: spojení zavřít (zámek zanikne se session), ne vrátit do poolu.
        if let Some(c) = self.conn.take() {
            let mut c = c;
            c.close_on_drop();
        }
    }
}

/// Výsledek dokončení.
pub enum Done {
    Order(String),
    /// Chyba platby, kterou routa vrací jako `200 { type: "cart", error }`.
    Payment { kind: &'static str, message: String },
}

fn s<'a>(m: &'a serde_json::Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

pub async fn complete(ctx: &Ctx, cart_id: &str) -> ApiResult<Done> {
    let Some(lock) = Lock::acquire(&ctx.db, &format!("cart:{cart_id}"), Duration::from_secs(30)).await? else {
        return Err(ApiError::Json(
            axum::http::StatusCode::CONFLICT,
            json!({ "type": "conflict", "message": "Cart is already being completed by another request" }),
        ));
    };
    let r = complete_locked(ctx, cart_id).await;
    lock.release().await;
    let (done, events) = r?;
    if let Some(ev) = events {
        let ctx = ctx.clone();
        tokio::spawn(async move { effects::after_order_placed(&ctx, ev).await });
    }
    Ok(done)
}

async fn complete_locked(ctx: &Ctx, cart_id: &str) -> ApiResult<(Done, Option<effects::Placed>)> {
    let db = &ctx.db;
    let existing: Option<String> = sqlx::query_scalar("select order_id from order_cart where cart_id = $1 and deleted_at is null limit 1")
        .bind(cart_id)
        .fetch_optional(db)
        .await?;
    let Some(mut g) = model::load(db, cart_id).await? else {
        return Err(ApiError::NotFound(format!("Cart with id '{cart_id}' not found")));
    };
    crate::cart::totals::decorate(&mut g, false);
    if g.items.is_empty() {
        return Err(ApiError::Invalid("Cannot complete a cart with no items".into()));
    }
    // validateCartPaymentsStep
    let total = payment::bn(&g.cart, "total");
    let credit = payment::bn(&g.cart, "credit_line_total");
    let can_skip = credit.gte(&Bn::ZERO) && total.lte(&Bn::ZERO);
    let pc_id = model::payment_collection_id(db, cart_id).await?;
    let mut session_id: Option<String> = None;
    if !can_skip {
        let Some(pc) = &pc_id else {
            return Err(ApiError::Invalid("Payment collection has not been initiated for cart".into()));
        };
        let ok = ["pending", "requires_more", "authorized", "captured", "pending_authorization"];
        let sess = payment::sessions(db, pc).await?;
        let first = sess.iter().find(|x| s(x, "status").is_some_and(|st| ok.contains(&st)));
        let Some(first) = first else {
            return Err(ApiError::Invalid("Payment sessions are required to complete cart".into()));
        };
        session_id = s(first, "id").map(str::to_string);
    }
    // Háček projektu.
    project::validate_complete(db, cart_id).await?;
    if let Some(order_id) = existing {
        return Ok((Done::Order(order_id), None));
    }
    validate_shipping(db, &g).await?;

    let mut tx = db.begin().await?;
    let created = order::create(&mut tx, &g).await?;
    order::reserve(&mut tx, g.str("sales_channel_id"), &created.items).await?;
    order::links(&mut tx, &created.order_id, cart_id, pc_id.as_deref()).await?;
    sqlx::query("update cart set completed_at = now(), updated_at = now() where id = $1").bind(cart_id).execute(&mut *tx).await?;
    order::register_usage(&mut tx, &g).await?;

    // Autorizace až nakonec (jako Medusa — co nejmenší okno pro vracení platby).
    let mut payment_row = None;
    if let Some(sid) = &session_id {
        match payment::authorize_session(ctx, sid).await {
            Ok(payment::Authorized::Payment(p)) => payment_row = Some(p),
            Ok(payment::Authorized::Deferred) => {}
            Err(e) => {
                tx.rollback().await?;
                if matches!(e.kind, "payment_authorization_error" | "payment_requires_more_error") {
                    return Ok((Done::Payment { kind: e.kind, message: e.message }, None));
                }
                return Err(e.into_api());
            }
        }
        if payment_row.is_none() {
            // `pending_authorization` bez platby — krok vrátí null a pokračuje.
        }
    }
    let mut captured_payment = None;
    if let Some(p) = &payment_row {
        let pid = s(p, "id").unwrap_or("").to_string();
        let caps = super::dbx::rows(&mut *tx, "select * from capture where payment_id = $1 and deleted_at is null order by created_at", &pid).await?;
        let caps: Vec<(String, Bn)> = caps.iter().map(|c| (s(c, "id").unwrap_or("").to_string(), payment::bn(c, "amount"))).collect();
        let currency = s(p, "currency_code").unwrap_or("").to_string();
        order::add_transactions(&mut tx, &created.order_id, &currency, &caps).await?;
        if !p.get("captured_at").is_none_or(Value::is_null) {
            captured_payment = Some(pid);
        }
    }
    if let Err(e) = tx.commit().await {
        if let Some(p) = &payment_row {
            if let Err(c) = payment::cancel_payment(ctx, s(p, "id").unwrap_or("")).await {
                tracing::error!("Error was thrown trying to cancel payment - {c}");
            }
        }
        return Err(e.into());
    }
    let placed = effects::Placed { order_id: created.order_id.clone(), captured_payment };
    Ok((Done::Order(created.order_id), Some(placed)))
}

/// `validateShippingStep`.
async fn validate_shipping(pool: &PgPool, g: &model::CartGraph) -> ApiResult<()> {
    let shipped: Vec<&model::Line> = g.items.iter().filter(|l| l.row.get("requires_shipping") == Some(&Value::Bool(true))).collect();
    if !shipped.is_empty() && g.methods.is_empty() {
        return Err(ApiError::Invalid("No shipping method selected but the cart contains items that require shipping.".into()));
    }
    let option_ids: Vec<String> = g.methods.iter().filter_map(|m| m.str("shipping_option_id").map(str::to_string)).collect();
    let available: Vec<Option<String>> = {
        let rows: Vec<(String, Option<String>)> = sqlx::query_as("select id, shipping_profile_id from shipping_option where id = any($1)")
            .bind(&option_ids)
            .fetch_all(pool)
            .await?;
        option_ids.iter().map(|id| rows.iter().find(|(i, _)| i == id).and_then(|(_, p)| p.clone())).collect()
    };
    for l in shipped {
        let profile: Option<String> = match l.str("variant_id") {
            Some(v) => sqlx::query_scalar(
                "select psp.shipping_profile_id from product_variant v join product_shipping_profile psp on psp.product_id = v.product_id and psp.deleted_at is null
                  where v.id = $1 limit 1",
            )
            .bind(v)
            .fetch_optional(pool)
            .await?,
            None => None,
        };
        if !available.contains(&profile) {
            return Err(ApiError::Invalid("The cart items require shipping profiles that are not satisfied by the current shipping methods".into()));
        }
    }
    Ok(())
}
