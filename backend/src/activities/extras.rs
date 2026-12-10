//! Aktivity podle UI účtu a webu FOM (to, co se klientovi líbilo):
//! - **akce** (jamy, výlety…): nabídka „Komunita“, přihlášení dítěte z účtu, fotky z akce,
//! - **náhrady**: včas omluvený trénink = kredit, kredit se zapíše na jiný trénink (host u trenéra),
//! - **nahrané dokumenty** (posudek k táboru, formulář pojišťovny) do soukromého úložiště,
//! - **výpis plateb za rok** (PDF), **export dat účtu** (JSON), **kalendář** (.ics),
//! - **potvrzení pro pojišťovnu e-mailem**, **faktura pro zaměstnavatele** (FKSP, benefity),
//! - **informace pro rodiče k táboru** (PDF, e-mail před začátkem).
//! Studio: CRUD akcí s přihlášenými, přehled náhrad.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use base64::Engine;
use chrono::{Datelike, Duration, NaiveDate};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use super::{audit, body_obj, db_err, err, json_query, list, num, ok, today, ActCtx};
use crate::{auth::context::AuthContext, error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;
type Q = Query<std::collections::HashMap<String, String>>;

/// Routy rodiče (pod vrstvou přihlášení a publishable key v `store.rs`).
pub fn store_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/store/activities/makeups", post(makeup_book))
        .route("/store/activities/makeups/{session_id}/{child_id}", delete(makeup_unbook))
        .route("/store/activities/events/{id}/join", post(event_join))
        .route("/store/activities/events/{id}/join/{child_id}", delete(event_leave))
        .route("/store/activities/uploads", post(upload).layer(DefaultBodyLimit::max(16 * 1024 * 1024)))
        .route("/store/activities/statements/{year}", get(statement))
        .route("/store/activities/export", get(export_account))
        .route("/store/activities/calendar/{id}", get(calendar))
        .route("/store/activities/insurance-requests/{no}/email", post(insurance_email))
        .route("/store/activities/charges/{no}/invoice", get(employer_invoice))
        .route("/store/activities/registrations/{id}/info", get(camp_info))
}

pub fn admin_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/events", get(admin_events).post(admin_event_create))
        .route("/admin/activities/events/{id}", get(admin_event).patch(admin_event_update).delete(admin_event_delete))
        .route("/admin/activities/makeups", get(admin_makeups))
}

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.clone(), Value::Null => String::new(), o => o.to_string() }
}

fn me(a: &AuthContext) -> String {
    a.actor_id().to_string()
}

fn conflict(msg: impl Into<String>) -> ApiError {
    ApiError::Json(StatusCode::CONFLICT, json!({ "type": "conflict", "message": msg.into() }))
}

async fn own_child(db: &PgPool, customer: &str, id: &str) -> Result<(), ApiError> {
    let ok_: bool = sqlx::query_scalar("select exists(select 1 from act_child where id = $1 and customer_id = $2 and deleted_at is null)")
        .bind(id).bind(customer).fetch_one(db).await.map_err(db_err)?;
    if ok_ { Ok(()) } else { Err(ApiError::NotFound(format!("Dítě {id} nenalezeno."))) }
}

// ══ náhrady ══════════════════════════════════════════════════════════════════

/// Omluva rodiče (`store::excuse`): omluva aspoň `makeup_hours_before` hodin předem dá kredit na náhradu.
pub async fn credit_on_excuse(db: &PgPool, customer: &str, child: &str, session_id: &str) -> Result<(), ApiError> {
    sqlx::query(
        "insert into act_makeup_credit (id, child_id, customer_id, source_session_id, expires_on)
         select $1, $2, $3, se.id, current_date + coalesce((select makeup_valid_days from act_settings where id = 'fom'), 90)
           from act_session se
          where se.id = $4 and (se.on_date + se.starts_time) - (coalesce((select makeup_hours_before from act_settings where id = 'fom'), 2) * interval '1 hour')
                > (now() at time zone 'Europe/Prague')
         on conflict do nothing",
    )
    .bind(ids::entity_id("amkp")).bind(child).bind(customer).bind(session_id)
    .execute(db).await.map_err(db_err)?;
    Ok(())
}

/// Zrušená omluva: kredit z ní propadne (i zapsaná náhrada).
pub async fn revoke_on_unexcuse(db: &PgPool, child: &str, session_id: &str) -> Result<(), ApiError> {
    sqlx::query("update act_makeup_credit set state = 'revoked', booked_session_id = null, updated_at = now() where child_id = $1 and source_session_id = $2 and state in ('available','booked')")
        .bind(child).bind(session_id).execute(db).await.map_err(db_err)?;
    Ok(())
}

/// Náhrady pro účet: volné tréninky (3 týdny), kredity a zapsané náhrady.
pub async fn makeup_state(db: &PgPool, customer: &str) -> Result<(Vec<Value>, Value, Value), ApiError> {
    sqlx::query("update act_makeup_credit set state = 'expired', updated_at = now() where customer_id = $1 and state = 'available' and expires_on < current_date")
        .bind(customer).execute(db).await.map_err(db_err)?;
    let kids = json_query(
        db,
        "select ch.id, date_part('year', age(ch.birth_date))::int as age,
                coalesce((select json_agg(json_build_object('group_id', r.group_id, 'slot_ids', r.slot_ids)) from act_registration r
                   where r.child_id = ch.id and r.kind = 'club' and r.state = 'confirmed' and r.deleted_at is null), '[]') as regs
           from act_child ch where ch.customer_id = $1 and ch.deleted_at is null",
        &[customer.to_string()],
    )
    .await?;
    let sessions = json_query(
        db,
        "select se.id, se.group_id, se.slot_id, se.on_date::text as date, to_char(se.starts_time, 'HH24:MI') as \"from\", to_char(se.ends_time, 'HH24:MI') as \"to\",
                g.name as title, g.venue_short as place, g.age_min, g.age_max,
                coalesce(g.capacity, 0) as capacity,
                (select count(*) from act_registration r where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null and (se.slot_id is null or se.slot_id = any(r.slot_ids))) as regulars,
                (select count(*) from act_makeup_credit m where m.booked_session_id = se.id and m.state = 'booked') as makeups,
                (select count(*) from act_trial t where t.session_id = se.id and t.state in ('requested','confirmed')) as trials,
                coalesce((select makeup_guests from act_settings where id = 'fom'), 4) as guests
           from act_session se join act_group g on g.id = se.group_id join act_season s on s.id = g.season_id
           join act_club c on c.id = g.club_id
          where s.current and se.state = 'scheduled' and g.deleted_at is null and c.key = 'krouzky'
            and (se.on_date + se.starts_time) > (now() at time zone 'Europe/Prague') and se.on_date <= current_date + 21
          order by se.on_date, se.starts_time",
        &[],
    )
    .await?;
    let mut slots = Vec::new();
    for se in &sessions {
        let cap = num(&se["capacity"]);
        let taken = num(&se["makeups"]) + num(&se["trials"]);
        let free = if cap > 0 { (cap - num(&se["regulars"]) - taken).min(num(&se["guests"]) - taken) } else { num(&se["guests"]) - taken };
        let for_kids: Vec<Value> = kids
            .iter()
            .filter(|k| {
                let regs = k["regs"].as_array().cloned().unwrap_or_default();
                if regs.is_empty() {
                    return false; // náhrada jen pro děti, které do kroužku chodí
                }
                let regular = regs.iter().any(|r| r["group_id"] == se["group_id"] && (se["slot_id"].is_null() || r["slot_ids"].as_array().is_some_and(|a| a.contains(&se["slot_id"]))));
                let age = num(&k["age"]);
                let fits = (se["age_min"].is_null() || age >= num(&se["age_min"])) && (se["age_max"].is_null() || age <= num(&se["age_max"]));
                !regular && fits
            })
            .map(|k| k["id"].clone())
            .collect();
        if for_kids.is_empty() {
            continue;
        }
        slots.push(json!({ "id": se["id"], "date": se["date"], "from": se["from"], "to": se["to"], "title": se["title"], "place": se["place"], "forKids": for_kids, "free": free.max(0) }));
    }
    let credits = json_query(db, "select child_id, count(*) as n from act_makeup_credit where customer_id = $1 and state = 'available' group by child_id", &[customer.to_string()]).await?;
    let mut cm = serde_json::Map::new();
    for c in credits {
        cm.insert(s(&c["child_id"]), json!(num(&c["n"])));
    }
    let booked = json_query(
        db,
        "select m.booked_session_id, m.child_id from act_makeup_credit m join act_session se on se.id = m.booked_session_id
          where m.customer_id = $1 and m.state = 'booked' and se.on_date >= current_date",
        &[customer.to_string()],
    )
    .await?;
    let mut bm = serde_json::Map::new();
    for b in booked {
        bm.insert(s(&b["booked_session_id"]), b["child_id"].clone());
        // Zapsaná náhrada patří i do nabídky (aby ji šlo v účtu zrušit), i když už je plno.
        if !slots.iter().any(|x| x["id"] == b["booked_session_id"]) {
            if let Some(se) = sessions.iter().find(|x| x["id"] == b["booked_session_id"]) {
                slots.push(json!({ "id": se["id"], "date": se["date"], "from": se["from"], "to": se["to"], "title": se["title"], "place": se["place"], "forKids": [b["child_id"]], "free": 1 }));
            }
        }
    }
    Ok((slots, Value::Object(cm), Value::Object(bm)))
}

async fn makeup_book(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let b = body_obj(&body)?;
        let sid = b.get("session_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte trénink.".into()))?.to_string();
        let child = b.get("child_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte dítě.".into()))?.to_string();
        let cust = super::series::parent_for(db, &cust, &child).await;
        own_child(db, &cust, &child).await?;
        let (slots, _, _) = makeup_state(db, &cust).await?;
        if regular_on(db, &child, &sid).await? {
            return Err(conflict("Na tenhle trénink už dítě chodí."));
        }
        let slot = slots.iter().find(|x| x["id"] == sid.as_str()).ok_or_else(|| conflict("Na tenhle trénink náhradu zapsat nejde."))?;
        if !slot["forKids"].as_array().is_some_and(|k| k.iter().any(|x| x == child.as_str())) {
            return Err(conflict("Na tenhle trénink se dítě věkem nehodí."));
        }
        if num(&slot["free"]) <= 0 {
            return Err(conflict("Na tréninku už není volné místo."));
        }
        let n = sqlx::query(
            "update act_makeup_credit set state = 'booked', booked_session_id = $3, updated_at = now()
              where id = (select id from act_makeup_credit where customer_id = $1 and child_id = $2 and state = 'available' order by expires_on limit 1)",
        )
        .bind(&cust).bind(&child).bind(&sid).execute(db).await.map_err(db_err)?;
        if n.rows_affected() == 0 {
            return Err(conflict("Dítě nemá volnou náhradu — náhrada vzniká omluvou tréninku včas předem."));
        }
        let (_, credits, booked) = makeup_state(db, &cust).await?;
        Ok(json!({ "credits": credits, "booked": booked }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn makeup_unbook(State(st): St, Extension(a): Extension<AuthContext>, Path((sid, child)): Path<(String, String)>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let cust = super::series::parent_for(db, &cust, &child).await;
        own_child(db, &cust, &child).await?;
        sqlx::query(
            "update act_makeup_credit m set state = 'available', booked_session_id = null, updated_at = now()
               from act_session se
              where se.id = m.booked_session_id and m.customer_id = $1 and m.child_id = $2 and m.booked_session_id = $3 and m.state = 'booked'
                and (se.on_date + se.starts_time) > (now() at time zone 'Europe/Prague')",
        )
        .bind(&cust).bind(&child).bind(&sid).execute(db).await.map_err(db_err)?;
        let (_, credits, booked) = makeup_state(db, &cust).await?;
        Ok(json!({ "credits": credits, "booked": booked }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// Děti na náhradě v detailu tréninku (host, `makeup: true`), značky docházky jako u ostatních.
/// Chodí dítě na tenhle trénink pravidelně (potvrzená přihláška do skupiny a den tréninku je mezi jeho dny)?
async fn regular_on(db: &PgPool, child: &str, session_id: &str) -> Result<bool, ApiError> {
    sqlx::query_scalar(
        "select exists(select 1 from act_session se join act_registration r on r.group_id = se.group_id and r.child_id = $1
                 and r.state = 'confirmed' and r.deleted_at is null and (se.slot_id is null or se.slot_id = any(r.slot_ids))
           where se.id = $2)",
    )
    .bind(child).bind(session_id).fetch_one(db).await.map_err(db_err)
}

/// Dítě začalo chodit na tréninky, na které mělo zapsanou náhradu (přidání do skupiny, změna dnů):
/// náhrada na budoucí takový trénink se vrátí jako volná — jinak by kredit propadl na tréninku, kam dítě chodí stejně.
pub async fn release_makeups_now_regular(db: &PgPool, child: &str) -> Result<u64, ApiError> {
    let n = sqlx::query(
        "update act_makeup_credit m set state = 'available', booked_session_id = null, updated_at = now()
           from act_session se
          where se.id = m.booked_session_id and m.child_id = $1 and m.state = 'booked'
            and (se.on_date + se.starts_time) > (now() at time zone 'Europe/Prague')
            and exists(select 1 from act_registration r where r.group_id = se.group_id and r.child_id = $1
                         and r.state = 'confirmed' and r.deleted_at is null and (se.slot_id is null or se.slot_id = any(r.slot_ids)))",
    )
    .bind(child).execute(db).await.map_err(db_err)?;
    Ok(n.rows_affected())
}

pub async fn makeup_guests(db: &PgPool, session_id: &str) -> Result<Vec<Value>, ApiError> {
    json_query(
        db,
        "select ch.id as child_id, ch.first_name || ' ' || ch.last_name as name, date_part('year', age(ch.birth_date))::int as age,
                a.status, null::text as parent_excuse, false as excused_by_parent, false as unpaid, (coalesce(ch.health_note, '') <> '') as health_flag, ch.health_note as health, ch.contacts,
                json_build_object('photo', ch.consent_photo, 'alone', ch.consent_alone) as consents, 'guest' as role, true as makeup,
                (select g.name from act_registration r join act_group g on g.id = r.group_id where r.child_id = ch.id and r.state = 'confirmed' limit 1) as home_group
           from act_makeup_credit m join act_child ch on ch.id = m.child_id
           left join act_attendance a on a.session_id = m.booked_session_id and a.child_id = ch.id
          where m.booked_session_id = $1 and m.state in ('booked','used')
          order by ch.last_name, ch.first_name",
        &[session_id.to_string()],
    )
    .await
}

/// Uzavření tréninku: náhradníci bez značky → nepřítomen, kredity → vybrané.
pub async fn close_makeups(db: &PgPool, session_id: &str, source: &str, actor: &str) -> Result<(), ApiError> {
    sqlx::query(
        "insert into act_attendance (session_id, child_id, status, source, recorded_by)
         select m.booked_session_id, m.child_id, 'absent', $2, $3 from act_makeup_credit m where m.booked_session_id = $1 and m.state = 'booked'
         on conflict (session_id, child_id) do nothing",
    )
    .bind(session_id).bind(source).bind(actor).execute(db).await.map_err(db_err)?;
    sqlx::query("update act_makeup_credit set state = 'used', updated_at = now() where booked_session_id = $1 and state = 'booked'")
        .bind(session_id).execute(db).await.map_err(db_err)?;
    Ok(())
}

async fn admin_makeups(State(st): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let (extra, b) = match q.get("state").filter(|v| !v.is_empty()) {
        Some(v) => (" where m.state = $1", vec![v.clone()]),
        None => ("", vec![]),
    };
    match json_query(
        super::act_db(&st),
        &format!(
            "select m.id, m.state, m.expires_on::text as expires_on, m.created_at, ch.first_name || ' ' || ch.last_name as child,
                    src.on_date::text as excused_on, gs.name as excused_group, bk.on_date::text as booked_on, gb.name as booked_group
               from act_makeup_credit m join act_child ch on ch.id = m.child_id
               join act_session src on src.id = m.source_session_id join act_group gs on gs.id = src.group_id
               left join act_session bk on bk.id = m.booked_session_id left join act_group gb on gb.id = bk.group_id{extra}
              order by m.created_at desc limit 500"
        ),
        &b,
    )
    .await
    {
        Ok(items) => { let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}

// ══ akce ═════════════════════════════════════════════════════════════════════

fn event_kind_cs(k: &str) -> &'static str {
    match k { "jam" => "jam", "trip" => "výlet", "show" => "vystoupení", "training" => "trénink", _ => "akce" }
}

/// Nabídka „Komunita“ (veřejné akce dopředu) ve tvaru termínů webu.
pub async fn offer_events(db: &PgPool) -> Result<Value, ApiError> {
    let rows = json_query(
        db,
        "select e.*, e.starts_on::text as s_on, coalesce(e.ends_on, e.starts_on)::text as e_on,
                (select count(*) from act_event_signup x where x.event_id = e.id and x.state = 'joined') as joined
           from act_event e where e.deleted_at is null and e.public and e.state = 'open' and coalesce(e.ends_on, e.starts_on) >= current_date
          order by e.starts_on",
        &[],
    )
    .await?;
    let mut months: Vec<(i32, u32)> = Vec::new();
    let terms: Vec<Value> = rows
        .iter()
        .map(|e| {
            if let Ok(d) = NaiveDate::parse_from_str(&s(&e["s_on"]), "%Y-%m-%d") {
                if !months.contains(&(d.year(), d.month())) {
                    months.push((d.year(), d.month()));
                }
            }
            json!({
                "id": e["id"], "name": e["title"], "short": if s(&e["short"]).is_empty() { "Akce".to_string() } else { s(&e["short"]) },
                "from": e["s_on"], "to": e["e_on"], "kind": event_kind_cs(&s(&e["kind"])), "age": e["age_label"], "place": e["place"], "price": e["price_text"],
                "free": if e["capacity"].is_null() { Value::Null } else { json!((num(&e["capacity"]) - num(&e["joined"])).max(0)) },
                "time": e["time_text"], "note": e["note"], "members_only": e["members_only"],
            })
        })
        .collect();
    const MONTHS: [&str; 12] = ["Leden", "Únor", "Březen", "Duben", "Květen", "Červen", "Červenec", "Srpen", "Září", "Říjen", "Listopad", "Prosinec"];
    Ok(json!({
        "kind": "dated", "title": "Nejbližší akce",
        "months": months.iter().map(|(y, m)| json!([y, m, format!("{} {y}", MONTHS[(*m as usize) - 1])])).collect::<Vec<_>>(),
        "terms": terms,
    }))
}

/// Akce v účtu: přihlášené i otevřené (60 dní dopředu) pro každé dítě, `id = ev:<akce>:<dítě>`.
pub async fn account_events(db: &PgPool, customer: &str) -> Result<(Vec<Value>, Vec<Value>), ApiError> {
    let rows = json_query(
        db,
        "select e.id, e.title, e.place, e.time_text, e.note, e.starts_on::text as s_on, e.ends_on::text as e_on, e.photos_url, e.capacity, e.members_only, e.state,
                ch.id as child_id, sg.state as signup,
                (select count(*) from act_event_signup x where x.event_id = e.id and x.state = 'joined') as joined,
                exists(select 1 from act_registration r join act_group g on g.id = r.group_id join act_season se on se.id = g.season_id
                        where r.child_id = ch.id and r.state = 'confirmed' and se.current) as member
           from act_event e cross join act_child ch
           left join act_event_signup sg on sg.event_id = e.id and sg.child_id = ch.id
          where ch.customer_id = $1 and ch.deleted_at is null and e.deleted_at is null and e.public and e.state in ('open','closed','finished')
            and ((e.starts_on between current_date and current_date + 60) or (sg.state = 'joined' and e.starts_on >= current_date - 60))
          order by e.starts_on, ch.birth_date",
        &[customer.to_string()],
    )
    .await?;
    let mut regs = Vec::new();
    let mut joined_ids = Vec::new();
    for e in rows {
        let joined = e["signup"] == "joined";
        if !joined && (e["state"] != "open" || (e["members_only"] == true && e["member"] != true)) {
            continue;
        }
        let id = format!("ev:{}:{}", s(&e["id"]), s(&e["child_id"]));
        let past = NaiveDate::parse_from_str(&s(&e["s_on"]), "%Y-%m-%d").is_ok_and(|d| d < today());
        let free = if e["capacity"].is_null() { None } else { Some((num(&e["capacity"]) - num(&e["joined"])).max(0)) };
        let status = if past { json!(["Proběhlo", "n"]) } else if joined { json!(["Přihlášeno", ""]) } else if free == Some(0) { json!(["Plno", "n"]) } else { json!(["Volná místa", "n"]) };
        if joined {
            joined_ids.push(json!(id));
        }
        regs.push(json!({
            "id": id, "no": null, "from": e["s_on"], "to": e["e_on"], "title": e["title"], "place": e["place"], "time": e["time_text"], "kid": e["child_id"],
            "status": status, "note": e["note"], "event": true, "open": !past, "past": past, "camp": false,
            "docs": [], "charges": [], "photos": e["photos_url"],
        }));
    }
    Ok((regs, joined_ids))
}

async fn event_join(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let child = body_obj(&body)?.get("child_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte dítě.".into()))?.to_string();
        let cust = super::series::parent_for(db, &cust, &child).await;
        own_child(db, &cust, &child).await?;
        let e = sqlx::query("select state, capacity, members_only, (select count(*) from act_event_signup x where x.event_id = act_event.id and x.state = 'joined') as joined from act_event where id = $1 and deleted_at is null and public")
            .bind(&id).fetch_optional(db).await.map_err(db_err)?.ok_or_else(|| ApiError::NotFound("Akce nenalezena.".into()))?;
        if e.get::<String, _>("state") != "open" {
            return Err(conflict("Na akci se už přihlásit nedá."));
        }
        if let Some(cap) = e.get::<Option<i16>, _>("capacity") {
            if e.get::<i64, _>("joined") >= cap as i64 {
                return Err(conflict("Akce je plná."));
            }
        }
        if e.get::<bool, _>("members_only") {
            let member: bool = sqlx::query_scalar("select exists(select 1 from act_registration r join act_group g on g.id = r.group_id join act_season s on s.id = g.season_id where r.child_id = $1 and r.state = 'confirmed' and s.current)")
                .bind(&child).fetch_one(db).await.map_err(db_err)?;
            if !member {
                return Err(conflict("Akce je jen pro členy kroužku."));
            }
        }
        sqlx::query("insert into act_event_signup (event_id, child_id, customer_id) values ($1, $2, $3) on conflict (event_id, child_id) do update set state = 'joined', updated_at = now()")
            .bind(&id).bind(&child).bind(&cust).execute(db).await.map_err(db_err)?;
        Ok(json!({ "joined": account_events(db, &cust).await?.1 }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn event_leave(State(st): St, Extension(a): Extension<AuthContext>, Path((id, child)): Path<(String, String)>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = super::series::parent_for(db, &me(&a), &child).await;
        sqlx::query("update act_event_signup set state = 'cancelled', updated_at = now() where event_id = $1 and child_id = $2 and customer_id = $3")
            .bind(&id).bind(&child).bind(&cust).execute(db).await.map_err(db_err)?;
        Ok(json!({ "joined": account_events(db, &cust).await?.1 }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

const EVENT_FIELDS: &[&str] = &["title", "short", "kind", "starts_on", "ends_on", "time_text", "place", "age_label", "note", "capacity", "price_text", "members_only", "public", "state", "photos_url"];

async fn admin_events(State(st): St, Extension(ctx): Extension<ActCtx>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match json_query(
        super::act_db(&st),
        "select e.*, e.starts_on::text as starts_on, e.ends_on::text as ends_on, (select count(*) from act_event_signup x where x.event_id = e.id and x.state = 'joined') as joined
           from act_event e where e.deleted_at is null order by e.starts_on desc",
        &[],
    )
    .await
    {
        Ok(items) => { let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}

async fn admin_event_json(st: &AppState, id: &str) -> Result<Value, ApiError> {
    let db = super::act_db(st);
    let mut e = json_query(db, "select e.*, e.starts_on::text as starts_on, e.ends_on::text as ends_on from act_event e where e.id = $1 and e.deleted_at is null", &[id.to_string()])
        .await?.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Akce {id} nenalezena.")))?;
    let signups = json_query(
        db,
        "select x.child_id, x.customer_id, x.state, x.created_at, ch.first_name || ' ' || ch.last_name as child, date_part('year', age(ch.birth_date))::int as age
           from act_event_signup x join act_child ch on ch.id = x.child_id where x.event_id = $1 order by x.state, ch.last_name",
        &[id.to_string()],
    )
    .await?;
    let ids_: Vec<String> = signups.iter().map(|x| s(&x["customer_id"])).collect();
    let ps = super::parents(&st.db, &ids_).await?;
    e["signups"] = Value::Array(signups.into_iter().map(|mut x| { x["parent"] = ps.get(&s(&x["customer_id"])).cloned().unwrap_or(Value::Null); x }).collect());
    Ok(e)
}

async fn admin_event(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match admin_event_json(&st, &id).await { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn admin_event_create(State(st): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let mut f = super::pick(&body_obj(&body)?, EVENT_FIELDS)?;
        if f.get("title").and_then(Value::as_str).is_none_or(|t| t.trim().is_empty()) || f.get("starts_on").is_none() {
            return Err(ApiError::Invalid("Vyplňte název a datum akce.".into()));
        }
        let id = ids::entity_id("aevt");
        f.insert("id".into(), json!(id));
        let db = super::act_db(&st);
        super::insert_row(db, "act_event", &f).await?;
        audit(db, &ctx, "create", "act_event", &id, Value::Object(f)).await;
        admin_event_json(&st, &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn admin_event_update(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let f = super::pick(&body_obj(&body)?, EVENT_FIELDS)?;
        let db = super::act_db(&st);
        super::update_row(db, "act_event", &id, &f).await?.ok_or_else(|| ApiError::NotFound(format!("Akce {id} nenalezena.")))?;
        audit(db, &ctx, "update", "act_event", &id, Value::Object(f)).await;
        admin_event_json(&st, &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn admin_event_delete(State(st): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let db = super::act_db(&st);
    match sqlx::query("update act_event set deleted_at = now() where id = $1 and deleted_at is null").bind(&id).execute(db).await {
        Ok(r) if r.rows_affected() > 0 => { audit(db, &ctx, "delete", "act_event", &id, json!({})).await; ok(json!({ "id": id, "deleted": true })) }
        Ok(_) => err(ApiError::NotFound(format!("Akce {id} nenalezena."))),
        Err(e) => err(db_err(e)),
    }
}

// ══ nahrané dokumenty ════════════════════════════════════════════════════════

const MAX_UPLOAD: usize = 10 * 1024 * 1024;

fn safe_name(n: &str) -> String {
    let base = super::docs::slug(n.rsplit('.').nth(1).unwrap_or(n));
    let ext: String = n.rsplit('.').next().filter(|e| e.len() <= 5 && *e != n).unwrap_or("bin").to_ascii_lowercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    format!("{}.{ext}", if base.is_empty() { "soubor".into() } else { base.chars().take(60).collect::<String>() })
}

async fn store_upload(st: &AppState, customer: &str, file: &Value) -> Result<(String, String, String, String), ApiError> {
    let name = s(&file["name"]);
    let mime = s(&file["type"]).to_lowercase();
    if !["application/pdf", "image/jpeg", "image/png", "image/heic", "image/webp"].contains(&mime.as_str()) {
        return Err(ApiError::Invalid("Nahrajte PDF nebo fotku (JPG, PNG).".into()));
    }
    let raw = s(&file["data"]);
    let data = raw.split_once(',').map(|x| x.1).unwrap_or(&raw);
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|_| ApiError::Invalid("Soubor se nepodařilo přečíst.".into()))?;
    if bytes.is_empty() || bytes.len() > MAX_UPLOAD {
        return Err(ApiError::Invalid("Soubor může mít nejvýš 10 MB.".into()));
    }
    let doc = ids::entity_id("adoc");
    let fname = safe_name(&name);
    let key = format!("aktivity/{customer}/{doc}-{fname}");
    crate::store::private_files::private_put(&st.http, &key, bytes, &mime).await.map_err(|e| ApiError::Other(anyhow::anyhow!("úložiště: {e}")))?;
    Ok((doc, key, fname, mime))
}

/// `POST /store/activities/uploads` `{kind:"camp_doc", registration_id, doc_key, file:{name,type,data(base64)}}`
/// nebo `{kind:"insurance_form", child_id, insurer, charges:[no], file}`.
async fn upload(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let b = body_obj(&body)?;
        let file = b.get("file").cloned().ok_or_else(|| ApiError::Invalid("Chybí soubor.".into()))?;
        match b.get("kind").and_then(Value::as_str) {
            Some("camp_doc") => {
                let rid = b.get("registration_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Chybí přihláška.".into()))?.to_string();
                let key_doc = b.get("doc_key").and_then(Value::as_str).unwrap_or("dokument").to_string();
                let reg = sqlx::query("select r.child_id, c.required_docs from act_registration r join act_camp c on c.id = r.camp_id where r.id = $1 and r.customer_id = $2 and r.deleted_at is null")
                    .bind(&rid).bind(&cust).fetch_optional(db).await.map_err(db_err)?.ok_or_else(|| ApiError::NotFound("Přihláška nenalezena.".into()))?;
                let docs: Value = reg.get("required_docs");
                let title = docs.as_array().and_then(|a| a.iter().find(|d| d["key"] == key_doc.as_str())).map(|d| s(&d["title"])).unwrap_or_else(|| "Dokument k táboru".into());
                let (doc, key, _fname, mime) = store_upload(&st, &cust, &file).await?;
                sqlx::query("insert into act_document (id, kind, number, title, mime, customer_id, child_id, registration_id, file_key, facts) values ($1, 'upload', $2, $3, $4, $5, $6, $7, $8, jsonb_build_object('doc_key', $2))")
                    .bind(&doc).bind(&key_doc).bind(&title).bind(&mime).bind(&cust).bind(reg.get::<String, _>("child_id")).bind(&rid).bind(&key)
                    .execute(db).await.map_err(db_err)?;
                sqlx::query("update act_registration set application = application || jsonb_build_object('docs', coalesce(application->'docs', '{}'::jsonb) || jsonb_build_object($2::text, true)), updated_at = now() where id = $1")
                    .bind(&rid).bind(&key_doc).execute(db).await.map_err(db_err)?;
                Ok(json!({ "doc": { "id": doc, "title": title } }))
            }
            Some("insurance_form") => {
                let child = b.get("child_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte dítě.".into()))?.to_string();
                own_child(db, &cust, &child).await?;
                let insurer = b.get("insurer").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte pojišťovnu.".into()))?.to_string();
                let nos: Vec<String> = b.get("charges").and_then(Value::as_array).map(|x| x.iter().map(s).collect()).unwrap_or_default();
                let charge_ids: Vec<String> = sqlx::query_scalar("select id from act_charge where no = any($1) and customer_id = $2 and child_id = $3 and state = 'paid'")
                    .bind(&nos).bind(&cust).bind(&child).fetch_all(db).await.map_err(db_err)?;
                if charge_ids.is_empty() {
                    return Err(conflict("Formulář jde poslat jen k zaplacené platbě."));
                }
                let (doc, key, _fname, mime) = store_upload(&st, &cust, &file).await?;
                sqlx::query("insert into act_document (id, kind, number, title, mime, customer_id, child_id, file_key) values ($1, 'insurance_form', null, 'Formulář pojišťovny', $2, $3, $4, $5)")
                    .bind(&doc).bind(&mime).bind(&cust).bind(&child).bind(&key).execute(db).await.map_err(db_err)?;
                let y = today().year();
                let no = format!("R-{y}-{:04}", super::next_number(db, "R", y).await?);
                sqlx::query("insert into act_insurance_request (id, no, customer_id, child_id, insurer_code, charge_ids, mode, form_file_key, status, text) values ($1, $2, $3, $4, $5, $6, 'form', $7, 'wait', 'Formulář nahrán — potvrdíme do 5 pracovních dnů.')")
                    .bind(ids::entity_id("ainsr")).bind(&no).bind(&cust).bind(&child).bind(&insurer).bind(&charge_ids).bind(&key).execute(db).await.map_err(db_err)?;
                super::notify::admin_mail(&st, "act-admin-insurance", &[("cislo", no.clone())]).await;
                Ok(json!({ "request": { "no": no, "status": "wait", "kid": child, "insurer": insurer }, "doc": { "id": doc } }))
            }
            _ => Err(ApiError::Invalid("kind: camp_doc nebo insurance_form.".into())),
        }
    }
    .await;
    match r { Ok(v) => (StatusCode::CREATED, Json(v)).into_response(), Err(e) => err(e) }
}

/// Odkaz na doklad: nahraný soubor = podepsaný odkaz do úložiště, jinak PDF z vykreslovače.
pub async fn doc_link(db: &PgPool, id: &str, customer: Option<&str>) -> Result<Value, ApiError> {
    let mut b = vec![id.to_string()];
    let mut sql = String::from("select kind, number, title, file_key from act_document where id = $1 and voided_at is null");
    if let Some(c) = customer {
        b.push(c.to_string());
        sql.push_str(" and customer_id = $2");
    }
    let d = json_query(db, &sql, &b).await?.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Doklad {id} nenalezen.")))?;
    let key = s(&d["file_key"]);
    if !key.is_empty() {
        let url = crate::store::private_files::presigned_get(&key, 300).ok_or_else(|| ApiError::Other(anyhow::anyhow!("úložiště není nastavené")))?;
        return Ok(json!({ "url": url, "filename": key.rsplit('/').next().unwrap_or("soubor") }));
    }
    super::docs::document_file_link(id, &s(&d["kind"]), &s(&d["number"]))
}

// ══ výpis plateb, export, kalendář ═══════════════════════════════════════════

async fn statement(Extension(a): Extension<AuthContext>, Path(year): Path<i32>) -> Response {
    match super::file_link("pdf", json!({ "t": "statement", "customer": me(&a), "year": year }), &format!("vypis-plateb-{year}.pdf")) { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

pub async fn statement_doc(st: &AppState, customer: &str, year: i32) -> Result<Value, ApiError> {
    let db = super::act_db(st);
    let rows = json_query(
        db,
        &format!("{} and x.customer_id = $1 and x.state in ('paid','refunded') and extract(year from x.paid_at) = $2::int order by x.paid_at", super::money::CHARGE_ROW_SQL),
        &[customer.to_string(), year.to_string()],
    )
    .await?;
    let parent = super::parents(&st.db, &[customer.to_string()]).await?.remove(customer).unwrap_or(json!({}));
    let total: i64 = rows.iter().map(|r| num(&r["amount_minor"])).sum();
    let (org, setting) = org_header(db).await?;
    let trs: Vec<Value> = rows
        .iter()
        .map(|r| json!([super::docs::date_cs(NaiveDate::parse_from_str(&s(&r["paid_at"])[..10], "%Y-%m-%d").unwrap_or_else(|_| today())), s(&r["title"]), s(&r["child"]), format!("{} / {}", s(&r["no"]), s(&r["vs"])), { "text": super::store::fmt_kc(num(&r["amount_minor"])), "bold": true }]))
        .collect();
    Ok(json!({
        "org": org, "kicker": "Výpis plateb", "title": format!("Platby za rok {year}"), "subtitle": [s(&parent["name"]), s(&parent["email"])],
        "blocks": [
            { "type": "table", "columns": [{ "label": "Zaplaceno", "weight": 2 }, { "label": "Za", "weight": 5 }, { "label": "Dítě", "weight": 3 }, { "label": "Předpis / VS", "weight": 4 }, { "label": "Částka", "weight": 2, "align": "right" }], "rows": trs, "zebra": true },
            { "type": "fields", "columns": 2, "items": [{ "label": "Celkem", "value": super::store::fmt_kc(total) }, { "label": "DPH", "value": s(&setting["vat_note"]) }] },
            { "type": "signatures", "items": [{ "label": "Za spolek", "name": setting["signer_name"] }] }
        ],
    }))
}

async fn org_header(db: &PgPool) -> Result<(Value, Value), ApiError> {
    let st = json_query(db, "select * from act_settings where id = 'fom'", &[]).await?.into_iter().next().unwrap_or(json!({}));
    let lines: Vec<String> = [format!("{} · IČO {}", s(&st["org_address"]), s(&st["org_ico"])), s(&st["org_registry"]), format!("{} · {}", s(&st["org_email"]), s(&st["org_web"]))]
        .into_iter().filter(|x| !x.trim_matches([' ', '·']).is_empty()).collect();
    Ok((json!({ "name": st["org_name"], "lines": lines }), st))
}

async fn export_account(Extension(a): Extension<AuthContext>) -> Response {
    match super::file_link("account.json", json!({ "customer": me(&a) }), &format!("muj-ucet-aktivity-{}.json", today())) { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// Všechno, co spolek o rodiči a dětech v aktivitách vede (GDPR, čl. 15 a 20).
pub async fn account_export(st: &AppState, customer: &str) -> Result<Value, ApiError> {
    let db = super::act_db(st);
    let c = [customer.to_string()];
    Ok(json!({
        "exported_at": chrono::Utc::now().to_rfc3339(),
        "parent": super::parents(&st.db, &c).await?.remove(customer),
        "children": json_query(db, "select id, first_name, last_name, birth_date::text, insurer_code, insured_mask, level, health_note, contacts, consent_photo, consent_alone, consent_share, consents_log, created_at from act_child where customer_id = $1", &c).await?,
        "registrations": json_query(db, "select id, no, kind, state, group_id, camp_id, plan, period, price_minor, application, terms_version, created_at, confirmed_at, cancelled_at from act_registration where customer_id = $1", &c).await?,
        "charges": json_query(db, "select no, vs, title, subtitle, amount_minor, due_on::text, state, paid_at, paid_method from act_charge where customer_id = $1", &c).await?,
        "payments": json_query(db, "select id, amount_minor, method, provider, state, paid_at from act_payment where customer_id = $1", &c).await?,
        "attendance": json_query(db, "select se.on_date::text as date, g.name as group_name, a.child_id, a.status, a.source from act_attendance a join act_session se on se.id = a.session_id join act_group g on g.id = se.group_id join act_child ch on ch.id = a.child_id where ch.customer_id = $1 order by se.on_date", &c).await?,
        "insurance_requests": json_query(db, "select no, child_id, insurer_code, status, created_at from act_insurance_request where customer_id = $1", &c).await?,
        "documents": json_query(db, "select id, kind, number, title, issued_at from act_document where customer_id = $1", &c).await?,
        "events": json_query(db, "select x.event_id, x.child_id, x.state, x.created_at from act_event_signup x where x.customer_id = $1", &c).await?,
    }))
}

async fn calendar(Extension(a): Extension<AuthContext>, State(st): St, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let cust = me(&a);
        let (title, _) = ics_event(&st, &cust, &id).await?;
        super::file_link("ics", json!({ "customer": cust, "id": id }), &format!("{}.ics", super::docs::slug(&title)))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// Událost do kalendáře (tábor = přihláška `areg_…`, akce = `ev:<akce>:<dítě>`) → (název, text .ics).
pub async fn ics_event(st: &AppState, customer: &str, id: &str) -> Result<(String, String), ApiError> {
    let db = super::act_db(st);
    let row = if let Some(rest) = id.strip_prefix("ev:") {
        let eid = rest.split(':').next().unwrap_or("");
        json_query(db, "select title, place, starts_on::text as a, coalesce(ends_on, starts_on)::text as b, note from act_event where id = $1 and deleted_at is null", &[eid.to_string()]).await?
    } else {
        json_query(db, "select c.title, c.place, c.starts_on::text as a, c.ends_on::text as b, c.includes as note from act_registration r join act_camp c on c.id = r.camp_id where r.id = $1 and r.customer_id = $2", &[id.to_string(), customer.to_string()]).await?
    }
    .into_iter()
    .next()
    .ok_or_else(|| ApiError::NotFound("Událost nenalezena.".into()))?;
    let d = |k: &str| NaiveDate::parse_from_str(&s(&row[k]), "%Y-%m-%d").unwrap_or_else(|_| today());
    let esc = |t: &str| t.replace('\\', "\\\\").replace(';', "\\;").replace(',', "\\,").replace('\n', "\\n");
    let title = s(&row["title"]);
    let ics = format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Family of move//Aktivity//CS\r\nCALSCALE:GREGORIAN\r\nBEGIN:VEVENT\r\nUID:{}@familyofmove.cz\r\nDTSTAMP:{}\r\nDTSTART;VALUE=DATE:{}\r\nDTEND;VALUE=DATE:{}\r\nSUMMARY:{}\r\nLOCATION:{}\r\nDESCRIPTION:{}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
        super::docs::slug(id),
        chrono::Utc::now().format("%Y%m%dT%H%M%SZ"),
        d("a").format("%Y%m%d"),
        (d("b") + Duration::days(1)).format("%Y%m%d"),
        esc(&title),
        esc(&s(&row["place"])),
        esc(&s(&row["note"]))
    );
    Ok((title, ics))
}

// ══ potvrzení e-mailem, faktura pro zaměstnavatele, informace k táboru ═══════

async fn insurance_email(State(st): St, Extension(a): Extension<AuthContext>, Path(no): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let q = sqlx::query("select document_id, status from act_insurance_request where no = $1 and customer_id = $2").bind(&no).bind(&cust).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Žádost {no} nenalezena.")))?;
        let Some(doc) = q.get::<Option<String>, _>("document_id").filter(|_| q.get::<String, _>("status") == "done") else {
            return Err(conflict("Potvrzení ještě není vystavené."));
        };
        let link = super::file_link_ttl("pdf", json!({ "t": "document", "id": doc }), &format!("potvrzeni-{}.pdf", super::docs::slug(&no)), "7d")?;
        let sent = super::notify::parent_mail(&st, &cust, &format!("act-ins:{no}:email:{}", chrono::Utc::now().timestamp()), "act-insurance", &[("cislo", no.clone()), ("odkaz", s(&link["url"]))], "Potvrzení o úhradě", "", "", "/pojistovny").await;
        Ok(json!({ "sent": sent }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// Firma rodiče pro fakturu (nastavení účtu: `metadata.companyName/ico/dic` nebo firemní fakturační adresa).
async fn company_of(st: &AppState, customer: &str) -> Result<Option<Value>, ApiError> {
    let row = sqlx::query(
        "select c.metadata, a.company, a.address_1, a.postal_code, a.city from customer c
           left join customer_address a on a.customer_id = c.id and a.deleted_at is null and coalesce(a.company, '') <> ''
          where c.id = $1 limit 1",
    )
    .bind(customer).fetch_optional(&st.db).await.map_err(db_err)?;
    let Some(r) = row else { return Ok(None) };
    let meta: Value = r.get::<Option<Value>, _>("metadata").unwrap_or(json!({}));
    let name = meta["companyName"].as_str().map(String::from).or_else(|| r.get::<Option<String>, _>("company")).filter(|x| !x.trim().is_empty());
    let parts: Vec<String> = vec![r.get::<Option<String>, _>("address_1"), r.get::<Option<String>, _>("postal_code"), r.get::<Option<String>, _>("city")].into_iter().flatten().collect();
    let address = parts.join(", ");
    Ok(name.map(|n| json!({ "name": n, "ico": meta["ico"], "dic": meta["dic"], "address": address })))
}

async fn employer_invoice(State(st): St, Extension(a): Extension<AuthContext>, Path(no): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let c = sqlx::query("select id, child_id, registration_id from act_charge where no = $1 and customer_id = $2 and state <> 'void'").bind(&no).bind(&cust).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Platba {no} nenalezena.")))?;
        if company_of(&st, &cust).await?.is_none() {
            return Err(conflict("Doplňte v nastavení účtu firmu (název, IČO) — na ni fakturu vystavíme."));
        }
        let cid: String = c.get("id");
        let existing: Option<(String, String)> = sqlx::query_as("select id, number from act_document where kind = 'employer_invoice' and charge_id = $1 and voided_at is null").bind(&cid).fetch_optional(db).await.map_err(db_err)?;
        let (doc, number) = match existing {
            Some(x) => x,
            None => {
                let id = ids::entity_id("adoc");
                let y = today().year();
                let number = format!("F-{y}-{:04}", super::next_number(db, "F", y).await?);
                sqlx::query("insert into act_document (id, kind, number, customer_id, child_id, registration_id, charge_id) values ($1, 'employer_invoice', $2, $3, $4, $5, $6)")
                    .bind(&id).bind(&number).bind(&cust).bind(c.get::<Option<String>, _>("child_id")).bind(c.get::<Option<String>, _>("registration_id")).bind(&cid)
                    .execute(db).await.map_err(db_err)?;
                (id, number)
            }
        };
        super::docs::document_file_link(&doc, "employer_invoice", &number)
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// PDF faktury pro zaměstnavatele (spolek není plátce DPH) — z dokladu `employer_invoice`.
pub async fn employer_invoice_doc(st: &AppState, d: &Value) -> Result<Value, ApiError> {
    let db = super::act_db(st);
    let (org, setting) = org_header(db).await?;
    let c = json_query(db, &format!("{} and x.id = $1", super::money::CHARGE_ROW_SQL), &[s(&d["charge_id"])]).await?.into_iter().next()
        .ok_or_else(|| ApiError::NotFound("Platba faktury nenalezena.".into()))?;
    let cust = s(&d["customer_id"]);
    let company = company_of(st, &cust).await?.unwrap_or(json!({}));
    let parent = super::parents(&st.db, &[cust.clone()]).await?.remove(&cust).unwrap_or(json!({}));
    let iban = if s(&setting["bank_iban"]).is_empty() { super::store::czech_iban(&s(&setting["bank_account"])).unwrap_or_default() } else { s(&setting["bank_iban"]) };
    let paid = c["state"] == "paid";
    Ok(json!({
        "org": org, "number": d["number"], "kicker": "Faktura", "title": format!("Faktura {}", s(&d["number"])),
        "subtitle": [format!("Vystaveno {}", super::docs::date_cs(today())), s(&setting["vat_note"])],
        "blocks": [
            { "type": "fields", "columns": 2, "items": [
                { "label": "Odběratel", "value": format!("{}\n{}", s(&company["name"]), s(&company["address"])) },
                { "label": "IČO / DIČ", "value": format!("{} {}", s(&company["ico"]), s(&company["dic"])).trim().to_string() },
                { "label": "Za zaměstnance", "value": s(&parent["name"]) }, { "label": "Účastník", "value": s(&c["child"]) } ] },
            { "type": "table", "columns": [{ "label": "Položka", "weight": 6 }, { "label": "Období", "weight": 4 }, { "label": "Částka", "weight": 2, "align": "right" }],
              "rows": [[s(&c["title"]), s(&c["subtitle"]), { "text": super::store::fmt_kc(num(&c["amount_minor"])), "bold": true }]] },
            { "type": "fields", "columns": 3, "items": [
                { "label": "Celkem k úhradě", "value": if paid { "uhrazeno".to_string() } else { super::store::fmt_kc(num(&c["amount_minor"])) } },
                { "label": "Účet / IBAN", "value": format!("{} / {iban}", s(&setting["bank_account"])) },
                { "label": "VS / splatnost", "value": format!("{} / {}", s(&c["vs"]), c["due_on"].as_str().and_then(|x| NaiveDate::parse_from_str(x, "%Y-%m-%d").ok()).map(super::docs::date_cs).unwrap_or_default()) } ] },
            { "type": "text", "text": if paid { format!("Uhrazeno {} ({}).", c["paid_at"].as_str().and_then(|x| NaiveDate::parse_from_str(&x[..10], "%Y-%m-%d").ok()).map(super::docs::date_cs).unwrap_or_default(), match s(&c["paid_method"]).as_str() { "card" => "kartou", "wallet" => "Apple / Google Pay", "transfer" => "převodem", "cash" => "hotově", o => o }) } else { "Úhrada převodem na účet spolku s variabilním symbolem.".into() }, "muted": true },
            { "type": "signatures", "items": [{ "label": "Za spolek", "name": setting["signer_name"] }] }
        ],
    }))
}

async fn camp_info(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let ok_: bool = sqlx::query_scalar("select exists(select 1 from act_registration where id = $1 and customer_id = $2 and kind = 'camp')").bind(&id).bind(me(&a)).fetch_one(db).await.map_err(db_err)?;
        if !ok_ {
            return Err(ApiError::NotFound("Přihláška nenalezena.".into()));
        }
        super::file_link("pdf", json!({ "t": "camp_info", "registration_id": id }), "informace-k-taboru.pdf")
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// Informace pro rodiče k táboru (program, s sebou, dokumenty, platba, kontakty).
pub async fn camp_info_doc(db: &PgPool, reg_id: &str) -> Result<Value, ApiError> {
    let (org, setting) = org_header(db).await?;
    let r = json_query(
        db,
        "select r.no, r.state, r.application, ch.first_name || ' ' || ch.last_name as child, c.*, c.starts_on::text as s_on, c.ends_on::text as e_on,
                coalesce((select sum(x.amount_minor) from act_charge x where x.registration_id = r.id and x.state = 'open'), 0) as open_minor
           from act_registration r join act_child ch on ch.id = r.child_id join act_camp c on c.id = r.camp_id where r.id = $1",
        &[reg_id.to_string()],
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(|| ApiError::NotFound("Přihláška nenalezena.".into()))?;
    let dates = match (NaiveDate::parse_from_str(&s(&r["s_on"]), "%Y-%m-%d"), NaiveDate::parse_from_str(&s(&r["e_on"]), "%Y-%m-%d")) {
        (Ok(a), Ok(b)) => super::money::date_range_cs(a, b),
        _ => String::new(),
    };
    let mut blocks = vec![json!({ "type": "fields", "columns": 3, "items": [
        { "label": "Kdy", "value": format!("{dates}{}", if s(&r["daily_time"]).is_empty() { String::new() } else { format!(" · {}", s(&r["daily_time"])) }) },
        { "label": "Kde", "value": format!("{} {}", s(&r["place"]), s(&r["address"])).trim().to_string() },
        { "label": "Přihláška", "value": format!("{} · {}", s(&r["no"]), s(&r["child"])) } ] })];
    if !s(&r["includes"]).is_empty() {
        blocks.push(json!({ "type": "heading", "text": "V ceně" }));
        blocks.push(json!({ "type": "text", "text": s(&r["includes"]) }));
    }
    for sec in r["info_sections"].as_array().cloned().unwrap_or_default() {
        blocks.push(json!({ "type": "heading", "text": s(&sec["title"]) }));
        blocks.push(json!({ "type": "text", "text": s(&sec["text"]) }));
    }
    let docs: Vec<Value> = r["required_docs"].as_array().cloned().unwrap_or_default().iter()
        .map(|d| json!({ "label": format!("{}{}", s(&d["title"]), if s(&d["note"]).is_empty() { String::new() } else { format!(" — {}", s(&d["note"])) }), "done": r["application"]["docs"][s(&d["key"])].as_bool().unwrap_or(false) }))
        .collect();
    if !docs.is_empty() {
        blocks.push(json!({ "type": "heading", "text": "Dokumenty" }));
        blocks.push(json!({ "type": "checklist", "items": docs }));
    }
    blocks.push(json!({ "type": "heading", "text": "Platba" }));
    blocks.push(json!({ "type": "text", "text": if num(&r["open_minor"]) > 0 { format!("Zbývá zaplatit {} — v účtu v Platbách (kartou, QR kódem nebo převodem).", super::store::fmt_kc(num(&r["open_minor"]))) } else { "Vše je zaplacené, děkujeme.".to_string() } }));
    blocks.push(json!({ "type": "heading", "text": "Kontakt" }));
    blocks.push(json!({ "type": "text", "text": format!("{} · {} · {}", s(&setting["org_email"]), s(&setting["org_phone"]), s(&setting["org_web"])) }));
    Ok(json!({ "org": org, "kicker": "Informace pro rodiče", "title": s(&r["title"]), "subtitle": [dates], "blocks": blocks }))
}

/// Job: `info_send_days_before` dní před táborem pošle rodičům informace (odkaz na PDF platí 14 dní).
pub async fn send_camp_info(st: &AppState) -> Result<usize, ApiError> {
    let db = super::act_db(st);
    let regs = json_query(
        db,
        "select r.id, r.customer_id, c.title from act_registration r join act_camp c on c.id = r.camp_id
          where r.state = 'confirmed' and r.deleted_at is null and c.starts_on - c.info_send_days_before <= current_date and c.starts_on >= current_date
            and not exists (select 1 from act_document d where d.registration_id = r.id and d.kind = 'camp_info')",
        &[],
    )
    .await?;
    let mut n = 0;
    for r in regs {
        let rid = s(&r["id"]);
        sqlx::query("insert into act_document (id, kind, number, customer_id, registration_id, title) select $1, 'camp_info', no, customer_id, id, 'Informace pro rodiče' from act_registration where id = $2")
            .bind(ids::entity_id("adoc")).bind(&rid).execute(db).await.map_err(db_err)?;
        let link = super::file_link_ttl("pdf", json!({ "t": "camp_info", "registration_id": rid }), "informace-k-taboru.pdf", "14d")?;
        if super::notify::parent_mail(st, &s(&r["customer_id"]), &format!("act-reg:{rid}:info"), "act-camp-info", &[("nazev", s(&r["title"])), ("odkaz", s(&link["url"]))], &s(&r["title"]), "", "", "/orders").await {
            n += 1;
        }
    }
    Ok(n)
}
