//! Dokumenty (Studio → Aktivity → Dokumenty): šablony formulářů spolku a číselník příspěvků
//! zdravotních pojišťoven, který hlídá **Workbot**.
//!
//! Workbot jednou za měsíc (denní joby, 1. den v měsíci, nebo tlačítkem „Obnovit teď")
//! projde stránky pojišťoven: stáhne stránku příspěvku, vytáhne z ní částky v Kč a odkazy na
//! PDF formuláře, ověří, že náš odkaz na formulář pořád vede na PDF. Podpis stránky (částky +
//! formuláře) porovná s minulým během — když se liší, označí pojišťovnu „Změna k ověření"
//! a správce ji ve Studiu potvrdí (`accept`). Sám nic nepřepisuje: částky, které rodičům
//! slibujeme, mění jen člověk.
//!
//! Výchozí údaje (2026) jsou v `assets/pojistovny-2026.json` i se zdroji; doplní se do
//! `act_insurer` jen tam, kde správce ještě nic nevyplnil.

use std::{collections::BTreeSet, sync::Arc, time::Duration};

use axum::{
    body::Bytes,
    extract::{Path, State},
    response::Response,
    routing::{get, post},
    Extension, Router,
};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use super::{audit, body_obj, db_err, err, json_query, num, ok, ActCtx};
use crate::{error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;

pub const BOT: &str = "pojistovny";
const REFERENCE: &str = include_str!("../../assets/pojistovny-2026.json");

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/library", get(library))
        .route("/admin/activities/library/refresh", post(refresh))
        .route("/admin/activities/library/insurers/{code}/accept", post(accept))
        .route("/admin/activities/library/templates/{kind}/sample", post(sample))
}

fn reference() -> Vec<Value> {
    serde_json::from_str::<Vec<Value>>(REFERENCE).unwrap_or_default()
}

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.clone(), Value::Null => String::new(), o => o.to_string() }
}

/// Doplní číselník z výchozích údajů: chybějící pojišťovny založí, prázdné údaje doplní.
/// Co už správce vyplnil (podmínky, odkazy), nepřepíše.
pub async fn seed(db: &PgPool) -> Result<(), ApiError> {
    for r in reference() {
        let benefits = r["benefits"].as_array().cloned().unwrap_or_default();
        let club = benefits.iter().filter(|b| b["for"].as_array().is_some_and(|f| f.iter().any(|x| x == "krouzek"))).filter_map(|b| b["amount_kc"].as_i64()).max().unwrap_or(0);
        let kinds: BTreeSet<String> = benefits.iter().flat_map(|b| b["for"].as_array().cloned().unwrap_or_default()).map(|x| s(&x)).collect();
        let conditions = benefits.iter().map(|b| format!("{}{}: {}", s(&b["title"]), b["amount_kc"].as_i64().map(|a| format!(" (až {a} Kč)")).unwrap_or_default(), s(&b["conditions"]))).collect::<Vec<_>>().join("\n");
        let age = benefits.first().map(|b| s(&b["age"])).unwrap_or_default();
        sqlx::query(
            "insert into act_insurer (code, short, name, amount_minor, how, own_form, year, source_url, form_url, form_title, kinds, age_label, conditions, deadline)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
             on conflict (code) do update set
               amount_minor = case when act_insurer.conditions = '' then excluded.amount_minor else act_insurer.amount_minor end,
               how = case when act_insurer.conditions = '' then excluded.how else act_insurer.how end,
               own_form = case when act_insurer.conditions = '' then excluded.own_form else act_insurer.own_form end,
               year = greatest(act_insurer.year, excluded.year),
               source_url = coalesce(nullif(act_insurer.source_url, ''), excluded.source_url),
               form_url = coalesce(nullif(act_insurer.form_url, ''), excluded.form_url),
               form_title = case when act_insurer.form_title = '' then excluded.form_title else act_insurer.form_title end,
               kinds = case when cardinality(act_insurer.kinds) = 0 then excluded.kinds else act_insurer.kinds end,
               age_label = case when act_insurer.age_label = '' then excluded.age_label else act_insurer.age_label end,
               deadline = case when act_insurer.deadline = '' then excluded.deadline else act_insurer.deadline end,
               conditions = case when act_insurer.conditions = '' then excluded.conditions else act_insurer.conditions end",
        )
        .bind(s(&r["code"])).bind(s(&r["short"])).bind(s(&r["name"])).bind(club * 100).bind(s(&r["how"])).bind(r["own_form"].as_bool().unwrap_or(false))
        .bind(r["year"].as_i64().unwrap_or(2026) as i16).bind(s(&r["page_url"])).bind(r["form_url"].as_str()).bind(s(&r["form_title"]))
        .bind(kinds.into_iter().collect::<Vec<_>>()).bind(age).bind(conditions).bind(s(&r["deadline"]))
        .execute(db)
        .await
        .map_err(db_err)?;
    }
    Ok(())
}

fn insurer_json(row: &Value, refs: &[Value]) -> Value {
    let code = s(&row["code"]);
    let r = refs.iter().find(|x| x["code"] == code.as_str()).cloned().unwrap_or(json!({}));
    json!({
        "code": code, "short": row["short"], "name": row["name"], "year": row["year"], "amount": num(&row["amount_minor"]) / 100,
        "kinds": row["kinds"], "age": row["age_label"], "conditions": row["conditions"], "how": row["how"],
        "page_url": row["source_url"], "form_url": row["form_url"], "form_title": row["form_title"], "own_form": row["own_form"], "deadline": row["deadline"],
        "benefits": r["benefits"], "verified": r["verified"], "notes": r["notes"],
        "check": { "status": row["check_status"], "checked_at": row["checked_at"], "changed_at": row["changed_at"], "note": row["check_note"], "found": row["check_found"] },
    })
}

async fn bot_state(db: &PgPool) -> Result<Value, ApiError> {
    let runs = json_query(db, "select id, trigger, started_at, finished_at, result, log from act_bot_run where bot = $1 order by started_at desc limit 6", &[BOT.to_string()]).await?;
    let last = runs.iter().find(|r| !r["finished_at"].is_null()).cloned();
    let running = runs.first().is_some_and(|r| r["finished_at"].is_null());
    let last_at = last.as_ref().map(|r| r["finished_at"].clone()).unwrap_or(Value::Null);
    let next: Option<String> = sqlx::query_scalar("select to_char(date_trunc('month', now() at time zone 'Europe/Prague') + interval '1 month' + interval '6 hours', 'YYYY-MM-DD\"T\"HH24:MI')")
        .fetch_one(db).await.ok().flatten();
    let log: Vec<Value> = runs.iter().flat_map(|r| r["log"].as_array().cloned().unwrap_or_default()).take(30).collect();
    Ok(json!({
        "name": "Workbot", "schedule": "1. den v měsíci po 6:00", "running": running, "last_run": last_at, "next_run": next,
        "last": last.map(|r| r["result"].clone()).unwrap_or(Value::Null), "log": log,
    }))
}

pub async fn library_json(db: &PgPool) -> Result<Value, ApiError> {
    seed(db).await?;
    let refs = reference();
    let rows = json_query(db, "select * from act_insurer where active order by code", &[]).await?;
    Ok(json!({
        "templates": super::forms::templates(),
        "insurers": rows.iter().map(|r| insurer_json(r, &refs)).collect::<Vec<_>>(),
        "bot": bot_state(db).await?,
    }))
}

async fn library(State(st): St, Extension(ctx): Extension<ActCtx>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match library_json(super::act_db(&st)).await { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn refresh(State(st): St, Extension(ctx): Extension<ActCtx>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        run(&st, "manual").await?;
        audit(super::act_db(&st), &ctx, "library.refresh", "act_bot_run", BOT, json!({})).await;
        library_json(super::act_db(&st)).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Správce potvrdí změnu: volitelně nová částka (Kč), odkaz na formulář, podmínky.
async fn accept(State(st): St, Extension(ctx): Extension<ActCtx>, Path(code): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let b = body_obj(&body)?;
        let amount = b.get("amount").and_then(Value::as_i64);
        if amount.is_some_and(|a| !(0..=100_000).contains(&a)) {
            return Err(ApiError::Invalid("Částka musí být 0–100 000 Kč.".into()));
        }
        let form = b.get("form_url").and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty());
        if form.is_some_and(|f| !f.starts_with("https://")) {
            return Err(ApiError::Invalid("Odkaz na formulář musí začínat https://".into()));
        }
        let done = sqlx::query(
            "update act_insurer set amount_minor = coalesce($2, amount_minor), form_url = coalesce($3, form_url), conditions = coalesce($4, conditions),
                    check_status = 'ok', check_note = 'Ověřeno správcem.', updated_at = now() where code = $1",
        )
        .bind(&code).bind(amount.map(|a| a * 100)).bind(form).bind(b.get("conditions").and_then(Value::as_str))
        .execute(db).await.map_err(db_err)?;
        if done.rows_affected() == 0 {
            return Err(ApiError::NotFound(format!("Pojišťovna {code} není v číselníku.")));
        }
        audit(db, &ctx, "insurer.accept", "act_insurer", &code, Value::Object(b)).await;
        let row = json_query(db, "select * from act_insurer where code = $1", &[code.clone()]).await?.into_iter().next().unwrap_or(Value::Null);
        Ok(insurer_json(&row, &reference()))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn sample(Extension(ctx): Extension<ActCtx>, Path(kind): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let filled = b.get("filled").and_then(Value::as_bool).unwrap_or(true);
        if !super::forms::templates().as_array().is_some_and(|t| t.iter().any(|x| x["kind"] == kind.as_str())) {
            return Err(ApiError::NotFound(format!("Neznámá šablona {kind}.")));
        }
        let file = format!("{}-{}.pdf", super::docs::slug(&kind), if filled { "vzor" } else { "k-tisku" });
        super::file_link("pdf", json!({ "t": "sample", "kind": kind, "filled": filled }), &file)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── Workbot ──────────────────────────────────────────────────────────────────

/// Text stránky bez značek (pro hledání částek).
fn page_text(html: &str) -> String {
    let no_script = Regex::new(r"(?is)<(script|style|noscript)[^>]*>.*?</(script|style|noscript)>").unwrap().replace_all(html, " ");
    let text = Regex::new(r"(?s)<[^>]+>").unwrap().replace_all(&no_script, " ");
    text.replace("&nbsp;", " ").replace("&#160;", " ").replace('\u{a0}', " ")
}

/// Částky v Kč, které stránka uvádí (100–20 000 Kč, typické příspěvky).
pub fn amounts(text: &str) -> Vec<i64> {
    let re = Regex::new(r"(\d{1,2}(?:[ .]\d{3})|\d{3,5})\s*(?:,-\s*)?(?:Kč|korun)").unwrap();
    let set: BTreeSet<i64> = re
        .captures_iter(text)
        .filter_map(|c| c[1].replace([' ', '.'], "").parse::<i64>().ok())
        .filter(|a| (100..=20_000).contains(a))
        .collect();
    set.into_iter().collect()
}

/// Odkazy na PDF formuláře (absolutní).
pub fn pdf_links(html: &str, base: &str) -> Vec<Value> {
    let re = Regex::new(r#"(?is)<a[^>]+href\s*=\s*["']([^"']+\.pdf(?:\?[^"']*)?)["'][^>]*>(.*?)</a>"#).unwrap();
    let origin = base.split('/').take(3).collect::<Vec<_>>().join("/");
    let mut seen = BTreeSet::new();
    re.captures_iter(html)
        .filter_map(|c| {
            let href = c[1].trim().to_string();
            let url = if href.starts_with("http") { href } else if href.starts_with('/') { format!("{origin}{href}") } else { format!("{}/{href}", base.rsplit_once('/').map(|x| x.0).unwrap_or(base)) };
            let title = page_text(&c[2]).split_whitespace().collect::<Vec<_>>().join(" ");
            seen.insert(url.clone()).then(|| json!({ "title": if title.is_empty() { url.rsplit('/').next().unwrap_or("formulář").to_string() } else { title }, "url": url }))
        })
        .take(12)
        .collect()
}

async fn fetch(st: &AppState, url: &str) -> Result<(u16, String, String), String> {
    let res = st.http.get(url).header("user-agent", "Mozilla/5.0 (compatible; spolek-workbot/1.0)").timeout(Duration::from_secs(25)).send().await.map_err(|e| format!("{e}"))?;
    let status = res.status().as_u16();
    let ctype = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let body = if ctype.contains("pdf") { String::new() } else { res.text().await.map_err(|e| format!("{e}"))? };
    Ok((status, ctype, body))
}

/// Jeden běh Workbota. Vrátí `{checked, changed, errors}`.
pub async fn run(st: &AppState, trigger: &str) -> Result<Value, ApiError> {
    let db = super::act_db(st);
    seed(db).await?;
    let busy: Option<String> = sqlx::query_scalar("select id from act_bot_run where bot = $1 and finished_at is null and started_at > now() - interval '15 minutes' limit 1")
        .bind(BOT).fetch_optional(db).await.map_err(db_err)?;
    if busy.is_some() {
        return Err(ApiError::Invalid("Workbot právě běží, zkuste to za chvíli.".into()));
    }
    let id = ids::entity_id("abot");
    sqlx::query("insert into act_bot_run (id, bot, trigger) values ($1, $2, $3)").bind(&id).bind(BOT).bind(trigger).execute(db).await.map_err(db_err)?;
    let rows = json_query(db, "select * from act_insurer where active order by code", &[]).await?;
    let mut log = Vec::new();
    let (mut checked, mut changed, mut errors) = (0, 0, 0);
    let stamp = || chrono::Utc::now().to_rfc3339();
    for row in rows {
        let code = s(&row["code"]);
        let short = s(&row["short"]);
        let page = s(&row["source_url"]);
        if page.is_empty() {
            continue;
        }
        checked += 1;
        let (status, note, found, hash) = match fetch(st, &page).await {
            Ok((200, _, html)) => {
                let text = page_text(&html);
                let am = amounts(&text);
                let forms = pdf_links(&html, &page);
                let known = num(&row["amount_minor"]) / 100;
                let mut notes = Vec::new();
                if known > 0 && !am.contains(&known) {
                    notes.push(format!("Na stránce už není částka {known} Kč."));
                }
                let form = s(&row["form_url"]);
                if !form.is_empty() {
                    match fetch(st, &form).await {
                        Ok((200, ct, _)) if ct.contains("pdf") || form.ends_with(".pdf") => {}
                        Ok((code_, _, _)) => notes.push(format!("Formulář nejde stáhnout (HTTP {code_}).")),
                        Err(e) => notes.push(format!("Formulář nejde stáhnout ({e}).")),
                    }
                }
                let mut sig: Vec<String> = am.iter().map(|a| a.to_string()).collect();
                sig.extend(forms.iter().map(|f| s(&f["url"])));
                let hash = hex(&Sha256::digest(sig.join("|").as_bytes()));
                let prev = s(&row["check_hash"]);
                let st_ = if notes.iter().any(|n| n.starts_with("Formulář")) {
                    "error"
                } else if !prev.is_empty() && prev != hash || !notes.is_empty() {
                    "changed"
                } else {
                    "ok"
                };
                if st_ == "changed" && prev != hash && !prev.is_empty() {
                    notes.push("Na stránce se změnily částky nebo formuláře.".into());
                }
                (st_, notes.join(" "), json!({ "amounts": am, "forms": forms }), Some(hash))
            }
            Ok((code_, _, _)) => ("error", format!("Stránka pojišťovny vrátila HTTP {code_}."), row["check_found"].clone(), None),
            Err(e) => ("error", format!("Stránka nejde načíst: {e}"), row["check_found"].clone(), None),
        };
        // „Změnu k ověření" nepřepisovat na „ok", dokud ji správce nepotvrdí.
        let keep_changed = row["check_status"] == "changed" && status == "ok";
        let status = if keep_changed { "changed" } else { status };
        match status {
            "changed" => changed += 1,
            "error" => errors += 1,
            _ => {}
        }
        sqlx::query(
            "update act_insurer set check_status = $2, check_note = case when $5 then check_note else $3 end, check_found = $4,
                    check_hash = coalesce($6, check_hash), checked_at = now(),
                    changed_at = case when $2 = 'changed' and check_status <> 'changed' then now() else changed_at end where code = $1",
        )
        .bind(&code).bind(status).bind(&note).bind(&found).bind(keep_changed).bind(hash)
        .execute(db).await.map_err(db_err)?;
        log.push(json!({ "at": stamp(), "text": format!("{short}: {}", match status { "ok" => "beze změny".to_string(), "changed" => format!("změna k ověření{}", if note.is_empty() { String::new() } else { format!(" — {note}") }), _ => note.clone() }) }));
    }
    let result = json!({ "checked": checked, "changed": changed, "errors": errors });
    log.insert(0, json!({ "at": stamp(), "text": format!("{} kontrola: {checked} pojišťoven, {changed} změn, {errors} chyb.", if trigger == "manual" { "Ruční" } else { "Měsíční" }) }));
    sqlx::query("update act_bot_run set finished_at = now(), result = $2, log = $3 where id = $1").bind(&id).bind(&result).bind(Value::Array(log)).execute(db).await.map_err(db_err)?;
    if changed + errors > 0 && trigger != "manual" {
        super::notify::admin(st, "Workbot: změny u pojišťoven", &format!("Měsíční kontrola příspěvků pojišťoven našla {changed} změn a {errors} chyb. Zkontrolujte je ve Studiu → Aktivity → Dokumenty.")).await;
    }
    Ok(result)
}

/// Měsíční běh z denních jobů: jen když tento měsíc ještě neproběhl.
pub async fn monthly(st: &AppState) -> Result<Value, ApiError> {
    let db = super::act_db(st);
    let done: bool = sqlx::query_scalar("select exists (select 1 from act_bot_run where bot = $1 and finished_at is not null and date_trunc('month', started_at at time zone 'Europe/Prague') = date_trunc('month', now() at time zone 'Europe/Prague'))")
        .bind(BOT).fetch_one(db).await.map_err(db_err)?;
    if done {
        return Ok(json!("už proběhl"));
    }
    run(st, "schedule").await
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_amounts() {
        let t = page_text("<p>Příspěvek až <b>2&nbsp;000 Kč</b> pro děti, tábor 1 500 Kč, kupon 500,- Kč, rok 2026</p>");
        assert_eq!(amounts(&t), vec![500, 1500, 2000]);
    }

    #[test]
    fn finds_pdf_links() {
        let l = pdf_links(r#"<a href="/media/form.pdf">Žádost <i>2026</i></a> <a href="https://x.cz/a.pdf?v=2">b</a> <a href="/x.html">no</a>"#, "https://www.vzp.cz/pojistenci/deti");
        assert_eq!(l.len(), 2);
        assert_eq!(l[0]["url"], "https://www.vzp.cz/media/form.pdf");
        assert_eq!(l[0]["title"], "Žádost 2026");
    }

    #[test]
    fn reference_parses() {
        let r = reference();
        assert_eq!(r.len(), 7);
        assert!(r.iter().all(|x| x["page_url"].as_str().is_some_and(|u| u.starts_with("https://"))));
    }
}
