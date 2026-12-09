//! Přehled — `operations/summary`, `operations/statistics`, `operations/discounts` (admin díl 7).
//!
//! Všechno se počítá při požadavku z řádků modulů jako v Meduse; objednávky přes
//! `orders::build` (= `getOrdersListWorkflow`: `total` z položek, `payment_status`).
//!
//! Pasti:
//! - `discounts` řadí srovnávačem, který pro dvě `null` vrací vždy 1 (nekonzistentní) —
//!   výsledek závisí na průběhu TimSortu ve V8 → `jsort::v8_sort`.
//! - `summary.shop.active_selections` je počet **končících** výběrů (tak to Medusa počítá).
//! - Seznamy modulů bez `order` = podle `id` (MikroORM v Meduse), `take` jako v kódu routy.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Datelike, TimeZone, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::merchant_orders::{jn, truthy};
use crate::{db::row_json, error::ApiResult, provoz::customer_email::to_number, store::catalog::query_pairs, AppState};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn ms(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_str).and_then(|t| DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis())
}

fn iso(t: i64) -> String {
    crate::db::iso(Utc.timestamp_millis_opt(t).single().unwrap_or_default())
}

fn rows_of(rows: Vec<sqlx::postgres::PgRow>) -> Vec<Value> {
    rows.iter().map(|r| Value::Object(row_json(r))).collect()
}

/// `Math.floor` / `Math.ceil` dělení dny (JS čísla).
fn floor_days(d: i64) -> i64 {
    (d as f64 / DAY_MS as f64).floor() as i64
}
fn ceil_days(d: i64) -> i64 {
    (d as f64 / DAY_MS as f64).ceil() as i64
}

// ── GET /admin/operations/discounts ─────────────────────────────────────────────

fn status_from(starts: Option<i64>, ends: Option<i64>, now: i64) -> &'static str {
    if ends.is_some_and(|e| e < now) {
        return "ended";
    }
    if starts.is_some_and(|s| s > now) {
        return "scheduled";
    }
    "running"
}

pub async fn discounts(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let now = Utc::now().timestamp_millis();
    let until = |v: Option<&Value>| ms(v).map(|e| jn(ceil_days(e - now) as f64)).unwrap_or(Value::Null);
    let selections = rows_of(sqlx::query("select * from seasonal_selection where deleted_at is null order by id").fetch_all(pool).await?);
    let item_counts: HashMap<String, i64> = sqlx::query("select selection_id, count(*)::int8 n from seasonal_selection_item where deleted_at is null group by selection_id")
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get::<String, _>("selection_id"), r.get::<i64, _>("n")))
        .collect();
    let price_lists = rows_of(sqlx::query("select id, title, status, starts_at, ends_at from price_list where deleted_at is null order by id").fetch_all(pool).await?);
    let promotions = rows_of(
        sqlx::query(
            "select p.id, p.code, p.status, p.is_automatic, c.name as campaign_name
               from promotion p left join promotion_campaign c on c.id = p.campaign_id and c.deleted_at is null
              where p.deleted_at is null order by p.id",
        )
        .fetch_all(pool)
        .await?,
    );
    let mut rows: Vec<Value> = Vec::new();
    for sel in &selections {
        if s(sel, "publication_status") == Some("archived") {
            continue;
        }
        let n = item_counts.get(s(sel, "id").unwrap_or("")).copied().unwrap_or(0);
        let linked = truthy(sel.get("linked_price_list_id"));
        rows.push(json!({
            "id": sel.get("id"),
            "kind": "selection",
            "title": sel.get("title"),
            "detail": if linked { format!("{n} produktů se slevou") } else { format!("{n} produktů, bez slevy") },
            "status": status_from(ms(sel.get("starts_at")), ms(sel.get("ends_at")), now),
            "starts_at": sel.get("starts_at").cloned().unwrap_or(Value::Null),
            "ends_at": sel.get("ends_at").cloned().unwrap_or(Value::Null),
            "ends_in_days": until(sel.get("ends_at")),
            "edit_path": "/sezonni-vybery",
        }));
    }
    let linked: HashSet<&str> = selections.iter().filter(|x| truthy(x.get("linked_price_list_id"))).filter_map(|x| s(x, "linked_price_list_id")).collect();
    for pl in &price_lists {
        let id = s(pl, "id").unwrap_or("");
        if linked.contains(id) {
            continue;
        }
        let active = s(pl, "status") == Some("active");
        rows.push(json!({
            "id": id,
            "kind": "price_list",
            "title": pl.get("title"),
            "detail": if active { "Akční ceník" } else { "Rozpracovaný ceník" },
            "status": if active { status_from(ms(pl.get("starts_at")), ms(pl.get("ends_at")), now) } else { "scheduled" },
            "starts_at": pl.get("starts_at").cloned().unwrap_or(Value::Null),
            "ends_at": pl.get("ends_at").cloned().unwrap_or(Value::Null),
            "ends_in_days": until(pl.get("ends_at")),
            "edit_path": format!("/price-lists/{id}"),
        }));
    }
    // Použití kódů: prvních 1000 objednávek (podle id), každý kód jednou na objednávku.
    let mut usage: HashMap<String, i64> = HashMap::new();
    for r in sqlx::query(
        r#"with o as (select id, version from "order" where deleted_at is null order by id limit 1000)
           select o.id, array_agg(distinct a.code) as codes
             from o join order_item oi on oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
             join order_line_item_adjustment a on a.item_id = li.id and a.deleted_at is null and a.code is not null and a.code <> ''
            group by o.id"#,
    )
    .fetch_all(pool)
    .await?
    {
        for c in r.get::<Vec<String>, _>("codes") {
            *usage.entry(c).or_default() += 1;
        }
    }
    for p in &promotions {
        let automatic = truthy(p.get("is_automatic"));
        let code = p.get("code").filter(|c| truthy(Some(c)));
        rows.push(json!({
            "id": p.get("id"),
            "kind": if automatic { "automatic" } else { "code" },
            "title": if automatic {
                p.get("campaign_name").filter(|c| truthy(Some(c))).cloned().unwrap_or(json!("Automatická sleva"))
            } else {
                p.get("code").cloned().unwrap_or(Value::Null)
            },
            "detail": if automatic { "Platí sama, zákazník nic nezadává" } else { "Zákazník zadá kód v košíku" },
            "status": if s(p, "status") == Some("active") { "running" } else { "scheduled" },
            "used_count": match code { Some(c) => json!(usage.get(&crate::body::js_string(c)).copied().unwrap_or(0)), None => Value::Null },
            "starts_at": null,
            "ends_at": null,
            "ends_in_days": null,
            "edit_path": format!("/promotions/{}", s(p, "id").unwrap_or("")),
        }));
    }
    let rank = |r: &Value| match s(r, "status") {
        Some("running") => 0,
        Some("scheduled") => 1,
        _ => 2,
    };
    // Srovnávač z routy: dvě `null` → 1 (nekonzistentní, rozhoduje průběh TimSortu).
    super::jsort::v8_sort(&mut rows, |a, b| {
        let (ra, rb) = (rank(a), rank(b));
        if ra != rb {
            return ra - rb;
        }
        let (da, db) = (a.get("ends_in_days").and_then(Value::as_i64), b.get("ends_in_days").and_then(Value::as_i64));
        match (da, db) {
            (None, _) => 1,
            (_, None) => -1,
            (Some(x), Some(y)) => (x - y).signum() as i32,
        }
    });
    let running = rows.iter().filter(|r| s(r, "status") == Some("running")).count();
    Ok(Json(json!({ "discounts": rows, "running": running })))
}

// ── GET /admin/operations/statistics ────────────────────────────────────────────

const STAT_FIELDS: &str = "id,created_at,currency_code,total,items.*,payment_collections.status,payment_collections.amount,\
payment_collections.captured_amount,payment_collections.refunded_amount,email";
const MONTHS: [&str; 12] = ["led", "úno", "bře", "dub", "kvě", "čvn", "čvc", "srp", "zář", "říj", "lis", "pro"];

/// `cartFunnel(carts, orders, now)` (`lib/cart-funnel.ts`): lidé, ne košíky.
fn cart_funnel(carts: &[&Value], orders: &[&Value], now: i64) -> Value {
    let klic = |v: Option<&Value>| v.filter(|x| !x.is_null()).map(crate::body::js_string).unwrap_or_default().trim().to_lowercase();
    let objednali: HashSet<String> = orders.iter().map(|o| klic(o.get("email"))).filter(|e| !e.is_empty()).collect();
    let hranice = now - 60 * 60 * 1000;
    let mut znami: HashSet<String> = HashSet::new();
    let mut neznami = 0i64;
    for c in carts {
        if truthy(c.get("completed_at")) {
            continue;
        }
        if c.get("item_count").and_then(Value::as_i64).unwrap_or(0) == 0 {
            continue;
        }
        if ms(c.get("created_at")).unwrap_or(0) > hranice {
            continue;
        }
        let e = klic(c.get("email"));
        if e.is_empty() {
            neznami += 1;
        } else if !objednali.contains(&e) {
            znami.insert(e);
        }
    }
    let completed = orders.len() as i64;
    let abandoned = znami.len() as i64 + neznami;
    let started = completed + abandoned;
    json!({
        "started": started,
        "completed": completed,
        "abandoned": abandoned,
        "abandoned_known": znami.len(),
        "abandoned_anonymous": neznami,
        "abandonment_rate": if started > 0 { jn(abandoned as f64 / started as f64) } else { json!(0) },
    })
}

fn start_of_day(t: i64) -> i64 {
    let d = Utc.timestamp_millis_opt(t).single().unwrap_or_default();
    Utc.with_ymd_and_hms(d.year(), d.month(), d.day(), 0, 0, 0).single().map(|x| x.timestamp_millis()).unwrap_or(t)
}

/// `buildSeries` — po dnech (7d, 30d), týdnech (3m), měsících (jinak); UTC.
fn build_series(paid: &[&Value], all: &[&Value], period: &str, since: Option<i64>, now: i64) -> Vec<Value> {
    let unit = match period {
        "7d" | "30d" => "day",
        "3m" => "week",
        _ => "month",
    };
    let first = all.iter().fold(now, |m, o| m.min(ms(o.get("created_at")).unwrap_or(now)));
    let from = start_of_day(since.unwrap_or(first));
    let key_of = |t: i64| -> String {
        let d = Utc.timestamp_millis_opt(t).single().unwrap_or_default();
        match unit {
            "month" => format!("{}-{}", d.year(), d.month0()),
            "week" => format!("{}", ((start_of_day(t) - from) as f64 / (7 * DAY_MS) as f64).floor() as i64),
            _ => start_of_day(t).to_string(),
        }
    };
    let mut buckets: Vec<(String, Map<String, Value>, f64, i64)> = Vec::new();
    let point = |label: String, start: i64| {
        let mut m = Map::new();
        m.insert("label".into(), json!(label));
        m.insert("start".into(), json!(iso(start)));
        m
    };
    if unit == "month" {
        let f = Utc.timestamp_millis_opt(from).single().unwrap_or_default();
        let (mut y, mut mo) = (f.year(), f.month0());
        let e = Utc.timestamp_millis_opt(now).single().unwrap_or_default();
        while y < e.year() || (y == e.year() && mo <= e.month0()) {
            let start = Utc.with_ymd_and_hms(y, mo + 1, 1, 0, 0, 0).single().map(|x| x.timestamp_millis()).unwrap_or(0);
            buckets.push((format!("{y}-{mo}"), point(MONTHS[mo as usize].to_string(), start), 0.0, 0));
            mo += 1;
            if mo > 11 {
                mo = 0;
                y += 1;
            }
        }
    } else {
        let step = if unit == "week" { 7 * DAY_MS } else { DAY_MS };
        let (mut t, mut i) = (from, 0);
        while t <= now {
            let d = Utc.timestamp_millis_opt(t).single().unwrap_or_default();
            buckets.push((if unit == "week" { i.to_string() } else { t.to_string() }, point(format!("{}. {}.", d.day(), d.month()), t), 0.0, 0));
            t += step;
            i += 1;
        }
    }
    let idx: HashMap<String, usize> = buckets.iter().enumerate().map(|(i, b)| (b.0.clone(), i)).collect();
    for o in all {
        if let Some(&i) = idx.get(&key_of(ms(o.get("created_at")).unwrap_or(0))) {
            buckets[i].3 += 1;
        }
    }
    for o in paid {
        if let Some(&i) = idx.get(&key_of(ms(o.get("created_at")).unwrap_or(0))) {
            buckets[i].2 += to_number(o.get("total"));
        }
    }
    buckets
        .into_iter()
        .map(|(key, mut m, revenue, orders)| {
            m.insert("key".into(), json!(key));
            m.insert("revenue".into(), jn(revenue));
            m.insert("orders".into(), json!(orders));
            Value::Object(m)
        })
        .collect()
}

pub async fn statistics(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let Some(mut plan) = super::orders::plan(Some(STAT_FIELDS), true, super::orders::LIST_DEFAULTS) else { return crate::error::ApiError::Other(anyhow::anyhow!("plán polí")).into_response() };
    plan.packaging_under_products = false;
    // `String(req.query.period ?? "30d")` — opakovaný parametr je pole („a,b“) → neznámé.
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == "period").map(|(_, v)| v).collect();
    let requested = if vals.is_empty() { "30d".to_string() } else { vals.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(",") };
    let period = if ["7d", "30d", "3m", "6m", "1y", "all"].contains(&requested.as_str()) { requested } else { "30d".into() };
    let days: Option<i64> = match period.as_str() {
        "7d" => Some(7),
        "30d" => Some(30),
        "3m" => Some(90),
        "6m" => Some(180),
        "1y" => Some(365),
        _ => None,
    };
    let r: ApiResult<Value> = async {
        let pool = &state.db;
        let now = Utc::now().timestamp_millis();
        let since = days.map(|d| now - d * DAY_MS);
        let previous_since = days.map(|d| now - 2 * d * DAY_MS);
        let fetch_from = previous_since.or(since);
        let from_dt = fetch_from.and_then(|t| Utc.timestamp_millis_opt(t).single());
        let rows: Vec<_> = sqlx::query(
            r#"select * from "order" where deleted_at is null and is_draft_order = false and ($1::timestamptz is null or created_at >= $1)
                order by created_at desc, id limit 5000"#,
        )
        .bind(from_dt)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .collect();
        let truncated_orders = rows.len() >= 5000;
        let all = super::orders::build(&state, rows, &plan, None, true).await?;
        let in_current = |o: &Value| since.is_none_or(|s| ms(o.get("created_at")).unwrap_or(0) >= s);
        let orders: Vec<&Value> = all.iter().filter(|o| in_current(o)).collect();
        let previous: Vec<&Value> = all.iter().filter(|o| !in_current(o)).collect();
        let is_paid = |o: &&Value| matches!(s(o, "payment_status"), Some("captured" | "partially_captured"));
        let paid: Vec<&Value> = orders.iter().copied().filter(is_paid).collect();
        let prev_paid: Vec<&Value> = previous.iter().copied().filter(is_paid).collect();
        let sum = |l: &[&Value]| l.iter().fold(0.0, |a, o| a + to_number(o.get("total")));
        let revenue = sum(&paid);
        let currency = orders.first().and_then(|o| o.get("currency_code")).filter(|c| truthy(Some(c))).map(crate::body::js_string).unwrap_or_else(|| "czk".into()).to_uppercase();
        let buyers = |l: &[&Value]| {
            l.iter().map(|o| o.get("email").filter(|e| !e.is_null()).map(crate::body::js_string).unwrap_or_default().to_lowercase()).filter(|e| !e.is_empty()).collect::<HashSet<_>>().len()
        };
        // Nejprodávanější z placených objednávek.
        let mut tallies: Vec<(String, Value, Value, f64, f64)> = Vec::new();
        for o in &paid {
            for it in o.get("items").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
                let Some(pid) = it.get("product_id").filter(|p| truthy(Some(p))).map(crate::body::js_string) else { continue };
                let q = to_number(it.get("quantity"));
                let price = to_number(it.get("unit_price"));
                if let Some(t) = tallies.iter_mut().find(|t| t.0 == pid) {
                    t.3 += q;
                    t.4 += q * price;
                } else {
                    tallies.push((
                        pid,
                        it.get("title").filter(|x| !x.is_null()).cloned().unwrap_or(json!("Produkt")),
                        it.get("thumbnail").cloned().unwrap_or(Value::Null),
                        q,
                        q * price,
                    ));
                }
            }
        }
        super::jsort::v8_sort(&mut tallies, |a, b| {
            let d = b.3 - a.3;
            let d = if d != 0.0 { d } else { b.4 - a.4 };
            if d < 0.0 { -1 } else if d > 0.0 { 1 } else { 0 }
        });
        let top: Vec<Value> = tallies
            .into_iter()
            .take(10)
            .map(|t| json!({ "product_id": t.0, "title": t.1, "thumbnail": t.2, "quantity": jn(t.3), "revenue": jn(t.4) }))
            .collect();
        let series = build_series(&paid, &orders, &period, since, now);
        let carts: Vec<Value> = rows_of(
            sqlx::query(
                "select c.id, c.created_at, c.completed_at, c.email,
                        (select count(*) from cart_line_item li where li.cart_id = c.id and li.deleted_at is null)::int8 as item_count
                   from cart c where c.deleted_at is null and ($1::timestamptz is null or c.created_at >= $1) order by c.id limit 20000",
            )
            .bind(from_dt)
            .fetch_all(pool)
            .await?,
        );
        let cur_carts: Vec<&Value> = carts.iter().filter(|c| in_current(c)).collect();
        let prev_carts: Vec<&Value> = carts.iter().filter(|c| !in_current(c)).collect();
        let funnel = cart_funnel(&cur_carts, &orders, now);
        let prev_funnel = cart_funnel(&prev_carts, &previous, now);
        let avg = |l: &[&Value]| if l.is_empty() { json!(0) } else { jn(sum(l) / l.len() as f64) };
        Ok(json!({
            "period": period,
            "since": since.map(iso),
            "generated_at": iso(Utc::now().timestamp_millis()),
            "truncated": truncated_orders || carts.len() >= 20000,
            "orders": {
                "count": orders.len(),
                "paid_count": paid.len(),
                "revenue": jn(revenue),
                "currency_code": currency,
                "average_order_value": avg(&paid),
                "buyers": buyers(&paid),
            },
            "carts": funnel,
            "previous": if days.is_none() { Value::Null } else { json!({
                "count": previous.len(),
                "paid_count": prev_paid.len(),
                "revenue": jn(sum(&prev_paid)),
                "average_order_value": avg(&prev_paid),
                "buyers": buyers(&prev_paid),
                "carts_started": prev_funnel.get("started"),
            }) },
            "series": series,
            "top_products": top,
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── GET /admin/operations/summary ───────────────────────────────────────────────

const SUMMARY_FIELDS: &str = "id,display_id,status,created_at,email,currency_code,total,items.*,summary.*,shipping_methods.*,\
shipping_address.first_name,shipping_address.last_name,customer.first_name,customer.last_name,payment_collections.status,\
payment_collections.amount,payment_collections.captured_amount,payment_collections.refunded_amount,fulfillments.id,\
fulfillments.packed_at,fulfillments.shipped_at,fulfillments.delivered_at,fulfillments.canceled_at";

fn days_since(v: Option<&Value>, now: i64) -> Option<i64> {
    ms(v).map(|t| floor_days(now - t))
}

/// `volbaZDotazu` — jen hodnota ze seznamu, jinak výchozí.
fn volba<'a>(raw: &'a [(String, String)], key: &str, allowed: &[&'a str], fallback: &'a str) -> &'a str {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == key).map(|(_, v)| v).collect();
    match vals.as_slice() {
        [v] => allowed.iter().find(|a| **a == v.as_str()).copied().unwrap_or(fallback),
        _ => fallback,
    }
}

pub async fn summary(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let Some(mut plan) = super::orders::plan(Some(SUMMARY_FIELDS), true, super::orders::LIST_DEFAULTS) else { return crate::error::ApiError::Other(anyhow::anyhow!("plán polí")).into_response() };
    plan.packaging_under_products = false;
    match summary_inner(&state, &raw, &plan).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn summary_inner(state: &AppState, raw: &[(String, String)], plan: &super::orders::Plan) -> ApiResult<Value> {
    let pool = &state.db;
    let now = Utc::now().timestamp_millis();
    let now_dt = Utc.timestamp_millis_opt(now).single().unwrap_or_default();
    let at = |t: i64| Utc.timestamp_millis_opt(t).single().unwrap_or_default();
    let attention_since = at(now - 7 * DAY_MS);
    let ending_before = at(now + 7 * DAY_MS);

    let mut stage_counts: HashMap<&str, i64> = HashMap::new();
    for st in super::merchant_orders::STAGES {
        let n: i64 = sqlx::query_scalar("select count(*) from merchant_order_state where stage = $1 and deleted_at is null").bind(st).fetch_one(pool).await?;
        stage_counts.insert(st, n);
    }

    // Výroba (všechny zakázky + žádosti o platbu).
    let production = rows_of(sqlx::query("select * from production_order where deleted_at is null order by id").fetch_all(pool).await?);
    let ids: Vec<String> = production.iter().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    let reqs = super::wb::requests_by_production(pool, &ids).await?;
    let active: Vec<&Value> = production.iter().filter(|p| !matches!(s(p, "stage"), Some("completed" | "cancelled"))).collect();
    let overdue = active.iter().filter(|p| ms(p.get("estimated_completion_at")).is_some_and(|t| t < now)).count();
    let in_production: Vec<&&Value> = active.iter().filter(|p| s(p, "stage") == Some("in_production")).collect();
    let nearest = in_production.iter().filter_map(|p| ms(p.get("estimated_completion_at"))).min();
    let awaiting: Vec<&&Value> = active.iter().filter(|p| s(p, "stage") == Some("awaiting_balance")).collect();
    let outstanding: f64 = awaiting
        .iter()
        .flat_map(|p| reqs.get(s(p, "id").unwrap_or("")).cloned().unwrap_or_default())
        .filter(|r| s(r, "type") == Some("balance") && matches!(s(r, "status"), Some("draft" | "pending" | "sent")))
        .fold(0.0, |a, r| a + to_number(r.get("amount")));
    let oldest_balance = awaiting.iter().filter_map(|p| days_since(p.get("balance_requested_at"), now)).max();

    let pending_reviews: i64 = sqlx::query_scalar("select count(*) from review where deleted_at is null and status = 'čeká na schválení'").fetch_one(pool).await?;
    let (low, out, _ok, default_threshold) = super::workbench::inventory_alerts(pool).await?;

    // Nezdařené e-maily v okně, vyřešené pozdějším úspěchem se nepočítají.
    let failed = sqlx::query("select id, original_notification_id from notification where deleted_at is null and channel = 'email' and status = 'failure' and created_at >= $1 order by id limit 1000")
        .bind(attention_since)
        .fetch_all(pool)
        .await?;
    let success = sqlx::query("select id, original_notification_id from notification where deleted_at is null and channel = 'email' and status = 'success' order by id limit 1000").fetch_all(pool).await?;
    let mut koreny: HashSet<String> = HashSet::new();
    for r in &success {
        let id: String = r.get("id");
        let orig: Option<String> = r.get("original_notification_id");
        koreny.insert(orig.unwrap_or_else(|| id.clone()));
        koreny.insert(id);
    }
    let failed_count = failed
        .iter()
        .filter(|r| {
            let id: String = r.get("id");
            let orig: Option<String> = r.get("original_notification_id");
            !(koreny.contains(&id) || orig.is_some_and(|o| !o.is_empty() && koreny.contains(&o)))
        })
        .count();
    let carrier_failures: i64 = sqlx::query_scalar(
        "select count(*) from notification where deleted_at is null and channel = 'feed' and trigger_type in ('shipfail', 'carrier') and created_at >= $1",
    )
    .bind(attention_since)
    .fetch_one(pool)
    .await?;

    let ending_lists = rows_of(
        sqlx::query("select id, title, ends_at from price_list where deleted_at is null and status = 'active' and ends_at >= $1 and ends_at <= $2 order by id")
            .bind(now_dt)
            .bind(ending_before)
            .fetch_all(pool)
            .await?,
    );
    let ending_sel = rows_of(
        sqlx::query("select id, title, ends_at from seasonal_selection where deleted_at is null and publication_status = 'published' and ends_at >= $1 and ends_at <= $2 order by id")
            .bind(now_dt)
            .bind(ending_before)
            .fetch_all(pool)
            .await?,
    );
    let active_lists: i64 = sqlx::query_scalar("select count(*) from price_list where deleted_at is null and status = 'active'").fetch_one(pool).await?;
    let promos = sqlx::query("select is_automatic from promotion where deleted_at is null and status = 'active'").fetch_all(pool).await?;
    let automatic = promos.iter().filter(|r| r.get::<bool, _>("is_automatic")).count();
    let mut ending: Vec<Value> = ending_lists
        .iter()
        .map(|l| json!({ "type": "price_list", "title": l.get("title"), "ends_at": l.get("ends_at") }))
        .chain(ending_sel.iter().map(|l| json!({ "type": "seasonal_selection", "title": l.get("title"), "ends_at": l.get("ends_at") })))
        .collect();
    super::jsort::v8_sort(&mut ending, |a, b| (ms(a.get("ends_at")).unwrap_or(0) - ms(b.get("ends_at")).unwrap_or(0)).signum() as i32);

    // „Na řadě“.
    let sort = volba(raw, "next_up_sort", &["oldest", "newest"], "oldest");
    let only = volba(raw, "next_up_only", &["all", "commissions", "payment_problem", "received", "shipping"], "all");
    let commission_orders: HashSet<&str> = production.iter().filter_map(|p| s(p, "order_id")).collect();
    let wanted: Vec<&str> = if only == "all" || only == "commissions" { vec!["payment_problem", "received", "shipping"] } else { vec![only] };
    let scan: i64 = if only == "commissions" { 60 } else { 5 };
    let mut scanned: Vec<Value> = Vec::new();
    if sort == "newest" {
        let list: Vec<String> = wanted.iter().map(|x| x.to_string()).collect();
        scanned.extend(rows_of(
            sqlx::query(&format!("select * from merchant_order_state where deleted_at is null and stage = any($1) order by stage_changed_at desc limit {scan}")).bind(&list).fetch_all(pool).await?,
        ));
    } else {
        for st in &wanted {
            if scanned.len() as i64 >= scan {
                break;
            }
            let take = scan - scanned.len() as i64;
            scanned.extend(rows_of(
                sqlx::query(&format!("select * from merchant_order_state where deleted_at is null and stage = $1 order by stage_changed_at asc limit {take}")).bind(st).fetch_all(pool).await?,
            ));
        }
    }
    let next_states: Vec<Value> = scanned.into_iter().filter(|st| only != "commissions" || commission_orders.contains(s(st, "order_id").unwrap_or(""))).take(5).collect();
    let next_ids: Vec<String> = next_states.iter().filter_map(|x| s(x, "order_id").map(str::to_string)).collect();
    let mut by_order: HashMap<String, Value> = HashMap::new();
    if !next_ids.is_empty() {
        let rows: Vec<_> = sqlx::query(r#"select * from "order" where id = any($1) and deleted_at is null order by id"#).bind(&next_ids).fetch_all(pool).await?.iter().map(row_json).collect();
        for o in super::orders::build(state, rows, plan, None, true).await? {
            if let Some(id) = s(&o, "id") {
                by_order.insert(id.to_string(), o.clone());
            }
        }
    }
    // `new Map(productionOrders…)` — u dvou zakázek jedné objednávky vyhraje poslední.
    let mut po_by_order: HashMap<String, Value> = HashMap::new();
    for p in &production {
        let mut p = p.clone();
        if let Some(m) = p.as_object_mut() {
            m.insert("payment_requests".into(), Value::Array(reqs.get(m.get("id").and_then(Value::as_str).unwrap_or("")).cloned().unwrap_or_default()));
        }
        if let Some(o) = s(&p, "order_id") {
            po_by_order.insert(o.to_string(), p.clone());
        }
    }
    let changes = if next_ids.is_empty() { HashMap::new() } else { super::merchant_orders::load_changes(state, &next_ids).await? };
    let next_up: Vec<Value> = next_states
        .iter()
        .map(|st| {
            let oid = s(st, "order_id").unwrap_or("");
            super::merchant_orders::to_row(st, by_order.get(oid), po_by_order.get(oid), changes.get(oid).map(Vec::as_slice).unwrap_or(&[]), None)
        })
        .collect();
    let shipping_oldest: Option<Value> = sqlx::query("select stage_changed_at from merchant_order_state where deleted_at is null and stage = 'shipping' order by stage_changed_at asc limit 1")
        .fetch_optional(pool)
        .await?
        .map(|r| Value::Object(row_json(&r)));

    let waiting = load_waiting(pool, &active, &reqs, now).await?;

    let money_currency = awaiting.first().and_then(|p| p.get("currency_code")).filter(|c| truthy(Some(c))).map(crate::body::js_string).unwrap_or_else(|| "czk".into()).to_lowercase();
    Ok(json!({
        "generated_at": iso(now),
        "attention": {
            "payment_problems": stage_counts.get("payment_problem").copied().unwrap_or(0),
            "failed_emails": failed_count,
            "carrier_failures": carrier_failures,
            "overdue_production": overdue,
            "window_days": 7,
        },
        "today": {
            "new_orders": stage_counts.get("received").copied().unwrap_or(0),
            "working": stage_counts.get("working").copied().unwrap_or(0),
            "shipping": stage_counts.get("shipping").copied().unwrap_or(0),
            "shipping_oldest_days": shipping_oldest.as_ref().and_then(|r| days_since(r.get("stage_changed_at"), now)),
            "awaiting_balance": {
                "count": awaiting.len(),
                "outstanding_amount": jn(outstanding),
                "currency_code": money_currency,
                "oldest_request_days": oldest_balance,
            },
            "in_production": {
                "count": in_production.len(),
                "nearest_deadline": nearest.map(iso),
            },
        },
        "shop": {
            "low_stock": low.len(),
            "sold_out": out.len(),
            "low_stock_threshold": default_threshold,
            "pending_reviews": pending_reviews,
            "ending_soon": ending,
            "active_sales": active_lists,
            "active_selections": ending_sel.len(),
            "discount_codes": promos.len() - automatic,
            "automatic_discounts": automatic,
        },
        "waiting": waiting,
        "next_up": next_up,
    }))
}

/// „Čeká na vás“ (`loadWaiting` + `lib/prehled-ceka.ts`).
async fn load_waiting(pool: &sqlx::PgPool, active: &[&Value], reqs: &HashMap<String, Vec<Value>>, now: i64) -> ApiResult<Value> {
    let _ = reqs;
    // Zadání a domluvené ceny, které čekají na majitelku (jen aktivní zakázky).
    let agreed = |p: &Value| {
        if p.get("line_total").is_some_and(|v| !v.is_null()) {
            to_number(p.get("line_total")) <= 0.005
        } else {
            to_number(p.get("original_total")) <= 0.005
        }
    };
    let to_confirm = active
        .iter()
        .filter(|p| {
            s(p, "stage") == Some("specification_pending")
                || (s(p, "stage") == Some("confirmed") && agreed(p) && !truthy(p.get("final_total_confirmed_at")) && to_number(p.get("agreed_total")) <= 0.005)
        })
        .count();

    // Reklamace.
    let mut claims = json!({ "new": 0, "received": 0, "overdue": 0, "overdue_first": null });
    let mut first_due = i64::MAX;
    let (mut n_new, mut n_rec, mut n_over) = (0, 0, 0);
    for r in sqlx::query("select id, status, resolve_by from return_request where deleted_at is null and status in ('pending', 'approved', 'received') order by id").fetch_all(pool).await? {
        let r = Value::Object(row_json(&r));
        let st = s(&r, "status").unwrap_or("").to_string();
        if let Some(due) = ms(r.get("resolve_by")).filter(|d| *d < now) {
            n_over += 1;
            if due < first_due {
                first_due = due;
                claims["overdue_first"] = json!({ "id": r.get("id"), "status": st });
            }
            continue;
        }
        if st == "pending" {
            n_new += 1;
        }
        if st == "received" {
            n_rec += 1;
        }
    }
    claims["new"] = json!(n_new);
    claims["received"] = json!(n_rec);
    claims["overdue"] = json!(n_over);

    // Kurzy: jen žádosti s termínem (prvních 200 podle id).
    let seat: i64 = sqlx::query_scalar(
        "select count(*) from (select w.term_id from course_waitlist w where w.deleted_at is null and w.status = 'waiting' order by w.id limit 200) x
          where exists(select 1 from course_term t where t.id = x.term_id and t.deleted_at is null)",
    )
    .fetch_one(pool)
    .await?;
    let cancel: i64 = sqlx::query_scalar(
        "select count(*) from (select r.term_id from course_reservation r where r.deleted_at is null and r.cancel_request_status = 'pending' order by r.id limit 200) x
          where exists(select 1 from course_term t where t.id = x.term_id and t.deleted_at is null)",
    )
    .fetch_one(pool)
    .await?;

    // Zásilky s potíží.
    let returned_since = Utc.timestamp_millis_opt(now - 7 * DAY_MS).single().unwrap_or_default();
    let stored_before = Utc.timestamp_millis_opt(now - 5 * DAY_MS).single().unwrap_or_default();
    let parcels = rows_of(
        sqlx::query(
            "select * from parcel_tracking where deleted_at is null and (
                (phase = 'returned' and returned_at >= $1) or (phase = 'problem' and done = false)
                or (phase = 'stored' and done = false and stored_at <= $2)) order by id limit 50",
        )
        .bind(returned_since)
        .bind(stored_before)
        .fetch_all(pool)
        .await?,
    );
    let mut issues: Vec<(i32, Option<i64>, Value)> = Vec::new();
    for p in &parcels {
        let base = |kind: &str, days: Option<i64>| {
            json!({ "order_id": p.get("order_id"), "parcel_code": p.get("parcel_code").cloned().unwrap_or(Value::Null), "text": p.get("last_state_text").cloned().unwrap_or(Value::Null), "kind": kind, "days": days })
        };
        let between = |t: i64| floor_days(now - t).max(0);
        match s(p, "phase") {
            Some("returned") => {
                let t = ms(p.get("returned_at"));
                if t.is_none_or(|t| now - t <= 7 * DAY_MS) {
                    let d = t.map(between);
                    issues.push((0, d, base("returned", d)));
                }
                continue;
            }
            _ if truthy(p.get("done")) => continue,
            Some("problem") => issues.push((1, None, base("problem", None))),
            Some("stored") => {
                if let Some(t) = ms(p.get("stored_at")).filter(|t| now - t >= 5 * DAY_MS) {
                    issues.push((2, Some(between(t)), base("stored", Some(between(t)))));
                }
            }
            _ => {}
        }
    }
    super::jsort::v8_sort(&mut issues, |a, b| {
        let r = a.0 - b.0;
        if r != 0 {
            return r;
        }
        (b.1.unwrap_or(0) - a.1.unwrap_or(0)).signum() as i32
    });

    // Žádosti o změnu objednávky (3 dny, prvních 100 podle id), jedna na objednávku.
    let change_since = Utc.timestamp_millis_opt(now - 3 * DAY_MS).single().unwrap_or_default();
    let notes = rows_of(
        sqlx::query("select id, resource_id, created_at from notification where deleted_at is null and channel = 'feed' and trigger_type = 'order-change' and created_at >= $1 order by id limit 100")
            .bind(change_since)
            .fetch_all(pool)
            .await?,
    );
    let mut latest: Vec<(String, i64)> = Vec::new();
    for n in &notes {
        let Some(rid) = s(n, "resource_id").filter(|x| !x.is_empty()) else { continue };
        let t = ms(n.get("created_at")).unwrap_or(0);
        match latest.iter_mut().find(|x| x.0 == rid) {
            Some(x) => {
                if t > x.1 {
                    x.1 = t;
                }
            }
            None => latest.push((rid.to_string(), t)),
        }
    }
    super::jsort::v8_sort(&mut latest, |a, b| (b.1 - a.1).signum() as i32);

    let parcels_total = issues.len();
    let changes_total = latest.len();
    let listed_parcels: Vec<Value> = issues.into_iter().take(5).map(|x| x.2).collect();
    let listed_changes: Vec<(String, i64)> = latest.into_iter().take(5).collect();
    let mut ids: Vec<String> = Vec::new();
    for id in listed_parcels.iter().filter_map(|p| s(p, "order_id").map(str::to_string)).chain(listed_changes.iter().map(|c| c.0.clone())) {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let mut display: HashMap<String, Value> = HashMap::new();
    if !ids.is_empty() {
        for r in sqlx::query(r#"select id, display_id from "order" where id = any($1) and deleted_at is null"#).bind(&ids).fetch_all(pool).await? {
            let m = row_json(&r);
            display.insert(m.get("id").and_then(Value::as_str).unwrap_or("").to_string(), m.get("display_id").cloned().unwrap_or(Value::Null));
        }
    }
    let parcels_out: Vec<Value> = listed_parcels
        .into_iter()
        .map(|mut p| {
            let d = display.get(s(&p, "order_id").unwrap_or("")).cloned().unwrap_or(Value::Null);
            p["display_id"] = d;
            p
        })
        .collect();
    let changes_out: Vec<Value> = listed_changes
        .into_iter()
        .map(|(oid, t)| json!({ "order_id": oid, "requested_at": if t != 0 { json!(iso(t)) } else { Value::Null }, "display_id": display.get(&oid).cloned().unwrap_or(Value::Null) }))
        .collect();
    Ok(json!({
        "commissions_to_confirm": to_confirm,
        "claims": claims,
        "courses": { "seat_requests": seat, "cancel_requests": cancel },
        "parcels": parcels_out,
        "parcels_total": parcels_total,
        "order_changes": changes_out,
        "order_changes_total": changes_total,
        "order_change_window_days": 3,
        "stored_parcel_days": 5,
    }))
}
