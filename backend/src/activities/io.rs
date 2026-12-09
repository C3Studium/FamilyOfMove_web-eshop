//! Nastavení aktivit ke stažení a k nahrání — jeden formát JSON (`valeecom.activities.setup`, verze 1).
//!
//! - `GET /admin/activities/exports/setup.json` → `{url, filename}` (podepsaný odkaz, jako ostatní exporty),
//! - `POST /admin/activities/import` `{data: <setup>, dry_run?: bool}` → co se založilo / změnilo / přeskočilo.
//!
//! Klíče místo id: kroužek, skupina a tábor mají `key` (z něj pevné id `aclub_<key>`, `agrp_<key>`,
//! `acamp_<key>`), sezóna `code` (`2026/27` → `aseas_2026_27`). Import je opakovatelný: stejný soubor
//! podruhé nic nezdvojí, jen přepíše hodnoty. Částky v souboru jsou v Kč. Dny slotů `po…ne` nebo 1–7.
//! Data z webu klienta (`tools/fom-web-setup.json`) jdou nahrát tímtéž — klient nic nepřepisuje ručně.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::State,
    response::Response,
    routing::post,
    Extension, Router,
};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use super::{body_obj, db_err, err, json_query, kc_i, num, ok, ActCtx};
use crate::{error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;

pub const FORMAT: &str = "valeecom.activities.setup";

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/import", post(import))
}

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.clone(), Value::Null => String::new(), o => o.to_string() }
}

fn opt(v: &Value) -> Option<String> {
    v.as_str().map(str::trim).filter(|x| !x.is_empty()).map(String::from)
}

fn minor(v: &Value) -> Option<i64> {
    v.as_f64().map(|k| (k * 100.0).round() as i64)
}

fn key_ok(k: &str) -> bool {
    !k.is_empty() && k.len() <= 60 && k.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

pub fn season_id(code: &str) -> String {
    format!("aseas_{}", code.replace(['/', ' '], "_"))
}

const DAYS: [&str; 7] = ["po", "út", "st", "čt", "pá", "so", "ne"];

fn weekday(v: &Value) -> Option<i16> {
    if let Some(n) = v.as_i64().filter(|n| (1..=7).contains(n)) {
        return Some(n as i16);
    }
    let k: String = super::docs::slug(&s(v)).chars().take(2).collect();
    DAYS.iter().position(|d| super::docs::slug(d) == k).map(|i| i as i16 + 1)
}

#[derive(Default)]
struct Report {
    created: Vec<String>,
    updated: Vec<String>,
    skipped: Vec<String>,
}

impl Report {
    fn note(&mut self, existed: bool, what: String) {
        if existed { self.updated.push(what) } else { self.created.push(what) }
    }
}

async fn exists(db: &PgPool, table: &str, col: &str, id: &str) -> Result<bool, ApiError> {
    sqlx::query_scalar::<_, bool>(&format!("select exists(select 1 from {table} where {col} = $1)")).bind(id).fetch_one(db).await.map_err(db_err)
}

/// Upsert jedné řádky přes `jsonb_populate_record` (sloupce z objektu, typy převede Postgres).
async fn upsert(db: &PgPool, table: &str, key_col: &str, f: &Map<String, Value>) -> Result<(), ApiError> {
    let cols: Vec<String> = f.keys().map(|k| format!("\"{k}\"")).collect();
    let set: Vec<String> = f.keys().filter(|k| *k != key_col).map(|k| format!("\"{k}\" = excluded.\"{k}\"")).collect();
    let sql = format!(
        "insert into {table} ({c}) select {c} from jsonb_populate_record(null::{table}, $1) on conflict ({key_col}) do update set {s}{u}",
        c = cols.join(", "),
        s = set.join(", "),
        u = if table == "act_sequence" { "" } else { ", updated_at = now()" }
    );
    sqlx::query(&sql).bind(Value::Object(f.clone())).execute(db).await.map_err(db_err)?;
    Ok(())
}

pub async fn apply(db: &PgPool, data: &Value) -> Result<Value, ApiError> {
    if data["format"].as_str().is_some_and(|f| f != FORMAT) {
        return Err(ApiError::Invalid(format!("Soubor není ve formátu {FORMAT}.")));
    }
    let mut rep = Report::default();

    // Nastavení spolku.
    if let Some(st) = data["settings"].as_object() {
        let mut f = Map::new();
        f.insert("id".into(), json!("fom"));
        for k in ["org_name", "org_ico", "org_address", "org_registry", "org_email", "org_phone", "org_web", "signer_name", "signer_role", "coach_qualification", "bank_account", "bank_iban", "bank_name", "vat_note", "notify_email"] {
            if let Some(v) = st.get(k).filter(|v| !v.is_null()) {
                f.insert(k.into(), v.clone());
            }
        }
        for k in ["payment_due_days", "reminder_days_before"] {
            if let Some(v) = st.get(k).and_then(Value::as_i64) {
                f.insert(k.into(), json!(v));
            }
        }
        if let Some(list) = st.get("checklist").and_then(Value::as_array) {
            let items: Vec<Value> = list.iter().filter_map(|x| opt(x).or_else(|| opt(&x["label"])).map(|l| (l, x)))
                .enumerate().map(|(i, (l, x))| json!({ "id": opt(&x["id"]).unwrap_or_else(|| format!("c{}", i + 1)), "label": l })).collect();
            f.insert("checklist_template".into(), Value::Array(items));
        }
        upsert(db, "act_settings", "id", &f).await?;
        rep.updated.push("nastavení spolku".into());
    }

    // Trenéři (bez e-mailu se trenér nepřihlásí → přeskočit a říct proč).
    let mut staff_by_name: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for r in sqlx::query("select id, name from act_staff where deleted_at is null").fetch_all(db).await.map_err(db_err)? {
        staff_by_name.insert(r.get::<String, _>("name").to_lowercase(), r.get("id"));
    }
    for st in data["staff"].as_array().cloned().unwrap_or_default() {
        let name = s(&st["name"]).trim().to_string();
        let Some(email) = opt(&st["email"]).map(|e| e.to_lowercase()) else {
            rep.skipped.push(format!("trenér {name}: chybí e-mail (doplňte ho ve Studiu → Nastavení → Trenéři)"));
            continue;
        };
        let id: Option<String> = sqlx::query_scalar("select id from act_staff where email = $1").bind(&email).fetch_optional(db).await.map_err(db_err)?;
        let existed = id.is_some();
        let id = id.unwrap_or_else(|| ids::entity_id("astf"));
        let mut f = Map::new();
        f.insert("id".into(), json!(id));
        f.insert("email".into(), json!(email));
        f.insert("name".into(), json!(name));
        for k in ["phone", "qualification"] {
            if let Some(v) = opt(&st[k]) { f.insert(k.into(), json!(v)); }
        }
        f.insert("active".into(), json!(st["active"].as_bool().unwrap_or(true)));
        upsert(db, "act_staff", "id", &f).await?;
        staff_by_name.insert(name.to_lowercase(), id);
        rep.note(existed, format!("trenér {name}"));
    }

    // Sezóny a volna.
    for se in data["seasons"].as_array().cloned().unwrap_or_default() {
        let code = s(&se["code"]);
        if code.is_empty() {
            rep.skipped.push("sezóna bez kódu".into());
            continue;
        }
        let id = season_id(&code);
        let existed = exists(db, "act_season", "id", &id).await?;
        if se["current"].as_bool() == Some(true) {
            sqlx::query("update act_season set current = false where current and id <> $1").bind(&id).execute(db).await.map_err(db_err)?;
        }
        let mut f = Map::new();
        f.insert("id".into(), json!(id));
        f.insert("code".into(), json!(code));
        f.insert("title".into(), json!(opt(&se["title"]).unwrap_or_else(|| format!("Sezóna {code}"))));
        for k in ["starts_on", "ends_on", "lessons_start_on"] {
            if let Some(v) = opt(&se[k]) { f.insert(k.into(), json!(v)); }
        }
        for (h, a, b) in [("h1", "h1_starts_on", "h1_ends_on"), ("h2", "h2_starts_on", "h2_ends_on")] {
            if let Some(arr) = se[h].as_array().filter(|a| a.len() == 2) {
                f.insert(a.into(), arr[0].clone());
                f.insert(b.into(), arr[1].clone());
            }
        }
        f.insert("registration_open".into(), json!(se["registration_open"].as_bool().unwrap_or(false)));
        f.insert("current".into(), json!(se["current"].as_bool().unwrap_or(false)));
        upsert(db, "act_season", "id", &f).await?;
        rep.note(existed, format!("sezóna {code}"));
        if let Some(cl) = se["closures"].as_array() {
            // Volna sezóny se nahradí tím, co je v souboru.
            sqlx::query("delete from act_closure where season_id = $1 and group_id is null").bind(&id).execute(db).await.map_err(db_err)?;
            for c in cl {
                sqlx::query("insert into act_closure (id, season_id, from_on, to_on, label) values ($1, $2, $3::date, $4::date, $5)")
                    .bind(ids::entity_id("aclo")).bind(&id).bind(s(&c["from_on"])).bind(opt(&c["to_on"]).unwrap_or_else(|| s(&c["from_on"]))).bind(s(&c["label"]))
                    .execute(db).await.map_err(db_err)?;
            }
            if !cl.is_empty() {
                rep.updated.push(format!("volna sezóny {code}: {}", cl.len()));
            }
        }
    }

    // Kroužky, skupiny a sloty.
    let mut groups_touched = Vec::new();
    for club in data["clubs"].as_array().cloned().unwrap_or_default() {
        let key = s(&club["key"]);
        if !key_ok(&key) {
            rep.skipped.push(format!("kroužek „{}“: key jen malá písmena, číslice, - a _", s(&club["title"])));
            continue;
        }
        let cid = format!("aclub_{key}");
        let existed = exists(db, "act_club", "id", &cid).await?;
        let mut prices = Map::new();
        if let Some(p) = club["prices"].as_object() {
            for (n, v) in p {
                prices.insert(n.clone(), json!({ "term": minor(&v["term"]), "year": minor(&v["year"]) }));
            }
        }
        let mut f = Map::new();
        f.insert("id".into(), json!(cid));
        f.insert("title".into(), club["title"].clone());
        f.insert("key".into(), json!(opt(&club["section"]).unwrap_or_else(|| "krouzky".into())));
        f.insert("description".into(), club["description"].clone());
        f.insert("prices".into(), Value::Object(prices));
        f.insert("insurable".into(), json!(club["insurable"].as_bool().unwrap_or(true)));
        f.insert("deleted_at".into(), Value::Null);
        upsert(db, "act_club", "id", &f).await?;
        rep.note(existed, format!("kroužek {}", s(&club["title"])));
        for (i, g) in club["groups"].as_array().cloned().unwrap_or_default().iter().enumerate() {
            let gkey = s(&g["key"]);
            if !key_ok(&gkey) {
                rep.skipped.push(format!("skupina „{}“: chybí platný key", s(&g["name"])));
                continue;
            }
            let gid = format!("agrp_{gkey}");
            let sid = season_id(&s(&g["season"]));
            if !exists(db, "act_season", "id", &sid).await? {
                rep.skipped.push(format!("skupina {}: sezóna {} v souboru ani v databázi není", s(&g["name"]), s(&g["season"])));
                continue;
            }
            let gexisted = exists(db, "act_group", "id", &gid).await?;
            let mut f = Map::new();
            f.insert("id".into(), json!(gid));
            f.insert("club_id".into(), json!(cid));
            f.insert("season_id".into(), json!(sid));
            f.insert("name".into(), g["name"].clone());
            for k in ["level", "age_label", "venue_name", "venue_short"] {
                f.insert(k.into(), json!(opt(&g[k]).unwrap_or_default()));
            }
            f.insert("level".into(), g["level"].clone());
            for k in ["age_min", "age_max", "capacity"] {
                f.insert(k.into(), g[k].clone());
            }
            // Stav (otevřená / uzavřená) se nastaví jen u nové skupiny — import nepřepisuje provoz.
            if !gexisted {
                f.insert("state".into(), json!(opt(&g["state"]).unwrap_or_else(|| "open".into())));
            }
            f.insert("waitlist".into(), json!(g["waitlist"].as_bool().unwrap_or(true)));
            f.insert("auto_confirm".into(), json!(g["auto_confirm"].as_bool().unwrap_or(false)));
            f.insert("public".into(), json!(g["public"].as_bool().unwrap_or(true)));
            f.insert("sort".into(), json!(g["sort"].as_i64().unwrap_or(i as i64 + 1)));
            f.insert("deleted_at".into(), Value::Null);
            upsert(db, "act_group", "id", &f).await?;
            rep.note(gexisted, format!("skupina {}", s(&g["name"])));
            if let Some(slots) = g["slots"].as_array() {
                let mut keep = Vec::new();
                for sl in slots {
                    let Some(wd) = weekday(&sl["day"]) else {
                        rep.skipped.push(format!("skupina {}: neznámý den „{}“", s(&g["name"]), s(&sl["day"])));
                        continue;
                    };
                    let from = s(&sl["from"]);
                    // Stejný den a začátek = tentýž slot (přihlášky na něj odkazují id).
                    let found: Option<String> = sqlx::query_scalar("select id from act_group_slot where group_id = $1 and weekday = $2 and starts_time = $3::time limit 1")
                        .bind(&gid).bind(wd).bind(&from).fetch_optional(db).await.map_err(db_err)?;
                    let slid = found.unwrap_or_else(|| format!("aslot_{gkey}_{wd}_{}", from.replace(':', "")));
                    sqlx::query(
                        "insert into act_group_slot (id, group_id, weekday, starts_time, ends_time) values ($1, $2, $3, $4::time, $5::time)
                         on conflict (id) do update set weekday = excluded.weekday, starts_time = excluded.starts_time, ends_time = excluded.ends_time, updated_at = now()",
                    )
                    .bind(&slid).bind(&gid).bind(wd).bind(&from).bind(s(&sl["to"])).execute(db).await.map_err(db_err)?;
                    keep.push(slid);
                }
                // Staré sloty pryč, jen když na nich nevisí proběhlé tréninky ani přihlášky.
                sqlx::query(
                    "delete from act_session se where se.group_id = $1 and se.state = 'scheduled' and se.on_date > current_date and not (se.slot_id = any($2))
                       and not exists (select 1 from act_attendance a where a.session_id = se.id)",
                ).bind(&gid).bind(&keep).execute(db).await.map_err(db_err)?;
                sqlx::query(
                    "delete from act_group_slot sl where sl.group_id = $1 and not (sl.id = any($2))
                       and not exists (select 1 from act_session se where se.slot_id = sl.id)
                       and not exists (select 1 from act_registration r where sl.id = any(r.slot_ids))",
                ).bind(&gid).bind(&keep).execute(db).await.map_err(db_err)?;
            }
            if let Some(coaches) = g["coaches"].as_array() {
                for (j, c) in coaches.iter().enumerate() {
                    match staff_by_name.get(&s(c).to_lowercase()) {
                        Some(sid_) => {
                            sqlx::query("insert into act_group_staff (group_id, staff_id, role) values ($1, $2, $3) on conflict do nothing")
                                .bind(&gid).bind(sid_).bind(if j == 0 { "lead" } else { "assistant" }).execute(db).await.map_err(db_err)?;
                        }
                        None => rep.skipped.push(format!("skupina {}: trenér {} zatím není (bez e-mailu)", s(&g["name"]), s(c))),
                    }
                }
            }
            groups_touched.push(gid);
        }
    }

    // Tábory.
    for c in data["camps"].as_array().cloned().unwrap_or_default() {
        let key = s(&c["key"]);
        if !key_ok(&key) {
            rep.skipped.push(format!("tábor „{}“: chybí platný key", s(&c["title"])));
            continue;
        }
        let id = format!("acamp_{key}");
        let existed = exists(db, "act_camp", "id", &id).await?;
        let mut f = Map::new();
        f.insert("id".into(), json!(id));
        for k in ["title", "short", "starts_on", "ends_on", "daily_time", "place", "address", "age_min", "age_max", "age_label", "balance_due_on", "full_payment_after", "includes",
                  "required_docs", "cancellation_tiers", "tshirt_sizes", "info_sections", "deposit_due_days", "capacity"] {
            if !c[k].is_null() { f.insert(k.into(), c[k].clone()); }
        }
        if let Some(list) = c["includes"].as_array() {
            f.insert("includes".into(), json!(list.iter().map(s).collect::<Vec<_>>().join(", ")));
        }
        f.insert("kind".into(), json!(if c["kind"] == "day" || c["kind"] == "daycamp" { "day" } else { "residential" }));
        // Stav tábora (předregistrace → platby → …) se nastaví jen u nového — import nepřepisuje provoz.
        if !existed {
            f.insert("state".into(), json!(opt(&c["state"]).unwrap_or_else(|| "draft".into())));
        }
        f.insert("price_minor".into(), json!(minor(&c["price"]).unwrap_or(0)));
        f.insert("member_price_minor".into(), json!(minor(&c["member_price"])));
        f.insert("deposit_minor".into(), json!(minor(&c["deposit"])));
        f.insert("public".into(), json!(c["public"].as_bool().unwrap_or(true)));
        f.insert("deleted_at".into(), Value::Null);
        upsert(db, "act_camp", "id", &f).await?;
        rep.note(existed, format!("tábor {}", s(&c["title"])));
    }

    // Pojišťovny.
    for i in data["insurers"].as_array().cloned().unwrap_or_default() {
        let code = s(&i["code"]);
        if code.is_empty() { continue; }
        let existed = exists(db, "act_insurer", "code", &code).await?;
        let mut f = Map::new();
        f.insert("code".into(), json!(code));
        f.insert("short".into(), json!(opt(&i["short"]).unwrap_or_else(|| code.clone())));
        f.insert("name".into(), json!(opt(&i["name"]).unwrap_or_else(|| code.clone())));
        f.insert("amount_minor".into(), json!(minor(&i["amount"]).unwrap_or(0)));
        f.insert("how".into(), json!(opt(&i["how"]).unwrap_or_default()));
        f.insert("own_form".into(), json!(i["own_form"].as_bool().unwrap_or(false)));
        f.insert("year".into(), json!(i["year"].as_i64().unwrap_or(chrono::Datelike::year(&super::today()) as i64)));
        f.insert("source_url".into(), i["source_url"].clone());
        f.insert("active".into(), json!(i["active"].as_bool().unwrap_or(true)));
        upsert(db, "act_insurer", "code", &f).await?;
        rep.note(existed, format!("pojišťovna {code}"));
    }

    let mut sessions = 0;
    for g in &groups_touched {
        sessions += super::sessions::generate_for_group(db, g).await?;
    }
    Ok(json!({ "created": rep.created, "updated": rep.updated, "skipped": rep.skipped, "sessions_generated": sessions }))
}

async fn import(State(st): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let data = b.get("data").cloned().unwrap_or(Value::Object(b.clone()));
        let dry = b.get("dry_run").and_then(Value::as_bool).unwrap_or(false);
        let db = super::act_db(&st);
        if dry {
            // Na zkoušku: jen co soubor obsahuje (nic se nezapíše).
            return Ok(json!({ "dry_run": true, "message": "Zkouška importu: soubor je čitelný.", "counts": {
                "clubs": data["clubs"].as_array().map(|a| a.len()), "camps": data["camps"].as_array().map(|a| a.len()),
                "seasons": data["seasons"].as_array().map(|a| a.len()), "staff": data["staff"].as_array().map(|a| a.len()),
                "insurers": data["insurers"].as_array().map(|a| a.len()) } }));
        }
        let rep = apply(db, &data).await?;
        super::audit(db, &ctx, "setup.import", "setup", "", json!({ "created": rep["created"], "skipped": rep["skipped"] })).await;
        Ok(rep)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Celé nastavení ve formátu importu (pro `exports/setup.json`).
pub async fn export(db: &PgPool) -> Result<Value, ApiError> {
    let st = json_query(db, "select * from act_settings where id = 'fom'", &[]).await?.into_iter().next().unwrap_or(json!({}));
    let mut settings = Map::new();
    for k in ["org_name", "org_ico", "org_address", "org_registry", "org_email", "org_phone", "org_web", "signer_name", "signer_role", "coach_qualification", "bank_account", "bank_iban", "bank_name", "vat_note", "notify_email", "payment_due_days", "reminder_days_before"] {
        settings.insert(k.into(), st[k].clone());
    }
    settings.insert("checklist".into(), json!(st["checklist_template"].as_array().cloned().unwrap_or_default().iter().map(|i| json!({ "id": i["id"], "label": i["label"] })).collect::<Vec<_>>()));
    let staff = json_query(db, "select name, email, phone, qualification, active from act_staff where deleted_at is null order by name", &[]).await?;
    let mut seasons = Vec::new();
    for se in json_query(db, "select id, code, title, starts_on::text, ends_on::text, lessons_start_on::text, h1_starts_on::text as h1a, h1_ends_on::text as h1b, h2_starts_on::text as h2a, h2_ends_on::text as h2b, registration_open, current from act_season order by starts_on", &[]).await? {
        let closures = json_query(db, "select from_on::text, to_on::text, label from act_closure where season_id = $1 and group_id is null order by from_on", &[s(&se["id"])]).await?;
        seasons.push(json!({ "code": se["code"], "title": se["title"], "starts_on": se["starts_on"], "ends_on": se["ends_on"], "lessons_start_on": se["lessons_start_on"],
            "h1": [se["h1a"], se["h1b"]], "h2": [se["h2a"], se["h2b"]], "registration_open": se["registration_open"], "current": se["current"], "closures": closures }));
    }
    let mut clubs = Vec::new();
    for c in json_query(db, "select * from act_club where deleted_at is null order by title", &[]).await? {
        let mut prices = Map::new();
        if let Some(p) = c["prices"].as_object() {
            for (n, v) in p {
                prices.insert(n.clone(), json!({ "term": kc_i(num(&v["term"])), "year": kc_i(num(&v["year"])) }));
            }
        }
        let mut groups = Vec::new();
        for g in json_query(db, "select g.*, s.code as season from act_group g join act_season s on s.id = g.season_id where g.club_id = $1 and g.deleted_at is null order by g.sort, g.name", &[s(&c["id"])]).await? {
            let slots = json_query(db, "select weekday, to_char(starts_time, 'HH24:MI') as \"from\", to_char(ends_time, 'HH24:MI') as \"to\" from act_group_slot where group_id = $1 and (valid_to is null or valid_to >= current_date) order by weekday, starts_time", &[s(&g["id"])]).await?;
            let coaches: Vec<Value> = json_query(db, "select st.name from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = $1 order by gs.role, st.name", &[s(&g["id"])]).await?.into_iter().map(|x| x["name"].clone()).collect();
            groups.push(json!({
                "key": s(&g["id"]).trim_start_matches("agrp_"), "season": g["season"], "name": g["name"], "level": g["level"], "age_label": g["age_label"], "age_min": g["age_min"], "age_max": g["age_max"],
                "venue_name": g["venue_name"], "venue_short": g["venue_short"], "capacity": g["capacity"], "state": g["state"], "waitlist": g["waitlist"], "auto_confirm": g["auto_confirm"], "public": g["public"], "sort": g["sort"],
                "slots": slots.iter().map(|x| json!({ "day": DAYS[(num(&x["weekday"]) as usize).clamp(1, 7) - 1], "from": x["from"], "to": x["to"] })).collect::<Vec<_>>(),
                "coaches": coaches,
            }));
        }
        clubs.push(json!({ "key": s(&c["id"]).trim_start_matches("aclub_"), "title": c["title"], "section": c["key"], "description": c["description"], "insurable": c["insurable"], "prices": prices, "groups": groups }));
    }
    let camps: Vec<Value> = json_query(db, "select *, starts_on::text as s_on, ends_on::text as e_on, balance_due_on::text as bal, full_payment_after::text as fpa from act_camp where deleted_at is null order by starts_on", &[]).await?
        .into_iter()
        .map(|c| json!({
            "key": s(&c["id"]).trim_start_matches("acamp_"), "title": c["title"], "short": c["short"], "kind": c["kind"], "state": c["state"], "starts_on": c["s_on"], "ends_on": c["e_on"],
            "daily_time": c["daily_time"], "place": c["place"], "address": c["address"], "age_min": c["age_min"], "age_max": c["age_max"], "age_label": c["age_label"], "capacity": c["capacity"],
            "price": kc_i(num(&c["price_minor"])), "member_price": if c["member_price_minor"].is_null() { Value::Null } else { kc_i(num(&c["member_price_minor"])) },
            "deposit": if c["deposit_minor"].is_null() { Value::Null } else { kc_i(num(&c["deposit_minor"])) }, "deposit_due_days": c["deposit_due_days"], "balance_due_on": c["bal"], "full_payment_after": c["fpa"],
            "includes": c["includes"], "required_docs": c["required_docs"], "cancellation_tiers": c["cancellation_tiers"], "tshirt_sizes": c["tshirt_sizes"], "info_sections": c["info_sections"], "public": c["public"],
        }))
        .collect();
    let insurers: Vec<Value> = json_query(db, "select * from act_insurer order by code", &[]).await?
        .into_iter()
        .map(|i| json!({ "code": i["code"], "short": i["short"], "name": i["name"], "amount": kc_i(num(&i["amount_minor"])), "how": i["how"], "own_form": i["own_form"], "year": i["year"], "source_url": i["source_url"], "active": i["active"] }))
        .collect();
    Ok(json!({ "format": FORMAT, "version": 1, "exported_at": chrono::Utc::now().to_rfc3339(), "settings": settings, "staff": staff, "seasons": seasons, "clubs": clubs, "camps": camps, "insurers": insurers }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days() {
        assert_eq!(weekday(&json!("st")), Some(3));
        assert_eq!(weekday(&json!("Čtvrtek")), Some(4));
        assert_eq!(weekday(&json!("čt")), Some(4));
        assert_eq!(weekday(&json!(7)), Some(7));
        assert_eq!(weekday(&json!("xx")), None);
        assert_eq!(season_id("2026/27"), "aseas_2026_27");
    }
}
