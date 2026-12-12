//! Historie a záloha aktivit pro Studio (plán „Studio sides and history“, rozhodnutí 10. 12.).
//!
//! `GET /admin/activities/audit` — záznamy `act_audit` se čitelným názvem („Začátečníci · 9. 12.“,
//! „PK-2026-0021 · Ema Testová“), jen ke čtení (`restorable` vždy `false`: přihlášky, docházka
//! a platby už poslaly e-maily a peníze, „vrátit“ by lhalo). Jen správci, trenéři ne.
//!
//! `GET /admin/activities/export` — záloha dat aktivit jako JSON, jen majitel, zapíše se do historie.
//! Bez zdravotních údajů a souhlasů (GDPR čl. 9, jde o děti), bez kontaktů na další osoby
//! a čísel pojištěnce; u dítěte jméno, narození a kontakt na rodiče.

use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{act_db, audit, db_err, err, forbid, json_rows, ActCtx};
use crate::{error::ApiError, AppState};

type St = State<Arc<AppState>>;
type Q = Query<std::collections::HashMap<String, String>>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/audit", get(audit_list)).route("/admin/activities/export", get(export))
}

// ── Historie ─────────────────────────────────────────────────────────────────

/// Čitelný název záznamu; u smazaných věcí název z jejich založení, jinak z rozdílu.
const AUDIT_SQL: &str = r#"
with a as (
  select a.id, a.at, a.actor, a.action, a.entity, a.entity_id, a.diff,
    case a.entity
      when 'act_session' then (select g.name || ' · ' || to_char(se.on_date, 'FMDD. FMMM.') from act_session se join act_group g on g.id = se.group_id where se.id = a.entity_id)
      when 'act_registration' then (select r.no || ' · ' || ch.first_name || ' ' || ch.last_name from act_registration r join act_child ch on ch.id = r.child_id where r.id = a.entity_id)
      when 'act_charge' then (select c.no || ' · ' || coalesce(ch.first_name || ' ' || ch.last_name, c.title) from act_charge c left join act_child ch on ch.id = c.child_id where c.no = a.entity_id or c.id = a.entity_id limit 1)
      when 'act_group' then (select name from act_group where id = a.entity_id)
      when 'act_club' then (select title from act_club where id = a.entity_id)
      when 'act_series' then coalesce((select g.name || ' · řada tréninků' from act_group_slot sl join act_group g on g.id = sl.group_id where sl.series_id = a.entity_id limit 1),
        (select g.name || ' · řada tréninků' from act_audit c join act_group g on g.id = c.diff->>'group_id' where c.entity = 'act_series' and c.entity_id = a.entity_id and c.action = 'series.create' limit 1))
      when 'act_child' then (select first_name || ' ' || last_name from act_child where id = a.entity_id)
      when 'act_camp' then (select title from act_camp where id = a.entity_id)
      when 'act_event' then (select title from act_event where id = a.entity_id)
      when 'act_staff' then (select name from act_staff where id = a.entity_id)
      when 'act_closure' then (select label from act_closure where id = a.entity_id)
      when 'act_inquiry' then (select no || ' · ' || name from act_inquiry where id = a.entity_id)
      when 'act_trial' then (select child_name || ' · zkušební trénink' from act_trial where id = a.entity_id)
      when 'act_insurance_request' then (select no from act_insurance_request where id = a.entity_id)
      when 'act_insurer' then (select name from act_insurer where code = a.entity_id)
      when 'act_season' then (select title from act_season where id = a.entity_id)
      when 'act_settings' then case when a.action like 'email_texts.%' then 'E-mail ' || a.entity_id else 'Nastavení spolku' end
      when 'setup' then 'Import dat'
      when 'export' then 'Záloha aktivit'
    end as title,
    (select coalesce(c.diff->>'title', c.diff->>'name', c.diff->>'label') from act_audit c
      where c.entity = a.entity and c.entity_id = a.entity_id and c.action in ('create', 'series.create') order by c.id limit 1) as created_title,
    case when a.actor like 'staff:%' then (select name from act_staff where id = substr(a.actor, 7)) end as staff_name
  from act_audit a
  where ($1::text is null or a.at >= $1::text::timestamptz)
    and ($2::text is null or a.at < $2::text::timestamptz)
    and ($3::text[] is null or a.entity = any($3))
    and ($4::text is null or a.actor = $4)
    and a.action <> 'health.read'
)
select a.*, coalesce(a.title, a.created_title, a.diff->>'title', a.diff->>'name', a.diff->>'label') as shown, count(*) over () as total
from a
where $5::text is null
   or coalesce(a.title, a.created_title, '') ilike $5 or a.action ilike $5 or a.entity_id ilike $5 or a.actor ilike $5 or coalesce(a.staff_name, '') ilike $5
order by a.id desc
limit $6 offset $7
"#;

/// Entita pro Studio: `act_session` → `session`, `act_insurance_request` → `insurance`.
fn entity_out(e: &str) -> String {
    match e {
        "act_insurance_request" => "insurance".into(),
        e => e.strip_prefix("act_").unwrap_or(e).to_string(),
    }
}
fn entity_in(e: &str) -> String {
    match e.trim() {
        "insurance" => "act_insurance_request".into(),
        "setup" | "export" => e.trim().to_string(),
        e if e.starts_with("act_") => e.to_string(),
        e => format!("act_{e}"),
    }
}

/// Co se stalo, česky (neznámá akce zůstane, jak je).
fn label(action: &str) -> String {
    match action {
        "create" => "Vytvořeno",
        "update" => "Upraveno",
        "delete" => "Smazáno",
        "registration.create" => "Přihláška vytvořena",
        "registration.confirm" => "Přihláška potvrzena",
        "registration.cancel" => "Přihláška zrušena",
        "registration.update" => "Přihláška upravena",
        "registration.waitlist" => "Přesunuto mezi náhradníky",
        "registration.offer_spot" => "Náhradníkovi nabídnuto místo",
        "attendance.put" => "Docházka zapsána",
        "checklist.put" => "Kontrolní seznam tréninku",
        "session.update" => "Trénink upraven",
        "session.delete" => "Trénink zrušen",
        "series.create" => "Řada tréninků založena",
        "series.update" => "Řada tréninků změněna",
        "series.end" => "Řada tréninků ukončena",
        "series.children" => "Děti v řadě změněny",
        "charge.mark_paid" => "Platba zaznamenána",
        "charge.remind" => "Připomínka platby odeslána",
        "charge.void" => "Předpis platby zrušen",
        "child.update" => "Údaje dítěte upraveny",
        "child.account.revoke" => "Účet dítěte zrušen",
        "message.send" => "Zpráva rodičům odeslána",
        "camp.open_payments" => "Platby tábora otevřeny",
        "email_texts.save" => "Text e-mailu uložen",
        "settings.update" => "Nastavení uloženo",
        "setup.import" => "Import dat",
        "inquiry.update" => "Poptávka upravena",
        "trial.update" => "Zkušební trénink upraven",
        "insurance.issue" => "Potvrzení pro pojišťovnu vydáno",
        "insurance.reject" => "Žádost o potvrzení zamítnuta",
        "insurer.update" => "Pojišťovna upravena",
        "export" => "Stažena záloha",
        other => other,
    }
    .to_string()
}

/// Název, když věc už neexistuje (smazaná přihláška, trénink bez skupiny…).
fn missing_title(entity: &str, id: &str, action: &str) -> String {
    let noun = match entity {
        "act_registration" => "Smazaná přihláška",
        "act_session" => "Smazaný trénink",
        "act_series" => "Řada tréninků",
        "act_group" => "Smazaná skupina",
        "act_club" => "Smazaný kroužek",
        "act_child" => "Smazané dítě",
        "act_charge" => "Předpis platby",
        _ => "",
    };
    match (noun.is_empty(), id.is_empty()) {
        (false, _) => noun.to_string(),
        (true, true) => label(action),
        (true, false) => id.to_string(),
    }
}

/// Zdravotní údaje a souhlasy se v historii nezobrazují (jen že se měnily).
fn redact(v: &mut Value) {
    match v {
        Value::Object(m) => {
            for (k, x) in m.iter_mut() {
                let k = k.to_lowercase();
                if k.contains("health") || k.contains("allerg") || k.contains("medic") || k.contains("insured") {
                    *x = Value::String("•••".into());
                } else {
                    redact(x);
                }
            }
        }
        Value::Array(a) => a.iter_mut().for_each(redact),
        _ => {}
    }
}

/// `from`/`to` jako datum (YYYY-MM-DD, `to` včetně celého dne) nebo čas ISO.
fn bound(v: Option<&String>, end: bool) -> Result<Option<String>, ApiError> {
    let Some(v) = v.map(|s| s.trim()).filter(|s| !s.is_empty()) else { return Ok(None) };
    if let Ok(d) = chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d") {
        let d = if end { d.succ_opt().unwrap_or(d) } else { d };
        return Ok(Some(format!("{d} 00:00:00 Europe/Prague")));
    }
    chrono::DateTime::parse_from_rfc3339(v).map(|t| Some(t.to_rfc3339())).map_err(|_| ApiError::Invalid(format!("Neplatné datum „{v}“ (čekám RRRR-MM-DD).")))
}

pub fn page(q: &std::collections::HashMap<String, String>) -> (i64, i64) {
    let limit = q.get("limit").and_then(|s| s.parse().ok()).unwrap_or(50i64).clamp(1, 500);
    let offset = q.get("offset").and_then(|s| s.parse().ok()).unwrap_or(0i64).max(0);
    (limit, offset)
}

async fn audit_list(State(s): St, Extension(c): Extension<ActCtx>, Query(q): Q) -> Response {
    if let Err(e) = c.require_manager() {
        return err(e);
    }
    let r: Result<Value, ApiError> = async {
        let from = bound(q.get("from"), false)?;
        let to = bound(q.get("to"), true)?;
        let entities: Option<Vec<String>> = q.get("entity").map(|e| e.split(',').filter(|x| !x.trim().is_empty()).map(entity_in).collect()).filter(|v: &Vec<String>| !v.is_empty());
        let actor = q.get("actor").map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
        let search = q.get("q").map(|t| t.trim()).filter(|t| !t.is_empty()).map(|t| format!("%{}%", t.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")));
        let (limit, offset) = page(&q);
        let rs = sqlx::query(AUDIT_SQL)
            .bind(from)
            .bind(to)
            .bind(entities)
            .bind(actor)
            .bind(search)
            .bind(limit)
            .bind(offset)
            .fetch_all(act_db(&s))
            .await
            .map_err(db_err)?;
        let total: i64 = rs.first().map(|r| r.get("total")).unwrap_or(0);
        // Správci obchodu (`user:<id>`) mají jméno v databázi e-shopu.
        let users: Vec<String> = rs.iter().filter_map(|r| r.get::<String, _>("actor").strip_prefix("user:").map(str::to_string)).collect();
        let names = user_names(&s.db, &users).await;
        let items: Vec<Value> = rs
            .iter()
            .map(|r| {
                let actor: String = r.get("actor");
                let action: String = r.get("action");
                let entity: String = r.get("entity");
                let entity_id: String = r.get("entity_id");
                let mut diff: Value = r.get("diff");
                redact(&mut diff);
                let name = match actor.split_once(':') {
                    Some(("owner", email)) => email.to_string(),
                    Some(("staff", _)) => r.get::<Option<String>, _>("staff_name").map(|n| format!("trenér {n}")).unwrap_or_else(|| actor.clone()),
                    Some(("user", id)) => names.get(id).cloned().unwrap_or_else(|| "správce obchodu".into()),
                    _ => actor.clone(),
                };
                let title = r.get::<Option<String>, _>("shown").filter(|t| !t.trim().is_empty()).unwrap_or_else(|| missing_title(&entity, &entity_id, &action));
                json!({
                    "id": r.get::<i64, _>("id").to_string(),
                    "at": r.get::<chrono::DateTime<chrono::Utc>, _>("at"),
                    "actor": { "id": actor, "name": name },
                    "action": action,
                    "label": label(&action),
                    "entity": entity_out(&entity),
                    "entity_id": entity_id,
                    "title": title,
                    "before": Value::Null,
                    "after": diff,
                    "restorable": false,
                })
            })
            .collect();
        Ok(json!({ "items": items, "count": total, "limit": limit, "offset": offset }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => err(e),
    }
}

async fn user_names(db: &sqlx::PgPool, ids: &[String]) -> std::collections::HashMap<String, String> {
    if ids.is_empty() {
        return Default::default();
    }
    sqlx::query(r#"select id, coalesce(nullif(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), ''), email) as name from "user" where id = any($1)"#)
        .bind(ids)
        .fetch_all(db)
        .await
        .map(|rs| rs.iter().map(|r| (r.get::<String, _>("id"), r.get::<Option<String>, _>("name").unwrap_or_default())).collect())
        .unwrap_or_default()
}

// ── Záloha ───────────────────────────────────────────────────────────────────

/// Klíče přihlášky, které do zálohy nepatří (zdraví, souhlasy, kontakty na další osoby, kopie dítěte).
const APP_DROP: &[&str] = &["health", "consents", "contacts", "pickup", "child", "insured_no"];

fn strip_app(v: &mut Value) {
    if let Some(m) = v.as_object_mut() {
        for k in APP_DROP {
            m.remove(*k);
        }
    }
    redact_drop(v);
}

/// Smaže (ne zakryje) všechno zdravotní a souhlasy, i zanořené.
fn redact_drop(v: &mut Value) {
    match v {
        Value::Object(m) => {
            m.retain(|k, _| {
                let k = k.to_lowercase();
                !(k.contains("health") || k.contains("allerg") || k.contains("medic") || k.contains("consent") || k.contains("insured"))
            });
            m.values_mut().for_each(redact_drop);
        }
        Value::Array(a) => a.iter_mut().for_each(redact_drop),
        _ => {}
    }
}

async fn export(State(s): St, Extension(c): Extension<ActCtx>) -> Response {
    if !c.owner {
        return err(forbid("Zálohu smí stáhnout jen majitel."));
    }
    let r: Result<Value, ApiError> = async {
        let db = act_db(&s);
        let seasons = json_rows(db, "select * from act_season order by starts_on").await?;
        let season = seasons.iter().rev().find(|x| x["current"] == json!(true)).cloned().unwrap_or(Value::Null);
        let clubs = json_rows(db, "select id, title, key, description, prices, insurable, terms_version, created_at, updated_at, deleted_at from act_club order by title").await?;
        let groups = json_rows(
            db,
            "select g.*, coalesce((select json_agg(json_build_object('staff_id', gs.staff_id, 'role', gs.role)) from act_group_staff gs where gs.group_id = g.id), '[]') as staff
               from act_group g order by g.season_id, g.sort, g.name",
        )
        .await?;
        let series = json_rows(db, "select * from act_group_slot order by group_id, weekday, starts_time").await?;
        let sessions = json_rows(
            db,
            "select se.*, coalesce((select json_agg(json_build_object('child_id', at.child_id, 'status', at.status, 'source', at.source, 'recorded_by', at.recorded_by, 'recorded_at', at.recorded_at) order by at.child_id)
                                     from act_attendance at where at.session_id = se.id), '[]') as attendance
               from act_session se order by se.on_date, se.starts_time",
        )
        .await?;
        let skips = json_rows(db, "select * from act_session_skip order by on_date").await?;
        let closures = json_rows(db, "select * from act_closure order by from_on").await?;
        let mut registrations = json_rows(
            db,
            "select id, no, kind, customer_id, child_id, group_id, slot_ids, plan, period, camp_id, state, waitlist_pos, price_minor, price_note, renew,
                    application, terms_version, note_parent, note_internal, cancel_reason, confirmed_at, cancelled_at, created_at, updated_at, deleted_at
               from act_registration order by created_at",
        )
        .await?;
        for r in registrations.iter_mut() {
            strip_app(&mut r["application"]);
        }
        let charges = json_rows(db, "select * from act_charge order by created_at").await?;
        let payments = json_rows(db, "select id, customer_id, charge_ids, amount_minor, method, provider, trans_id, state, paid_at, refunded_minor, created_by, created_at, updated_at from act_payment order by created_at").await?;
        let refunds = json_rows(db, "select * from act_refund order by created_at").await?;
        let makeups = json_rows(db, "select * from act_makeup_credit order by created_at").await?;
        let mut children = json_rows(db, "select id, customer_id, first_name, last_name, birth_date, level, created_at, updated_at, deleted_at from act_child order by last_name, first_name").await?;
        let ids: Vec<String> = children.iter().filter_map(|x| x["customer_id"].as_str().map(str::to_string)).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
        let parents = super::parents(&s.db, &ids).await?;
        for ch in children.iter_mut() {
            let p = ch["customer_id"].as_str().and_then(|id| parents.get(id)).cloned().unwrap_or(Value::Null);
            ch["parent"] = p;
        }
        let staff = json_rows(db, "select id, name, email, phone, qualification, active, created_at, deleted_at from act_staff order by name").await?;
        let camps = json_rows(db, "select * from act_camp order by starts_on").await?;
        let camp_staff = json_rows(db, "select * from act_camp_staff").await?;
        let events = json_rows(db, "select * from act_event order by starts_on").await?;
        let event_signups = json_rows(db, "select * from act_event_signup order by created_at").await?;
        let counts = json!({
            "clubs": clubs.len(), "groups": groups.len(), "series": series.len(), "sessions": sessions.len(),
            "registrations": registrations.len(), "charges": charges.len(), "payments": payments.len(), "children": children.len(),
        });
        let mut out = Map::new();
        out.insert("exported_at".into(), json!(chrono::Utc::now()));
        out.insert("season".into(), season);
        out.insert("seasons".into(), Value::Array(seasons));
        out.insert("clubs".into(), Value::Array(clubs));
        out.insert("groups".into(), Value::Array(groups));
        out.insert("series".into(), Value::Array(series));
        out.insert("sessions".into(), Value::Array(sessions));
        out.insert("session_skips".into(), Value::Array(skips));
        out.insert("closures".into(), Value::Array(closures));
        out.insert("registrations".into(), Value::Array(registrations));
        out.insert("charges".into(), Value::Array(charges));
        out.insert("payments".into(), Value::Array(payments));
        out.insert("refunds".into(), Value::Array(refunds));
        out.insert("makeup_credits".into(), Value::Array(makeups));
        out.insert("children".into(), Value::Array(children));
        out.insert("staff".into(), Value::Array(staff));
        out.insert("camps".into(), Value::Array(camps));
        out.insert("camp_staff".into(), Value::Array(camp_staff));
        out.insert("events".into(), Value::Array(events));
        out.insert("event_signups".into(), Value::Array(event_signups));
        out.insert("counts".into(), counts.clone());
        out.insert("excluded".into(), json!("Zdravotní údaje, souhlasy, kontakty na další osoby a čísla pojištěnců se do zálohy nedávají (GDPR čl. 5 a 9)."));
        audit(db, &c, "export", "export", "", counts).await;
        Ok(Value::Object(out))
    }
    .await;
    match r {
        Ok(v) => {
            let name = format!("aktivity-zaloha-{}.json", chrono::Local::now().format("%Y-%m-%d"));
            ([(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))], Json(v)).into_response()
        }
        Err(e) => err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_drops_health_and_consents() {
        let mut app = json!({ "parents": [{ "name": "Jana", "email": "j@x.cz" }], "health": { "note": "astma" }, "consents": { "photo": true },
                              "contacts": [{ "name": "Babička" }], "docs": { "bezinfekcnost": true, "health_card": true }, "note": "ok" });
        strip_app(&mut app);
        assert_eq!(app, json!({ "parents": [{ "name": "Jana", "email": "j@x.cz" }], "docs": { "bezinfekcnost": true }, "note": "ok" }));
    }

    #[test]
    fn history_hides_health() {
        let mut d = json!({ "level": "Skokan", "health_note": "astma" });
        redact(&mut d);
        assert_eq!(d, json!({ "level": "Skokan", "health_note": "•••" }));
    }

    #[test]
    fn entity_names_round_trip() {
        for e in ["act_session", "act_registration", "act_insurance_request", "setup", "export"] {
            assert_eq!(entity_in(&entity_out(e)), e);
        }
        assert_eq!(bound(Some(&"2026-12-09".to_string()), true).unwrap().unwrap(), "2026-12-10 00:00:00 Europe/Prague");
    }
}
