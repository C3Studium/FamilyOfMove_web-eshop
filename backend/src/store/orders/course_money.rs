//! Peníze rezervací kurzů (díl „carriers“) — přepis `lib/course-refund.ts`,
//! `lib/course-party-change.ts` a `CourseModuleService.updateReservationPartySize`:
//!
//! - **vrácení** (`refundCourseAmount`): z ComGate plateb rezervace (doplatky od nejnovějšího,
//!   pak prvotní platba) přes `paymentModule.refundPayment` — vratka pod zámkem platby,
//!   poskytovatel (`/refund.json`), stav kolekce. Ne `refundPaymentWorkflow`: kolekce kurzu
//!   nemá objednávku. Zrušení rezervace vrací všechno zachycené (`refunded_at` = nikdy dvakrát).
//! - **změna počtu osob** u zaplacené online rezervace: víc osob = rozpracovaná změna
//!   (`course_payment_request` typu `supplement` + vlastní kolekce a relace ComGate), rezervace
//!   se změní až po zaplacení (`apply_paid_change`); míň osob = hned, rozdíl se vrátí
//!   (záznam `refund`).
//! - náhled změny (`previewCoursePartyChange`) — nic neukládá.

use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    cart::bn::Bn,
    checkout::{dbx, payment, providers},
    db::row_json,
    error::{ApiError, ApiResult},
    jobs::courses as jc,
    provoz::{
        notify::{self, Audience, MerchantNotification},
        Ctx,
    },
};

pub type Obj = Map<String, Value>;

/// JS `Math.round(v * 100) / 100`.
pub fn round2(v: f64) -> f64 {
    ((v * 100.0) + 0.5).floor() / 100.0
}

fn num(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

fn money_raw(v: f64) -> Value {
    json!({ "value": crate::body::js_string(&crate::db::num_json(v)), "precision": 20 })
}

fn dec(v: f64) -> rust_decimal::Decimal {
    rust_decimal::Decimal::try_from(v).unwrap_or_default()
}

/// `listCoursePaymentRequests({ reservation_id }, { order: { created_at: "DESC" } })`.
pub async fn requests(db: &sqlx::PgPool, rid: &str) -> ApiResult<Vec<Obj>> {
    Ok(sqlx::query("select * from course_payment_request where reservation_id = $1 and deleted_at is null order by created_at desc, id desc")
        .bind(rid)
        .fetch_all(db)
        .await?
        .iter()
        .map(row_json)
        .collect())
}

pub async fn reservation(db: &sqlx::PgPool, rid: &str) -> ApiResult<Option<Obj>> {
    Ok(sqlx::query("select * from course_reservation where id = $1 and deleted_at is null").bind(rid).fetch_optional(db).await?.as_ref().map(row_json))
}

/// `cancelPendingSupplements` — nová úprava rozpracovaný doplatek nahrazuje.
pub async fn cancel_pending_supplements(db: &sqlx::PgPool, rid: &str) -> ApiResult<()> {
    for r in requests(db, rid).await?.iter().filter(|r| s(r, "type") == Some("supplement") && s(r, "status") == Some("pending")) {
        sqlx::query("update course_payment_request set status = 'cancelled', updated_at = now() where id = $1").bind(s(r, "id")).execute(db).await?;
    }
    Ok(())
}

/// `pendingCourseChange` — rozpracovaná změna (čekající doplatek).
pub async fn pending_change(db: &sqlx::PgPool, rid: &str) -> ApiResult<Option<Obj>> {
    Ok(requests(db, rid).await?.into_iter().find(|r| s(r, "type") == Some("supplement") && s(r, "status") == Some("pending")))
}

// ── vrácení peněz ──────────────────────────────────────────────────────────────

/// `paymentModule.refundPayment({ payment_id, amount, note })` — bez objednávky.
async fn refund_payment(ctx: &Ctx, payment_id: &str, amount: f64, note: &str) -> ApiResult<()> {
    let db = &ctx.db;
    let pay = sqlx::query("select * from payment where id = $1 and deleted_at is null")
        .bind(payment_id)
        .fetch_optional(db)
        .await?
        .as_ref()
        .map(row_json)
        .ok_or_else(|| ApiError::NotFound(format!("Payment with id: {payment_id} was not found")))?;
    let amount = Bn::from_f64(amount);
    if amount.lte(&Bn::ZERO) {
        return Err(ApiError::Invalid("Refund amount must be greater than 0.".into()));
    }
    let mut tx = db.begin().await?;
    sqlx::query("set local lock_timeout = '3s'").execute(&mut *tx).await?;
    sqlx::query("select id from payment where id = $1 for update").bind(payment_id).execute(&mut *tx).await?;
    let caps = dbx::rows(&mut *tx, "select * from capture where payment_id = $1 and deleted_at is null", payment_id).await?;
    let refs = dbx::rows(&mut *tx, "select * from refund where payment_id = $1 and deleted_at is null", payment_id).await?;
    let captured = caps.iter().fold(Bn::ZERO, |a, c| a.add(payment::bn(c, "amount")));
    let refunded = refs.iter().fold(Bn::ZERO, |a, r| a.add(payment::bn(r, "amount")));
    if captured.sub(refunded.add(amount)).lt(&Bn::ZERO.sub(Bn::parse("0.005").unwrap_or(Bn::ZERO))) {
        return Err(ApiError::Invalid("You cannot refund more than what is captured on the payment.".into()));
    }
    let refund_id = crate::ids::entity_id("ref");
    let mut r = Obj::new();
    r.insert("id".into(), json!(refund_id));
    r.insert("payment_id".into(), json!(payment_id));
    dbx::money(&mut r, "amount", &amount);
    r.insert("created_by".into(), Value::Null);
    r.insert("note".into(), json!(note));
    r.insert("refund_reason_id".into(), Value::Null);
    r.insert("metadata".into(), Value::Null);
    dbx::insert(&mut *tx, "refund", &r).await?;
    tx.commit().await?;
    let data = pay.get("data").cloned().unwrap_or(json!({}));
    match providers::refund(ctx, s(&pay, "provider_id").unwrap_or(""), &data, &amount, &refund_id).await {
        Ok(d) => {
            let mut ch = Obj::new();
            ch.insert("data".into(), Value::Object(d));
            dbx::update(db, "payment", payment_id, &ch).await?;
        }
        Err(e) => {
            sqlx::query("delete from refund where id = $1").bind(&refund_id).execute(db).await?;
            return Err(e);
        }
    }
    payment::maybe_update_collection(db, s(&pay, "payment_collection_id").unwrap_or("")).await?;
    Ok(())
}

/// `refundCourseAmount` — vrátí `amount` z ComGate plateb rezervace; vrací skutečně vrácené.
pub async fn refund_course_amount(ctx: &Ctx, rid: &str, reservation_pc: Option<&str>, amount: f64, note: &str) -> ApiResult<f64> {
    let mut cols: Vec<String> = requests(&ctx.db, rid)
        .await?
        .iter()
        .filter(|r| s(r, "type") == Some("supplement"))
        .filter_map(|r| s(r, "payment_collection_id").filter(|p| !p.is_empty()).map(str::to_string))
        .collect();
    cols.extend(reservation_pc.filter(|p| !p.is_empty()).map(str::to_string));
    let mut left = round2(amount);
    let mut refunded = 0.0;
    for pc in cols {
        if left <= 0.0 {
            break;
        }
        let payments = sqlx::query("select * from payment where payment_collection_id = $1 and deleted_at is null order by created_at, id").bind(&pc).fetch_all(&ctx.db).await?;
        for p in payments.iter().map(row_json) {
            if left <= 0.0 {
                break;
            }
            if !s(&p, "provider_id").unwrap_or("").contains("comgate") {
                continue;
            }
            let pid = s(&p, "id").unwrap_or("").to_string();
            let caps: f64 = sqlx::query_scalar::<_, Option<f64>>("select sum(amount)::float8 from capture where payment_id = $1 and deleted_at is null").bind(&pid).fetch_one(&ctx.db).await?.unwrap_or(0.0);
            let captured = if caps > 0.0 { caps } else if p.get("captured_at").is_some_and(|v| !v.is_null()) { num(p.get("amount")) } else { 0.0 };
            let already: f64 = sqlx::query_scalar::<_, Option<f64>>("select sum(amount)::float8 from refund where payment_id = $1 and deleted_at is null").bind(&pid).fetch_one(&ctx.db).await?.unwrap_or(0.0);
            let refundable = round2(captured - already);
            if refundable <= 0.0 {
                continue;
            }
            let take = round2(refundable.min(left));
            refund_payment(ctx, &pid, take, note).await?;
            refunded = round2(refunded + take);
            left = round2(left - take);
        }
    }
    Ok(refunded)
}

pub enum RefundOutcome {
    /// Vrácená částka (Kč).
    Refunded(f64),
    AlreadyRefunded,
    NoCardPayment,
    Failed,
}

/// `refundCourseReservation` — všechno zachycené zpět (`refunded_at` hlídá „nikdy dvakrát“).
pub async fn refund_reservation(ctx: &Ctx, r: &Obj) -> RefundOutcome {
    if r.get("refunded_at").is_some_and(|v| !v.is_null()) {
        return RefundOutcome::AlreadyRefunded;
    }
    let pc = s(r, "payment_collection_id").filter(|p| !p.is_empty());
    if !(s(r, "payment_method") == Some("online") && s(r, "payment_status") == Some("paid") && pc.is_some()) {
        return RefundOutcome::NoCardPayment;
    }
    let rid = s(r, "id").unwrap_or("").to_string();
    let run: ApiResult<RefundOutcome> = async {
        let mut cols: Vec<String> = pc.map(str::to_string).into_iter().collect();
        cols.extend(requests(&ctx.db, &rid).await?.iter().filter(|q| s(q, "type") == Some("supplement")).filter_map(|q| s(q, "payment_collection_id").map(str::to_string)));
        let amount = jc::net_captured(ctx, &cols).await.map_err(ApiError::Other)?;
        if amount <= 0.0 {
            sqlx::query("update course_reservation set refunded_at = now(), updated_at = now() where id = $1").bind(&rid).execute(&ctx.db).await?;
            jc::sync_course_money(ctx, &rid).await;
            return Ok(RefundOutcome::AlreadyRefunded);
        }
        let name = s(r, "name").unwrap_or_default();
        let refunded = refund_course_amount(ctx, &rid, pc, amount, &format!("Zrušená rezervace kurzu {rid}")).await?;
        if (refunded * 100.0).round() < (amount * 100.0).round() {
            return Err(ApiError::Other(anyhow::anyhow!("vráceno jen {refunded} z {amount} Kč")));
        }
        sqlx::query("update course_reservation set refunded_at = now(), updated_at = now() where id = $1").bind(&rid).execute(&ctx.db).await?;
        jc::sync_course_money(ctx, &rid).await;
        tracing::info!("[kurzy] Rezervace {rid} ({name}) — vráceno {amount} Kč přes ComGate.");
        Ok(RefundOutcome::Refunded(amount))
    }
    .await;
    run.unwrap_or_else(|e| {
        tracing::error!("[kurzy] Automatické vrácení platby rezervace {rid} selhalo: {e}");
        RefundOutcome::Failed
    })
}

// ── změna počtu osob ───────────────────────────────────────────────────────────

/// `PartyChangePreview`.
pub struct Preview {
    pub json: Value,
    pub party_size: i64,
    pub total_price: f64,
    pub paid_amount: f64,
    pub action: &'static str,
    pub amount: f64,
    pub seats_ok: bool,
    pub message: Option<String>,
}

fn places(left: i64) -> &'static str {
    if left == 1 {
        "místo"
    } else if left < 5 {
        "místa"
    } else {
        "míst"
    }
}

/// `quoteFor(partySize, term)` (objemové ceny vypnuté → `single`).
pub fn quote_total(party: i64, term: &Obj) -> f64 {
    round2(num(term.get("price_single")) * party as f64)
}

/// `previewCoursePartyChange` — nic neukládá.
pub async fn preview(db: &sqlx::PgPool, r: &Obj, term: &Obj, party: i64) -> ApiResult<Preview> {
    let rid = s(r, "id").unwrap_or("");
    let others: f64 = sqlx::query_scalar::<_, Option<f64>>(
        "select sum(trunc(party_size))::float8 from course_reservation where term_id = $1 and status = 'active' and deleted_at is null and id <> $2",
    )
    .bind(s(term, "id"))
    .bind(rid)
    .fetch_one(db)
    .await?
    .unwrap_or(0.0);
    let taken = others as i64;
    let capacity = num(term.get("capacity")).trunc() as i64;
    let seats_ok = taken + party <= capacity;
    let left = (capacity - taken).max(0);
    let total = quote_total(party, term);
    let paid_online = s(r, "payment_method") == Some("online") && num(r.get("paid_amount")) > 0.0;
    let paid = if paid_online { round2(num(r.get("paid_amount"))) } else { 0.0 };
    let diff = round2(total - paid);
    let before_party = (num(r.get("party_size")).trunc() as i64).max(1);
    let before_total = round2(num(r.get("total_price")));
    let action = if !paid_online || diff == 0.0 {
        "none"
    } else if diff > 0.0 {
        "supplement"
    } else {
        "refund"
    };
    let amount = if paid_online { diff.abs() } else { 0.0 };
    let message = (!seats_ok).then(|| if left > 0 { format!("Na tento termín zbývá už jen {left} {}.", places(left)) } else { "Tento termín je už plně obsazený.".into() });
    let n = crate::db::num_json;
    let mut j = json!({
        "before_party_size": before_party,
        "before_per_person": n(round2(before_total / before_party as f64)),
        "before_total_price": n(before_total),
        "party_size": party,
        "pricing_tier": "single",
        "per_person": n(round2(num(term.get("price_single")))),
        "total_price": n(total),
        "paid_amount": n(paid),
        "action": action,
        "amount": n(amount),
        "seats_ok": seats_ok,
    });
    if let Some(m) = &message {
        j["message"] = json!(m);
    }
    Ok(Preview { json: j, party_size: party, total_price: total, paid_amount: paid, action, amount, seats_ok, message })
}

/// Doplatek: žádost `supplement`, kolekce a relace ComGate. → (odkaz, částka, id žádosti)
async fn create_supplement(ctx: &Ctx, r: &Obj, term: &Obj, amount: f64, party: i64, total: f64) -> ApiResult<(String, f64, String)> {
    let rid = s(r, "id").unwrap_or("").to_string();
    let req_id = crate::ids::ulid();
    sqlx::query(
        "insert into course_payment_request (id, reservation_id, type, status, amount, raw_amount, party_size, total_price, raw_total_price, created_at, updated_at)
         values ($1, $2, 'supplement', 'pending', $3, $4, $5, $6, $7, now(), now())",
    )
    .bind(&req_id)
    .bind(&rid)
    .bind(dec(amount))
    .bind(money_raw(amount))
    .bind(party as i32)
    .bind(dec(total))
    .bind(money_raw(total))
    .execute(&ctx.db)
    .await?;
    let pc = crate::ids::entity_id("pay_col");
    let mut row = Obj::new();
    row.insert("id".into(), json!(pc));
    row.insert("currency_code".into(), json!("czk"));
    dbx::money(&mut row, "amount", &Bn::from_f64(amount));
    row.insert("status".into(), json!("not_paid"));
    row.insert("metadata".into(), json!({ "course_reservation_id": rid, "course_payment_request_id": req_id }));
    dbx::insert(&ctx.db, "payment_collection", &row).await?;
    let path = |o: &str| super::course_book::reservation_path_ctx(ctx, &rid, o);
    let mut data = json!({
        "method": "ALL",
        "email": r.get("email"),
        "full_name": r.get("name"),
        "country_code": "CZ",
        "label": "Kurz doplatek",
        "name": format!("Doplatek kurzu — {} ({party} os.)", s(term, "title").unwrap_or("")),
        "lang": "cs",
        "category": "OTHER",
        "delivery": "ELECTRONIC_DELIVERY",
        "url_paid": path("paid"),
        "url_cancelled": path("cancelled"),
        "url_pending": path("pending"),
    });
    if let Some(p) = s(r, "phone").filter(|p| !p.is_empty()) {
        data["phone"] = json!(p);
    }
    let customer = s(r, "customer_id").filter(|c| !c.is_empty());
    let session = payment::create_session(ctx, &pc, "pp_comgate_comgate", Some(&data), customer).await?;
    let d = session.get("data").cloned().unwrap_or(Value::Null);
    let url = ["redirectUrl", "redirect", "payment_url"].iter().find_map(|k| d.get(*k).and_then(Value::as_str).filter(|u| u.starts_with("https://")).map(str::to_string));
    let Some(url) = url else {
        sqlx::query("update course_payment_request set status = 'cancelled', note = 'ComGate nevrátil platební odkaz.', updated_at = now() where id = $1").bind(&req_id).execute(&ctx.db).await?;
        return Err(ApiError::Json(axum::http::StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "unexpected_state", "message": "ComGate nevrátil platební odkaz." })));
    };
    sqlx::query("update course_payment_request set payment_collection_id = $2, payment_session_id = $3, payment_url = $4, updated_at = now() where id = $1")
        .bind(&req_id)
        .bind(&pc)
        .bind(session.get("id").and_then(Value::as_str))
        .bind(&url)
        .execute(&ctx.db)
        .await?;
    Ok((url, amount, req_id))
}

/// `startCourseSupplement` — rozpracovaná změna (rezervace se zatím nemění).
pub async fn start_supplement(ctx: &Ctx, r: &Obj, term: &Obj, p: &Preview) -> ApiResult<(String, f64, String)> {
    cancel_pending_supplements(&ctx.db, s(r, "id").unwrap_or("")).await?;
    create_supplement(ctx, r, term, p.amount, p.party_size, p.total_price).await
}

/// `ensureCourseSupplementLink` — živý rozpracovaný doplatek, jinak nový se stejným cílem.
/// `Err(Invalid)` = „U rezervace není co doplácet.“
pub async fn ensure_supplement_link(ctx: &Ctx, r: &Obj, term: &Obj) -> ApiResult<String> {
    let rid = s(r, "id").unwrap_or("");
    let Some(open) = pending_change(&ctx.db, rid).await? else {
        let due = round2(num(r.get("amount_due")));
        if due <= 0.0 {
            return Err(ApiError::Invalid("U rezervace není co doplácet.".into()));
        }
        let party = num(r.get("party_size")).trunc() as i64;
        return Ok(create_supplement(ctx, r, term, due, party, num(r.get("total_price"))).await?.0);
    };
    if let Some(url) = s(&open, "payment_url").filter(|u| !u.is_empty()) {
        let live = match s(&open, "payment_session_id") {
            Some(sid) => {
                let data: Option<Value> = sqlx::query_scalar("select data from payment_session where id = $1").bind(sid).fetch_optional(&ctx.db).await.ok().flatten().flatten();
                match data {
                    Some(d) => crate::jobs::payments::comgate_status(ctx, "pp_comgate_comgate", &d).await.ok().map(|(st, _)| st.to_lowercase()),
                    None => None,
                }
            }
            None => None,
        };
        if live.as_deref() != Some("canceled") {
            return Ok(url.to_string());
        }
    }
    sqlx::query("update course_payment_request set status = 'cancelled', updated_at = now() where id = $1").bind(s(&open, "id")).execute(&ctx.db).await?;
    Ok(create_supplement(ctx, r, term, round2(num(open.get("amount"))), num(open.get("party_size")).trunc() as i64, num(open.get("total_price"))).await?.0)
}

/// `updateReservationPartySize` — termín a rezervace pod zámkem, místa, nová cena.
/// `Err((404|400, zpráva))` jako `MedusaError` v routě.
pub async fn update_party_size(db: &sqlx::PgPool, rid: &str, party: i64) -> ApiResult<Result<Obj, (u16, String)>> {
    let bad = |m: &str| Ok(Err((400u16, m.to_string())));
    if party < 1 {
        return bad("Počet osob musí být alespoň 1.");
    }
    let mut tx = db.begin().await?;
    let Some(found) = sqlx::query("select * from course_reservation where id = $1 and deleted_at is null").bind(rid).fetch_optional(&mut *tx).await?.as_ref().map(row_json) else {
        return Ok(Err((404, "Rezervace nebyla nalezena.".into())));
    };
    if s(&found, "status") != Some("active") {
        return bad("Zrušenou rezervaci už nelze upravit.");
    }
    let Some(term) = sqlx::query("select * from course_term where id = $1 and deleted_at is null for update").bind(s(&found, "term_id")).fetch_optional(&mut *tx).await?.as_ref().map(row_json) else {
        return Ok(Err((404, "Termín kurzu nebyl nalezen.".into())));
    };
    if s(&term, "status") != Some("published") {
        return bad("Tento termín už není možné upravit.");
    }
    let starts = s(&term, "starts_at").and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok());
    if starts.is_none_or(|d| d.with_timezone(&chrono::Utc) <= chrono::Utc::now()) {
        return bad("Tento termín už proběhl nebo právě začíná.");
    }
    let Some(r) = sqlx::query("select * from course_reservation where id = $1 and deleted_at is null for update").bind(rid).fetch_optional(&mut *tx).await?.as_ref().map(row_json) else {
        return bad("Zrušenou rezervaci už nelze upravit.");
    };
    if s(&r, "status") != Some("active") {
        return bad("Zrušenou rezervaci už nelze upravit.");
    }
    if !matches!(s(&r, "payment_method"), Some("on_site" | "online")) {
        return bad("Zaplacenou rezervaci upravíte zrušením (peníze vrátíme na kartu) a novou rezervací — nebo mi zavolejte.");
    }
    let taken: f64 = sqlx::query_scalar("select coalesce(sum(party_size), 0)::float8 from course_reservation where term_id = $1 and status != 'cancelled' and deleted_at is null and id != $2")
        .bind(s(&r, "term_id"))
        .bind(rid)
        .fetch_one(&mut *tx)
        .await?;
    let taken = taken.trunc() as i64;
    let capacity = num(term.get("capacity")).trunc() as i64;
    if taken + party > capacity {
        let left = (capacity - taken).max(0);
        return bad(&if left > 0 { format!("Na tento termín zbývá už jen {left} {}.", places(left)) } else { "Tento termín je už plně obsazený.".into() });
    }
    let total = quote_total(party, &term);
    let reset = s(&r, "payment_method") == Some("online") && s(&r, "payment_status") == Some("pending") && r.get("paid_at").is_none_or(Value::is_null);
    let sql = if reset {
        "update course_reservation set party_size = $2, pricing_tier = 'single', total_price = $3, raw_total_price = $4, payment_collection_id = null, payment_session_id = null, payment_url = null, updated_at = now() where id = $1"
    } else {
        "update course_reservation set party_size = $2, pricing_tier = 'single', total_price = $3, raw_total_price = $4, updated_at = now() where id = $1"
    };
    sqlx::query(sql).bind(rid).bind(party as i32).bind(dec(total)).bind(money_raw(total)).execute(&mut *tx).await?;
    let updated = sqlx::query("select * from course_reservation where id = $1").bind(rid).fetch_one(&mut *tx).await.map(|r| row_json(&r))?;
    tx.commit().await?;
    Ok(Ok(updated))
}

/// `PartyChangeOutcome` (`none` | `supplement` | `refund`).
pub enum Outcome {
    None,
    Supplement { amount: f64, payment_url: String },
    Refund { amount: f64, refunded: bool },
}

impl Outcome {
    pub fn json(&self) -> Value {
        let n = crate::db::num_json;
        match self {
            Outcome::None => json!({ "action": "none" }),
            Outcome::Supplement { amount, payment_url } => json!({ "action": "supplement", "amount": n(*amount), "payment_url": payment_url }),
            Outcome::Refund { amount, refunded } => json!({ "action": "refund", "amount": n(*amount), "refunded": refunded }),
        }
    }
    /// `change` pro e-mail potvrzení.
    pub fn change(&self) -> Option<jc::Change> {
        match self {
            Outcome::None => None,
            Outcome::Supplement { amount, .. } => Some(jc::Change { kind: "supplement", amount: *amount }),
            Outcome::Refund { amount, refunded } => Some(jc::Change { kind: if *refunded { "refund" } else { "refund_manual" }, amount: *amount }),
        }
    }
}

/// `settleCoursePartyChange` — po přepočtu ceny srovná peníze.
pub async fn settle(ctx: &Ctx, rid: &str, term: &Obj) -> ApiResult<Outcome> {
    cancel_pending_supplements(&ctx.db, rid).await?;
    let money = sync_money(ctx, rid).await;
    let Some(r) = reservation(&ctx.db, rid).await? else { return Ok(Outcome::None) };
    let Some((paid, due)) = money else { return Ok(Outcome::None) };
    if s(&r, "payment_method") != Some("online") || paid <= 0.0 {
        return Ok(Outcome::None);
    }
    let total = num(r.get("total_price"));
    if due > 0.0 {
        let mut fresh = r.clone();
        fresh.insert("paid_amount".into(), crate::db::num_json(paid));
        fresh.insert("amount_due".into(), crate::db::num_json(due));
        let url = ensure_supplement_link(ctx, &fresh, term).await?;
        let amount = match pending_change(&ctx.db, rid).await? {
            Some(p) => round2(num(p.get("amount"))),
            None => due,
        };
        return Ok(Outcome::Supplement { amount, payment_url: url });
    }
    let overpaid = round2(paid - total);
    if overpaid <= 0.0 {
        return Ok(Outcome::None);
    }
    let party = num(r.get("party_size")).trunc() as i64;
    let req_id = crate::ids::ulid();
    sqlx::query(
        "insert into course_payment_request (id, reservation_id, type, status, amount, raw_amount, party_size, total_price, raw_total_price, created_at, updated_at)
         values ($1, $2, 'refund', 'pending', $3, $4, $5, $6, $7, now(), now())",
    )
    .bind(&req_id)
    .bind(rid)
    .bind(dec(overpaid))
    .bind(money_raw(overpaid))
    .bind(party as i32)
    .bind(dec(total))
    .bind(money_raw(total))
    .execute(&ctx.db)
    .await?;
    let res: ApiResult<()> = async {
        let refunded = refund_course_amount(ctx, rid, s(&r, "payment_collection_id"), overpaid, &format!("Úprava rezervace kurzu {rid}: {party} os.")).await?;
        let complete = round2(refunded) >= overpaid;
        sqlx::query("update course_payment_request set status = $2, paid_at = case when $3 then now() else null end, note = $4, updated_at = now() where id = $1")
            .bind(&req_id)
            .bind(if complete { "refunded" } else { "failed" })
            .bind(refunded > 0.0)
            .bind((!complete).then(|| format!("Automaticky vráceno {} Kč z {} Kč — zbytek vrátit ručně.", crate::body::js_string(&crate::db::num_json(refunded)), crate::body::js_string(&crate::db::num_json(overpaid)))))
            .execute(&ctx.db)
            .await?;
        jc::sync_course_money(ctx, rid).await;
        if !complete {
            return Err(ApiError::Other(anyhow::anyhow!("vráceno jen {refunded} z {overpaid} Kč")));
        }
        tracing::info!("[kurzy] Rezervace {rid}: po úpravě počtu osob vráceno {overpaid} Kč přes ComGate.");
        Ok(())
    }
    .await;
    match res {
        Ok(()) => Ok(Outcome::Refund { amount: overpaid, refunded: true }),
        Err(e) => {
            let message = match &e {
                ApiError::Other(x) => x.to_string(),
                other => other.to_string(),
            };
            let _ = sqlx::query("update course_payment_request set status = 'failed', note = $2, updated_at = now() where id = $1").bind(&req_id).bind(&message).execute(&ctx.db).await;
            let _ = notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("course-refund-failed:{req_id}"),
                    title: format!("Kurzy: vrácení rozdílu se nepovedlo — {}", s(&r, "name").unwrap_or("")),
                    description: Some(format!(
                        "Zákazník ubral osoby na {party} a má dostat zpět {} Kč.\nAutomatické vrácení přes ComGate selhalo ({message}) — vraťte prosím ručně.",
                        crate::body::js_string(&crate::db::num_json(overpaid))
                    )),
                    audience: Some(Audience::Owner),
                    ..Default::default()
                },
            )
            .await;
            Ok(Outcome::Refund { amount: overpaid, refunded: false })
        }
    }
}

/// `syncCourseMoney` s výsledkem (`paid_amount`, `amount_due`).
pub async fn sync_money(ctx: &Ctx, rid: &str) -> Option<(f64, f64)> {
    jc::sync_course_money(ctx, rid).await;
    let row = sqlx::query("select paid_amount::float8 as p, amount_due::float8 as d from course_reservation where id = $1 and deleted_at is null").bind(rid).fetch_optional(&ctx.db).await.ok().flatten()?;
    Some((row.get::<Option<f64>, _>("p").unwrap_or(0.0), row.get::<Option<f64>, _>("d").unwrap_or(0.0)))
}

/// `applyPaidCourseChange` — doplatek prošel → změna platí; když se termín mezitím zaplnil,
/// doplatek se vrátí a majitelka dostane zprávu. → `applied` | `refunded` | `noop`
pub async fn apply_paid_change(ctx: &Ctx, request: &Obj) -> &'static str {
    let rid = s(request, "reservation_id").unwrap_or("").to_string();
    let Ok(Some(r)) = reservation(&ctx.db, &rid).await else { return "noop" };
    let target = num(request.get("party_size")).trunc() as i64;
    if s(&r, "status") != Some("active") || num(r.get("party_size")).trunc() as i64 == target {
        return "noop";
    }
    match update_party_size(&ctx.db, &rid, target).await {
        Ok(Ok(_)) => "applied",
        other => {
            let message = match other {
                Ok(Err((_, m))) => m,
                Err(e) => e.to_string(),
                Ok(Ok(_)) => String::new(),
            };
            let amount = num(request.get("amount"));
            let refunded = refund_course_amount(ctx, &rid, None, amount, &format!("Doplatek kurzu {rid} — změnu nešlo provést")).await.unwrap_or(0.0);
            let rq = s(request, "id").unwrap_or("").to_string();
            let js = |v: f64| crate::body::js_string(&crate::db::num_json(v));
            let _ = sqlx::query("update course_payment_request set note = $2, updated_at = now() where id = $1")
                .bind(&rq)
                .bind(format!("Změnu nešlo provést ({message}); vráceno {} Kč.", js(refunded)))
                .execute(&ctx.db)
                .await;
            let _ = notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("course-change-failed:{rq}"),
                    title: format!("Kurzy: doplatek zaplacen, ale změna nešla — {}", s(&r, "name").unwrap_or("")),
                    description: Some(
                        [
                            format!("Zákazník doplatil {} Kč za změnu na {target} os., ale změna nešla provést: {message}", js(amount)),
                            if refunded > 0.0 { format!("Doplatek {} Kč se vrátil přes ComGate.", js(refunded)) } else { "Doplatek se nepodařilo vrátit automaticky — vraťte prosím ručně.".into() },
                            "Ozvěte se prosím zákazníkovi.".into(),
                        ]
                        .join("\n"),
                    ),
                    audience: Some(Audience::Owner),
                    urgent: true,
                    ..Default::default()
                },
            )
            .await;
            "refunded"
        }
    }
}
