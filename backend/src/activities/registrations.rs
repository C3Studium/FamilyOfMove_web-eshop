//! Přihlášky (kroužky i tábory), děti, tábory a zprávy rodičům — admin aktivit (Studio).
//! Spec §3.2 „Přihlášky“, „Děti“, „Tábory“; smlouva Studia `valecms/docs/AKTIVITY-API.md`.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    response::Response,
    routing::{get, post},
    Extension, Router,
};
use chrono::NaiveDate;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use super::{admin::may_group, audit, body_obj, db_err, err, json_query, kc_i, list, num, ok, today, ActCtx, Obj};
use crate::{error::ApiError, AppState};

type St = State<Arc<AppState>>;
type Q = Query<std::collections::HashMap<String, String>>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/registrations", get(registrations).post(registration_create))
        .route("/admin/activities/children", get(children_search))
        .route("/admin/activities/registrations/{id}", get(registration_detail).patch(registration_patch))
        .route("/admin/activities/registrations/{id}/confirm", post(confirm))
        .route("/admin/activities/registrations/{id}/waitlist", post(to_waitlist))
        .route("/admin/activities/registrations/{id}/offer-spot", post(offer_spot))
        .route("/admin/activities/registrations/{id}/cancel-preview", get(cancel_preview))
        .route("/admin/activities/registrations/{id}/cancel", post(cancel))
        .route("/admin/activities/children/{id}", get(child_detail).patch(child_patch))
        .route("/admin/activities/camps", get(camps))
        .route("/admin/activities/camps/{id}", get(camp_detail))
        .route("/admin/activities/camps/{id}/open-payments", post(open_payments))
        .route("/admin/activities/camps/{id}/message", post(camp_message))
        .route("/admin/activities/groups/{id}/message", post(group_message))
}

// ── přihlášky: výpis ─────────────────────────────────────────────────────────

const REG_ROW_SQL: &str = r#"
select r.id, r.no, r.kind, r.state, r.waitlist_pos, r.created_at, r.customer_id, r.plan, r.period, r.slot_ids, r.price_minor, r.price_note,
       r.renew, r.note_parent, r.note_internal, r.cancel_reason, r.confirmed_at, r.cancelled_at, r.group_id, r.camp_id, r.terms_version,
       json_build_object('id', ch.id, 'name', ch.first_name || ' ' || ch.last_name, 'age', date_part('year', age(ch.birth_date))::int) as child,
       case when g.id is null then null else json_build_object('id', g.id, 'name', g.name) end as "group",
       case when c.id is null then null else json_build_object('id', c.id, 'title', c.title) end as camp,
       coalesce((select json_agg(json_build_object('id', sl.id, 'weekday', sl.weekday % 7, 'from', to_char(sl.starts_time, 'HH24:MI'), 'to', to_char(sl.ends_time, 'HH24:MI')) order by sl.weekday)
                   from act_group_slot sl where sl.id = any(r.slot_ids) and (sl.valid_to is null or sl.valid_to >= current_date)), '[]') as slots,
       coalesce((select sum(x.amount_minor) from act_charge x where x.registration_id = r.id and x.state = 'paid'), 0) as paid_minor,
       coalesce((select sum(x.amount_minor) from act_charge x where x.registration_id = r.id and x.state = 'open'), 0) as open_minor,
       exists(select 1 from act_charge x where x.registration_id = r.id and x.state = 'paid' and x.kind = 'camp_deposit') as deposit_paid
  from act_registration r join act_child ch on ch.id = r.child_id
  left join act_group g on g.id = r.group_id left join act_camp c on c.id = r.camp_id
 where r.deleted_at is null"#;

/// Stav zaplacení přihlášky: `none` · `deposit` · `partial` · `full`.
pub fn paid_status(kind: &str, price: i64, paid: i64, deposit_paid: bool) -> &'static str {
    if paid <= 0 {
        "none"
    } else if price > 0 && paid >= price {
        "full"
    } else if kind == "camp" && deposit_paid {
        "deposit"
    } else {
        "partial"
    }
}

fn reg_view(mut v: Value, parents: &std::collections::HashMap<String, Value>) -> Value {
    let (price, paid, open) = (num(&v["price_minor"]), num(&v["paid_minor"]), num(&v["open_minor"]));
    let kind = v["kind"].as_str().unwrap_or("club").to_string();
    v["price"] = kc_i(price);
    v["paid"] = json!(paid_status(&kind, price, paid, v["deposit_paid"].as_bool().unwrap_or(false)));
    v["paid_amount"] = kc_i(paid);
    v["open_amount"] = kc_i(open);
    let p = v.get("customer_id").and_then(Value::as_str).and_then(|c| parents.get(c)).cloned().unwrap_or(json!({ "name": null, "email": null, "phone": null }));
    v["parent"] = p;
    v
}

async fn reg_rows(s: &AppState, extra: &str, binds: &[String]) -> Result<Vec<Value>, ApiError> {
    let rows = json_query(super::act_db(s), &format!("{REG_ROW_SQL}{extra}"), binds).await?;
    let ids: Vec<String> = rows.iter().filter_map(|v| v.get("customer_id").and_then(Value::as_str).map(String::from)).collect();
    let ps = super::parents(&s.db, &ids).await?;
    Ok(rows.into_iter().map(|v| reg_view(v, &ps)).collect())
}

/// Trenér vidí jen přihlášky svých skupin a táborů.
fn coach_scope(ctx: &ActCtx, b: &mut Vec<String>) -> String {
    if ctx.manager {
        return String::new();
    }
    b.push(ctx.staff_id.clone().unwrap_or_default());
    let n = b.len();
    format!(
        " and (r.group_id in (select group_id from act_group_staff where staff_id = ${n}) or r.camp_id in (select camp_id from act_camp_staff where staff_id = ${n}))"
    )
}

async fn registrations(State(s): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    let r: Result<Response, ApiError> = async {
        let mut b: Vec<String> = Vec::new();
        let mut extra = coach_scope(&ctx, &mut b);
        for (k, col) in [("kind", "r.kind"), ("state", "r.state"), ("group_id", "r.group_id"), ("camp_id", "r.camp_id"), ("child_id", "r.child_id")] {
            if let Some(v) = q.get(k).filter(|v| !v.is_empty()) {
                b.push(v.clone());
                extra.push_str(&format!(" and {col} = ${}", b.len()));
            }
        }
        if let Some(t) = q.get("q").map(|t| t.trim()).filter(|t| !t.is_empty()) {
            let cust = if ctx.manager { super::money::customers_matching(&s.db, t).await? } else { vec![] };
            b.push(format!("%{t}%"));
            let n = b.len();
            b.push(cust.join(","));
            extra.push_str(&format!(
                " and (r.no ilike ${n} or (ch.first_name || ' ' || ch.last_name) ilike ${n} or r.customer_id = any(string_to_array(${}, ',')))",
                n + 1
            ));
        }
        let limit = q.get("limit").and_then(|l| l.parse::<i64>().ok()).unwrap_or(200).clamp(1, 1000);
        extra.push_str(&format!(
            " order by case r.state when 'submitted' then 0 when 'cancel_requested' then 1 when 'prereg' then 2 when 'waitlist' then 3 else 4 end, r.waitlist_pos nulls last, r.created_at desc limit {limit}"
        ));
        let items = reg_rows(&s, &extra, &b).await?;
        let n = items.len() as i64;
        Ok(list(items, n))
    }
    .await;
    r.unwrap_or_else(err)
}

/// Celá přihláška: řádek + předpisy, doklady, `application`, `insured_no` (jen správce).
async fn reg_full(s: &AppState, ctx: &ActCtx, id: &str) -> Result<Value, ApiError> {
    let mut b = vec![id.to_string()];
    let scope = coach_scope(ctx, &mut b);
    let mut v = reg_rows(s, &format!(" and r.id = $1{scope}"), &b).await?.into_iter().next()
        .ok_or_else(|| if ctx.manager { ApiError::NotFound(format!("Přihláška {id} nenalezena.")) } else { super::forbid("Tahle přihláška není z vaší skupiny.") })?;
    let db = super::act_db(s);
    let extra = sqlx::query("select application, insured_no from act_registration where id = $1").bind(id).fetch_one(db).await.map_err(db_err)?;
    v["application"] = extra.get::<Value, _>("application");
    v["insured_no"] = if ctx.manager { json!(extra.get::<Option<String>, _>("insured_no")) } else { Value::Null };
    let charges = json_query(
        db,
        "select no, kind, title, subtitle, amount_minor, vs, state, due_on::text as due_on, paid_at, paid_method from act_charge where registration_id = $1 order by created_at",
        &[id.to_string()],
    )
    .await?;
    v["charges"] = Value::Array(charges.into_iter().map(|mut c| { c["amount"] = kc_i(num(&c["amount_minor"])); c }).collect());
    v["documents"] = Value::Array(json_query(db, "select id, kind, number, issued_at from act_document where registration_id = $1 and voided_at is null order by issued_at", &[id.to_string()]).await?);
    Ok(v)
}

async fn registration_detail(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    match reg_full(&s, &ctx, &id).await { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── přihlášky: akce správce ──────────────────────────────────────────────────

async fn reg_state(db: &PgPool, id: &str) -> Result<(String, String), ApiError> {
    let r = sqlx::query("select state, kind from act_registration where id = $1 and deleted_at is null").bind(id).fetch_optional(db).await.map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Přihláška {id} nenalezena.")))?;
    Ok((r.get("state"), r.get("kind")))
}

/// Stav přihlášky česky (do hlášek pro Studio).
fn reg_state_cs(state: &str) -> &str {
    match state {
        "submitted" => "nová",
        "confirmed" => "potvrzená",
        "waitlist" => "mezi náhradníky",
        "prereg" => "předběžná",
        "cancel_requested" => "s žádostí o zrušení",
        "cancelled" => "zrušená",
        other => other,
    }
}

/// Potvrdí přihlášku a vystaví předpis. `spot_offered` = náhradník dostal místo.
async fn do_confirm(s: &AppState, ctx: &ActCtx, id: &str, b: &Obj, spot_offered: bool) -> Result<Value, ApiError> {
    let db = super::act_db(s);
    let (state, kind) = reg_state(db, id).await?;
    if !["submitted", "waitlist", "prereg", "confirmed"].contains(&state.as_str()) {
        return Err(ApiError::Invalid(format!("Přihláška je {} — potvrdit ji nejde.", reg_state_cs(&state))));
    }
    if spot_offered && state != "waitlist" {
        return Err(ApiError::Invalid("Místo jde nabídnout jen náhradníkovi.".into()));
    }
    if kind == "club" {
        let mut f = Obj::new();
        for k in ["group_id", "plan", "period"] {
            if let Some(v) = b.get(k).filter(|v| !v.is_null()) {
                f.insert(k.into(), v.clone());
            }
        }
        // Náhradník / nabídnuté místo bez těla si dny nechá; přesun do jiné skupiny dostane její dny.
        if let Some(slots) = slots_for_change(db, id, b).await? {
            f.insert("slot_ids".into(), json!(slots));
        }
        if !f.is_empty() {
            super::update_row(db, "act_registration", id, &f).await?;
        }
    }
    sqlx::query("update act_registration set state = 'confirmed', waitlist_pos = null, confirmed_at = coalesce(confirmed_at, now()), updated_at = now() where id = $1")
        .bind(id).execute(db).await.map_err(db_err)?;
    if state == "waitlist" {
        renumber_waitlist(db, id).await?;
    }
    release_makeups_of(db, id).await?;
    let charges = super::money::issue_for_registration(db, id).await?;
    if b.get("notify") != Some(&Value::Bool(false)) {
        super::notify::registration_confirmed(s, id, spot_offered).await;
    }
    audit(db, ctx, if spot_offered { "registration.offer_spot" } else { "registration.confirm" }, "act_registration", id, json!({ "from": state, "charges": charges })).await;
    let mut v = reg_full(s, ctx, id).await?;
    v["issued"] = json!(charges);
    Ok(v)
}

/// Náhrady zapsané na tréninky, kam dítě teď chodí pravidelně, se vrátí jako volné.
async fn release_makeups_of(db: &PgPool, reg_id: &str) -> Result<(), ApiError> {
    let child: Option<String> = sqlx::query_scalar("select child_id from act_registration where id = $1 and kind = 'club'").bind(reg_id).fetch_optional(db).await.map_err(db_err)?.flatten();
    if let Some(child) = child {
        super::extras::release_makeups_now_regular(db, &child).await?;
    }
    Ok(())
}

/// Po odchodu z pořadníku posune ostatní náhradníky téže skupiny / tábora.
async fn renumber_waitlist(db: &PgPool, id: &str) -> Result<(), ApiError> {
    sqlx::query(
        "with t as (select group_id, camp_id from act_registration where id = $1),
              w as (select r.id, row_number() over (order by r.waitlist_pos nulls last, r.created_at) as n
                      from act_registration r, t
                     where r.state = 'waitlist' and r.deleted_at is null
                       and ((t.group_id is not null and r.group_id = t.group_id) or (t.camp_id is not null and r.camp_id = t.camp_id)))
         update act_registration r set waitlist_pos = w.n from w where w.id = r.id",
    )
    .bind(id)
    .execute(db)
    .await
    .map_err(db_err)?;
    Ok(())
}

async fn confirm(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r = async { do_confirm(&s, &ctx, &id, &body_obj(&body)?, false).await }.await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn offer_spot(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match do_confirm(&s, &ctx, &id, &Obj::new(), true).await {
        Ok(mut v) => { v["spot_offered"] = json!(true); ok(v) }
        Err(e) => err(e),
    }
}

async fn to_waitlist(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        let (state, _) = reg_state(db, &id).await?;
        if !["submitted", "prereg"].contains(&state.as_str()) {
            return Err(ApiError::Invalid(format!("Mezi náhradníky jde dát jen novou přihlášku (tahle je {}).", reg_state_cs(&state))));
        }
        sqlx::query(
            "update act_registration r set state = 'waitlist', updated_at = now(),
                    waitlist_pos = 1 + coalesce((select max(o.waitlist_pos) from act_registration o where o.state = 'waitlist' and o.deleted_at is null
                        and ((r.group_id is not null and o.group_id = r.group_id) or (r.camp_id is not null and o.camp_id = r.camp_id))), 0)
              where r.id = $1",
        )
        .bind(&id).execute(db).await.map_err(db_err)?;
        audit(db, &ctx, "registration.waitlist", "act_registration", &id, json!({ "from": state })).await;
        reg_full(&s, &ctx, &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn registration_patch(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let mut rest = b.clone();
        rest.remove("slot_ids");
        let mut f = super::pick(&rest, &["note_internal", "renew", "group_id", "price_note"])?;
        let db = super::act_db(&s);
        if let Some(slots) = slots_for_change(db, &id, &b).await? {
            f.insert("slot_ids".into(), json!(slots));
        }
        super::update_row(db, "act_registration", &id, &f).await?.ok_or_else(|| ApiError::NotFound(format!("Přihláška {id} nenalezena.")))?;
        if f.contains_key("slot_ids") {
            release_makeups_of(db, &id).await?;
        }
        audit(db, &ctx, "registration.update", "act_registration", &id, Value::Object(f)).await;
        reg_full(&s, &ctx, &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── storno ───────────────────────────────────────────────────────────────────

/// Storno poplatek z `cancellation_tiers` tábora: platí stupeň s nejmenším `days_before`, do kterého
/// den storna spadá (`days_before ≥ zbývající dny`). Víc dní předem než nejvyšší stupeň = 0 %.
pub fn tier_percent(tiers: &Value, days_before: i64) -> i64 {
    let mut t: Vec<(i64, i64)> = tiers.as_array().cloned().unwrap_or_default().iter().map(|x| (num(&x["days_before"]), num(&x["fee_percent"]))).collect();
    t.sort();
    t.iter().find(|(d, _)| days_before <= *d).map(|x| x.1).unwrap_or(0)
}

struct Preview {
    days_before: Option<i64>,
    fee_percent: i64,
    price_minor: i64,
    paid_minor: i64,
    fee_minor: i64,
    refund_minor: i64,
}

async fn preview(db: &PgPool, id: &str, fee_override: Option<i64>) -> Result<Preview, ApiError> {
    let r = sqlx::query(
        "select r.kind, r.price_minor, c.starts_on, c.cancellation_tiers,
                coalesce((select sum(x.amount_minor) from act_charge x where x.registration_id = r.id and x.state = 'paid'), 0)::bigint as paid
           from act_registration r left join act_camp c on c.id = r.camp_id where r.id = $1",
    )
    .bind(id)
    .fetch_optional(db)
    .await
    .map_err(db_err)?
    .ok_or_else(|| ApiError::NotFound(format!("Přihláška {id} nenalezena.")))?;
    let price: i64 = r.get("price_minor");
    let paid: i64 = r.get("paid");
    let starts: Option<NaiveDate> = r.get("starts_on");
    let days_before = starts.map(|d| (d - today()).num_days());
    let pct = match (fee_override, days_before) {
        (Some(p), _) => p.clamp(0, 100),
        (None, Some(d)) => tier_percent(&r.get::<Option<Value>, _>("cancellation_tiers").unwrap_or(json!([])), d),
        (None, None) => 0,
    };
    let fee = price * pct / 100;
    Ok(Preview { days_before, fee_percent: pct, price_minor: price, paid_minor: paid, fee_minor: fee, refund_minor: (paid - fee).max(0) })
}

async fn cancel_preview(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match preview(super::act_db(&s), &id, None).await {
        Ok(p) => ok(json!({
            "days_before": p.days_before, "fee_percent": p.fee_percent, "price_minor": p.price_minor, "paid_minor": p.paid_minor,
            "fee_minor": p.fee_minor, "refund_minor": p.refund_minor,
            "price": kc_i(p.price_minor), "paid": kc_i(p.paid_minor), "fee": kc_i(p.fee_minor), "refund": kc_i(p.refund_minor),
        })),
        Err(e) => err(e),
    }
}

async fn cancel(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let reason = b.get("reason").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if reason.is_empty() {
            return Err(ApiError::Invalid("Napište důvod zrušení.".into()));
        }
        let db = super::act_db(&s);
        let (state, _) = reg_state(db, &id).await?;
        if state == "cancelled" {
            return Err(ApiError::Invalid("Přihláška už je zrušená.".into()));
        }
        let p = preview(db, &id, b.get("fee_percent").filter(|v| !v.is_null()).map(num)).await?;
        let refund = b.get("refund").and_then(Value::as_bool).unwrap_or(false);
        sqlx::query("update act_registration set state = 'cancelled', cancel_reason = $2, cancelled_at = now(), waitlist_pos = null, updated_at = now() where id = $1")
            .bind(&id).bind(&reason).execute(db).await.map_err(db_err)?;
        sqlx::query("update act_charge set state = 'void', void_reason = 'Přihláška zrušena', updated_at = now() where registration_id = $1 and state = 'open'")
            .bind(&id).execute(db).await.map_err(db_err)?;
        if state == "waitlist" {
            renumber_waitlist(db, &id).await?;
        }
        let mut refunded = 0i64;
        if refund && p.refund_minor > 0 {
            // Vratka se rozepíše na platby přihlášky (nejnovější první). Karta přes ComGate aktivit
            // přibude s platební bránou; do té doby `manual` = převod pošle správce sám.
            let pays = sqlx::query(
                "select p.id, p.amount_minor - p.refunded_minor as left_minor from act_payment p
                  where p.state = 'paid' and exists(select 1 from act_charge x where x.payment_id = p.id and x.registration_id = $1)
                  order by p.paid_at desc",
            )
            .bind(&id).fetch_all(db).await.map_err(db_err)?;
            let mut rest = p.refund_minor;
            for pay in pays {
                if rest <= 0 { break; }
                let take = rest.min(pay.get::<i64, _>("left_minor"));
                if take <= 0 { continue; }
                let pid: String = pay.get("id");
                sqlx::query("insert into act_refund (id, payment_id, amount_minor, reason, state, created_by) values ($1, $2, $3, $4, 'manual', $5)")
                    .bind(crate::ids::entity_id("aref")).bind(&pid).bind(take).bind(&reason).bind(&ctx.actor).execute(db).await.map_err(db_err)?;
                sqlx::query("update act_payment set refunded_minor = refunded_minor + $2, updated_at = now() where id = $1").bind(&pid).bind(take).execute(db).await.map_err(db_err)?;
                rest -= take;
                refunded += take;
            }
            if refunded >= p.paid_minor {
                sqlx::query("update act_charge set state = 'refunded', updated_at = now() where registration_id = $1 and state = 'paid'").bind(&id).execute(db).await.map_err(db_err)?;
            }
        }
        if b.get("notify") != Some(&Value::Bool(false)) {
            super::notify::registration_cancelled(&s, &id, refunded, p.fee_minor).await;
        }
        audit(db, &ctx, "registration.cancel", "act_registration", &id, json!({ "reason": reason, "fee_percent": p.fee_percent, "fee_minor": p.fee_minor, "refunded_minor": refunded })).await;
        let reg = reg_full(&s, &ctx, &id).await?;
        Ok(json!({ "registration": reg, "state": "cancelled", "fee_percent": p.fee_percent, "fee_minor": p.fee_minor, "refunded_minor": refunded }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── děti ─────────────────────────────────────────────────────────────────────

/// `ChildRow` (smlouva Studia) bez rodiče; rodič se doplní z databáze e-shopu.
const CHILD_SQL: &str = r#"
select ch.id, ch.first_name || ' ' || ch.last_name as name, ch.first_name as first, ch.last_name as last, ch.birth_date::text as born,
       date_part('year', age(ch.birth_date))::int as age, ch.customer_id, ch.contacts, ch.health_note as health, ch.insurer_code as insurer,
       ch.insured_mask, ch.level, json_build_object('photo', ch.consent_photo, 'alone', ch.consent_alone, 'share', ch.consent_share) as consents,
       exists(select 1 from act_charge c where c.child_id = ch.id and c.state = 'open' and c.due_on < current_date) as unpaid,
       (select case when count(*) = 0 then null else round(100.0 * count(*) filter (where a.status = 'present') / count(*)) end
          from act_attendance a where a.child_id = ch.id) as attendance_pct
  from act_child ch where ch.deleted_at is null"#;

async fn with_child_parents(s: &AppState, rows: Vec<Value>) -> Result<Vec<Value>, ApiError> {
    let ids: Vec<String> = rows.iter().filter_map(|v| v.get("customer_id").and_then(Value::as_str).map(String::from)).collect();
    let ps = super::parents(&s.db, &ids).await?;
    Ok(rows
        .into_iter()
        .map(|mut v| {
            let p = v.get("customer_id").and_then(Value::as_str).and_then(|c| ps.get(c)).cloned().unwrap_or(json!({ "name": null, "email": null, "phone": null }));
            v["parent"] = p;
            v
        })
        .collect())
}

/// Trenér smí k dítěti, když chodí do jeho skupiny nebo jede na jeho tábor.
async fn may_child(db: &PgPool, ctx: &ActCtx, child_id: &str) -> Result<(), ApiError> {
    if ctx.manager {
        return Ok(());
    }
    let ok_: bool = sqlx::query_scalar(
        "select exists(select 1 from act_registration r where r.child_id = $1 and r.deleted_at is null and r.state in ('confirmed','prereg','cancel_requested')
            and (r.group_id in (select group_id from act_group_staff where staff_id = $2) or r.camp_id in (select camp_id from act_camp_staff where staff_id = $2)))",
    )
    .bind(child_id)
    .bind(ctx.staff_id.clone().unwrap_or_default())
    .fetch_one(db)
    .await
    .map_err(db_err)?;
    if ok_ { Ok(()) } else { Err(super::forbid("Tohle dítě nechodí do vaší skupiny.")) }
}

async fn child_full(s: &AppState, ctx: &ActCtx, id: &str) -> Result<Value, ApiError> {
    let db = super::act_db(s);
    let rows = json_query(db, &format!("{CHILD_SQL} and ch.id = $1"), &[id.to_string()]).await?;
    let mut v = with_child_parents(s, rows).await?.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Dítě {id} nenalezeno.")))?;
    let mut b = vec![id.to_string()];
    let scope = coach_scope(ctx, &mut b);
    v["registrations"] = Value::Array(
        json_query(
            db,
            &format!(
                "select r.id, r.no, r.kind, r.state, r.plan, r.period, g.name as group_name, c.title as camp_title, r.group_id, r.camp_id
                   from act_registration r left join act_group g on g.id = r.group_id left join act_camp c on c.id = r.camp_id
                  where r.child_id = $1 and r.deleted_at is null{scope} order by r.created_at desc"
            ),
            &b,
        )
        .await?,
    );
    Ok(v)
}

async fn child_detail(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        may_child(db, &ctx, &id).await?;
        if !ctx.manager {
            audit(db, &ctx, "health.read", "act_child", &id, json!({})).await;
        }
        child_full(&s, &ctx, &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn child_patch(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        may_child(db, &ctx, &id).await?;
        let allowed: &[&str] = if ctx.manager {
            &["first_name", "last_name", "birth_date", "insurer_code", "level", "health_note", "contacts", "consent_photo", "consent_alone", "consent_share"]
        } else {
            &["level"]
        };
        let f = super::pick(&body_obj(&body)?, allowed).map_err(|e| if ctx.manager { e } else { super::forbid("Trenér smí u dítěte měnit jen úroveň.") })?;
        super::update_row(db, "act_child", &id, &f).await?.ok_or_else(|| ApiError::NotFound(format!("Dítě {id} nenalezeno.")))?;
        audit(db, &ctx, "child.update", "act_child", &id, Value::Object(f)).await;
        child_full(&s, &ctx, &id).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── tábory ───────────────────────────────────────────────────────────────────

const CAMP_ROW_SQL: &str = r#"
select c.id, c.title, c.short, c.kind as db_kind, c.starts_on::text as starts_on, c.ends_on::text as ends_on, c.daily_time, c.state as db_state,
       c.capacity, c.place, c.address, c.age_min, c.age_max, c.age_label, c.price_minor, c.member_price_minor, c.deposit_minor, c.deposit_due_days,
       c.balance_due_on::text as balance_due_on, c.full_payment_after::text as full_payment_after, c.includes, c.required_docs, c.cancellation_tiers,
       c.tshirt_sizes, c.info_sections, c.public, c.insurable,
       (select count(*) from act_registration r where r.camp_id = c.id and r.state in ('confirmed','prereg','cancel_requested') and r.deleted_at is null) as taken,
       (select count(*) from act_registration r where r.camp_id = c.id and r.state = 'waitlist' and r.deleted_at is null) as waiting,
       (select count(*) from act_registration r where r.camp_id = c.id and r.state = 'prereg' and r.deleted_at is null) as prereg,
       (select count(*) from act_registration r where r.camp_id = c.id and r.state = 'submitted' and r.deleted_at is null) as submitted,
       (select count(distinct r.id) from act_registration r join act_charge x on x.registration_id = r.id and x.state = 'paid' and x.kind = 'camp_deposit'
          where r.camp_id = c.id and r.state <> 'cancelled' and r.deleted_at is null) as deposit_paid,
       (select count(*) from act_registration r where r.camp_id = c.id and r.state = 'confirmed' and r.deleted_at is null and r.price_minor > 0
          and (select coalesce(sum(x.amount_minor), 0) from act_charge x where x.registration_id = r.id and x.state = 'paid') >= r.price_minor) as fully_paid,
       (select coalesce(sum(x.amount_minor), 0) from act_charge x join act_registration r on r.id = x.registration_id
          where r.camp_id = c.id and x.state = 'open') as unpaid_minor
  from act_camp c where c.deleted_at is null"#;

/// Tábor pro Studio: `kind` `residential`/`daycamp`, `state` `prereg`/`open`/`full`/`closed`/`cancelled`, částky v Kč.
fn camp_view(mut v: Value) -> Value {
    v["kind"] = json!(if v["db_kind"] == "day" { "daycamp" } else { "residential" });
    let (taken, cap) = (num(&v["taken"]), num(&v["capacity"]));
    v["state"] = json!(match v["db_state"].as_str().unwrap_or("") {
        "open" if cap > 0 && taken >= cap => "full",
        "open" => "open",
        "prereg" => "prereg",
        "cancelled" => "cancelled",
        _ => "closed",
    });
    v["draft"] = json!(v["db_state"] == "draft");
    for (k, m) in [("price", "price_minor"), ("member_price", "member_price_minor"), ("deposit", "deposit_minor"), ("unpaid_amount", "unpaid_minor")] {
        v[k] = if v[m].is_null() { Value::Null } else { kc_i(num(&v[m])) };
    }
    v
}

async fn may_camp(db: &PgPool, ctx: &ActCtx, camp_id: &str) -> Result<(), ApiError> {
    if ctx.manager {
        return Ok(());
    }
    let mine: bool = sqlx::query_scalar("select exists(select 1 from act_camp_staff where camp_id = $1 and staff_id = $2)")
        .bind(camp_id).bind(ctx.staff_id.clone().unwrap_or_default()).fetch_one(db).await.map_err(db_err)?;
    if mine { Ok(()) } else { Err(super::forbid("Tenhle tábor není váš.")) }
}

async fn camps(State(s): St, Extension(ctx): Extension<ActCtx>) -> Response {
    let mut b = Vec::new();
    let mut sql = CAMP_ROW_SQL.to_string();
    if !ctx.manager {
        b.push(ctx.staff_id.clone().unwrap_or_default());
        sql.push_str(" and exists(select 1 from act_camp_staff cs where cs.camp_id = c.id and cs.staff_id = $1)");
    }
    sql.push_str(" order by c.starts_on");
    match json_query(super::act_db(&s), &sql, &b).await {
        Ok(r) => { let items: Vec<Value> = r.into_iter().map(camp_view).collect(); let n = items.len() as i64; list(items, n) }
        Err(e) => err(e),
    }
}

async fn camp_detail(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        may_camp(db, &ctx, &id).await?;
        let camp = json_query(db, &format!("{CAMP_ROW_SQL} and c.id = $1"), &[id.clone()]).await?.into_iter().next()
            .ok_or_else(|| ApiError::NotFound(format!("Tábor {id} nenalezen.")))?;
        let mut camp = camp_view(camp);
        let required: Vec<String> = camp["required_docs"].as_array().cloned().unwrap_or_default().iter().filter_map(|d| d["key"].as_str().map(String::from)).collect();
        let rows = json_query(
            db,
            &format!(
                "select k.*, r.no as registration_no, r.id as registration_id, r.state, r.application, r.price_minor, r.waitlist_pos, r.created_at as registered_at,
                        coalesce((select sum(x.amount_minor) from act_charge x where x.registration_id = r.id and x.state = 'paid'), 0) as paid_minor,
                        exists(select 1 from act_charge x where x.registration_id = r.id and x.state = 'paid' and x.kind = 'camp_deposit') as deposit_paid
                   from ({CHILD_SQL}) k join act_registration r on r.child_id = k.id
                  where r.camp_id = $1 and r.state <> 'cancelled' and r.deleted_at is null
                  order by case r.state when 'confirmed' then 0 when 'prereg' then 1 when 'submitted' then 2 when 'cancel_requested' then 3 else 4 end,
                           r.waitlist_pos nulls first, k.last, k.first"
            ),
            &[id.clone()],
        )
        .await?;
        let children: Vec<Value> = with_child_parents(&s, rows)
            .await?
            .into_iter()
            .map(|mut v| {
                v["paid"] = json!(paid_status("camp", num(&v["price_minor"]), num(&v["paid_minor"]), v["deposit_paid"].as_bool().unwrap_or(false)));
                let docs = &v["application"]["docs"];
                let missing = required.iter().any(|k| !docs.get(k).is_some_and(|d| d.as_bool().unwrap_or(!d.is_null())));
                v["docs_status"] = json!(if missing { "missing" } else { "ok" });
                if !ctx.manager {
                    if let Some(a) = v["application"].as_object_mut() { a.remove("insured_no"); }
                }
                v
            })
            .collect();
        if !ctx.manager {
            audit(db, &ctx, "health.read", "act_camp", &id, json!({})).await;
        }
        camp["children"] = Value::Array(children);
        Ok(camp)
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Otevře platby tábora: předběžné přihlášky v pořadí přihlášení do kapacity potvrdí (+ předpis),
/// zbytek na pořadník.
async fn open_payments(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        let c = sqlx::query("select state, capacity from act_camp where id = $1 and deleted_at is null").bind(&id).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Tábor {id} nenalezen.")))?;
        let st: String = c.get("state");
        if !["prereg", "draft", "open"].contains(&st.as_str()) {
            return Err(ApiError::Invalid("Tento tábor už k platbám otevřít nejde.".to_string()));
        }
        sqlx::query("update act_camp set state = 'open', updated_at = now() where id = $1").bind(&id).execute(db).await.map_err(db_err)?;
        let cap = c.get::<i16, _>("capacity") as i64;
        let held: i64 = sqlx::query_scalar("select count(*) from act_registration where camp_id = $1 and state in ('confirmed','cancel_requested') and deleted_at is null")
            .bind(&id).fetch_one(db).await.map_err(db_err)?;
        let pre: Vec<String> = sqlx::query_scalar("select id from act_registration where camp_id = $1 and state = 'prereg' and deleted_at is null order by created_at")
            .bind(&id).fetch_all(db).await.map_err(db_err)?;
        let mut free = if cap > 0 { (cap - held).max(0) } else { i64::MAX };
        let (mut confirmed, mut waitlisted) = (0, 0);
        let mut pos: i32 = sqlx::query_scalar("select coalesce(max(waitlist_pos), 0) from act_registration where camp_id = $1 and state = 'waitlist'")
            .bind(&id).fetch_one(db).await.map_err(db_err)?;
        for rid in pre {
            if free > 0 {
                sqlx::query("update act_registration set state = 'confirmed', confirmed_at = now(), updated_at = now() where id = $1").bind(&rid).execute(db).await.map_err(db_err)?;
                super::money::issue_for_registration(db, &rid).await?;
                super::notify::registration_confirmed(&s, &rid, false).await;
                free -= 1;
                confirmed += 1;
            } else {
                pos += 1;
                sqlx::query("update act_registration set state = 'waitlist', waitlist_pos = $2, updated_at = now() where id = $1").bind(&rid).bind(pos).execute(db).await.map_err(db_err)?;
                super::notify::registration_received(&s, &rid, "waitlist").await;
                waitlisted += 1;
            }
        }
        // E-maily `act-registration-confirmed` / `act-waitlisted` doplní modul e-mailů aktivit.
        audit(db, &ctx, "camp.open_payments", "act_camp", &id, json!({ "confirmed": confirmed, "waitlisted": waitlisted })).await;
        Ok(json!({ "confirmed": confirmed, "waitlisted": waitlisted }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

// ── zprávy rodičům ───────────────────────────────────────────────────────────

/// Pošle zprávu rodičům (šablona `course-message` storefrontu: název, termín, místo, text).
async fn send_message(s: &AppState, ctx: &ActCtx, entity: &str, id: &str, title: String, when: String, place: String, parents_of: Vec<String>, body: &[u8]) -> Result<Value, ApiError> {
    let b = body_obj(body)?;
    let text = b.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if text.is_empty() {
        return Err(ApiError::Invalid("Napište text zprávy.".into()));
    }
    let subject = b.get("subject").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| format!("Zpráva: {title}"));
    let mut uniq = parents_of;
    uniq.sort();
    uniq.dedup();
    let ps = super::parents(&s.db, &uniq).await?;
    let pctx = crate::provoz::Ctx::new(s.db.clone(), s.http.clone(), s.cfg.clone());
    let account = crate::email::storefront_base(&s.cfg).map(|b| format!("{b}/account")).unwrap_or_default();
    let stamp = chrono::Utc::now().timestamp();
    let (mut sent, mut failed, mut without) = (0, Vec::<String>::new(), Vec::<String>::new());
    for cid in &uniq {
        let p = ps.get(cid).cloned().unwrap_or(Value::Null);
        let name = p["name"].as_str().unwrap_or("").to_string();
        let Some(email) = p["email"].as_str().filter(|e| !e.is_empty()).map(String::from) else {
            without.push(if name.is_empty() { cid.clone() } else { name });
            continue;
        };
        let mut data = Obj::new();
        data.insert("subject".into(), json!(subject));
        data.insert("customerName".into(), json!(name));
        data.insert("courseTitle".into(), json!(title));
        data.insert("courseDate".into(), json!(when));
        data.insert("courseLocation".into(), json!(place));
        data.insert("message".into(), json!(text));
        data.insert("reservationLink".into(), json!(account));
        let res = crate::provoz::customer_email::send_customer_email(
            &pctx,
            crate::provoz::customer_email::CustomerEmail {
                template: "course-message".into(),
                to: Some(email),
                key: format!("act-message:{entity}:{id}:{stamp}:{cid}"),
                data,
                order_id: None,
                locale: None,
            },
        )
        .await;
        match res {
            Ok(true) => sent += 1,
            _ => failed.push(name),
        }
    }
    audit(super::act_db(s), ctx, "message.send", entity, id, json!({ "subject": subject, "sent": sent, "failed": failed.len(), "without_email": without.len() })).await;
    Ok(json!({ "sent": sent, "recipients": uniq.len(), "failed": failed, "without_email": without }))
}

async fn group_message(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        may_group(db, &ctx, &id).await?;
        let g = sqlx::query("select name, venue_short from act_group where id = $1").bind(&id).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Skupina {id} nenalezena.")))?;
        let slot_ids: Vec<String> = sqlx::query_scalar("select id from act_group_slot where group_id = $1 and (valid_to is null or valid_to >= current_date)").bind(&id).fetch_all(db).await.map_err(db_err)?;
        let when = super::money::slots_text(db, &slot_ids).await?;
        let parents: Vec<String> = sqlx::query_scalar("select customer_id from act_registration where group_id = $1 and state = 'confirmed' and deleted_at is null")
            .bind(&id).fetch_all(db).await.map_err(db_err)?;
        send_message(&s, &ctx, "act_group", &id, g.get("name"), when, g.get("venue_short"), parents, &body).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

async fn camp_message(State(s): St, Extension(ctx): Extension<ActCtx>, Path(id): Path<String>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        may_camp(db, &ctx, &id).await?;
        let c = sqlx::query("select title, place, starts_on, ends_on from act_camp where id = $1").bind(&id).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Tábor {id} nenalezen.")))?;
        let when = super::money::date_range_cs(c.get("starts_on"), c.get("ends_on"));
        let parents: Vec<String> = sqlx::query_scalar("select customer_id from act_registration where camp_id = $1 and state in ('confirmed','prereg','cancel_requested') and deleted_at is null")
            .bind(&id).fetch_all(db).await.map_err(db_err)?;
        send_message(&s, &ctx, "act_camp", &id, c.get("title"), when, c.get("place"), parents, &body).await
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paid_days_pick_slots() {
        let active = vec!["sl_po".to_string(), "sl_st".to_string()];
        assert_eq!(pick_slots(&active, None).unwrap(), active, "bez pole = všechny dny");
        assert_eq!(pick_slots(&active, Some(&Value::Null)).unwrap(), active);
        assert_eq!(pick_slots(&active, Some(&json!(["sl_st"]))).unwrap(), vec!["sl_st".to_string()]);
        assert_eq!(pick_slots(&active, Some(&json!(["sl_st", "sl_po", "sl_st"]))).unwrap(), active, "pořadí rozvrhu, bez duplicit");
        for bad in [json!([]), json!(["sl_jinde"]), json!(["sl_po", "sl_jinde"]), json!("sl_po"), json!([1])] {
            match pick_slots(&active, Some(&bad)) {
                Err(ApiError::Json(code, v)) => {
                    assert_eq!(code, axum::http::StatusCode::UNPROCESSABLE_ENTITY);
                    assert_eq!(v["message"], "Vyberte aspoň jeden den skupiny.");
                }
                other => panic!("{bad} → {other:?}"),
            }
        }
    }

    #[test]
    fn paid_states() {
        assert_eq!(paid_status("camp", 750000, 0, false), "none");
        assert_eq!(paid_status("camp", 750000, 100000, true), "deposit");
        assert_eq!(paid_status("camp", 750000, 750000, true), "full");
        assert_eq!(paid_status("club", 200000, 100000, false), "partial");
    }

    #[test]
    fn cancellation_tiers() {
        let t = json!([{ "days_before": 14, "fee_percent": 80 }, { "days_before": 7, "fee_percent": 60 }, { "days_before": 3, "fee_percent": 30 }]);
        assert_eq!(tier_percent(&t, 30), 0);
        assert_eq!(tier_percent(&t, 14), 80);
        assert_eq!(tier_percent(&t, 10), 80);
        assert_eq!(tier_percent(&t, 5), 60);
        assert_eq!(tier_percent(&t, 1), 30);
    }
}

// ── ruční přihláška a hledání dětí (Studio „Přidat dítě“ / „Přidat náhradníka“, 9. 12. 2026) ──

fn conflict(msg: &str) -> ApiError {
    ApiError::Json(axum::http::StatusCode::CONFLICT, json!({ "type": "conflict", "message": msg }))
}

/// Ze `slot_ids` z těla vybere dny, které dítě platí (pravidlo 10. 12. 2026: dítě chodí přesně na
/// tréninky zaplacených dnů). Bez pole = všechny platné dny skupiny. S polem musí být neprázdné
/// a každý den musí být platný den té skupiny, jinak 422. Pořadí drží rozvrh skupiny.
pub(crate) fn pick_slots(active: &[String], requested: Option<&Value>) -> Result<Vec<String>, ApiError> {
    let Some(v) = requested.filter(|v| !v.is_null()) else { return Ok(active.to_vec()) };
    let bad = || ApiError::Json(axum::http::StatusCode::UNPROCESSABLE_ENTITY, json!({ "type": "slots", "message": "Vyberte aspoň jeden den skupiny." }));
    let ids: Vec<&str> = v.as_array().ok_or_else(bad)?.iter().map(|x| x.as_str().ok_or_else(bad)).collect::<Result<_, _>>()?;
    if ids.is_empty() || ids.iter().any(|id| !active.iter().any(|a| a == id)) {
        return Err(bad());
    }
    Ok(active.iter().filter(|a| ids.contains(&a.as_str())).cloned().collect())
}

/// Platné dny (sloty) skupiny v pořadí rozvrhu.
async fn active_slots(db: &PgPool, group_id: &str) -> Result<Vec<String>, ApiError> {
    sqlx::query_scalar(
        "select id from act_group_slot where group_id = $1 and (valid_to is null or valid_to >= current_date) and (valid_from is null or valid_to is null or valid_to >= valid_from) order by weekday, starts_time",
    )
    .bind(group_id).fetch_all(db).await.map_err(db_err)
}

/// Pro potvrzení a úpravu přihlášky: když se mění skupina nebo dny, vrátí nové `slot_ids`.
/// Přesun do jiné skupiny bez `slot_ids` dá všechny dny nové skupiny — staré sloty patří
/// jiné skupině a dítě by se neobjevilo na žádném tréninku.
async fn slots_for_change(db: &PgPool, reg_id: &str, b: &Obj) -> Result<Option<Vec<String>>, ApiError> {
    let new_group = b.get("group_id").and_then(Value::as_str).map(str::to_string);
    let requested = b.get("slot_ids").filter(|v| !v.is_null());
    if new_group.is_none() && requested.is_none() {
        return Ok(None);
    }
    let current: Option<String> = sqlx::query_scalar("select group_id from act_registration where id = $1").bind(reg_id).fetch_optional(db).await.map_err(db_err)?.flatten();
    let group = match (&new_group, &current) {
        (Some(g), _) => g.clone(),
        (None, Some(g)) => g.clone(),
        (None, None) => return Ok(None),
    };
    if requested.is_none() && new_group.as_deref() == current.as_deref() {
        return Ok(None);
    }
    Ok(Some(pick_slots(&active_slots(db, &group).await?, requested)?))
}

/// `POST /admin/activities/registrations` — správce přihlásí dítě do skupiny sám, jako by to udělal
/// rodič, a hned ho potvrdí (stejné kroky jako `/confirm`) nebo zařadí mezi náhradníky.
/// E-mail rodiči jen s `notify: true`.
async fn registration_create(State(s): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&s);
        let b = body_obj(&body)?;
        let txt = |k: &str| b.get(k).and_then(Value::as_str).map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
        if txt("kind").is_some_and(|k| k != "club") {
            return Err(ApiError::Invalid("Ručně jde zatím přihlásit jen do kroužku.".into()));
        }
        let child_id = txt("child_id").ok_or_else(|| ApiError::Invalid("Vyberte dítě.".into()))?;
        let group_id = txt("group_id").ok_or_else(|| ApiError::Invalid("Vyberte skupinu.".into()))?;
        let state = txt("state").unwrap_or_else(|| "confirmed".into());
        if !["confirmed", "waitlist"].contains(&state.as_str()) {
            return Err(ApiError::Invalid("Stav musí být „confirmed“ (přidat dítě) nebo „waitlist“ (náhradník).".into()));
        }
        let period = txt("period");
        if period.as_deref().is_some_and(|p| !["h1", "h2", "year"].contains(&p)) {
            return Err(ApiError::Invalid("Období musí být h1, h2 nebo year.".into()));
        }
        let notify = b.get("notify") == Some(&Value::Bool(true));
        let customer: String = sqlx::query_scalar("select customer_id from act_child where id = $1 and deleted_at is null")
            .bind(&child_id).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound("Dítě nenalezeno.".into()))?;
        let g = sqlx::query("select g.capacity, g.state, s.starts_on, coalesce(cl.prices, '{}'::jsonb) as prices from act_group g join act_season s on s.id = g.season_id left join act_club cl on cl.id = g.club_id where g.id = $1 and g.deleted_at is null")
            .bind(&group_id).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound("Skupina nenalezena.".into()))?;
        if g.get::<String, _>("state") == "archived" {
            return Err(conflict("Skupina je archivovaná."));
        }
        let active: bool = sqlx::query_scalar(
            "select exists(select 1 from act_registration where child_id = $1 and group_id = $2 and deleted_at is null and state in ('submitted','confirmed','waitlist','prereg','cancel_requested'))",
        )
        .bind(&child_id).bind(&group_id).fetch_one(db).await.map_err(db_err)?;
        if active {
            return Err(conflict("Dítě už ve skupině je."));
        }
        if state == "confirmed" {
            if let Some(cap) = g.get::<Option<i16>, _>("capacity") {
                let taken: i64 = sqlx::query_scalar("select count(distinct child_id) from act_registration where group_id = $1 and state = 'confirmed' and deleted_at is null")
                    .bind(&group_id).fetch_one(db).await.map_err(db_err)?;
                if taken >= cap as i64 {
                    return Err(ApiError::Json(axum::http::StatusCode::UNPROCESSABLE_ENTITY, json!({ "type": "full", "message": "Skupina je plná, přidejte dítě jako náhradníka." })));
                }
            }
        }
        let slot_ids = pick_slots(&active_slots(db, &group_id).await?, b.get("slot_ids"))?;
        let plan = if period.as_deref() == Some("year") { "year" } else { "term" };
        // Cena se ověří předem: potvrzená přihláška s nulovým kurzovným by po sobě nechala řádek bez předpisu.
        if state == "confirmed" && super::money::club_price(&g.get::<Value, _>("prices"), slot_ids.len(), plan) <= 0 {
            return Err(ApiError::Json(axum::http::StatusCode::UNPROCESSABLE_ENTITY, json!({ "type": "no_price", "message": format!("Kroužek nemá cenu {} pro {}× týdně — doplňte ceník kroužku.", if plan == "year" { "za celý rok" } else { "za pololetí" }, super::money::price_key(slot_ids.len())) })));
        }
        let year = chrono::Datelike::year(&g.get::<NaiveDate, _>("starts_on"));
        let no = super::store::reg_number(db, "PK", year).await?;
        let id = crate::ids::entity_id("areg");
        sqlx::query(
            "insert into act_registration (id, no, kind, customer_id, child_id, group_id, slot_ids, plan, period, state, note_internal)
             values ($1, $2, 'club', $3, $4, $5, $6, $7, $8, 'submitted', $9)",
        )
        .bind(&id).bind(&no).bind(&customer).bind(&child_id).bind(&group_id).bind(&slot_ids).bind(plan).bind(&period).bind(txt("note_internal"))
        .execute(db).await.map_err(|e| match db_err(e) { ApiError::Duplicate(_) => conflict("Dítě už ve skupině je."), o => o })?;
        audit(db, &ctx, "registration.create", "act_registration", &id, json!({ "state": state, "notify": notify })).await;
        if state == "confirmed" {
            let mut o = Obj::new();
            o.insert("notify".into(), Value::Bool(notify));
            // Selže-li potvrzení (předpis, ceník), ruční přihláška po sobě nic nenechá.
            if let Err(e) = do_confirm(&s, &ctx, &id, &o, false).await {
                let _ = sqlx::query("delete from act_charge where registration_id = $1").bind(&id).execute(db).await;
                let _ = sqlx::query("delete from act_registration where id = $1").bind(&id).execute(db).await;
                return Err(e);
            }
        } else {
            sqlx::query(
                "update act_registration set state = 'waitlist', updated_at = now(),
                        waitlist_pos = 1 + coalesce((select max(o.waitlist_pos) from act_registration o where o.group_id = $2 and o.state = 'waitlist' and o.deleted_at is null), 0)
                  where id = $1",
            )
            .bind(&id).bind(&group_id).execute(db).await.map_err(db_err)?;
            if notify {
                super::notify::registration_received(&s, &id, "waitlist").await;
            }
        }
        reg_rows(&s, " and r.id = $1", &[id.clone()]).await?.into_iter().next().ok_or_else(|| ApiError::NotFound(format!("Přihláška {id} nenalezena.")))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// `GET /admin/activities/children?q=` — všechny děti (i bez přihlášky) pro výběr v „Přidat dítě“.
async fn children_search(State(s): St, Extension(ctx): Extension<ActCtx>, Query(q): Q) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Response, ApiError> = async {
        let db = super::act_db(&s);
        let t = q.get("q").map(|t| t.trim().to_string()).unwrap_or_default();
        let limit = q.get("limit").and_then(|l| l.parse::<i64>().ok()).unwrap_or(50).clamp(1, 200);
        let cust = if t.is_empty() { vec![] } else { super::money::customers_matching(&s.db, &t).await? };
        let rows = sqlx::query(
            "select ch.id, ch.first_name || ' ' || ch.last_name as name, ch.birth_date::text as born, date_part('year', age(ch.birth_date))::int as age, ch.customer_id,
                    coalesce((select json_agg(json_build_object('id', g.id, 'name', g.name, 'state', r.state) order by g.name)
                                from act_registration r join act_group g on g.id = r.group_id
                               where r.child_id = ch.id and r.deleted_at is null and r.state in ('submitted','confirmed','waitlist','prereg')), '[]') as groups
               from act_child ch
              where ch.deleted_at is null
                and ($1 = '' or (ch.first_name || ' ' || ch.last_name) ilike '%' || $1 || '%' or ch.customer_id = any($2))
              order by ch.last_name, ch.first_name limit $3",
        )
        .bind(&t).bind(&cust).bind(limit).fetch_all(db).await.map_err(db_err)?;
        let ids: Vec<String> = rows.iter().map(|r| r.get::<String, _>("customer_id")).collect();
        let ps = super::parents(&s.db, &ids).await?;
        let items: Vec<Value> = rows
            .iter()
            .map(|r| {
                let c: String = r.get("customer_id");
                let p = ps.get(&c).cloned().unwrap_or(json!({}));
                json!({
                    "id": r.get::<String, _>("id"), "name": r.get::<String, _>("name"), "born": r.get::<Option<String>, _>("born"), "age": r.get::<Option<i32>, _>("age"),
                    "parent": { "customer_id": c, "name": p.get("name").cloned().unwrap_or(Value::Null), "email": p.get("email").cloned().unwrap_or(Value::Null) },
                    "groups": r.get::<Value, _>("groups"),
                })
            })
            .collect();
        let n = items.len() as i64;
        Ok(list(items, n))
    }
    .await;
    r.unwrap_or_else(err)
}
