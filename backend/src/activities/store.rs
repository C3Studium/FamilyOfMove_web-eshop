//! Aktivity pro rodiče (storefront FOM): nabídka kroužků a táborů, účet s dětmi, přihlášky,
//! omluvy z tréninku, platby (vlastní ComGate aktivit), doklady a žádosti pro pojišťovny.
//! Spec §2.1 a §3.1. Veřejné routy chtějí publishable key, ostatní přihlášeného zákazníka;
//! každý dotaz filtruje podle `customer_id` a cizí id vrací 404.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Extension, Json, Router,
};
use chrono::{Datelike, Duration, NaiveDate};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use super::{body_obj, db_err, err, json_query, kc_i, next_number, num, today, Obj};
use crate::{
    auth::context::{self, AuthContext, CUSTOMER},
    error::ApiError,
    ids, keys, proxy, AppState,
};

type St = State<Arc<AppState>>;

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    if !super::enabled() {
        return Router::new();
    }
    let auth = || middleware::from_fn_with_state((state.clone(), CUSTOMER), context::authenticate);
    let writes = || middleware::from_fn_with_state(state.clone(), proxy::require_writes);
    let private = Router::new()
        .route("/store/activities/account", get(account))
        .route("/store/activities/children", post(child_create).route_layer(writes()))
        .route("/store/activities/children/{id}", axum::routing::patch(child_update).delete(child_delete).route_layer(writes()))
        .route("/store/activities/children/{id}/consents", put(child_consents).route_layer(writes()))
        .route("/store/activities/registrations", post(register).route_layer(writes()))
        .route("/store/activities/registrations/{id}/cancel", post(register_cancel).route_layer(writes()))
        .route("/store/activities/excuses", post(excuse).route_layer(writes()))
        .route("/store/activities/excuses/{child_id}/{date}", delete(excuse_delete).route_layer(writes()))
        .route("/store/activities/payments", post(super::payments::create).route_layer(writes()))
        .route("/store/activities/payments/{id}", get(super::payments::status))
        .route("/store/activities/documents/{id}", get(document))
        .route("/store/activities/insurance-requests", post(insurance_request).route_layer(writes()))
        .route("/store/activities/notifications", put(notifications).route_layer(writes()))
        .route_layer(middleware::from_fn_with_state(state.clone(), super::series::child_guard))
        .route_layer(auth());
    Router::new()
        .route("/store/activities/offer", get(offer))
        .route("/store/activities/offer/{id}", get(offer_one))
        .route("/store/activities/insurers", get(insurers))
        .merge(super::trials::store_routes(Router::new()))
        .merge(private)
        .merge(super::extras::store_routes(Router::new()).route_layer(middleware::from_fn_with_state(state.clone(), super::series::child_guard)).route_layer(auth()))
        .merge(super::series::store_routes(Router::new()).route_layer(middleware::from_fn_with_state(state.clone(), super::series::child_guard)).route_layer(auth()))
        .route_layer(middleware::from_fn_with_state(state, keys::require_publishable_key))
}

fn me(a: &AuthContext) -> String {
    a.actor_id().to_string()
}

fn conflict(msg: impl Into<String>) -> ApiError {
    ApiError::Json(StatusCode::CONFLICT, json!({ "type": "conflict", "message": msg.into() }))
}

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.clone(), Value::Null => String::new(), o => o.to_string() }
}

pub fn fmt_kc(minor: i64) -> String {
    let k = minor / 100;
    let digits = k.abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(' ');
        }
        out.push(c);
    }
    format!("{}{out} Kč", if k < 0 { "-" } else { "" })
}

const MONTHS: [&str; 12] = ["Leden", "Únor", "Březen", "Duben", "Květen", "Červen", "Červenec", "Srpen", "Září", "Říjen", "Listopad", "Prosinec"];

// ── nabídka ──────────────────────────────────────────────────────────────────

async fn current_season(db: &PgPool) -> Result<Option<Value>, ApiError> {
    Ok(json_query(db, "select id, code, title, starts_on::text as starts_on, ends_on::text as ends_on, h1_starts_on::text as h1_from, h1_ends_on::text as h1_to,
                              h2_starts_on::text as h2_from, h2_ends_on::text as h2_to, registration_open
                         from act_season where current", &[]).await?.into_iter().next())
}

/// Řádek skupiny pro nabídku (§3.1 `krouzky.groups[]`).
/// `section`: `krouzky` (přihláška na celé pololetí) nebo `treninky` (otevřené tréninky, bez přihlášky).
async fn offer_groups(db: &PgPool, only: Option<&str>, section: &str) -> Result<Vec<Value>, ApiError> {
    let mut b = Vec::new();
    let mut sql = String::from(
        "select g.id, g.name, g.age_label as age, g.level, g.venue_short as place, g.venue_name, g.capacity, g.waitlist, g.state, c.title as club, c.prices, c.description,
                c.terms_version, s.code as season_code,
                coalesce((select json_agg(json_build_object('id', sl.id, 'weekday', sl.weekday, 'from', to_char(sl.starts_time, 'HH24:MI'), 'to', to_char(sl.ends_time, 'HH24:MI'),
                    'taken', (select count(*) from act_registration r where r.group_id = g.id and r.state = 'confirmed' and r.deleted_at is null and sl.id = any(r.slot_ids)))
                    order by sl.weekday, sl.starts_time) from act_group_slot sl where sl.group_id = g.id and (sl.valid_to is null or sl.valid_to >= current_date)), '[]') as slots,
                (select st.name from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = g.id order by gs.role, st.name limit 1) as coach
           from act_group g join act_club c on c.id = g.club_id join act_season s on s.id = g.season_id
          where g.deleted_at is null and g.public and g.state = 'open' and s.current",
    );
    if let Some(id) = only {
        b.push(id.to_string());
        sql.push_str(" and g.id = $1");
    } else {
        b.push(section.to_string());
        sql.push_str(" and c.key = $1");
    }
    sql.push_str(" order by g.sort, g.name");
    let rows = json_query(db, &sql, &b).await?;
    Ok(rows
        .into_iter()
        .map(|g| {
            let cap = g["capacity"].as_i64();
            let slots: Vec<Value> = g["slots"].as_array().cloned().unwrap_or_default().iter().map(|sl| {
                let free = cap.map(|c| (c - num(&sl["taken"])).max(0));
                // Nabídka storefrontu: 0 = pondělí … 6 = neděle (DB 1 = pondělí … 7 = neděle).
                json!({ "id": sl["id"], "day": num(&sl["weekday"]) - 1, "from": sl["from"], "to": sl["to"], "free": free })
            }).collect();
            let mut days: Vec<i64> = slots.iter().map(|x| num(&x["day"])).collect();
            days.dedup();
            let mut times: Vec<String> = slots.iter().map(|x| format!("{}–{}", s(&x["from"]), s(&x["to"]))).collect();
            times.dedup();
            let free = if cap.is_none() { Value::Null } else { json!(slots.iter().map(|x| num(&x["free"])).min().unwrap_or(0)) };
            let prices = &g["prices"];
            let kc = |n: &str, k: &str| prices.get(n).and_then(|p| p.get(k)).map(|v| kc_i(num(v))).unwrap_or(Value::Null);
            let min_term = ["1", "2", "3"].iter().filter_map(|n| prices.get(*n).and_then(|p| p.get("term")).map(num)).min().unwrap_or(0);
            json!({
                "id": g["id"], "name": g["name"], "age": g["age"], "days": days, "time": times.join(" / "), "place": g["place"],
                "price": if min_term > 0 { format!("od {} / pololetí", fmt_kc(min_term)) } else { String::new() },
                "free": free, "slots": slots,
                "prices": { "1": { "term": kc("1", "term"), "year": kc("1", "year") }, "2": { "term": kc("2", "term"), "year": kc("2", "year") }, "3": { "term": kc("3", "term"), "year": kc("3", "year") } },
                "coach": g["coach"], "level": g["level"], "club": g["club"], "waitlist": g["waitlist"],
                "description": g["description"], "venue": g["venue_name"], "terms_version": g["terms_version"],
            })
        })
        .collect())
}

const CAMP_OFFER_SQL: &str = "select c.id, c.title as name, c.short, c.starts_on::text as \"from\", c.ends_on::text as \"to\", c.kind, c.age_label as age, c.age_min, c.age_max,
        c.place, c.address, c.price_minor, c.member_price_minor, c.deposit_minor, c.balance_due_on::text as balance_due, c.daily_time, c.state, c.capacity,
        c.includes, c.required_docs, c.cancellation_tiers, c.tshirt_sizes, c.terms_version, c.info_sections,
        (select count(*) from act_registration r where r.camp_id = c.id and r.state in ('confirmed','prereg','cancel_requested') and r.deleted_at is null) as taken
   from act_camp c where c.deleted_at is null and c.public and c.state in ('prereg','open','closed') and c.ends_on >= current_date";

fn camp_offer_view(c: Value, detail: bool) -> Value {
    let free = (num(&c["capacity"]) - num(&c["taken"])).max(0);
    let mut v = json!({
        "id": c["id"], "name": c["name"], "short": c["short"], "from": c["from"], "to": c["to"],
        "kind": if c["kind"] == "day" { "příměstský" } else { "pobytový" }, "age": c["age"], "place": c["place"],
        "price": fmt_kc(num(&c["price_minor"])), "free": free,
        "state": c["state"], "price_amount": kc_i(num(&c["price_minor"])),
        "member_price": if c["member_price_minor"].is_null() { Value::Null } else { kc_i(num(&c["member_price_minor"])) },
        "deposit": if c["deposit_minor"].is_null() { Value::Null } else { kc_i(num(&c["deposit_minor"])) },
        "balance_due": c["balance_due"], "daily_time": c["daily_time"],
    });
    if detail {
        for k in ["includes", "required_docs", "cancellation_tiers", "tshirt_sizes", "terms_version", "info_sections", "address", "age_min", "age_max"] {
            v[k] = c[k].clone();
        }
    }
    v
}

async fn offer(State(st): St) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let season = current_season(db).await?;
        let groups = offer_groups(db, None, "krouzky").await?;
        let open = offer_groups(db, None, "treninky").await?;
        let events = super::extras::offer_events(db).await?;
        let camps = json_query(db, &format!("{CAMP_OFFER_SQL} order by c.starts_on"), &[]).await?;
        let mut months: Vec<(i32, u32)> = Vec::new();
        for c in &camps {
            if let Some(d) = c["from"].as_str().and_then(|x| NaiveDate::parse_from_str(x, "%Y-%m-%d").ok()) {
                if !months.contains(&(d.year(), d.month())) {
                    months.push((d.year(), d.month()));
                }
            }
        }
        Ok(json!({
            "krouzky": { "kind": "weekly", "title": "Skupiny",
                         "season": season.map(|s_| json!({ "code": s_["code"], "registration_open": s_["registration_open"] })), "groups": groups },
            "tabory": { "kind": "dated", "title": "Turnusy",
                        "months": months.iter().map(|(y, m)| json!([y, m, format!("{} {y}", MONTHS[(*m as usize) - 1])])).collect::<Vec<_>>(),
                        "terms": camps.into_iter().map(|c| camp_offer_view(c, false)).collect::<Vec<_>>() },
            "treninky": { "kind": "weekly", "title": "Kdy trénujeme", "groups": open },
            "komunita": events,
        }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// Období kroužku, do kterých se ještě dá vstoupit.
fn periods(season: &Value) -> Vec<Value> {
    let d = |k: &str| season[k].as_str().and_then(|x| NaiveDate::parse_from_str(x, "%Y-%m-%d").ok());
    let now = today();
    let code = s(&season["code"]);
    let mut out = Vec::new();
    if let (Some(f), Some(t)) = (d("h1_from"), d("h1_to")) {
        if now <= t {
            out.push(json!({ "key": "h1", "label": format!("1. pololetí {code}"), "from": f.to_string(), "to": t.to_string() }));
            if let Some(e) = d("ends_on") {
                out.push(json!({ "key": "year", "label": format!("Celý rok {code}"), "from": f.to_string(), "to": e.to_string() }));
            }
        }
    }
    if let (Some(f), Some(t)) = (d("h2_from"), d("h2_to")) {
        if now <= t {
            out.push(json!({ "key": "h2", "label": format!("2. pololetí {code}"), "from": f.to_string(), "to": t.to_string() }));
        }
    }
    out
}

async fn offer_one(State(st): St, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        if id.starts_with("acamp_") {
            let c = json_query(db, &format!("{CAMP_OFFER_SQL} and c.id = $1"), &[id.clone()]).await?.into_iter().next()
                .ok_or_else(|| ApiError::NotFound(format!("Tábor {id} není v nabídce.")))?;
            return Ok(camp_offer_view(c, true));
        }
        let mut g = offer_groups(db, Some(&id), "").await?.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Skupina {id} není v nabídce.")))?;
        let season = current_season(db).await?.unwrap_or(json!({}));
        g["periods"] = Value::Array(periods(&season));
        g["season"] = season;
        Ok(g)
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn insurer_list(db: &PgPool) -> Result<Vec<Value>, ApiError> {
    Ok(json_query(db, "select code, short, name, amount_minor, how, own_form from act_insurer where active order by code", &[]).await?
        .into_iter()
        .map(|i| json!({ "code": i["code"], "short": i["short"], "name": i["name"], "amount": kc_i(num(&i["amount_minor"])), "how": i["how"], "ownForm": i["own_form"] }))
        .collect())
}

async fn insurers(State(st): St) -> Response {
    match insurer_list(super::act_db(&st)).await { Ok(v) => Json(Value::Array(v)).into_response(), Err(e) => err(e) }
}

// ── QR platba (SPD) a IBAN ───────────────────────────────────────────────────

/// Český účet `předčíslí-číslo/banka` → IBAN `CZkk…`.
pub fn czech_iban(account: &str) -> Option<String> {
    let (num_part, bank) = account.trim().split_once('/')?;
    let (prefix, number) = match num_part.split_once('-') { Some((p, n)) => (p, n), None => ("0", num_part) };
    if bank.len() != 4 || !bank.chars().all(|c| c.is_ascii_digit()) || prefix.len() > 6 || number.len() > 10 {
        return None;
    }
    let bban = format!("{bank}{prefix:0>6}{number:0>10}");
    if !bban.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    // CZ = 12 35, kontrolní číslice 00 → mod 97.
    let digits = format!("{bban}123500");
    let rem = digits.chars().fold(0u64, |acc, c| (acc * 10 + c.to_digit(10).unwrap_or(0) as u64) % 97);
    Some(format!("CZ{:02}{bban}", 98 - rem))
}

fn ascii_msg(s_: &str) -> String {
    super::docs::slug(s_).replace('-', " ").chars().take(60).collect::<String>().to_uppercase()
}

pub fn spd(iban: &str, minor: i64, vs: &str, msg: &str) -> String {
    format!("SPD*1.0*ACC:{iban}*AM:{}.{:02}*CC:CZK*X-VS:{vs}*MSG:{}", minor / 100, minor % 100, ascii_msg(msg))
}

// ── účet rodiče ──────────────────────────────────────────────────────────────

const KID_COLORS: [(&str, &str); 4] = [("#FFC400", "#111"), ("#b8312f", "#fff"), ("#d8c7a8", "#111"), ("#3d9a4f", "#fff")];

async fn kid_json(db: &PgPool, child: &Value, idx: usize) -> Result<Value, ApiError> {
    let cid = s(&child["id"]);
    let regs = json_query(
        db,
        "select r.id, r.no, r.kind, r.state, r.group_id, r.camp_id, r.plan, r.slot_ids, r.confirmed_at, g.name as group_name, g.venue_name,
                (select st.name from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = g.id order by gs.role, st.name limit 1) as coach,
                (select st.phone from act_group_staff gs join act_staff st on st.id = gs.staff_id where gs.group_id = g.id order by gs.role, st.name limit 1) as coach_tel
           from act_registration r left join act_group g on g.id = r.group_id
          where r.child_id = $1 and r.deleted_at is null and r.state <> 'cancelled' order by r.created_at",
        &[cid.clone()],
    )
    .await?;
    let club = regs.iter().find(|r| r["kind"] == "club" && r["state"] == "confirmed").cloned();
    let wanted = regs.iter().find(|r| r["kind"] == "club" && (r["state"] == "submitted" || r["state"] == "waitlist")).map(|r| s(&r["group_name"]));
    let (mut slots, mut since, mut attendance) = (Vec::new(), Value::Null, Vec::new());
    if let Some(c) = &club {
        let ids: Vec<String> = c["slot_ids"].as_array().cloned().unwrap_or_default().iter().map(s).collect();
        slots = json_query(db, "select weekday % 7 as d, to_char(starts_time, 'HH24:MI') as \"from\", to_char(ends_time, 'HH24:MI') as \"to\" from act_group_slot where id = any(string_to_array($1, ',')) and (valid_to is null or valid_to >= current_date) order by weekday",
            &[ids.join(",")]).await?;
        if let Some(d) = c["confirmed_at"].as_str().and_then(|x| NaiveDate::parse_from_str(&x[..10], "%Y-%m-%d").ok()) {
            since = json!(format!("{} {}", MONTHS[d.month0() as usize].to_lowercase(), d.year()));
        }
        attendance = json_query(
            db,
            "select a.status from act_session se join act_attendance a on a.session_id = se.id and a.child_id = $1
              where se.group_id = $2 and se.on_date <= current_date and se.state <> 'cancelled' order by se.on_date, se.starts_time",
            &[cid.clone(), s(&c["group_id"])],
        )
        .await?
        .into_iter()
        .map(|a| match a["status"].as_str() { Some("present") => json!(1), Some("excused") => json!("o"), _ => json!(0) })
        .collect();
    }
    let paid = json_query(db, "select max(covers_to)::text as till, (array_agg(kind order by covers_to desc))[1] as kind from act_charge where child_id = $1 and state = 'paid' and covers_to is not null", &[cid.clone()])
        .await?.into_iter().next().unwrap_or(json!({}));
    let (color, text) = if s(&child["color"]).is_empty() { KID_COLORS[idx % KID_COLORS.len()] } else { ("", "") };
    Ok(json!({
        "id": cid, "first": child["first_name"], "last": child["last_name"], "born": child["born"],
        "color": if color.is_empty() { child["color"].clone() } else { json!(color) },
        "textColor": if text.is_empty() { child["text_color"].clone() } else { json!(text) },
        "group": club.as_ref().map(|c| s(&c["group_name"])).unwrap_or_default(),
        "level": child["level"], "coach": club.as_ref().map(|c| c["coach"].clone()), "coachTel": club.as_ref().map(|c| c["coach_tel"].clone()),
        "place": club.as_ref().map(|c| c["venue_name"].clone()), "slots": slots, "since": since,
        "insurer": child["insurer_code"], "insuredNo": child["insured_mask"],
        "paidTill": paid["till"], "plan": club.as_ref().map(|c| if c["plan"] == "year" { "Celý rok" } else { "Pololetí" }),
        "health": child["health_note"], "contacts": child["contacts"],
        "consents": { "photo": child["consent_photo"], "alone": child["consent_alone"], "share": child["consent_share"] },
        "attendance": attendance, "wantedGroup": wanted,
        "registrations": regs.iter().map(|r| json!({ "id": r["id"], "no": r["no"], "kind": r["kind"], "state": r["state"], "group_id": r["group_id"], "camp_id": r["camp_id"] })).collect::<Vec<_>>(),
    }))
}

async fn children_of(db: &PgPool, customer: &str) -> Result<Vec<Value>, ApiError> {
    json_query(db, "select *, birth_date::text as born from act_child where customer_id = $1 and deleted_at is null order by birth_date", &[customer.to_string()]).await
}

/// Stav přihlášky tábora pro účet (`status`, `note`, `past`).
fn camp_status(r: &Value) -> (Value, String, bool) {
    let past = r["to"].as_str().and_then(|x| NaiveDate::parse_from_str(x, "%Y-%m-%d").ok()).is_some_and(|d| d < today());
    let price = num(&r["price_minor"]);
    let paid = num(&r["paid_minor"]);
    let open = num(&r["open_minor"]);
    let (label, tone, note): (String, &str, String) = match r["state"].as_str().unwrap_or("") {
        _ if past && r["state"] != "cancelled" => ("Proběhlo".into(), "n", String::new()),
        "prereg" => ("Předregistrace".into(), "w", "Zatím neplaťte, ozveme se.".into()),
        "submitted" => ("Čeká na potvrzení".into(), "w", String::new()),
        "waitlist" => (format!("Náhradník ({}.)", num(&r["waitlist_pos"]).max(1)), "w", "Ozveme se, když se uvolní místo.".into()),
        "cancel_requested" => ("Žádost o zrušení".into(), "w", String::new()),
        "cancelled" => ("Zrušeno".into(), "n", String::new()),
        "confirmed" if price > 0 && paid >= price => ("Přihlášeno".into(), "", String::new()),
        "confirmed" if r["deposit_paid"].as_bool().unwrap_or(false) => (
            "Záloha zaplacena".into(),
            "w",
            if open > 0 { format!("Doplatek {}{}", fmt_kc(open), r["next_due"].as_str().and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()).map(|d| format!(" do {}", super::docs::date_cs(d))).unwrap_or_default()) } else { String::new() },
        ),
        "confirmed" => ("Čeká na zálohu".into(), "w", if open > 0 { format!("K úhradě {}", fmt_kc(open)) } else { String::new() }),
        o => (o.to_string(), "", String::new()),
    };
    (json!([label, tone]), note, past)
}

async fn account_json(st: &AppState, customer: &str) -> Result<Value, ApiError> {
    let db = super::act_db(st);
    let (_, settings) = (0, json_query(db, "select * from act_settings where id = 'fom'", &[]).await?.into_iter().next().unwrap_or(json!({})));
    let parent = super::parents(&st.db, &[customer.to_string()]).await?.remove(customer).unwrap_or(json!({}));
    let last: String = sqlx::query_scalar::<_, Option<String>>("select last_name from customer where id = $1").bind(customer).fetch_optional(&st.db).await.map_err(db_err)?.flatten().unwrap_or_default();
    let children = children_of(db, customer).await?;
    let mut kids = Vec::new();
    for (i, c) in children.iter().enumerate() {
        kids.push(kid_json(db, c, i).await?);
    }
    let iban = if s(&settings["bank_iban"]).is_empty() { czech_iban(&s(&settings["bank_account"])).unwrap_or_default() } else { s(&settings["bank_iban"]) };
    let charges: Vec<Value> = json_query(
        db,
        "select x.*, x.due_on::text as due, x.paid_at::date::text as paid_on, x.covers_to::text as extends, ch.first_name,
                (select d.id from act_document d where d.charge_id = x.id and d.kind = 'receipt' and d.voided_at is null limit 1) as doc
           from act_charge x left join act_child ch on ch.id = x.child_id where x.customer_id = $1 and x.state <> 'void' order by x.due_on desc, x.no",
        &[customer.to_string()],
    )
    .await?
    .into_iter()
    .map(|x| {
        let amount = num(&x["amount_minor"]);
        json!({
            "no": x["no"], "kid": x["child_id"], "title": x["title"], "sub": x["subtitle"], "amount": kc_i(amount), "due": x["due"],
            "paid": x["paid_on"], "method": x["paid_method"], "insurable": x["insurable"], "extends": x["extends"],
            "vs": x["vs"], "state": x["state"], "doc": x["doc"],
            "spd": if x["state"] == "open" && !iban.is_empty() { json!(spd(&iban, amount, &s(&x["vs"]), &format!("{} {}", s(&x["title"]).split(" · ").next().unwrap_or(""), s(&x["first_name"])))) } else { Value::Null },
        })
    })
    .collect();
    let requests: Vec<Value> = json_query(
        db,
        "select q.no, q.child_id, q.insurer_code, q.status, q.created_at::date::text as date, q.text, q.document_id,
                (select x.no from act_charge x where x.id = any(q.charge_ids) limit 1) as charge
           from act_insurance_request q where q.customer_id = $1 order by q.created_at desc",
        &[customer.to_string()],
    )
    .await?
    .into_iter()
    .map(|q| json!({ "no": q["no"], "kid": q["child_id"], "insurer": q["insurer_code"], "charge": q["charge"], "status": q["status"], "date": q["date"], "text": q["text"], "doc": q["document_id"] }))
    .collect();
    let camps = json_query(
        db,
        "select r.id, r.no, r.state, r.waitlist_pos, r.price_minor, r.child_id, c.title, c.place, c.daily_time, c.starts_on::text as \"from\", c.ends_on::text as \"to\",
                coalesce((select sum(x.amount_minor) from act_charge x where x.registration_id = r.id and x.state = 'paid'), 0) as paid_minor,
                coalesce((select sum(x.amount_minor) from act_charge x where x.registration_id = r.id and x.state = 'open'), 0) as open_minor,
                (select min(x.due_on)::text from act_charge x where x.registration_id = r.id and x.state = 'open') as next_due,
                exists(select 1 from act_charge x where x.registration_id = r.id and x.state = 'paid' and x.kind = 'camp_deposit') as deposit_paid,
                coalesce((select json_agg(json_build_object('id', d.id, 'title', case d.kind when 'camp_application' then 'Přihláška' when 'camp_info' then 'Informace pro rodiče' else d.kind end))
                   from act_document d where d.registration_id = r.id and d.voided_at is null and d.kind in ('camp_application','camp_info')), '[]') as docs,
                coalesce((select array_agg(x.no order by x.no) from act_charge x where x.registration_id = r.id and x.state <> 'void'), '{}') as charges,
                coalesce((select json_agg(json_build_object('key', d->>'key', 'title', d->>'title', 'note', d->>'note'))
                   from jsonb_array_elements(c.required_docs) d where coalesce((r.application->'docs'->>(d->>'key'))::boolean, false) = false), '[]') as missing_docs
           from act_registration r join act_camp c on c.id = r.camp_id where r.customer_id = $1 and r.deleted_at is null order by c.starts_on",
        &[customer.to_string()],
    )
    .await?;
    let registrations: Vec<Value> = camps
        .iter()
        .map(|r| {
            let (status, note, past) = camp_status(r);
            json!({ "id": r["id"], "no": r["no"], "from": r["from"], "to": r["to"], "title": r["title"], "place": r["place"], "time": r["daily_time"],
                    "kid": r["child_id"], "status": status, "note": note, "camp": true, "past": past, "docs": r["docs"], "charges": r["charges"],
                    "missingDocs": if r["state"] == "cancelled" || past { json!([]) } else { r["missing_docs"].clone() } })
        })
        .collect();
    let (makeups, credits, booked) = super::extras::makeup_state(db, customer).await?;
    let (event_regs, joined) = super::extras::account_events(db, customer).await?;
    let mut registrations = registrations;
    registrations.extend(event_regs);
    let days_off = json_query(db, "select c.from_on::text as \"from\", c.to_on::text as \"to\", c.label from act_closure c join act_season s on s.id = c.season_id where s.current and c.group_id is null and c.to_on >= current_date order by c.from_on", &[]).await?;
    let excused: Vec<Value> = json_query(
        db,
        "select a.child_id || '-' || se.on_date::text as k from act_attendance a join act_session se on se.id = a.session_id join act_child ch on ch.id = a.child_id
          where ch.customer_id = $1 and a.parent_excuse is not null and se.on_date >= current_date - 60",
        &[customer.to_string()],
    )
    .await?
    .into_iter()
    .map(|r| r["k"].clone())
    .collect();
    let notif: Option<Value> = sqlx::query_scalar("select metadata->'activities_notif' from customer where id = $1").bind(customer).fetch_optional(&st.db).await.map_err(db_err)?.flatten();
    let mut notif_v = json!({ "remind": true, "sms": false, "pay": true, "camps": true, "news": false });
    if let (Some(Value::Object(n)), Some(o)) = (notif, notif_v.as_object_mut()) {
        o.extend(n);
    }
    let city = s(&settings["org_address"]).rsplit(' ').next().unwrap_or("").to_string();
    Ok(json!({
        "dataset": {
            "today": today().to_string(),
            "household": if last.is_empty() { s(&parent["name"]) } else { last },
            "kids": kids, "insurers": insurer_list(db).await?, "charges": charges, "requests": requests, "registrations": registrations,
            "daysOff": days_off, "makeups": makeups,
            "bank": { "account": settings["bank_account"], "bankName": settings["bank_name"], "holder": settings["org_name"], "iban": iban },
            "club": { "name": settings["org_name"], "ico": settings["org_ico"], "city": city, "signer": settings["signer_name"] },
        },
        "state": { "excused": excused, "booked": booked, "credits": credits, "joined": joined, "done": [],
                   "notif": notif_v }
    }))
}

async fn account(State(st): St, Extension(a): Extension<AuthContext>) -> Response {
    // Vlastní účet staršího dítěte (9. 12. 2026): účet rodiče zúžený na to dítě.
    let actor = me(&a);
    match super::series::child_view(&st, &actor).await {
        Some((parent, child)) => match account_json(&st, &parent).await { Ok(v) => Json(super::series::restrict_to_child(v, &child)).into_response(), Err(e) => err(e) },
        None => match account_json(&st, &actor).await { Ok(v) => Json(v).into_response(), Err(e) => err(e) },
    }
}

// ── děti ─────────────────────────────────────────────────────────────────────

/// Tělo z KidSheet → sloupce `act_child`. `create` = povinné jméno, příjmení, datum narození.
fn child_fields(b: &Obj, create: bool) -> Result<Obj, ApiError> {
    let mut f = Obj::new();
    let txt = |k: &str| b.get(k).and_then(Value::as_str).map(|x| x.trim().to_string());
    for (k, col) in [("first", "first_name"), ("last", "last_name")] {
        match txt(k) {
            Some(v) if !v.is_empty() => { f.insert(col.into(), json!(v)); }
            _ if create => return Err(ApiError::Invalid(if k == "first" { "Vyplňte jméno dítěte." } else { "Vyplňte příjmení dítěte." }.into())),
            _ => {}
        }
    }
    if let Some(born) = txt("born") {
        let d = NaiveDate::parse_from_str(&born[..born.len().min(10)], "%Y-%m-%d").map_err(|_| ApiError::Invalid("Datum narození ve tvaru RRRR-MM-DD.".into()))?;
        let age = today().years_since(d).unwrap_or(0);
        if !(3..=18).contains(&age) {
            return Err(ApiError::Invalid("Kroužky a tábory jsou pro děti od 3 do 18 let.".into()));
        }
        f.insert("birth_date".into(), json!(d.to_string()));
    } else if create {
        return Err(ApiError::Invalid("Vyplňte datum narození.".into()));
    }
    if let Some(v) = b.get("insurer") { f.insert("insurer_code".into(), v.clone()); }
    if let Some(v) = b.get("health") { f.insert("health_note".into(), v.clone()); }
    if let Some(Value::Array(c)) = b.get("contacts") {
        let clean: Vec<Value> = c.iter().filter(|x| !s(&x["name"]).trim().is_empty() || !s(&x["tel"]).trim().is_empty())
            .map(|x| json!({ "name": s(&x["name"]).trim(), "rel": s(&x["rel"]).trim(), "tel": s(&x["tel"]).trim() })).collect();
        f.insert("contacts".into(), Value::Array(clean));
    }
    if let Some(Value::Object(c)) = b.get("consents") {
        for (k, col) in [("photo", "consent_photo"), ("alone", "consent_alone"), ("share", "consent_share")] {
            if let Some(v) = c.get(k).and_then(Value::as_bool) { f.insert(col.into(), json!(v)); }
        }
    }
    Ok(f)
}

async fn own_child(db: &PgPool, customer: &str, id: &str) -> Result<Value, ApiError> {
    json_query(db, "select *, birth_date::text as born from act_child where id = $1 and customer_id = $2 and deleted_at is null", &[id.to_string(), customer.to_string()])
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| ApiError::NotFound(format!("Dítě {id} nenalezeno.")))
}

async fn kid_by_id(db: &PgPool, customer: &str, id: &str) -> Result<Value, ApiError> {
    let all = children_of(db, customer).await?;
    let idx = all.iter().position(|c| c["id"] == id).unwrap_or(0);
    let c = own_child(db, customer, id).await?;
    Ok(json!({ "kid": kid_json(db, &c, idx).await? }))
}

/// Záznam změny souhlasů (jen přidávání).
async fn log_consents(db: &PgPool, id: &str, f: &Obj, by: &str) -> Result<(), ApiError> {
    let entries: Vec<Value> = f.iter().filter(|(k, _)| k.starts_with("consent_")).map(|(k, v)| json!({ "key": k.trim_start_matches("consent_"), "value": v, "at": chrono::Utc::now().to_rfc3339(), "by": by })).collect();
    if !entries.is_empty() {
        sqlx::query("update act_child set consents_log = consents_log || $2 where id = $1").bind(id).bind(Value::Array(entries)).execute(db).await.map_err(db_err)?;
    }
    Ok(())
}

async fn child_create(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let mut f = child_fields(&body_obj(&body)?, true)?;
        let n: i64 = sqlx::query_scalar("select count(*) from act_child where customer_id = $1 and deleted_at is null").bind(&cust).fetch_one(db).await.map_err(db_err)?;
        if n >= 10 {
            return Err(ApiError::Invalid("Účet může mít nejvýš 10 dětí.".into()));
        }
        let (color, text) = KID_COLORS[n as usize % KID_COLORS.len()];
        let id = ids::entity_id("achild");
        f.insert("id".into(), json!(id));
        f.insert("customer_id".into(), json!(cust));
        f.insert("color".into(), json!(color));
        f.insert("text_color".into(), json!(text));
        super::insert_row(db, "act_child", &f).await?;
        log_consents(db, &id, &f, &format!("customer:{cust}")).await?;
        kid_by_id(db, &cust, &id).await
    }
    .await;
    match r { Ok(v) => (StatusCode::CREATED, Json(v)).into_response(), Err(e) => err(e) }
}

async fn child_update(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        own_child(db, &cust, &id).await?;
        let f = child_fields(&body_obj(&body)?, false)?;
        super::update_row(db, "act_child", &id, &f).await?;
        log_consents(db, &id, &f, &format!("customer:{cust}")).await?;
        kid_by_id(db, &cust, &id).await
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn child_consents(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        own_child(db, &cust, &id).await?;
        let b = body_obj(&body)?;
        let mut wrapped = Obj::new();
        wrapped.insert("consents".into(), Value::Object(b));
        let f = child_fields(&wrapped, false)?;
        super::update_row(db, "act_child", &id, &f).await?;
        log_consents(db, &id, &f, &format!("customer:{cust}")).await?;
        kid_by_id(db, &cust, &id).await
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn child_delete(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        own_child(db, &cust, &id).await?;
        let used: bool = sqlx::query_scalar("select exists(select 1 from act_registration where child_id = $1 and deleted_at is null) or exists(select 1 from act_charge where child_id = $1)")
            .bind(&id).fetch_one(db).await.map_err(db_err)?;
        if used {
            return Err(conflict("Dítě má přihlášky nebo platby — smazat ho může jen spolek. Napište nám."));
        }
        sqlx::query("update act_child set deleted_at = now() where id = $1").bind(&id).execute(db).await.map_err(db_err)?;
        Ok(json!({ "id": id, "deleted": true }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

// ── přihlášky ────────────────────────────────────────────────────────────────

pub(crate) async fn reg_number(db: &PgPool, series: &str, year: i32) -> Result<String, ApiError> {
    let n = next_number(db, series, year).await?;
    Ok(format!("{series}-{year}-{n:04}"))
}

/// Doklad přihlášky (`club_registration` / `camp_application`) — vykreslí se při otevření.
async fn registration_document(db: &PgPool, reg_id: &str, kind: &str) -> Result<Value, ApiError> {
    let id = ids::entity_id("adoc");
    sqlx::query(
        "insert into act_document (id, kind, number, customer_id, child_id, registration_id, group_id, camp_id, facts)
         select $1, $2, no, customer_id, child_id, id, group_id, camp_id, jsonb_build_object('terms_version', terms_version) from act_registration where id = $3",
    )
    .bind(&id).bind(kind).bind(reg_id).execute(db).await.map_err(db_err)?;
    Ok(json!({ "id": id, "title": if kind == "camp_application" { "Přihláška na tábor" } else { "Přihláška na kroužek" } }))
}

fn validate_application(app: &Value) -> Result<(), ApiError> {
    let c = &app["child"];
    for (k, msg) in [("first", "jméno dítěte"), ("last", "příjmení dítěte"), ("born", "datum narození"), ("insurer", "zdravotní pojišťovnu"), ("swimmer", "jestli dítě plave"), ("tshirt", "velikost trička")] {
        if s(&c[k]).trim().is_empty() {
            return Err(ApiError::Invalid(format!("V přihlášce chybí {msg}.")));
        }
    }
    let parents = app["parents"].as_array().cloned().unwrap_or_default();
    if !parents.iter().any(|p| !s(&p["name"]).trim().is_empty() && !s(&p["phone"]).trim().is_empty()) {
        return Err(ApiError::Invalid("Vyplňte aspoň jednoho rodiče s telefonem.".into()));
    }
    if app["consents"]["terms"] != true || app["consents"]["health_processing"] != true {
        return Err(ApiError::Invalid("Bez souhlasu s podmínkami a se zpracováním údajů o zdraví přihlášku nepřijmeme.".into()));
    }
    Ok(())
}

async fn register(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let b = body_obj(&body)?;
        let child_id = b.get("child_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte dítě.".into()))?.to_string();
        let child = own_child(db, &cust, &child_id).await?;
        // Souhlasy z přihlášky se propíšou k dítěti.
        if let Some(Value::Object(c)) = b.get("consents") {
            let mut w = Obj::new();
            w.insert("consents".into(), Value::Object(c.clone()));
            let f = child_fields(&w, false)?;
            super::update_row(db, "act_child", &child_id, &f).await?;
            log_consents(db, &child_id, &f, &format!("customer:{cust}")).await?;
        }
        let terms = b.get("terms_version").cloned().unwrap_or(Value::Null);
        let note = b.get("note").and_then(Value::as_str).map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
        let kind = b.get("kind").and_then(Value::as_str).unwrap_or("");
        let mut tx = db.begin().await.map_err(db_err)?;
        let (reg_id, state, doc_kind) = match kind {
            "club" => {
                let gid = b.get("group_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte skupinu.".into()))?.to_string();
                let g = sqlx::query("select g.capacity, g.waitlist, g.auto_confirm, g.state, g.public, s.starts_on, s.registration_open from act_group g join act_season s on s.id = g.season_id where g.id = $1 and g.deleted_at is null for update of g")
                    .bind(&gid).fetch_optional(&mut *tx).await.map_err(db_err)?.ok_or_else(|| ApiError::NotFound("Skupina není v nabídce.".into()))?;
                if g.get::<String, _>("state") != "open" || !g.get::<bool, _>("public") || !g.get::<bool, _>("registration_open") {
                    return Err(conflict("Do skupiny se teď přihlásit nedá."));
                }
                let all_slots: Vec<String> = sqlx::query_scalar("select id from act_group_slot where group_id = $1 and (valid_to is null or valid_to >= current_date)").bind(&gid).fetch_all(&mut *tx).await.map_err(db_err)?;
                let mut slot_ids: Vec<String> = b.get("slot_ids").and_then(Value::as_array).map(|x| x.iter().map(s).collect()).unwrap_or_default();
                if slot_ids.is_empty() { slot_ids = all_slots.clone(); }
                if slot_ids.iter().any(|x| !all_slots.contains(x)) {
                    return Err(ApiError::Invalid("Vybraný termín do skupiny nepatří.".into()));
                }
                let plan = match b.get("plan").and_then(Value::as_str) { Some("year") => "year", _ => "term" };
                let period = b.get("period").and_then(Value::as_str).filter(|p| ["h1", "h2", "year"].contains(p)).map(String::from);
                let full = match g.get::<Option<i16>, _>("capacity") {
                    Some(cap) => {
                        let mut full = false;
                        for sl in &slot_ids {
                            let taken: i64 = sqlx::query_scalar("select count(*) from act_registration where group_id = $1 and state = 'confirmed' and deleted_at is null and $2 = any(slot_ids)")
                                .bind(&gid).bind(sl).fetch_one(&mut *tx).await.map_err(db_err)?;
                            full |= taken >= cap as i64;
                        }
                        full
                    }
                    None => false,
                };
                let state = if full {
                    if !g.get::<bool, _>("waitlist") { return Err(conflict("Skupina je plná.")); }
                    "waitlist"
                } else if g.get::<bool, _>("auto_confirm") { "confirmed" } else { "submitted" };
                let year = g.get::<NaiveDate, _>("starts_on").year();
                let no = reg_number(db, "PK", year).await?;
                let id = ids::entity_id("areg");
                sqlx::query(
                    "insert into act_registration (id, no, kind, customer_id, child_id, group_id, slot_ids, plan, period, state, terms_version, note_parent, confirmed_at, waitlist_pos)
                     values ($1, $2, 'club', $3, $4, $5, $6, $7, $8, $9, $10, $11, case when $9 = 'confirmed' then now() end,
                             case when $9 = 'waitlist' then 1 + coalesce((select max(waitlist_pos) from act_registration where group_id = $5 and state = 'waitlist'), 0) end)",
                )
                .bind(&id).bind(&no).bind(&cust).bind(&child_id).bind(&gid).bind(&slot_ids).bind(plan).bind(period).bind(state).bind(terms.as_str()).bind(&note)
                .execute(&mut *tx).await.map_err(|e| match db_err(e) { ApiError::Duplicate(_) => conflict("Dítě už je do této skupiny přihlášené."), o => o })?;
                (id, state, "club_registration")
            }
            "camp" => {
                let cid = b.get("camp_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte tábor.".into()))?.to_string();
                let c = sqlx::query("select state, capacity, starts_on, ends_on, age_min, age_max, price_minor, member_price_minor, public from act_camp where id = $1 and deleted_at is null for update")
                    .bind(&cid).fetch_optional(&mut *tx).await.map_err(db_err)?.ok_or_else(|| ApiError::NotFound("Tábor není v nabídce.".into()))?;
                let cstate: String = c.get("state");
                if !["prereg", "open"].contains(&cstate.as_str()) || !c.get::<bool, _>("public") {
                    return Err(conflict("Na tábor se teď přihlásit nedá."));
                }
                let app = b.get("application").cloned().unwrap_or(json!({}));
                validate_application(&app)?;
                let starts: NaiveDate = c.get("starts_on");
                let born = NaiveDate::parse_from_str(&s(&child["born"]), "%Y-%m-%d").map_err(|_| ApiError::Invalid("Dítě nemá datum narození.".into()))?;
                let age = starts.years_since(born).unwrap_or(0) as i16;
                if c.get::<Option<i16>, _>("age_min").is_some_and(|m| age < m) || c.get::<Option<i16>, _>("age_max").is_some_and(|m| age > m) {
                    return Err(ApiError::Invalid("Dítě věkem na tento tábor nesedí.".into()));
                }
                let taken: i64 = sqlx::query_scalar("select count(*) from act_registration where camp_id = $1 and state in ('confirmed','prereg','cancel_requested') and deleted_at is null")
                    .bind(&cid).fetch_one(&mut *tx).await.map_err(db_err)?;
                let cap = c.get::<i16, _>("capacity") as i64;
                let state = if cap > 0 && taken >= cap { "waitlist" } else if cstate == "prereg" { "prereg" } else { "confirmed" };
                let member: bool = sqlx::query_scalar(
                    "select exists(select 1 from act_registration r join act_group g on g.id = r.group_id join act_season s on s.id = g.season_id where r.child_id = $1 and r.state = 'confirmed' and s.current)",
                ).bind(&child_id).fetch_one(&mut *tx).await.map_err(db_err)?;
                let price: i64 = if member { c.get::<Option<i64>, _>("member_price_minor").unwrap_or(c.get("price_minor")) } else { c.get("price_minor") };
                let insured = b.get("insured_no").and_then(Value::as_str).map(|x| x.chars().filter(|c| c.is_ascii_digit()).collect::<String>()).filter(|x| !x.is_empty());
                if let Some(n) = &insured {
                    let mask = format!("•••• •• {}", &n[n.len().saturating_sub(4)..]);
                    sqlx::query("update act_child set insured_mask = $2 where id = $1").bind(&child_id).bind(mask).execute(&mut *tx).await.map_err(db_err)?;
                }
                let no = reg_number(db, "PT", starts.year()).await?;
                let id = ids::entity_id("areg");
                let purge = c.get::<NaiveDate, _>("ends_on") + Duration::days(183);
                sqlx::query(
                    "insert into act_registration (id, no, kind, customer_id, child_id, camp_id, state, price_minor, price_note, application, insured_no, purge_after, terms_version, note_parent, confirmed_at, waitlist_pos)
                     values ($1, $2, 'camp', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, case when $6 = 'confirmed' then now() end,
                             case when $6 = 'waitlist' then 1 + coalesce((select max(waitlist_pos) from act_registration where camp_id = $5 and state = 'waitlist'), 0) end)",
                )
                .bind(&id).bind(&no).bind(&cust).bind(&child_id).bind(&cid).bind(state).bind(price).bind(member.then_some("cena pro člena kroužku")).bind(&app).bind(insured).bind(purge).bind(terms.as_str()).bind(&note)
                .execute(&mut *tx).await.map_err(|e| match db_err(e) { ApiError::Duplicate(_) => conflict("Dítě už je na tento tábor přihlášené."), o => o })?;
                (id, state, "camp_application")
            }
            _ => return Err(ApiError::Invalid("kind musí být club nebo camp.".into())),
        };
        tx.commit().await.map_err(db_err)?;
        let charges = if state == "confirmed" { super::money::issue_for_registration(db, &reg_id).await? } else { vec![] };
        let doc = registration_document(db, &reg_id, doc_kind).await?;
        super::notify::registration_received(&st, &reg_id, state).await;
        let reg = json_query(db, "select id, no, kind, state, waitlist_pos from act_registration where id = $1", &[reg_id.clone()]).await?.into_iter().next().unwrap_or(json!({}));
        let acc = account_json(&st, &cust).await?;
        let ch: Vec<Value> = acc["dataset"]["charges"].as_array().cloned().unwrap_or_default().into_iter().filter(|c| charges.contains(&s(&c["no"]))).collect();
        Ok(json!({ "registration": reg, "charges": ch, "documents": [doc] }))
    }
    .await;
    match r { Ok(v) => (StatusCode::CREATED, Json(v)).into_response(), Err(e) => err(e) }
}

async fn register_cancel(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let reason = body_obj(&body)?.get("reason").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let st_: Option<String> = sqlx::query_scalar("select state from act_registration where id = $1 and customer_id = $2 and deleted_at is null").bind(&id).bind(&cust).fetch_optional(db).await.map_err(db_err)?;
        let state = st_.ok_or_else(|| ApiError::NotFound(format!("Přihláška {id} nenalezena.")))?;
        match state.as_str() {
            // Nepotvrzenou přihlášku bez plateb může rodič zrušit hned.
            "submitted" | "waitlist" | "prereg" => {
                sqlx::query("update act_registration set state = 'cancelled', cancel_reason = $2, cancelled_at = now(), waitlist_pos = null, updated_at = now() where id = $1")
                    .bind(&id).bind(if reason.is_empty() { "zrušeno rodičem" } else { &reason }).execute(db).await.map_err(db_err)?;
                sqlx::query("update act_charge set state = 'void', void_reason = 'Přihláška zrušena rodičem', updated_at = now() where registration_id = $1 and state = 'open'").bind(&id).execute(db).await.map_err(db_err)?;
            }
            "confirmed" => {
                sqlx::query("update act_registration set state = 'cancel_requested', cancel_reason = $2, updated_at = now() where id = $1").bind(&id).bind(&reason).execute(db).await.map_err(db_err)?;
                super::notify::cancel_requested(&st, &id).await;
            }
            "cancel_requested" => {}
            _ => return Err(conflict("Tuhle přihlášku už zrušit nejde.")),
        }
        let reg = json_query(db, "select id, no, kind, state, waitlist_pos from act_registration where id = $1", &[id.clone()]).await?.into_iter().next().unwrap_or(json!({}));
        Ok(json!({ "registration": reg }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

// ── omluvy ───────────────────────────────────────────────────────────────────

async fn excused_list(db: &PgPool, customer: &str) -> Result<Vec<Value>, ApiError> {
    Ok(json_query(
        db,
        "select a.child_id || '-' || se.on_date::text as k from act_attendance a join act_session se on se.id = a.session_id join act_child ch on ch.id = a.child_id
          where ch.customer_id = $1 and a.parent_excuse is not null and se.on_date >= current_date - 60 order by se.on_date",
        &[customer.to_string()],
    )
    .await?
    .into_iter()
    .map(|r| r["k"].clone())
    .collect())
}

/// Tréninky dítěte v daný den (podle jeho slotů v potvrzené skupině), které ještě nezačaly.
async fn sessions_for(db: &PgPool, child_id: &str, date: NaiveDate) -> Result<Vec<(String, bool)>, ApiError> {
    let rows = sqlx::query(
        "select se.id, (se.on_date + se.starts_time) as starts from act_session se
           join act_registration r on r.group_id = se.group_id and r.child_id = $1 and r.state = 'confirmed' and r.deleted_at is null
                and (se.slot_id is null or se.slot_id = any(r.slot_ids))
          where se.on_date = $2 and se.state = 'scheduled'",
    )
    .bind(child_id).bind(date).fetch_all(db).await.map_err(db_err)?;
    let now = chrono::Local::now().naive_local();
    Ok(rows.iter().map(|r| (r.get::<String, _>("id"), r.get::<chrono::NaiveDateTime, _>("starts") > now)).collect())
}

async fn excuse(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let b = body_obj(&body)?;
        let child = b.get("child_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Chybí dítě.".into()))?.to_string();
        let cust = super::series::parent_for(db, &cust, &child).await;
        own_child(db, &cust, &child).await?;
        let date = b.get("date").and_then(Value::as_str).and_then(|d| NaiveDate::parse_from_str(&d[..d.len().min(10)], "%Y-%m-%d").ok()).ok_or_else(|| ApiError::Invalid("Datum ve tvaru RRRR-MM-DD.".into()))?;
        let ss = sessions_for(db, &child, date).await?;
        if ss.is_empty() {
            return Err(ApiError::NotFound("Ten den dítě trénink nemá.".into()));
        }
        if !ss.iter().any(|x| x.1) {
            return Err(conflict("Trénink už začal — omluvte dítě trenérovi přímo."));
        }
        for (sid, _) in ss.iter().filter(|x| x.1) {
            sqlx::query(
                // Omluva rodiče žije v parent_excuse; značku trenéra (pokud už je) nepřepíše.
                "insert into act_attendance (session_id, child_id, status, source, recorded_by, parent_excuse, parent_excused_at)
                 select $1, $2, 'excused', 'parent', $3,
                        case when (se.on_date + se.starts_time) - (coalesce((select makeup_hours_before from act_settings where id = 'fom'), 2) * interval '1 hour')
                                  > (now() at time zone 'Europe/Prague') then 'excused' else 'excused_late' end, now()
                   from act_session se where se.id = $1
                 on conflict (session_id, child_id) do update set
                        parent_excuse = excluded.parent_excuse, parent_excused_at = now(),
                        status = case when act_attendance.source = 'parent' then 'excused' else act_attendance.status end,
                        recorded_by = case when act_attendance.source = 'parent' then excluded.recorded_by else act_attendance.recorded_by end",
            )
            .bind(sid).bind(&child).bind(format!("customer:{cust}")).execute(db).await.map_err(db_err)?;
            super::extras::credit_on_excuse(db, &cust, &child, sid).await?;
        }
        Ok(json!({ "excused": excused_list(db, &cust).await? }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn excuse_delete(State(st): St, Extension(a): Extension<AuthContext>, Path((child, date)): Path<(String, String)>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = super::series::parent_for(db, &me(&a), &child).await;
        own_child(db, &cust, &child).await?;
        let date = NaiveDate::parse_from_str(&date, "%Y-%m-%d").map_err(|_| ApiError::Invalid("Datum ve tvaru RRRR-MM-DD.".into()))?;
        for (sid, upcoming) in sessions_for(db, &child, date).await? {
            if upcoming {
                sqlx::query("delete from act_attendance where session_id = $1 and child_id = $2 and source = 'parent'").bind(&sid).bind(&child).execute(db).await.map_err(db_err)?;
                // Trenér už dítě označil: jeho značka zůstává, zmizí jen omluva.
                sqlx::query("update act_attendance set parent_excuse = null, parent_excused_at = null where session_id = $1 and child_id = $2").bind(&sid).bind(&child).execute(db).await.map_err(db_err)?;
                super::extras::revoke_on_unexcuse(db, &child, &sid).await?;
            }
        }
        Ok(json!({ "excused": excused_list(db, &cust).await? }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

// ── doklady, pojišťovny, upozornění ──────────────────────────────────────────

async fn document(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        super::extras::doc_link(super::act_db(&st), &id, Some(&me(&a))).await
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn insurance_request(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let cust = me(&a);
        let b = body_obj(&body)?;
        let child = b.get("child_id").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte dítě.".into()))?.to_string();
        own_child(db, &cust, &child).await?;
        let insurer = b.get("insurer").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Vyberte pojišťovnu.".into()))?.to_string();
        let nos: Vec<String> = b.get("charges").and_then(Value::as_array).map(|x| x.iter().map(s).collect()).unwrap_or_default();
        if nos.is_empty() {
            return Err(ApiError::Invalid("Vyberte platby, které chcete proplatit.".into()));
        }
        let rows = sqlx::query("select id, state, insurable from act_charge where no = any($1) and customer_id = $2 and child_id = $3").bind(&nos).bind(&cust).bind(&child).fetch_all(db).await.map_err(db_err)?;
        if rows.len() != nos.len() {
            return Err(ApiError::NotFound("Některá platba nepatří k tomuto dítěti.".into()));
        }
        if rows.iter().any(|r| r.get::<String, _>("state") != "paid" || !r.get::<bool, _>("insurable")) {
            return Err(conflict("Potvrzení jde vystavit jen na zaplacené platby, které pojišťovna proplácí."));
        }
        let charge_ids: Vec<String> = rows.iter().map(|r| r.get("id")).collect();
        let no = reg_number(db, "R", today().year()).await?;
        let id = ids::entity_id("ainsr");
        // `mode: "pdf"` — potvrzení vystaví spolek hned (formulář pojišťovny s přílohou: Studio, ruční vyřízení).
        let mode = if b.get("mode").and_then(Value::as_str) == Some("form") { "form" } else { "pdf" };
        let text = if mode == "pdf" { "Potvrzení je připravené ke stažení." } else { "Formulář pojišťovny potvrdíme do 5 pracovních dnů." };
        sqlx::query("insert into act_insurance_request (id, no, customer_id, child_id, insurer_code, charge_ids, mode, status, text) values ($1, $2, $3, $4, $5, $6, $7, 'wait', $8)")
            .bind(&id).bind(&no).bind(&cust).bind(&child).bind(&insurer).bind(&charge_ids).bind(mode).bind(text).execute(db).await.map_err(db_err)?;
        let mut doc = Value::Null;
        if mode == "pdf" {
            let did = ids::entity_id("adoc");
            let number = reg_number(db, "PO", today().year()).await?;
            sqlx::query("insert into act_document (id, kind, number, customer_id, child_id, facts) values ($1, 'insurance_confirmation', $2, $3, $4, jsonb_build_object('request', $5::text, 'charge_ids', $6::text[]))")
                .bind(&did).bind(&number).bind(&cust).bind(&child).bind(&no).bind(&charge_ids).execute(db).await.map_err(db_err)?;
            sqlx::query("update act_insurance_request set status = 'done', document_id = $2 where id = $1").bind(&id).bind(&did).execute(db).await.map_err(db_err)?;
            doc = json!({ "id": did });
        } else {
            super::notify::admin(&st, "Nová žádost o potvrzení pro pojišťovnu", &format!("Žádost {no} čeká na vyřízení ve Studiu (Aktivity → Pojišťovny).")).await;
        }
        let req = json_query(db, "select no, child_id as kid, insurer_code as insurer, status, created_at::date::text as date, text, document_id as doc from act_insurance_request where id = $1", &[id]).await?
            .into_iter().next().unwrap_or(json!({}));
        Ok(json!({ "request": req, "doc": doc }))
    }
    .await;
    match r { Ok(v) => (StatusCode::CREATED, Json(v)).into_response(), Err(e) => err(e) }
}

async fn notifications(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let b = super::pick(&body_obj(&body)?, &["remind", "sms", "pay", "camps", "news"])?;
        if b.values().any(|v| !v.is_boolean()) {
            return Err(ApiError::Invalid("Nastavení upozornění jsou ano/ne.".into()));
        }
        let v: Option<Value> = sqlx::query_scalar(
            "update customer set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{activities_notif}', '{\"remind\":true,\"sms\":false,\"pay\":true,\"camps\":true,\"news\":false}'::jsonb || coalesce(metadata->'activities_notif', '{}'::jsonb) || $2::jsonb), updated_at = now()
              where id = $1 returning metadata->'activities_notif'",
        )
        .bind(me(&a)).bind(Value::Object(b)).fetch_optional(&st.db).await.map_err(db_err)?;
        Ok(json!({ "notif": v.unwrap_or(json!({})) }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iban_and_spd() {
        // Fio 2501267570/2010 → CZ…
        let iban = czech_iban("2501267570/2010").expect("iban");
        assert_eq!(iban.len(), 24);
        assert!(iban.starts_with("CZ"));
        assert_eq!(&iban[4..], "20100000002501267570");
        // Kontrola mod 97 = 1.
        let re = format!("{}{}", &iban[4..], "1235") + &iban[2..4];
        let rem = re.chars().fold(0u64, |acc, c| (acc * 10 + c.to_digit(10).unwrap() as u64) % 97);
        assert_eq!(rem, 1);
        assert_eq!(spd("CZ00", 200000, "1260000001", "Kurzovné Ema"), "SPD*1.0*ACC:CZ00*AM:2000.00*CC:CZK*X-VS:1260000001*MSG:KURZOVNE EMA");
        assert_eq!(fmt_kc(750000), "7 500 Kč");
    }
}
