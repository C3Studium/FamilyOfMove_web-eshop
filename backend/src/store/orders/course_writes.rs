//! Kurzy — zápisy zákazníka (`backend/src/api/store/courses/**`).
//!
//! - `POST /store/courses/waitlist` — žádost o místo na plném termínu: řádek
//!   `course_waitlist`, e-mail `course-request` (received), zvonek + e-mail majitelce.
//! - `POST /store/courses/reservations/:id/cancel` a `/edit` — dveřník
//!   `loadReservationForSelfService` v Rustu (token rezervace, vlastník účtu, nebo
//!   **ověřený** e-mail účtu — viz níž). Pozdní zrušení (< 24 h před začátkem = žádost
//!   o zrušení k posouzení) i skutečné zrušení (vrácení peněz přes ComGate, e-mail, čekatelé)
//!   vyřídí Rust; úprava počtu osob (doplatek / vrácení rozdílu, `course_money.rs`) taky,
//!   včetně náhledu (`/edit/preview`) a zahození rozpracované změny (`/edit/discard`).
//! - Založení rezervace, potvrzení výjimky a platební odkaz jsou v `course_book.rs`.
//!
//! **Záměrná odchylka (bezpečnost):** Medusa pustí k cizí rezervaci každého přihlášeného
//! zákazníka, jehož e-mail se shoduje s e-mailem rezervace — i když ten e-mail nikdy
//! neověřil (účet si může založit kdokoli na cizí adresu). Rust páruje podle e-mailu jen
//! s `metadata.email_verified = true`, stejně jako `GET /store/customers/me/course-reservations`.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};

use super::{course_money as cm, courses::sign_reservation_token, custom::optional_customer, writes::notify_quietly};
use crate::jobs::courses as jc;
use crate::{
    db::row_json,
    error::ApiResult,
    provoz::{
        customer_email::{send_customer_email, CustomerEmail},
        notify::{Audience, MerchantNotification},
    },
    store::catalog::query_pairs,
    AppState,
};

fn msg(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

fn num(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

fn s<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// `formatCourseDate`: `Intl.DateTimeFormat("cs-CZ", {weekday: "long", d. m. yyyy, HH:MM})`.
pub fn format_course_date(v: Option<&Value>) -> String {
    let Some(t) = v.and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()) else {
        return "—".into();
    };
    use chrono::{Datelike, Timelike};
    let p = crate::jobs::cas::prague(t.with_timezone(&Utc));
    const DNY: [&str; 7] = ["pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota", "neděle"];
    format!("{} {}. {}. {} {:02}:{:02}", DNY[p.weekday().num_days_from_monday() as usize], p.day(), p.month(), p.year(), p.hour(), p.minute())
}

/// `areCoursesEnabled`: `courses_enabled !== false` (nečitelné nastavení = zapnuto).
pub(super) async fn courses_enabled(db: &sqlx::PgPool) -> bool {
    match crate::provoz::settings::load(db).await {
        Ok(s) => s.raw.get("courses_enabled") != Some(&Value::Bool(false)),
        Err(_) => true,
    }
}

pub(super) const DISABLED: &str = "Kurzy teď nevypisujeme. Napište nám prosím přes kontaktní formulář a ozveme se, jakmile budou nové termíny.";
const GENERIC: &str = "Zkontrolujte prosím vyplněné údaje — něco chybí, nebo je v jiném tvaru.";

static RECENT: Mutex<Option<HashMap<String, Vec<i64>>>> = Mutex::new(None);

fn within_limit(email: &str, now: i64) -> bool {
    let mut g = RECENT.lock().unwrap_or_else(|p| p.into_inner());
    let map = g.get_or_insert_with(HashMap::new);
    let mut hits: Vec<i64> = map.get(email).cloned().unwrap_or_default().into_iter().filter(|t| now - t < 10 * 60 * 1000).collect();
    if hits.len() >= 5 {
        map.insert(email.into(), hits);
        return false;
    }
    hits.push(now);
    map.insert(email.into(), hits);
    true
}

/// Textové pole zod schématu (trim, min, max, česká hláška u min).
fn text(o: &Map<String, Value>, k: &str, min: usize, max: usize, czech: Option<&str>, required: bool) -> Result<Option<String>, String> {
    match o.get(k) {
        None if required => Err(GENERIC.into()),
        None => Ok(None),
        Some(Value::String(v)) => {
            let t = v.trim().to_string();
            let n = t.encode_utf16().count();
            if n < min {
                return Err(czech.unwrap_or(GENERIC).into());
            }
            if n > max {
                return Err(GENERIC.into());
            }
            Ok(Some(t))
        }
        Some(_) => Err(GENERIC.into()),
    }
}

// ── POST /store/courses/waitlist ───────────────────────────────────────────────

pub async fn waitlist(State(state): State<Arc<AppState>>, bytes: axum::body::Bytes) -> ApiResult<Response> {
    let body = crate::body::parse(&bytes)?;
    let Some(o) = body.as_object() else { return Ok(msg(StatusCode::BAD_REQUEST, GENERIC)) };
    let parsed = (|| -> Result<_, String> {
        let term_id = text(o, "term_id", 1, usize::MAX, None, true)?.unwrap_or_default();
        let name = text(o, "name", 2, 200, Some("Vyplňte prosím jméno."), true)?.unwrap_or_default();
        let email = text(o, "email", 0, 320, None, true)?.unwrap_or_default();
        if !crate::body::is_email(&email) {
            return Err("Zkontrolujte prosím e-mailovou adresu.".into());
        }
        let party = match o.get("party_size") {
            Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f.fract() == 0.0 && (1.0..=30.0).contains(&f)) => n.as_f64().unwrap_or(1.0),
            _ => return Err(GENERIC.into()),
        };
        let phone = text(o, "phone", 6, 40, Some("Zkontrolujte prosím telefon."), true)?.unwrap_or_default();
        let note = text(o, "note", 0, 1000, None, false)?;
        let website = match o.get("website") {
            None => None,
            Some(Value::String(w)) if w.encode_utf16().count() <= 400 => Some(w.clone()),
            _ => return Err(GENERIC.into()),
        };
        Ok((term_id, name, email, party, phone, note, website))
    })();
    let (term_id, name, email, party, phone, note, website) = match parsed {
        Ok(p) => p,
        Err(m) => return Ok(msg(StatusCode::BAD_REQUEST, &m)),
    };
    if website.is_some_and(|w| !w.is_empty()) {
        return Ok((StatusCode::CREATED, Json(json!({ "ok": true }))).into_response());
    }
    if !courses_enabled(&state.db).await {
        return Ok(msg(StatusCode::CONFLICT, DISABLED));
    }
    let email = email.to_lowercase();
    if !within_limit(&email, Utc::now().timestamp_millis()) {
        return Ok(msg(StatusCode::TOO_MANY_REQUESTS, "Přišlo příliš mnoho požadavků krátce po sobě. Zkuste to prosím za chvíli."));
    }
    let term = sqlx::query("select * from course_term where id = $1 and deleted_at is null").bind(&term_id).fetch_optional(&state.db).await?.map(|r| row_json(&r));
    let Some(term) = term.filter(|t| s(t, "status") == Some("published")) else {
        return Ok(msg(StatusCode::NOT_FOUND, "Termín kurzu nebyl nalezen."));
    };
    let starts = s(&term, "starts_at").and_then(|v| DateTime::parse_from_rfc3339(v).ok()).map(|d| d.with_timezone(&Utc));
    if starts.is_none_or(|d| d <= Utc::now()) {
        return Ok(msg(StatusCode::BAD_REQUEST, "Tento termín už proběhl nebo právě začíná."));
    }
    let taken: i64 = sqlx::query_scalar(
        "select coalesce(sum(greatest(trunc(party_size), 0)), 0)::bigint from course_reservation where term_id = $1 and deleted_at is null and status is distinct from 'cancelled'",
    )
    .bind(&term_id)
    .fetch_one(&state.db)
    .await?;
    let free = (num(term.get("capacity")).trunc() as i64 - taken).max(0) as f64;
    if free >= party {
        return Ok(msg(StatusCode::BAD_REQUEST, "Termín má volno — rezervujte rovnou."));
    }
    let existing: bool = sqlx::query_scalar("select exists(select 1 from course_waitlist where term_id = $1 and email = $2 and status = 'waiting' and deleted_at is null)")
        .bind(&term_id)
        .bind(&email)
        .fetch_one(&state.db)
        .await?;
    if existing {
        return Ok((StatusCode::CREATED, Json(json!({ "ok": true }))).into_response());
    }
    let id = crate::ids::ulid();
    let note = note.filter(|n| !n.trim().is_empty());
    sqlx::query(
        "insert into course_waitlist (id, term_id, name, email, phone, note, party_size, status) values ($1, $2, $3, $4, $5, $6, $7, 'waiting')",
    )
    .bind(&id)
    .bind(&term_id)
    .bind(&name)
    .bind(&email)
    .bind(&phone)
    .bind(&note)
    .bind(party as i32)
    .execute(&state.db)
    .await?;

    let ctx = crate::checkout::ctx(&state.db);
    let title = s(&term, "title").unwrap_or_default().to_string();
    let date = format_course_date(term.get("starts_at"));
    let mut data = Map::new();
    data.insert("subject".into(), json!(format!("Žádost o místo na kurzu {title} mám — ozvu se vám")));
    data.insert("variant".into(), json!("received"));
    data.insert("customerName".into(), json!(if name.is_empty() { "Vážený zákazníku".to_string() } else { name.clone() }));
    data.insert("courseTitle".into(), json!(title));
    data.insert("courseDate".into(), json!(date));
    data.insert("courseLocation".into(), term.get("location").cloned().unwrap_or(Value::Null));
    data.insert("partySize".into(), json!(party as i64));
    data.insert("totalAmount".into(), json!(""));
    data.insert("reservationLink".into(), json!(""));
    data.insert("decisionNote".into(), json!(""));
    let _ = send_customer_email(
        &ctx,
        CustomerEmail {
            template: "course-request".into(),
            to: Some(email.clone()),
            key: format!("course-request:received:{id}"),
            data,
            order_id: None,
            locale: None,
        },
    )
    .await;
    let mut desc = vec![format!("{title} · {date}"), format!("{} os. · {name} <{email}>, tel. {phone}", party as i64)];
    if let Some(n) = &note {
        desc.push(format!("Vzkaz: {n}"));
    }
    desc.push("Rozhodněte v administraci: Kurzy → Žádosti o místo (schválit výjimku / zamítnout).".into());
    notify_quietly(
        &state,
        MerchantNotification {
            key: format!("course-request:{id}"),
            title: format!("Kurzy: žádost o místo na plném termínu — {name}"),
            description: Some(desc.join("\n")),
            audience: Some(Audience::Owner),
            email: true,
            ..Default::default()
        },
    )
    .await;
    Ok((StatusCode::CREATED, Json(json!({ "ok": true }))).into_response())
}

// ── dveřník rezervace ──────────────────────────────────────────────────────────

/// `loadReservationForSelfService` s opravou: e-mail účtu se páruje jen ověřený.
async fn self_service(state: &AppState, headers: &axum::http::HeaderMap, id: &str, raw: &[(String, String)]) -> ApiResult<Option<(Map<String, Value>, Map<String, Value>)>> {
    let Some(r) = sqlx::query("select * from course_reservation where id = $1 and deleted_at is null").bind(id).fetch_optional(&state.db).await? else {
        return Ok(None);
    };
    let r = row_json(&r);
    let Some(t) = sqlx::query("select * from course_term where id = $1 and deleted_at is null")
        .bind(s(&r, "term_id").unwrap_or_default())
        .fetch_optional(&state.db)
        .await?
    else {
        return Ok(None);
    };
    let t = row_json(&t);
    let token = super::access::single_param(raw, "token");
    let wanted = sign_reservation_token(state, id);
    if token.is_some_and(|tk| tk.len() == wanted.len() && tk.bytes().zip(wanted.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0) {
        return Ok(Some((r, t)));
    }
    let Some(customer) = optional_customer(state, headers).await.ok().flatten() else { return Ok(None) };
    if s(&r, "customer_id") == Some(customer.as_str()) {
        return Ok(Some((r, t)));
    }
    let row: Option<(Option<String>, Option<Value>)> = sqlx::query_as("select email, metadata from customer where id = $1 and deleted_at is null")
        .bind(&customer)
        .fetch_optional(&state.db)
        .await?;
    let verified = row
        .filter(|(_, m)| m.as_ref().and_then(|m| m.get("email_verified")) == Some(&Value::Bool(true)))
        .and_then(|(e, _)| e)
        .map(|e| e.trim().to_lowercase());
    if verified.is_some_and(|e| !e.is_empty() && s(&r, "email") == Some(e.as_str())) {
        return Ok(Some((r, t)));
    }
    Ok(None)
}

/// `isBeforeSelfServiceCutoff`: nejpozději 24 h před začátkem.
fn before_cutoff(starts_at: Option<&Value>, now: DateTime<Utc>) -> bool {
    starts_at
        .and_then(Value::as_str)
        .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
        .is_some_and(|d| now < d.with_timezone(&Utc) - Duration::hours(24))
}

// ── POST /store/courses/reservations/:id/cancel ────────────────────────────────

pub async fn cancel(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 2 * 1024 * 1024).await.unwrap_or_default();
    let Some((r, term)) = self_service(&state, &parts.headers, &id, &raw).await? else {
        return Ok(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
    };
    if s(&r, "status") == Some("cancelled") {
        return Ok(msg(StatusCode::BAD_REQUEST, "Rezervace už je zrušená."));
    }
    if s(&term, "status") != Some("published") {
        return Ok(msg(StatusCode::BAD_REQUEST, "Tento termín už není v nabídce — rezervaci vyřešíme spolu, ozvěte se mi prosím."));
    }
    if before_cutoff(term.get("starts_at"), Utc::now()) {
        let _ = (parts, bytes);
        return cancel_now(&state, &id, &term).await;
    }
    if s(&r, "cancel_request_status") == Some("pending") {
        return Ok(Json(json!({
            "status": "request_pending",
            "message": "Žádost o zrušení už evidujeme — ozveme se vám, jakmile ji vyřídíme.",
        }))
        .into_response());
    }
    let body = crate::body::parse(&bytes).unwrap_or(Value::Null);
    let note: Option<String> = body
        .get("reason")
        .and_then(Value::as_str)
        .map(|r| r.trim().chars().collect::<Vec<_>>())
        .map(|c| {
            // `.slice(0, 1000)` po UTF-16 jednotkách.
            let s: String = c.into_iter().collect();
            super::denik::js_slice(&s, 1000)
        })
        .filter(|n| !n.is_empty());
    sqlx::query(
        "update course_reservation set cancel_request_status = 'pending', cancel_requested_at = now(), cancel_request_note = $2,
                cancel_decided_at = null, cancel_decision_note = null, updated_at = now() where id = $1",
    )
    .bind(&id)
    .bind(&note)
    .execute(&state.db)
    .await?;
    let party = num(r.get("party_size"));
    let name = s(&r, "name").unwrap_or_default();
    let email = s(&r, "email").filter(|e| !e.is_empty()).map(|e| format!(" <{e}>")).unwrap_or_default();
    let phone = s(&r, "phone").filter(|p| !p.is_empty()).map(|p| format!(", tel. {p}")).unwrap_or_default();
    notify_quietly(
        &state,
        MerchantNotification {
            key: format!("course-cancel-request:{id}"),
            title: format!("Kurzy: žádost o zrušení — {name}"),
            description: Some(
                [
                    format!("{} · {}", s(&term, "title").unwrap_or_default(), format_course_date(term.get("starts_at"))),
                    format!("{} os. · {name}{email}{phone}", crate::body::js_string(&crate::db::num_json(party))),
                    if s(&r, "payment_status") == Some("paid") {
                        "Zaplaceno — při schválení rozhodnete, jestli peníze vrátit.".to_string()
                    } else {
                        "Nezaplaceno.".to_string()
                    },
                    note.as_ref().map(|n| format!("Důvod: {n}")).unwrap_or_else(|| "Důvod neuveden.".into()),
                    "Vyřídíte v Kurzech v záložce „Žádosti o zrušení“.".into(),
                ]
                .join("\n"),
            ),
            audience: Some(Audience::Owner),
            email: true,
            ..Default::default()
        },
    )
    .await;
    Ok(Json(json!({
        "status": "request_created",
        "message": "Do začátku kurzu zbývá méně než 24 hodin, takže zrušení posoudíme osobně. Žádost jsme přijali a ozveme se vám.",
    }))
    .into_response())
}

// ── POST /store/courses/reservations/:id/edit ──────────────────────────────────

const TOO_LATE: &str = "Do kurzu zbývá méně než 24 hodin — zavolejte mi prosím.";

/// Tělo `{ party_size: 1–30 }` (`EditSchema`), jinak `None`.
fn party_of(bytes: &axum::body::Bytes) -> Option<i64> {
    crate::body::parse(bytes)
        .ok()
        .and_then(|b| b.get("party_size").and_then(Value::as_f64))
        .filter(|p| p.fract() == 0.0 && (1.0..=30.0).contains(p))
        .map(|p| p as i64)
}

fn pctx(state: &AppState) -> crate::provoz::Ctx {
    crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

/// Rezervace a termín jako struktury e-mailů (`jobs::courses`).
async fn mail_objects(ctx: &crate::provoz::Ctx, id: &str) -> Option<(jc::Reservation, jc::Term)> {
    let r = jc::reservations_where(ctx, "id = $1", &[&id.to_string()]).await.ok()?.into_iter().next()?;
    let t = jc::term_by_id(ctx, &r.term_id).await.ok()??;
    Some((r, t))
}

/// Úprava počtu osob: méně / na místě = hned (vrácení rozdílu), víc u zaplacené = rozpracovaná
/// změna s doplatkem (`lib/course-party-change.ts`).
pub async fn edit(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 2 * 1024 * 1024).await.unwrap_or_default();
    // `EditSchema` se kontroluje před dveřníkem (jako v Meduse).
    let Some(party) = party_of(&bytes) else {
        return Ok(msg(StatusCode::BAD_REQUEST, "Zadejte prosím počet osob od 1 do 30."));
    };
    let Some((r, term)) = self_service(&state, &parts.headers, &id, &raw).await? else {
        return Ok(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
    };
    if s(&r, "status") == Some("cancelled") {
        return Ok(msg(StatusCode::BAD_REQUEST, "Zrušenou rezervaci už nelze upravit."));
    }
    if s(&term, "status") != Some("published") {
        return Ok(msg(StatusCode::BAD_REQUEST, "Tento termín už není možné upravit."));
    }
    if !before_cutoff(term.get("starts_at"), Utc::now()) {
        return Ok(msg(StatusCode::BAD_REQUEST, TOO_LATE));
    }
    if !(s(&r, "status") == Some("active") && matches!(s(&r, "payment_method"), Some("on_site" | "online"))) {
        return Ok(msg(StatusCode::BAD_REQUEST, "Zaplacenou rezervaci upravíte zrušením (peníze vrátíme na kartu) a novou rezervací — nebo mi zavolejte."));
    }
    let n = crate::db::num_json;
    if num(r.get("party_size")).trunc() as i64 == party {
        let _ = cm::cancel_pending_supplements(&state.db, &id).await;
        return Ok(Json(json!({
            "ok": true,
            "reservation": { "id": id, "party_size": party, "pricing_tier": r.get("pricing_tier"), "total_price": n(num(r.get("total_price"))) },
        }))
        .into_response());
    }
    let ctx = pctx(&state);
    let preview = cm::preview(&state.db, &r, &term, party).await?;
    if !preview.seats_ok {
        return Ok(msg(StatusCode::BAD_REQUEST, preview.message.as_deref().unwrap_or("Tolik míst na termínu není.")));
    }
    if preview.action == "supplement" {
        return Ok(match cm::start_supplement(&ctx, &r, &term, &preview).await {
            Ok((url, _, req_id)) => {
                if s(&r, "email").is_some_and(|e| !e.is_empty()) {
                    if let Some((mut mr, mt)) = mail_objects(&ctx, &id).await {
                        mr.party_size = preview.party_size;
                        mr.total_price = preview.total_price;
                        mr.paid_amount = preview.paid_amount;
                        mr.amount_due = preview.amount;
                        let change = jc::Change { kind: "supplement", amount: preview.amount };
                        let _ = jc::send_confirmed_change(&ctx, &mr, &mt, jc::Variant::Paid, None, Some(format!("course-change-pending:{req_id}")), Some(change)).await;
                    }
                }
                Json(json!({
                    "ok": true,
                    "reservation": {
                        "id": id,
                        "party_size": num(r.get("party_size")).trunc() as i64,
                        "pricing_tier": r.get("pricing_tier"),
                        "total_price": n(num(r.get("total_price"))),
                        "paid_amount": n(num(r.get("paid_amount"))),
                        "amount_due": n(num(r.get("amount_due"))),
                    },
                    "pending_change": { "party_size": preview.party_size, "total_price": n(preview.total_price), "amount": n(preview.amount) },
                    "change": { "action": "supplement", "amount": n(preview.amount) },
                    "payment_url": url,
                }))
                .into_response()
            }
            Err(e) => {
                tracing::error!("[kurzy] Doplatek k rezervaci {id} se nepodařilo založit: {e}");
                msg(StatusCode::BAD_GATEWAY, "Platbu doplatku se teď nepodařilo založit. Zkuste to prosím za chvíli.")
            }
        });
    }
    let updated = match cm::update_party_size(&state.db, &id, party).await? {
        Ok(u) => u,
        Err((code, m)) => return Ok(msg(if code == 404 { StatusCode::NOT_FOUND } else { StatusCode::BAD_REQUEST }, &m)),
    };
    let outcome = match cm::settle(&ctx, &id, &term).await {
        Ok(o) => o,
        Err(e) => {
            tracing::error!("[kurzy] Úprava rezervace {id}: rozdíl se nepodařilo vyřídit: {e}");
            cm::Outcome::None
        }
    };
    let (paid, due) = cm::sync_money(&ctx, &id).await.unwrap_or((0.0, 0.0));
    if s(&r, "email").is_some_and(|e| !e.is_empty()) {
        if let Some((mut mr, mt)) = mail_objects(&ctx, &id).await {
            mr.paid_amount = paid;
            mr.amount_due = due;
            let variant = if s(&r, "payment_method") == Some("on_site") {
                jc::Variant::OnSite
            } else if paid > 0.0 {
                jc::Variant::Paid
            } else {
                jc::Variant::AwaitingPayment
            };
            let _ = jc::send_confirmed_change(&ctx, &mr, &mt, variant, None, Some(format!("course-confirm:updated:{id}:{party}")), outcome.change()).await;
        }
    }
    let js = |v: f64| crate::body::js_string(&n(v));
    let money_line = match &outcome {
        cm::Outcome::Supplement { amount, .. } => format!("Doplatek {} Kč — zákazník platí kartou.", js(*amount)),
        cm::Outcome::Refund { amount, refunded: true } => format!("Vráceno {} Kč přes ComGate.", js(*amount)),
        cm::Outcome::Refund { amount, .. } => format!("Vrátit {} Kč — automaticky se nepovedlo, vraťte ručně.", js(*amount)),
        cm::Outcome::None => "Bez platby (na místě / ještě nezaplaceno).".into(),
    };
    notify_quietly(
        &state,
        MerchantNotification {
            key: format!("course-edit:{id}:{party}:{}", Utc::now().timestamp_millis()),
            title: format!("Kurzy: změna počtu osob — {}", s(&r, "name").unwrap_or_default()),
            description: Some(
                [
                    format!("{}: {} → {party} os., cena {} Kč.", s(&term, "title").unwrap_or_default(), num(r.get("party_size")).trunc() as i64, js(num(updated.get("total_price")))),
                    money_line,
                ]
                .join("\n"),
            ),
            audience: Some(Audience::Owner),
            ..Default::default()
        },
    )
    .await;
    let mut body = json!({
        "ok": true,
        "reservation": {
            "id": updated.get("id"),
            "party_size": num(updated.get("party_size")).trunc() as i64,
            "pricing_tier": updated.get("pricing_tier"),
            "total_price": n(num(updated.get("total_price"))),
            "paid_amount": n(paid),
            "amount_due": n(due),
        },
        "change": outcome.json(),
    });
    if let cm::Outcome::Supplement { payment_url, .. } = &outcome {
        body["payment_url"] = json!(payment_url);
    }
    Ok(Json(body).into_response())
}

/// `POST /store/courses/reservations/:id/edit/preview` — náhled změny počtu osob (nic neukládá).
pub async fn edit_preview(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 2 * 1024 * 1024).await.unwrap_or_default();
    let Some(party) = party_of(&bytes) else {
        return Ok(msg(StatusCode::BAD_REQUEST, "Zadejte prosím počet osob od 1 do 30."));
    };
    let Some((r, term)) = self_service(&state, &parts.headers, &id, &raw).await?.filter(|(r, _)| s(r, "status") == Some("active")) else {
        return Ok(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
    };
    let p = cm::preview(&state.db, &r, &term, party).await?;
    let mut res = Json(json!({ "preview": p.json })).into_response();
    res.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
    Ok(res)
}

/// `POST /store/courses/reservations/:id/edit/discard` — zrušit rozpracovanou změnu (doplatek).
pub async fn edit_discard(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let (parts, _) = req.into_parts();
    if self_service(&state, &parts.headers, &id, &raw).await?.is_none() {
        return Ok(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
    }
    cm::cancel_pending_supplements(&state.db, &id).await?;
    Ok(Json(json!({ "ok": true })).into_response())
}

/// Skutečné zrušení rezervace zákazníkem (> 24 h před začátkem): atomicky zrušit, vrátit
/// zachycené peníze (ComGate), e-mail se správným příběhem peněz, čekatelé, zpráva majitelce.
async fn cancel_now(state: &AppState, id: &str, term: &Map<String, Value>) -> ApiResult<Response> {
    let row = sqlx::query(
        "update course_reservation set status = 'cancelled', cancelled_at = now(), cancel_reason = 'customer', updated_at = now()
          where id = $1 and deleted_at is null and status = 'active' returning *",
    )
    .bind(id)
    .fetch_optional(&state.db)
    .await?;
    let Some(c) = row.as_ref().map(row_json) else {
        return Ok(msg(StatusCode::BAD_REQUEST, "Rezervace už je zrušená."));
    };
    let ctx = pctx(state);
    let paid_online = s(&c, "payment_method") == Some("online") && (s(&c, "payment_status") == Some("paid") || c.get("paid_at").is_some_and(|v| !v.is_null()));
    let refunded = if paid_online { matches!(cm::refund_reservation(&ctx, &c).await, cm::RefundOutcome::Refunded(_) | cm::RefundOutcome::AlreadyRefunded) } else { false };
    if s(&c, "email").is_some_and(|e| !e.is_empty()) {
        if let Some((mr, mt)) = mail_objects(&ctx, id).await {
            let mut data = jc::base_data(&ctx, &mr, &mt);
            data.insert("variant".into(), json!(if !paid_online { "unpaid" } else if refunded { "refunded" } else { "manual_refund" }));
            data.insert("cancelledByCustomer".into(), json!(true));
            if let Err(e) = jc::send(&ctx, "course-reservation-cancelled", mr.email.clone(), format!("course-cancelled:{id}"), data).await {
                tracing::error!("[kurzy] E-mail o zrušení rezervace {id} se nepodařilo odeslat: {e}");
            }
        }
    }
    let term_id = s(&c, "term_id").or(s(term, "id")).unwrap_or_default().to_string();
    if let Err(e) = jc::notify_waitlist(&ctx, &term_id).await {
        tracing::error!("[kurzy] Upozornění čekatelů po zrušení rezervace {id} selhalo: {e}");
    }
    let name = s(&c, "name").unwrap_or_default();
    let email = s(&c, "email").filter(|e| !e.is_empty()).map(|e| format!(" <{e}>")).unwrap_or_default();
    let phone = s(&c, "phone").filter(|p| !p.is_empty()).map(|p| format!(", tel. {p}")).unwrap_or_default();
    notify_quietly(
        state,
        MerchantNotification {
            key: format!("course-res-customer-cancel:{id}"),
            title: format!("Kurzy: zákazník zrušil rezervaci — {name}"),
            description: Some(
                [
                    format!("{} · {}", s(term, "title").unwrap_or_default(), format_course_date(term.get("starts_at"))),
                    format!("{} os. · {name}{email}{phone}", crate::body::js_string(&crate::db::num_json(num(c.get("party_size"))))),
                    if !paid_online {
                        "Nebylo zaplaceno online — není co vracet.".to_string()
                    } else if refunded {
                        "Peníze vráceny automaticky.".to_string()
                    } else {
                        "Zaplaceno kartou — vraťte prosím peníze ručně.".to_string()
                    },
                ]
                .join("\n"),
            ),
            audience: Some(Audience::Owner),
            email: true,
            ..Default::default()
        },
    )
    .await;
    jc::sync_course_money(&ctx, id).await;
    Ok(Json(json!({ "ok": true, "refunded": paid_online && refunded, "needs_manual_refund": paid_online && !refunded })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn datum_kurzu_jako_intl() {
        assert_eq!(format_course_date(Some(&json!("2026-12-12T09:00:00.000Z"))), "sobota 12. 12. 2026 10:00");
        assert_eq!(format_course_date(None), "—");
    }
}
