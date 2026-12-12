//! Admin aktivit (Studio): kdo jsem, nastavení spolku, sezóny, volna, trenéři, kroužky, skupiny.
//! Spec §3.2. Tréninky a docházka jsou v `sessions.rs`.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    response::Response,
    routing::{get, patch, post},
    Extension, Router,
};
use serde_json::{json, Value};

use super::{audit, body_obj, db_err, err, insert_row, list, ok, pick, rows, update_row, ActCtx, Obj};
use crate::{error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;
type Q = Query<std::collections::HashMap<String, String>>;

pub fn routes(r: axum::Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/me", get(me))
        .route("/admin/activities/settings", get(settings_get).put(settings_put))
        .route("/admin/activities/seasons", get(seasons).post(season_create))
        .route("/admin/activities/seasons/{id}", patch(season_update))
        .route("/admin/activities/closures", get(closures).post(closure_create))
        .route("/admin/activities/closures/{id}", axum::routing::delete(closure_delete))
        .route("/admin/activities/staff", get(staff).post(staff_create))
        .route("/admin/activities/staff/{id}", patch(staff_update).delete(staff_delete))
        .route("/admin/activities/clubs", get(clubs).post(club_create))
        .route("/admin/activities/clubs/{id}", patch(club_update).delete(club_delete))
        .route("/admin/activities/groups", get(groups).post(group_create))
        .route("/admin/activities/groups/{id}", get(group_detail).patch(group_update).delete(group_delete))
        .route("/admin/activities/overview", get(overview))
        .route("/admin/activities/jobs/{name}", post(run_job))
}

// ── kdo jsem ─────────────────────────────────────────────────────────────────

async fn me(State(s): St, Extension(ctx): Extension<ActCtx>) -> Response {
    let r: Result<Value, ApiError> = async {
        let (staff, groups, camps) = match &ctx.staff_id {
            Some(sid) => {
                let st = sqlx::query("select id, name from act_staff where id = $1").bind(sid).fetch_optional(super::act_db(&s)).await.map_err(db_err)?;
                let g = sqlx::query("select g.id, g.name from act_group g join act_group_staff gs on gs.group_id = g.id where gs.staff_id = $1 and g.deleted_at is null order by g.sort, g.name")
                    .bind(sid).fetch_all(super::act_db(&s)).await.map_err(db_err)?;
                let c = sqlx::query("select c.id, c.title from act_camp c join act_camp_staff cs on cs.camp_id = c.id where cs.staff_id = $1 and c.deleted_at is null order by c.starts_on")
                    .bind(sid).fetch_all(super::act_db(&s)).await.map_err(db_err)?;
                (st.map(|r| Value::Object(crate::db::row_json(&r))), rows(g), rows(c))
            }
            None => {
                let g = sqlx::query("select id, name from act_group where deleted_at is null order by sort, name").fetch_all(super::act_db(&s)).await.map_err(db_err)?;
                let c = sqlx::query("select id, title from act_camp where deleted_at is null order by starts_on").fetch_all(super::act_db(&s)).await.map_err(db_err)?;
                (None, rows(g), rows(c))
            }
        };
        Ok(json!({ "role": if ctx.manager { "manager" } else { "coach" }, "staff": staff, "groups": groups, "camps": camps }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── nastavení spolku ─────────────────────────────────────────────────────────

const SETTINGS: &[&str] = &[
    "org_name", "org_ico", "org_address", "org_registry", "org_email", "org_phone", "org_web", "signer_name", "signer_role",
    "coach_qualification", "bank_account", "bank_iban", "bank_name", "vat_note", "payment_due_days", "reminder_days_before",
    "overdue_days", "checklist_template", "notify_email",
];

/// Nastavení tak, jak ho čte Studio (smlouva `AKTIVITY-API.md`): `ico`, `address`, `signer`,
/// `receipt_note`, `default_checklist` (texty) + všechna pole tabulky.
fn settings_view(mut v: Value) -> Value {
    let g = |k: &str| v.get(k).cloned().unwrap_or(Value::Null);
    let checklist: Vec<Value> = v.get("checklist_template").and_then(Value::as_array).cloned().unwrap_or_default().iter()
        .filter_map(|i| i.get("label").cloned()).collect();
    let extra = json!({ "ico": g("org_ico"), "address": g("org_address"), "signer": g("signer_name"), "receipt_note": g("vat_note"), "default_checklist": checklist });
    if let (Some(o), Value::Object(e)) = (v.as_object_mut(), extra) { o.extend(e); }
    v
}

/// Pole Studia → sloupce tabulky (`default_checklist` texty → šablona s id).
fn settings_input(b: Obj) -> Result<Obj, ApiError> {
    let mut f = Obj::new();
    for (k, v) in b {
        let col = match k.as_str() {
            "ico" => "org_ico",
            "address" => "org_address",
            "signer" => "signer_name",
            "receipt_note" => "vat_note",
            "default_checklist" => {
                let items: Vec<Value> = v.as_array().cloned().unwrap_or_default().iter().enumerate()
                    .filter_map(|(i, t)| t.as_str().map(|t| json!({ "id": format!("c{}", i + 1), "label": t.trim() })))
                    .collect();
                f.insert("checklist_template".into(), Value::Array(items));
                continue;
            }
            other if SETTINGS.contains(&other) => other,
            other => return Err(ApiError::Invalid(format!("Neznámé pole '{other}'."))),
        };
        f.insert(col.into(), v);
    }
    Ok(f)
}

async fn settings_get(State(s): St, Extension(ctx): Extension<ActCtx>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match sqlx::query("insert into act_settings (id) values ('fom') on conflict (id) do update set id = excluded.id returning *").fetch_one(super::act_db(&s)).await {
        Ok(r) => ok(settings_view(Value::Object(crate::db::row_json(&r)))),
        Err(e) => err(db_err(e)),
    }
}

async fn settings_put(State(s): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let f = match body_obj(&body).and_then(settings_input) { Ok(f) => f, Err(e) => return err(e) };
    let _ = sqlx::query("insert into act_settings (id) values ('fom') on conflict do nothing").execute(super::act_db(&s)).await;
    match update_row(super::act_db(&s), "act_settings", "fom", &f).await {
        Ok(Some(v)) => { audit(super::act_db(&s), &ctx, "settings.update", "act_settings", "fom", Value::Object(f)).await; ok(settings_view(v)) }
        Ok(None) => err(ApiError::NotFound("Nastavení nenalezeno.".into())),
        Err(e) => err(e),
    }
}

/// Haléře → Kč (číslo; celé koruny jako celé číslo).
pub fn kc(minor: &Value) -> Value {
    match minor.as_f64() {
        Some(m) => {
            let k = m / 100.0;
            if k.fract() == 0.0 { json!(k as i64) } else { json!(k) }
        }
        None => Value::Null,
    }
}

/// Ceník kroužku pro Studio: `{term, year, term_two, year_two, term_three, year_three}` v Kč (z `{"1":{term,year},"2":{…},"3":{…}}`).
fn club_view(mut v: Value) -> Value {
    let p = v.get("prices").cloned().unwrap_or(Value::Null);
    let at = |n: &str, k: &str| kc(p.get(n).and_then(|x| x.get(k)).unwrap_or(&Value::Null));
    v["prices"] = json!({ "term": at("1", "term"), "year": at("1", "year"), "term_two": at("2", "term"), "year_two": at("2", "year"), "term_three": at("3", "term"), "year_three": at("3", "year") });
    v
}

/// Sezóna pro Studio: `periods[{key,title}]`.
fn season_view(mut v: Value) -> Value {
    v["periods"] = json!([{ "key": "h1", "title": "1. pololetí" }, { "key": "h2", "title": "2. pololetí" }, { "key": "year", "title": "Celý rok" }]);
    v
}

/// Řádek skupiny pro Studio: den slotu jako v JS (0 = neděle … 6 = sobota; v DB 1 = pondělí … 7 = neděle).
pub fn group_view(mut v: Value) -> Value {
    if let Some(slots) = v.get_mut("slots").and_then(Value::as_array_mut) {
        for s in slots {
            if let Some(w) = s.get("weekday").and_then(Value::as_i64) {
                s["weekday"] = json!(w % 7);
            }
        }
    }
    v
}

// ── jednoduché číselníky (sezóny, volna, trenéři, kroužky) ───────────────────

const SEASON: &[&str] = &["code", "title", "starts_on", "ends_on", "h1_starts_on", "h1_ends_on", "h2_starts_on", "h2_ends_on", "lessons_start_on", "registration_open", "current"];
const CLOSURE: &[&str] = &["season_id", "group_id", "from_on", "to_on", "label"];
const STAFF: &[&str] = &["email", "name", "phone", "qualification", "active"];
const CLUB: &[&str] = &["title", "key", "description", "prices", "insurable", "terms_version"];

async fn simple_list(s: &AppState, ctx: &ActCtx, sql: &str) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match super::json_rows(super::act_db(&s), sql).await {
        Ok(r) => { let n = r.len() as i64; list(r, n) }
        Err(e) => err(e),
    }
}

async fn simple_create(s: &AppState, ctx: &ActCtx, table: &str, prefix: &str, allowed: &[&str], body: &[u8]) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let mut f = match body_obj(body).and_then(|b| pick(&b, allowed)) { Ok(f) => f, Err(e) => return err(e) };
    if let Some(Value::String(e)) = f.get("email").cloned() {
        f.insert("email".into(), Value::String(e.trim().to_lowercase()));
    }
    let id = ids::entity_id(prefix);
    f.insert("id".into(), Value::String(id.clone()));
    match insert_row(super::act_db(&s), table, &f).await {
        Ok(v) => { audit(super::act_db(&s), ctx, "create", table, &id, Value::Object(f)).await; ok(v) }
        Err(e) => err(e),
    }
}

async fn simple_update(s: &AppState, ctx: &ActCtx, table: &str, id: &str, allowed: &[&str], body: &[u8]) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let f = match body_obj(body).and_then(|b| pick(&b, allowed)) { Ok(f) => f, Err(e) => return err(e) };
    match update_row(super::act_db(&s), table, id, &f).await {
        Ok(Some(v)) => { audit(super::act_db(&s), ctx, "update", table, id, Value::Object(f)).await; ok(v) }
        Ok(None) => err(ApiError::NotFound(format!("Záznam {id} nenalezen."))),
        Err(e) => err(e),
    }
}

async fn soft_delete(s: &AppState, ctx: &ActCtx, table: &str, id: &str) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match sqlx::query(&format!("update {table} set deleted_at = now(), updated_at = now() where id = $1 and deleted_at is null")).bind(id).execute(super::act_db(&s)).await {
        Ok(r) if r.rows_affected() > 0 => { audit(super::act_db(&s), ctx, "delete", table, id, json!({})).await; ok(json!({ "id": id, "deleted": true })) }
        Ok(_) => err(ApiError::NotFound(format!("Záznam {id} nenalezen."))),
        Err(e) => err(db_err(e)),
    }
}

async fn seasons(State(s): St, Extension(c): Extension<ActCtx>) -> Response {
    if let Err(e) = c.require_manager() { return err(e) }
    match super::json_rows(super::act_db(&s), "select * from act_season order by starts_on desc").await {
        Ok(r) => { let items: Vec<Value> = r.into_iter().map(season_view).collect(); let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}
async fn season_create(State(s): St, Extension(c): Extension<ActCtx>, b: Bytes) -> Response {
    if let Ok(o) = body_obj(&b) { if o.get("current") == Some(&Value::Bool(true)) { let _ = sqlx::query("update act_season set current = false where current").execute(super::act_db(&s)).await; } }
    simple_create(&s, &c, "act_season", "aseas", SEASON, &b).await
}
async fn season_update(State(s): St, Extension(c): Extension<ActCtx>, Path(id): Path<String>, b: Bytes) -> Response {
    if let Ok(o) = body_obj(&b) { if o.get("current") == Some(&Value::Bool(true)) { let _ = sqlx::query("update act_season set current = false where current and id <> $1").bind(&id).execute(super::act_db(&s)).await; } }
    let r = simple_update(&s, &c, "act_season", &id, SEASON, &b).await;
    let _ = super::sessions::regenerate_season(super::act_db(&s), &id).await;
    r
}

async fn closures(State(s): St, Extension(c): Extension<ActCtx>) -> Response { simple_list(&s, &c, "select * from act_closure order by from_on").await }
async fn closure_create(State(s): St, Extension(c): Extension<ActCtx>, b: Bytes) -> Response {
    let r = simple_create(&s, &c, "act_closure", "aclo", CLOSURE, &b).await;
    let _ = super::sessions::apply_closures(super::act_db(&s)).await;
    r
}
async fn closure_delete(State(s): St, Extension(c): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = c.require_manager() { return err(e) }
    match sqlx::query("delete from act_closure where id = $1").bind(&id).execute(super::act_db(&s)).await {
        Ok(r) if r.rows_affected() > 0 => { audit(super::act_db(&s), &c, "delete", "act_closure", &id, json!({})).await; ok(json!({ "id": id, "deleted": true })) }
        Ok(_) => err(ApiError::NotFound(format!("Volno {id} nenalezeno."))),
        Err(e) => err(db_err(e)),
    }
}

async fn staff(State(s): St, Extension(c): Extension<ActCtx>) -> Response { simple_list(&s, &c, "select * from act_staff where deleted_at is null order by name").await }
async fn staff_create(State(s): St, Extension(c): Extension<ActCtx>, b: Bytes) -> Response { simple_create(&s, &c, "act_staff", "astf", STAFF, &b).await }
async fn staff_update(State(s): St, Extension(c): Extension<ActCtx>, Path(id): Path<String>, b: Bytes) -> Response { simple_update(&s, &c, "act_staff", &id, STAFF, &b).await }
async fn staff_delete(State(s): St, Extension(c): Extension<ActCtx>, Path(id): Path<String>) -> Response { soft_delete(&s, &c, "act_staff", &id).await }

async fn clubs(State(s): St, Extension(c): Extension<ActCtx>) -> Response {
    if let Err(e) = c.require_manager() { return err(e) }
    match sqlx::query("select * from act_club where deleted_at is null order by title").fetch_all(super::act_db(&s)).await {
        Ok(r) => { let items: Vec<Value> = rows(r).into_iter().map(club_view).collect(); let n = items.len() as i64; list(items, n) }
        Err(e) => err(db_err(e)),
    }
}
/// Ceny kroužku se zapisují ve stejném tvaru, v jakém je vrací `club_view`: `{ term, year, term_two, year_two, term_three, year_three }`
/// v Kč → úložiště `{"1": {term, year}, "2": {…}, "3": {…}}` v haléřích. Úložný tvar projde beze změny.
fn club_body(b: &Bytes) -> Result<Bytes, ApiError> {
    let mut o = body_obj(b)?;
    if let Some(p) = o.get("prices").filter(|p| p.is_object() && p.get("1").is_none() && p.get("2").is_none() && p.get("3").is_none()).cloned() {
        let minor = |k: &str| -> Result<Value, ApiError> {
            match p.get(k) {
                None | Some(Value::Null) => Ok(Value::Null),
                Some(Value::String(x)) if x.trim().is_empty() => Ok(Value::Null),
                Some(v) => {
                    let n = v.as_f64().or_else(|| v.as_str().and_then(|x| x.trim().replace(',', ".").replace(' ', "").parse().ok()))
                        .filter(|n: &f64| *n >= 0.0)
                        .ok_or_else(|| ApiError::Invalid(format!("Cena „{k}“ musí být číslo v Kč.")))?;
                    Ok(json!((n * 100.0).round() as i64))
                }
            }
        };
        o.insert("prices".into(), json!({
            "1": { "term": minor("term")?, "year": minor("year")? },
            "2": { "term": minor("term_two")?, "year": minor("year_two")? },
            "3": { "term": minor("term_three")?, "year": minor("year_three")? },
        }));
    }
    Ok(Bytes::from(serde_json::to_vec(&Value::Object(o)).unwrap_or_default()))
}
async fn club_create(State(s): St, Extension(c): Extension<ActCtx>, b: Bytes) -> Response {
    if let Err(e) = c.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let mut f = pick(&body_obj(&club_body(&b)?)?, CLUB)?;
        let id = ids::entity_id("aclub");
        f.insert("id".into(), Value::String(id.clone()));
        let v = insert_row(super::act_db(&s), "act_club", &f).await?;
        audit(super::act_db(&s), &c, "create", "act_club", &id, Value::Object(f)).await;
        Ok(club_view(v))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}
async fn club_update(State(s): St, Extension(c): Extension<ActCtx>, Path(id): Path<String>, b: Bytes) -> Response {
    if let Err(e) = c.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let f = pick(&body_obj(&club_body(&b)?)?, CLUB)?;
        let v = update_row(super::act_db(&s), "act_club", &id, &f).await?.ok_or_else(|| ApiError::NotFound(format!("Kroužek {id} nenalezen.")))?;
        audit(super::act_db(&s), &c, "update", "act_club", &id, Value::Object(f)).await;
        Ok(club_view(v))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}
/// Smazat jde jen prázdný kroužek (bez skupin) a skupinu bez přihlášek; jinak 409 s českou větou.
async fn delete_guard(s: &AppState, sql: &str, id: &str, msg: &str) -> Option<Response> {
    match sqlx::query_scalar::<_, bool>(sql).bind(id).fetch_one(super::act_db(s)).await {
        Ok(true) => Some(err(ApiError::Json(axum::http::StatusCode::CONFLICT, json!({ "type": "conflict", "message": msg })))),
        Ok(false) => None,
        Err(e) => Some(err(db_err(e))),
    }
}
async fn club_delete(State(s): St, Extension(c): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Some(r) = delete_guard(&s, "select exists(select 1 from act_group where club_id = $1 and deleted_at is null)", &id, "Kroužek má skupiny — nejdřív smažte je.").await { return r }
    soft_delete(&s, &c, "act_club", &id).await
}

// ── skupiny ──────────────────────────────────────────────────────────────────

const GROUP: &[&str] = &[
    "club_id", "season_id", "name", "level", "age_label", "age_min", "age_max", "venue_name", "venue_short", "capacity",
    "auto_confirm", "waitlist", "public", "state", "checklist", "sort",
];

/// Řádek skupiny pro seznam i detail (§3.2): sloty s obsazeností, trenéři, počty přihlášek.
const GROUP_ROW_SQL: &str = r#"
select g.*, c.title as club,
  coalesce((select json_agg(json_build_object('id', sl.id, 'weekday', sl.weekday,
      'from', to_char(sl.starts_time, 'HH24:MI'), 'to', to_char(sl.ends_time, 'HH24:MI'),
      'taken', (select count(*) from act_registration r where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null and sl.id = any(r.slot_ids)),
      'free', case when g.capacity is null then null else greatest(0, g.capacity - (select count(*) from act_registration r where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null and sl.id = any(r.slot_ids))) end
    ) order by sl.weekday, sl.starts_time) from act_group_slot sl where sl.group_id = g.id and (sl.valid_to is null or sl.valid_to >= current_date)
          and (sl.valid_from is null or sl.valid_to is null or sl.valid_to >= sl.valid_from)), '[]') as slots,
  coalesce((select json_agg(json_build_object('id', st.id, 'name', st.name, 'role', gs.role) order by gs.role, st.name)
    from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = g.id), '[]') as staff,
  (select count(*) from act_registration r where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null) as taken,
  (select count(*) from act_registration r where r.group_id = g.id and r.state = 'waitlist' and r.deleted_at is null) as waiting,
  (select count(*) from act_registration r where r.group_id = g.id and r.state = 'submitted' and r.deleted_at is null) as submitted,
  (select count(distinct r.id) from act_registration r join act_charge ch on ch.registration_id = r.id and ch.state = 'paid'
     where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null) as paid_count,
  (select count(distinct r.id) from act_registration r join act_charge ch on ch.registration_id = r.id and ch.state = 'open'
     where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null) as unpaid_count
from act_group g join act_club c on c.id = g.club_id
where g.deleted_at is null"#;

/// Trenér smí jen na své skupiny.
pub async fn may_group(db: &sqlx::PgPool, ctx: &ActCtx, group_id: &str) -> Result<(), ApiError> {
    if ctx.manager {
        return Ok(());
    }
    let sid = ctx.staff_id.clone().unwrap_or_default();
    let mine: bool = sqlx::query_scalar("select exists(select 1 from act_group_staff where group_id = $1 and staff_id = $2)")
        .bind(group_id)
        .bind(&sid)
        .fetch_one(db)
        .await
        .map_err(db_err)?;
    if mine { Ok(()) } else { Err(super::forbid("Tahle skupina není vaše.")) }
}

async fn groups(State(s): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    let mut sql = format!("{GROUP_ROW_SQL}");
    let mut binds: Vec<String> = Vec::new();
    for (k, col) in [("season_id", "g.season_id"), ("club_id", "g.club_id")] {
        if let Some(v) = q.get(k).filter(|v| !v.is_empty()) {
            binds.push(v.clone());
            sql.push_str(&format!(" and {col} = ${}", binds.len()));
        }
    }
    if !ctx.manager {
        binds.push(ctx.staff_id.clone().unwrap_or_default());
        sql.push_str(&format!(" and exists(select 1 from act_group_staff gs where gs.group_id = g.id and gs.staff_id = ${})", binds.len()));
    }
    sql.push_str(" order by g.sort, g.name");
    let mut qq = sqlx::query(&sql);
    for b in &binds { qq = qq.bind(b); }
    match qq.fetch_all(super::act_db(&s)).await {
        Ok(r) => { let items: Vec<Value> = rows(r).into_iter().map(group_view).collect(); let n = items.len() as i64; list(items, n) }
        Err(e) => err(db_err(e)),
    }
}

async fn group_row(db: &sqlx::PgPool, id: &str) -> Result<Option<Value>, ApiError> {
    let r = sqlx::query(&format!("{GROUP_ROW_SQL} and g.id = $1")).bind(id).fetch_optional(db).await.map_err(db_err)?;
    Ok(r.map(|r| group_view(Value::Object(crate::db::row_json(&r)))))
}

async fn group_detail(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = may_group(super::act_db(&s), &ctx, &id).await { return err(e) }
    let r: Result<Value, ApiError> = async {
        let mut g = group_row(super::act_db(&s), &id).await?.ok_or_else(|| ApiError::NotFound(format!("Skupina {id} nenalezena.")))?;
        let children = super::sessions::child_rows_for_group(super::act_db(&s), &s.db, &id, ctx.manager).await?;
        g["children"] = Value::Array(children);
        Ok(g)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Sloty a trenéři z těla skupiny (`slots`, `staff`) — nahradí stávající.
async fn save_slots_staff(db: &sqlx::PgPool, group_id: &str, b: &Obj) -> Result<(), ApiError> {
    if let Some(Value::Array(slots)) = b.get("slots") {
        let keep: Vec<String> = slots.iter().filter_map(|s| s.get("id").and_then(Value::as_str).map(String::from)).collect();
        sqlx::query("delete from act_group_slot sl where sl.group_id = $1 and not (sl.id = any($2)) and (sl.valid_to is null or sl.valid_to >= current_date)
                       and not exists(select 1 from act_registration r where sl.id = any(r.slot_ids))
                       and not exists(select 1 from act_session se where se.slot_id = sl.id and se.state <> 'scheduled')")
            .bind(group_id).bind(&keep).execute(db).await.map_err(db_err)?;
        for sl in slots {
            let wd = sl.get("weekday").and_then(Value::as_i64).ok_or_else(|| ApiError::Invalid("slot: chybí weekday (1–7).".into()))?;
            let from = sl.get("from").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("slot: chybí from (HH:MM).".into()))?;
            let to = sl.get("to").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("slot: chybí to (HH:MM).".into()))?;
            match sl.get("id").and_then(Value::as_str) {
                Some(sid) => {
                    sqlx::query("update act_group_slot set weekday = $2, starts_time = $3::time, ends_time = $4::time, updated_at = now() where id = $1 and group_id = $5")
                        .bind(sid).bind(wd as i16).bind(from).bind(to).bind(group_id).execute(db).await.map_err(db_err)?;
                }
                None => {
                    sqlx::query("insert into act_group_slot (id, group_id, weekday, starts_time, ends_time, series_id) values ($1, $2, $3, $4::time, $5::time, $6)")
                        .bind(ids::entity_id("aslot")).bind(group_id).bind(wd as i16).bind(from).bind(to).bind(ids::entity_id("aser")).execute(db).await.map_err(db_err)?;
                }
            }
        }
    }
    if let Some(Value::Array(staff)) = b.get("staff") {
        sqlx::query("delete from act_group_staff where group_id = $1").bind(group_id).execute(db).await.map_err(db_err)?;
        for st in staff {
            let sid = st.get("staff_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("staff: chybí staff_id.".into()))?;
            let role = st.get("role").and_then(Value::as_str).unwrap_or("lead");
            sqlx::query("insert into act_group_staff (group_id, staff_id, role) values ($1, $2, $3)")
                .bind(group_id).bind(sid).bind(role).execute(db).await.map_err(db_err)?;
        }
    }
    Ok(())
}

async fn group_create(State(s): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let mut f = Obj::new();
        for (k, v) in &b {
            if k == "slots" || k == "staff" { continue; }
            if !GROUP.contains(&k.as_str()) { return Err(ApiError::Invalid(format!("Neznámé pole '{k}'."))); }
            f.insert(k.clone(), v.clone());
        }
        let id = ids::entity_id("agrp");
        f.insert("id".into(), Value::String(id.clone()));
        insert_row(super::act_db(&s), "act_group", &f).await?;
        save_slots_staff(super::act_db(&s), &id, &b).await?;
        // Studio posílá jen krátké místo; plný název místa (web, PDF) se doplní z něj, když chybí.
        sqlx::query("update act_group set venue_name = venue_short where id = $1 and coalesce(venue_name, '') = '' and coalesce(venue_short, '') <> ''")
            .bind(&id).execute(super::act_db(&s)).await.map_err(db_err)?;
        super::sessions::generate_for_group(super::act_db(&s), &id).await?;
        audit(super::act_db(&s), &ctx, "create", "act_group", &id, Value::Object(b)).await;
        group_row(super::act_db(&s), &id).await?.ok_or_else(|| ApiError::NotFound(id))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn group_update(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let mut f = Obj::new();
        for (k, v) in &b {
            if k == "slots" || k == "staff" { continue; }
            if !GROUP.contains(&k.as_str()) { return Err(ApiError::Invalid(format!("Neznámé pole '{k}'."))); }
            f.insert(k.clone(), v.clone());
        }
        update_row(super::act_db(&s), "act_group", &id, &f).await?.ok_or_else(|| ApiError::NotFound(format!("Skupina {id} nenalezena.")))?;
        save_slots_staff(super::act_db(&s), &id, &b).await?;
        // Studio posílá jen krátké místo; plný název místa (web, PDF) se doplní z něj, když chybí.
        sqlx::query("update act_group set venue_name = venue_short where id = $1 and coalesce(venue_name, '') = '' and coalesce(venue_short, '') <> ''")
            .bind(&id).execute(super::act_db(&s)).await.map_err(db_err)?;
        if b.contains_key("slots") || b.contains_key("checklist") {
            super::sessions::generate_for_group(super::act_db(&s), &id).await?;
        }
        audit(super::act_db(&s), &ctx, "update", "act_group", &id, Value::Object(b)).await;
        group_row(super::act_db(&s), &id).await?.ok_or_else(|| ApiError::NotFound(id.clone()))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn group_delete(State(s): St, Extension(c): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Some(r) = delete_guard(&s, "select exists(select 1 from act_registration where group_id = $1 and deleted_at is null and state in ('submitted','confirmed','waitlist','prereg','cancel_requested'))", &id, "Ve skupině jsou přihlášené děti — skupinu archivujte, nebo nejdřív zrušte přihlášky.").await { return r }
    if let Err(e) = c.require_manager() { return err(e) }
    // Prázdná skupina: budoucí tréninky bez docházky zmizí a řady skončí (odehrané zůstanou v historii).
    let db = super::act_db(&s);
    let cleanup = async {
        sqlx::query("delete from act_session se where se.group_id = $1 and se.on_date >= current_date and se.closed_at is null
                       and not exists (select 1 from act_attendance a where a.session_id = se.id)")
            .bind(&id).execute(db).await?;
        sqlx::query("update act_group_slot set valid_to = current_date - 1, updated_at = now() where group_id = $1 and (valid_to is null or valid_to >= current_date)")
            .bind(&id).execute(db).await?;
        Ok::<_, sqlx::Error>(())
    };
    if let Err(e) = cleanup.await { return err(db_err(e)) }
    soft_delete(&s, &c, "act_group", &id).await
}

// ── přehled ──────────────────────────────────────────────────────────────────

async fn overview(State(s): St, Extension(ctx): Extension<ActCtx>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let row = sqlx::query(
            r#"select
              (select count(*) from act_registration where state = 'submitted' and deleted_at is null) as to_confirm,
              (select count(*) from act_registration where state = 'waitlist' and deleted_at is null) as waitlist,
              (select count(*) from act_charge where state = 'open' and due_on < current_date) as overdue_count,
              (select coalesce(sum(amount_minor), 0) from act_charge where state = 'open' and due_on < current_date) as overdue_amount,
              (select count(*) from act_insurance_request where status = 'wait') as open_insurance,
              (select count(*) from act_session where state = 'scheduled' and on_date < current_date) as unclosed_sessions,
              (select count(*) from act_registration where state = 'cancel_requested' and deleted_at is null) as cancel_requests,
              coalesce((select json_agg(json_build_object('id', c.id, 'title', c.title, 'capacity', c.capacity,
                 'taken', (select count(*) from act_registration r where r.camp_id = c.id and r.state in ('confirmed','prereg') and r.deleted_at is null),
                 'deposit_paid', (select count(distinct r.id) from act_registration r join act_charge ch on ch.registration_id = r.id and ch.state = 'paid' and ch.kind = 'camp_deposit' where r.camp_id = c.id),
                 'fully_paid', (select count(distinct r.id) from act_registration r join act_charge ch on ch.registration_id = r.id and ch.state = 'paid' and ch.kind in ('camp_balance','camp_full') where r.camp_id = c.id)
               ) order by c.starts_on) from act_camp c where c.deleted_at is null and c.state not in ('finished','cancelled')), '[]') as camps"#,
        )
        .fetch_one(super::act_db(&s))
        .await
        .map_err(db_err)?;
        let mut v = Value::Object(crate::db::row_json(&row));
        v["overdue_amount_minor"] = v["overdue_amount"].clone();
        v["overdue_amount"] = kc(&v["overdue_amount_minor"]);
        Ok(v)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── ruční spuštění jobu ──────────────────────────────────────────────────────

async fn run_job(State(s): St, Extension(ctx): Extension<ActCtx>, Path(name): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match name.as_str() {
        "generate-sessions" => match super::sessions::generate_all(super::act_db(&s)).await {
            Ok(n) => ok(json!({ "outcome": format!("{n} tréninků doplněno") })),
            Err(e) => err(e),
        },
        "daily" => match super::jobs::daily(&s).await { Ok(v) => ok(json!({ "outcome": v })), Err(e) => err(e) },
        "reminders" => match super::jobs::reminders(&s).await { Ok(n) => ok(json!({ "outcome": format!("{n} upomínek odesláno") })), Err(e) => err(e) },
        "next-term" => match super::jobs::next_term(&s).await { Ok(n) => ok(json!({ "outcome": format!("{n} předpisů na další pololetí") })), Err(e) => err(e) },
        "digest" => match super::jobs::digest(&s).await { Ok(b) => ok(json!({ "outcome": if b { "souhrn odeslán" } else { "nic k odeslání" } })), Err(e) => err(e) },
        "reconcile-payments" => { let n = super::payments::reconcile(&s).await; ok(json!({ "outcome": format!("{n} plateb dorovnáno") })) }
        _ => err(ApiError::NotFound(format!("Job {name} neexistuje."))),
    }
}
