//! Peníze aktivit: předpisy (kurzovné, záloha a doplatek tábora), ruční zaplacení, upomínky,
//! pojišťovny (číselník, žádosti o potvrzení, souhrn) a exporty CSV přes podepsané odkazy.
//! Spec §1.5, §3.2 „Peníze“ a „Pojišťovny“, §5. Platby kartou (vlastní ComGate aktivit) jsou zvlášť.
//!
//! Čísla: přihláška `PK-2026-0012` / `PT-2027-0004`, předpis `P-2027-0018`, tábor `T-2027-0004A` (záloha),
//! `…B` (doplatek), `T-2027-0004` (celá částka), ruční `M-…`. VS = 10 číslic `<druh><rr><pořadí 7>`
//! (P = 1, T = 2, C = 3, M = 9), pořadí VS má vlastní řadu, aby záloha i doplatek měly různý VS.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Extension, Router,
};
use chrono::{Datelike, Duration, NaiveDate};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use super::{audit, body_obj, db_err, err, json_query, kc_i, list, next_number, num, ok, today, ActCtx};
use crate::{error::ApiError, ids, AppState};

type St = State<Arc<AppState>>;
type Q = Query<std::collections::HashMap<String, String>>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/charges", get(charges))
        .route("/admin/activities/charges/{no}/mark-paid", post(mark_paid))
        .route("/admin/activities/charges/{no}/remind", post(remind))
        .route("/admin/activities/charges/{no}/void", post(void_charge))
        .route("/admin/activities/insurers", get(insurers))
        .route("/admin/activities/insurers/summary", get(insurers_summary))
        .route("/admin/activities/insurers/{code}", put(insurer_put))
        .route("/admin/activities/insurance-requests", get(insurance_requests))
        .route("/admin/activities/insurance-requests/{no}/issue", post(insurance_issue))
        .route("/admin/activities/insurance-requests/{no}/reject", post(insurance_reject))
        .route("/admin/activities/exports/{name}", get(export_link))
}

/// Podepsané soubory (bez přihlášení — oprávnění nese podpis, platí 5 minut).
pub fn file_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/activities/files/{token}", get(serve_file))
}

// ── čísla ────────────────────────────────────────────────────────────────────

/// VS `<druh><rr><pořadí 7>`.
pub async fn next_vs(db: &PgPool, druh: u8, year: i32) -> Result<String, ApiError> {
    let n = next_number(db, &format!("vs{druh}"), year).await?;
    Ok(format!("{druh}{:02}{n:07}", year % 100))
}

/// Číslo dokladu v řadě: `P-2027-0018`.
pub async fn next_doc_no(db: &PgPool, series: &str, year: i32) -> Result<String, ApiError> {
    let n = next_number(db, series, year).await?;
    Ok(format!("{series}-{year}-{n:04}"))
}

pub const WEEKDAYS: [&str; 8] = ["", "Po", "Út", "St", "Čt", "Pá", "So", "Ne"];

/// `17.–24. 7. 2027` / `30. 6.–4. 7. 2027`.
pub fn date_range_cs(a: NaiveDate, b: NaiveDate) -> String {
    if a.year() == b.year() && a.month() == b.month() {
        format!("{}.–{}. {}. {}", a.day(), b.day(), b.month(), b.year())
    } else if a.year() == b.year() {
        format!("{}. {}.–{}. {}. {}", a.day(), a.month(), b.day(), b.month(), b.year())
    } else {
        format!("{}. {}. {}–{}. {}. {}", a.day(), a.month(), a.year(), b.day(), b.month(), b.year())
    }
}

async fn due_days(db: &PgPool) -> i64 {
    sqlx::query_scalar::<_, i16>("select payment_due_days from act_settings where id = 'fom'").fetch_optional(db).await.ok().flatten().map(i64::from).unwrap_or(14)
}

// ── předpisy ─────────────────────────────────────────────────────────────────

struct NewCharge<'a> {
    no: String,
    vs: String,
    kind: &'a str,
    customer_id: String,
    child_id: String,
    registration_id: String,
    title: String,
    subtitle: String,
    amount_minor: i64,
    due_on: NaiveDate,
    covers: Option<(NaiveDate, NaiveDate)>,
    insurable: bool,
}

async fn insert_charge(db: &PgPool, c: NewCharge<'_>) -> Result<String, ApiError> {
    if c.amount_minor <= 0 {
        return Err(ApiError::Invalid(format!("Předpis {} má nulovou částku — zkontrolujte ceník.", c.no)));
    }
    sqlx::query(
        "insert into act_charge (id, no, vs, kind, customer_id, child_id, registration_id, title, subtitle, amount_minor, due_on, covers_from, covers_to, insurable)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
    )
    .bind(ids::entity_id("achg"))
    .bind(&c.no)
    .bind(&c.vs)
    .bind(c.kind)
    .bind(&c.customer_id)
    .bind(&c.child_id)
    .bind(&c.registration_id)
    .bind(&c.title)
    .bind(&c.subtitle)
    .bind(c.amount_minor)
    .bind(c.due_on)
    .bind(c.covers.map(|x| x.0))
    .bind(c.covers.map(|x| x.1))
    .bind(c.insurable)
    .execute(db)
    .await
    .map_err(db_err)?;
    Ok(c.no)
}

/// Rozvrh slotů textem: `St 16:00, Čt 16:00`.
pub async fn slots_text(db: &PgPool, slot_ids: &[String]) -> Result<String, ApiError> {
    let rs = sqlx::query("select weekday, to_char(starts_time, 'HH24:MI') as t from act_group_slot where id = any($1) and (valid_to is null or valid_to >= current_date) order by weekday, starts_time")
        .bind(slot_ids)
        .fetch_all(db)
        .await
        .map_err(db_err)?;
    Ok(rs.iter().map(|r| format!("{} {}", WEEKDAYS[(r.get::<i16, _>("weekday") as usize).min(7)], r.get::<String, _>("t"))).collect::<Vec<_>>().join(", "))
}

/// Cena kroužku z ceníku `{"1":{term,year},"2":{…},"3":{…}}` podle počtu slotů a plánu (haléře).
/// Klíč = počet dní 1–3 (4+ dní platí cenu za 3×). Chybějící cena = 0 → přihláška hlásí `no_price`,
/// nikdy se nepoužije levnější ceník (pravidlo Matěje 10. 12.).
pub fn club_price(prices: &Value, slots: usize, plan: &str) -> i64 {
    prices.get(price_key(slots)).and_then(|p| p.get(plan)).map(num).unwrap_or(0)
}

/// Klíč ceníku pro počet dní: "1" / "2" / "3".
pub fn price_key(slots: usize) -> &'static str {
    match slots { 0 | 1 => "1", 2 => "2", _ => "3" }
}

/// Předpisy po potvrzení přihlášky (kroužek: kurzovné za období; tábor: záloha nebo celá částka).
/// Už vystavené předpisy znovu nevystaví. Vrátí čísla nových předpisů.
pub async fn issue_for_registration(db: &PgPool, reg_id: &str) -> Result<Vec<String>, ApiError> {
    let kind: String = sqlx::query_scalar("select kind from act_registration where id = $1").bind(reg_id).fetch_optional(db).await.map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Přihláška {reg_id} nenalezena.")))?;
    if kind == "club" { issue_club(db, reg_id, None).await } else { issue_camp(db, reg_id).await }
}

/// Kurzovné za konkrétní pololetí (`h2` z jobu dalšího pololetí).
pub async fn issue_club_period(db: &PgPool, reg_id: &str, period: &str) -> Result<Vec<String>, ApiError> {
    issue_club(db, reg_id, Some(period)).await
}

async fn issue_club(db: &PgPool, reg_id: &str, force: Option<&str>) -> Result<Vec<String>, ApiError> {
    let r = sqlx::query(
        "select r.customer_id, r.child_id, r.slot_ids, r.plan, r.period, r.price_minor, g.id as group_id, g.name as group_name, cl.prices, cl.insurable,
                s.code, s.starts_on, s.ends_on, s.h1_starts_on, s.h1_ends_on, s.h2_starts_on, s.h2_ends_on
           from act_registration r join act_group g on g.id = r.group_id join act_club cl on cl.id = g.club_id join act_season s on s.id = g.season_id
          where r.id = $1",
    )
    .bind(reg_id)
    .fetch_optional(db)
    .await
    .map_err(db_err)?
    .ok_or_else(|| ApiError::Invalid("Přihláška kroužku nemá skupinu.".into()))?;
    let d = |k: &str| r.try_get::<Option<NaiveDate>, _>(k).ok().flatten();
    let (s_from, s_to) = (d("starts_on").unwrap_or_else(today), d("ends_on").unwrap_or_else(today));
    let h1 = (d("h1_starts_on").unwrap_or(s_from), d("h1_ends_on").unwrap_or(s_to));
    let h2 = (d("h2_starts_on").unwrap_or(s_from), d("h2_ends_on").unwrap_or(s_to));
    let mut slot_ids: Vec<String> = r.get("slot_ids");
    let group_id: String = r.get("group_id");
    if slot_ids.is_empty() {
        slot_ids = sqlx::query_scalar("select id from act_group_slot where group_id = $1 and (valid_to is null or valid_to >= current_date) order by weekday, starts_time").bind(&group_id).fetch_all(db).await.map_err(db_err)?;
        sqlx::query("update act_registration set slot_ids = $2 where id = $1").bind(reg_id).bind(&slot_ids).execute(db).await.map_err(db_err)?;
    }
    let plan: String = r.get::<Option<String>, _>("plan").unwrap_or_else(|| "term".into());
    let now = today();
    // Období: u `term` h1/h2 (podle přihlášky, jinak podle dneška), `year` jen do konce H1.
    let period = match (plan.as_str(), r.get::<Option<String>, _>("period")) {
        _ if force.is_some() => force.unwrap_or("h2").to_string(),
        ("year", _) if now <= h1.1 => "year".to_string(),
        (_, Some(p)) if p == "h1" || p == "h2" => p,
        _ => if now < h2.0 { "h1".into() } else { "h2".into() },
    };
    let plan = if period == "year" { "year" } else { "term" };
    let covers = match period.as_str() { "h1" => h1, "h2" => h2, _ => (h1.0, s_to) };
    let exists: bool = sqlx::query_scalar("select exists(select 1 from act_charge where registration_id = $1 and state <> 'void' and kind in ('club_term','club_year') and covers_from = $2)")
        .bind(reg_id).bind(covers.0).fetch_one(db).await.map_err(db_err)?;
    if exists {
        return Ok(vec![]);
    }
    let prices: Value = r.get("prices");
    let amount = club_price(&prices, slot_ids.len(), plan);
    if force.is_none() {
        sqlx::query("update act_registration set plan = $2, period = $3, price_minor = $4, updated_at = now() where id = $1")
            .bind(reg_id).bind(plan).bind(&period).bind(amount).execute(db).await.map_err(db_err)?;
    }
    let code: String = r.get("code");
    let title = match period.as_str() { "h1" => format!("Kurzovné · 1. pololetí {code}"), "h2" => format!("Kurzovné · 2. pololetí {code}"), _ => format!("Kurzovné · celý rok {code}") };
    let subtitle = format!("{} · {}", r.get::<String, _>("group_name"), slots_text(db, &slot_ids).await?);
    let year = now.year();
    let no = insert_charge(db, NewCharge {
        no: next_doc_no(db, "P", year).await?,
        vs: next_vs(db, 1, year).await?,
        kind: if plan == "year" { "club_year" } else { "club_term" },
        customer_id: r.get("customer_id"),
        child_id: r.get("child_id"),
        registration_id: reg_id.into(),
        title,
        subtitle,
        amount_minor: amount,
        due_on: now + Duration::days(due_days(db).await),
        covers: Some(covers),
        insurable: r.get("insurable"),
    })
    .await?;
    Ok(vec![no])
}

const CAMP_REG_SQL: &str = "select r.customer_id, r.child_id, r.price_minor, c.title, c.starts_on, c.ends_on, c.price_minor as camp_price, c.deposit_minor,
        c.deposit_due_days, c.balance_due_on, c.full_payment_after, c.insurable
   from act_registration r join act_camp c on c.id = r.camp_id where r.id = $1";

async fn camp_base_no(db: &PgPool, reg_id: &str, year: i32) -> Result<String, ApiError> {
    let existing: Option<String> = sqlx::query_scalar("select no from act_charge where registration_id = $1 and kind like 'camp_%' order by created_at limit 1")
        .bind(reg_id).fetch_optional(db).await.map_err(db_err)?;
    match existing {
        Some(no) => Ok(no.trim_end_matches(['A', 'B']).to_string()),
        None => next_doc_no(db, "T", year).await,
    }
}

async fn issue_camp(db: &PgPool, reg_id: &str) -> Result<Vec<String>, ApiError> {
    let r = sqlx::query(CAMP_REG_SQL).bind(reg_id).fetch_optional(db).await.map_err(db_err)?.ok_or_else(|| ApiError::Invalid("Přihláška tábora nemá tábor.".into()))?;
    let exists: bool = sqlx::query_scalar("select exists(select 1 from act_charge where registration_id = $1 and state <> 'void' and kind like 'camp_%')")
        .bind(reg_id).fetch_one(db).await.map_err(db_err)?;
    if exists {
        return Ok(vec![]);
    }
    let mut price: i64 = r.get("price_minor");
    if price <= 0 {
        price = r.get("camp_price");
        sqlx::query("update act_registration set price_minor = $2 where id = $1").bind(reg_id).bind(price).execute(db).await.map_err(db_err)?;
    }
    let now = today();
    let year = now.year();
    let title: String = r.get("title");
    let subtitle = date_range_cs(r.get("starts_on"), r.get("ends_on"));
    let base = camp_base_no(db, reg_id, year).await?;
    let deposit: Option<i64> = r.get("deposit_minor");
    let full_after: Option<NaiveDate> = r.get("full_payment_after");
    let with_deposit = deposit.is_some_and(|d| d > 0 && d < price) && full_after.is_none_or(|f| now <= f);
    let (no, kind, amount, due, t) = if with_deposit {
        let days: i16 = r.get("deposit_due_days");
        (format!("{base}A"), "camp_deposit", deposit.unwrap_or(0), now + Duration::days(days as i64), format!("Záloha · {title}"))
    } else {
        let due = r.get::<Option<NaiveDate>, _>("balance_due_on").filter(|d| *d > now).unwrap_or(now + Duration::days(due_days(db).await));
        (base, "camp_full", price, due, title)
    };
    let no = insert_charge(db, NewCharge {
        no,
        vs: next_vs(db, 2, year).await?,
        kind,
        customer_id: r.get("customer_id"),
        child_id: r.get("child_id"),
        registration_id: reg_id.into(),
        title: t,
        subtitle,
        amount_minor: amount,
        due_on: due,
        covers: None,
        insurable: r.get("insurable"),
    })
    .await?;
    Ok(vec![no])
}

/// Po zaplacení předpisu: zaplacená záloha tábora ⇒ předpis doplatku (§5 bod 3).
pub async fn after_paid(db: &PgPool, charge_id: &str) -> Result<Option<String>, ApiError> {
    let c = sqlx::query("select kind, registration_id, amount_minor from act_charge where id = $1").bind(charge_id).fetch_optional(db).await.map_err(db_err)?;
    let Some(c) = c else { return Ok(None) };
    if c.get::<String, _>("kind") != "camp_deposit" {
        return Ok(None);
    }
    let Some(reg_id) = c.get::<Option<String>, _>("registration_id") else { return Ok(None) };
    let has_balance: bool = sqlx::query_scalar("select exists(select 1 from act_charge where registration_id = $1 and kind = 'camp_balance' and state <> 'void')")
        .bind(&reg_id).fetch_one(db).await.map_err(db_err)?;
    if has_balance {
        return Ok(None);
    }
    let r = sqlx::query(CAMP_REG_SQL).bind(&reg_id).fetch_one(db).await.map_err(db_err)?;
    let rest = r.get::<i64, _>("price_minor") - c.get::<i64, _>("amount_minor");
    if rest <= 0 {
        return Ok(None);
    }
    let now = today();
    let base = camp_base_no(db, &reg_id, now.year()).await?;
    let title: String = r.get("title");
    let due = r.get::<Option<NaiveDate>, _>("balance_due_on").filter(|d| *d > now).unwrap_or(now + Duration::days(due_days(db).await));
    let no = insert_charge(db, NewCharge {
        no: format!("{base}B"),
        vs: next_vs(db, 2, now.year()).await?,
        kind: "camp_balance",
        customer_id: r.get("customer_id"),
        child_id: r.get("child_id"),
        registration_id: reg_id,
        title: format!("Doplatek · {title}"),
        subtitle: date_range_cs(r.get("starts_on"), r.get("ends_on")),
        amount_minor: rest,
        due_on: due,
        covers: None,
        insurable: r.get("insurable"),
    })
    .await?;
    Ok(Some(no))
}

/// Doklad o zaplacení předpisu (`act_document` `receipt`, číslo `D-2026-0001`). Vykreslí se při otevření.
pub async fn issue_receipt(db: &PgPool, charge_id: &str, payment_id: &str) -> Result<String, ApiError> {
    if let Some(id) = sqlx::query_scalar::<_, String>("select id from act_document where kind = 'receipt' and charge_id = $1 and voided_at is null").bind(charge_id).fetch_optional(db).await.map_err(db_err)? {
        return Ok(id);
    }
    let id = ids::entity_id("adoc");
    let number = next_doc_no(db, "D", today().year()).await?;
    sqlx::query(
        "insert into act_document (id, kind, number, customer_id, child_id, registration_id, charge_id, payment_id)
         select $1, 'receipt', $2, customer_id, child_id, registration_id, id, $4 from act_charge where id = $3",
    )
    .bind(&id).bind(&number).bind(charge_id).bind(payment_id)
    .execute(db).await.map_err(db_err)?;
    Ok(id)
}

// ── výpis předpisů ───────────────────────────────────────────────────────────

pub const CHARGE_ROW_SQL: &str = r#"
select x.id, x.no, x.vs, x.kind, x.title, x.subtitle, x.amount_minor, x.due_on::text as due_on, x.state, x.paid_at, x.paid_method,
       x.customer_id, x.child_id, x.registration_id, x.covers_from::text as covers_from, x.covers_to::text as covers_to, x.insurable,
       x.void_reason, x.reminders, x.created_at,
       coalesce(ch.first_name || ' ' || ch.last_name, '') as child,
       case when x.state = 'open' and x.due_on < current_date then current_date - x.due_on else 0 end as overdue_days
  from act_charge x left join act_child ch on ch.id = x.child_id
 where true"#;

/// Řádek předpisu pro Studio: Kč, `parent` jako objekt, `reminders` jako počet.
pub fn charge_view(mut v: Value, parents: &std::collections::HashMap<String, Value>) -> Value {
    let minor = num(&v["amount_minor"]);
    v["amount"] = kc_i(minor);
    let log = v.get("reminders").cloned().unwrap_or(json!([]));
    v["reminders"] = json!(log.as_array().map(|a| a.len()).unwrap_or(0));
    v["reminders_log"] = log;
    let p = v.get("customer_id").and_then(Value::as_str).and_then(|c| parents.get(c)).cloned().unwrap_or(json!({ "name": null, "email": null, "phone": null }));
    v["parent"] = p;
    v
}

/// Zákazníci e-shopu, kteří odpovídají hledání (jméno, e-mail, telefon) — pro hledání podle rodiče.
pub async fn customers_matching(shop: &PgPool, q: &str) -> Result<Vec<String>, ApiError> {
    sqlx::query_scalar(
        "select id from customer where deleted_at is null and (email ilike $1 or phone ilike $1 or (coalesce(first_name,'') || ' ' || coalesce(last_name,'')) ilike $1) limit 500",
    )
    .bind(format!("%{}%", q.trim()))
    .fetch_all(shop)
    .await
    .map_err(db_err)
}

async fn with_parents(s: &AppState, items: Vec<Value>) -> Result<Vec<Value>, ApiError> {
    let ids: Vec<String> = items.iter().filter_map(|v| v.get("customer_id").and_then(Value::as_str).map(String::from)).collect();
    let ps = super::parents(&s.db, &ids).await?;
    Ok(items.into_iter().map(|v| charge_view(v, &ps)).collect())
}

async fn charge_by_no(s: &AppState, no: &str) -> Result<Value, ApiError> {
    let rows = json_query(super::act_db(s), &format!("{CHARGE_ROW_SQL} and x.no = $1"), &[no.to_string()]).await?;
    let v = rows.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Předpis {no} nenalezen.")))?;
    Ok(with_parents(s, vec![v]).await?.remove(0))
}

async fn charges(State(s): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Response, ApiError> = async {
        let mut sql = CHARGE_ROW_SQL.to_string();
        let mut b: Vec<String> = Vec::new();
        for (k, col) in [("state", "x.state"), ("child_id", "x.child_id"), ("customer_id", "x.customer_id"), ("registration_id", "x.registration_id"), ("kind", "x.kind")] {
            if let Some(v) = q.get(k).filter(|v| !v.is_empty()) {
                b.push(v.clone());
                sql.push_str(&format!(" and {col} = ${}", b.len()));
            }
        }
        if q.get("overdue").is_some_and(|v| v == "1" || v == "true") {
            sql.push_str(" and x.state = 'open' and x.due_on < current_date");
        }
        if let Some(t) = q.get("q").map(|t| t.trim()).filter(|t| !t.is_empty()) {
            let cust = customers_matching(&s.db, t).await?;
            b.push(format!("%{t}%"));
            let n = b.len();
            b.push(cust.join(","));
            sql.push_str(&format!(
                " and (x.no ilike ${n} or x.vs ilike ${n} or x.title ilike ${n} or (ch.first_name || ' ' || ch.last_name) ilike ${n} or x.customer_id = any(string_to_array(${}, ',')))",
                n + 1
            ));
        }
        if let Some(y) = q.get("year").and_then(|y| y.parse::<i32>().ok()) {
            sql.push_str(&format!(" and extract(year from coalesce(x.paid_at, x.created_at)) = {y}"));
        }
        let limit = q.get("limit").and_then(|l| l.parse::<i64>().ok()).unwrap_or(200).clamp(1, 1000);
        sql.push_str(&format!(" order by (x.state = 'open') desc, x.due_on, x.no limit {limit}"));
        let items = with_parents(&s, json_query(super::act_db(&s), &sql, &b).await?).await?;
        let n = items.len() as i64;
        Ok(list(items, n))
    }
    .await;
    r.unwrap_or_else(err)
}

async fn mark_paid(State(s): St, Extension(ctx): Extension<ActCtx>, Path(no): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let method = b.get("method").and_then(Value::as_str).unwrap_or("transfer");
        if !["transfer", "cash"].contains(&method) {
            return Err(ApiError::Invalid("Způsob platby: transfer nebo cash.".into()));
        }
        let paid_on = match b.get("paid_on").and_then(Value::as_str).filter(|v| !v.is_empty()) {
            Some(d) => NaiveDate::parse_from_str(d, "%Y-%m-%d").map_err(|_| ApiError::Invalid("paid_on musí být YYYY-MM-DD.".into()))?,
            None => today(),
        };
        let db = super::act_db(&s);
        let c = sqlx::query("select id, customer_id, amount_minor, state from act_charge where no = $1").bind(&no).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Předpis {no} nenalezen.")))?;
        if c.get::<String, _>("state") != "open" {
            return Err(ApiError::Invalid(format!("Předpis {no} není otevřený.")));
        }
        let cid: String = c.get("id");
        let pid = ids::entity_id("apay");
        sqlx::query(
            "insert into act_payment (id, customer_id, charge_ids, amount_minor, method, provider, state, paid_at, created_by)
             values ($1, $2, $3, $4, $5, 'manual', 'paid', ($6::date + time '12:00') at time zone 'Europe/Prague', $7)",
        )
        .bind(&pid).bind(c.get::<String, _>("customer_id")).bind(vec![cid.clone()]).bind(c.get::<i64, _>("amount_minor")).bind(method).bind(paid_on).bind(&ctx.actor)
        .execute(db).await.map_err(db_err)?;
        sqlx::query("update act_charge set state = 'paid', paid_at = ($2::date + time '12:00') at time zone 'Europe/Prague', paid_method = $3, payment_id = $4, updated_at = now() where id = $1")
            .bind(&cid).bind(paid_on).bind(method).bind(&pid).execute(db).await.map_err(db_err)?;
        let balance = after_paid(db, &cid).await?;
        issue_receipt(db, &cid, &pid).await?;
        super::notify::payment_received(&s, &cid).await;
        audit(db, &ctx, "charge.mark_paid", "act_charge", &no, json!({ "method": method, "paid_on": paid_on.to_string(), "balance": balance })).await;
        let mut row = charge_by_no(&s, &no).await?;
        row["balance_charge"] = json!(balance);
        Ok(row)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn remind(State(s): St, Extension(ctx): Extension<ActCtx>, Path(no): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        let n = sqlx::query("update act_charge set reminders = reminders || jsonb_build_array(jsonb_build_object('level', 'manual', 'at', now(), 'by', $2::text)), updated_at = now() where no = $1 and state = 'open'")
            .bind(&no).bind(&ctx.actor).execute(db).await.map_err(db_err)?;
        if n.rows_affected() == 0 {
            return Err(ApiError::Invalid(format!("Předpis {no} není otevřený nebo neexistuje.")));
        }
        let count: i64 = sqlx::query_scalar("select jsonb_array_length(reminders)::bigint from act_charge where no = $1").bind(&no).fetch_one(db).await.map_err(db_err)?;
        let sent = super::notify::payment_reminder(&s, &no, count as usize).await;
        audit(db, &ctx, "charge.remind", "act_charge", &no, json!({ "sent": sent })).await;
        charge_by_no(&s, &no).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn void_charge(State(s): St, Extension(ctx): Extension<ActCtx>, Path(no): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let reason = b.get("reason").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if reason.is_empty() {
            return Err(ApiError::Invalid("Napište důvod zrušení předpisu.".into()));
        }
        let db = super::act_db(&s);
        let n = sqlx::query("update act_charge set state = 'void', void_reason = $2, updated_at = now() where no = $1 and state = 'open'")
            .bind(&no).bind(&reason).execute(db).await.map_err(db_err)?;
        if n.rows_affected() == 0 {
            return Err(ApiError::Invalid(format!("Předpis {no} není otevřený nebo neexistuje.")));
        }
        audit(db, &ctx, "charge.void", "act_charge", &no, json!({ "reason": reason })).await;
        charge_by_no(&s, &no).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── pojišťovny ───────────────────────────────────────────────────────────────

fn insurer_view(mut v: Value) -> Value {
    v["amount"] = kc_i(num(&v["amount_minor"]));
    v
}

async fn insurers(State(s): St, Extension(ctx): Extension<ActCtx>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match json_query(super::act_db(&s), "select * from act_insurer order by code", &[]).await {
        Ok(r) => { let items: Vec<Value> = r.into_iter().map(insurer_view).collect(); let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}

async fn insurer_put(State(s): St, Extension(ctx): Extension<ActCtx>, Path(code): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let mut b = super::pick(&body_obj(&body)?, &["short", "name", "amount", "amount_minor", "how", "own_form", "year", "source_url", "active"])?;
        if let Some(a) = b.remove("amount") {
            let kc = a.as_f64().ok_or_else(|| ApiError::Invalid("amount je částka v Kč.".into()))?;
            b.insert("amount_minor".into(), json!((kc * 100.0).round() as i64));
        }
        let db = super::act_db(&s);
        sqlx::query("insert into act_insurer (code, short, name, year) values ($1, $1, $1, extract(year from current_date)::smallint) on conflict (code) do nothing")
            .bind(&code).execute(db).await.map_err(db_err)?;
        if !b.is_empty() {
            let cols: Vec<String> = b.keys().map(|k| format!("\"{k}\"")).collect();
            let sql = format!(
                "update act_insurer set ({c}, updated_at) = (select {c}, now() from jsonb_populate_record(null::act_insurer, $1)) where code = $2",
                c = cols.join(", ")
            );
            sqlx::query(&sql).bind(Value::Object(b.clone())).bind(&code).execute(db).await.map_err(db_err)?;
        }
        audit(db, &ctx, "insurer.update", "act_insurer", &code, Value::Object(b)).await;
        let v = json_query(db, "select * from act_insurer where code = $1", &[code.clone()]).await?.into_iter().next().unwrap_or(Value::Null);
        Ok(insurer_view(v))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

const INSURANCE_ROW_SQL: &str = r#"
select q.id, q.no, q.customer_id, q.child_id, coalesce(ch.first_name || ' ' || ch.last_name, '') as child,
       json_build_object('code', q.insurer_code, 'short', coalesce(i.short, q.insurer_code), 'name', i.name) as insurer,
       q.charge_ids, coalesce((select array_agg(x.no order by x.no) from act_charge x where x.id = any(q.charge_ids)), '{}') as charges,
       q.mode, q.status, q.created_at::date::text as date, q.created_at, q.text, q.reject_reason, q.document_id, q.form_file_key
  from act_insurance_request q left join act_child ch on ch.id = q.child_id left join act_insurer i on i.code = q.insurer_code
 where true"#;

async fn insurance_rows(s: &AppState, extra: &str, binds: &[String]) -> Result<Vec<Value>, ApiError> {
    let rows = json_query(super::act_db(s), &format!("{INSURANCE_ROW_SQL}{extra}"), binds).await?;
    let ids: Vec<String> = rows.iter().filter_map(|v| v.get("customer_id").and_then(Value::as_str).map(String::from)).collect();
    let ps = super::parents(&s.db, &ids).await?;
    Ok(rows
        .into_iter()
        .map(|mut v| {
            // Smlouva Studia: `receipt` = potvrzení vystaví spolek (v DB `pdf`), `form` = formulář pojišťovny.
            if v["mode"] == "pdf" {
                v["mode"] = json!("receipt");
            }
            let p = v.get("customer_id").and_then(Value::as_str).and_then(|c| ps.get(c)).cloned().unwrap_or(json!({ "name": null }));
            v["parent"] = p;
            let form = v.get("form_file_key").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from);
            v["form_url"] = form.and_then(|k| crate::store::private_files::presigned_get(&k, 300)).map(Value::String).unwrap_or(Value::Null);
            v
        })
        .collect())
}

async fn insurance_requests(State(s): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let (extra, b) = match q.get("status").filter(|v| !v.is_empty()) {
        Some(st) => (" and q.status = $1 order by q.created_at".to_string(), vec![st.clone()]),
        None => (" order by q.created_at desc limit 500".to_string(), vec![]),
    };
    match insurance_rows(&s, &extra, &b).await {
        Ok(items) => { let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}

async fn insurance_one(s: &AppState, no: &str) -> Result<Value, ApiError> {
    insurance_rows(s, " and q.no = $1", &[no.to_string()]).await?.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Žádost {no} nenalezena.")))
}

async fn insurance_issue(State(s): St, Extension(ctx): Extension<ActCtx>, Path(no): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        let q = sqlx::query("select id, customer_id, child_id, charge_ids, status from act_insurance_request where no = $1").bind(&no).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Žádost {no} nenalezena.")))?;
        if q.get::<String, _>("status") == "done" {
            return insurance_one(&s, &no).await;
        }
        // Záznam dokladu; samotné PDF (`activity-insurance-confirmation`) vyrobí modul dokladů při prvním stažení.
        let doc = ids::entity_id("adoc");
        let number = next_doc_no(db, "PO", today().year()).await?;
        sqlx::query("insert into act_document (id, kind, number, customer_id, child_id, facts) values ($1, 'insurance_confirmation', $2, $3, $4, jsonb_build_object('request', $5::text, 'charge_ids', $6::text[]))")
            .bind(&doc).bind(&number).bind(q.get::<String, _>("customer_id")).bind(q.get::<String, _>("child_id")).bind(&no).bind(q.get::<Vec<String>, _>("charge_ids"))
            .execute(db).await.map_err(db_err)?;
        sqlx::query("update act_insurance_request set status = 'done', document_id = $2, updated_at = now() where no = $1").bind(&no).bind(&doc).execute(db).await.map_err(db_err)?;
        audit(db, &ctx, "insurance.issue", "act_insurance_request", &no, json!({ "document": doc })).await;
        insurance_one(&s, &no).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn insurance_reject(State(s): St, Extension(ctx): Extension<ActCtx>, Path(no): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let reason = body_obj(&body)?.get("reason").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if reason.is_empty() {
            return Err(ApiError::Invalid("Napište důvod zamítnutí.".into()));
        }
        let db = super::act_db(&s);
        let n = sqlx::query("update act_insurance_request set status = 'rejected', reject_reason = $2, updated_at = now() where no = $1 and status = 'wait'")
            .bind(&no).bind(&reason).execute(db).await.map_err(db_err)?;
        if n.rows_affected() == 0 {
            return Err(ApiError::Invalid(format!("Žádost {no} nečeká na vyřízení.")));
        }
        audit(db, &ctx, "insurance.reject", "act_insurance_request", &no, json!({ "reason": reason })).await;
        insurance_one(&s, &no).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Souhrn pro pojišťovny za rok (zaplacené předpisy, které jdou proplatit).
async fn summary_json(db: &PgPool, year: i32) -> Result<Value, ApiError> {
    let rows = json_query(
        db,
        r#"select i.code, i.short, ch.id as child_id, ch.first_name || ' ' || ch.last_name as child, ch.birth_date::text as born,
                  sum(x.amount_minor) as paid_minor, array_agg(x.no order by x.no) as charges,
                  (select q.status from act_insurance_request q where q.child_id = ch.id and q.insurer_code = i.code order by q.created_at desc limit 1) as request_status
             from act_charge x join act_child ch on ch.id = x.child_id join act_insurer i on i.code = ch.insurer_code
            where x.state = 'paid' and x.insurable and extract(year from x.paid_at) = $1::int
            group by i.code, i.short, ch.id order by i.code, ch.last_name, ch.first_name"#,
        &[year.to_string()],
    )
    .await?;
    let mut items: Vec<Value> = Vec::new();
    for r in rows {
        let code = r["code"].clone();
        if items.last().is_none_or(|l| l["code"] != code) {
            items.push(json!({ "code": code, "short": r["short"], "count": 0, "paid_total": 0, "paid_total_minor": 0, "children": [] }));
        }
        let it = items.last_mut().expect("právě vložená");
        let paid = num(&r["paid_minor"]);
        let total = num(&it["paid_total_minor"]) + paid;
        it["paid_total_minor"] = json!(total);
        it["paid_total"] = kc_i(total);
        it["count"] = json!(num(&it["count"]) + 1);
        if let Some(a) = it["children"].as_array_mut() {
            a.push(json!({ "child_id": r["child_id"], "child": r["child"], "born": r["born"], "paid_total": kc_i(paid), "paid_total_minor": paid, "charges": r["charges"], "request_status": r["request_status"] }));
        }
    }
    Ok(json!({ "year": year, "items": items }))
}

async fn insurers_summary(State(s): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let year = q.get("year").and_then(|y| y.parse().ok()).unwrap_or_else(|| today().year());
    match summary_json(super::act_db(&s), year).await { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── exporty (CSV přes podepsaný odkaz) ───────────────────────────────────────

async fn export_link(Extension(ctx): Extension<ActCtx>, Path(name): Path<String>, Query(q): Q) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let year = q.get("year").and_then(|y| y.parse::<i32>().ok()).unwrap_or_else(|| today().year());
    let (kind, file) = match name.as_str() {
        "payments.csv" => ("payments.csv", format!("platby-aktivity-{year}.csv")),
        "insurers.csv" => ("insurers.csv", format!("pojistovny-{year}.csv")),
        "setup.json" => ("setup.json", format!("aktivity-nastaveni-{}.json", today())),
        _ => return err(ApiError::NotFound(format!("Export {name} neexistuje."))),
    };
    match super::file_link(kind, json!({ "year": year }), &file) { Ok(v) => ok(v), Err(e) => err(e) }
}

fn csv_cell(s: &str) -> String {
    if s.contains([';', '"', '\n', '\r']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s.to_string() }
}

fn csv(rows: Vec<Vec<String>>) -> String {
    let mut out = String::from("\u{feff}");
    for r in rows {
        out.push_str(&r.iter().map(|c| csv_cell(c)).collect::<Vec<_>>().join(";"));
        out.push_str("\r\n");
    }
    out
}

/// Kč s desetinnou čárkou pro účetní (`2000,00`).
fn kc_cs(minor: i64) -> String {
    format!("{},{:02}", minor / 100, (minor % 100).abs())
}

fn sval(v: &Value) -> String {
    match v { Value::String(s) => s.clone(), Value::Null => String::new(), other => other.to_string() }
}

async fn payments_csv(s: &AppState, year: i32) -> Result<String, ApiError> {
    let rows = json_query(
        super::act_db(s),
        &format!("{CHARGE_ROW_SQL} and x.state in ('paid','refunded') and extract(year from x.paid_at) = $1::int order by x.paid_at, x.no"),
        &[year.to_string()],
    )
    .await?;
    let rows = with_parents(s, rows).await?;
    let mut out = vec![["Číslo", "VS", "Zaplaceno", "Částka (Kč)", "Způsob", "Druh", "Název", "Období", "Dítě", "Rodič", "E-mail rodiče", "Stav"].map(String::from).to_vec()];
    for r in rows {
        let paid = sval(&r["paid_at"]).chars().take(10).collect::<String>();
        let method = match sval(&r["paid_method"]).as_str() { "card" => "kartou", "wallet" => "peněženkou", "transfer" => "převodem", "cash" => "hotově", o => o }.to_string();
        out.push(vec![
            sval(&r["no"]), sval(&r["vs"]), paid, kc_cs(num(&r["amount_minor"])), method, sval(&r["kind"]), sval(&r["title"]), sval(&r["subtitle"]),
            sval(&r["child"]), sval(&r["parent"]["name"]), sval(&r["parent"]["email"]), sval(&r["state"]),
        ]);
    }
    Ok(csv(out))
}

async fn insurers_csv(s: &AppState, year: i32) -> Result<String, ApiError> {
    let v = summary_json(super::act_db(s), year).await?;
    let mut out = vec![["Pojišťovna", "Kód", "Dítě", "Narozeno", "Zaplaceno (Kč)", "Předpisy", "Žádost"].map(String::from).to_vec()];
    for it in v["items"].as_array().cloned().unwrap_or_default() {
        for c in it["children"].as_array().cloned().unwrap_or_default() {
            let charges = c["charges"].as_array().map(|a| a.iter().map(sval).collect::<Vec<_>>().join(", ")).unwrap_or_default();
            out.push(vec![sval(&it["short"]), sval(&it["code"]), sval(&c["child"]), sval(&c["born"]), kc_cs(num(&c["paid_total_minor"])), charges, sval(&c["request_status"])]);
        }
    }
    Ok(csv(out))
}

async fn serve_file(State(s): St, Path(token): Path<String>) -> Response {
    let Some((kind, p, filename)) = super::file_claims(&token) else {
        return (StatusCode::FORBIDDEN, "Odkaz vypršel nebo je neplatný. Vygenerujte ho ve Studiu znovu.").into_response();
    };
    if kind == "pdf" {
        return match super::docs::render(&s, &p).await {
            Ok(bytes) => (
                [
                    (header::CONTENT_TYPE, "application/pdf".to_string()),
                    (header::CONTENT_DISPOSITION, format!("inline; filename=\"{filename}\"")),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                ],
                bytes,
            )
                .into_response(),
            Err(e) => err(e),
        };
    }
    if kind == "account.json" || kind == "ics" {
        let cust = p.get("customer").and_then(Value::as_str).unwrap_or("").to_string();
        let out = if kind == "ics" {
            super::extras::ics_event(&s, &cust, p.get("id").and_then(Value::as_str).unwrap_or("")).await.map(|x| ("text/calendar; charset=utf-8", x.1))
        } else {
            super::extras::account_export(&s, &cust).await.map(|v| ("application/json; charset=utf-8", serde_json::to_string_pretty(&v).unwrap_or_default()))
        };
        return match out {
            Ok((ct, text)) => (
                [
                    (header::CONTENT_TYPE, ct.to_string()),
                    (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}\"")),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                ],
                text,
            )
                .into_response(),
            Err(e) => err(e),
        };
    }
    if kind == "setup.json" {
        return match super::io::export(super::act_db(&s)).await {
            Ok(v) => (
                [
                    (header::CONTENT_TYPE, "application/json; charset=utf-8".to_string()),
                    (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}\"")),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                ],
                serde_json::to_string_pretty(&v).unwrap_or_default(),
            )
                .into_response(),
            Err(e) => err(e),
        };
    }
    let year = p.get("year").and_then(Value::as_i64).unwrap_or_else(|| today().year() as i64) as i32;
    let body = match kind.as_str() {
        "payments.csv" => payments_csv(&s, year).await,
        "insurers.csv" => insurers_csv(&s, year).await,
        _ => Err(ApiError::NotFound("Soubor neexistuje.".into())),
    };
    match body {
        Ok(text) => (
            [
                (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
                (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}\"")),
                (header::CACHE_CONTROL, "no-store".to_string()),
            ],
            text,
        )
            .into_response(),
        Err(e) => err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn price_by_slots_and_plan() {
        let p = json!({ "1": { "term": 200000, "year": 400000 }, "2": { "term": 370000, "year": 740000 } });
        assert_eq!(club_price(&p, 1, "term"), 200000);
        assert_eq!(club_price(&p, 2, "year"), 740000);
        assert_eq!(club_price(&p, 3, "term"), 0, "3 dny bez ceny za 3× → 0 (no_price), ne levnější ceník");
        assert_eq!(club_price(&p, 0, "term"), 200000);
        let p3 = json!({ "1": { "term": 200000, "year": 400000 }, "2": { "term": 370000, "year": 740000 }, "3": { "term": 520000, "year": 1040000 } });
        assert_eq!(club_price(&p3, 3, "term"), 520000);
        assert_eq!(club_price(&p3, 4, "year"), 1040000, "4+ dní = cena za 3×");
        assert_eq!(club_price(&json!({ "1": { "term": 200000 } }), 2, "term"), 0, "2 dny bez ceny za 2× → 0");
    }

    #[test]
    fn czech_ranges_and_money() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        assert_eq!(date_range_cs(d(2027, 7, 17), d(2027, 7, 24)), "17.–24. 7. 2027");
        assert_eq!(date_range_cs(d(2027, 6, 30), d(2027, 7, 4)), "30. 6.–4. 7. 2027");
        assert_eq!(kc_cs(200000), "2000,00");
        assert_eq!(kc_cs(12345), "123,45");
        assert_eq!(csv_cell("a;b"), "\"a;b\"");
    }
}
