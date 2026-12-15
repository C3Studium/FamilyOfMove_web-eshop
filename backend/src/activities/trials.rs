//! Zkušební hodina zdarma a poptávky z webu (familyofmove.cz: „první hodina zdarma“, workshop 4 h).
//!
//! Web (bez přihlášení, jen publishable key):
//! - `GET /store/activities/trials/slots?group_id=` — nejbližší tréninky skupiny s volným místem,
//! - `POST /store/activities/trials` `{group_id, session_id?, date?, parent:{name,email,phone}, child:{name,born}, note}`,
//! - `POST /store/activities/inquiries` `{kind, name, email, phone, organization, wish_date, people, place, message}`.
//!
//! Studio: `GET /admin/activities/trials`, `PATCH …/trials/{id}`, `GET /admin/activities/inquiries`,
//! `PATCH …/inquiries/{id}`. Host na tréninku se trenérovi ukáže v docházce (`role: "guest"`,
//! `child_id: "trial:<id>"`); značka přítomen / nepřítomen zapíše `attended` / `no_show`.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, patch, post},
    Extension, Json, Router,
};
use chrono::Datelike;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use super::{body_obj, db_err, err, json_query, list, ok, today, ActCtx};
use crate::{error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;
type Q = Query<std::collections::HashMap<String, String>>;

pub fn store_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/store/activities/trials/slots", get(slots))
        .route("/store/activities/trials", post(trial_create))
        .route("/store/activities/inquiries", post(inquiry_create))
}

pub fn admin_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/trials", get(trials))
        .route("/admin/activities/trials/{id}", patch(trial_patch))
        .route("/admin/activities/inquiries", get(inquiries))
        .route("/admin/activities/inquiries/{id}", patch(inquiry_patch))
}

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.clone(), Value::Null => String::new(), o => o.to_string() }
}

fn valid_email(e: &str) -> bool {
    let e = e.trim();
    e.len() <= 200 && e.contains('@') && e.rsplit('@').next().is_some_and(|d| d.contains('.')) && !e.contains(char::is_whitespace)
}

// ── zkušební hodina: web ─────────────────────────────────────────────────────

/// Nejbližší tréninky skupiny (od zítřka, 5 týdnů) s volnými místy pro hosta.
async fn free_sessions(db: &PgPool, group_id: &str) -> Result<Vec<Value>, ApiError> {
    json_query(
        db,
        "select se.id, se.on_date::text as date, to_char(se.starts_time, 'HH24:MI') as \"from\", to_char(se.ends_time, 'HH24:MI') as \"to\", g.venue_short as place, g.name as \"group\",
                case when g.capacity is null then null else greatest(0, g.capacity
                  - (select count(*) from act_registration r where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null and (se.slot_id is null or se.slot_id = any(r.slot_ids)))
                  - (select count(*) from act_trial t where t.session_id = se.id and t.state in ('requested','confirmed'))) end as free
           from act_session se join act_group g on g.id = se.group_id
          where se.group_id = $1 and se.state = 'scheduled' and se.on_date > current_date and se.on_date <= current_date + 35
            and g.public and g.state = 'open' and g.deleted_at is null
          order by se.on_date, se.starts_time",
        &[group_id.to_string()],
    )
    .await
}

async fn slots(State(st): St, Query(q): Q) -> Response {
    let Some(g) = q.get("group_id").filter(|g| !g.is_empty()) else { return err(ApiError::Invalid("Chybí group_id.".into())) };
    match free_sessions(super::act_db(&st), g).await {
        Ok(items) => {
            let items: Vec<Value> = items.into_iter().filter(|x| x["free"].is_null() || super::num(&x["free"]) > 0).collect();
            let n = items.len() as i64;
            list(items, n)
        }
        Err(e) => err(e),
    }
}

async fn trial_create(State(st): St, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let b = body_obj(&body)?;
        // Past na roboty: skryté pole formuláře musí zůstat prázdné.
        if b.get("website").and_then(Value::as_str).is_some_and(|w| !w.is_empty()) {
            return Ok(json!({ "trial": null }));
        }
        let gid = b.get("group_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte skupinu.".into()))?.to_string();
        let p = b.get("parent").cloned().unwrap_or(json!({}));
        let c = b.get("child").cloned().unwrap_or(json!({}));
        let email = s(&p["email"]).trim().to_lowercase();
        if s(&p["name"]).trim().is_empty() || !valid_email(&email) || s(&p["phone"]).trim().len() < 9 {
            return Err(ApiError::Invalid("Vyplňte jméno, e-mail a telefon rodiče.".into()));
        }
        let child = s(&c["name"]).trim().to_string();
        if child.is_empty() {
            return Err(ApiError::Invalid("Vyplňte jméno dítěte.".into()));
        }
        let born = c["born"].as_str().and_then(|d| chrono::NaiveDate::parse_from_str(&d[..d.len().min(10)], "%Y-%m-%d").ok());
        let free = free_sessions(db, &gid).await?;
        let wanted = b.get("session_id").and_then(Value::as_str).map(String::from);
        let date = b.get("date").and_then(Value::as_str).map(String::from);
        let pick = free.iter().find(|x| {
            let fits = x["free"].is_null() || super::num(&x["free"]) > 0;
            fits && match (&wanted, &date) {
                (Some(w), _) => x["id"] == w.as_str(),
                (None, Some(d)) => x["date"] == d.as_str(),
                _ => true,
            }
        });
        let Some(se) = pick.cloned() else {
            return Err(ApiError::Json(StatusCode::CONFLICT, json!({ "type": "conflict", "message": "Na vybraný trénink už není volné místo. Vyberte jiný termín." })));
        };
        let id = ids::entity_id("atrial");
        sqlx::query(
            "insert into act_trial (id, parent_name, email, phone, child_name, child_born, group_id, session_id, on_date, state, note)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, 'confirmed', $10)",
        )
        .bind(&id).bind(s(&p["name"]).trim()).bind(&email).bind(s(&p["phone"]).trim()).bind(&child).bind(born).bind(&gid).bind(s(&se["id"])).bind(s(&se["date"]))
        .bind(b.get("note").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty()))
        .execute(db)
        .await
        .map_err(|e| match db_err(e) {
            ApiError::Duplicate(_) => ApiError::Json(StatusCode::CONFLICT, json!({ "type": "conflict", "message": "Zkušební hodinu už má dítě v této skupině zapsanou." })),
            o => o,
        })?;
        let d = chrono::NaiveDate::parse_from_str(&s(&se["date"]), "%Y-%m-%d").map(super::docs::date_cs).unwrap_or_default();
        let when = format!("{d} · {}–{}", s(&se["from"]), s(&se["to"]));
        let vars = [("dite", child.clone()), ("datum", d.clone()), ("termin", when.clone()), ("misto", s(&se["place"])), ("skupina", s(&se["group"])), ("rodic", s(&p["name"])), ("telefon", s(&p["phone"]))];
        super::notify::guest_mail(&st, &email, &s(&p["name"]), &format!("act-trial:{id}"), "act-trial", &vars, &s(&se["group"]), &when, &s(&se["place"])).await;
        super::notify::admin_mail(&st, "act-admin-trial", &vars).await;
        Ok(json!({ "trial": { "id": id, "date": se["date"], "from": se["from"], "to": se["to"], "place": se["place"], "group": se["group"] } }))
    }
    .await;
    match r { Ok(v) => (StatusCode::CREATED, Json(v)).into_response(), Err(e) => err(e) }
}

// ── poptávky: web ────────────────────────────────────────────────────────────

async fn inquiry_create(State(st): St, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let b = body_obj(&body)?;
        if b.get("website").and_then(Value::as_str).is_some_and(|w| !w.is_empty()) {
            return Ok(json!({ "inquiry": null }));
        }
        let t = |k: &str| b.get(k).and_then(Value::as_str).map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
        let email = t("email").unwrap_or_default().to_lowercase();
        if t("name").is_none() || !valid_email(&email) {
            return Err(ApiError::Invalid("Vyplňte jméno a e-mail.".into()));
        }
        let message = t("message").unwrap_or_default();
        if message.chars().count() > 4000 {
            return Err(ApiError::Invalid("Zpráva je moc dlouhá.".into()));
        }
        let kind = match t("kind").as_deref() { Some("camp") => "camp", Some("club") => "club", Some("other") => "other", _ => "workshop" };
        // Vyplněná přihláška bez účtu (kroužek / tábor) → PDF pro rodiče.
        let application = match b.get("application") {
            Some(Value::Object(o)) if matches!(kind, "club" | "camp") => {
                if serde_json::to_string(o).map(|x| x.len()).unwrap_or(0) > 20_000 {
                    return Err(ApiError::Invalid("Přihláška je moc dlouhá.".into()));
                }
                let mut a = Value::Object(o.clone());
                a["kind"] = json!(kind);
                a.as_object_mut().map(|m| m.remove("blank"));
                Some(a)
            }
            _ => None,
        };
        let id = ids::entity_id("ainq");
        let no = format!("PP-{}-{:04}", today().year(), super::next_number(db, "PP", today().year()).await?);
        sqlx::query(
            "insert into act_inquiry (id, no, kind, name, email, phone, organization, wish_date, people, place, message, application)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(&id).bind(&no).bind(kind).bind(t("name")).bind(&email).bind(t("phone").unwrap_or_default()).bind(t("organization")).bind(t("wish_date"))
        .bind(b.get("people").and_then(Value::as_i64).map(|n| n as i32)).bind(t("place")).bind(&message).bind(&application)
        .execute(db)
        .await
        .map_err(db_err)?;
        let what = match kind { "workshop" => "workshop", "camp" => "tábor", "club" => "kroužky", _ => "dotaz" };
        let vars = [("cislo", no.clone()), ("co", what.to_string()),
            ("kontakt", format!("{} {} {} · {}", t("name").unwrap_or_default(), email, t("phone").unwrap_or_default(), t("organization").unwrap_or_default())),
            ("zprava", if message.is_empty() { String::new() } else { format!(" · {message}") })];
        let (subject, mut text) = super::emails::compose(db, "act-inquiry", &vars).await;
        if application.is_some() {
            let file = format!("prihlaska-{}.pdf", super::docs::slug(&no));
            if let Ok(link) = super::file_link_ttl("pdf", json!({ "t": "inquiry", "id": id }), &file, "30d") {
                text.push_str(&format!("\n\nVyplněná přihláška v PDF (odkaz platí 30 dní): {}\nVytiskněte ji, podepište a doneste na první trénink nebo k nástupu na tábor. Změny (den, čas) řešíme zprávou nebo po telefonu.", link["url"].as_str().unwrap_or_default()));
            }
        }
        super::notify::guest(&st, &email, &t("name").unwrap_or_default(), &format!("act-inq:{id}"), &subject, &format!("Poptávka — {what}"), &t("wish_date").unwrap_or_default(), &t("place").unwrap_or_default(), &text).await;
        super::notify::admin_mail(&st, "act-admin-inquiry", &vars).await;
        Ok(json!({ "inquiry": { "id": id, "no": no } }))
    }
    .await;
    match r { Ok(v) => (StatusCode::CREATED, Json(v)).into_response(), Err(e) => err(e) }
}

// ── Studio ───────────────────────────────────────────────────────────────────

async fn trials(State(st): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    let mut b = Vec::new();
    let mut sql = String::from(
        "select t.*, t.on_date::text as date, g.name as \"group\", to_char(se.starts_time, 'HH24:MI') as \"from\", g.venue_short as place
           from act_trial t join act_group g on g.id = t.group_id left join act_session se on se.id = t.session_id where true",
    );
    if let Some(v) = q.get("state").filter(|v| !v.is_empty()) {
        b.push(v.clone());
        sql.push_str(&format!(" and t.state = ${}", b.len()));
    }
    if let Some(v) = q.get("group_id").filter(|v| !v.is_empty()) {
        b.push(v.clone());
        sql.push_str(&format!(" and t.group_id = ${}", b.len()));
    }
    if !ctx.manager {
        b.push(ctx.staff_id.clone().unwrap_or_default());
        sql.push_str(&format!(" and t.group_id in (select group_id from act_group_staff where staff_id = ${})", b.len()));
    }
    sql.push_str(" order by t.on_date desc, t.created_at desc limit 300");
    match json_query(super::act_db(&st), &sql, &b).await {
        Ok(items) => { let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}

async fn trial_patch(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let f = super::pick(&body_obj(&body)?, &["state", "note_internal", "session_id", "on_date"])?;
        let db = super::act_db(&st);
        let v = super::update_row(db, "act_trial", &id, &f).await?.ok_or_else(|| ApiError::NotFound(format!("Zkušební hodina {id} nenalezena.")))?;
        super::audit(db, &ctx, "trial.update", "act_trial", &id, Value::Object(f)).await;
        Ok(v)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn inquiries(State(st): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let (extra, b) = match q.get("state").filter(|v| !v.is_empty()) {
        Some(v) => (" where state = $1", vec![v.clone()]),
        None => ("", vec![]),
    };
    match json_query(super::act_db(&st), &format!("select * from act_inquiry{extra} order by created_at desc limit 300"), &b).await {
        Ok(items) => { let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}

async fn inquiry_patch(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let f = super::pick(&body_obj(&body)?, &["state", "note_internal"])?;
        let db = super::act_db(&st);
        let v = super::update_row(db, "act_inquiry", &id, &f).await?.ok_or_else(|| ApiError::NotFound(format!("Poptávka {id} nenalezena.")))?;
        super::audit(db, &ctx, "inquiry.update", "act_inquiry", &id, Value::Object(f)).await;
        Ok(v)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── hosté na tréninku (docházka trenéra) ─────────────────────────────────────

/// Hosté tréninku pro detail (`role: "guest"`, `child_id: "trial:<id>"`).
pub async fn guests(db: &PgPool, session_id: &str) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query("select id, child_name, child_born, parent_name, phone, state from act_trial where session_id = $1 and state in ('confirmed','attended','no_show') order by child_name")
        .bind(session_id)
        .fetch_all(db)
        .await
        .map_err(db_err)?;
    Ok(rows
        .iter()
        .map(|r| {
            let born: Option<chrono::NaiveDate> = r.get("child_born");
            json!({
                "child_id": format!("trial:{}", r.get::<String, _>("id")),
                "name": r.get::<String, _>("child_name"),
                "age": born.and_then(|b| today().years_since(b)),
                "status": match r.get::<String, _>("state").as_str() { "attended" => json!("present"), "no_show" => json!("absent"), _ => Value::Null },
                "parent_excuse": null, "excused_by_parent": false, "unpaid": false, "health_flag": false, "health": null,
                "contacts": [{ "name": r.get::<String, _>("parent_name"), "rel": "rodič", "tel": r.get::<String, _>("phone") }],
                "consents": { "photo": false, "alone": false },
                "role": "guest", "trial": true,
            })
        })
        .collect())
}

/// Značka trenéra u hosta: přítomen → `attended`, nepřítomen/omluven → `no_show`, null → zpět `confirmed`.
pub async fn mark_guest(db: &PgPool, session_id: &str, trial_id: &str, status: Option<&str>) -> Result<(), ApiError> {
    let state = match status { Some("present") => "attended", Some(_) => "no_show", None => "confirmed" };
    sqlx::query("update act_trial set state = $3, updated_at = now() where id = $1 and session_id = $2 and state in ('confirmed','attended','no_show')")
        .bind(trial_id).bind(session_id).bind(state).execute(db).await.map_err(db_err)?;
    Ok(())
}
