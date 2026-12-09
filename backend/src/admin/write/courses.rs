//! Kurzy v adminu — zápisy (`api/admin/courses/**`, modul `course`):
//!
//! - `PATCH /admin/courses/terms/:id` — název, místo, začátek, délka, kapacita (ne pod
//!   obsazená místa), ceny, stav, poznámka; po navýšení kapacity upozorní čekatele,
//! - `POST /admin/courses/terms/:id/message` — zpráva všem účastníkům termínu (e-mail
//!   každé platné rezervaci s adresou jednou, klíč dávky proti dvojkliku),
//! - `PATCH /admin/courses/reservations/:id` — poznámka, zaplaceno na místě / vrátit
//!   na nezaplaceno, s `notify` potvrzení o zaplacení (`course-paid-onsite`), přepočet peněz.
//!
//! Tělo, které neprojde validátorem, → 400 `invalid_data` s krátkou hláškou.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{patch, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};

use super::{products::raw, wdb, Raw};
use crate::{
    admin::courses::{reservation_json, term_json},
    db::row_json,
    error::ApiResult,
    provoz::{customer_email::to_number, Ctx},
    AppState,
};

type Obj = Map<String, Value>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/courses/terms/{id}", patch(update_term))
        .route("/admin/courses/terms/{id}/message", post(message))
        .route("/admin/courses/reservations/{id}", patch(update_reservation))
}

fn ctx(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

/// Neplatné tělo → 400 `invalid_data` (vlastní krátká hláška, ne text validátoru Medusy).
fn invalid(m: &str) -> Response {
    crate::error::ApiError::Invalid(m.into()).into_response()
}

fn bad(code: StatusCode, m: &str) -> Response {
    (code, Json(json!({ "message": m }))).into_response()
}

async fn term_with_children(pool: &sqlx::PgPool, id: &str) -> ApiResult<Option<(Obj, Vec<Obj>, Vec<Obj>)>> {
    let Some(t) = sqlx::query("select * from course_term where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? else { return Ok(None) };
    let res = sqlx::query("select * from course_reservation where term_id = $1 and deleted_at is null order by id").bind(id).fetch_all(pool).await?.iter().map(row_json).collect();
    let wl = sqlx::query("select * from course_waitlist where term_id = $1 and deleted_at is null order by id").bind(id).fetch_all(pool).await?.iter().map(row_json).collect();
    Ok(Some((row_json(&t), res, wl)))
}

/// bigNumber sloupec: hodnota + `raw_*` `{value, precision}`.
fn big(ch: &mut Obj, k: &str, v: &Value) {
    ch.insert(k.into(), v.clone());
    let raw = if v.is_null() { Value::Null } else { json!({ "value": crate::body::js_string(v), "precision": 20 }) };
    ch.insert(format!("raw_{k}"), raw);
}

fn num_in(v: &Value, int: bool, min: Option<f64>, gt: Option<f64>, max: Option<f64>) -> bool {
    let Some(f) = v.as_f64() else { return false };
    (!int || f.fract() == 0.0) && min.is_none_or(|m| f >= m) && gt.is_none_or(|g| f > g) && max.is_none_or(|m| f <= m)
}

/// `PatchCourseTermSchema` → změny modulu; `None` = neplatné (→ 400).
fn parse_term_patch(b: &Obj) -> Option<(Obj, Option<i64>)> {
    let mut ch = Obj::new();
    let mut capacity = None;
    for (k, v) in b {
        match k.as_str() {
            "title" | "location" => {
                let t = v.as_str()?.trim();
                if t.is_empty() || t.encode_utf16().count() > 200 {
                    return None;
                }
                ch.insert(k.clone(), json!(t));
            }
            "starts_at" => {
                let s = v.as_str()?;
                let d = DateTime::parse_from_rfc3339(s).ok()?;
                ch.insert(k.clone(), json!(crate::db::iso(d.with_timezone(&Utc))));
            }
            "duration_minutes" => {
                if !(v.is_null() || num_in(v, true, Some(15.0), None, Some(1440.0))) {
                    return None;
                }
                ch.insert(k.clone(), v.clone());
            }
            "capacity" => {
                if !num_in(v, true, Some(1.0), None, Some(500.0)) {
                    return None;
                }
                capacity = v.as_i64();
                ch.insert(k.clone(), v.clone());
            }
            "price_single" => {
                if !num_in(v, false, Some(0.0), None, None) {
                    return None;
                }
                big(&mut ch, k, v);
            }
            "price_two" | "price_group_per_person" | "price_child" => {
                if !(v.is_null() || num_in(v, false, None, Some(0.0), None)) {
                    return None;
                }
                big(&mut ch, k, v);
            }
            "group_min" => {
                if !(v.is_null() || num_in(v, true, Some(2.0), None, Some(500.0))) {
                    return None;
                }
                ch.insert(k.clone(), v.clone());
            }
            "child_max_age" => {
                if !(v.is_null() || num_in(v, true, Some(1.0), None, Some(25.0))) {
                    return None;
                }
                ch.insert(k.clone(), v.clone());
            }
            "volume_pricing_enabled" => {
                ch.insert(k.clone(), json!(v.as_bool()?));
            }
            "status" => {
                let s = v.as_str().filter(|s| ["draft", "published", "finished"].contains(s))?;
                ch.insert(k.clone(), json!(s));
            }
            "note" => match v {
                Value::Null => {
                    ch.insert(k.clone(), Value::Null);
                }
                Value::String(s) if s.trim().encode_utf16().count() <= 2000 => {
                    let t = s.trim();
                    ch.insert(k.clone(), if t.is_empty() { Value::Null } else { json!(t) });
                }
                _ => return None,
            },
            _ => {}
        }
    }
    // `groupPricingRefinement` — jen když se posílá jedno z dvojice.
    if b.contains_key("group_min") || b.contains_key("price_group_per_person") {
        let has = |k: &str| b.get(k).is_some_and(|v| !v.is_null());
        if has("group_min") != has("price_group_per_person") {
            return None;
        }
    }
    Some((ch, capacity))
}

async fn update_term(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let Some((ch, capacity)) = parse_term_patch(&b) else { return invalid("Neplatné údaje termínu.") };
    let r: ApiResult<Response> = async {
        let Some((t, res, _)) = term_with_children(&state.db, &id).await? else { return Ok(bad(StatusCode::NOT_FOUND, "Termín nebyl nalezen.")) };
        if t.get("status").and_then(Value::as_str) == Some("cancelled") {
            return Ok(bad(StatusCode::BAD_REQUEST, "Zrušený termín už nelze upravovat."));
        }
        let taken: f64 = res.iter().filter(|r| r.get("status").and_then(Value::as_str) != Some("cancelled")).map(|r| to_number(r.get("party_size")).trunc().max(0.0)).sum();
        if let Some(c) = capacity {
            if (c as f64) < taken {
                return Ok(bad(StatusCode::BAD_REQUEST, &format!("Kapacitu nelze snížit pod počet už rezervovaných míst ({taken}).")));
            }
        }
        let mut tx = state.db.begin().await?;
        wdb::update(&mut tx, "course_term", &t, &ch).await?;
        tx.commit().await?;
        if capacity.is_some_and(|c| c as f64 > to_number(t.get("capacity")).trunc()) {
            if let Err(e) = crate::jobs::courses::notify_waitlist(&ctx(&state), &id).await {
                tracing::error!("[kurzy] Upozornění čekatelů po navýšení kapacity termínu {id} selhalo: {e}");
            }
        }
        let (t, res, wl) = term_with_children(&state.db, &id).await?.ok_or_else(|| crate::error::ApiError::NotFound(String::new()))?;
        Ok(Json(json!({ "term": term_json(&t, &res, &wl) })).into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

async fn message(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let text = b.get("message").and_then(Value::as_str).map(str::trim).filter(|t| t.encode_utf16().count() >= 3 && t.encode_utf16().count() <= 4000);
    let subject = match b.get("subject") {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(s)) if s.trim().encode_utf16().count() <= 150 => Some(Some(s.trim().to_string())),
        _ => None,
    };
    let key = b.get("idempotency_key").and_then(Value::as_str).filter(|k| (8..=80).contains(&k.len()) && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
    let (Some(text), Some(subject), Some(key)) = (text, subject, key) else { return invalid("Zpráva musí mít 3–4000 znaků, předmět nejvýš 150 znaků a klíč 8–80 znaků (písmena, číslice, - a _).") };
    let r: ApiResult<Response> = async {
        let Some((t, res, _)) = term_with_children(&state.db, &id).await? else { return Ok(bad(StatusCode::NOT_FOUND, "Termín nebyl nalezen.")) };
        if t.get("status").and_then(Value::as_str) == Some("cancelled") {
            return Ok(bad(StatusCode::BAD_REQUEST, "Termín je zrušený — zprávu už není komu poslat."));
        }
        let ctx = ctx(&state);
        let txt = |r: &Obj, k: &str| r.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
        let (mut recipients, mut without): (Vec<(String, String, String)>, Vec<Value>) = (vec![], vec![]);
        let mut seen: Vec<String> = vec![];
        for r in res.iter().filter(|r| r.get("status").and_then(Value::as_str) != Some("cancelled")) {
            let email = txt(r, "email");
            let name = Some(txt(r, "name")).filter(|n| !n.is_empty()).unwrap_or_else(|| "—".into());
            if email.is_empty() {
                without.push(json!({ "name": name, "phone": txt(r, "phone") }));
                continue;
            }
            if seen.contains(&email.to_lowercase()) {
                continue;
            }
            seen.push(email.to_lowercase());
            recipients.push((r.get("id").and_then(Value::as_str).unwrap_or("").to_string(), name, email));
        }
        let facts = crate::checkout::legal::live_facts(&ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
        let reply_to = facts.get("seller.email").map(crate::body::js_string).unwrap_or_default().trim().to_string();
        let starts = t.get("starts_at").and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc));
        let course_date = crate::jobs::courses::format_course_date(starts);
        let title = t.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        let subject = subject.filter(|s| !s.is_empty()).unwrap_or_else(|| format!("Zpráva ke kurzu {} — {course_date}", title.trim()));
        let (mut sent, mut failed) = (0, Vec::<String>::new());
        for (i, (rid, name, email)) in recipients.iter().enumerate() {
            if i > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
            let mut data = Obj::new();
            data.insert("subject".into(), json!(subject));
            data.insert("customerName".into(), json!(name));
            data.insert("courseTitle".into(), t.get("title").cloned().unwrap_or(Value::Null));
            data.insert("courseDate".into(), json!(course_date));
            data.insert("courseLocation".into(), t.get("location").cloned().unwrap_or(Value::Null));
            data.insert("message".into(), json!(text));
            data.insert("reservationLink".into(), json!(crate::jobs::courses::reservation_link(&ctx, rid)));
            data.insert("canReply".into(), json!(!reply_to.is_empty()));
            if !reply_to.is_empty() {
                data.insert("reply_to".into(), json!(reply_to));
            }
            data.insert("term_id".into(), json!(id));
            let ok = crate::provoz::customer_email::send_customer_email(
                &ctx,
                crate::provoz::customer_email::CustomerEmail {
                    template: "course-message".into(),
                    to: Some(email.clone()),
                    key: format!("course-message:{key}:{rid}"),
                    data,
                    order_id: None,
                    locale: None,
                },
            )
            .await;
            match ok {
                Ok(true) => sent += 1,
                _ => failed.push(name.clone()),
            }
        }
        Ok(Json(json!({ "sent": sent, "failed": failed, "without_email": without })).into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

async fn update_reservation(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let ps = b.get("payment_status").and_then(Value::as_str);
    let notify = super::super::merchant_orders::truthy(b.get("notify"));
    let r: ApiResult<Response> = async {
        let pool = &state.db;
        let Some(cur) = sqlx::query("select * from course_reservation where id = $1 and deleted_at is null").bind(&id).fetch_optional(pool).await? else {
            return Ok(bad(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
        };
        let cur = row_json(&cur);
        let term_ok: bool = sqlx::query_scalar("select exists(select 1 from course_term where id = $1 and deleted_at is null)").bind(cur.get("term_id").and_then(Value::as_str).unwrap_or("")).fetch_one(pool).await?;
        if !term_ok {
            return Ok(bad(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
        }
        if cur.get("status").and_then(Value::as_str) == Some("cancelled") {
            return Ok(bad(StatusCode::BAD_REQUEST, "Zrušená rezervace se nedá upravovat."));
        }
        let mut ch = Obj::new();
        let cur_ps = cur.get("payment_status").and_then(Value::as_str);
        if ps == Some("paid") && cur_ps != Some("paid") {
            ch.insert("payment_status".into(), json!("paid"));
            ch.insert("paid_at".into(), json!(crate::db::iso(Utc::now())));
        }
        if ps == Some("pending") && cur_ps == Some("paid") {
            if cur.get("payment_method").and_then(Value::as_str) == Some("online") {
                return Ok(bad(StatusCode::BAD_REQUEST, "U platby kartou se zaplaceno odznačit nedá — peníze dorazily přes platební bránu. Pokud je chcete vrátit, zrušte rezervaci."));
            }
            ch.insert("payment_status".into(), json!("pending"));
            ch.insert("paid_at".into(), Value::Null);
        }
        let became_paid = ch.contains_key("payment_status") && ps == Some("paid");
        if let Some(n) = b.get("note") {
            // `body.note?.trim()` — číslo, pravdivostní hodnota nebo objekt = TypeError → 500.
            if !n.is_null() && !n.is_string() {
                return Err(crate::error::ApiError::Other(anyhow::anyhow!("body.note?.trim is not a function")));
            }
            let t = n.as_str().map(str::trim).unwrap_or("");
            ch.insert("note".into(), if t.is_empty() { Value::Null } else { json!(t) });
        }
        let ctx = ctx(&state);
        if ch.is_empty() {
            crate::jobs::courses::sync_course_money(&ctx, &id).await;
            return Ok(Json(json!({ "reservation": reservation_json(&cur) })).into_response());
        }
        let mut tx = pool.begin().await?;
        wdb::update(&mut tx, "course_reservation", &cur, &ch).await?;
        tx.commit().await?;
        // Potvrzení o zaplacení na místě — jen když se o ně řekne (`notify`) a je kam.
        let mut email_sent = false;
        if became_paid && notify && crate::admin::merchant_orders::truthy(cur.get("email")) {
            use crate::jobs::courses as jc;
            let sent: anyhow::Result<bool> = async {
                let list = jc::reservations_where(&ctx, "id = $1", &[&id]).await?;
                let (Some(res), Some(term)) = (list.first(), jc::term_by_id(&ctx, cur.get("term_id").and_then(Value::as_str).unwrap_or("")).await?) else { return Ok(false) };
                let pdf = cur.get("idoklad_pdf_url").and_then(Value::as_str).filter(|s| !s.is_empty());
                jc::send_confirmed_with(&ctx, res, &term, jc::Variant::Paid, pdf, Some(format!("course-paid-onsite:{id}"))).await
            }
            .await;
            email_sent = sent.unwrap_or_else(|e| {
                tracing::error!("[kurzy] Potvrzení o zaplacení ({id}) se nepodařilo odeslat: {e}");
                false
            });
        }
        let updated = sqlx::query("select * from course_reservation where id = $1").bind(&id).fetch_one(pool).await?;
        let updated = row_json(&updated);
        crate::jobs::courses::sync_course_money(&ctx, &id).await;
        Ok(Json(json!({ "reservation": reservation_json(&updated), "email_sent": email_sent })).into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

// ── žádost o místo: schválit / zamítnout (admin díl 6) ──────────────────────────
//
// `POST /admin/courses/reservation-requests/:id` `{action: approve|deny, note?}`
// (`lib/course-request.ts`): schválení = výjimka nad kapacitu — rezervace online
// s výběrem platby (`payment_choice_pending`), cena `quoteFor(osob, termín)`; zamítnutí jen
// stav. Oba e-mail `course-request` (approved / denied). Odpověď vrací žádost tak, jak se
// načetla (i s termínem), jen s novým stavem — jako Medusa.

pub fn request_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/courses/reservation-requests/{id}", post(decide_request))
}

fn msg(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

async fn decide_request(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return msg(StatusCode::BAD_REQUEST, "Neplatné rozhodnutí.") };
    let action = b.get("action").and_then(Value::as_str).unwrap_or("").to_string();
    let note_ok = match b.get("note") {
        None => true,
        Some(Value::String(s)) => s.trim().encode_utf16().count() <= 2000,
        _ => false,
    };
    if !["approve", "deny"].contains(&action.as_str()) || !note_ok {
        return msg(StatusCode::BAD_REQUEST, "Neplatné rozhodnutí.");
    }
    let note = b.get("note").and_then(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let r: ApiResult<Response> = async {
        let entry: Option<Obj> = sqlx::query("select * from course_waitlist where id = $1 and deleted_at is null").bind(&id).fetch_optional(&state.db).await?.as_ref().map(row_json);
        let term: Option<Obj> = match &entry {
            Some(e) => sqlx::query("select * from course_term where id = $1 and deleted_at is null").bind(e.get("term_id").and_then(Value::as_str).unwrap_or("")).fetch_optional(&state.db).await?.as_ref().map(row_json),
            None => None,
        };
        let (Some(mut entry), Some(term)) = (entry, term) else { return Ok(msg(StatusCode::NOT_FOUND, "Žádost nebyla nalezena.")) };
        if entry.get("status").and_then(Value::as_str).is_some_and(|s| !s.is_empty() && s != "waiting") {
            return Ok(msg(StatusCode::BAD_REQUEST, "O žádosti už je rozhodnuto."));
        }
        let now = crate::db::iso(Utc::now());
        let mut reservation: Option<Obj> = None;
        if action == "approve" {
            let starts = term.get("starts_at").and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc));
            if term.get("status").and_then(Value::as_str) != Some("published") || starts.is_none_or(|s| s <= Utc::now()) {
                return Ok(msg(StatusCode::BAD_REQUEST, "Termín už není v nabídce nebo proběhl."));
            }
            let party = (to_number(entry.get("party_size")).trunc() as i64).max(1);
            // `quoteFor(osob, termín)` — objemové ceny vypnuté, dětská cena se tu nepočítá.
            let total = ((to_number(term.get("price_single")) * party as f64) * 100.0).round() / 100.0;
            let raw_num = |v: f64| json!({ "value": crate::body::js_string(&crate::db::num_json(v)), "precision": 20 });
            let rid = crate::ids::ulid();
            let note_text = [entry.get("note").and_then(Value::as_str).filter(|s| !s.is_empty()).map(|n| format!("Žádost: {n}")), Some("Výjimka nad kapacitu (schválená žádost).".to_string())]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" ");
            let mut row = Obj::new();
            row.insert("id".into(), json!(rid));
            row.insert("term_id".into(), term.get("id").cloned().unwrap_or(Value::Null));
            row.insert("customer_id".into(), Value::Null);
            row.insert("name".into(), entry.get("name").cloned().unwrap_or(Value::Null));
            row.insert("email".into(), json!(entry.get("email").and_then(Value::as_str).unwrap_or("").to_lowercase()));
            row.insert("phone".into(), entry.get("phone").filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).cloned().unwrap_or(Value::Null));
            row.insert("party_size".into(), json!(party));
            row.insert("pricing_tier".into(), json!("single"));
            row.insert("total_price".into(), crate::db::num_json(total));
            row.insert("raw_total_price".into(), raw_num(total));
            row.insert("payment_method".into(), json!("online"));
            row.insert("payment_status".into(), json!("pending"));
            row.insert("payment_choice_pending".into(), json!(true));
            row.insert("paid_amount".into(), json!(0));
            row.insert("raw_paid_amount".into(), raw_num(0.0));
            row.insert("amount_due".into(), crate::db::num_json(total));
            row.insert("raw_amount_due".into(), raw_num(total));
            row.insert("status".into(), json!("active"));
            row.insert("source".into(), json!("manual"));
            row.insert("note".into(), json!(note_text));
            let mut tx = state.db.begin().await?;
            wdb::insert(&mut tx, "course_reservation", &row).await?;
            let mut ch = Obj::new();
            ch.insert("status".into(), json!("approved"));
            ch.insert("decided_at".into(), json!(now));
            ch.insert("decision_note".into(), json!(note));
            ch.insert("reservation_id".into(), json!(rid));
            wdb::force_update(&mut tx, "course_waitlist", &id, &ch).await?;
            tx.commit().await?;
            reservation = Some(row);
        } else {
            let mut ch = Obj::new();
            ch.insert("status".into(), json!("denied"));
            ch.insert("decided_at".into(), json!(now));
            ch.insert("decision_note".into(), json!(note));
            let mut tx = state.db.begin().await?;
            wdb::force_update(&mut tx, "course_waitlist", &id, &ch).await?;
            tx.commit().await?;
        }
        let variant = if action == "approve" { "approved" } else { "denied" };
        request_email(&ctx, &entry, &term, variant, reservation.as_ref(), note.as_deref()).await;
        entry.insert("term".into(), Value::Object(term.clone()));
        entry.insert("status".into(), json!(variant));
        Ok(match reservation {
            Some(r) => {
                let rid = r.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                crate::jobs::courses::sync_course_money(&ctx, &rid).await;
                entry.insert("reservation_id".into(), json!(rid));
                Json(json!({ "request": entry, "reservation_id": rid })).into_response()
            }
            None => Json(json!({ "request": entry })).into_response(),
        })
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

/// `sendCourseRequestEmail(entry, term, variant, {reservation, decisionNote})` — chyba se spolkne.
async fn request_email(ctx: &Ctx, entry: &Obj, term: &Obj, variant: &str, reservation: Option<&Obj>, note: Option<&str>) {
    let title = term.get("title").and_then(Value::as_str).unwrap_or("").to_string();
    let subject = match variant {
        "approved" => format!("Místo na kurzu {title} pro vás mám — potvrďte rezervaci"),
        _ => format!("Kurz {title} — místo vám bohužel nabídnout nemohu"),
    };
    let starts = term.get("starts_at").and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc));
    let name = entry.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("Vážený zákazníku");
    let party = to_number(entry.get("party_size")).trunc() as i64;
    let mut data = Obj::new();
    data.insert("subject".into(), json!(subject));
    data.insert("variant".into(), json!(variant));
    data.insert("customerName".into(), json!(name));
    data.insert("courseTitle".into(), json!(title));
    data.insert("courseDate".into(), json!(crate::jobs::courses::format_course_date(starts)));
    data.insert("courseLocation".into(), term.get("location").cloned().unwrap_or(Value::Null));
    data.insert("partySize".into(), json!(if party == 0 { 1 } else { party }));
    data.insert("totalAmount".into(), json!(reservation.map(|r| crate::provoz::customer_email::format_money(to_number(r.get("total_price")), Some("czk"), "cs")).unwrap_or_default()));
    data.insert("reservationLink".into(), json!(reservation.and_then(|r| r.get("id").and_then(Value::as_str)).map(|id| crate::jobs::courses::reservation_link(ctx, id)).unwrap_or_default()));
    data.insert("decisionNote".into(), json!(note.unwrap_or("")));
    let _ = crate::provoz::customer_email::send_customer_email(
        ctx,
        crate::provoz::customer_email::CustomerEmail {
            template: "course-request".into(),
            to: entry.get("email").and_then(Value::as_str).map(str::to_string),
            key: format!("course-request:{variant}:{}", entry.get("id").and_then(Value::as_str).unwrap_or("")),
            data,
            order_id: None,
            locale: None,
        },
    )
    .await;
}

// ── faktura k rezervaci (admin díl 7) ───────────────────────────────────────────

/// `POST /admin/courses/reservations/:id/invoice` — faktura iDokladu k zaplacené rezervaci
/// (`ensureInvoiceForCourseReservation`) a potvrzení s fakturou (`paid`, klíč s číslem
/// faktury). Bez iDokladu / s chybou 502 s důvodem.
pub fn invoice_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/courses/reservations/{id}/invoice", post(invoice))
}

async fn invoice(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    use crate::jobs::courses as jc;
    let ctx = ctx(&state);
    let r: anyhow::Result<Response> = async {
        let list = jc::reservations_where(&ctx, "id = $1", &[&id]).await?;
        let term = match list.first() {
            Some(r) => jc::term_by_id(&ctx, &r.term_id).await?,
            None => None,
        };
        let (Some(res), Some(term)) = (list.first(), term) else {
            return Ok(bad(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
        };
        if res.payment_status != "paid" {
            return Ok(bad(StatusCode::BAD_REQUEST, "Fakturu vystavíme až k zaplacené rezervaci. U platby na místě ji nejdřív označte jako zaplacenou."));
        }
        let inv = crate::checkout::courses::ensure_invoice(&ctx, res, &term).await;
        if matches!(inv.status, "failed" | "skipped") {
            tracing::warn!("[kurzy] Fakturu k rezervaci {id} se nepodařilo vystavit: {}", inv.reason.as_deref().unwrap_or("neznámý důvod"));
            let message = match &inv.reason {
                Some(r) => format!("Fakturu se nepodařilo vystavit. {r}"),
                None => "Fakturu se nepodařilo vystavit.".into(),
            };
            return Ok((StatusCode::BAD_GATEWAY, Json(json!({ "message": message, "status": inv.status }))).into_response());
        }
        let stored: Option<String> = sqlx::query_scalar("select idoklad_pdf_url from course_reservation where id = $1").bind(&id).fetch_one(&state.db).await?;
        let pdf = inv.pdf_url.clone().or(stored);
        let key = format!("course-invoice:{id}:{}", inv.invoice_number.clone().unwrap_or_else(|| inv.status.to_string()));
        let sent = match jc::send_confirmed_with(&ctx, res, &term, jc::Variant::Paid, pdf.as_deref(), Some(key)).await {
            Ok(s) => s,
            Err(e) => {
                tracing::error!("[kurzy] Fakturu k rezervaci {id} se podařilo vystavit, ale e-mail neodešel: {e}");
                false
            }
        };
        let row = sqlx::query("select * from course_reservation where id = $1").bind(&id).fetch_one(&state.db).await?;
        Ok(Json(json!({
            "reservation": reservation_json(&row_json(&row)),
            "invoice": { "status": inv.status, "invoice_number": inv.invoice_number, "pdf_url": inv.pdf_url },
            "email_sent": sent,
        }))
        .into_response())
    }
    .await;
    r.unwrap_or_else(|e| crate::error::ApiError::Other(e).into_response())
}

// ── zrušení termínu (admin díl 7) ───────────────────────────────────────────────

/// `POST /admin/courses/terms/:id/cancel` — termín zrušený, jeho živé rezervace zrušené
/// (`term_cancelled`), přepočet peněz a e-mail `course-term-cancelled` každému s adresou.
/// Rezervace zaplacené kartou se nejdřív vrátí přes ComGate po jedné (`refundSequentially` +
/// `refundCourseReservation` = `course_money::refund_reservation`), e-mail pak říká, jestli
/// automaticky. Odpověď nese termín a rezervace tak, jak je route drží v paměti
/// (nový stav, ale `updated_at` a peníze z doby před zápisem).
pub fn cancel_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/courses/terms/{id}/cancel", post(cancel_term))
}

async fn cancel_term(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    use crate::jobs::courses as jc;
    drop(req);
    let ctx = ctx(&state);
    let r: anyhow::Result<Option<Response>> = async {
        let pool = &state.db;
        let Some(term) = sqlx::query("select * from course_term where id = $1 and deleted_at is null").bind(&id).fetch_optional(pool).await? else {
            return Ok(Some(bad(StatusCode::NOT_FOUND, "Termín nebyl nalezen.")));
        };
        let mut term = row_json(&term);
        if term.get("status").and_then(Value::as_str) == Some("cancelled") {
            return Ok(Some(bad(StatusCode::BAD_REQUEST, "Termín už je zrušený.")));
        }
        let mut res: Vec<Obj> = sqlx::query("select * from course_reservation where term_id = $1 and deleted_at is null order by id").bind(&id).fetch_all(pool).await?.iter().map(row_json).collect();
        let st = |r: &Obj, k: &str| r.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let live = |r: &Obj| st(r, "status") != "cancelled";
        let mut tx = pool.begin().await?;
        let mut ch = Obj::new();
        ch.insert("status".into(), json!("cancelled"));
        wdb::update(&mut tx, "course_term", &term, &ch).await?;
        tx.commit().await?;
        term.insert("status".into(), json!("cancelled"));
        let now = crate::db::iso(Utc::now());
        let affected: Vec<String> = res.iter().filter(|r| live(r)).map(|r| st(r, "id")).collect();
        for r in res.iter_mut().filter(|r| affected.contains(&st(r, "id"))) {
            let mut ch = Obj::new();
            ch.insert("status".into(), json!("cancelled"));
            ch.insert("cancelled_at".into(), json!(now));
            ch.insert("cancel_reason".into(), json!("term_cancelled"));
            let mut tx = pool.begin().await?;
            if let Err(e) = wdb::update(&mut tx, "course_reservation", r, &ch).await {
                tracing::error!("[kurzy] Rezervaci {} se nepodařilo označit jako zrušenou: {e}", st(r, "id"));
            }
            tx.commit().await?;
            for (k, v) in ch {
                r.insert(k, v);
            }
        }
        // Nejdřív peníze (karta po jedné), pak e-maily — text závisí na výsledku.
        let paid_online: Vec<Obj> = res.iter().filter(|r| affected.contains(&st(r, "id")) && st(r, "payment_method") == "online" && st(r, "payment_status") == "paid").cloned().collect();
        let mut refunded_ids: Vec<String> = Vec::new();
        for r in &paid_online {
            use crate::store::orders::course_money::{refund_reservation, RefundOutcome};
            if matches!(refund_reservation(&ctx, r).await, RefundOutcome::Refunded(_) | RefundOutcome::AlreadyRefunded) {
                refunded_ids.push(st(r, "id"));
            }
        }
        for rid in &affected {
            jc::sync_course_money(&ctx, rid).await;
        }
        let t = jc::term_by_id(&ctx, &id).await?;
        let mut emails = 0;
        let mut without: Vec<Value> = Vec::new();
        for r in res.iter().filter(|r| affected.contains(&st(r, "id"))) {
            if !crate::admin::merchant_orders::truthy(r.get("email")) {
                without.push(r.get("name").cloned().unwrap_or(Value::Null));
                continue;
            }
            let list = jc::reservations_where(&ctx, "id = $1", &[&st(r, "id")]).await?;
            let (Some(one), Some(t)) = (list.first(), t.as_ref()) else { continue };
            let mut data = jc::base_data(&ctx, one, t);
            data.insert("paidOnline".into(), json!(st(r, "payment_method") == "online" && st(r, "payment_status") == "paid"));
            data.insert("paidOnSite".into(), json!(st(r, "payment_method") == "on_site" && st(r, "payment_status") == "paid"));
            data.insert("refundedAutomatically".into(), json!(refunded_ids.contains(&st(r, "id"))));
            let sent = crate::provoz::customer_email::send_customer_email(
                &ctx,
                crate::provoz::customer_email::CustomerEmail { template: "course-term-cancelled".into(), to: r.get("email").and_then(Value::as_str).map(str::to_string), key: format!("course-term-cancelled:{id}:{}", st(r, "id")), data, order_id: None, locale: None },
            )
            .await
            .unwrap_or_else(|e| {
                tracing::error!("[kurzy] E-mail o zrušení termínu {id} pro {} se nepodařilo odeslat: {e}", st(r, "email"));
                false
            });
            if sent {
                emails += 1;
            }
        }
        let on_site: Vec<&Obj> = res.iter().filter(|r| affected.contains(&st(r, "id")) && st(r, "payment_method") == "on_site" && st(r, "payment_status") == "paid").collect();
        let amount = |r: &Obj| crate::admin::merchant_orders::jn(to_number(r.get("total_price")));
        let manual: Vec<&Obj> = paid_online.iter().filter(|r| !refunded_ids.contains(&st(r, "id"))).collect();
        Ok(Some(
            Json(json!({
                "term": term_json(&term, &res, &[]),
                "emails_sent": emails,
                "reservations_without_email": without,
                "paid_online": paid_online.iter().map(|r| {
                    let done = refunded_ids.contains(&st(r, "id"));
                    json!({ "id": r.get("id"), "name": r.get("name"), "email": r.get("email").cloned().unwrap_or(Value::Null), "total_price": amount(r), "refunded": done, "refund_failed": !done })
                }).collect::<Vec<_>>(),
                "paid_on_site": on_site.iter().map(|r| json!({ "id": r.get("id"), "name": r.get("name"), "total_price": amount(r) })).collect::<Vec<_>>(),
                "refunds": {
                    "refunded_count": refunded_ids.len(),
                    "manual_count": manual.len() + on_site.len(),
                    "manual_names": manual.iter().map(|r| r.get("name").cloned().unwrap_or(Value::Null))
                        .chain(on_site.iter().map(|r| json!(format!("{} (platil na místě)", crate::body::js_string(r.get("name").unwrap_or(&Value::Null))))))
                        .collect::<Vec<_>>(),
                },
            }))
            .into_response(),
        ))
    }
    .await;
    match r {
        Ok(Some(res)) => res,
        // Každá větev výš vrací odpověď (i termín se zaplacenou kartou, díl feat-admin).
        Ok(None) => crate::error::ApiError::Other(anyhow::anyhow!("zrušení termínu {id}: bez odpovědi")).into_response(),
        Err(e) => crate::error::ApiError::Other(e).into_response(),
    }
}

// ── založení termínů (admin díl 7) ──────────────────────────────────────────────

/// `POST /admin/courses/terms` — termín(y) z průvodce: dny v kalendáři + čas (i týdenní
/// opakování do data) nebo začátek (+ opakování); výskyty v pražském čase
/// (`modules/course/recurrence.ts`, nejvýš 60), stejný název ve stejný okamžik se přeskočí.
/// Tělo mimo validátor → 400 `invalid_data`.
pub fn create_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/courses/terms", post(create_terms))
}

const MAX_OCCURRENCES: usize = 60;

/// `utcFromPragueWallClock` — dvojí odhad posunu jako TS.
fn utc_from_prague(y: i32, m: u32, d: u32, h: u32, min: u32) -> Option<DateTime<Utc>> {
    use chrono::TimeZone;
    let as_if = Utc.with_ymd_and_hms(y, m, d, h, min, 0).single()?;
    let offset = |t: DateTime<Utc>| chrono::Duration::hours(crate::jobs::cas::prague_offset_hours(t));
    let first = as_if - offset(as_if);
    Some(as_if - offset(first))
}

fn day_key(d: chrono::NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn parse_day_key(k: &str) -> Option<chrono::NaiveDate> {
    let re = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("regex");
    if !re.is_match(k) {
        return None;
    }
    chrono::NaiveDate::parse_from_str(k, "%Y-%m-%d").ok()
}

/// `normalizeUntilDayKey`: den „RRRR-MM-DD“, nebo okamžik ISO → pražský den. `Err` = jiný
/// tvar textu (JS `Date` parser — nechá se Meduse).
fn until_key(u: &str) -> Result<Option<String>, ()> {
    let re = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("regex");
    if re.is_match(u) {
        return Ok(parse_day_key(u).map(day_key));
    }
    match DateTime::parse_from_rfc3339(u) {
        Ok(t) => Ok(Some(day_key(crate::jobs::cas::prague(t.with_timezone(&Utc)).date()))),
        Err(_) => Err(()),
    }
}

fn iso_ms(t: DateTime<Utc>) -> String {
    crate::db::iso(t)
}

/// `planMultiDayOccurrences`.
fn plan_multi_day(days: &[String], time: &str, until: Option<&str>) -> Result<(Vec<String>, bool), &'static str> {
    let re = regex::Regex::new(r"^([01]\d|2[0-3]):([0-5]\d)$").expect("regex");
    let Some(c) = re.captures(time.trim()) else { return Err("Čas začátku není platný — zadejte ho ve tvaru 17:00.") };
    let (h, mi): (u32, u32) = (c[1].parse().unwrap_or(0), c[2].parse().unwrap_or(0));
    let mut uniq: Vec<String> = Vec::new();
    for d in days {
        if !uniq.contains(d) {
            uniq.push(d.clone());
        }
    }
    if uniq.is_empty() {
        return Err("Vyberte v kalendáři aspoň jeden den.");
    }
    if uniq.iter().any(|k| parse_day_key(k).is_none()) {
        return Err("Některý z vybraných dnů není platné datum.");
    }
    uniq.sort();
    let mut instants: Vec<String> = Vec::new();
    for k in &uniq {
        let mut date = parse_day_key(k).expect("ověřeno");
        loop {
            if let Some(t) = utc_from_prague(chrono::Datelike::year(&date), chrono::Datelike::month(&date), chrono::Datelike::day(&date), h, mi) {
                let s = iso_ms(t);
                if !instants.contains(&s) {
                    instants.push(s);
                }
            }
            let Some(u) = until else { break };
            let next = date + chrono::Duration::days(7);
            if day_key(next).as_str() > u {
                break;
            }
            date = next;
            if instants.len() > MAX_OCCURRENCES * 4 {
                break;
            }
        }
    }
    instants.sort();
    let truncated = instants.len() > MAX_OCCURRENCES;
    instants.truncate(MAX_OCCURRENCES);
    Ok((instants, truncated))
}

/// `planWeeklyOccurrences`.
fn plan_weekly(start: DateTime<Utc>, until: &str) -> Result<(Vec<String>, bool), &'static str> {
    let wall = crate::jobs::cas::prague(start);
    let mut date = wall.date();
    if until < day_key(date).as_str() {
        return Err("Konec opakování je dřív než první termín — posuňte ho na pozdější datum.");
    }
    let (h, mi) = (chrono::Timelike::hour(&wall), chrono::Timelike::minute(&wall));
    let sec = chrono::Timelike::second(&wall);
    let mut out = Vec::new();
    let mut truncated = false;
    while day_key(date).as_str() <= until {
        if out.len() >= MAX_OCCURRENCES {
            truncated = true;
            break;
        }
        if let Some(t) = utc_from_prague(chrono::Datelike::year(&date), chrono::Datelike::month(&date), chrono::Datelike::day(&date), h, mi) {
            out.push(iso_ms(t + chrono::Duration::seconds(sec as i64)));
        }
        date += chrono::Duration::days(7);
    }
    Ok((out, truncated))
}

async fn create_terms(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    // Povinná pole a tvar průvodce; jinak 400 `invalid_data`.
    let text_ok = |k: &str| b.get(k).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty() && s.trim().encode_utf16().count() <= 200);
    if !text_ok("title") || !text_ok("location") || !b.contains_key("capacity") || !b.contains_key("price_single") {
        return invalid("Vyplňte název, místo, kapacitu a cenu.");
    }
    let status = match b.get("status") {
        None => "draft",
        Some(Value::String(s)) if s == "draft" || s == "published" => s.as_str(),
        _ => return invalid("Neplatný stav termínu."),
    };
    let days: Option<Vec<String>> = match b.get("days") {
        None => None,
        Some(Value::Array(a)) if !a.is_empty() && a.len() <= 60 && a.iter().all(Value::is_string) => Some(a.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).collect()),
        _ => return invalid("Neplatné dny termínu."),
    };
    let time: Option<String> = match b.get("time") {
        None => None,
        Some(Value::String(s)) => Some(s.trim().to_string()),
        _ => return invalid("Neplatný čas termínu."),
    };
    let starts: Option<DateTime<Utc>> = match b.get("starts_at") {
        None => None,
        Some(Value::String(s)) => match DateTime::parse_from_rfc3339(s) {
            Ok(d) => Some(d.with_timezone(&Utc)),
            Err(_) => return invalid("Neplatný začátek termínu."),
        },
        _ => return invalid("Neplatný začátek termínu."),
    };
    let repeat_until: Option<String> = match b.get("repeat") {
        None => None,
        Some(Value::Object(o)) if o.get("frequency").and_then(Value::as_str) == Some("weekly") && o.get("until").and_then(Value::as_str).is_some_and(|u| !u.trim().is_empty()) => {
            Some(o["until"].as_str().unwrap_or("").trim().to_string())
        }
        _ => return invalid("Neplatné opakování termínu."),
    };
    let multi = days.as_ref().is_some_and(|d| !d.is_empty()) && time.as_ref().is_some_and(|t| !t.is_empty());
    if starts.is_none() && !multi {
        return invalid("Zadejte začátek termínu, nebo dny a čas.");
    }
    let mut patch_body = b.clone();
    for k in ["days", "time", "repeat", "status", "starts_at"] {
        patch_body.remove(k);
    }
    let Some((fields, _)) = parse_term_patch(&patch_body) else { return invalid("Neplatné údaje termínu.") };
    let has = |k: &str| b.get(k).is_some_and(|v| !v.is_null());
    if has("group_min") != has("price_group_per_person") {
        return invalid("Skupinová cena potřebuje minimální počet osob (a naopak).");
    }
    let untilk = match repeat_until.as_deref().map(until_key) {
        None => None,
        Some(Ok(k)) => Some(k),
        Some(Err(())) => return invalid("Datum konce opakování není platné."),
    };
    let plan = match (&untilk, multi) {
        (Some(None), _) => Err("Datum konce opakování není platné."),
        (u, true) => plan_multi_day(days.as_deref().unwrap_or(&[]), time.as_deref().unwrap_or(""), u.clone().flatten().as_deref()),
        (Some(Some(u)), false) => plan_weekly(starts.expect("ověřeno"), u),
        (None, false) => Ok((vec![iso_ms(starts.expect("ověřeno"))], false)),
    };
    let (occurrences, truncated) = match plan {
        Ok(p) => p,
        Err(m) => return bad(StatusCode::BAD_REQUEST, m),
    };
    let title = b["title"].as_str().unwrap_or("").trim().to_string();
    let r: ApiResult<Response> = async {
        let pool = &state.db;
        let taken: Vec<(Option<String>, DateTime<Utc>)> =
            sqlx::query_as("select title, starts_at from course_term where deleted_at is null and status <> 'cancelled'").fetch_all(pool).await?;
        let mut occupied: Vec<String> = taken.into_iter().filter(|(t, _)| t.as_deref().map(str::trim) == Some(title.as_str())).map(|(_, s)| iso_ms(s)).collect();
        let (mut created, mut skipped) = (Vec::new(), Vec::new());
        for occ in occurrences {
            if occupied.contains(&occ) {
                skipped.push(occ);
                continue;
            }
            let mut row = Obj::new();
            row.insert("id".into(), json!(crate::ids::ulid()));
            row.insert("title".into(), json!(title));
            row.insert("location".into(), fields.get("location").cloned().unwrap_or(Value::Null));
            row.insert("starts_at".into(), json!(occ));
            row.insert("duration_minutes".into(), fields.get("duration_minutes").cloned().unwrap_or(Value::Null));
            row.insert("capacity".into(), fields.get("capacity").cloned().unwrap_or(Value::Null));
            for k in ["price_single", "price_two", "price_group_per_person"] {
                let v = fields.get(k).cloned().unwrap_or(Value::Null);
                big(&mut row, k, &v);
            }
            row.insert("group_min".into(), fields.get("group_min").cloned().unwrap_or(Value::Null));
            for k in ["volume_pricing_enabled", "price_child", "raw_price_child", "child_max_age"] {
                if let Some(v) = fields.get(k) {
                    row.insert(k.into(), v.clone());
                }
            }
            row.insert("status".into(), json!(status));
            row.insert("note".into(), fields.get("note").cloned().unwrap_or(Value::Null));
            let mut tx = pool.begin().await?;
            wdb::insert(&mut tx, "course_term", &row).await?;
            tx.commit().await?;
            let saved = sqlx::query("select * from course_term where id = $1").bind(row["id"].as_str().unwrap_or("")).fetch_one(pool).await?;
            created.push(term_json(&row_json(&saved), &[], &[]));
            occupied.push(occ);
        }
        Ok((
            StatusCode::CREATED,
            Json(json!({
                "terms": created,
                "term": created.first().cloned().unwrap_or(Value::Null),
                "created": created.len(),
                "skipped": skipped.len(),
                "skipped_dates": skipped,
                "failed": 0,
                "failed_dates": [],
                "truncated": truncated,
            })),
        )
            .into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

// ── hromadná úprava termínů (admin díl 7) ───────────────────────────────────────

/// `POST /admin/courses/terms/bulk` `{scope, patch}` — výběr (`resolveScopeTermIds`: vybrané,
/// všechny nadcházející, období v pražských dnech; zrušené nikdy), úprava polí, kapacita
/// pod obsazená místa termín přeskočí. Neplatné tělo → 400 `invalid_data`.
pub fn bulk_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/courses/terms/bulk", post(bulk_terms))
}

async fn bulk_terms(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let (Some(scope), Some(patch)) = (b.get("scope").and_then(Value::as_object), b.get("patch").and_then(Value::as_object)) else { return invalid("Chybí rozsah (scope) nebo úprava (patch).") };
    let day = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("regex");
    enum Scope {
        Ids(Vec<String>),
        Upcoming,
        Period(String, String),
    }
    let scope = match scope.get("kind").and_then(Value::as_str) {
        Some("terms") => match scope.get("ids") {
            Some(Value::Array(a)) if !a.is_empty() && a.iter().all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty())) => Scope::Ids(a.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).collect()),
            _ => return invalid("Vyberte aspoň jeden termín."),
        },
        Some("all_upcoming") => Scope::Upcoming,
        Some("period") => {
            let f = scope.get("from").and_then(Value::as_str).map(str::trim).filter(|s| day.is_match(s));
            let t = scope.get("to").and_then(Value::as_str).map(str::trim).filter(|s| day.is_match(s));
            match (f, t) {
                (Some(f), Some(t)) => Scope::Period(f.to_string(), t.to_string()),
                _ => return invalid("Neplatné období (od–do, RRRR-MM-DD)."),
            }
        }
        _ => return invalid("Neplatný rozsah úpravy."),
    };
    const KEYS: [&str; 9] = ["note", "price_single", "price_two", "group_min", "price_group_per_person", "capacity", "volume_pricing_enabled", "price_child", "child_max_age"];
    if patch.keys().any(|k| !KEYS.contains(&k.as_str())) {
        return invalid("Úprava obsahuje pole, které hromadně měnit nejde.");
    }
    let Some((fields, capacity)) = parse_term_patch(patch) else { return invalid("Neplatné údaje termínu.") };
    if patch.is_empty() {
        return bad(StatusCode::BAD_REQUEST, "Není co uložit — nezměnili jste žádné pole.");
    }
    let r: ApiResult<Response> = async {
        let pool = &state.db;
        let terms: Vec<Obj> = sqlx::query("select * from course_term where deleted_at is null order by id").fetch_all(pool).await?.iter().map(row_json).collect();
        let now = Utc::now();
        let live: Vec<&Obj> = terms.iter().filter(|t| t.get("status").and_then(Value::as_str) != Some("cancelled")).collect();
        let starts = |t: &Obj| t.get("starts_at").and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc));
        let upcoming = || live.iter().copied().filter(|t| starts(t).is_some_and(|s| s >= now));
        let target: Vec<String> = match &scope {
            Scope::Ids(ids) => live.iter().filter(|t| ids.iter().any(|i| Some(i.as_str()) == t.get("id").and_then(Value::as_str))).filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string)).collect(),
            Scope::Upcoming => upcoming().filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string)).collect(),
            Scope::Period(f, t) => {
                let (from, to) = if f <= t { (f.clone(), t.clone()) } else { (t.clone(), f.clone()) };
                upcoming()
                    .filter(|x| starts(x).is_some_and(|s| {
                        let k = crate::jobs::cas::prague(s).date().format("%Y-%m-%d").to_string();
                        k >= from && k <= to
                    }))
                    .filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string))
                    .collect()
            }
        };
        if target.is_empty() {
            return Ok(bad(StatusCode::BAD_REQUEST, "Tenhle výběr neobsahuje žádný termín, který jde upravit. Zkuste jiný rozsah."));
        }
        let (mut updated, mut over) = (Vec::new(), Vec::new());
        for t in &terms {
            let id = t.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            if !target.contains(&id) {
                continue;
            }
            if let Some(cap) = capacity {
                let taken: i64 = sqlx::query_scalar("select coalesce(sum(greatest(trunc(party_size)::int8, 0)), 0)::int8 from course_reservation where term_id = $1 and deleted_at is null and status <> 'cancelled'").bind(&id).fetch_one(pool).await?;
                if cap < taken {
                    over.push(t.get("title").cloned().unwrap_or(Value::Null));
                    continue;
                }
            }
            let mut tx = pool.begin().await?;
            wdb::update(&mut tx, "course_term", t, &fields).await?;
            tx.commit().await?;
            updated.push(id);
        }
        let Json(list) = crate::admin::courses::terms(State(state.clone())).await?;
        Ok(Json(json!({
            "updated": updated.len(),
            "updated_ids": updated,
            "skipped_overbooked": over.len(),
            "skipped_overbooked_titles": over,
            "failed": 0,
            "terms": list.get("terms").cloned().unwrap_or(json!([])),
        }))
        .into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

// ── zrušení rezervace, žádost o zrušení, ruční rezervace ────────────────────────

/// - `POST /admin/courses/reservations/:id/cancel` — zrušení jedné rezervace majitelkou
///   (`cancel_reason = manual`), zaplacená kartou se hned vrací přes ComGate,
/// - `POST /admin/courses/reservations/:id/cancel-request` — rozhodnutí o žádosti zákazníka
///   o pozdní zrušení (`approve` s vrácením / bez, `deny` s důvodem),
/// - `POST /admin/courses/terms/:id/reservations` — ruční rezervace („zavolala paní Nováková“),
///   stejné `reserveSeats` jako web, platba vždy na místě.
pub fn reservation_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/courses/reservations/{id}/cancel", post(cancel_reservation))
        .route("/admin/courses/reservations/{id}/cancel-request", post(cancel_request))
        .route("/admin/courses/terms/{id}/reservations", post(manual_reservation))
}

fn st<'a>(r: &'a Obj, k: &str) -> &'a str {
    r.get(k).and_then(Value::as_str).unwrap_or("")
}

/// `sendCourseReservationCancelledEmail(reservation, term, {variant})` — e-mail od nás (ne
/// „na vaši žádost“); `false` = bez adresy / už odeslaný klíč; chyba se zaloguje.
async fn cancelled_email(ctx: &Ctx, id: &str, variant: &str) -> bool {
    use crate::jobs::courses as jc;
    let run = async {
        let Some(r) = jc::reservations_where(ctx, "id = $1", &[&id.to_string()]).await?.into_iter().next() else { return Ok(false) };
        let Some(t) = jc::term_by_id(ctx, &r.term_id).await? else { return Ok(false) };
        let mut data = jc::base_data(ctx, &r, &t);
        data.insert("variant".into(), json!(variant));
        data.insert("cancelledByCustomer".into(), json!(false));
        jc::send(ctx, "course-reservation-cancelled", r.email.clone(), format!("course-cancelled:{id}"), data).await
    };
    run.await.unwrap_or_else(|e: anyhow::Error| {
        tracing::error!("[kurzy] E-mail o zrušení rezervace {id} se nepodařilo odeslat: {e}");
        false
    })
}

/// Zrušení rezervace: `(status, cancelled_at, cancel_reason, …)` jedním zápisem.
async fn write_reservation(pool: &sqlx::PgPool, current: &Obj, ch: &Obj) -> ApiResult<()> {
    let mut tx = pool.begin().await?;
    wdb::update(&mut tx, "course_reservation", current, ch).await?;
    tx.commit().await?;
    Ok(())
}

async fn reservation_row(pool: &sqlx::PgPool, id: &str) -> ApiResult<Option<Obj>> {
    Ok(sqlx::query("select * from course_reservation where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await?.map(|r| row_json(&r)))
}

async fn term_row(pool: &sqlx::PgPool, id: &str) -> ApiResult<Option<Obj>> {
    Ok(sqlx::query("select * from course_term where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await?.map(|r| row_json(&r)))
}

async fn cancel_reservation(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    use crate::store::orders::course_money::{refund_reservation, RefundOutcome};
    let ctx = ctx(&state);
    let r: ApiResult<Response> = async {
        let pool = &state.db;
        let Some(mut res) = reservation_row(pool, &id).await? else {
            return Ok(bad(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
        };
        if st(&res, "status") == "cancelled" {
            return Ok(bad(StatusCode::BAD_REQUEST, "Rezervace už je zrušená."));
        }
        let term = term_row(pool, st(&res, "term_id")).await?;
        let mut ch = Obj::new();
        ch.insert("status".into(), json!("cancelled"));
        ch.insert("cancelled_at".into(), json!(crate::db::iso(Utc::now())));
        ch.insert("cancel_reason".into(), json!("manual"));
        write_reservation(pool, &res, &ch).await?;
        for (k, v) in ch {
            res.insert(k, v);
        }
        let paid_online = st(&res, "payment_method") == "online" && st(&res, "payment_status") == "paid";
        // Automatické vrácení — `refunded_at` hlídá, aby neproběhlo dvakrát.
        let refund = if paid_online { Some(refund_reservation(&ctx, &res).await) } else { None };
        let refunded = matches!(refund, Some(RefundOutcome::Refunded(_) | RefundOutcome::AlreadyRefunded));
        if matches!(refund, Some(RefundOutcome::Refunded(_))) {
            res.insert("refunded_at".into(), json!(crate::db::iso(Utc::now())));
        }
        let mut customer_emailed = false;
        if crate::admin::merchant_orders::truthy(res.get("email")) && term.is_some() {
            let variant = if !paid_online {
                "unpaid"
            } else if refunded {
                "refunded"
            } else {
                "manual_refund"
            };
            customer_emailed = cancelled_email(&ctx, &id, variant).await;
        }
        let term_id = term.as_ref().map(|t| st(t, "id").to_string()).filter(|t| !t.is_empty()).unwrap_or_else(|| st(&res, "term_id").to_string());
        if let Err(e) = crate::jobs::courses::notify_waitlist(&ctx, &term_id).await {
            tracing::error!("[kurzy] Upozornění čekatelů po zrušení rezervace {id} selhalo: {e}");
        }
        crate::jobs::courses::sync_course_money(&ctx, &id).await;
        let refund_json = refund.map(|o| {
            let amount = match o {
                RefundOutcome::Refunded(a) => crate::admin::merchant_orders::jn(a),
                _ => Value::Null,
            };
            json!({ "attempted": !matches!(o, RefundOutcome::NoCardPayment), "refunded": refunded, "amount": amount })
        });
        Ok(Json(json!({
            "reservation": reservation_json(&res),
            "customer_emailed": customer_emailed,
            "needs_manual_refund": paid_online && !refunded,
            "refund": refund_json,
        }))
        .into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

async fn cancel_request(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    use crate::store::orders::course_money::{refund_reservation, RefundOutcome};
    let raw: Raw = raw(req).await;
    let body = match crate::body::parse(&raw.body) {
        Ok(b) => b,
        Err(e) => return e.into_response(),
    };
    let decision = match body.get("decision").and_then(Value::as_str) {
        Some(d @ ("approve" | "deny")) => d,
        _ => return bad(StatusCode::BAD_REQUEST, "Chybí rozhodnutí (approve / deny)."),
    };
    let note = body.get("note").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    if decision == "deny" && note.is_empty() {
        return bad(StatusCode::BAD_REQUEST, "U zamítnutí napište prosím důvod — zákazník ho uvidí v e-mailu.");
    }
    let ctx = ctx(&state);
    let r: ApiResult<Response> = async {
        let pool = &state.db;
        let res = reservation_row(pool, &id).await?;
        let term = match &res {
            Some(r) => term_row(pool, st(r, "term_id")).await?,
            None => None,
        };
        let (Some(mut res), Some(term)) = (res, term) else {
            return Ok(bad(StatusCode::NOT_FOUND, "Rezervace nebyla nalezena."));
        };
        if st(&res, "cancel_request_status") != "pending" {
            return Ok(bad(StatusCode::BAD_REQUEST, "U téhle rezervace žádná žádost o zrušení nečeká."));
        }
        let now = crate::db::iso(Utc::now());
        let name = st(&res, "name").to_string();

        if decision == "deny" {
            let mut ch = Obj::new();
            ch.insert("cancel_request_status".into(), json!("denied"));
            ch.insert("cancel_decided_at".into(), json!(now));
            ch.insert("cancel_decision_note".into(), json!(note));
            write_reservation(pool, &res, &ch).await?;
            // Zamítnutí nemá vlastní šablonu — zákazníkovi píše majitelka sama.
            tracing::info!("[kurzy] Žádost o zrušení rezervace {id} ({name}) zamítnuta.");
            let updated = reservation_row(pool, &id).await?.unwrap_or(res);
            crate::jobs::courses::sync_course_money(&ctx, &id).await;
            return Ok(Json(json!({ "reservation": reservation_json(&updated), "decision": "denied", "customer_emailed": false })).into_response());
        }

        let paid = st(&res, "payment_status") == "paid";
        let paid_online = paid && st(&res, "payment_method") == "online";
        let vratit = body.get("refund") != Some(&Value::Bool(false)) && paid_online;
        let mut ch = Obj::new();
        ch.insert("status".into(), json!("cancelled"));
        ch.insert("cancelled_at".into(), json!(now));
        // Zrušil to zákazník; majitelka to jen schválila.
        ch.insert("cancel_reason".into(), json!("customer"));
        ch.insert("cancel_request_status".into(), json!("approved"));
        ch.insert("cancel_decided_at".into(), json!(now));
        ch.insert("cancel_decision_note".into(), if note.is_empty() { Value::Null } else { json!(note) });
        write_reservation(pool, &res, &ch).await?;
        for (k, v) in ch {
            res.insert(k, v);
        }
        // `refunded_at` uvnitř hlídá, aby se nevracelo dvakrát.
        let refund = if vratit { Some(refund_reservation(&ctx, &res).await) } else { None };
        let refunded = matches!(refund, Some(RefundOutcome::Refunded(_) | RefundOutcome::AlreadyRefunded));
        let mut customer_emailed = false;
        if crate::admin::merchant_orders::truthy(res.get("email")) {
            let variant = if !paid {
                "unpaid"
            } else if refunded {
                "refunded"
            } else {
                "manual_refund"
            };
            customer_emailed = cancelled_email(&ctx, &id, variant).await;
        }
        // Uvolněné místo probudí čekací listinu — stejně jako u každého zrušení.
        let _ = crate::jobs::courses::notify_waitlist(&ctx, st(&term, "id")).await;
        tracing::info!(
            "[kurzy] Žádost o zrušení rezervace {id} ({name}) schválena{}.",
            if vratit {
                if refunded {
                    " s vrácením peněz"
                } else {
                    " — vrácení peněz se nepovedlo"
                }
            } else {
                " bez vrácení peněz"
            }
        );
        let updated = reservation_row(pool, &id).await?.unwrap_or_else(|| res.clone());
        crate::jobs::courses::sync_course_money(&ctx, &id).await;
        Ok(Json(json!({
            "reservation": reservation_json(&updated),
            "decision": "approved",
            "refund": {
                "attempted": vratit,
                "refunded": refunded,
                "amount": if refunded { crate::admin::merchant_orders::jn(to_number(res.get("total_price"))) } else { Value::Null },
            },
            "needs_manual_refund": paid && vratit && !refunded,
            "customer_emailed": customer_emailed,
        }))
        .into_response())
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}

/// `ManualReservationSchema` (zod, nestriktní — cizí klíče se zahodí). Chyba → 400 `{message}`
/// s hláškou schématu („Vyplňte jméno.“), jinak obecná věta routy.
fn parse_manual(body: &Value) -> Result<(String, i64, Option<String>, Option<String>, Option<String>), &'static str> {
    const GENERIC: &str = "Zkontrolujte prosím vyplněné údaje.";
    let o = body.as_object().ok_or(GENERIC)?;
    let name = o.get("name").and_then(Value::as_str).ok_or(GENERIC)?.trim().to_string();
    let len = name.encode_utf16().count();
    if len < 2 {
        return Err("Vyplňte jméno.");
    }
    if len > 200 {
        return Err(GENERIC);
    }
    let party = o.get("party_size").ok_or(GENERIC)?;
    if !num_in(party, true, Some(1.0), None, Some(30.0)) {
        return Err(GENERIC);
    }
    let party = party.as_f64().unwrap_or(1.0) as i64;
    let opt = |k: &str, max: usize, email: bool| -> Result<Option<String>, &'static str> {
        match o.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.encode_utf16().count() > max || (email && !crate::body::is_email(t)) {
                    return Err(GENERIC);
                }
                Ok(Some(t.to_string()))
            }
            _ => Err(GENERIC),
        }
    };
    let email = opt("email", 320, true)?;
    let phone = opt("phone", 40, false)?;
    let note = opt("note", 2000, false)?;
    Ok((name, party, email, phone, note))
}

async fn manual_reservation(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let body = match crate::body::parse(&raw.body) {
        Ok(b) => b,
        Err(e) => return e.into_response(),
    };
    let (name, party_size, email, phone, note) = match parse_manual(&body) {
        Ok(v) => v,
        Err(m) => return bad(StatusCode::BAD_REQUEST, m),
    };
    let seats = crate::store::orders::course_book::Seats {
        term_id: id,
        customer_id: None,
        name,
        email,
        phone,
        party_size,
        children: 0,
        payment_method: "on_site".into(),
        source: "manual",
        note,
        consents: Value::Null,
    };
    match crate::store::orders::course_book::reserve(&state, &seats).await {
        Ok(Ok((res, _))) => (StatusCode::CREATED, Json(json!({ "reservation": reservation_json(&res) }))).into_response(),
        Ok(Err((code, m))) => bad(code, &m),
        Err(e) => e.into_response(),
    }
}
