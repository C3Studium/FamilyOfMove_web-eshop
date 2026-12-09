//! Vrácení peněz — `refundPaymentWorkflow` (core-flows) a odběratelé `payment.refunded`.
//!
//! 1. kontrola: vrácení + dosavadní vratky nesmí přesáhnout zachycenou částku,
//! 2. `paymentModule.refundPayment`: řádek `refund` (pod zámkem platby), poskytovatel
//!    (ComGate `/refund.json`, odběr / dobírka jen značka v `data`), stav kolekce,
//! 3. transakce objednávky (`-částka`, `refund`) a souhrn verze,
//! 4. dobropisová řádka objednávky (`createOrderRefundCreditLinesWorkflow`): změna
//!    `credit_line` s akcí `CREDIT_LINE_ADD` → nová verze objednávky (`order_change.rs`);
//!    částka = vrácení minus to, co obchod zákazníkovi dlužil (`pending_difference < 0`),
//! 5. `payment.refunded`: deník a e-mail „Peníze vráceny“ (`payment-refunded`), ne když
//!    vratku právě zapsal modul reklamací (ten má vlastní e-mail).

use chrono::Utc;
use rust_decimal::Decimal as D;
use serde_json::{json, Map, Value};

use super::{dbx, payment, providers};
use crate::order_engine::change as order_change;
use crate::{
    cart::bn::Bn,
    db::row_json,
    error::{ApiError, ApiResult},
    provoz::{
        customer_email::{self, CustomerEmail},
        hlidka, Ctx,
    },
};

type Obj = Map<String, Value>;

pub struct Input {
    pub payment_id: String,
    pub amount: Option<Bn>,
    pub refund_reason_id: Option<String>,
    pub note: Option<String>,
    pub created_by: Option<String>,
}

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

fn epsilon(currency: &str) -> Bn {
    // `getEpsilonFromDecimalPrecision(decimal_digits)` — Kč i € mají 2 místa.
    let digits = if matches!(currency.to_uppercase().as_str(), "JPY" | "KRW" | "HUF") { 0 } else { 2 };
    Bn::parse(&format!("0.{}5", "0".repeat(digits))).unwrap_or(Bn::ZERO)
}

/// `epsilonFor(měna)` jako číslo.
pub fn epsilon_f64(currency: &str) -> f64 {
    epsilon(currency).json().as_f64().unwrap_or(0.005)
}

async fn sums(ctx: &Ctx, payment_id: &str) -> ApiResult<(Bn, Bn)> {
    let caps = dbx::rows(&ctx.db, "select * from capture where payment_id = $1 and deleted_at is null", payment_id).await?;
    let refs = dbx::rows(&ctx.db, "select * from refund where payment_id = $1 and deleted_at is null", payment_id).await?;
    Ok((caps.iter().fold(Bn::ZERO, |a, c| a.add(payment::bn(c, "amount"))), refs.iter().fold(Bn::ZERO, |a, r| a.add(payment::bn(r, "amount")))))
}

/// Objednávka platby (`order_payment_collection`), nebo `None` — Medusa pak workflow odmítne.
pub async fn order_of_payment(ctx: &Ctx, payment_id: &str) -> ApiResult<Option<String>> {
    Ok(sqlx::query_scalar(
        "select l.order_id from payment p join order_payment_collection l on l.payment_collection_id = p.payment_collection_id and l.deleted_at is null
          where p.id = $1 and p.deleted_at is null limit 1",
    )
    .bind(payment_id)
    .fetch_optional(&ctx.db)
    .await?)
}

/// `paymentModule.refundPayment`: řádek vratky pod zámkem platby, poskytovatel (při chybě
/// se řádek smaže), stav kolekce. Vrací id vratky.
pub(crate) async fn module_refund(ctx: &Ctx, pay: &Obj, amount: Bn, created_by: Option<String>, note: Option<String>, reason_id: Option<String>) -> ApiResult<String> {
    let db = &ctx.db;
    let payment_id = s(pay, "id").unwrap_or_default().to_string();
    let currency = s(pay, "currency_code").unwrap_or("czk").to_string();
    if amount.lte(&Bn::ZERO) {
        return Err(ApiError::Invalid("Refund amount must be greater than 0.".into()));
    }
    let mut tx = db.begin().await?;
    sqlx::query("set local lock_timeout = '3s'").execute(&mut *tx).await?;
    sqlx::query("select id from payment where id = $1 for update").bind(&payment_id).execute(&mut *tx).await?;
    let caps = dbx::rows(&mut *tx, "select * from capture where payment_id = $1 and deleted_at is null", &payment_id).await?;
    let refs = dbx::rows(&mut *tx, "select * from refund where payment_id = $1 and deleted_at is null", &payment_id).await?;
    let captured = caps.iter().fold(Bn::ZERO, |a, c| a.add(payment::bn(c, "amount")));
    let refunded = refs.iter().fold(Bn::ZERO, |a, r| a.add(payment::bn(r, "amount")));
    if captured.sub(refunded.add(amount)).lt(&Bn::ZERO.sub(epsilon(&currency))) {
        return Err(ApiError::Invalid("You cannot refund more than what is captured on the payment.".into()));
    }
    let refund_id = crate::ids::entity_id("ref");
    let mut r = Obj::new();
    r.insert("id".into(), json!(refund_id));
    r.insert("payment_id".into(), json!(payment_id));
    dbx::money(&mut r, "amount", &amount);
    r.insert("created_by".into(), json!(created_by));
    r.insert("note".into(), json!(note));
    r.insert("refund_reason_id".into(), json!(reason_id));
    r.insert("metadata".into(), Value::Null);
    dbx::insert(&mut *tx, "refund", &r).await?;
    tx.commit().await?;
    let data = pay.get("data").cloned().unwrap_or(json!({}));
    match providers::refund(ctx, s(pay, "provider_id").unwrap_or(""), &data, &amount, &refund_id).await {
        Ok(d) => {
            let mut ch = Obj::new();
            ch.insert("data".into(), Value::Object(d));
            dbx::update(db, "payment", &payment_id, &ch).await?;
        }
        Err(e) => {
            sqlx::query("delete from refund where id = $1").bind(&refund_id).execute(db).await?;
            return Err(e);
        }
    }
    payment::maybe_update_collection(db, s(pay, "payment_collection_id").unwrap_or("")).await?;
    Ok(refund_id)
}

/// `refundPaymentsWorkflow` (množné číslo — volá ho jen `cancelOrderWorkflow` přes
/// `refundCapturedPaymentsWorkflow`): každá platba celý zbytek zachycené částky, chyba
/// poskytovatele se jen zapíše (platba v seznamu vrácených chybí), transakce objednávky
/// s `reference_id` = **id platby** (ne vratky) pro každý vstup, bez dobropisové řádky
/// (tu přidá volající jednou za součet) a bez `payment.refunded`. Vrací vrácené platby.
pub async fn refund_payments(ctx: &Ctx, inputs: &[(String, Bn)], created_by: Option<String>) -> ApiResult<Vec<(String, Bn)>> {
    let db = &ctx.db;
    let mut pays = Vec::new();
    for (id, amount) in inputs {
        let pay = sqlx::query("select * from payment where id = $1 and deleted_at is null")
            .bind(id)
            .fetch_optional(db)
            .await?
            .as_ref()
            .map(row_json)
            .ok_or_else(|| ApiError::NotFound(format!("payments id not found: {id}")))?;
        // `validatePaymentsRefundStep`.
        let (captured, refunded) = sums(ctx, id).await?;
        let currency = s(&pay, "currency_code").unwrap_or("czk").to_string();
        if captured.sub(refunded.add(*amount)).lt(&Bn::ZERO.sub(epsilon(&currency))) {
            return Err(ApiError::Invalid(format!("Payment with id {id} is trying to refund amount greater than the refundable amount")));
        }
        pays.push((pay, *amount));
    }
    let mut done = Vec::new();
    for (pay, amount) in &pays {
        let id = s(pay, "id").unwrap_or_default().to_string();
        match module_refund(ctx, pay, *amount, created_by.clone(), None, None).await {
            Ok(_) => done.push((id, *amount)),
            Err(e) => tracing::error!("Error was thrown trying to cancel payment - {id} - {e:?}"),
        }
    }
    // `addOrderTransactionStep` — pro každý vstup (i nevrácený), jednou na referenci.
    let mut conn = db.acquire().await?;
    for (pay, amount) in &pays {
        let id = s(pay, "id").unwrap_or_default().to_string();
        let Some(order_id) = order_of_payment(ctx, &id).await? else { continue };
        let exists: bool = sqlx::query_scalar("select exists(select 1 from order_transaction where order_id = $1 and reference = 'refund' and reference_id = $2 and deleted_at is null)")
            .bind(&order_id)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await?;
        if !exists {
            add_refund_transaction(&mut conn, &order_id, s(pay, "currency_code").unwrap_or("czk"), &id, amount).await?;
        }
    }
    Ok(done)
}

/// `refundPaymentWorkflow` → id vratky. Odběratelé `payment.refunded` běží po odpovědi.
pub async fn refund_workflow(ctx: &Ctx, input: Input) -> ApiResult<String> {
    let db = &ctx.db;
    let pay = sqlx::query("select * from payment where id = $1 and deleted_at is null")
        .bind(&input.payment_id)
        .fetch_optional(db)
        .await?
        .as_ref()
        .map(row_json)
        .ok_or_else(|| ApiError::NotFound(format!("payment id not found: {}", input.payment_id)))?;
    let currency = s(&pay, "currency_code").unwrap_or("czk").to_string();
    // `validateRefundPaymentExceedsCapturedAmountStep` (jen s částkou).
    if let Some(a) = &input.amount {
        let (captured, refunded) = sums(ctx, &input.payment_id).await?;
        if captured.sub(refunded.add(*a)).lt(&Bn::ZERO.sub(epsilon(&currency))) {
            return Err(ApiError::Invalid("You are not allowed to refund more than the captured amount".into()));
        }
    }
    let order_id = order_of_payment(ctx, &input.payment_id).await?.ok_or_else(|| ApiError::NotFound("order_payment_collection not found".into()))?;
    let (summary,): (Option<Value>,) = sqlx::query_as(r#"select s.totals from "order" o left join order_summary s on s.order_id = o.id and s.version = o.version and s.deleted_at is null where o.id = $1"#)
        .bind(&order_id)
        .fetch_one(db)
        .await?;
    let reason: Option<(Option<String>, Option<String>)> = match &input.refund_reason_id {
        Some(r) => Some(
            sqlx::query_as("select label, code from refund_reason where id = $1 and deleted_at is null")
                .bind(r)
                .fetch_optional(db)
                .await?
                .ok_or_else(|| ApiError::NotFound(format!("refund_reason id not found: {r}")))?,
        ),
        None => None,
    };

    // `refundPaymentStep` → `paymentModule.refundPayment`.
    let amount = input.amount.unwrap_or_else(|| payment::bn(&pay, "amount"));
    let refund_id = module_refund(ctx, &pay, amount, input.created_by.clone(), input.note.clone(), input.refund_reason_id.clone()).await?;

    // Transakce objednávky + souhrn verze (`addOrderTransactions` → `updateOrderPaidRefundableAmount_`).
    let mut conn = db.acquire().await?;
    add_refund_transaction(&mut conn, &order_id, &currency, &refund_id, &amount).await?;

    // Dobropisová řádka: vrácení minus dluh obchodu vůči zákazníkovi.
    let pending = summary.as_ref().map(|t| crate::store::orders::totals::dec(t.get("raw_pending_difference").or(t.get("pending_difference")))).unwrap_or(D::ZERO);
    let amount_d = crate::store::orders::totals::dec(Some(&amount.json()));
    let credit = if pending < D::ZERO {
        let owed = -pending;
        if amount_d > owed { amount_d - owed } else { D::ZERO }
    } else {
        amount_d
    };
    if credit > D::ZERO {
        let status: Option<String> = sqlx::query_scalar(r#"select status::text from "order" where id = $1"#).bind(&order_id).fetch_optional(&mut *conn).await?;
        if status.as_deref() == Some("canceled") {
            return Err(ApiError::NotAllowed(format!("Order with id {order_id} has been canceled.")));
        }
        let pc: Option<String> = sqlx::query_scalar("select payment_collection_id from order_payment_collection where order_id = $1 and deleted_at is null order by created_at limit 1")
            .bind(&order_id)
            .fetch_optional(&mut *conn)
            .await?;
        let (label, code) = reason.unwrap_or((None, None));
        order_change::register(
            &mut conn,
            order_change::NewChange {
                order_id: order_id.clone(),
                change_type: Some("credit_line".into()),
                actions: vec![order_change::Action {
                    action: "CREDIT_LINE_ADD".into(),
                    reference: Some(label.unwrap_or_else(|| "payment_collection".into())),
                    reference_id: code.or(pc),
                    amount: Some(credit),
                    details: json!({}),
                    ..Default::default()
                }],
                ..Default::default()
            },
        )
        .await?;
    }
    Ok(refund_id)
}

async fn add_refund_transaction(conn: &mut sqlx::PgConnection, order_id: &str, currency: &str, refund_id: &str, amount: &Bn) -> ApiResult<()> {
    let version: i32 = sqlx::query_scalar(r#"select version from "order" where id = $1"#).bind(order_id).fetch_one(&mut *conn).await?;
    let neg = Bn::ZERO.sub(*amount);
    let mut x = Obj::new();
    x.insert("id".into(), json!(crate::ids::entity_id("ordtrx")));
    x.insert("order_id".into(), json!(order_id));
    x.insert("version".into(), json!(version));
    dbx::money(&mut x, "amount", &neg);
    x.insert("currency_code".into(), json!(currency.to_lowercase()));
    x.insert("reference".into(), json!("refund"));
    x.insert("reference_id".into(), json!(refund_id));
    dbx::insert(&mut *conn, "order_transaction", &x).await?;
    let Some((id, totals)) = sqlx::query_as::<_, (String, Option<Value>)>("select id, totals from order_summary where order_id = $1 and version = $2 and deleted_at is null limit 1")
        .bind(order_id)
        .bind(version)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(());
    };
    let mut t: Obj = totals.and_then(|v| v.as_object().cloned()).unwrap_or_default();
    let refunded = payment::bn(&t, "refunded_total").add(*amount);
    let trx = payment::bn(&t, "transaction_total").add(neg);
    let pending = payment::bn(&t, "pending_difference").sub(neg);
    for (k, v) in [("refunded_total", refunded), ("transaction_total", trx), ("pending_difference", pending)] {
        t.insert(k.into(), v.json());
        t.insert(format!("raw_{k}"), v.raw());
    }
    let mut ch = Obj::new();
    ch.insert("totals".into(), Value::Object(t));
    dbx::update(&mut *conn, "order_summary", &id, &ch).await
}

/// Odběratelé `payment.refunded`: deník a e-mail zákazníkovi.
pub async fn after_payment_refunded(ctx: &Ctx, payment_id: &str) {
    hlidka::zapis_provoz(
        ctx,
        hlidka::Zapis {
            druh: "platba",
            akce: "payment.refunded".into(),
            stav: "ok",
            kdo: Some("systém".into()),
            ceho_se_tyka: Some(("payment".into(), payment_id.to_string())),
            popis: Some("peníze vráceny".into()),
            ..Default::default()
        },
    )
    .await;
    if let Err(e) = refunded_email(ctx, payment_id).await {
        tracing::warn!("[emails] payment-refunded {payment_id}: {e}");
    }
}

/// `customer-emails` → `onPaymentRefunded`.
async fn refunded_email(ctx: &Ctx, payment_id: &str) -> anyhow::Result<()> {
    let Some(pay) = sqlx::query("select * from payment where id = $1").bind(payment_id).fetch_optional(&ctx.db).await?.as_ref().map(row_json) else { return Ok(()) };
    let Some(order_id) = order_of_payment(ctx, payment_id).await? else { return Ok(()) };
    let Some((o, items, locale)) = super::captured::email_order(ctx, &order_id).await? else { return Ok(()) };
    // Refundace z modulu reklamací (posledních 10 min) má vlastní e-mail.
    let history = o.get("metadata").and_then(|m| m.get("refund_history")).and_then(Value::as_array).cloned().unwrap_or_default();
    if let Some(last) = history.last() {
        let at = last.get("refunded_at").and_then(Value::as_str).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok());
        if last.get("return_request_id").is_some_and(crate::cart::project::truthy_js) && at.is_some_and(|t| (Utc::now() - t.with_timezone(&Utc)).num_milliseconds().abs() < 10 * 60 * 1000) {
            tracing::info!("[emails] Přeskakuji payment-refunded pro objednávku {order_id} — refundace z modulu reklamací má vlastní e-mail.");
            return Ok(());
        }
    }
    let refunded: f64 = sqlx::query_scalar::<_, Option<f64>>("select sum(amount)::float8 from refund where payment_id = $1 and deleted_at is null").bind(payment_id).fetch_one(&ctx.db).await?.unwrap_or(0.0);
    let cur = s(&pay, "currency_code");
    let en = locale == "en";
    let mut data = super::captured::common(ctx, &o);
    data.insert("refundAmount".into(), json!(customer_email::format_money(refunded, cur, locale)));
    data.insert("originalPaymentAmount".into(), json!(customer_email::format_money(customer_email::to_number(pay.get("amount")), cur, locale)));
    data.insert("paidFor".into(), Value::Array(customer_email::email_line_items(&items, s(&o, "currency_code"), locale)));
    data.insert("refundMethod".into(), json!(if en { "Back to the account the payment came from" } else { "Zpět na účet, ze kterého platba přišla" }));
    data.insert("estimatedRefundTime".into(), json!(if en { "The money usually arrives back within a few working days." } else { "Peníze se obvykle vrátí do několika pracovních dnů." }));
    customer_email::send_customer_email(
        ctx,
        CustomerEmail { template: "payment-refunded".into(), to: s(&o, "email").map(str::to_string), key: format!("refund:{payment_id}"), data, order_id: Some(order_id), locale: Some(locale) },
    )
    .await?;
    Ok(())
}
