//! Rezervace kurzu s platbou (díl „edits“):
//!
//! | Routa | TS |
//! |---|---|
//! | `POST /store/courses/reservations` | `api/store/courses/reservations/route.ts`: tvar a souhlasy (`schema.ts`), návnada, limit 5 / 10 min na e-mail, vypnuté kurzy, `reserveSeats` (termín pod zámkem řádku, volná místa, cena ze serveru), na místě → potvrzení s pozvánkou (PDF) a OP + zvonek a e-mail majitelce; online → platební odkaz ComGate (`ensureCoursePaymentLink`) + zvonek |
//! | `POST /store/courses/reservations/:id/confirm` | potvrzení výjimky (žádost o místo schválená majitelkou): souhlasy, volba platby, na místě → potvrzení, online → odkaz |
//! | `POST /store/courses/reservations/:id/pay` | (znovu) platební odkaz; doplatek po změně počtu osob |
//! | `GET /kurzy/rezervace/:id/zaplatit` | „Zaplatit“ z e-mailu → přesměrování na ComGate (`pay_from_email`) |
//!
//! Platbu (oznámení ComGate) zaúčtuje pokladna (`checkout::courses::on_payment_captured`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{courses::sign_reservation_token, custom::optional_customer, writes::notify_quietly};
use crate::{
    db::row_json,
    error::ApiResult,
    jobs::courses as jc,
    provoz::notify::{Audience, MerchantNotification},
    store::catalog::query_pairs,
    AppState,
};

type Obj = Map<String, Value>;

const GENERIC: &str = "Zkontrolujte prosím vyplněné údaje — něco chybí, nebo je v jiném tvaru.";
const TERMS_REQUIRED: &str = "Pro rezervaci je potřeba souhlasit s obchodními podmínkami.";
const EXCEPTION_REQUIRED: &str = "Pro rezervaci prosím potvrďte, že u kurzu s pevným termínem nelze odstoupit do 14 dnů a platí storno podmínky.";
const PAY_FAILED: &str = "Platbu se teď nepodařilo založit. Zkuste to prosím znovu, nebo zvolte platbu na místě.";

fn msg(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

fn num(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// zod: řetězec (trim) s mezemi; česká hláška jen u `min`.
fn text(o: &Obj, k: &str, min: usize, max: usize, czech: Option<&str>, required: bool) -> Result<Option<String>, String> {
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

fn int(o: &Obj, k: &str, min: f64, max: f64, required: bool) -> Result<Option<i64>, String> {
    match o.get(k) {
        None if required => Err(GENERIC.into()),
        None => Ok(None),
        Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f.fract() == 0.0 && f >= min && f <= max) => Ok(n.as_f64().map(|f| f as i64)),
        Some(_) => Err(GENERIC.into()),
    }
}

/// `literal(true, {error})` / `boolean().optional()`.
fn lit_true(o: &Obj, k: &str, err: &str) -> Result<(), String> {
    if o.get(k) == Some(&Value::Bool(true)) { Ok(()) } else { Err(err.into()) }
}

fn opt_bool(o: &Obj, k: &str) -> Result<Option<bool>, String> {
    match o.get(k) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(GENERIC.into()),
    }
}

fn iso_or_null(v: Option<&str>) -> Value {
    let Some(v) = v.filter(|v| !v.is_empty()) else { return Value::Null };
    // `new Date(value)` — ISO s časovou zónou nebo bez (= UTC), jen datum.
    let d = DateTime::parse_from_rfc3339(v).map(|d| d.with_timezone(&Utc)).ok().or_else(|| {
        chrono::NaiveDateTime::parse_from_str(v, "%Y-%m-%dT%H:%M:%S%.f").ok().map(|n| n.and_utc())
    }).or_else(|| chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").ok().and_then(|d| d.and_hms_opt(0, 0, 0)).map(|n| n.and_utc()));
    match d {
        Some(d) => json!(crate::db::iso(d)),
        None => Value::Null,
    }
}

/// `buildReservationConsents` — `accepted_at` = čas serveru.
fn consents(o: &Obj) -> Value {
    let text_of = |k: &str| o.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    json!({
        "terms_version": text_of("terms_version"),
        "accepted_at": crate::db::iso(Utc::now()),
        "client_accepted_at": iso_or_null(text_of("client_accepted_at").as_deref()),
        "exception_ack": true,
        "photo_consent": o.get("photo_consent") == Some(&Value::Bool(true)),
        "cancellation_terms_text_version": text_of("cancellation_terms_text_version"),
    })
}

/// `photoConsentLine`.
fn photo_line(c: &Value) -> &'static str {
    match c.get("photo_consent") {
        Some(Value::Bool(true)) => "Fotky z kurzu: souhlasí se zveřejněním.",
        Some(Value::Bool(false)) => "Fotky z kurzu: BEZ souhlasu — nefotit / nezveřejňovat.",
        _ => "Fotky z kurzu: souhlas nezaznamenán.",
    }
}

/// `parseReservation` (`ReservationSchema`). Pořadí kontrol = pořadí polí ve schématu.
struct Input {
    term_id: String,
    name: String,
    email: String,
    phone: String,
    party_size: i64,
    children: i64,
    payment_method: String,
    website: Option<String>,
    consents: Value,
}

fn parse(body: &Value) -> Result<Input, String> {
    let Some(o) = body.as_object() else { return Err(GENERIC.into()) };
    let term_id = text(o, "term_id", 1, usize::MAX, None, true)?.unwrap_or_default();
    let name = text(o, "name", 2, 200, Some("Vyplňte prosím jméno."), true)?.unwrap_or_default();
    let email = text(o, "email", 0, 320, None, true)?.unwrap_or_default();
    if !crate::body::is_email(&email) {
        return Err("Zkontrolujte prosím e-mailovou adresu.".into());
    }
    let phone = text(o, "phone", 6, 40, Some("Zkontrolujte prosím telefon."), true)?.unwrap_or_default();
    let party_size = int(o, "party_size", 1.0, 30.0, true)?.unwrap_or(1);
    let children = int(o, "children", 0.0, 30.0, false)?.unwrap_or(0);
    let payment_method = match o.get("payment_method").and_then(Value::as_str) {
        Some(m @ ("online" | "on_site")) => m.to_string(),
        _ => return Err(GENERIC.into()),
    };
    let website = text(o, "website", 0, 400, None, false).map(|w| w.map(|_| o["website"].as_str().unwrap_or("").to_string()))?;
    lit_true(o, "terms_accepted", TERMS_REQUIRED)?;
    lit_true(o, "exception_ack", EXCEPTION_REQUIRED)?;
    opt_bool(o, "photo_consent")?;
    text(o, "terms_version", 0, 40, None, false)?;
    text(o, "client_accepted_at", 0, 40, None, false)?;
    text(o, "cancellation_terms_text_version", 0, 80, None, false)?;
    Ok(Input { term_id, name, email, phone, party_size, children, payment_method, website, consents: consents(o) })
}

/// Limit rezervací na e-mail (vlastní mapa routy jako v TS): 5 za 10 min.
fn within_limit(email: &str, now: i64) -> bool {
    use std::{collections::HashMap, sync::Mutex};
    static RECENT: Mutex<Option<HashMap<String, Vec<i64>>>> = Mutex::new(None);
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

fn has_child_pricing(term: &Obj) -> bool {
    num(term.get("price_child")) > 0.0
}

/// `quoteFor({people, children}, term)` — objemové ceny jsou vypnuté (`volumePricingOn` = false).
fn quote_for(people: i64, children: i64, term: &Obj) -> (i64, f64) {
    let children = children.max(0).min(people);
    let per_person = num(term.get("price_single"));
    let per_child = if has_child_pricing(term) { num(term.get("price_child")) } else { per_person };
    (children, round2(per_person * (people - children) as f64 + per_child * children as f64))
}

fn money_raw(v: f64) -> Value {
    json!({ "value": crate::body::js_string(&json!(v)), "precision": 20 })
}

fn js_num(v: f64) -> Value {
    if v.fract() == 0.0 { json!(v as i64) } else { json!(v) }
}

/// Vstup `CourseModuleService.reserveSeats` (`ReserveSeatsInput`).
pub struct Seats {
    pub term_id: String,
    pub customer_id: Option<String>,
    pub name: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub party_size: i64,
    pub children: i64,
    pub payment_method: String,
    /// `web` = jen vypsaný budoucí termín; `manual` (admin) i koncept, jen ne zrušený/proběhlý.
    pub source: &'static str,
    pub note: Option<String>,
    pub consents: Value,
}

async fn reserve_seats(state: &AppState, i: &Input, customer_id: Option<String>) -> ApiResult<Result<(Obj, Obj), (StatusCode, String)>> {
    let seats = Seats {
        term_id: i.term_id.clone(),
        customer_id,
        name: i.name.clone(),
        email: Some(i.email.clone()),
        phone: Some(i.phone.clone()),
        party_size: i.party_size,
        children: i.children,
        payment_method: i.payment_method.clone(),
        source: "web",
        note: None,
        consents: i.consents.clone(),
    };
    reserve(state, &seats).await
}

/// `CourseModuleService.reserveSeats` — termín pod zámkem, volná místa, cena ze serveru.
/// Chyba modulu → `Err((404 | 400, hláška))`.
pub async fn reserve(state: &AppState, i: &Seats) -> ApiResult<Result<(Obj, Obj), (StatusCode, String)>> {
    let mut tx = state.db.begin().await?;
    let term = sqlx::query(r#"select * from "course_term" where "id" = $1 and "deleted_at" is null for update"#).bind(&i.term_id).fetch_optional(&mut *tx).await?.map(|r| row_json(&r));
    let Some(term) = term else { return Ok(Err((StatusCode::NOT_FOUND, "Termín kurzu nebyl nalezen.".into()))) };
    if i.source == "web" {
        if s(&term, "status") != Some("published") {
            return Ok(Err((StatusCode::BAD_REQUEST, "Tento termín už není možné rezervovat.".into())));
        }
        let starts = s(&term, "starts_at").and_then(|v| DateTime::parse_from_rfc3339(v).ok()).map(|d| d.with_timezone(&Utc));
        if starts.is_none_or(|d| d <= Utc::now()) {
            return Ok(Err((StatusCode::BAD_REQUEST, "Tento termín už proběhl nebo právě začíná.".into())));
        }
    } else if matches!(s(&term, "status"), Some("cancelled" | "finished")) {
        return Ok(Err((StatusCode::BAD_REQUEST, "Na zrušený nebo proběhlý termín nelze přidat rezervaci.".into())));
    }
    let taken: f64 = sqlx::query_scalar(
        r#"select coalesce(sum("party_size"), 0)::float8 from "course_reservation" where "term_id" = $1 and "status" != 'cancelled' and "deleted_at" is null"#,
    )
    .bind(&i.term_id)
    .fetch_one(&mut *tx)
    .await?;
    let taken = taken.trunc() as i64;
    let capacity = num(term.get("capacity")).trunc() as i64;
    if taken + i.party_size > capacity {
        let left = (capacity - taken).max(0);
        let m = if left > 0 {
            format!("Na tento termín zbývá už jen {left} {}.", if left == 1 { "místo" } else if left < 5 { "místa" } else { "míst" })
        } else {
            "Tento termín je už plně obsazený.".into()
        };
        return Ok(Err((StatusCode::BAD_REQUEST, m)));
    }
    let (children, total) = quote_for(i.party_size, i.children, &term);
    let id = crate::ids::ulid();
    let mut r = Obj::new();
    r.insert("id".into(), json!(id));
    r.insert("term_id".into(), json!(i.term_id));
    r.insert("customer_id".into(), json!(i.customer_id.as_deref().filter(|c| !c.is_empty())));
    r.insert("name".into(), json!(i.name));
    r.insert("email".into(), json!(i.email.as_deref().map(|e| e.trim().to_lowercase()).filter(|e| !e.is_empty())));
    r.insert("phone".into(), json!(i.phone.as_deref().filter(|p| !p.is_empty())));
    r.insert("party_size".into(), json!(i.party_size));
    r.insert("children".into(), json!(children));
    r.insert("pricing_tier".into(), json!("single"));
    r.insert("total_price".into(), js_num(total));
    r.insert("raw_total_price".into(), money_raw(total));
    r.insert("payment_method".into(), json!(i.payment_method));
    r.insert("payment_status".into(), json!(if i.payment_method == "online" { "pending" } else { "on_site" }));
    r.insert("paid_amount".into(), json!(0));
    r.insert("raw_paid_amount".into(), money_raw(0.0));
    r.insert("amount_due".into(), js_num(total));
    r.insert("raw_amount_due".into(), money_raw(total));
    r.insert("status".into(), json!("active"));
    r.insert("source".into(), json!(i.source));
    r.insert("note".into(), json!(i.note.as_deref().filter(|n| !n.is_empty())));
    r.insert("consents".into(), i.consents.clone());
    crate::checkout::dbx::insert(&mut *tx, "course_reservation", &r).await?;
    tx.commit().await?;
    let row = sqlx::query("select * from course_reservation where id = $1").bind(&id).fetch_one(&state.db).await?;
    Ok(Ok((row_json(&row), term)))
}

async fn reservation_obj(state: &AppState, id: &str) -> ApiResult<Option<(Obj, Obj)>> {
    let Some(r) = sqlx::query("select * from course_reservation where id = $1 and deleted_at is null").bind(id).fetch_optional(&state.db).await? else {
        return Ok(None);
    };
    let r = row_json(&r);
    let t = sqlx::query("select * from course_term where id = $1 and deleted_at is null").bind(s(&r, "term_id")).fetch_optional(&state.db).await?.map(|t| row_json(&t));
    Ok(t.map(|t| (r, t)))
}

/// `courseReservationPath(id, výsledek)`.
fn reservation_path(state: &AppState, id: &str, outcome: &str) -> String {
    let country = std::env::var("STOREFRONT_COUNTRY").ok().filter(|c| !c.is_empty()).unwrap_or_else(|| "cz".into()).to_lowercase();
    format!("/{country}/kurzy/rezervace/{id}?token={}&vysledek={outcome}", sign_reservation_token(state, id))
}

/// `courseReservationPath` z kontextu služeb (doplatek po změně počtu osob).
pub(super) fn reservation_path_ctx(ctx: &crate::provoz::Ctx, id: &str, outcome: &str) -> String {
    let country = std::env::var("STOREFRONT_COUNTRY").ok().filter(|c| !c.is_empty()).unwrap_or_else(|| "cz".into()).to_lowercase();
    format!("/{country}/kurzy/rezervace/{id}?token={}&vysledek={outcome}", jc::reservation_token(ctx, id))
}

/// Chyba platebního odkazu: `Invalid` = hláška pro zákazníka (400), jinak 502.
enum LinkError {
    Invalid(String),
    Other(String),
}

/// `ensureCoursePaymentLink`: živý odkaz znovu, jinak samostatná kolekce (bez objednávky)
/// + relace ComGate + odkaz do rezervace.
async fn ensure_payment_link(state: &AppState, r: &Obj, term: &Obj) -> Result<String, LinkError> {
    let other = |e: crate::error::ApiError| LinkError::Other(e.to_string());
    if s(r, "payment_status") == Some("paid") {
        return Err(LinkError::Invalid("Tato rezervace je již zaplacená.".into()));
    }
    if s(r, "status") == Some("cancelled") {
        return Err(LinkError::Invalid("Tato rezervace byla zrušena.".into()));
    }
    let ctx = crate::checkout::ctx(&state.db);
    let id = s(r, "id").unwrap_or("").to_string();
    if let (Some(url), Some(sid)) = (s(r, "payment_url").filter(|u| !u.is_empty()), s(r, "payment_session_id").filter(|u| !u.is_empty())) {
        let session = sqlx::query("select status::text as status, data from payment_session where id = $1 and deleted_at is null")
            .bind(sid)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();
        if let Some(sess) = session {
            let status: String = sess.get("status");
            let data: Option<Value> = sess.get("data");
            let data = data.unwrap_or(Value::Null);
            let ps = data.get("provider_status").or_else(|| data.get("providerStatus")).and_then(Value::as_str).unwrap_or("").to_uppercase();
            let live = crate::jobs::payments::comgate_status(&ctx, "pp_comgate_comgate", &data).await.ok().map(|(st, _)| st.to_lowercase());
            if status != "canceled" && ps != "CANCELLED" && live.as_deref() != Some("canceled") {
                return Ok(url.to_string());
            }
        }
    }
    let amount = num(r.get("total_price"));
    if !(amount > 0.0) {
        return Err(LinkError::Other("Rezervace nemá kladnou cenu — platbu nelze vytvořit.".into()));
    }
    let pc_id = match s(r, "payment_collection_id").filter(|p| !p.is_empty()) {
        Some(p) => p.to_string(),
        None => {
            let pc = crate::ids::entity_id("pay_col");
            let mut row = Obj::new();
            row.insert("id".into(), json!(pc));
            row.insert("currency_code".into(), json!("czk"));
            crate::checkout::dbx::money(&mut row, "amount", &crate::cart::bn::Bn::from_f64(amount));
            row.insert("status".into(), json!("not_paid"));
            row.insert("metadata".into(), json!({ "course_reservation_id": id }));
            crate::checkout::dbx::insert(&state.db, "payment_collection", &row).await.map_err(other)?;
            sqlx::query("update course_reservation set payment_collection_id = $2, updated_at = now() where id = $1").bind(&id).bind(&pc).execute(&state.db).await.map_err(|e| LinkError::Other(e.to_string()))?;
            pc
        }
    };
    let mut data = json!({
        "method": "ALL",
        "email": r.get("email"),
        "full_name": r.get("name"),
        "country_code": "CZ",
        "label": "Rezervace kurzu", // ComGate: max 16 znaků (dřív „Kurz výrobků“, test 12. 12.)
        "name": format!("Rezervace kurzu — {}", s(term, "title").unwrap_or("")),
        "lang": "cs",
        "category": "OTHER",
        "delivery": "ELECTRONIC_DELIVERY",
        "url_paid": reservation_path(state, &id, "paid"),
        "url_cancelled": reservation_path(state, &id, "cancelled"),
        "url_pending": reservation_path(state, &id, "pending"),
    });
    if let Some(p) = s(r, "phone").filter(|p| !p.is_empty()) {
        data["phone"] = json!(p);
    }
    let customer = s(r, "customer_id").filter(|c| !c.is_empty());
    let session = crate::checkout::payment::create_session(&ctx, &pc_id, "pp_comgate_comgate", Some(&data), customer).await.map_err(other)?;
    let d = session.get("data").cloned().unwrap_or(Value::Null);
    let url = ["redirectUrl", "redirect", "payment_url"]
        .iter()
        .find_map(|k| d.get(*k).and_then(Value::as_str).filter(|u| u.starts_with("https://")).map(str::to_string))
        .ok_or_else(|| LinkError::Other("ComGate nevrátil platební odkaz.".into()))?;
    sqlx::query("update course_reservation set payment_session_id = $2, payment_url = $3, updated_at = now() where id = $1")
        .bind(&id)
        .bind(session.get("id").and_then(Value::as_str))
        .bind(&url)
        .execute(&state.db)
        .await
        .map_err(|e| LinkError::Other(e.to_string()))?;
    Ok(url)
}

/// Potvrzení „na místě“ (`sendCourseReservationConfirmedEmail` varianta `on_site`).
async fn send_on_site(state: &AppState, id: &str) {
    let ctx = crate::checkout::ctx(&state.db);
    let list = jc::reservations_where(&ctx, "id = $1", &[&id.to_string()]).await.unwrap_or_default();
    let Some(r) = list.first() else { return };
    let Ok(Some(t)) = jc::term_by_id(&ctx, &r.term_id).await else { return };
    if let Err(e) = jc::send_confirmed(&ctx, r, &t, jc::Variant::OnSite).await {
        tracing::warn!("[kurzy] Potvrzení rezervace {id} neodešlo: {e:#}");
    }
}

fn party_line(r: &Obj, with_email: bool) -> String {
    let phone = s(r, "phone").filter(|p| !p.is_empty()).map(|p| format!(", tel. {p}")).unwrap_or_default();
    let name = s(r, "name").unwrap_or("");
    let email = if with_email { format!(" <{}>", s(r, "email").unwrap_or("")) } else { String::new() };
    format!("{} os. · {name}{email}{phone}", crate::body::js_string(r.get("party_size").unwrap_or(&Value::Null)))
}

// ── POST /store/courses/reservations ───────────────────────────────────────────

pub async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let headers = req.headers().clone();
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await.unwrap_or_default();
    let r: ApiResult<Response> = async {
        let body = crate::body::parse(&bytes)?;
        let i = match parse(&body) {
            Ok(i) => i,
            Err(m) => return Ok(msg(StatusCode::BAD_REQUEST, &m)),
        };
        if i.website.as_deref().is_some_and(|w| !w.is_empty()) {
            return Ok((StatusCode::CREATED, Json(json!({ "reservation_id": null }))).into_response());
        }
        if !within_limit(&i.email.to_lowercase(), Utc::now().timestamp_millis()) {
            return Ok(msg(StatusCode::TOO_MANY_REQUESTS, "Přišlo příliš mnoho rezervací krátce po sobě. Zkuste to prosím za chvíli."));
        }
        if !super::course_writes::courses_enabled(&state.db).await {
            return Ok(msg(StatusCode::CONFLICT, super::course_writes::DISABLED));
        }
        // Volitelné přihlášení (`authenticate("customer", …, { allowUnauthenticated })`).
        let customer = optional_customer(&state, &headers).await.ok().flatten();
        let (res, term) = match reserve_seats(&state, &i, customer).await? {
            Ok(x) => x,
            Err((st, m)) => return Ok(msg(st, &m)),
        };
        let id = s(&res, "id").unwrap_or("").to_string();
        let token = sign_reservation_token(&state, &id);
        let title = s(&term, "title").unwrap_or("").to_string();
        let date = super::course_writes::format_course_date(term.get("starts_at"));
        if i.payment_method == "online" {
            match ensure_payment_link(&state, &res, &term).await {
                Ok(url) => {
                    let n = MerchantNotification {
                        key: format!("course-res:{id}"),
                        title: format!("Kurzy: nová rezervace — {}", s(&res, "name").unwrap_or("")),
                        description: Some([format!("{title} · {date}"), party_line(&res, true), "Platí kartou — čeká se na potvrzení platby.".into(), photo_line(&i.consents).into()].join("\n")),
                        audience: Some(Audience::Owner),
                        ..Default::default()
                    };
                    let st = state.clone();
                    tokio::spawn(async move { notify_quietly(&st, n).await });
                    return Ok((StatusCode::CREATED, Json(json!({ "reservation_id": id, "token": token, "payment_url": url }))).into_response());
                }
                Err(e) => {
                    sqlx::query("update course_reservation set status = 'cancelled', cancelled_at = now(), cancel_reason = 'auto_expired', updated_at = now() where id = $1")
                        .bind(&id)
                        .execute(&state.db)
                        .await
                        .ok();
                    let why = match e {
                        LinkError::Invalid(m) | LinkError::Other(m) => m,
                    };
                    tracing::error!("[kurzy] Platbu rezervace {id} se nepodařilo založit: {why}");
                    return Ok(msg(StatusCode::BAD_GATEWAY, PAY_FAILED));
                }
            }
        }
        send_on_site(&state, &id).await;
        notify_quietly(
            &state,
            MerchantNotification {
                key: format!("course-res:{id}"),
                title: format!("Kurzy: nová rezervace — {}", s(&res, "name").unwrap_or("")),
                description: Some([format!("{title} · {date}"), party_line(&res, true), "Zaplatí na místě.".into(), photo_line(&i.consents).into()].join("\n")),
                audience: Some(Audience::Owner),
                email: true,
                ..Default::default()
            },
        )
        .await;
        Ok((StatusCode::CREATED, Json(json!({ "reservation_id": id, "token": token }))).into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

fn token_ok(state: &AppState, id: &str, raw: &[(String, String)]) -> bool {
    let token = crate::store::orders::access::single_param(raw, "token");
    let wanted = sign_reservation_token(state, id);
    token.is_some_and(|t| t.len() == wanted.len() && t.bytes().zip(wanted.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0)
}

fn future_published(term: &Obj) -> bool {
    s(term, "status") == Some("published") && s(term, "starts_at").and_then(|v| DateTime::parse_from_rfc3339(v).ok()).is_some_and(|d| d.with_timezone(&Utc) > Utc::now())
}

// ── POST /store/courses/reservations/:id/confirm ───────────────────────────────

pub async fn confirm(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await.unwrap_or_default();
    let r: ApiResult<Response> = async {
        if !token_ok(&state, &id, &raw) {
            return Ok(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
        }
        let body = crate::body::parse(&bytes).unwrap_or(json!({}));
        let o = body.as_object().cloned().unwrap_or_default();
        let checked = (|| -> Result<String, String> {
            // Hlášky zod 4 (`issues[0].message`), jen souhlas má vlastní.
            let pm = match o.get("payment_method").and_then(Value::as_str) {
                Some(m @ ("online" | "on_site")) => m.to_string(),
                _ => return Err("Invalid option: expected one of \"online\"|\"on_site\"".into()),
            };
            lit_true(&o, "terms_accepted", "Potvrďte prosím souhlas s obchodními podmínkami.")?;
            if o.get("exception_ack").is_some_and(|v| v != &Value::Bool(true)) {
                return Err("Invalid input: expected true".into());
            }
            opt_bool(&o, "photo_consent")?;
            text(&o, "terms_version", 0, 40, None, false)?;
            text(&o, "client_accepted_at", 0, 40, None, false)?;
            text(&o, "cancellation_terms_text_version", 0, 200, None, false)?;
            Ok(pm)
        })();
        let pm = match checked {
            Ok(p) => p,
            Err(m) => return Ok(msg(StatusCode::BAD_REQUEST, &m)),
        };
        let Some((res, term)) = reservation_obj(&state, &id).await? else { return Ok(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena.")) };
        if s(&res, "status") != Some("active") {
            return Ok(msg(StatusCode::BAD_REQUEST, "Tahle rezervace už neplatí."));
        }
        if res.get("payment_choice_pending") != Some(&Value::Bool(true)) {
            return Ok(msg(StatusCode::BAD_REQUEST, "Rezervace je už potvrzená."));
        }
        if !future_published(&term) {
            return Ok(msg(StatusCode::BAD_REQUEST, "Tento termín už není v nabídce."));
        }
        let consents = consents(&o);
        let ctx = crate::checkout::ctx(&state.db);
        if pm == "on_site" {
            sqlx::query("update course_reservation set payment_method = 'on_site', payment_status = 'on_site', payment_choice_pending = false, consents = $2, updated_at = now() where id = $1")
                .bind(&id)
                .bind(&consents)
                .execute(&state.db)
                .await?;
            jc::sync_course_money(&ctx, &id).await;
            send_on_site(&state, &id).await;
            let title = s(&term, "title").unwrap_or("").to_string();
            notify_quietly(
                &state,
                MerchantNotification {
                    key: format!("course-request-confirmed:{id}"),
                    title: format!("Kurzy: výjimka potvrzena — {}", s(&res, "name").unwrap_or("")),
                    description: Some(
                        [format!("{title} · {}", super::course_writes::format_course_date(term.get("starts_at"))), party_line(&res, false), "Zaplatí na místě.".into(), photo_line(&consents).into()].join("\n"),
                    ),
                    audience: Some(Audience::Owner),
                    ..Default::default()
                },
            )
            .await;
            return Ok(Json(json!({ "ok": true, "payment_method": "on_site" })).into_response());
        }
        sqlx::query("update course_reservation set payment_choice_pending = false, consents = $2, updated_at = now() where id = $1").bind(&id).bind(&consents).execute(&state.db).await?;
        let mut res2 = res.clone();
        res2.insert("consents".into(), consents);
        match ensure_payment_link(&state, &res2, &term).await {
            Ok(url) => Ok(Json(json!({ "ok": true, "payment_method": "online", "payment_url": url })).into_response()),
            Err(e) => {
                sqlx::query("update course_reservation set payment_choice_pending = true, updated_at = now() where id = $1").bind(&id).execute(&state.db).await.ok();
                Ok(match e {
                    LinkError::Invalid(m) => msg(StatusCode::BAD_REQUEST, &m),
                    LinkError::Other(_) => msg(StatusCode::BAD_GATEWAY, PAY_FAILED),
                })
            }
        }
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

// ── POST /store/courses/reservations/:id/pay ───────────────────────────────────

pub async fn pay(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let r: ApiResult<Option<Response>> = async {
        if !token_ok(&state, &id, &raw) {
            return Ok(Some(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena.")));
        }
        let Some((res, term)) = reservation_obj(&state, &id).await? else { return Ok(Some(msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."))) };
        if s(&res, "payment_method") != Some("online") {
            return Ok(Some(msg(StatusCode::BAD_REQUEST, "Tato rezervace se platí na místě.")));
        }
        if s(&term, "status") != Some("published") {
            return Ok(Some(msg(StatusCode::BAD_REQUEST, "Tento termín už není v nabídce.")));
        }
        if !future_published(&term) {
            return Ok(Some(msg(StatusCode::BAD_REQUEST, "Tento termín už proběhl.")));
        }
        // Zaplacená rezervace s doplatkem po úpravě počtu osob → platba rozdílu.
        if s(&res, "payment_status") == Some("paid") {
            let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
            let due = crate::provoz::customer_email::to_number(res.get("amount_due"));
            let id2 = s(&res, "id").unwrap_or("").to_string();
            if due > 0.0 || super::course_money::pending_change(&state.db, &id2).await?.is_some() {
                return Ok(Some(match super::course_money::ensure_supplement_link(&ctx, &res, &term).await {
                    Ok(url) => Json(json!({ "payment_url": url })).into_response(),
                    Err(crate::error::ApiError::Invalid(m)) => msg(StatusCode::BAD_REQUEST, &m),
                    Err(e) => {
                        tracing::error!("[kurzy] Opakovanou platbu rezervace {id} se nepodařilo založit: {e}");
                        msg(StatusCode::BAD_GATEWAY, "Platbu se teď nepodařilo založit. Zkuste to prosím za chvíli.")
                    }
                }));
            }
        }
        Ok(Some(match ensure_payment_link(&state, &res, &term).await {
            Ok(url) => Json(json!({ "payment_url": url })).into_response(),
            Err(LinkError::Invalid(m)) => msg(StatusCode::BAD_REQUEST, &m),
            Err(LinkError::Other(m)) => {
                tracing::error!("[kurzy] Opakovanou platbu rezervace {id} se nepodařilo založit: {m}");
                msg(StatusCode::BAD_GATEWAY, "Platbu se teď nepodařilo založit. Zkuste to prosím za chvíli.")
            }
        }))
    }
    .await;
    match r {
        Ok(Some(resp)) => resp,
        // Každá větev výš vrací odpověď; `None` nenastává.
        Ok(None) => msg(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."),
        Err(e) => e.into_response(),
    }
}

// ── GET /kurzy/rezervace/:id/zaplatit ──────────────────────────────────────────

/// Odpověď jako Express `res.status(n).send(text)`.
fn plain(status: StatusCode, text: &str) -> Response {
    (status, [(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")], text.to_string()).into_response()
}

/// Express `res.redirect(status, url)`.
pub(crate) fn redirect(status: StatusCode, url: &str) -> Response {
    let reason = status.canonical_reason().unwrap_or("Found");
    (status, [(axum::http::header::LOCATION, url.to_string()), (axum::http::header::CONTENT_TYPE, "text/plain; charset=utf-8".to_string())], format!("{reason}. Redirecting to {url}")).into_response()
}

/// `GET /kurzy/rezervace/:id/zaplatit?token=…` (`api/kurzy/rezervace/[id]/zaplatit`) — tlačítko
/// „Zaplatit“ z e-mailu (mimo `/store`, bez publishable klíče): podepsaný token, platba
/// (nebo doplatek po úpravě počtu osob) založená či znovu použitá a přesměrování na ComGate;
/// když platit nejde, stránka rezervace.
pub async fn pay_from_email(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let fallback = jc::reservation_link(&ctx, &id);
    if !token_ok(&state, &id, &raw) {
        return plain(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena.");
    }
    let r: ApiResult<Response> = async {
        let loaded = reservation_obj(&state, &id).await?;
        let mut supplement_due = false;
        if let Some((res, _)) = &loaded {
            if s(res, "payment_status") == Some("paid") {
                supplement_due = crate::provoz::customer_email::to_number(res.get("amount_due")) > 0.0 || super::course_money::pending_change(&state.db, &id).await?.is_some();
            }
        }
        let payable = loaded.as_ref().is_some_and(|(res, term)| {
            s(res, "payment_method") == Some("online") && (s(res, "payment_status") != Some("paid") || supplement_due) && s(res, "status") != Some("cancelled") && future_published(term)
        });
        let Some((res, term)) = loaded.filter(|_| payable) else {
            return Ok(if fallback.is_empty() { plain(StatusCode::NOT_FOUND, "Rezervaci teď nejde zaplatit.") } else { redirect(StatusCode::SEE_OTHER, &fallback) });
        };
        let link = if supplement_due {
            super::course_money::ensure_supplement_link(&ctx, &res, &term).await.map_err(|e| e.to_string())
        } else {
            ensure_payment_link(&state, &res, &term).await.map_err(|e| match e {
                LinkError::Invalid(m) | LinkError::Other(m) => m,
            })
        };
        Ok(match link {
            Ok(url) => redirect(StatusCode::SEE_OTHER, &url),
            Err(m) => {
                tracing::warn!("[kurzy] Platbu z e-mailu k rezervaci {id} se nepodařilo otevřít: {m}");
                if fallback.is_empty() {
                    plain(StatusCode::BAD_GATEWAY, "Platbu se teď nepodařilo otevřít. Zkuste to prosím za chvíli.")
                } else {
                    redirect(StatusCode::SEE_OTHER, &format!("{fallback}&vysledek=cancelled"))
                }
            }
        })
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}
