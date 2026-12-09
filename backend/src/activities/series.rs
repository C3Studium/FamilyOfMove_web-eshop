//! Tréninky jako řady + měsíční kalendář, stránka kroužku a vlastní účty starších dětí
//! (9. 12. 2026, smlouva `docs/aktivity-treninky-api.md`).
//!
//! Řada = sloty skupiny se stejným `series_id` (jeden slot = jeden den v týdnu). Přihlášky dětí
//! odkazují na id slotů, proto se změna dne nebo času dělá **rozdělením**: staré sloty skončí den
//! před `apply_from`, vzniknou nové s platností od `apply_from` a přihlášky dostanou i nová id.
//! Odehrané tréninky, docházka a samostatně upravené tréninky (`overridden`) zůstávají.
//! Den v týdnu v API: 0 = neděle … 6 = sobota (v DB 1 = pondělí … 7 = neděle).

use std::{collections::HashMap, sync::Arc};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::StatusCode,
    response::Response,
    routing::{delete, get, patch, post},
    Extension, Router,
};
use chrono::{Datelike, Duration, NaiveDate, NaiveTime};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use super::{admin::may_group, audit, body_obj, db_err, err, json_query, ok, rows, ActCtx};
use crate::{auth::context::AuthContext, error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;
type Q = Query<HashMap<String, String>>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/calendar", get(calendar))
        .route("/admin/activities/series", get(list_series).post(create_series))
        .route("/admin/activities/series/{id}", patch(patch_series).delete(delete_series))
        .route("/admin/activities/series/{id}/children", get(series_children).put(series_children_put))
        .route("/admin/activities/sessions/{id}", patch(patch_session).delete(delete_session))
        .route("/admin/activities/clubs/{id}/summary", get(club_summary))
        .route("/admin/activities/clubs/{id}/children", get(club_children))
        .route("/admin/activities/children/{id}/account", delete(admin_child_account_delete))
}

pub fn store_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/store/activities/children/{id}/account", post(child_account_invite).delete(child_account_revoke))
}

// ── pomocné ──────────────────────────────────────────────────────────────────

fn conflict(msg: impl Into<String>) -> ApiError {
    ApiError::Json(StatusCode::CONFLICT, json!({ "type": "conflict", "message": msg.into() }))
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::Invalid(msg.into())
}

fn s(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(|x| x.trim().to_string())
}

fn parse_date(v: &str, what: &str) -> Result<NaiveDate, ApiError> {
    NaiveDate::parse_from_str(&v[..v.len().min(10)], "%Y-%m-%d").map_err(|_| invalid(format!("{what}: datum ve tvaru RRRR-MM-DD.")))
}

fn parse_time(v: &str, what: &str) -> Result<NaiveTime, ApiError> {
    NaiveTime::parse_from_str(v.trim(), "%H:%M").map_err(|_| invalid(format!("{what}: čas ve tvaru HH:MM.")))
}

/// Dny v týdnu z API (0 = ne … 6 = so) → DB (1 = po … 7 = ne), seřazené a bez opakování.
fn weekdays_db(v: &Value) -> Result<Vec<i16>, ApiError> {
    let arr = v.as_array().ok_or_else(|| invalid("weekdays: pole dnů 0–6 (0 = neděle)."))?;
    let mut out = Vec::new();
    for d in arr {
        let n = d.as_i64().filter(|n| (0..=6).contains(n)).ok_or_else(|| invalid("weekdays: dny 0–6 (0 = neděle)."))?;
        let db = if n == 0 { 7 } else { n as i16 };
        if !out.contains(&db) {
            out.push(db);
        }
    }
    if out.is_empty() {
        return Err(invalid("Vyberte aspoň jeden den v týdnu."));
    }
    out.sort();
    Ok(out)
}

const DAY_CS: [&str; 7] = ["po", "út", "st", "čt", "pá", "so", "ne"];

fn days_cs(db_days: &[i16]) -> String {
    db_days.iter().map(|d| DAY_CS[(*d as usize).clamp(1, 7) - 1]).collect::<Vec<_>>().join(" + ")
}

/// Trénink lze přegenerovat: naplánovaný, neuzavřený, bez docházky a neupravený samostatně.
const REGENERABLE: &str = "se.state = 'scheduled' and se.closed_at is null and not se.overridden
     and not exists (select 1 from act_attendance a where a.session_id = se.id)
     and not exists (select 1 from act_trial t where t.session_id = se.id and t.state not in ('cancelled','no_show'))
     and not exists (select 1 from act_makeup_credit m where m.booked_session_id = se.id and m.state = 'booked')";

/// K tréninku je někdo navázaný: docházka, zkušební dítě nebo zarezervovaná náhrada.
const ATTACHED: &str = "exists (select 1 from act_attendance a where a.session_id = se.id)
     or exists (select 1 from act_trial t where t.session_id = se.id and t.state not in ('cancelled','no_show'))
     or exists (select 1 from act_makeup_credit m where m.booked_session_id = se.id and m.state = 'booked')";

async fn staff_ok(db: &PgPool, id: &str) -> Result<(), ApiError> {
    let ok_: bool = sqlx::query_scalar("select exists(select 1 from act_staff where id = $1 and deleted_at is null)")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(db_err)?;
    if ok_ { Ok(()) } else { Err(invalid("Trenér nenalezen.")) }
}

/// Trenér řady dostane přístup ke skupině (docházka na telefonu).
async fn link_coach(db: &PgPool, group_id: &str, staff_id: &str) -> Result<(), ApiError> {
    sqlx::query("insert into act_group_staff (group_id, staff_id, role) values ($1, $2, 'lead') on conflict do nothing")
        .bind(group_id)
        .bind(staff_id)
        .execute(db)
        .await
        .map_err(db_err)?;
    Ok(())
}

// ── řady ─────────────────────────────────────────────────────────────────────

fn series_sql(cond: &str) -> String {
    format!(
        r#"select json_build_object(
             'id', sl.series_id, 'group_id', sl.group_id,
             'weekdays', to_json(array_agg(distinct (sl.weekday % 7)::int order by (sl.weekday % 7)::int)),
             'from', to_char(min(sl.starts_time), 'HH24:MI'), 'to', to_char(max(sl.ends_time), 'HH24:MI'),
             'starts_on', (select min(y.valid_from)::text from act_group_slot y where y.series_id = sl.series_id),
             'pattern_from', min(sl.valid_from)::text,
             'previous_until', (select max(y.valid_to)::text from act_group_slot y where y.series_id = sl.series_id
                                  and y.valid_from < min(sl.valid_from) and y.valid_to >= current_date),
             'ends_on', case when bool_or(sl.valid_to is null) then null else max(sl.valid_to)::text end,
             'venue', max(sl.venue), 'note', max(sl.note),
             'coach', (select json_build_object('id', st.id, 'name', st.name) from act_staff st where st.id = max(sl.coach_staff_id)),
             'upcoming', (select count(*) from act_session se where se.series_id = sl.series_id and se.on_date >= current_date and se.state = 'scheduled'),
             'held', (select count(*) from act_session se where se.series_id = sl.series_id and (se.state = 'held' or se.closed_at is not null))
           ) as j
      from act_group_slot sl
     where sl.series_id is not null and (sl.valid_to is null or sl.valid_to >= current_date)
       -- slot ukončený dřív, než začal (řada zrušená před začátkem), není
       and (sl.valid_to is null or sl.valid_from is null or sl.valid_to >= sl.valid_from)
       -- platný vzor = sloty s nejnovějším začátkem (starší dobíhají do previous_until)
       and coalesce(sl.valid_from, date '1900-01-01') = (
             select max(coalesce(y.valid_from, date '1900-01-01')) from act_group_slot y
              where y.series_id = sl.series_id and (y.valid_to is null or y.valid_to >= current_date)
                and (y.valid_to is null or y.valid_from is null or y.valid_to >= y.valid_from)) {cond}
     group by sl.series_id, sl.group_id
     order by min(sl.weekday), min(sl.starts_time)"#
    )
}

async fn series_json(db: &PgPool, id: &str) -> Result<Value, ApiError> {
    let v: Option<Value> = sqlx::query_scalar(&series_sql("and sl.series_id = $1")).bind(id).fetch_optional(db).await.map_err(db_err)?;
    Ok(v.unwrap_or(Value::Null))
}

async fn series_group(db: &PgPool, id: &str) -> Result<String, ApiError> {
    sqlx::query_scalar("select group_id from act_group_slot where series_id = $1 limit 1")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Pravidelný trénink {id} nenalezen.")))
}

async fn list_series(State(st): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let g = q.get("group_id").filter(|v| !v.is_empty()).ok_or_else(|| invalid("Chybí group_id."))?;
        may_group(db, &ctx, g).await?;
        let items: Vec<Value> = sqlx::query_scalar(&series_sql("and sl.group_id = $1")).bind(g).fetch_all(db).await.map_err(db_err)?;
        Ok(json!({ "items": items }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Skupina pro řadu: sezóna, začátek výuky a konec; archivovaná skupina nejde.
async fn group_season(db: &PgPool, group_id: &str) -> Result<(NaiveDate, NaiveDate), ApiError> {
    let row = sqlx::query(
        "select coalesce(s.lessons_start_on, s.starts_on) as from_on, s.ends_on, g.state
           from act_group g join act_season s on s.id = g.season_id where g.id = $1 and g.deleted_at is null",
    )
    .bind(group_id)
    .fetch_optional(db)
    .await
    .map_err(db_err)?
    .ok_or_else(|| ApiError::NotFound(format!("Skupina {group_id} nenalezena.")))?;
    if row.get::<String, _>("state") == "archived" {
        return Err(conflict("Skupina je archivovaná — tréninky do ní přidat nejde."));
    }
    Ok((row.get("from_on"), row.get("ends_on")))
}

struct Pattern {
    days: Vec<i16>,
    from: NaiveTime,
    to: NaiveTime,
}

async fn insert_slots(db: &PgPool, series_id: &str, group_id: &str, p: &Pattern, valid_from: NaiveDate, valid_to: Option<NaiveDate>, venue: &Option<String>, coach: &Option<String>, note: &Option<String>) -> Result<Vec<String>, ApiError> {
    let mut out = Vec::new();
    for d in &p.days {
        let id = ids::entity_id("aslt");
        sqlx::query(
            "insert into act_group_slot (id, group_id, weekday, starts_time, ends_time, series_id, valid_from, valid_to, venue, coach_staff_id, note)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        )
        .bind(&id).bind(group_id).bind(d).bind(p.from).bind(p.to).bind(series_id).bind(valid_from).bind(valid_to)
        .bind(venue).bind(coach).bind(note)
        .execute(db).await.map_err(db_err)?;
        out.push(id);
    }
    Ok(out)
}

async fn create_series(State(st): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        ctx.require_manager()?;
        let db = super::act_db(&st);
        let b = body_obj(&body)?;
        let group_id = s(b.get("group_id")).filter(|v| !v.is_empty()).ok_or_else(|| invalid("Vyberte skupinu."))?;
        let (season_from, season_to) = group_season(db, &group_id).await?;
        let days = weekdays_db(b.get("weekdays").unwrap_or(&Value::Null))?;
        let from = parse_time(&s(b.get("from")).unwrap_or_default(), "Od")?;
        let to = parse_time(&s(b.get("to")).unwrap_or_default(), "Do")?;
        if to <= from {
            return Err(invalid("Konec tréninku musí být po začátku."));
        }
        let today = super::today();
        let starts_on = match s(b.get("starts_on")).filter(|v| !v.is_empty()) {
            Some(v) => parse_date(&v, "Platí od")?,
            None => season_from.max(today),
        };
        let ends_on = match s(b.get("ends_on")).filter(|v| !v.is_empty()) {
            Some(v) => Some(parse_date(&v, "Platí do")?),
            None => None,
        };
        if starts_on > season_to {
            return Err(invalid("Tréninky by začaly až po konci sezóny."));
        }
        if ends_on.is_some_and(|e| e < starts_on) {
            return Err(invalid("„Platí do“ musí být po „Platí od“."));
        }
        let venue = s(b.get("venue")).filter(|v| !v.is_empty());
        let note = s(b.get("note")).filter(|v| !v.is_empty());
        let coach = s(b.get("coach_id")).filter(|v| !v.is_empty());
        if let Some(c) = &coach {
            staff_ok(db, c).await?;
            link_coach(db, &group_id, c).await?;
        }
        // Kdo na řadu chodí: zaškrtnutá „celá skupina“ (výchozí) a/nebo vybrané děti; obojí jde spolu.
        let whole_group = b.get("whole_group").and_then(Value::as_bool).unwrap_or(true);
        let picked = child_list(b.get("child_ids"))?;
        check_children_in_group(db, &group_id, &picked).await?;
        let series_id = ids::entity_id("aser");
        let p = Pattern { days, from, to };
        let new_ids = insert_slots(db, &series_id, &group_id, &p, starts_on, ends_on, &venue, &coach, &note).await?;
        sqlx::query(
            "update act_registration set slot_ids = (select array_agg(distinct x) from unnest(slot_ids || $2::text[]) x), updated_at = now()
              where group_id = $1 and deleted_at is null and state in ('submitted','confirmed','waitlist','prereg','cancel_requested')
                and ($3 or child_id = any($4))",
        )
        .bind(&group_id).bind(&new_ids).bind(whole_group).bind(&picked).execute(db).await.map_err(db_err)?;
        let created = super::sessions::generate_for_group(db, &group_id).await?;
        let cancelled: i64 = sqlx::query_scalar("select count(*) from act_session where series_id = $1 and state = 'cancelled'")
            .bind(&series_id).fetch_one(db).await.map_err(db_err)?;
        audit(db, &ctx, "series.create", "act_series", &series_id, Value::Object(b.clone())).await;
        Ok(json!({ "series": series_json(db, &series_id).await?, "created": created, "cancelled_by_closures": cancelled }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

const ACTIVE_REG: &str = "('submitted','confirmed','waitlist','prereg','cancel_requested')";

fn child_list(v: Option<&Value>) -> Result<Vec<String>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Array(a)) => a.iter().map(|x| x.as_str().map(String::from).ok_or_else(|| invalid("child_ids: pole id dětí."))).collect(),
        _ => Err(invalid("child_ids: pole id dětí.")),
    }
}

/// Vybrané děti musí mít ve skupině přihlášku (jinak nejdřív „Přidat dítě“).
async fn check_children_in_group(db: &PgPool, group_id: &str, children: &[String]) -> Result<(), ApiError> {
    if children.is_empty() {
        return Ok(());
    }
    let missing: Vec<String> = sqlx::query_scalar(&format!(
        "select coalesce((select ch.first_name || ' ' || ch.last_name from act_child ch where ch.id = c), c) from unnest($2::text[]) c
          where not exists (select 1 from act_registration r where r.group_id = $1 and r.child_id = c and r.deleted_at is null and r.state in {ACTIVE_REG})"
    ))
    .bind(group_id).bind(children).fetch_all(db).await.map_err(db_err)?;
    if missing.is_empty() {
        Ok(())
    } else {
        Err(ApiError::Json(StatusCode::UNPROCESSABLE_ENTITY, json!({ "type": "not_in_group", "message": format!("Ve skupině není: {} — nejdřív je přidejte do skupiny („Přidat dítě“).", missing.join(", ")) })))
    }
}

/// Živé sloty řady (platné dnes nebo později).
async fn series_live_slots(db: &PgPool, series_id: &str) -> Result<Vec<String>, ApiError> {
    sqlx::query_scalar("select id from act_group_slot where series_id = $1 and (valid_to is null or valid_to >= current_date) and (valid_from is null or valid_to is null or valid_to >= valid_from)")
        .bind(series_id).fetch_all(db).await.map_err(db_err)
}

/// Děti skupiny a jestli chodí na řadu (přihláška má její živý slot).
async fn series_children_json(db: &PgPool, series_id: &str, group_id: &str) -> Result<Value, ApiError> {
    let live = series_live_slots(db, series_id).await?;
    let items: Vec<Value> = sqlx::query_scalar(&format!(
        "select json_build_object('child_id', ch.id, 'name', ch.first_name || ' ' || ch.last_name, 'registration_id', r.id, 'state', r.state,
                'in_series', r.slot_ids && $2::text[])
           from act_registration r join act_child ch on ch.id = r.child_id
          where r.group_id = $1 and r.deleted_at is null and r.state in {ACTIVE_REG} order by ch.last_name, ch.first_name"
    ))
    .bind(group_id).bind(&live).fetch_all(db).await.map_err(db_err)?;
    let n = items.iter().filter(|i| i["in_series"] == Value::Bool(true)).count();
    Ok(json!({ "series_id": series_id, "items": items, "in_series": n, "whole_group": n == items.len() && n > 0 }))
}

/// `GET series/{id}/children` — děti skupiny s příznakem, zda chodí na tuto řadu.
async fn series_children(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let g = series_group(db, &id).await?;
        may_group(db, &ctx, &g).await?;
        series_children_json(db, &id, &g).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// `PUT series/{id}/children { whole_group?: bool, child_ids?: [...] }` — kdo na řadu chodí.
/// `whole_group: true` = všechny děti skupiny; jinak přesně `child_ids` (ostatním se řada odebere).
async fn series_children_put(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        ctx.require_manager()?;
        let db = super::act_db(&st);
        let b = body_obj(&body)?;
        let g = series_group(db, &id).await?;
        let whole = b.get("whole_group").and_then(Value::as_bool).unwrap_or(false);
        let picked = child_list(b.get("child_ids"))?;
        if !whole && b.get("child_ids").is_none() {
            return Err(invalid("Pošlete whole_group: true, nebo seznam dětí child_ids."));
        }
        check_children_in_group(db, &g, &picked).await?;
        let live = series_live_slots(db, &id).await?;
        if live.is_empty() {
            return Err(conflict("Tyto tréninky už skončily — děti k nim přidat nejde."));
        }
        // Všechny sloty řady (i ukončené části), aby odebrání bylo úplné; přidávají se jen živé.
        let all: Vec<String> = sqlx::query_scalar("select id from act_group_slot where series_id = $1").bind(&id).fetch_all(db).await.map_err(db_err)?;
        sqlx::query(&format!(
            "update act_registration set slot_ids = (select array_agg(distinct x) from unnest(slot_ids || $2::text[]) x), updated_at = now()
              where group_id = $1 and deleted_at is null and state in {ACTIVE_REG} and ($3 or child_id = any($4)) and not (slot_ids @> $2::text[])"
        ))
        .bind(&g).bind(&live).bind(whole).bind(&picked).execute(db).await.map_err(db_err)?;
        if !whole {
            sqlx::query(&format!(
                "update act_registration set slot_ids = coalesce((select array_agg(x) from unnest(slot_ids) x where not (x = any($2))), '{{}}'), updated_at = now()
                  where group_id = $1 and deleted_at is null and state in {ACTIVE_REG} and not (child_id = any($3)) and slot_ids && $2::text[]"
            ))
            .bind(&g).bind(&all).bind(&picked).execute(db).await.map_err(db_err)?;
        }
        audit(db, &ctx, "series.children", "act_series", &id, json!({ "whole_group": whole, "children": picked.len() })).await;
        series_children_json(db, &id, &g).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Úklid slotů skupiny: slot, který nikdy neplatil (konec před začátkem — řada smazaná nebo
/// změněná dřív, než začala), zmizí i z přihlášek. Zůstane jen, když na něj ukazuje trénink.
/// Vynechané dny drží `act_session_skip.series_id`, takže smazáním slotu nezmizí.
async fn prune_slots(db: &PgPool, group_id: &str) -> Result<u64, ApiError> {
    let void: Vec<String> = sqlx::query_scalar(
        "select sl.id from act_group_slot sl where sl.group_id = $1 and sl.valid_from is not null and sl.valid_to is not null and sl.valid_to < sl.valid_from
            and not exists (select 1 from act_session se where se.slot_id = sl.id)",
    )
    .bind(group_id).fetch_all(db).await.map_err(db_err)?;
    if void.is_empty() {
        return Ok(0);
    }
    sqlx::query(
        "update act_registration set slot_ids = coalesce((select array_agg(x) from unnest(slot_ids) x where not (x = any($2))), '{}'), updated_at = now()
          where group_id = $1 and slot_ids && $2",
    )
    .bind(group_id).bind(&void).execute(db).await.map_err(db_err)?;
    Ok(sqlx::query("delete from act_group_slot where id = any($1)").bind(&void).execute(db).await.map_err(db_err)?.rows_affected())
}

/// Smaže přegenerovatelné tréninky řady od data (jen sloty z `slot_ids`, když nejsou prázdné).
async fn drop_regenerable(db: &PgPool, series_id: &str, from: NaiveDate, after: Option<NaiveDate>, slot_ids: &[String]) -> Result<u64, ApiError> {
    let mut sql = format!("delete from act_session se where se.series_id = $1 and se.on_date >= $2 and {REGENERABLE}");
    if after.is_some() {
        sql.push_str(" and se.on_date > $3");
    }
    if !slot_ids.is_empty() {
        sql.push_str(if after.is_some() { " and se.slot_id = any($4)" } else { " and se.slot_id = any($3)" });
    }
    let mut q = sqlx::query(&sql).bind(series_id).bind(from);
    if let Some(a) = after {
        q = q.bind(a);
    }
    if !slot_ids.is_empty() {
        q = q.bind(slot_ids);
    }
    Ok(q.execute(db).await.map_err(db_err)?.rows_affected())
}

async fn patch_series(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        ctx.require_manager()?;
        let db = super::act_db(&st);
        let b = body_obj(&body)?;
        let group_id = series_group(db, &id).await?;
        let today = super::today();
        let apply_from = match s(b.get("apply_from")).filter(|v| !v.is_empty()) {
            Some(v) => parse_date(&v, "Platí od")?.max(today),
            None => today,
        };
        // Sloty řady platné v den apply_from (staré už skončené se nemění).
        let cur = sqlx::query(
            "select id, weekday, starts_time, ends_time, valid_from, valid_to, venue, coach_staff_id, note from act_group_slot
              where series_id = $1 and (valid_to is null or valid_to >= $2) order by weekday",
        )
        .bind(&id).bind(apply_from).fetch_all(db).await.map_err(db_err)?;
        if cur.is_empty() {
            return Err(conflict("Tyto tréninky už skončily — založte nové."));
        }
        let old_days: Vec<i16> = cur.iter().map(|r| r.get::<i16, _>("weekday")).collect();
        let old_from: NaiveTime = cur[0].get("starts_time");
        let old_to: NaiveTime = cur[0].get("ends_time");
        let new_days = match b.get("weekdays") { Some(v) => weekdays_db(v)?, None => old_days.clone() };
        let new_from = match s(b.get("from")) { Some(v) => parse_time(&v, "Od")?, None => old_from };
        let new_to = match s(b.get("to")) { Some(v) => parse_time(&v, "Do")?, None => old_to };
        if new_to <= new_from {
            return Err(invalid("Konec tréninku musí být po začátku."));
        }
        let old_end: Option<NaiveDate> = cur.iter().filter_map(|r| r.get::<Option<NaiveDate>, _>("valid_to")).max().filter(|_| cur.iter().all(|r| r.get::<Option<NaiveDate>, _>("valid_to").is_some()));
        let new_end: Option<NaiveDate> = match b.get("ends_on") {
            Some(Value::Null) => None,
            Some(v) => Some(parse_date(v.as_str().unwrap_or_default(), "Platí do")?),
            None => old_end,
        };
        if new_end.is_some_and(|e| e < apply_from) {
            return Err(invalid("„Platí do“ musí být po dni, od kterého změna platí."));
        }
        let pick = |k: &str, col: &str| -> Option<String> {
            match b.get(k) {
                Some(Value::Null) => None,
                Some(v) => v.as_str().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()),
                None => cur[0].get::<Option<String>, _>(col),
            }
        };
        let venue = pick("venue", "venue");
        let coach = pick("coach_id", "coach_staff_id");
        let note = pick("note", "note");
        if let Some(c) = &coach {
            staff_ok(db, c).await?;
            link_coach(db, &group_id, c).await?;
        }
        let cur_ids: Vec<String> = cur.iter().map(|r| r.get::<String, _>("id")).collect();
        let pattern_change = new_days != old_days || new_from != old_from || new_to != old_to;
        let (removed, kept);
        if pattern_change {
            // Rozdělení: staré sloty skončí den před apply_from, nové začnou apply_from. Den se stejným
            // časem (mění se jen jiné dny) si svůj slot nechá — žádný duplikát út 18:00 vedle út 18:00.
            let end_old = apply_from - Duration::days(1);
            let same_time = new_from == old_from && new_to == old_to;
            let keep: HashMap<i16, String> = if same_time {
                cur.iter().filter(|r| new_days.contains(&r.get::<i16, _>("weekday"))).map(|r| (r.get::<i16, _>("weekday"), r.get::<String, _>("id"))).collect()
            } else {
                HashMap::new()
            };
            let ended: Vec<String> = cur_ids.iter().filter(|x| !keep.values().any(|k| k == *x)).cloned().collect();
            let kept_ids: Vec<String> = keep.values().cloned().collect();
            removed = if ended.is_empty() { 0 } else { drop_regenerable(db, &id, apply_from, None, &ended).await? }
                + match (new_end, kept_ids.is_empty()) { (Some(e), false) => drop_regenerable(db, &id, apply_from, Some(e), &kept_ids).await?, _ => 0 };
            sqlx::query("update act_group_slot set valid_to = $2, updated_at = now() where id = any($1)")
                .bind(&ended).bind(end_old).execute(db).await.map_err(db_err)?;
            if !kept_ids.is_empty() {
                sqlx::query("update act_group_slot set venue = $2, coach_staff_id = $3, note = $4, valid_to = $5, updated_at = now() where id = any($1)")
                    .bind(&kept_ids).bind(&venue).bind(&coach).bind(&note).bind(new_end).execute(db).await.map_err(db_err)?;
                sqlx::query(&format!("update act_session se set venue = $3, coach_staff_id = $4, updated_at = now() where se.series_id = $1 and se.on_date >= $2 and se.slot_id = any($5) and {REGENERABLE}"))
                    .bind(&id).bind(apply_from).bind(&venue).bind(&coach).bind(&kept_ids).execute(db).await.map_err(db_err)?;
            }
            let add_days: Vec<i16> = new_days.iter().filter(|d| !keep.contains_key(d)).copied().collect();
            let p = Pattern { days: add_days.clone(), from: new_from, to: new_to };
            let added = insert_slots(db, &id, &group_id, &p, apply_from, new_end, &venue, &coach, &note).await?;
            let added: HashMap<i16, String> = add_days.into_iter().zip(added).collect();
            // Sloty nového vzoru v pořadí dnů (ponechané i nové).
            let new_ids: Vec<String> = new_days.iter().filter_map(|d| keep.get(d).or_else(|| added.get(d)).cloned()).collect();
            // Přihlášky: kdo měl celou řadu, dostane celou novou; jinak den za den podle pořadí.
            let regs = sqlx::query("select id, slot_ids from act_registration where group_id = $1 and deleted_at is null and slot_ids && $2")
                .bind(&group_id).bind(&cur_ids).fetch_all(db).await.map_err(db_err)?;
            for reg in regs {
                let have: Vec<String> = reg.get("slot_ids");
                let add: Vec<String> = if cur_ids.iter().all(|x| have.contains(x)) {
                    new_ids.clone()
                } else {
                    cur_ids.iter().enumerate().filter(|(_, x)| have.contains(x)).filter_map(|(i, _)| new_ids.get(i).cloned()).collect()
                };
                if !add.is_empty() {
                    sqlx::query("update act_registration set slot_ids = (select array_agg(distinct x) from unnest(slot_ids || $2::text[]) x), updated_at = now() where id = $1")
                        .bind(reg.get::<String, _>("id")).bind(&add).execute(db).await.map_err(db_err)?;
                }
            }
            kept = sqlx::query_scalar::<_, i64>("select count(*) from act_session where series_id = $1 and on_date >= $2 and slot_id = any($3) and state <> 'cancelled'")
                .bind(&id).bind(apply_from).bind(&ended).fetch_one(db).await.map_err(db_err)?;
            notify_series_changed(&st, &group_id, &cur_ids, apply_from, &new_days, new_from, new_to).await;
        } else {
            // Bez změny dne/času: místo, trenér, poznámka a konec na místě.
            sqlx::query("update act_group_slot set venue = $2, coach_staff_id = $3, note = $4, valid_to = $5, updated_at = now() where id = any($1)")
                .bind(&cur_ids).bind(&venue).bind(&coach).bind(&note).bind(new_end).execute(db).await.map_err(db_err)?;
            sqlx::query(&format!("update act_session se set venue = $3, coach_staff_id = $4, updated_at = now() where se.series_id = $1 and se.on_date >= $2 and {REGENERABLE}"))
                .bind(&id).bind(apply_from).bind(&venue).bind(&coach).execute(db).await.map_err(db_err)?;
            removed = match new_end { Some(e) => drop_regenerable(db, &id, apply_from, Some(e), &[]).await?, None => 0 };
            kept = 0;
        }
        let created = super::sessions::generate_for_group(db, &group_id).await?;
        prune_slots(db, &group_id).await?;
        audit(db, &ctx, "series.update", "act_series", &id, Value::Object(b.clone())).await;
        Ok(json!({ "series": series_json(db, &id).await?, "removed": removed, "created": created, "kept": kept }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn delete_series(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, Query(q): Q) -> Response {
    let r: Result<Value, ApiError> = async {
        ctx.require_manager()?;
        let db = super::act_db(&st);
        let group_id = series_group(db, &id).await?;
        let from = match q.get("from").filter(|v| !v.is_empty()) {
            Some(v) => parse_date(v, "Od")?.max(super::today()),
            None => super::today(),
        };
        let removed = drop_regenerable(db, &id, from, None, &[]).await?;
        sqlx::query("update act_group_slot set valid_to = $2, updated_at = now() where series_id = $1 and (valid_to is null or valid_to >= $2)")
            .bind(&id).bind(from - Duration::days(1)).execute(db).await.map_err(db_err)?;
        let kept: i64 = sqlx::query_scalar("select count(*) from act_session where series_id = $1 and on_date >= $2 and state <> 'cancelled'")
            .bind(&id).bind(from).fetch_one(db).await.map_err(db_err)?;
        prune_slots(db, &group_id).await?;
        audit(db, &ctx, "series.end", "act_series", &id, json!({ "from": from.to_string(), "removed": removed })).await;
        Ok(json!({ "removed": removed, "kept": kept }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn notify_series_changed(st: &AppState, group_id: &str, slot_ids: &[String], from: NaiveDate, days: &[i16], t_from: NaiveTime, t_to: NaiveTime) {
    let db = super::act_db(st);
    let Ok(Some(g)) = sqlx::query("select name, venue_short from act_group where id = $1").bind(group_id).fetch_optional(db).await else { return };
    let parents: Vec<String> = sqlx::query_scalar(
        "select distinct customer_id from act_registration where group_id = $1 and state = 'confirmed' and deleted_at is null and slot_ids && $2",
    )
    .bind(group_id).bind(slot_ids).fetch_all(db).await.unwrap_or_default();
    let name: String = g.get("name");
    let place: String = g.get("venue_short");
    let when = format!("{} {}–{}", days_cs(days), t_from.format("%H:%M"), t_to.format("%H:%M"));
    let od = super::docs::date_cs(from);
    for p in parents {
        let vars = [("skupina", name.clone()), ("od", od.clone()), ("termin", when.clone())];
        super::notify::parent_mail(st, &p, &format!("act-ser:{group_id}:{from}:{when}:{p}"), "act-series-changed", &vars, &name, &when, &place, "/treninky").await;
    }
}

// ── jednotlivý trénink ───────────────────────────────────────────────────────

async fn patch_session(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        ctx.require_manager()?;
        let db = super::act_db(&st);
        let b = body_obj(&body)?;
        let se = sqlx::query("select group_id, slot_id, on_date, starts_time, ends_time, closed_at is not null as closed, venue, coach_staff_id, note from act_session where id = $1")
            .bind(&id).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Trénink {id} nenalezen.")))?;
        if se.get::<bool, _>("closed") {
            return Err(conflict("Trénink je uzavřený — měnit ho nejde."));
        }
        let group_id: String = se.get("group_id");
        let slot_id: Option<String> = se.get("slot_id");
        let old_date: NaiveDate = se.get("on_date");
        let old_from: NaiveTime = se.get("starts_time");
        let old_to: NaiveTime = se.get("ends_time");
        let date = match s(b.get("on_date")) { Some(v) => parse_date(&v, "Datum")?, None => old_date };
        let from = match s(b.get("from")) { Some(v) => parse_time(&v, "Od")?, None => old_from };
        let to = match s(b.get("to")) { Some(v) => parse_time(&v, "Do")?, None => old_to };
        if to <= from {
            return Err(invalid("Konec tréninku musí být po začátku."));
        }
        if date != old_date && date < super::today() {
            return Err(invalid("Trénink nejde přesunout do minulosti."));
        }
        let txt = |k: &str, col: &str| -> Option<String> {
            match b.get(k) {
                Some(Value::Null) => None,
                Some(v) => v.as_str().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()),
                None => se.get::<Option<String>, _>(col),
            }
        };
        let venue = txt("venue", "venue");
        let coach = txt("coach_id", "coach_staff_id");
        let note = txt("note", "note");
        if let Some(c) = &coach {
            staff_ok(db, c).await?;
            link_coach(db, &group_id, c).await?;
        }
        if date != old_date {
            if let Some(sl) = &slot_id {
                let taken: bool = sqlx::query_scalar("select exists(select 1 from act_session o where o.group_id = $1 and o.on_date = $3 and o.id <> $4
                      and (o.slot_id = $2 or o.series_id = (select series_id from act_session where id = $4)))")
                    .bind(&group_id).bind(sl).bind(date).bind(&id).fetch_one(db).await.map_err(db_err)?;
                if taken {
                    return Err(conflict("V ten den už skupina tenhle trénink má."));
                }
                // Původní den se při dalším generování nesmí vrátit.
                sqlx::query("insert into act_session_skip (slot_id, on_date, series_id) values ($1, $2, (select series_id from act_group_slot where id = $1)) on conflict do nothing").bind(sl).bind(old_date).execute(db).await.map_err(db_err)?;
            }
        }
        sqlx::query(
            "update act_session set on_date = $2, starts_time = $3, ends_time = $4, venue = $5, coach_staff_id = $6, note = $7, overridden = true, updated_at = now() where id = $1",
        )
        .bind(&id).bind(date).bind(from).bind(to).bind(&venue).bind(&coach).bind(&note)
        .execute(db).await.map_err(db_err)?;
        if date != old_date || from != old_from || to != old_to {
            notify_session_changed(&st, &id, old_date, old_from).await;
        }
        audit(db, &ctx, "session.update", "act_session", &id, Value::Object(b.clone())).await;
        super::sessions::session_json(db, &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn delete_session(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        ctx.require_manager()?;
        let db = super::act_db(&st);
        // Smazat jde i samostatně upravený trénink („jen tento“); brání jen uzavření a navázaní lidé.
        let se = sqlx::query(&format!("select se.group_id, se.slot_id, se.on_date, se.closed_at is not null as closed, ({ATTACHED}) as attached from act_session se where se.id = $1"))
            .bind(&id).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Trénink {id} nenalezen.")))?;
        if se.get::<bool, _>("closed") {
            return Err(conflict("Trénink je uzavřený — smazat ho nejde."));
        }
        if se.get::<bool, _>("attached") {
            return Err(conflict("Trénink má docházku, náhradníky nebo zkušební dítě — zrušte ho místo smazání (rodiče dostanou zprávu)."));
        }
        if let Some(sl) = se.get::<Option<String>, _>("slot_id") {
            sqlx::query("insert into act_session_skip (slot_id, on_date, series_id) values ($1, $2, (select series_id from act_group_slot where id = $1)) on conflict do nothing")
                .bind(&sl).bind(se.get::<NaiveDate, _>("on_date")).execute(db).await.map_err(db_err)?;
        }
        sqlx::query("delete from act_session where id = $1").bind(&id).execute(db).await.map_err(db_err)?;
        // Poslední trénink na slotu ukončené řady → prázdný slot zmizí.
        prune_slots(db, &se.get::<String, _>("group_id")).await?;
        audit(db, &ctx, "session.delete", "act_session", &id, json!({})).await;
        Ok(json!({ "id": id, "deleted": true }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn notify_session_changed(st: &AppState, session_id: &str, old_date: NaiveDate, old_from: NaiveTime) {
    let db = super::act_db(st);
    let Ok(Some(se)) = sqlx::query(
        "select se.group_id, se.slot_id, se.on_date, to_char(se.starts_time, 'HH24:MI') as t, to_char(se.ends_time, 'HH24:MI') as t2, g.name,
                coalesce(nullif(se.venue, ''), g.venue_short) as place
           from act_session se join act_group g on g.id = se.group_id where se.id = $1",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await
    else { return };
    let parents: Vec<String> = sqlx::query_scalar(
        "select distinct customer_id from act_registration where group_id = $1 and state = 'confirmed' and deleted_at is null and ($2::text is null or $2 = any(slot_ids))",
    )
    .bind(se.get::<String, _>("group_id")).bind(se.get::<Option<String>, _>("slot_id")).fetch_all(db).await.unwrap_or_default();
    let name: String = se.get("name");
    let place: String = se.get("place");
    let new = format!("{} {}–{}", super::docs::date_cs(se.get::<NaiveDate, _>("on_date")), se.get::<String, _>("t"), se.get::<String, _>("t2"));
    let old = format!("{} {}", super::docs::date_cs(old_date), old_from.format("%H:%M"));
    for p in parents {
        let vars = [("skupina", name.clone()), ("puvodne", old.clone()), ("nove", new.clone())];
        super::notify::parent_mail(st, &p, &format!("act-ses:{session_id}:moved:{new}:{p}"), "act-session-changed", &vars, &name, &new, &place, "/treninky").await;
    }
}

// ── kalendář ─────────────────────────────────────────────────────────────────

async fn calendar(State(st): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let today = super::today();
        let first = NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap_or(today);
        let from = match q.get("from").filter(|v| !v.is_empty()) { Some(v) => parse_date(v, "Od")?, None => first };
        let to = match q.get("to").filter(|v| !v.is_empty()) {
            Some(v) => parse_date(v, "Do")?,
            None => (first + Duration::days(32)).with_day(1).unwrap_or(first) - Duration::days(1),
        };
        if (to - from).num_days() > 62 {
            return Err(invalid("Kalendář jde načíst nejvýš na dva měsíce najednou."));
        }
        let mut sql = format!("{} and se.on_date >= $1 and se.on_date <= $2", super::sessions::SESSION_ROW_SQL);
        let mut binds: Vec<String> = vec![from.to_string(), to.to_string()];
        let mut add = |cond: &str, v: String| {
            binds.push(v);
            sql.push_str(&cond.replace("$N", &format!("${}", binds.len())));
        };
        if let Some(v) = q.get("group_id").filter(|v| !v.is_empty()) { add(" and se.group_id = $N", v.clone()); }
        if let Some(v) = q.get("club_id").filter(|v| !v.is_empty()) { add(" and g.club_id = $N", v.clone()); }
        if !ctx.manager {
            add(" and exists(select 1 from act_group_staff gs where gs.group_id = se.group_id and gs.staff_id = $N)", ctx.staff_id.clone().unwrap_or_default());
        }
        sql.push_str(" order by se.on_date, se.starts_time");
        let mut qq = sqlx::query(&sql);
        for (i, b) in binds.iter().enumerate() {
            qq = if i < 2 { qq.bind(NaiveDate::parse_from_str(b, "%Y-%m-%d").unwrap_or(today)) } else { qq.bind(b) };
        }
        let items: Vec<Value> = rows(qq.fetch_all(db).await.map_err(db_err)?)
            .into_iter()
            .map(|r| {
                let recorded = r["present"].as_i64().unwrap_or(0) + r["absent"].as_i64().unwrap_or(0) + r["excused"].as_i64().unwrap_or(0);
                json!({
                    "id": r["id"], "date": r["date"], "from": r["from"], "to": r["to"],
                    "state": r["state"], "cancel_reason": r["cancel_reason"], "closed": r["closed"],
                    "series_id": r["series_id"], "overridden": r["overridden"],
                    "group": { "id": r["group_id"], "name": r["group"], "color": r["color"] },
                    "club": { "id": r["club_id"], "title": r["club"] },
                    "venue": r["place"],
                    "coach": if r["coach"].is_null() { Value::Null } else { json!({ "id": r["coach_id"], "name": r["coach"] }) },
                    "expected": r["expected"], "present": if recorded > 0 { r["present"].clone() } else { Value::Null },
                    "note": r["note"],
                })
            })
            .collect();
        Ok(json!({ "from": from.to_string(), "to": to.to_string(), "items": items }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── kroužek: přehled a děti ──────────────────────────────────────────────────

/// Skupiny kroužku, které volající smí vidět (trenér jen své).
async fn club_groups(db: &PgPool, ctx: &ActCtx, club: &str) -> Result<Vec<String>, ApiError> {
    let ids: Vec<String> = if ctx.manager {
        sqlx::query_scalar("select id from act_group where club_id = $1 and deleted_at is null").bind(club).fetch_all(db).await.map_err(db_err)?
    } else {
        sqlx::query_scalar("select g.id from act_group g join act_group_staff gs on gs.group_id = g.id where g.club_id = $1 and g.deleted_at is null and gs.staff_id = $2")
            .bind(club).bind(ctx.staff_id.clone().unwrap_or_default()).fetch_all(db).await.map_err(db_err)?
    };
    let exists: bool = sqlx::query_scalar("select exists(select 1 from act_club where id = $1 and deleted_at is null)").bind(club).fetch_one(db).await.map_err(db_err)?;
    if !exists {
        return Err(ApiError::NotFound(format!("Kroužek {club} nenalezen.")));
    }
    if !ctx.manager && ids.is_empty() {
        return Err(ApiError::Json(StatusCode::FORBIDDEN, json!({ "type": "forbidden", "message": "Tenhle kroužek nevedete." })));
    }
    Ok(ids)
}

async fn club_summary(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let groups = club_groups(db, &ctx, &id).await?;
        let club = json_query(db, "select id, title from act_club where id = $1", &[id.clone()]).await?.into_iter().next().unwrap_or(Value::Null);
        let gl: Vec<Value> = sqlx::query_scalar(
            "select json_build_object('id', g.id, 'name', g.name, 'color', g.color, 'capacity', g.capacity,
                    'children', (select count(distinct r.child_id) from act_registration r where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null),
                    'pending', (select count(distinct r.child_id) from act_registration r where r.group_id = g.id and r.state in ('submitted','waitlist','prereg') and r.deleted_at is null))
               from act_group g where g.id = any($1) order by g.name",
        )
        .bind(&groups).fetch_all(db).await.map_err(db_err)?;
        let row = sqlx::query(
            r#"select
                 (select count(distinct r.child_id) from act_registration r where r.group_id = any($1) and r.state = 'confirmed' and r.deleted_at is null) as children,
                 (select count(distinct r.child_id) from act_registration r where r.group_id = any($1) and r.state in ('submitted','waitlist','prereg') and r.deleted_at is null) as pending,
                 (select count(*) from act_session se where se.group_id = any($1) and se.state <> 'cancelled'
                     and date_trunc('month', se.on_date) = date_trunc('month', current_date)) as sessions_month,
                 (select count(*) filter (where a.status = 'present') from act_attendance a join act_session se on se.id = a.session_id
                     where se.group_id = any($1) and se.on_date >= current_date - 90) as present,
                 (select count(*) filter (where a.status in ('present','absent')) from act_attendance a join act_session se on se.id = a.session_id
                     where se.group_id = any($1) and se.on_date >= current_date - 90) as counted,
                 (select count(*) from act_charge c join act_registration r on r.id = c.registration_id
                     where r.group_id = any($1) and c.state = 'open' and c.due_on < current_date) as unpaid_count,
                 (select coalesce(sum(c.amount_minor), 0)::bigint from act_charge c join act_registration r on r.id = c.registration_id
                     where r.group_id = any($1) and c.state = 'open' and c.due_on < current_date) as unpaid_minor"#,
        )
        .bind(&groups).fetch_one(db).await.map_err(db_err)?;
        let counted: i64 = row.get("counted");
        let next = json_query(
            db,
            "select se.id, se.on_date::text as date, to_char(se.starts_time, 'HH24:MI') as \"from\", g.name as \"group\"
               from act_session se join act_group g on g.id = se.group_id
              where se.group_id = any(string_to_array($1, ',')) and se.state = 'scheduled' and se.on_date >= current_date order by se.on_date, se.starts_time limit 1",
            &[groups.join(",")],
        )
        .await?
        .into_iter()
        .next()
        .unwrap_or(Value::Null);
        Ok(json!({
            "club": club, "groups": gl,
            "children": row.get::<i64, _>("children"), "pending": row.get::<i64, _>("pending"), "sessions_month": row.get::<i64, _>("sessions_month"),
            "attendance_rate": if counted > 0 { json!((row.get::<i64, _>("present") as f64 / counted as f64 * 100.0).round() / 100.0) } else { Value::Null },
            "unpaid": { "count": row.get::<i64, _>("unpaid_count"), "amount": super::kc_i(row.get::<i64, _>("unpaid_minor")) },
            "next_session": next,
        }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn club_children(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, Query(q): Q) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let mut groups = club_groups(db, &ctx, &id).await?;
        if let Some(g) = q.get("group_id").filter(|v| !v.is_empty()) {
            groups.retain(|x| x == g);
        }
        let needle = q.get("q").map(|v| v.trim().to_lowercase()).filter(|v| !v.is_empty());
        let rs = sqlx::query(
            r#"select ch.id, ch.first_name, ch.last_name, ch.birth_date::text as born, date_part('year', age(ch.birth_date))::int as age,
                      ch.health_note, ch.customer_id, ch.account_email, ch.account_customer_id,
                      g.id as group_id, g.name as group_name, r.id as reg_id, r.no as reg_no, r.state as reg_state, r.created_at::date::text as since,
                      case when exists(select 1 from act_charge c where c.registration_id = r.id and c.state = 'open' and c.due_on < current_date) then 'overdue'
                           when exists(select 1 from act_charge c where c.registration_id = r.id and c.state = 'open') then 'due'
                           when exists(select 1 from act_charge c where c.registration_id = r.id and c.state = 'paid') then 'paid'
                           else 'none' end as paid,
                      (select count(*) filter (where a.status = 'present') from act_attendance a join act_session se on se.id = a.session_id where a.child_id = ch.id and se.group_id = g.id) as present,
                      (select count(*) filter (where a.status in ('present','absent')) from act_attendance a join act_session se on se.id = a.session_id where a.child_id = ch.id and se.group_id = g.id) as counted
                 from act_registration r
                 join act_child ch on ch.id = r.child_id and ch.deleted_at is null
                 join act_group g on g.id = r.group_id
                where r.group_id = any($1) and r.deleted_at is null and r.state in ('confirmed','submitted','waitlist','prereg')
                order by ch.last_name, ch.first_name"#,
        )
        .bind(&groups).fetch_all(db).await.map_err(db_err)?;
        let mut cust_ids: Vec<String> = Vec::new();
        for r in &rs {
            cust_ids.push(r.get("customer_id"));
            if let Some(a) = r.get::<Option<String>, _>("account_customer_id") {
                cust_ids.push(a);
            }
        }
        cust_ids.sort();
        cust_ids.dedup();
        let people = super::parents(&st.db, &cust_ids).await?;
        let mut items = Vec::new();
        for r in rs {
            let first: String = r.get("first_name");
            let last: String = r.get("last_name");
            let parent_id: String = r.get("customer_id");
            let parent = people.get(&parent_id).cloned().unwrap_or(Value::Null);
            if let Some(n) = &needle {
                let hay = format!("{first} {last} {} {}", parent["name"].as_str().unwrap_or(""), parent["email"].as_str().unwrap_or("")).to_lowercase();
                if !hay.contains(n.as_str()) {
                    continue;
                }
            }
            let counted: i64 = r.get("counted");
            let acc_id: Option<String> = r.get("account_customer_id");
            let acc_email: Option<String> = r.get("account_email");
            let child_account = match (&acc_id, &acc_email) {
                (Some(a), _) => json!({ "customer_id": a, "email": people.get(a).and_then(|p| p["email"].as_str()).map(String::from).or(acc_email.clone()), "state": "active" }),
                (None, Some(e)) => json!({ "customer_id": null, "email": e, "state": "invited" }),
                _ => Value::Null,
            };
            items.push(json!({
                "child": { "id": r.get::<String, _>("id"), "first": first, "last": last, "born": r.get::<String, _>("born"), "age": r.get::<i32, _>("age"), "health": r.get::<Option<String>, _>("health_note") },
                "group": { "id": r.get::<String, _>("group_id"), "name": r.get::<String, _>("group_name") },
                "registration": { "id": r.get::<String, _>("reg_id"), "no": r.get::<Option<String>, _>("reg_no"), "state": r.get::<String, _>("reg_state"), "since": r.get::<Option<String>, _>("since") },
                "paid": r.get::<String, _>("paid"),
                "attendance_rate": if counted > 0 { json!((r.get::<i64, _>("present") as f64 / counted as f64 * 100.0).round() / 100.0) } else { Value::Null },
                "parent": { "customer_id": parent_id, "name": parent["name"], "email": parent["email"], "phone": parent["phone"] },
                "child_account": child_account,
            }));
        }
        let n = items.len();
        Ok(json!({ "items": items, "count": n }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── vlastní účet staršího dítěte ─────────────────────────────────────────────

async fn admin_child_account_delete(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        ctx.require_manager()?;
        let db = super::act_db(&st);
        let n = sqlx::query("update act_child set account_email = null, account_customer_id = null, account_invited_at = null, updated_at = now() where id = $1 and deleted_at is null")
            .bind(&id).execute(db).await.map_err(db_err)?;
        if n.rows_affected() == 0 {
            return Err(ApiError::NotFound(format!("Dítě {id} nenalezeno.")));
        }
        audit(db, &ctx, "child.account.revoke", "act_child", &id, json!({})).await;
        Ok(json!({ "id": id, "child_account": null }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

fn me(a: &AuthContext) -> String {
    a.actor_id().to_string()
}

async fn parent_child(db: &PgPool, parent: &str, child: &str) -> Result<(String, String), ApiError> {
    let row = sqlx::query("select first_name, coalesce(account_email, '') as acc from act_child where id = $1 and customer_id = $2 and deleted_at is null")
        .bind(child).bind(parent).fetch_optional(db).await.map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Dítě {child} nenalezeno.")))?;
    Ok((row.get("first_name"), row.get("acc")))
}

async fn child_account_invite(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let parent = me(&a);
        let (first, _) = parent_child(db, &parent, &id).await?;
        let b = body_obj(&body)?;
        let email = s(b.get("email")).map(|e| e.to_lowercase()).filter(|e| e.contains('@') && e.contains('.') && !e.contains(' '))
            .ok_or_else(|| invalid("Zadejte platný e-mail dítěte."))?;
        let parent_email: Option<String> = sqlx::query_scalar("select lower(email) from customer where id = $1").bind(&parent).fetch_optional(&st.db).await.map_err(db_err)?.flatten();
        if parent_email.as_deref() == Some(email.as_str()) {
            return Err(invalid("Dítě potřebuje vlastní e-mail — jiný než váš."));
        }
        let taken: bool = sqlx::query_scalar("select exists(select 1 from act_child where lower(account_email) = $1 and id <> $2 and deleted_at is null)")
            .bind(&email).bind(&id).fetch_one(db).await.map_err(db_err)?;
        if taken {
            return Err(conflict("Tenhle e-mail už má jiné dítě."));
        }
        // Má-li e-mail už účet na webu (a není to rodič s vlastními dětmi), spojí se hned.
        let existing: Option<String> = sqlx::query_scalar("select id from customer where lower(email) = $1 and has_account and deleted_at is null limit 1")
            .bind(&email).fetch_optional(&st.db).await.map_err(db_err)?;
        let linkable = match &existing {
            Some(c) => !sqlx::query_scalar::<_, bool>("select exists(select 1 from act_child where customer_id = $1 and deleted_at is null)").bind(c).fetch_one(db).await.map_err(db_err)?,
            None => false,
        };
        sqlx::query("update act_child set account_email = $2, account_customer_id = $3, account_invited_at = now(), updated_at = now() where id = $1")
            .bind(&id).bind(&email).bind(if linkable { existing.clone() } else { None }).execute(db).await.map_err(db_err)?;
        let site = std::env::var("STOREFRONT_PUBLIC_URL").unwrap_or_default().trim_end_matches('/').to_string();
        let vars = [("dite", first.clone()), ("odkaz", format!("{site}/cz/account"))];
        super::notify::guest_mail(&st, &email, &first, &format!("act-child-invite:{id}:{email}"), "act-child-invite", &vars, "Účet na webu Family of move", "", "").await;
        Ok(json!({ "child_account": { "email": email, "state": if linkable { "active" } else { "invited" } } }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn child_account_revoke(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        parent_child(db, &me(&a), &id).await?;
        sqlx::query("update act_child set account_email = null, account_customer_id = null, account_invited_at = null, updated_at = now() where id = $1")
            .bind(&id).execute(db).await.map_err(db_err)?;
        Ok(json!({ "child_account": null }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Přihlášený je dítě s vlastním účtem → `(rodič, dítě)`. Pozvánka se spojí při prvním
/// přihlášení dítěte (e-mail účtu = pozvaný e-mail, sám žádné děti nemá).
pub async fn child_view(st: &AppState, actor: &str) -> Option<(String, String)> {
    let db = super::act_db(st);
    if let Ok(Some(r)) = sqlx::query("select customer_id, id from act_child where account_customer_id = $1 and deleted_at is null limit 1")
        .bind(actor).fetch_optional(db).await
    {
        return Some((r.get("customer_id"), r.get("id")));
    }
    let own: bool = sqlx::query_scalar("select exists(select 1 from act_child where customer_id = $1 and deleted_at is null)")
        .bind(actor).fetch_one(db).await.unwrap_or(true);
    if own {
        return None;
    }
    let email: Option<String> = sqlx::query_scalar("select lower(email) from customer where id = $1").bind(actor).fetch_optional(&st.db).await.ok().flatten().flatten();
    let email = email?;
    let r = sqlx::query(
        "update act_child set account_customer_id = $1, updated_at = now()
          where id = (select id from act_child where lower(account_email) = $2 and account_customer_id is null and customer_id <> $1 and deleted_at is null limit 1)
          returning customer_id, id",
    )
    .bind(actor).bind(&email).fetch_optional(db).await.ok().flatten()?;
    Some((r.get("customer_id"), r.get("id")))
}

/// Účet rodiče zúžený na jedno dítě: bez plateb, pojišťoven a ostatních dětí.
pub fn restrict_to_child(mut v: Value, child: &str) -> Value {
    let keep_kid = |x: &Value| x.get("kid").and_then(Value::as_str) == Some(child);
    if let Some(ds) = v.get_mut("dataset").and_then(Value::as_object_mut) {
        if let Some(kids) = ds.get_mut("kids").and_then(Value::as_array_mut) {
            kids.retain(|k| k.get("id").and_then(Value::as_str) == Some(child));
        }
        for k in ["charges", "requests"] {
            ds.insert(k.into(), json!([]));
        }
        if let Some(regs) = ds.get_mut("registrations").and_then(Value::as_array_mut) {
            regs.retain(|r| keep_kid(r));
            for r in regs.iter_mut() {
                if let Some(o) = r.as_object_mut() {
                    o.insert("charges".into(), json!([]));
                }
            }
        }
        if let Some(mk) = ds.get_mut("makeups").and_then(Value::as_array_mut) {
            mk.retain(|m| m.get("forKids").and_then(Value::as_array).is_some_and(|a| a.iter().any(|x| x == child)));
            for m in mk.iter_mut() {
                if let Some(o) = m.as_object_mut() {
                    o.insert("forKids".into(), json!([child]));
                }
            }
        }
        ds.insert("viewer".into(), json!({ "kind": "child", "child_id": child }));
    }
    if let Some(stt) = v.get_mut("state").and_then(Value::as_object_mut) {
        if let Some(ex) = stt.get_mut("excused").and_then(Value::as_array_mut) {
            ex.retain(|e| e.as_str().is_some_and(|x| x.contains(child)));
        }
        for k in ["credits", "booked"] {
            if let Some(m) = stt.get_mut(k).and_then(Value::as_object_mut) {
                let keys: Vec<String> = m.keys().filter(|key| !key.contains(child)).cloned().collect();
                for key in keys {
                    m.remove(&key);
                }
            }
        }
    }
    v
}

/// Omluva z účtu dítěte jde za rodiče (zápis, náhrady i seznam omluv jsou na rodiči).
pub async fn parent_for(db: &PgPool, actor: &str, child: &str) -> String {
    sqlx::query_scalar::<_, String>("select customer_id from act_child where id = $1 and account_customer_id = $2 and deleted_at is null")
        .bind(child)
        .bind(actor)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| actor.to_string())
}

#[allow(dead_code)]
fn _unused(_: Map<String, Value>) {}

/// Účet dítěte smí jen číst a z akcí jen omluvu, náhradu a akci (za rodiče). Vše ostatní
/// (děti, přihlášky, platby, pojišťovny, nastavení, pozvánky) je jen pro rodiče.
pub async fn child_guard(State(st): St, req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let path = req.uri().path();
    let read = req.method() == axum::http::Method::GET;
    let allowed = path.starts_with("/store/activities/excuses")
        || path.starts_with("/store/activities/makeups")
        || (path.starts_with("/store/activities/events/") && path.contains("/join"));
    if !read && !allowed {
        if let Some(a) = req.extensions().get::<AuthContext>() {
            let actor = a.actor_id().to_string();
            let is_child: bool = sqlx::query_scalar("select exists(select 1 from act_child where account_customer_id = $1 and deleted_at is null)")
                .bind(&actor)
                .fetch_one(super::act_db(&st))
                .await
                .unwrap_or(false);
            if is_child {
                return err(ApiError::Json(
                    StatusCode::FORBIDDEN,
                    json!({ "type": "forbidden", "message": "Tohle může jen rodič. Z vlastního účtu jde omluvit trénink, zapsat náhradu nebo akci." }),
                ));
            }
        }
    }
    next.run(req).await
}

/// Jednorázový trénink („Jen jednou“): ověřené hodnoty pro `POST sessions`.
pub(crate) struct OneOff {
    pub group_id: String,
    pub on_date: NaiveDate,
    pub from: NaiveTime,
    pub to: NaiveTime,
    pub venue: Option<String>,
    pub coach: Option<String>,
    pub note: Option<String>,
}

pub(crate) async fn one_off(db: &PgPool, b: &Map<String, Value>) -> Result<OneOff, ApiError> {
    let group_id = s(b.get("group_id")).filter(|v| !v.is_empty()).ok_or_else(|| invalid("Vyberte skupinu."))?;
    let (season_from, season_to) = group_season(db, &group_id).await?;
    let on_date = parse_date(&s(b.get("on_date")).unwrap_or_default(), "Datum")?;
    let from = parse_time(&s(b.get("from")).unwrap_or_default(), "Od")?;
    let to = parse_time(&s(b.get("to")).unwrap_or_default(), "Do")?;
    if to <= from {
        return Err(invalid("Konec tréninku musí být po jeho začátku."));
    }
    if on_date < super::today() {
        return Err(invalid("Trénink nejde založit do minulosti."));
    }
    if on_date < season_from || on_date > season_to {
        return Err(invalid(format!("Datum musí být v sezóně ({} – {}).", season_from.format("%-d. %-m. %Y"), season_to.format("%-d. %-m. %Y"))));
    }
    let txt = |k: &str| s(b.get(k)).filter(|v| !v.is_empty());
    let coach = txt("coach_id");
    if let Some(c) = &coach {
        staff_ok(db, c).await?;
        link_coach(db, &group_id, c).await?;
    }
    Ok(OneOff { group_id, on_date, from, to, venue: txt("venue"), coach, note: txt("note") })
}
