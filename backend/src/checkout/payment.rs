//! Modul plateb Medusy 2.18 (`@medusajs/payment` `PaymentModuleService`) a jeho
//! workflow z `core-flows`: platební kolekce košíku, relace (založení, zahození),
//! autorizace, zachycení, zrušení a přepočet stavu kolekce
//! (`maybeUpdatePaymentCollection_`).

use serde_json::{json, Map, Value};
use sqlx::PgPool;

use super::{dbx, providers};
use crate::{
    cart::{bn::Bn, model},
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    provoz::Ctx,
};

pub type Obj = Map<String, Value>;

fn s<'a>(m: &'a Obj, k: &str) -> &'a str {
    m.get(k).and_then(Value::as_str).unwrap_or("")
}

pub fn bn(m: &Obj, k: &str) -> Bn {
    match m.get(&format!("raw_{k}")) {
        Some(r) if !r.is_null() => Bn::from_json(r),
        _ => m.get(k).map(Bn::from_json).unwrap_or(Bn::ZERO),
    }
}

pub async fn collection(pool: &PgPool, id: &str) -> ApiResult<Option<Obj>> {
    let r = sqlx::query("select * from payment_collection where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await?;
    Ok(r.as_ref().map(row_json))
}

pub async fn sessions(pool: &PgPool, collection_id: &str) -> ApiResult<Vec<Obj>> {
    dbx::rows(pool, "select * from payment_session where payment_collection_id = $1 and deleted_at is null order by created_at, id", collection_id).await
}

pub async fn session(pool: &PgPool, id: &str) -> ApiResult<Option<Obj>> {
    let r = sqlx::query("select * from payment_session where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await?;
    Ok(r.as_ref().map(row_json))
}

pub async fn payment_of_session(pool: &PgPool, session_id: &str) -> ApiResult<Option<Obj>> {
    let r = sqlx::query("select * from payment where payment_session_id = $1 and deleted_at is null").bind(session_id).fetch_optional(pool).await?;
    Ok(r.as_ref().map(row_json))
}

/// Částka a měna košíku pro platební kolekci (`cart.raw_total`).
pub async fn cart_total(pool: &PgPool, cart_id: &str) -> ApiResult<Option<(Bn, String, model::CartGraph)>> {
    let Some(mut g) = model::load(pool, cart_id).await? else { return Ok(None) };
    crate::cart::totals::decorate(&mut g, false);
    let total = bn(&g.cart, "total");
    let cur = g.str("currency_code").unwrap_or("").to_string();
    Ok(Some((total, cur, g)))
}

// ── kolekce ─────────────────────────────────────────────────────────────────────

/// `createPaymentCollectionForCartWorkflow` → id kolekce.
pub async fn create_collection_for_cart(pool: &PgPool, cart_id: &str) -> ApiResult<String> {
    let Some((total, currency, g)) = cart_total(pool, cart_id).await? else {
        return Err(ApiError::NotFound(format!("Cart id not found: {cart_id}")));
    };
    if g.completed() {
        return Err(ApiError::Invalid(format!("Cart {cart_id} is already completed.")));
    }
    if model::payment_collection_id(pool, cart_id).await?.is_some() {
        return Err(ApiError::Other(anyhow::anyhow!("Cart {cart_id} already has a payment collection")));
    }
    let id = ids::entity_id("pay_col");
    let mut row = Obj::new();
    row.insert("id".into(), json!(id));
    row.insert("currency_code".into(), json!(currency.to_lowercase()));
    dbx::money(&mut row, "amount", &total);
    row.insert("status".into(), json!("not_paid"));
    let mut tx = pool.begin().await?;
    dbx::insert(&mut *tx, "payment_collection", &row).await?;
    let mut link = Obj::new();
    link.insert("id".into(), json!(ids::entity_id("capaycol")));
    link.insert("cart_id".into(), json!(cart_id));
    link.insert("payment_collection_id".into(), json!(id));
    dbx::insert(&mut *tx, "cart_payment_collection", &link).await?;
    tx.commit().await?;
    Ok(id)
}

/// `refreshPaymentCollectionForCartWorkflow`: když se součet košíku liší od částky
/// kolekce (nebo měna), zahodí relace a srovná částku a měnu.
pub async fn refresh_collection_for_cart(ctx: &Ctx, cart_id: &str) -> ApiResult<()> {
    let Some(pc_id) = model::payment_collection_id(&ctx.db, cart_id).await? else { return Ok(()) };
    let Some((total, currency, g)) = cart_total(&ctx.db, cart_id).await? else { return Ok(()) };
    if g.completed() {
        return Err(ApiError::Invalid(format!("Cart {cart_id} is already completed.")));
    }
    let Some(pc) = collection(&ctx.db, &pc_id).await? else { return Ok(()) };
    if bn(&pc, "amount") == total && s(&pc, "currency_code") == currency {
        return Ok(());
    }
    let ids: Vec<String> = sessions(&ctx.db, &pc_id).await?.iter().map(|x| s(x, "id").to_string()).collect();
    delete_sessions(ctx, &ids).await?;
    let mut ch = Obj::new();
    dbx::money(&mut ch, "amount", &total);
    ch.insert("currency_code".into(), json!(currency));
    dbx::update(&ctx.db, "payment_collection", &pc_id, &ch).await?;
    Ok(())
}

// ── relace ──────────────────────────────────────────────────────────────────────

/// `deletePaymentSessionsWorkflow`: poskytovatel zahodí svou část, řádek se smaže
/// (měkce — `paymentSessionService_.delete` modelu s `deleted_at`).
pub async fn delete_sessions(ctx: &Ctx, ids: &[String]) -> ApiResult<()> {
    let mut failed = false;
    for id in ids {
        let Some(row) = session(&ctx.db, id).await? else { continue };
        let data = row.get("data").cloned().unwrap_or(json!({}));
        match providers::delete(ctx, s(&row, "provider_id"), &data).await {
            Ok(_) => {
                sqlx::query("delete from payment_session where id = $1").bind(id).execute(&ctx.db).await?;
            }
            Err(e) => {
                tracing::warn!(session = %id, error = %e, "relaci se nepodařilo zahodit");
                failed = true;
            }
        }
    }
    if failed {
        return Err(ApiError::Other(anyhow::anyhow!("Could not delete all payment sessions")));
    }
    Ok(())
}

/// Zákazník pro `context.customer` relace (`createPaymentSessionsWorkflow`).
async fn payment_customer(pool: &PgPool, customer_id: &str) -> ApiResult<Option<Value>> {
    let Some(r) = sqlx::query("select id, email, company_name, first_name, last_name, phone, metadata from customer where id = $1 and deleted_at is null")
        .bind(customer_id)
        .fetch_optional(pool)
        .await?
    else {
        return Ok(None);
    };
    let mut c = row_json(&r);
    let addrs = dbx::rows(pool, "select * from customer_address where customer_id = $1 and deleted_at is null order by created_at", customer_id).await?;
    let holders = dbx::rows(
        pool,
        "select h.* from account_holder h join customer_account_holder l on l.account_holder_id = h.id and l.deleted_at is null where l.customer_id = $1 and h.deleted_at is null",
        customer_id,
    )
    .await?;
    let billing = addrs.iter().find(|a| a.get("is_default_billing") == Some(&Value::Bool(true))).or(addrs.first()).cloned();
    c.insert("addresses".into(), Value::Array(addrs.into_iter().map(Value::Object).collect()));
    c.insert("account_holders".into(), Value::Array(holders.into_iter().map(Value::Object).collect()));
    // `addresses.find(…) ?? addresses[0]` — bez adres klíč v JSONu chybí (undefined).
    if let Some(b) = billing {
        c.insert("billing_address".into(), Value::Object(b));
    }
    Ok(Some(Value::Object(c)))
}

/// `createPaymentSessionsWorkflow`: nová relace, staré zahodit (bez dělených plateb).
pub async fn create_session(ctx: &Ctx, pc_id: &str, provider_id: &str, data: Option<&Value>, customer_id: Option<&str>) -> ApiResult<Obj> {
    let pc = collection(&ctx.db, pc_id).await?.ok_or_else(|| ApiError::NotFound(format!("PaymentCollection with id: {pc_id} was not found")))?;
    let old: Vec<String> = sessions(&ctx.db, pc_id).await?.iter().map(|x| s(x, "id").to_string()).collect();
    let customer = match customer_id {
        Some(c) => payment_customer(&ctx.db, c).await?,
        None => None,
    };
    // Účet u poskytovatele (`createPaymentAccountHolderStep`) umí jen systémový poskytovatel.
    let mut account_holder = Value::Null;
    if let Some(c) = &customer {
        let existing = c["account_holders"].as_array().and_then(|a| a.iter().find(|h| h["provider_id"] == json!(provider_id)).cloned());
        if let Some(h) = existing {
            account_holder = h;
        } else if provider_id == providers::SYSTEM {
            let id = ids::entity_id("acchld");
            let mut h = Obj::new();
            h.insert("id".into(), json!(id));
            h.insert("external_id".into(), c["id"].clone());
            h.insert("email".into(), c["email"].clone());
            h.insert("data".into(), json!({}));
            h.insert("provider_id".into(), json!(provider_id));
            dbx::insert(&ctx.db, "account_holder", &h).await?;
            let mut l = Obj::new();
            l.insert("id".into(), json!(ids::entity_id("cusacchldr")));
            l.insert("customer_id".into(), c["id"].clone());
            l.insert("account_holder_id".into(), json!(id));
            dbx::insert(&ctx.db, "customer_account_holder", &l).await?;
            let r = sqlx::query("select * from account_holder where id = $1").bind(&id).fetch_one(&ctx.db).await?;
            account_holder = Value::Object(row_json(&r));
        }
    }
    let mut context = Obj::new();
    if let Some(c) = &customer {
        context.insert("customer".into(), c.clone());
    }
    if !account_holder.is_null() {
        context.insert("account_holder".into(), account_holder);
    }
    let input_data = data.and_then(Value::as_object).cloned();
    // `createPaymentSessionsWorkflow` dostane `payment_collection.amount` z query.graph = číslo JS
    // (sloupec `numeric`), ne `raw_amount` — relace má pak `raw_amount` z toho čísla (2177, ne 2176.99…).
    let amount = Bn::from_f64(bn(&pc, "amount").to_f64());
    let currency = s(&pc, "currency_code").to_lowercase();
    let id = ids::entity_id("payses");
    let mut row = Obj::new();
    row.insert("id".into(), json!(id));
    row.insert("payment_collection_id".into(), json!(pc_id));
    row.insert("provider_id".into(), json!(provider_id));
    dbx::money(&mut row, "amount", &amount);
    row.insert("currency_code".into(), json!(currency));
    row.insert("context".into(), Value::Object(context.clone()));
    row.insert("data".into(), input_data.clone().map(Value::Object).unwrap_or(json!({})));
    row.insert("status".into(), json!("pending"));
    row.insert("metadata".into(), json!({}));
    dbx::insert(&ctx.db, "payment_session", &row).await?;
    let mut pdata = input_data.clone().unwrap_or_default();
    pdata.insert("session_id".into(), json!(id));
    let input = providers::Initiate {
        amount,
        currency_code: &currency,
        data: pdata,
        customer: context.get("customer"),
        idempotency_key: &id,
    };
    let created = providers::initiate(ctx, provider_id, &input).await;
    let (pd, status) = match created {
        Ok(x) => x,
        Err(e) => {
            sqlx::query("delete from payment_session where id = $1").bind(&id).execute(&ctx.db).await?;
            return Err(e);
        }
    };
    let mut merged = input_data.unwrap_or_default();
    for (k, v) in pd {
        merged.insert(k, v);
    }
    let mut ch = Obj::new();
    ch.insert("data".into(), Value::Object(merged));
    ch.insert("status".into(), json!(status.unwrap_or("pending")));
    dbx::update(&ctx.db, "payment_session", &id, &ch).await?;
    // Staré relace až po nové (v Meduse běží souběžně; chyba zahození shodí celý krok).
    delete_sessions(ctx, &old).await?;
    Ok(session(&ctx.db, &id).await?.unwrap_or_default())
}

// ── autorizace, zachycení ───────────────────────────────────────────────────────

/// Výsledek `authorizePaymentSession`.
pub enum Authorized {
    /// Platba (`payment`) — případně rovnou zachycená.
    Payment(Obj),
    /// `pending_authorization` — bez platby.
    Deferred,
}

/// Chyba autorizace (`MedusaError` typ + zpráva).
pub struct AuthError {
    pub kind: &'static str,
    pub message: String,
}

impl AuthError {
    pub fn into_api(self) -> ApiError {
        match self.kind {
            "not_allowed" => ApiError::NotAllowed(self.message),
            "invalid_data" => ApiError::Invalid(self.message),
            "payment_authorization_error" | "payment_requires_more_error" => {
                ApiError::Json(axum::http::StatusCode::BAD_REQUEST, json!({ "type": self.kind, "message": self.message }))
            }
            _ => ApiError::Other(anyhow::anyhow!(self.message)),
        }
    }
}

/// `authorizePaymentSession` (modul) + `authorizePaymentSessionStep` (kontroly po něm).
pub async fn authorize_session(ctx: &Ctx, session_id: &str) -> Result<Authorized, AuthError> {
    let db_err = |e: ApiError| AuthError { kind: "unknown", message: e.to_string() };
    let sess = session(&ctx.db, session_id).await.map_err(db_err)?.ok_or_else(|| AuthError {
        kind: "not_found",
        message: format!("PaymentSession with id: {session_id} was not found"),
    })?;
    if !sess.get("authorized_at").is_none_or(Value::is_null) {
        if let Some(p) = payment_of_session(&ctx.db, session_id).await.map_err(db_err)? {
            return Ok(Authorized::Payment(p));
        }
    }
    let provider = s(&sess, "provider_id").to_string();
    let data = sess.get("data").cloned().unwrap_or(json!({}));
    let pc_id = s(&sess, "payment_collection_id").to_string();
    let (status, pdata) = match providers::authorize(ctx, &provider, &data).await {
        Ok(x) => x,
        // Ne-MedusaError z poskytovatele krok spolkne a rozhodne stav relace (beze změny).
        Err(e) => {
            tracing::error!("Error was thrown trying to authorize payment session - {session_id} - {e}");
            let st = s(&sess, "status").to_string();
            return Err(step_status_error(&st));
        }
    };
    if status == "pending_authorization" {
        let mut ch = Obj::new();
        ch.insert("status".into(), json!(status));
        ch.insert("data".into(), Value::Object(pdata));
        dbx::update(&ctx.db, "payment_session", session_id, &ch).await.map_err(db_err)?;
        maybe_update_collection(&ctx.db, &pc_id).await.map_err(db_err)?;
        return Ok(Authorized::Deferred);
    }
    if status != "authorized" && status != "captured" {
        let mut ch = Obj::new();
        ch.insert("status".into(), json!(status));
        ch.insert("data".into(), Value::Object(pdata));
        dbx::update(&ctx.db, "payment_session", session_id, &ch).await.map_err(db_err)?;
        return Err(AuthError { kind: "not_allowed", message: format!("Session: {session_id} was not authorized with the provider.") });
    }
    let captured = status == "captured";
    let mut ch = Obj::new();
    ch.insert("data".into(), Value::Object(pdata.clone()));
    ch.insert("status".into(), json!("authorized"));
    if sess.get("authorized_at").is_none_or(Value::is_null) {
        ch.insert("authorized_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    }
    dbx::update(&ctx.db, "payment_session", session_id, &ch).await.map_err(db_err)?;
    let pay_id = ids::entity_id("pay");
    let mut p = Obj::new();
    p.insert("id".into(), json!(pay_id));
    dbx::money(&mut p, "amount", &bn(&sess, "amount"));
    p.insert("currency_code".into(), json!(s(&sess, "currency_code").to_lowercase()));
    p.insert("payment_session_id".into(), json!(session_id));
    p.insert("payment_collection_id".into(), json!(pc_id));
    p.insert("provider_id".into(), json!(provider));
    p.insert("data".into(), Value::Object(pdata));
    dbx::insert(&ctx.db, "payment", &p).await.map_err(db_err)?;
    if captured {
        capture_payment(ctx, &pay_id, None, true).await.map_err(db_err)?;
    }
    maybe_update_collection(&ctx.db, &pc_id).await.map_err(db_err)?;
    let pay = sqlx::query("select * from payment where id = $1").bind(&pay_id).fetch_one(&ctx.db).await.map_err(|e| db_err(e.into()))?;
    Ok(Authorized::Payment(row_json(&pay)))
}

/// Kontroly `authorizePaymentSessionStep` podle stavu relace, když modul nevrátil platbu.
fn step_status_error(status: &str) -> AuthError {
    if status == "requires_more" {
        return AuthError { kind: "payment_requires_more_error", message: "More information is required for payment".into() };
    }
    AuthError { kind: "payment_authorization_error", message: "Payment authorization failed".into() }
}

/// `capturePayment` modulu. `is_captured` = poskytovatel už zachytil (autocapture).
/// Řádek platby se zamkne (`FOR UPDATE`) — dvě souběžná zachycení neprojdou obě.
pub async fn capture_payment(ctx: &Ctx, payment_id: &str, amount: Option<Bn>, is_captured: bool) -> ApiResult<Obj> {
    capture_payment_by(ctx, payment_id, amount, is_captured, None).await
}

/// `capturePayment` s `captured_by`. Chyba Medusy (kopírovaná, ne bezpečnostní): modul plateb
/// předá `captured_by`, ale model zachycení má sloupec `created_by` — kdo zachytil, se
/// nikdy nezapíše. Rust zapisuje totéž (nic); parametr je tu pro budoucí opravu.
pub async fn capture_payment_by(ctx: &Ctx, payment_id: &str, amount: Option<Bn>, is_captured: bool, captured_by: Option<&str>) -> ApiResult<Obj> {
    let mut tx = ctx.db.begin().await?;
    sqlx::query("set local lock_timeout = '3s'").execute(&mut *tx).await?;
    let pay = sqlx::query("select * from payment where id = $1 and deleted_at is null for update")
        .bind(payment_id)
        .fetch_optional(&mut *tx)
        .await?
        .map(|r| row_json(&r))
        .ok_or_else(|| ApiError::NotFound(format!("Payment with id: {payment_id} was not found")))?;
    if !pay.get("canceled_at").is_none_or(Value::is_null) {
        return Err(ApiError::Invalid(format!("The payment: {payment_id} has been canceled.")));
    }
    let was_captured = !pay.get("captured_at").is_none_or(Value::is_null);
    let is_captured = is_captured || was_captured;
    let mut fully = true;
    let mut capture_id = None;
    if !was_captured {
        let amount = amount.unwrap_or_else(|| bn(&pay, "amount"));
        if amount.lte(&Bn::ZERO) {
            return Err(ApiError::Invalid("Capture amount must be greater than 0.".into()));
        }
        let caps: Vec<Obj> = dbx::rows(&mut *tx, "select * from capture where payment_id = $1 and deleted_at is null", payment_id).await?;
        let captured = caps.iter().fold(Bn::ZERO, |a, c| a.add(bn(c, "amount")));
        let authorized = bn(&pay, "amount");
        let remaining = authorized.sub(captured);
        if amount.round_dp(2).gt(&remaining.round_dp(2)) {
            return Err(ApiError::Invalid("You cannot capture more than the authorized amount substracted by what is already captured.".into()));
        }
        fully = captured.add(amount).round_dp(2).gte(&authorized.round_dp(2));
        let id = ids::entity_id("capt");
        let mut c = Obj::new();
        c.insert("id".into(), json!(id));
        c.insert("payment_id".into(), json!(payment_id));
        let _ = captured_by;
        dbx::money(&mut c, "amount", &amount);
        dbx::insert(&mut *tx, "capture", &c).await?;
        capture_id = Some(id);
    }
    tx.commit().await?;
    if !is_captured {
        let data = pay.get("data").cloned().unwrap_or(json!({}));
        match providers::capture(ctx, s(&pay, "provider_id"), &data).await {
            Ok(d) => {
                let mut ch = Obj::new();
                ch.insert("data".into(), Value::Object(d));
                if fully {
                    ch.insert("captured_at".into(), json!(crate::db::iso(chrono::Utc::now())));
                }
                dbx::update(&ctx.db, "payment", payment_id, &ch).await?;
            }
            Err(e) => {
                if let Some(id) = &capture_id {
                    sqlx::query("update capture set deleted_at = now() where id = $1").bind(id).execute(&ctx.db).await?;
                }
                return Err(e);
            }
        }
    } else if fully && !was_captured {
        let mut ch = Obj::new();
        ch.insert("captured_at".into(), json!(crate::db::iso(chrono::Utc::now())));
        dbx::update(&ctx.db, "payment", payment_id, &ch).await?;
    }
    maybe_update_collection(&ctx.db, s(&pay, "payment_collection_id")).await?;
    let r = sqlx::query("select * from payment where id = $1").bind(payment_id).fetch_one(&ctx.db).await?;
    Ok(row_json(&r))
}

/// `cancelPayment` modulu.
pub async fn cancel_payment(ctx: &Ctx, payment_id: &str) -> ApiResult<()> {
    let Some(pay) = sqlx::query("select * from payment where id = $1").bind(payment_id).fetch_optional(&ctx.db).await?.map(|r| row_json(&r)) else {
        return Ok(());
    };
    let data = pay.get("data").cloned().unwrap_or(json!({}));
    let d = providers::cancel(ctx, s(&pay, "provider_id"), &data).await?;
    let mut ch = Obj::new();
    ch.insert("canceled_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    ch.insert("data".into(), Value::Object(d));
    dbx::update(&ctx.db, "payment", payment_id, &ch).await
}

/// `maybeUpdatePaymentCollection_` — stav a součty kolekce z relací, zachycení a vratek.
pub async fn maybe_update_collection(pool: &PgPool, pc_id: &str) -> ApiResult<()> {
    let Some(pc) = collection(pool, pc_id).await? else { return Ok(()) };
    let sess = sessions(pool, pc_id).await?;
    let caps = dbx::rows(pool, "select c.* from capture c join payment p on p.id = c.payment_id where p.payment_collection_id = $1 and c.deleted_at is null and p.deleted_at is null", pc_id).await?;
    let refs = dbx::rows(pool, "select r.* from refund r join payment p on p.id = r.payment_id where p.payment_collection_id = $1 and r.deleted_at is null and p.deleted_at is null", pc_id).await?;
    let authorized = sess.iter().filter(|x| s(x, "status") == "authorized").fold(Bn::ZERO, |a, x| a.add(bn(x, "amount")));
    let captured = caps.iter().fold(Bn::ZERO, |a, x| a.add(bn(x, "amount")));
    let refunded = refs.iter().fold(Bn::ZERO, |a, x| a.add(bn(x, "amount")));
    let amount = bn(&pc, "amount");
    let mut status = if sess.is_empty() { "not_paid" } else { "awaiting" };
    if authorized.gt(&Bn::ZERO) {
        status = if authorized.round_dp(2).gte(&amount.round_dp(2)) { "authorized" } else { "partially_authorized" };
    }
    let mut ch = Obj::new();
    if captured.round_dp(2).gte(&amount.round_dp(2)) {
        status = "completed";
        ch.insert("completed_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    }
    ch.insert("status".into(), json!(status));
    dbx::money(&mut ch, "authorized_amount", &authorized);
    dbx::money(&mut ch, "captured_amount", &captured);
    dbx::money(&mut ch, "refunded_amount", &refunded);
    dbx::update(pool, "payment_collection", pc_id, &ch).await
}

// ── odpovědi ────────────────────────────────────────────────────────────────────

/// Relace v odpovědi (`*payment_sessions`): sloupce + `payment` (null / `{id}`), čísla jako Medusa.
pub fn session_json(row: &Obj, payment: Option<&Obj>) -> Value {
    let mut m = row.clone();
    m.insert("amount".into(), bn(row, "amount").json());
    m.insert("payment".into(), payment.map(|p| Value::Object(p.clone())).unwrap_or(Value::Null));
    Value::Object(m)
}

/// `{ payment_collection: { id, currency_code, amount, payment_sessions } }`.
pub async fn collection_json(pool: &PgPool, pc_id: &str) -> ApiResult<Value> {
    let Some(pc) = collection(pool, pc_id).await? else { return Ok(Value::Null) };
    let mut out = Vec::new();
    for x in sessions(pool, pc_id).await? {
        let p = payment_of_session(pool, s(&x, "id")).await?;
        out.push(session_json(&x, p.as_ref()));
    }
    Ok(json!({
        "id": pc["id"],
        "currency_code": pc["currency_code"],
        "amount": bn(&pc, "amount").json(),
        "payment_sessions": out,
    }))
}
