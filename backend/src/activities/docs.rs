//! PDF doklady aktivit: prezenční listina skupiny a tréninku, checklist tréninku, potvrzení pro
//! pojišťovnu, doklad o zaplacení, přihláška na kroužek a na tábor.
//!
//! Obsah skládá Rust z bloků, vykresluje storefront (`document: "activity-doc"`,
//! `storefront/src/lib/pdf/activity-doc.ts`). Studio dostane `{url, filename}` = podepsaný odkaz
//! na 5 minut (`/activities/files/{token}`); PDF se vyrobí až při otevření odkazu, takže je vždy
//! z aktuálních dat. Doklady rodiče (`act_document`) se vykreslují ze zmrazených údajů dokladu.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, State},
    response::Response,
    routing::{get, post},
    Extension, Router,
};
use chrono::{Datelike, NaiveDate};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use super::{admin::may_group, body_obj, db_err, err, json_query, num, ok, ActCtx};
use crate::{error::ApiError, AppState};

type St = State<Arc<AppState>>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/groups/{id}/attendance-sheet", post(group_sheet))
        .route("/admin/activities/groups/{id}/roster", post(group_roster))
        .route("/admin/activities/sessions/{id}/attendance-sheet", post(session_sheet))
        .route("/admin/activities/sessions/{id}/checklist-pdf", post(checklist_pdf))
        .route("/admin/activities/documents/{id}", get(document_link))
}

// ── pomocné ──────────────────────────────────────────────────────────────────

const WEEKDAY_FULL: [&str; 7] = ["pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota", "neděle"];

pub fn date_cs(d: NaiveDate) -> String {
    format!("{}. {}. {}", d.day(), d.month(), d.year())
}

fn parse_date(v: &Value) -> Option<NaiveDate> {
    v.as_str().and_then(|s| NaiveDate::parse_from_str(&s[..s.len().min(10)], "%Y-%m-%d").ok())
}

fn date_cs_v(v: &Value) -> String {
    parse_date(v).map(date_cs).unwrap_or_default()
}

/// Bez diakritiky a mezer — pro název souboru.
pub fn slug(s: &str) -> String {
    let map = |c: char| match c {
        'á' | 'Á' => 'a', 'č' | 'Č' => 'c', 'ď' | 'Ď' => 'd', 'é' | 'É' | 'ě' | 'Ě' => 'e', 'í' | 'Í' => 'i', 'ň' | 'Ň' => 'n',
        'ó' | 'Ó' => 'o', 'ř' | 'Ř' => 'r', 'š' | 'Š' => 's', 'ť' | 'Ť' => 't', 'ú' | 'Ú' | 'ů' | 'Ů' => 'u', 'ý' | 'Ý' => 'y', 'ž' | 'Ž' => 'z',
        c if c.is_ascii_alphanumeric() => c.to_ascii_lowercase(),
        _ => '-',
    };
    let raw: String = s.chars().map(map).collect();
    raw.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-")
}

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.clone(), Value::Null => String::new(), o => o.to_string() }
}

/// Hlavička spolku z nastavení: `{name, lines}` + celé nastavení.
async fn org(db: &PgPool) -> Result<(Value, Value), ApiError> {
    let st = json_query(db, "select * from act_settings where id = 'fom'", &[]).await?.into_iter().next().unwrap_or(json!({}));
    let mut lines = Vec::new();
    let a = [s(&st["org_address"]), if s(&st["org_ico"]).is_empty() { String::new() } else { format!("IČO {}", s(&st["org_ico"])) }];
    let a: Vec<String> = a.into_iter().filter(|x| !x.is_empty()).collect();
    if !a.is_empty() { lines.push(a.join(" · ")); }
    if !s(&st["org_registry"]).is_empty() { lines.push(format!("Spolek zapsaný ve spolkovém rejstříku, {}", s(&st["org_registry"]))); }
    let c: Vec<String> = [s(&st["org_email"]), s(&st["org_phone"]), s(&st["org_web"])].into_iter().filter(|x| !x.is_empty()).collect();
    if !c.is_empty() { lines.push(c.join(" · ")); }
    let name = if s(&st["org_name"]).is_empty() { "Family of move, z.s.".to_string() } else { s(&st["org_name"]) };
    Ok((json!({ "name": name, "lines": lines }), st))
}

fn signer(st: &Value) -> Value {
    let label = if s(&st["signer_role"]).is_empty() { "Za spolek".to_string() } else { format!("Za spolek — {}", s(&st["signer_role"])) };
    json!({ "label": label, "name": st["signer_name"] })
}

/// Jména trenérů / správců u záznamů (`staff:<id>`, `owner:<email>`).
async fn actor_name(db: &PgPool, actor: &str) -> String {
    if let Some(id) = actor.strip_prefix("staff:").or_else(|| actor.starts_with("astf_").then_some(actor)) {
        if let Ok(Some(n)) = sqlx::query_scalar::<_, String>("select name from act_staff where id = $1").bind(id).fetch_optional(db).await {
            return n;
        }
    }
    actor.strip_prefix("owner:").or_else(|| actor.strip_prefix("user:")).unwrap_or(actor).to_string()
}

async fn group_coaches(db: &PgPool, group_id: &str) -> Result<Vec<String>, ApiError> {
    sqlx::query_scalar("select st.name from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = $1 order by gs.role, st.name")
        .bind(group_id).fetch_all(db).await.map_err(db_err)
}

fn period_label(p: &str) -> &'static str {
    match p { "h1" => "1. pololetí", "h2" => "2. pololetí", "month" => "měsíc", _ => "celý rok" }
}

// ── prezenční listina skupiny ────────────────────────────────────────────────

async fn grid_doc(db: &PgPool, group_id: &str, period: &str, month: Option<&str>) -> Result<Value, ApiError> {
    let (orgv, _) = org(db).await?;
    let g = sqlx::query("select g.name, g.venue_short, g.venue_name, c.title as club, s.code from act_group g join act_club c on c.id = g.club_id join act_season s on s.id = g.season_id where g.id = $1")
        .bind(group_id).fetch_optional(db).await.map_err(db_err)?.ok_or_else(|| ApiError::NotFound(format!("Skupina {group_id} nenalezena.")))?;
    let grid = super::sessions::attendance_grid_json(db, group_id, period, month).await?;
    let slot_ids: Vec<String> = sqlx::query_scalar("select id from act_group_slot where group_id = $1").bind(group_id).fetch_all(db).await.map_err(db_err)?;
    let coaches = group_coaches(db, group_id).await?;
    let dates: Vec<String> = grid["dates"].as_array().cloned().unwrap_or_default().iter().map(|d| parse_date(d).map(|d| format!("{}. {}.", d.day(), d.month())).unwrap_or_default()).collect();
    let rows = grid["rows"].as_array().cloned().unwrap_or_default();
    let mark = |m: &Value| match m.as_str() { Some("present") => "P", Some("absent") => "A", Some("excused") => "O", _ => "" };
    let mut blocks = Vec::new();
    const CHUNK: usize = 22;
    let chunks: Vec<(usize, usize)> = if dates.is_empty() { vec![(0, 0)] } else { (0..dates.len()).step_by(CHUNK).map(|a| (a, (a + CHUNK).min(dates.len()))).collect() };
    for (ci, (a, b)) in chunks.iter().enumerate() {
        if chunks.len() > 1 {
            blocks.push(json!({ "type": "heading", "text": format!("Tréninky {}–{}", a + 1, b) }));
        }
        let mut cols = vec![json!({ "label": "Jméno", "weight": 7 })];
        for d in &dates[*a..*b] {
            cols.push(json!({ "label": d, "weight": 1.4, "mark": true }));
        }
        let last = ci + 1 == chunks.len();
        if last {
            cols.push(json!({ "label": "Účast", "weight": 2, "align": "right" }));
        }
        let trs: Vec<Value> = rows
            .iter()
            .map(|r| {
                let marks = r["marks"].as_array().cloned().unwrap_or_default();
                let mut cells = vec![json!({ "text": s(&r["name"]), "bold": true })];
                for m in &marks[*a..*b.min(&marks.len())] {
                    cells.push(json!(mark(m)));
                }
                if last {
                    let held = marks.iter().filter(|m| !m.is_null()).count();
                    let present = marks.iter().filter(|m| m.as_str() == Some("present")).count();
                    cells.push(json!(if held == 0 { "—".to_string() } else { format!("{} %", (100 * present + held / 2) / held) }));
                }
                Value::Array(cells)
            })
            .collect();
        blocks.push(json!({ "type": "table", "columns": cols, "rows": trs, "zebra": true }));
    }
    if rows.is_empty() {
        blocks.push(json!({ "type": "text", "text": "Ve skupině zatím nejsou potvrzené děti.", "muted": true }));
    }
    blocks.push(json!({ "type": "signatures", "items": [{ "label": "Trenér", "name": coaches.first() }, { "label": "Datum" }] }));
    let when = match (parse_date(&grid["from"]), parse_date(&grid["to"])) { (Some(f), Some(t)) => format!("{} – {}", date_cs(f), date_cs(t)), _ => String::new() };
    Ok(json!({
        "orientation": "landscape",
        "org": orgv,
        "kicker": "Prezenční listina kroužku",
        "title": format!("{} · {}", g.get::<String, _>("club"), g.get::<String, _>("name")),
        "subtitle": [
            format!("Sezóna {} · {} · {}", g.get::<String, _>("code"), period_label(period), when),
            format!("{} · {}", super::money::slots_text(db, &slot_ids).await?, g.get::<String, _>("venue_name")),
            if coaches.is_empty() { String::new() } else { format!("Trenéři: {}", coaches.join(", ")) },
        ],
        "blocks": blocks,
        "legend": "P (fajfka) = přítomen · A = nepřítomen · O = omluven · prázdné = nezapsáno. Zrušené tréninky v listině nejsou.",
    }))
}

// ── listina jednoho tréninku a checklist ─────────────────────────────────────

async fn session_head(db: &PgPool, id: &str) -> Result<(Value, Value, String, Vec<String>, String), ApiError> {
    let detail = super::sessions::session_json(db, id).await?;
    let se = detail["session"].clone();
    let gid = s(&se["group_id"]);
    let coaches = group_coaches(db, &gid).await?;
    let d = parse_date(&se["date"]);
    let when = format!(
        "{} {} · {}–{} · {}",
        d.map(|d| WEEKDAY_FULL[d.weekday().num_days_from_monday() as usize]).unwrap_or(""),
        d.map(date_cs).unwrap_or_default(),
        s(&se["from"]),
        s(&se["to"]),
        s(&se["place"])
    );
    Ok((detail, se, when, coaches, gid))
}

async fn session_doc(db: &PgPool, id: &str) -> Result<Value, ApiError> {
    let (orgv, _) = org(db).await?;
    let (detail, se, when, coaches, _) = session_head(db, id).await?;
    let rows: Vec<Value> = detail["children"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|c| {
            let st = match c["status"].as_str() { Some("present") => "P", Some("absent") => "A", Some("excused") => "O", _ => "" };
            let contacts = c["contacts"].as_array().cloned().unwrap_or_default().iter().take(2).map(|k| format!("{}\n{}", s(&k["name"]), s(&k["tel"]))).collect::<Vec<_>>().join("\n");
            json!([null, { "text": s(&c["name"]), "bold": true }, s(&c["age"]), st, s(&c["health"]), contacts])
        })
        .collect();
    let mut sub = vec![when];
    if se["state"] == "cancelled" {
        sub.push(format!("ZRUŠENO: {}", s(&se["cancel_reason"])));
    }
    if !coaches.is_empty() {
        sub.push(format!("Trenéři: {}", coaches.join(", ")));
    }
    Ok(json!({
        "org": orgv,
        "kicker": "Docházka tréninku",
        "title": s(&se["group"]),
        "subtitle": sub,
        "blocks": [
            { "type": "table", "checkbox": true, "row_height": 26,
              "columns": [{ "label": "", "weight": 0.7 }, { "label": "Jméno", "weight": 4 }, { "label": "Věk", "weight": 0.9, "align": "center" },
                          { "label": "Stav", "weight": 1, "mark": true }, { "label": "Zdraví", "weight": 4 }, { "label": "Kontakt v nouzi", "weight": 4 }],
              "rows": rows },
            { "type": "fields", "columns": 3, "items": [
                { "label": "Přítomno", "value": s(&se["present"]) }, { "label": "Omluveno", "value": s(&se["excused"]) }, { "label": "Očekáváno", "value": s(&se["expected"]) } ] },
            { "type": "text", "text": format!("Poznámka: {}", if s(&se["note"]).is_empty() { "—".to_string() } else { s(&se["note"]) }), "muted": true },
            { "type": "signatures", "items": [{ "label": "Trenér", "name": coaches.first() }] }
        ],
        "legend": "Políčko vlevo na odškrtnutí při příchodu. Stav: P = přítomen, A = nepřítomen, O = omluven.",
    }))
}

async fn checklist_doc(db: &PgPool, id: &str) -> Result<Value, ApiError> {
    let (orgv, _) = org(db).await?;
    let (detail, se, when, coaches, _) = session_head(db, id).await?;
    let mut items = Vec::new();
    for it in detail["checklist"].as_array().cloned().unwrap_or_default() {
        let meta = if it["done"].as_bool().unwrap_or(false) {
            let who = actor_name(db, &s(&it["by"])).await;
            let at: Option<String> = sqlx::query_scalar("select to_char(($1::timestamptz) at time zone 'Europe/Prague', 'HH24:MI')").bind(s(&it["at"])).fetch_one(db).await.ok().flatten();
            Some(format!("Odškrtl(a) {who}{}", at.map(|t| format!(" v {t}")).unwrap_or_default()))
        } else {
            None
        };
        items.push(json!({ "label": s(&it["label"]), "done": it["done"].as_bool().unwrap_or(false), "meta": meta }));
    }
    let done = items.iter().filter(|i| i["done"] == true).count();
    Ok(json!({
        "org": orgv,
        "kicker": "Checklist tréninku",
        "title": s(&se["group"]),
        "subtitle": [when, format!("Splněno {done} z {}", items.len())],
        "blocks": [
            { "type": "checklist", "items": items },
            { "type": "text", "text": format!("Poznámka trenéra: {}", if s(&se["note"]).is_empty() { "—".to_string() } else { s(&se["note"]) }) },
            { "type": "signatures", "items": [{ "label": "Trenér", "name": coaches.first() }] }
        ],
    }))
}

// ── doklady rodiče (act_document) ────────────────────────────────────────────

fn method_cs(m: &str) -> &str {
    match m { "card" => "kartou", "wallet" => "Apple/Google Pay", "transfer" => "převodem", "cash" => "hotově", o => o }
}

async fn parent_of(s_: &AppState, customer_id: &str) -> Value {
    super::parents(&s_.db, &[customer_id.to_string()]).await.ok().and_then(|m| m.get(customer_id).cloned()).unwrap_or(json!({}))
}

async fn insurance_doc(s_: &AppState, d: &Value) -> Result<Value, ApiError> {
    let db = super::act_db(s_);
    let (orgv, st) = org(db).await?;
    let child = json_query(db, "select ch.first_name || ' ' || ch.last_name as name, ch.birth_date::text as born, ch.insurer_code, i.short, i.name as insurer_name
                                 from act_child ch left join act_insurer i on i.code = ch.insurer_code where ch.id = $1", &[s(&d["child_id"])]).await?
        .into_iter().next().unwrap_or(json!({}));
    let ids: Vec<String> = d["facts"]["charge_ids"].as_array().cloned().unwrap_or_default().iter().map(s).collect();
    let charges = json_query(
        db,
        "select x.no, x.vs, x.kind, x.title, x.subtitle, x.amount_minor, x.paid_at::date::text as paid_on, x.paid_method, x.covers_from::text as covers_from, x.covers_to::text as covers_to,
                c.starts_on::text as camp_from, c.ends_on::text as camp_to
           from act_charge x left join act_registration r on r.id = x.registration_id left join act_camp c on c.id = r.camp_id
          where x.id = any(string_to_array($1, ',')) and x.state = 'paid' order by x.paid_at",
        &[ids.join(",")],
    )
    .await?;
    let total: i64 = charges.iter().map(|c| num(&c["amount_minor"])).sum();
    let camp = charges.iter().any(|c| s(&c["kind"]).starts_with("camp"));
    let from = charges.iter().filter_map(|c| parse_date(&c["covers_from"]).or_else(|| parse_date(&c["camp_from"]))).min();
    let to = charges.iter().filter_map(|c| parse_date(&c["covers_to"]).or_else(|| parse_date(&c["camp_to"]))).max();
    let period = match (from, to) { (Some(f), Some(t)) => format!("{} – {}", date_cs(f), date_cs(t)), _ => String::new() };
    let names: Vec<String> = charges.iter().map(|c| format!("{} ({})", s(&c["title"]), s(&c["subtitle"]))).collect();
    let rows: Vec<Value> = charges
        .iter()
        .map(|c| json!([date_cs_v(&c["paid_on"]), s(&c["title"]), method_cs(&s(&c["paid_method"])), format!("{} · VS {}", s(&c["no"]), s(&c["vs"])), { "text": super::store::fmt_kc(num(&c["amount_minor"])), "bold": true }]))
        .collect();
    let org_name = s(&orgv["name"]);
    let child_name = s(&child["name"]);
    Ok(json!({
        "org": orgv,
        "number": d["number"],
        "kicker": "Pro zdravotní pojišťovnu",
        "title": "Potvrzení o úhradě pohybové aktivity dítěte",
        "subtitle": [format!("Vystaveno {}", date_cs_v(&d["issued_at"]))],
        "blocks": [
            { "type": "fields", "columns": 2, "items": [
                { "label": "Dítě", "value": child_name }, { "label": "Datum narození", "value": date_cs_v(&child["born"]) },
                { "label": "Zdravotní pojišťovna", "value": format!("{} · {} {}", s(&child["insurer_code"]), s(&child["short"]), if s(&child["insurer_name"]).is_empty() { String::new() } else { format!("({})", s(&child["insurer_name"])) }) },
                { "label": "Druh aktivity", "value": if camp { "tábor (pobyt s pohybovým programem)" } else { "pravidelná pohybová aktivita — kroužek" } },
                { "label": "Aktivita", "value": names.join(", ") }, { "label": "Období", "value": period } ] },
            { "type": "heading", "text": "Úhrady" },
            { "type": "table", "columns": [{ "label": "Datum úhrady", "weight": 2 }, { "label": "Za", "weight": 5 }, { "label": "Způsob", "weight": 2 }, { "label": "Doklad", "weight": 3.5 }, { "label": "Částka", "weight": 2, "align": "right" }], "rows": rows },
            { "type": "fields", "columns": 2, "items": [{ "label": "Celkem uhrazeno", "value": super::store::fmt_kc(total) }, { "label": "DPH", "value": s(&st["vat_note"]) }] },
            { "type": "text", "text": format!("Potvrzujeme, že za dítě {child_name} byla spolku {org_name} uhrazena výše uvedená částka za {}. {}", if camp { "účast na táboře" } else { "pravidelnou pohybovou aktivitu" }, s(&st["coach_qualification"])) },
            { "type": "signatures", "items": [signer(&st), { "label": "Razítko" }] }
        ],
    }))
}

pub fn yes(v: &Value) -> &'static str {
    if v.as_bool().unwrap_or(false) || v == "yes" { "ano" } else if v == "partly" { "částečně" } else { "ne" }
}

async fn receipt_doc(s_: &AppState, d: &Value) -> Result<Value, ApiError> {
    let db = super::act_db(s_);
    let (orgv, st) = org(db).await?;
    let c = json_query(db, &format!("{} and x.id = $1", super::money::CHARGE_ROW_SQL), &[s(&d["charge_id"])]).await?.into_iter().next()
        .ok_or_else(|| ApiError::NotFound("Předpis dokladu nenalezen.".into()))?;
    let parent = parent_of(s_, &s(&c["customer_id"])).await;
    let address: Option<String> = sqlx::query_scalar("select nullif(trim(concat_ws(', ', application->'child'->>'address', application->'child'->>'zip', application->'child'->>'city')), '') from act_registration where id = $1")
        .bind(s(&c["registration_id"])).fetch_optional(db).await.ok().flatten().flatten();
    let who = [s(&c["child"]), address.map(|a| format!("bydlištěm {a}")).unwrap_or_default()].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(", ");
    let purpose = format!("{}{}{}", s(&c["title"]), if s(&c["subtitle"]).is_empty() { String::new() } else { format!(" — {}", s(&c["subtitle"])) }, if who.is_empty() { String::new() } else { format!(" ({who})") });
    let r = json!({ "no": d["number"], "date": c["paid_at"], "amount_minor": num(&c["amount_minor"]), "from": s(&parent["name"]), "method": method_cs(&s(&c["paid_method"])),
                    "purpose": purpose, "ref": format!("{} / VS {}", s(&c["no"]), s(&c["vs"])) });
    Ok(super::forms::receipt(&orgv, &st, &r))
}

/// Normalizovaná přihláška (vstup `forms::application`) z `act_registration`.
async fn registration_doc(s_: &AppState, d: &Value) -> Result<Value, ApiError> {
    let db = super::act_db(s_);
    let (orgv, st) = org(db).await?;
    let rid = s(&d["registration_id"]);
    let r = json_query(
        db,
        "select r.*, ch.first_name || ' ' || ch.last_name as child_name, ch.birth_date::text as born, ch.insurer_code, i.short as insurer_short, ch.health_note, ch.contacts,
                ch.consent_photo, ch.consent_alone, ch.consent_share, g.name as group_name, g.venue_name, cl.title as club_title, se.code as season,
                c.title as camp_title, c.kind as camp_kind, c.starts_on::text as camp_from, c.ends_on::text as camp_to, c.place, c.daily_time, c.required_docs, c.cancellation_tiers,
                (select array_agg(distinct gs.weekday) from act_group_slot gs where gs.id = any(r.slot_ids)) as weekdays
           from act_registration r join act_child ch on ch.id = r.child_id left join act_insurer i on i.code = ch.insurer_code
           left join act_group g on g.id = r.group_id left join act_club cl on cl.id = g.club_id
           left join act_season se on se.id = g.season_id left join act_camp c on c.id = r.camp_id where r.id = $1",
        &[rid.clone()],
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(|| ApiError::NotFound(format!("Přihláška {rid} nenalezena.")))?;
    let parent = parent_of(s_, &s(&r["customer_id"])).await;
    let charges = json_query(db, "select no, vs, amount_minor, due_on::text as due_on, title from act_charge where registration_id = $1 and state <> 'void' order by created_at", &[rid.clone()]).await?;
    let payments: Vec<Value> = charges.iter().map(|c| json!([s(&c["no"]), s(&c["title"]), s(&c["vs"]), date_cs_v(&c["due_on"]), { "text": super::store::fmt_kc(num(&c["amount_minor"])), "bold": true }])).collect();
    let app = &r["application"];
    let insurer = [s(&r["insurer_code"]), s(&r["insurer_short"])].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ");
    let mut a = json!({
        "no": r["no"], "created": r["created_at"], "terms_version": r["terms_version"], "payments": payments, "note": app["note"],
        "parent": { "name": parent["name"], "email": parent["email"], "phone": parent["phone"] },
        "consents": { "photo": r["consent_photo"], "alone": r["consent_alone"], "share": r["consent_share"] },
    });
    if r["kind"] == "camp" {
        let ch = &app["child"];
        let docs: Vec<Value> = r["required_docs"].as_array().cloned().unwrap_or_default().iter()
            .map(|x| json!({ "label": format!("{}{}", s(&x["title"]), if s(&x["note"]).is_empty() { String::new() } else { format!(" — {}", s(&x["note"])) }), "done": app["docs"][s(&x["key"])].as_bool().unwrap_or(false) })).collect();
        let tiers: Vec<String> = r["cancellation_tiers"].as_array().cloned().unwrap_or_default().iter().map(|t| format!("{} a méně dní před začátkem: {} % ceny", num(&t["days_before"]), num(&t["fee_percent"]))).collect();
        a["kind"] = json!("camp");
        a["child"] = json!({ "name": r["child_name"], "born": r["born"], "address": ch["address"], "city": ch["city"], "zip": ch["zip"], "insurer": if s(&ch["insurer"]).is_empty() { insurer.clone() } else { s(&ch["insurer"]) },
                             "swimmer": super::docs::yes(&ch["swimmer"]), "tshirt": ch["tshirt"] });
        a["parents"] = app["parents"].clone();
        a["contacts"] = app["contacts"].clone();
        a["pickup"] = app["pickup"].clone();
        a["health"] = app["health"].clone();
        a["consents"]["photo"] = if app["consents"]["photo"].is_null() { r["consent_photo"].clone() } else { app["consents"]["photo"].clone() };
        a["camp"] = json!({ "title": r["camp_title"], "kind": if r["camp_kind"] == "day" { "day" } else { "residential" }, "from": r["camp_from"], "to": r["camp_to"], "place": r["place"], "daily_time": r["daily_time"], "docs": docs, "tiers": tiers });
    } else {
        let slots: Vec<String> = r["slot_ids"].as_array().cloned().unwrap_or_default().iter().map(s).collect();
        let wd: Vec<i64> = r["weekdays"].as_array().cloned().unwrap_or_default().iter().filter_map(Value::as_i64).collect();
        let choice = if wd.len() >= 2 { "both" } else if wd == [3] { "wed" } else if wd == [4] { "thu" } else { "" };
        a["kind"] = json!("club");
        a["child"] = json!({ "name": r["child_name"], "born": r["born"], "insurer": insurer, "health": r["health_note"], "address": app["child"]["address"], "city": app["child"]["city"], "zip": app["child"]["zip"], "phone": app["child"]["phone"] });
        a["club"] = json!({ "title": r["club_title"], "group": r["group_name"], "slots": super::money::slots_text(db, &slots).await?, "venue": r["venue_name"],
                            "period": period_label(&s(&r["period"])), "season": r["season"], "choice": choice });
    }
    Ok(super::forms::application(&orgv, &st, &a))
}

/// Přihláška z poptávky bez účtu (`act_inquiry.application`) — vyplněné PDF pro rodiče.
pub async fn inquiry_doc(db: &PgPool, id: &str) -> Result<Value, ApiError> {
    let (orgv, st) = org(db).await?;
    let q = json_query(db, "select no, application, created_at from act_inquiry where id = $1", &[id.to_string()]).await?.into_iter().next()
        .ok_or_else(|| ApiError::NotFound(format!("Poptávka {id} nenalezena.")))?;
    let mut a = q["application"].clone();
    if !a.is_object() {
        return Err(ApiError::NotFound("K poptávce není vyplněná přihláška.".into()));
    }
    a["no"] = q["no"].clone();
    a["created"] = q["created_at"].clone();
    Ok(super::forms::application(&orgv, &st, &a))
}

/// Seznam dětí skupiny (kontakty rodičů, položka, cena, platba, přihláška).
async fn roster_doc(s_: &AppState, group_id: &str) -> Result<Value, ApiError> {
    let db = super::act_db(s_);
    let (orgv, _) = org(db).await?;
    let g = sqlx::query("select g.name, cl.title as club, s.code from act_group g join act_club cl on cl.id = g.club_id join act_season s on s.id = g.season_id where g.id = $1")
        .bind(group_id).fetch_optional(db).await.map_err(db_err)?.ok_or_else(|| ApiError::NotFound(format!("Skupina {group_id} nenalezena.")))?;
    let regs = json_query(
        db,
        "select r.customer_id, r.state, r.period, r.price_minor, ch.first_name || ' ' || ch.last_name as child, ch.birth_date::text as born,
                r.application->'child'->>'address' as address, r.application->'child'->>'city' as city, r.application->'child'->>'zip' as zip,
                exists (select 1 from act_charge x where x.registration_id = r.id and x.state = 'paid') and not exists (select 1 from act_charge x where x.registration_id = r.id and x.state = 'open') as paid
           from act_registration r join act_child ch on ch.id = r.child_id
          where r.group_id = $1 and r.deleted_at is null and r.state in ('submitted','prereg','confirmed')
          order by ch.last_name, ch.first_name",
        &[group_id.to_string()],
    )
    .await?;
    let ids: Vec<String> = regs.iter().map(|r| s(&r["customer_id"])).collect();
    let parents = super::parents(&s_.db, &ids).await.unwrap_or_default();
    let rows: Vec<Value> = regs
        .iter()
        .map(|r| {
            let p = parents.get(&s(&r["customer_id"])).cloned().unwrap_or(json!({}));
            let name = s(&p["name"]);
            let (first, last) = name.split_once(' ').map(|(a, b)| (a.to_string(), b.to_string())).unwrap_or((name.clone(), String::new()));
            json!({ "child": r["child"], "born": r["born"], "parent_first": first, "parent_last": last, "address": r["address"], "city": r["city"], "zip": r["zip"],
                    "email": p["email"], "phone": p["phone"], "item": period_label(&s(&r["period"])), "cost": super::store::fmt_kc(num(&r["price_minor"])),
                    "paid": r["paid"], "form": r["state"] == "confirmed" })
        })
        .collect();
    Ok(super::forms::roster(&orgv, &format!("{} · {}", g.get::<String, _>("club"), g.get::<String, _>("name")), vec![format!("Sezóna {} · {} dětí", g.get::<String, _>("code"), rows.len())], &rows))
}

/// Vzor dokumentu pro Studio (Dokumenty): `filled` = ukázková data, jinak prázdný k tisku.
pub async fn sample_doc(s_: &AppState, kind: &str, filled: bool) -> Result<Value, ApiError> {
    let db = super::act_db(s_);
    let (orgv, st) = org(db).await?;
    Ok(match kind {
        "club_application" | "camp_application" | "daycamp_application" => super::forms::application(&orgv, &st, &super::forms::demo_application(kind, !filled)),
        "receipt" => {
            let mut r = super::forms::demo_receipt();
            if !filled {
                r = json!({ "no": null, "date": "", "amount_minor": 0 });
            }
            super::forms::receipt(&orgv, &st, &r)
        }
        "roster" => super::forms::roster(&orgv, if filled { "Parkour Písek · Středa 16:00" } else { "Skupina" }, vec![if filled { "Sezóna 2026/27 · ukázka".into() } else { String::new() }], &super::forms::demo_roster(!filled)),
        "insurance_confirmation" => insurance_sample(&orgv, &st, filled),
        "attendance" => attendance_sample(&orgv, filled),
        k => return Err(ApiError::NotFound(format!("Neznámá šablona {k}."))),
    })
}

fn insurance_sample(orgv: &Value, st: &Value, filled: bool) -> Value {
    let v = |x: &str| if filled { x.to_string() } else { String::new() };
    json!({
        "org": orgv, "number": if filled { json!("PO-2026-0031") } else { Value::Null },
        "kicker": "Pro zdravotní pojišťovnu", "title": "Potvrzení o úhradě pohybové aktivity dítěte",
        "subtitle": [if filled { "Vystaveno 2. 10. 2026" } else { "" }],
        "blocks": [
            { "type": "fields", "columns": 2, "lines": true, "items": [
                { "label": "Dítě", "value": v("Štěpán Marek") }, { "label": "Datum narození", "value": v("12. 4. 2016") },
                { "label": "Zdravotní pojišťovna", "value": v("111 · VZP") }, { "label": "Druh aktivity", "value": v("pravidelná pohybová aktivita — kroužek") },
                { "label": "Aktivita", "value": v("Parkour Písek — Středa 16:00") }, { "label": "Období", "value": v("1. 9. 2026 – 31. 1. 2027") } ] },
            { "type": "heading", "text": "Úhrady" },
            { "type": "table", "fill_to": if filled { 0 } else { 3 }, "columns": [{ "label": "Datum úhrady", "weight": 2 }, { "label": "Za", "weight": 5 }, { "label": "Způsob", "weight": 2 }, { "label": "Doklad", "weight": 3.5 }, { "label": "Částka", "weight": 2, "align": "right" }],
              "rows": if filled { json!([["31. 8. 2026", "Kroužek parkour — 1. pololetí", "převodem", "PK-2026-0042-1 · VS 2026042", { "text": "2 000 Kč", "bold": true }]]) } else { json!([]) } },
            { "type": "amount", "label": "Celkem uhrazeno", "value": if filled { "2 000 Kč" } else { "" }, "note": s(&st["vat_note"]) },
            { "type": "text", "text": format!("Potvrzujeme, že za dítě byla spolku {} uhrazena výše uvedená částka za pravidelnou pohybovou aktivitu. {}", s(&orgv["name"]), s(&st["coach_qualification"])) },
            { "type": "signatures", "items": [signer(st), { "label": "Razítko" }] }
        ],
    })
}

fn attendance_sample(orgv: &Value, filled: bool) -> Value {
    let dates = ["7. 10.", "14. 10.", "21. 10.", "4. 11.", "11. 11.", "18. 11.", "25. 11.", "2. 12.", "9. 12.", "16. 12."];
    let mut cols = vec![json!({ "label": "Jméno", "weight": 6 })];
    cols.extend(dates.iter().map(|d| json!({ "label": d, "weight": 1.3, "mark": true })));
    cols.push(json!({ "label": "Účast", "weight": 1.6, "align": "right" }));
    let kids = ["Štěpán Marek", "Ema Novotná", "Tobiáš Kříž", "Adéla Šimková", "Jakub Dvořák"];
    let pat = ["PPPPAPPPOP", "PPPPPPPPPP", "PAPPPOPPPA", "PPOPPPPAPP", "PPPPPPOPPP"];
    let rows: Vec<Value> = if filled {
        kids.iter().zip(pat).map(|(k, p)| {
            let mut r = vec![json!({ "text": k, "bold": true })];
            r.extend(p.chars().map(|c| json!(c.to_string())));
            let pres = p.chars().filter(|c| *c == 'P').count();
            r.push(json!(format!("{} %", pres * 10)));
            Value::Array(r)
        }).collect()
    } else { vec![] };
    json!({
        "orientation": "landscape", "org": orgv, "kicker": "Prezenční listina kroužku", "title": if filled { "Parkour Písek · Středa 16:00" } else { "Skupina" },
        "subtitle": [if filled { "Sezóna 2026/27 · 1. pololetí · středa 16:00–17:00 · Sokolovna Písek" } else { "" }],
        "blocks": [{ "type": "table", "zebra": true, "fill_to": if filled { 0 } else { 25 }, "columns": cols, "rows": rows }, { "type": "signatures", "items": [{ "label": "Trenér" }, { "label": "Datum" }] }],
        "legend": "P (fajfka) = přítomen · A = nepřítomen · O = omluven · prázdné = nezapsáno.",
    })
}

/// Vstup vykreslovače pro doklad `act_document`.
async fn document_doc(s_: &AppState, id: &str) -> Result<(Value, String), ApiError> {
    let db = super::act_db(s_);
    let d = json_query(db, "select * from act_document where id = $1", &[id.to_string()]).await?.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Doklad {id} nenalezen.")))?;
    let input = match s(&d["kind"]).as_str() {
        "insurance_confirmation" => insurance_doc(s_, &d).await?,
        "receipt" => receipt_doc(s_, &d).await?,
        "club_registration" | "camp_application" => registration_doc(s_, &d).await?,
        "employer_invoice" => super::extras::employer_invoice_doc(s_, &d).await?,
        "camp_info" => super::extras::camp_info_doc(db, &s(&d["registration_id"])).await?,
        k => return Err(ApiError::Invalid(format!("Doklad typu {k} se zatím nevykresluje."))),
    };
    let name = format!("{}-{}.pdf", slug(&s(&d["kind"])), slug(&s(&d["number"])));
    Ok((input, name))
}

// ── vykreslení (z podepsaného odkazu) ────────────────────────────────────────

/// `params.t`: `grid` | `session` | `checklist` | `document`.
pub async fn render(s_: &AppState, p: &Value) -> Result<Vec<u8>, ApiError> {
    let db = super::act_db(s_);
    let input = match p["t"].as_str().unwrap_or("") {
        "grid" => grid_doc(db, &s(&p["group_id"]), p["period"].as_str().unwrap_or("year"), p["month"].as_str()).await?,
        "session" => session_doc(db, &s(&p["session_id"])).await?,
        "checklist" => checklist_doc(db, &s(&p["session_id"])).await?,
        "document" => document_doc(s_, &s(&p["id"])).await?.0,
        "statement" => super::extras::statement_doc(s_, &s(&p["customer"]), p["year"].as_i64().unwrap_or(2026) as i32).await?,
        "roster" => roster_doc(s_, &s(&p["group_id"])).await?,
        "inquiry" => inquiry_doc(db, &s(&p["id"])).await?,
        "sample" => sample_doc(s_, &s(&p["kind"]), p["filled"].as_bool().unwrap_or(true)).await?,
        "camp_info" => super::extras::camp_info_doc(db, &s(&p["registration_id"])).await?,
        t => return Err(ApiError::NotFound(format!("Neznámý doklad {t}."))),
    };
    let ctx = crate::provoz::Ctx::new(s_.db.clone(), s_.http.clone(), s_.cfg.clone());
    crate::checkout::documents::render_pdf(&ctx, "activity-doc", &input, None, None).await.map_err(|e| ApiError::Other(anyhow::anyhow!("{e:#}")))
}

// ── odkazy pro Studio ────────────────────────────────────────────────────────

async fn group_sheet(State(s_): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s_);
        may_group(db, &ctx, &id).await?;
        let b = body_obj(&body)?;
        let period = b.get("period").and_then(Value::as_str).unwrap_or("year").to_string();
        let month = b.get("month").and_then(Value::as_str).map(String::from);
        let name: String = sqlx::query_scalar("select name from act_group where id = $1").bind(&id).fetch_optional(db).await.map_err(db_err)?.unwrap_or_default();
        let file = format!("prezencni-listina-{}-{}.pdf", slug(&name), month.clone().unwrap_or_else(|| period.clone()));
        super::file_link("pdf", json!({ "t": "grid", "group_id": id, "period": period, "month": month }), &file)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn group_roster(State(s_): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s_);
        may_group(db, &ctx, &id).await?;
        let name: String = sqlx::query_scalar("select name from act_group where id = $1").bind(&id).fetch_optional(db).await.map_err(db_err)?.unwrap_or_default();
        super::file_link("pdf", json!({ "t": "roster", "group_id": id }), &format!("seznam-deti-{}.pdf", slug(&name)))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn session_file(s_: &AppState, ctx: &ActCtx, id: &str, t: &str, prefix: &str) -> Result<Value, ApiError> {
    let db = super::act_db(s_);
    let row = sqlx::query("select se.group_id, se.on_date, g.name from act_session se join act_group g on g.id = se.group_id where se.id = $1").bind(id).fetch_optional(db).await.map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Trénink {id} nenalezen.")))?;
    may_group(db, ctx, &row.get::<String, _>("group_id")).await?;
    let file = format!("{prefix}-{}-{}.pdf", slug(&row.get::<String, _>("name")), row.get::<NaiveDate, _>("on_date"));
    super::file_link("pdf", json!({ "t": t, "session_id": id }), &file)
}

async fn session_sheet(State(s_): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    match session_file(&s_, &ctx, &id, "session", "dochazka").await { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn checklist_pdf(State(s_): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    match session_file(&s_, &ctx, &id, "checklist", "checklist").await { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn document_link(State(s_): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        super::extras::doc_link(super::act_db(&s_), &id, None).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Odkaz na doklad rodiče (pro store API a e-maily).
pub fn document_file_link(id: &str, kind: &str, number: &str) -> Result<Value, ApiError> {
    super::file_link("pdf", json!({ "t": "document", "id": id }), &format!("{}-{}.pdf", slug(kind), slug(number)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slug("Začátečníci"), "zacatecnici");
        assert_eq!(slug("PT-2027-0004"), "pt-2027-0004");
        assert_eq!(slug("Parkour camp Štědronín 2027"), "parkour-camp-stedronin-2027");
    }
}

#[cfg(test)]
mod samples {
    use super::*;

    /// `DOC_SAMPLES=<složka> cargo test dump_samples -- --ignored` → vstupy vykreslovače (JSON).
    #[test]
    #[ignore]
    fn dump_samples() {
        let dir = std::env::var("DOC_SAMPLES").expect("DOC_SAMPLES");
        let st = json!({ "org_name": "Family of move, z.s.", "org_ico": "06262112", "org_address": "Otavská 1072/2, 397 01 Písek", "org_email": "info@familyofmove.cz",
                         "org_phone": "+420 737 602 195", "org_web": "www.familyofmove.cz", "bank_account": "2501267570/2010", "bank_name": "Fio banka",
                         "vat_note": "Nejsme plátci DPH.", "signer_name": "Martin Mužík", "signer_role": "předseda spolku",
                         "coach_qualification": "Trenéři mají kvalifikaci trenéra parkouru." });
        let orgv = json!({ "name": "Family of move, z.s.", "lines": ["Otavská 1072/2, 397 01 Písek · IČO 06262112", "info@familyofmove.cz · +420 737 602 195 · www.familyofmove.cz"] });
        let mut out = vec![];
        for kind in ["club_application", "camp_application", "daycamp_application"] {
            for filled in [true, false] {
                out.push((format!("{kind}-{}", if filled { "vzor" } else { "prazdny" }), super::super::forms::application(&orgv, &st, &super::super::forms::demo_application(kind, !filled))));
            }
        }
        out.push(("receipt-vzor".into(), super::super::forms::receipt(&orgv, &st, &super::super::forms::demo_receipt())));
        out.push(("roster-vzor".into(), super::super::forms::roster(&orgv, "Parkour Písek · Středa 16:00", vec!["Sezóna 2026/27 · 4 děti".into()], &super::super::forms::demo_roster(false))));
        out.push(("insurance-vzor".into(), insurance_sample(&orgv, &st, true)));
        out.push(("attendance-vzor".into(), attendance_sample(&orgv, true)));
        std::fs::create_dir_all(&dir).unwrap();
        for (name, v) in out {
            std::fs::write(format!("{dir}/{name}.json"), serde_json::to_string_pretty(&v).unwrap()).unwrap();
        }
    }
}
