//! Tréninky kroužků: generování ze slotů skupiny, docházka, checklist, uzavření (telefon trenéra).
//! Spec §3.2 „Tréninky, docházka, checklist“ a §7 (generování tréninků).

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    response::Response,
    routing::{get, post, put},
    Extension, Router,
};
use chrono::{Datelike, NaiveDate};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use super::{admin::may_group, audit, body_obj, db_err, err, ok, rows, ActCtx};
use crate::{error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;
type Q = Query<std::collections::HashMap<String, String>>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/sessions", get(list_sessions).post(create_session))
        .route("/admin/activities/sessions/{id}", get(session_detail))
        .route("/admin/activities/sessions/{id}/attendance", put(put_attendance))
        .route("/admin/activities/sessions/{id}/checklist", put(put_checklist))
        .route("/admin/activities/sessions/{id}/close", post(close_session))
        .route("/admin/activities/sessions/{id}/cancel", post(cancel_session))
        .route("/admin/activities/groups/{id}/attendance", get(attendance_grid))
}

// ── generování ───────────────────────────────────────────────────────────────

/// Checklist nového tréninku: vlastní skupiny, jinak výchozí šablona spolku.
async fn checklist_template(db: &PgPool, group_id: &str) -> Result<Value, ApiError> {
    let tpl: Option<Value> = sqlx::query_scalar(
        "select coalesce(g.checklist, (select checklist_template from act_settings where id = 'fom'), '[]'::jsonb) from act_group g where g.id = $1",
    )
    .bind(group_id)
    .fetch_optional(db)
    .await
    .map_err(db_err)?;
    let items: Vec<Value> = tpl
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .map(|i| json!({ "id": i.get("id").cloned().unwrap_or(Value::Null), "label": i.get("label").cloned().unwrap_or(Value::Null), "done": false, "by": null, "at": null }))
        .collect();
    Ok(Value::Array(items))
}

/// Doplní chybějící tréninky skupiny podle slotů v rozsahu sezóny (od prvního tréninku).
/// Existující tréninky nemění; na dny volna vzniknou jako zrušené. Vrátí počet nových.
pub async fn generate_for_group(db: &PgPool, group_id: &str) -> Result<usize, ApiError> {
    let g = sqlx::query(
        "select g.id, g.season_id, coalesce(s.lessons_start_on, s.starts_on) as from_on, s.ends_on
           from act_group g join act_season s on s.id = g.season_id where g.id = $1 and g.deleted_at is null and g.state <> 'archived'",
    )
    .bind(group_id)
    .fetch_optional(db)
    .await
    .map_err(db_err)?;
    let Some(g) = g else { return Ok(0) };
    let season_id: String = g.get("season_id");
    let (from, to): (NaiveDate, NaiveDate) = (g.get("from_on"), g.get("ends_on"));
    // Jen od dneška: minulé tréninky bez docházky nemají smysl (spuštění uprostřed sezóny).
    let from = from.max(super::today());
    // Řady (0008): slot platí jen v rozsahu valid_from–valid_to; smazané tréninky (act_session_skip)
    // se nevracejí; místo a trenér řady se propíšou do tréninku.
    let slots = sqlx::query(
        "select id, weekday, starts_time, ends_time, series_id, valid_from, valid_to, venue, coach_staff_id from act_group_slot where group_id = $1",
    )
    .bind(group_id)
    .fetch_all(db)
    .await
    .map_err(db_err)?;
    if slots.is_empty() {
        return Ok(0);
    }
    // Klíč je řada (u slotu bez řady slot): po změně řady „tento a další“ vzniknou nové sloty, ale
    // smazaný den ani ponechaný trénink (upravený, s docházkou) se nesmí zdvojit.
    let skips: std::collections::HashSet<(String, NaiveDate)> = sqlx::query(
        "select coalesce(k.series_id, sl.series_id, k.slot_id) as k, k.on_date from act_session_skip k left join act_group_slot sl on sl.id = k.slot_id
          where sl.group_id = $1 or k.series_id in (select series_id from act_group_slot where group_id = $1)
         union
         select coalesce(se.series_id, se.slot_id), se.on_date from act_session se where se.group_id = $1 and se.slot_id is not null and se.on_date >= current_date",
    )
    .bind(group_id)
    .fetch_all(db)
    .await
    .map_err(db_err)?
    .iter()
    .map(|r| (r.get::<String, _>("k"), r.get::<NaiveDate, _>("on_date")))
    .collect();
    let closures = sqlx::query("select from_on, to_on, label from act_closure where (season_id = $1 or season_id is null) and (group_id is null or group_id = $2)")
        .bind(&season_id)
        .bind(group_id)
        .fetch_all(db)
        .await
        .map_err(db_err)?;
    let checklist = checklist_template(db, group_id).await?;
    let mut created = 0;
    let mut d = from;
    while d <= to {
        let wd = d.weekday().number_from_monday() as i16;
        for sl in slots.iter().filter(|sl| sl.get::<i16, _>("weekday") == wd) {
            let (vf, vt): (Option<NaiveDate>, Option<NaiveDate>) = (sl.get("valid_from"), sl.get("valid_to"));
            let key = sl.get::<Option<String>, _>("series_id").unwrap_or_else(|| sl.get::<String, _>("id"));
            if vf.is_some_and(|v| d < v) || vt.is_some_and(|v| d > v) || skips.contains(&(key, d)) {
                continue;
            }
            let closed = closures.iter().find(|c| c.get::<NaiveDate, _>("from_on") <= d && d <= c.get::<NaiveDate, _>("to_on"));
            let (state, reason): (&str, Option<String>) = match closed {
                Some(c) => ("cancelled", Some(c.get::<String, _>("label"))),
                None => ("scheduled", None),
            };
            let r = sqlx::query(
                "insert into act_session (id, group_id, slot_id, on_date, starts_time, ends_time, state, cancel_reason, checklist, series_id, venue, coach_staff_id)
                 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (group_id, slot_id, on_date) do nothing",
            )
            .bind(ids::entity_id("ases"))
            .bind(group_id)
            .bind(sl.get::<String, _>("id"))
            .bind(d)
            .bind(sl.get::<chrono::NaiveTime, _>("starts_time"))
            .bind(sl.get::<chrono::NaiveTime, _>("ends_time"))
            .bind(state)
            .bind(reason)
            .bind(&checklist)
            .bind(sl.get::<Option<String>, _>("series_id"))
            .bind(sl.get::<Option<String>, _>("venue"))
            .bind(sl.get::<Option<String>, _>("coach_staff_id"))
            .execute(db)
            .await
            .map_err(db_err)?;
            created += r.rows_affected() as usize;
        }
        d = match d.succ_opt() {
            Some(n) => n,
            None => break,
        };
    }
    Ok(created)
}

pub async fn generate_all(db: &PgPool) -> Result<usize, ApiError> {
    let groups: Vec<String> = sqlx::query_scalar(
        "select g.id from act_group g join act_season s on s.id = g.season_id where g.deleted_at is null and g.state in ('open','closed') and s.ends_on >= current_date",
    )
    .fetch_all(db)
    .await
    .map_err(db_err)?;
    let mut n = 0;
    for g in groups {
        n += generate_for_group(db, &g).await?;
    }
    Ok(n)
}

pub async fn regenerate_season(db: &PgPool, season_id: &str) -> Result<usize, ApiError> {
    let groups: Vec<String> = sqlx::query_scalar("select id from act_group where season_id = $1 and deleted_at is null").bind(season_id).fetch_all(db).await.map_err(db_err)?;
    let mut n = 0;
    for g in groups {
        n += generate_for_group(db, &g).await?;
    }
    Ok(n)
}

/// Volna → naplánované tréninky v nich zrušit (budoucí, neuzavřené).
pub async fn apply_closures(db: &PgPool) -> Result<u64, ApiError> {
    let r = sqlx::query(
        "update act_session se set state = 'cancelled', cancel_reason = c.label, updated_at = now()
           from act_closure c, act_group g
          where g.id = se.group_id and se.state = 'scheduled' and se.on_date >= current_date
            and se.on_date between c.from_on and c.to_on
            and (c.group_id is null or c.group_id = se.group_id)
            and (c.season_id is null or c.season_id = g.season_id)",
    )
    .execute(db)
    .await
    .map_err(db_err)?;
    Ok(r.rows_affected())
}

// ── děti ve skupině / na tréninku ────────────────────────────────────────────

/// `ChildRow` (§3.2) dětí s potvrzenou přihláškou do skupiny.
pub async fn child_rows_for_group(db: &PgPool, shop: &PgPool, group_id: &str, _manager: bool) -> Result<Vec<Value>, ApiError> {
    let rs = sqlx::query(
        r#"select ch.id, ch.first_name || ' ' || ch.last_name as name, ch.first_name as first, ch.last_name as last,
                  ch.birth_date::text as born, date_part('year', age(ch.birth_date))::int as age,
                  r.customer_id,
                  ch.contacts, ch.health_note as health, ch.insurer_code as insurer, ch.level,
                  json_build_object('photo', ch.consent_photo, 'alone', ch.consent_alone, 'share', ch.consent_share) as consents,
                  exists(select 1 from act_charge c where c.registration_id = r.id and c.state = 'open' and c.due_on < current_date) as unpaid,
                  r.id as registration_id, r.slot_ids,
                  (select case when count(*) = 0 then null else round(100.0 * count(*) filter (where a.status = 'present') / count(*)) end
                     from act_attendance a join act_session se on se.id = a.session_id where se.group_id = r.group_id and a.child_id = ch.id) as attendance_pct
             from act_registration r join act_child ch on ch.id = r.child_id
            where r.group_id = $1 and r.state = 'confirmed' and r.deleted_at is null and ch.deleted_at is null
            order by ch.last_name, ch.first_name"#,
    )
    .bind(group_id)
    .fetch_all(db)
    .await
    .map_err(db_err)?;
    let mut out = rows(rs);
    let ids: Vec<String> = out.iter().filter_map(|v| v.get("customer_id").and_then(Value::as_str).map(String::from)).collect();
    let ps = super::parents(shop, &ids).await?;
    for v in out.iter_mut() {
        let p = v.get("customer_id").and_then(Value::as_str).and_then(|c| ps.get(c)).cloned().unwrap_or(json!({ "name": null, "email": null, "phone": null }));
        v["parent"] = p;
    }
    Ok(out)
}

// ── seznam a detail tréninku ─────────────────────────────────────────────────

pub(crate) const SESSION_ROW_SQL: &str = r#"
select se.id, se.group_id, g.name as "group", se.on_date::text as date,
       to_char(se.starts_time, 'HH24:MI') as "from", to_char(se.ends_time, 'HH24:MI') as "to",
       coalesce(nullif(se.venue, ''), g.venue_short) as place, se.state, se.cancel_reason,
       coalesce(nullif(se.note, ''), (select nullif(sl.note, '') from act_group_slot sl where sl.id = se.slot_id)) as note, (se.closed_at is not null) as closed, se.closed_at, se.closed_by,
       se.series_id, se.overridden, g.color, g.club_id, (select c.title from act_club c where c.id = g.club_id) as club, coalesce(se.coach_staff_id,
                (select st.id from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = se.group_id order by st.name limit 1)) as coach_id,
       coalesce((select st.name from act_staff st where st.id = se.coach_staff_id),
                (select st.name from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = se.group_id order by st.name limit 1)) as coach,
       (select count(*) from act_registration r where r.group_id = se.group_id and r.state = 'confirmed' and r.deleted_at is null
          and (se.slot_id is null or se.slot_id = any(r.slot_ids))) as expected,
       (select count(*) from act_attendance a where a.session_id = se.id and a.status = 'present') as present,
       (select count(*) from act_attendance a where a.session_id = se.id and a.status = 'absent') as absent,
       (select count(*) from act_attendance a where a.session_id = se.id and a.status = 'excused') as excused,
       (select count(*) from jsonb_array_elements(se.checklist) i where (i->>'done')::boolean) as checklist_done,
       jsonb_array_length(se.checklist) as checklist_total
  from act_session se join act_group g on g.id = se.group_id
 where g.deleted_at is null"#;

async fn list_sessions(State(s): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    let mut sql = SESSION_ROW_SQL.to_string();
    let mut binds: Vec<String> = Vec::new();
    let push = |cond: &str, v: String, binds: &mut Vec<String>, sql: &mut String| {
        binds.push(v);
        sql.push_str(&cond.replace("$N", &format!("${}", binds.len())));
    };
    if let Some(v) = q.get("from").filter(|v| !v.is_empty()) { push(" and se.on_date >= $N::date", v.clone(), &mut binds, &mut sql); }
    if let Some(v) = q.get("to").filter(|v| !v.is_empty()) { push(" and se.on_date <= $N::date", v.clone(), &mut binds, &mut sql); }
    if let Some(v) = q.get("group_id").filter(|v| !v.is_empty()) { push(" and se.group_id = $N", v.clone(), &mut binds, &mut sql); }
    let mine = q.get("mine").is_some_and(|v| v == "1" || v == "true");
    if !ctx.manager || mine {
        if let Some(sid) = ctx.staff_id.clone() {
            push(" and exists(select 1 from act_group_staff gs where gs.group_id = se.group_id and gs.staff_id = $N)", sid, &mut binds, &mut sql);
        }
    }
    sql.push_str(" order by se.on_date, se.starts_time");
    let mut qq = sqlx::query(&sql);
    for b in &binds { qq = qq.bind(b); }
    match qq.fetch_all(super::act_db(&s)).await {
        Ok(r) => { let n = r.len() as i64; super::list(rows(r), n) }
        Err(e) => err(db_err(e)),
    }
}

async fn session_group(db: &PgPool, id: &str) -> Result<String, ApiError> {
    sqlx::query_scalar("select group_id from act_session where id = $1")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Trénink {id} nenalezen.")))
}

pub async fn session_json(db: &PgPool, id: &str) -> Result<Value, ApiError> {
    let row = sqlx::query(&format!("{SESSION_ROW_SQL} and se.id = $1")).bind(id).fetch_optional(db).await.map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Trénink {id} nenalezen.")))?;
    let mut session = crate::db::row_json(&row);
    // Stejný tvar jako položka kalendáře: `venue` (místo tréninku, jinak skupiny) a `coach: {id, name}`.
    let venue = session.get("place").cloned().unwrap_or(Value::Null);
    session.insert("venue".into(), venue);
    let coach = match session.get("coach").filter(|c| !c.is_null()) {
        Some(name) => json!({ "id": session.get("coach_id").cloned().unwrap_or(Value::Null), "name": name }),
        None => Value::Null,
    };
    session.insert("coach".into(), coach);
    let session = Value::Object(session);
    let children = sqlx::query(
        r#"select ch.id as child_id, ch.first_name || ' ' || ch.last_name as name, date_part('year', age(ch.birth_date))::int as age,
                  case when a.status = 'excused' and a.parent_excuse = 'excused_late' then 'excused_late' else a.status end as status,
                  a.parent_excuse, (a.parent_excuse is not null) as excused_by_parent,
                  exists(select 1 from act_charge c where c.registration_id = r.id and c.state = 'open' and c.due_on < current_date) as unpaid,
                  (coalesce(ch.health_note, '') <> '') as health_flag, ch.health_note as health, ch.contacts,
                  json_build_object('photo', ch.consent_photo, 'alone', ch.consent_alone) as consents, 'regular' as role
             from act_session se
             join act_registration r on r.group_id = se.group_id and r.state = 'confirmed' and r.deleted_at is null
                  and (se.slot_id is null or se.slot_id = any(r.slot_ids))
             join act_child ch on ch.id = r.child_id and ch.deleted_at is null
             left join act_attendance a on a.session_id = se.id and a.child_id = ch.id
            where se.id = $1
            order by ch.last_name, ch.first_name"#,
    )
    .bind(id)
    .fetch_all(db)
    .await
    .map_err(db_err)?;
    let checklist: Value = sqlx::query_scalar("select checklist from act_session where id = $1").bind(id).fetch_one(db).await.map_err(db_err)?;
    let mut kids = rows(children);
    kids.extend(super::trials::guests(db, id).await?);
    // Jedno dítě = jeden řádek: pravidelné dítě vyhrává nad náhradou zapsanou dřív, než na trénink začalo chodit.
    let regular: std::collections::HashSet<String> = kids.iter().filter(|k| k["role"] == "regular").filter_map(|k| k["child_id"].as_str().map(str::to_string)).collect();
    kids.extend(super::extras::makeup_guests(db, id).await?.into_iter().filter(|k| !k["child_id"].as_str().is_some_and(|c| regular.contains(c))));
    Ok(json!({ "session": session, "children": kids, "checklist": checklist }))
}

async fn session_detail(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let g = session_group(super::act_db(&s), &id).await?;
        may_group(super::act_db(&s), &ctx, &g).await?;
        if !ctx.manager {
            audit(super::act_db(&s), &ctx, "health.read", "act_session", &id, json!({})).await;
        }
        session_json(super::act_db(&s), &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── docházka, checklist, uzavření, zrušení ───────────────────────────────────

async fn put_attendance(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let g = session_group(super::act_db(&s), &id).await?;
        may_group(super::act_db(&s), &ctx, &g).await?;
        let b = body_obj(&body)?;
        let marks = b.get("marks").and_then(Value::as_array).ok_or_else(|| ApiError::Invalid("Chybí marks: [{child_id, status}].".into()))?;
        let source = if ctx.manager { "admin" } else { "coach" };
        for m in marks {
            let child = m.get("child_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("mark: chybí child_id.".into()))?;
            if let Some(trial) = child.strip_prefix("trial:") {
                super::trials::mark_guest(super::act_db(&s), &id, trial, m.get("status").and_then(Value::as_str)).await?;
                continue;
            }
            match m.get("status") {
                // Bez značky: omluva rodiče (pokud je) se vrátí, jinak řádek zmizí.
                Some(Value::Null) => {
                    let db = super::act_db(&s);
                    sqlx::query("update act_attendance set status = 'excused', source = 'parent', recorded_at = coalesce(parent_excused_at, now()) where session_id = $1 and child_id = $2 and parent_excuse is not null")
                        .bind(&id).bind(child).execute(db).await.map_err(db_err)?;
                    sqlx::query("delete from act_attendance where session_id = $1 and child_id = $2 and parent_excuse is null").bind(&id).bind(child).execute(db).await.map_err(db_err)?;
                }
                // Značka trenéra omluvu rodiče (parent_excuse) nikdy nesmaže ani nezmění; „excused“ ji vrátí.
                // „excused_late“ = totéž (Studio posílá, co ukazuje); bez omluvy rodiče je to omluva trenérem.
                Some(Value::String(st)) if ["present", "absent", "excused", "excused_late"].contains(&st.as_str()) => {
                    let status = if st == "excused_late" { "excused" } else { st.as_str() };
                    sqlx::query(
                        "insert into act_attendance (session_id, child_id, status, source, recorded_by, recorded_at) values ($1, $2, $3, $4, $5, now())
                         on conflict (session_id, child_id) do update set status = excluded.status, source = excluded.source, recorded_by = excluded.recorded_by, recorded_at = now()",
                    )
                    .bind(&id).bind(child).bind(status).bind(source).bind(&ctx.actor)
                    .execute(super::act_db(&s)).await.map_err(db_err)?;
                }
                _ => return Err(ApiError::Invalid("Neznámý stav docházky (present, absent, excused, excused_late nebo null).".into())),
            }
        }
        audit(super::act_db(&s), &ctx, "attendance.put", "act_session", &id, json!({ "marks": marks.len() })).await;
        session_json(super::act_db(&s), &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn put_checklist(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let g = session_group(super::act_db(&s), &id).await?;
        may_group(super::act_db(&s), &ctx, &g).await?;
        let b = body_obj(&body)?;
        let mut list: Vec<Value> = sqlx::query_scalar::<_, Value>("select checklist from act_session where id = $1").bind(&id).fetch_one(super::act_db(&s)).await.map_err(db_err)?
            .as_array().cloned().unwrap_or_default();
        let now = chrono::Utc::now().to_rfc3339();
        if let Some(items) = b.get("items").and_then(Value::as_array) {
            for it in items {
                let Some(iid) = it.get("id") else { continue };
                let done = it.get("done").and_then(Value::as_bool).unwrap_or(false);
                if let Some(e) = list.iter_mut().find(|e| e.get("id") == Some(iid)) {
                    e["done"] = Value::Bool(done);
                    e["by"] = if done { Value::String(ctx.actor.clone()) } else { Value::Null };
                    e["at"] = if done { Value::String(now.clone()) } else { Value::Null };
                }
            }
        }
        let note = b.get("note").and_then(Value::as_str).map(String::from);
        sqlx::query("update act_session set checklist = $2, note = coalesce($3, note), updated_at = now() where id = $1")
            .bind(&id).bind(Value::Array(list)).bind(note).execute(super::act_db(&s)).await.map_err(db_err)?;
        audit(super::act_db(&s), &ctx, "checklist.put", "act_session", &id, json!({})).await;
        session_json(super::act_db(&s), &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn close_session(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let g = session_group(super::act_db(&s), &id).await?;
        may_group(super::act_db(&s), &ctx, &g).await?;
        // Očekávaní bez záznamu → nepřítomen.
        sqlx::query(
            "insert into act_attendance (session_id, child_id, status, source, recorded_by, recorded_at)
             select se.id, r.child_id, 'absent', $2, $3, now()
               from act_session se join act_registration r on r.group_id = se.group_id and r.state = 'confirmed' and r.deleted_at is null
                    and (se.slot_id is null or se.slot_id = any(r.slot_ids))
              where se.id = $1
             on conflict (session_id, child_id) do nothing",
        )
        .bind(&id).bind(if ctx.manager { "admin" } else { "coach" }).bind(&ctx.actor)
        .execute(super::act_db(&s)).await.map_err(db_err)?;
        super::extras::close_makeups(super::act_db(&s), &id, if ctx.manager { "admin" } else { "coach" }, &ctx.actor).await?;
        sqlx::query("update act_trial set state = 'no_show', updated_at = now() where session_id = $1 and state = 'confirmed'")
            .bind(&id).execute(super::act_db(&s)).await.map_err(db_err)?;
        sqlx::query("update act_session set state = 'held', closed_at = coalesce(closed_at, now()), closed_by = coalesce(closed_by, $2), updated_at = now() where id = $1")
            .bind(&id).bind(ctx.staff_id.clone().unwrap_or_else(|| ctx.actor.clone())).execute(super::act_db(&s)).await.map_err(db_err)?;
        audit(super::act_db(&s), &ctx, "session.close", "act_session", &id, json!({})).await;
        session_json(super::act_db(&s), &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn cancel_session(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let g = session_group(super::act_db(&s), &id).await?;
        may_group(super::act_db(&s), &ctx, &g).await?;
        let b = body_obj(&body)?;
        let reason = b.get("reason").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if reason.is_empty() {
            return Err(ApiError::Invalid("Napište důvod zrušení.".into()));
        }
        sqlx::query("update act_session set state = 'cancelled', cancel_reason = $2, updated_at = now() where id = $1 and state <> 'held'")
            .bind(&id).bind(&reason).execute(super::act_db(&s)).await.map_err(db_err)?;
        if b.get("notify") != Some(&Value::Bool(false)) {
            super::notify::session_cancelled(&s, &id, &reason).await;
        }
        audit(super::act_db(&s), &ctx, "session.cancel", "act_session", &id, json!({ "reason": reason })).await;
        session_json(super::act_db(&s), &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn create_session(State(s): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let db = super::act_db(&s);
        // „Jen jednou“: ověření s českými chybami (skupina, sezóna, čas, trenér) v series.rs.
        let o = super::series::one_off(db, &b).await?;
        let id = ids::entity_id("ases");
        let checklist = checklist_template(db, &o.group_id).await?;
        sqlx::query(
            "insert into act_session (id, group_id, slot_id, on_date, starts_time, ends_time, checklist, venue, coach_staff_id, note)
             values ($1, $2, null, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(&id).bind(&o.group_id).bind(o.on_date).bind(o.from).bind(o.to).bind(checklist).bind(&o.venue).bind(&o.coach).bind(&o.note)
        .execute(db).await.map_err(db_err)?;
        audit(super::act_db(&s), &ctx, "create", "act_session", &id, Value::Object(b.clone())).await;
        session_json(super::act_db(&s), &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── mřížka docházky skupiny ──────────────────────────────────────────────────

/// Období `h1`, `h2`, `year`, `month` (s `month=YYYY-MM`) z aktuální sezóny skupiny.
async fn period_range(db: &PgPool, group_id: &str, period: &str, month: Option<&str>) -> Result<(NaiveDate, NaiveDate), ApiError> {
    let s = sqlx::query("select s.* from act_season s join act_group g on g.season_id = s.id where g.id = $1").bind(group_id).fetch_optional(db).await.map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Skupina {group_id} nenalezena.")))?;
    let d = |k: &str| s.try_get::<Option<NaiveDate>, _>(k).ok().flatten();
    let (start, end) = (d("starts_on").unwrap_or_default(), d("ends_on").unwrap_or_default());
    Ok(match period {
        "h1" => (d("h1_starts_on").unwrap_or(start), d("h1_ends_on").unwrap_or(end)),
        "h2" => (d("h2_starts_on").unwrap_or(start), d("h2_ends_on").unwrap_or(end)),
        "month" => {
            let m = month.ok_or_else(|| ApiError::Invalid("Chybí month=YYYY-MM.".into()))?;
            let first = NaiveDate::parse_from_str(&format!("{m}-01"), "%Y-%m-%d").map_err(|_| ApiError::Invalid("month musí být YYYY-MM.".into()))?;
            let next = if first.month() == 12 { NaiveDate::from_ymd_opt(first.year() + 1, 1, 1) } else { NaiveDate::from_ymd_opt(first.year(), first.month() + 1, 1) }.unwrap_or(first);
            (first, next.pred_opt().unwrap_or(next))
        }
        _ => (start, end),
    })
}

pub async fn attendance_grid_json(db: &PgPool, group_id: &str, period: &str, month: Option<&str>) -> Result<Value, ApiError> {
    let (from, to) = period_range(db, group_id, period, month).await?;
    let sessions = sqlx::query("select id, on_date from act_session where group_id = $1 and on_date between $2 and $3 and state <> 'cancelled' order by on_date, starts_time")
        .bind(group_id).bind(from).bind(to).fetch_all(db).await.map_err(db_err)?;
    let ids_: Vec<String> = sessions.iter().map(|r| r.get::<String, _>("id")).collect();
    let dates: Vec<String> = sessions.iter().map(|r| r.get::<NaiveDate, _>("on_date").to_string()).collect();
    let kids = sqlx::query(
        "select distinct ch.id, ch.first_name || ' ' || ch.last_name as name, ch.last_name, ch.first_name
           from act_registration r join act_child ch on ch.id = r.child_id
          where r.group_id = $1 and r.state in ('confirmed','ended') and r.deleted_at is null order by ch.last_name, ch.first_name",
    )
    .bind(group_id).fetch_all(db).await.map_err(db_err)?;
    let marks = sqlx::query("select session_id, child_id, status from act_attendance where session_id = any($1)").bind(&ids_).fetch_all(db).await.map_err(db_err)?;
    let rows_: Vec<Value> = kids
        .iter()
        .map(|k| {
            let cid: String = k.get("id");
            let m: Vec<Value> = ids_
                .iter()
                .map(|sid| {
                    marks.iter().find(|r| r.get::<String, _>("session_id") == *sid && r.get::<String, _>("child_id") == cid)
                        .map(|r| Value::String(r.get::<String, _>("status"))).unwrap_or(Value::Null)
                })
                .collect();
            json!({ "child_id": cid, "name": k.get::<String, _>("name"), "marks": m })
        })
        .collect();
    Ok(json!({ "from": from.to_string(), "to": to.to_string(), "dates": dates, "session_ids": ids_, "rows": rows_ }))
}

async fn attendance_grid(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, Query(q): Q) -> Response {
    let r: Result<Value, ApiError> = async {
        may_group(super::act_db(&s), &ctx, &id).await?;
        attendance_grid_json(super::act_db(&s), &id, q.get("period").map(String::as_str).unwrap_or("year"), q.get("month").map(String::as_str)).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}
