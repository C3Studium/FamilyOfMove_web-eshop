//! Kurzy pro zákazníka — čtecí část (`backend/src/api/store/courses/**`,
//! `store/customers/me/course-reservations`):
//!
//! - `GET /store/courses/terms` — vypsané budoucí termíny s volnými místy,
//! - `GET /store/courses/terms/:id/quote` — cena za počet osob (`modules/course/pricing`),
//! - `GET /store/courses/reservations/:id?token=` — rezervace z odkazu v e-mailu,
//! - `GET /store/customers/me/course-reservations` — rezervace přihlášeného zákazníka.
//!
//! Rezervace s rozpracovanou online platbou / doplatkem (`hasOpenOnlinePayment`,
//! `hasOpenSupplement`, čekající `course_payment_request`): GET se zeptá platební brány
//! a zaplacené zachytí (`jobs::courses`), jen se zápisem (`ENGINE_WRITE`).

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Map, Value};

use super::custom::{amount, js, truthy};
use crate::{
    auth::context::AuthContext,
    db::row_json,
    error::ApiResult,
    store::catalog::query_pairs,
    AppState,
};

fn num(m: &Map<String, Value>, k: &str) -> f64 {
    amount(m, k).unwrap_or(0.0)
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn has_child_pricing(term: &Map<String, Value>) -> bool {
    num(term, "price_child") > 0.0
}

fn child_max_age(term: &Map<String, Value>) -> f64 {
    let v = num(term, "child_max_age").trunc();
    if v > 0.0 {
        v
    } else {
        15.0
    }
}

/// `seatsTaken`: osoby ve všech nezrušených rezervacích.
fn seats_taken(reservations: &[Map<String, Value>]) -> f64 {
    reservations
        .iter()
        .filter(|r| r.get("status").and_then(Value::as_str) != Some("cancelled"))
        .map(|r| num(r, "party_size").trunc().max(0.0))
        .sum()
}

fn seats_left(term: &Map<String, Value>, reservations: &[Map<String, Value>]) -> f64 {
    (num(term, "capacity").trunc() - seats_taken(reservations)).max(0.0)
}

async fn reservations_of(db: &sqlx::PgPool, term_ids: &[String]) -> ApiResult<Vec<Map<String, Value>>> {
    Ok(sqlx::query("select * from course_reservation where term_id = any($1) and deleted_at is null order by id")
        .bind(term_ids)
        .fetch_all(db)
        .await?
        .iter()
        .map(row_json)
        .collect())
}

/// `GET /store/courses/terms`.
pub async fn terms(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let terms: Vec<Map<String, Value>> = sqlx::query(
        "select * from course_term where status = 'published' and starts_at > now() and deleted_at is null order by starts_at asc",
    )
    .fetch_all(&state.db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let ids: Vec<String> = terms.iter().filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string)).collect();
    let reservations = reservations_of(&state.db, &ids).await?;
    let out: Vec<Value> = terms
        .iter()
        .map(|t| {
            let own: Vec<Map<String, Value>> =
                reservations.iter().filter(|r| r.get("term_id") == t.get("id")).cloned().collect();
            let left = seats_left(t, &own);
            let child = has_child_pricing(t);
            json!({
                "id": t.get("id"),
                "title": t.get("title"),
                "location": t.get("location"),
                "starts_at": t.get("starts_at"),
                "duration_minutes": t.get("duration_minutes").cloned().unwrap_or(Value::Null),
                "capacity": js(num(t, "capacity").trunc()),
                "seats_taken": js(seats_taken(&own)),
                "seats_left": js(left),
                "sold_out": left <= 0.0,
                "price_single": js(num(t, "price_single")),
                // Množstevní ceny jsou vypnuté (`volumePricingOn` = false).
                "price_two": null,
                "group_min": null,
                "price_group_per_person": null,
                "price_child": if child { js(num(t, "price_child")) } else { Value::Null },
                "child_max_age": if child { js(child_max_age(t)) } else { Value::Null },
            })
        })
        .collect();
    Ok(Json(json!({ "terms": out })).into_response())
}

/// `Math.trunc(Number(x))` z parametru dotazu (pole / chybějící = NaN).
fn query_number(raw: &[(String, String)], key: &str) -> Option<f64> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == key).map(|(_, v)| v).collect();
    let [one] = vals.as_slice() else { return None };
    let t = one.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    t.parse::<f64>().ok().filter(|f| f.is_finite()).map(f64::trunc)
}

/// `GET /store/courses/terms/:id/quote?party_size=&children=`.
pub async fn quote(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let party = match query_number(&raw, "party_size") {
        Some(p) if (1.0..=100.0).contains(&p) => p,
        _ => return Ok((StatusCode::BAD_REQUEST, Json(json!({ "message": "Počet osob musí být alespoň 1." }))).into_response()),
    };
    let term = sqlx::query("select * from course_term where id = $1 and status = 'published' and deleted_at is null")
        .bind(&id)
        .fetch_optional(&state.db)
        .await?
        .map(|r| row_json(&r));
    let future = |t: &Map<String, Value>| {
        t.get("starts_at")
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .is_some_and(|s| s.timestamp_millis() > chrono::Utc::now().timestamp_millis())
    };
    let Some(term) = term.filter(future) else {
        return Ok((StatusCode::NOT_FOUND, Json(json!({ "message": "Termín kurzu nebyl nalezen." }))).into_response());
    };
    let children = query_number(&raw, "children").unwrap_or(0.0);
    let children = children.max(0.0).min(party);
    let per_person = num(&term, "price_single");
    let per_child = if has_child_pricing(&term) { num(&term, "price_child") } else { per_person };
    let reservations = reservations_of(&state.db, std::slice::from_ref(&id)).await?;
    Ok(Json(json!({
        "term_id": term.get("id"),
        "party_size": js(party),
        "children": js(children),
        "tier": "single",
        "per_person": js(round2(per_person)),
        "child_per_person": js(round2(per_child)),
        "total": js(round2(per_person * (party - children) + per_child * children)),
        "seats_left": js(seats_left(&term, &reservations)),
    }))
    .into_response())
}

/// Token rezervace (`lib/course-reservation-link.ts`): HMAC `course-reservation:<id>`.
pub fn sign_reservation_token(state: &AppState, id: &str) -> String {
    use hmac::{Hmac, Mac};
    let secret = if !state.cfg.jwt_secret.is_empty() { &state.cfg.jwt_secret } else { &state.cfg.cookie_secret };
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere libovolný klíč");
    mac.update(format!("course-reservation:{id}").as_bytes());
    let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
    hex[..32].to_string()
}

fn verify_reservation_token(state: &AppState, id: &str, token: Option<&str>) -> bool {
    let Some(token) = token.filter(|t| !t.is_empty()) else { return false };
    let wanted = sign_reservation_token(state, id);
    token.len() == wanted.len() && token.bytes().zip(wanted.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
}

/// Rezervace + termín (nesmazaný), jako `listCourseReservations({id}, {relations: ["term"]})`.
async fn reservation_with_term(db: &sqlx::PgPool, id: &str) -> ApiResult<Option<(Map<String, Value>, Map<String, Value>)>> {
    let Some(r) = sqlx::query("select * from course_reservation where id = $1 and deleted_at is null")
        .bind(id)
        .fetch_optional(db)
        .await?
        .map(|r| row_json(&r))
    else {
        return Ok(None);
    };
    let term = sqlx::query("select * from course_term where id = $1 and deleted_at is null")
        .bind(r.get("term_id").and_then(Value::as_str).unwrap_or_default())
        .fetch_optional(db)
        .await?
        .map(|t| row_json(&t));
    Ok(term.map(|t| (r, t)))
}

fn term_json(t: &Map<String, Value>) -> Value {
    json!({
        "id": t.get("id"),
        "title": t.get("title"),
        "location": t.get("location"),
        "starts_at": t.get("starts_at"),
        "duration_minutes": t.get("duration_minutes").cloned().unwrap_or(Value::Null),
        "status": t.get("status"),
    })
}

fn str_of<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

const CHECK_EVERY: Duration = Duration::from_millis(2000);
/// Kolik počkat, než se po zachycení zapíše „zaplaceno“ (ms).
const SETTLE_WAIT_MS: [u64; 4] = [300, 500, 700, 1000];

/// `lastCheck` — kdy a s jakým stavem brány se rezervace naposledy ověřovala.
fn last_check() -> &'static Mutex<HashMap<String, (Instant, Option<String>)>> {
    static LAST: OnceLock<Mutex<HashMap<String, (Instant, Option<String>)>>> = OnceLock::new();
    LAST.get_or_init(Default::default)
}

/// `checkCourseReservationPayment(reservation s termínem)` → (zachyceno, stav brány); chyba = (false, None).
async fn check_payment(ctx: &crate::provoz::Ctx, id: &str) -> (bool, Option<String>) {
    use crate::jobs::courses as jc;
    let res: anyhow::Result<(bool, Option<String>)> = async {
        let Some(r) = jc::reservations_where(ctx, "id = $1", &[&id.to_string()]).await?.into_iter().next() else { return Ok((false, None)) };
        let term = jc::term_by_id(ctx, &r.term_id).await?;
        jc::check_reservation_payment(ctx, &r, term.as_ref()).await
    }
    .await;
    res.unwrap_or((false, None))
}

/// `GET /store/courses/reservations/:id?token=` — rezervace z odkazu; u otevřené online platby
/// nebo doplatku se nejdřív zeptá brány a zaplacené zachytí (`checkCourseReservationPayment`,
/// `checkCourseSupplementPayments`), pak chvíli počká na zápis „zaplaceno“.
pub async fn reservation(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let tokens: Vec<&String> = raw.iter().filter(|(k, _)| k == "token").map(|(_, v)| v).collect();
    let token = match tokens.as_slice() {
        [one] => Some(one.as_str()),
        _ => None,
    };
    let not_found = || (StatusCode::NOT_FOUND, Json(json!({ "message": "Rezervace nebyla nalezena." }))).into_response();
    if !verify_reservation_token(&state, &id, token) {
        return not_found();
    }
    let loaded = match reservation_with_term(&state.db, &id).await {
        Ok(l) => l,
        Err(e) => return e.into_response(),
    };
    let Some((mut r, mut t)) = loaded else { return not_found() };
    let online_open = |r: &Map<String, Value>| {
        str_of(r, "payment_method") == Some("online")
            && str_of(r, "payment_status") != Some("paid")
            && str_of(r, "status") != Some("cancelled")
            && r.get("payment_session_id").is_some_and(truthy)
    };
    let supplement_open = |r: &Map<String, Value>| {
        str_of(r, "payment_method") == Some("online")
            && str_of(r, "payment_status") == Some("paid")
            && str_of(r, "status") != Some("cancelled")
            && num(r, "amount_due") > 0.0
    };
    let pending_of = |db: sqlx::PgPool, id: String| async move { super::course_money::pending_change(&db, &id).await.ok().flatten() };

    // Rychlé potvrzení platby (`lastCheck`, nejvýš jeden dotaz na bránu za 2 s na rezervaci).
    // Zachytí se jen se zápisem (`ENGINE_WRITE`), jinak to dožene dohledový job.
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let now = Instant::now();
    let previous = last_check().lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned();
    let recent = previous.as_ref().is_some_and(|(at, _)| now.duration_since(*at) < CHECK_EVERY);
    let mut gateway_status: Option<String> = None;
    let mut pending = pending_of(state.db.clone(), id.clone()).await;
    if (supplement_open(&r) || pending.is_some()) && !recent {
        last_check().lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), (now, None));
        let captured = state.cfg.writes && crate::jobs::courses::check_supplements(&ctx, &id).await.unwrap_or(false);
        if captured {
            for wait in SETTLE_WAIT_MS {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                if let Ok(Some((fr, ft))) = reservation_with_term(&state.db, &id).await {
                    (r, t) = (fr, ft);
                }
                pending = pending_of(state.db.clone(), id.clone()).await;
                if pending.is_none() && !supplement_open(&r) {
                    break;
                }
            }
        } else {
            pending = pending_of(state.db.clone(), id.clone()).await;
        }
    } else if online_open(&r) && recent {
        gateway_status = previous.and_then(|(_, s)| s);
    } else if online_open(&r) {
        {
            let mut lc = last_check().lock().unwrap_or_else(|e| e.into_inner());
            if lc.len() > 500 {
                lc.clear();
            }
        }
        let (captured, status) = if state.cfg.writes { check_payment(&ctx, &id).await } else { (false, None) };
        gateway_status = status.clone();
        last_check().lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), (now, status));
        if captured {
            for wait in SETTLE_WAIT_MS {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                if let Ok(Some((fr, ft))) = reservation_with_term(&state.db, &id).await {
                    (r, t) = (fr, ft);
                }
                if str_of(&r, "payment_status") == Some("paid") {
                    break;
                }
            }
        }
    }
    let pending_change = match &pending {
        Some(p) => json!({
            "party_size": js(num(p, "party_size").trunc()),
            "total_price": js(num(p, "total_price")),
            "amount": js(num(p, "amount")),
        }),
        None => Value::Null,
    };
    let gateway_status = if str_of(&r, "payment_status") == Some("paid") { None } else { gateway_status };
    Json(json!({
        "reservation": {
            "id": r.get("id"),
            "name": r.get("name"),
            "party_size": r.get("party_size"),
            "pricing_tier": r.get("pricing_tier"),
            "total_price": js(num(&r, "total_price")),
            "payment_method": r.get("payment_method"),
            "payment_status": r.get("payment_status"),
            "payment_choice_pending": r.get("payment_choice_pending").is_some_and(truthy),
            "pending_change": pending_change,
            "paid_amount": js(num(&r, "paid_amount")),
            "amount_due": js(num(&r, "amount_due")),
            "gateway_status": gateway_status,
            "status": r.get("status"),
            "cancel_reason": r.get("cancel_reason").cloned().unwrap_or(Value::Null),
            "refunded_at": r.get("refunded_at").cloned().unwrap_or(Value::Null),
            "invoice_pdf_url": r.get("idoklad_pdf_url").cloned().unwrap_or(Value::Null),
            "term": term_json(&t),
        }
    }))
    .into_response()
}

/// `GET /store/customers/me/course-reservations`.
///
/// ZÁMĚRNÝ ROZDÍL proti Meduse (bezpečnost): rezervace hosta se k účtu přiřadí podle
/// e-mailu jen když má účet e-mail ověřený (`metadata.email_verified`). Medusa páruje
/// i neověřený účet — kdo si založí účet s cizí adresou, dostal by tokeny k cizím
/// rezervacím (a mohl je stornovat / měnit). Stejné pravidlo jako připojení
/// objednávek hosta (`pripojit-objednavky-hosta`, až po ověření e-mailu).
pub async fn my_reservations(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>) -> ApiResult<Response> {
    let customer_id = ctx.actor_id();
    if customer_id.is_empty() {
        return Ok((StatusCode::UNAUTHORIZED, Json(json!({ "message": "Unauthorized" }))).into_response());
    }
    let customer = sqlx::query("select email, metadata from customer where id = $1 and deleted_at is null")
        .bind(customer_id)
        .fetch_optional(&state.db)
        .await?
        .map(|r| row_json(&r));
    let email = customer
        .as_ref()
        .filter(|c| c.get("metadata").and_then(|m| m.get("email_verified")) == Some(&Value::Bool(true)))
        .and_then(|c| str_of(c, "email"))
        .map(|e| e.trim().to_lowercase())
        .filter(|e| !e.is_empty());
    let mut rows: Vec<Map<String, Value>> = sqlx::query("select * from course_reservation where customer_id = $1 and deleted_at is null order by id")
        .bind(customer_id)
        .fetch_all(&state.db)
        .await?
        .iter()
        .map(row_json)
        .collect();
    if let Some(email) = &email {
        let by_email = sqlx::query("select * from course_reservation where email = $1 and deleted_at is null order by id")
            .bind(email)
            .fetch_all(&state.db)
            .await?;
        for r in by_email.iter().map(row_json) {
            match rows.iter_mut().find(|x| x.get("id") == r.get("id")) {
                Some(slot) => *slot = r,
                None => rows.push(r),
            }
        }
    }
    let term_ids: Vec<String> = rows.iter().filter_map(|r| str_of(r, "term_id").map(str::to_string)).collect();
    let terms: Vec<Map<String, Value>> = sqlx::query("select * from course_term where id = any($1) and deleted_at is null")
        .bind(&term_ids)
        .fetch_all(&state.db)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let starts = |t: &Map<String, Value>| {
        str_of(t, "starts_at").and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp_millis()).unwrap_or(0)
    };
    let mut with_term: Vec<(Map<String, Value>, Map<String, Value>)> = rows
        .into_iter()
        .filter_map(|r| {
            let t = terms.iter().find(|t| t.get("id") == r.get("term_id"))?.clone();
            Some((r, t))
        })
        .collect();
    with_term.sort_by_key(|(_, t)| std::cmp::Reverse(starts(t)));
    let out: Vec<Value> = with_term
        .iter()
        .map(|(r, t)| {
            json!({
                "id": r.get("id"),
                "party_size": r.get("party_size"),
                "pricing_tier": r.get("pricing_tier"),
                "total_price": js(num(r, "total_price")),
                "payment_method": r.get("payment_method"),
                "payment_status": r.get("payment_status"),
                "status": r.get("status"),
                "created_at": r.get("created_at"),
                "invoice_pdf_url": r.get("idoklad_pdf_url").cloned().unwrap_or(Value::Null),
                "token": sign_reservation_token(&state, str_of(r, "id").unwrap_or_default()),
                "term": term_json(t),
            })
        })
        .collect();
    Ok(Json(json!({ "reservations": out })).into_response())
}
