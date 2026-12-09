//! Platby aktivit kartou / peněženkou přes **vlastního obchodníka ComGate spolku** (odděleně od
//! e-shopu): `COMGATE_ACTIVITIES_MERCHANT`, `_SECRET`, `_TEST`, `_API_URL`, `_METHODS_CARD`,
//! `_METHODS_WALLET`. Spec §5.
//!
//! Založení → přesměrování na bránu → návrat do účtu (`/account/platby?platba=…`), stav se dorovná
//! z ComGate. Notifikace obchodníka: `POST /hooks/activities/comgate` (bere se jen `transId`, stav se
//! vždy ověří dotazem). Zaplacení (`settle`) je idempotentní pod zámkem řádku platby.

use std::{sync::Arc, time::Duration};

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{body_obj, db_err, err, json_query, kc_i};
use crate::{
    auth::context::AuthContext,
    error::ApiError,
    ids,
    integrations::comgate::{self, Status},
    AppState,
};

type St = State<Arc<AppState>>;

fn var(k: &str) -> Option<String> {
    std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

pub fn config() -> Option<comgate::Config> {
    Some(comgate::Config {
        merchant: var("COMGATE_ACTIVITIES_MERCHANT")?,
        secret: var("COMGATE_ACTIVITIES_SECRET")?,
        base_url: var("COMGATE_ACTIVITIES_API_URL").unwrap_or_else(|| comgate::API_URL.into()),
        timeout: Duration::from_secs(15),
    })
}

fn test_mode() -> bool {
    matches!(var("COMGATE_ACTIVITIES_TEST").map(|v| v.to_lowercase()).as_deref(), Some("1" | "true" | "yes" | "on"))
}

pub fn hooks(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/hooks/activities/comgate", post(webhook))
}

fn unavailable() -> ApiError {
    ApiError::Json(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({ "type": "unavailable", "message": "Platba kartou teď nejde — zaplaťte prosím převodem (účet, VS a QR kód jsou u platby)." }),
    )
}

/// `POST /store/activities/payments` `{charges:[no], method:"card"|"wallet"}` → `{payment_id, redirect_url}`.
pub async fn create(State(st): St, Extension(a): Extension<AuthContext>, body: Bytes) -> Response {
    let r: Result<Value, ApiError> = async {
        let cfg = config().ok_or_else(unavailable)?;
        let db = super::act_db(&st);
        let cust = a.actor_id().to_string();
        let b = body_obj(&body)?;
        let nos: Vec<String> = b.get("charges").and_then(Value::as_array).map(|x| x.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
        if nos.is_empty() {
            return Err(ApiError::Invalid("Vyberte, co chcete zaplatit.".into()));
        }
        let method = if b.get("method").and_then(Value::as_str) == Some("wallet") { "wallet" } else { "card" };
        let rows = sqlx::query("select x.id, x.no, x.state, x.amount_minor, x.title, ch.first_name from act_charge x left join act_child ch on ch.id = x.child_id where x.no = any($1) and x.customer_id = $2")
            .bind(&nos).bind(&cust).fetch_all(db).await.map_err(db_err)?;
        if rows.len() != nos.len() {
            return Err(ApiError::NotFound("Platba nenalezena.".into()));
        }
        if rows.iter().any(|r| r.get::<String, _>("state") != "open") {
            return Err(ApiError::Json(StatusCode::CONFLICT, json!({ "type": "conflict", "message": "Některá platba už je zaplacená nebo zrušená. Obnovte stránku." })));
        }
        let ids_: Vec<String> = rows.iter().map(|r| r.get("id")).collect();
        let amount: i64 = rows.iter().map(|r| r.get::<i64, _>("amount_minor")).sum();
        // Starší nedokončená platba týchž předpisů se zahodí (nová ji nahrazuje).
        sqlx::query("update act_payment set state = 'cancelled', updated_at = now() where customer_id = $1 and state in ('created','pending') and charge_ids && $2")
            .bind(&cust).bind(&ids_).execute(db).await.map_err(db_err)?;
        let pid = ids::entity_id("apay");
        sqlx::query("insert into act_payment (id, customer_id, charge_ids, amount_minor, method, provider, state, created_by) values ($1, $2, $3, $4, $5, 'comgate', 'created', $6)")
            .bind(&pid).bind(&cust).bind(&ids_).bind(amount).bind(method).bind(format!("customer:{cust}")).execute(db).await.map_err(db_err)?;
        let parent = super::parents(&st.db, &[cust.clone()]).await?.remove(&cust).unwrap_or(json!({}));
        let first = rows.first().map(|r| format!("{} {}", r.get::<String, _>("title").split(" · ").next().unwrap_or(""), r.get::<Option<String>, _>("first_name").unwrap_or_default())).unwrap_or_default();
        let label: String = super::docs::slug(&first).replace('-', " ").chars().take(16).collect();
        let back = format!("{}/account/platby?platba={pid}", crate::email::storefront_base(&st.cfg).unwrap_or_default());
        let methods = if method == "wallet" {
            var("COMGATE_ACTIVITIES_METHODS_WALLET").unwrap_or_else(|| "APPLEPAY_REDIRECT+GOOGLEPAY_REDIRECT".into())
        } else {
            var("COMGATE_ACTIVITIES_METHODS_CARD").unwrap_or_else(|| "CARD_ALL".into())
        };
        let mut payload = Map::new();
        payload.insert("test".into(), json!(test_mode()));
        payload.insert("country".into(), json!("CZ"));
        payload.insert("price".into(), json!(amount));
        payload.insert("curr".into(), json!("CZK"));
        payload.insert("label".into(), json!(if label.trim().is_empty() { "Aktivity".to_string() } else { label }));
        payload.insert("refId".into(), json!(pid));
        payload.insert("method".into(), json!(methods));
        if let Some(e) = parent["email"].as_str() { payload.insert("email".into(), json!(e)); }
        if let Some(n) = parent["name"].as_str().filter(|n| !n.trim().is_empty()) { payload.insert("fullName".into(), json!(n)); }
        payload.insert("lang".into(), json!("cs"));
        payload.insert("prepareOnly".into(), json!(true));
        payload.insert("url_paid".into(), json!(back));
        payload.insert("url_cancelled".into(), json!(back));
        payload.insert("url_pending".into(), json!(back));
        let res = comgate::Client { http: &st.http, cfg: &cfg }.request(reqwest::Method::POST, "/payment.json", Some(&Value::Object(payload))).await;
        let res = match res {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("aktivity: ComGate založení {pid}: {e}");
                sqlx::query("update act_payment set state = 'failed', raw = $2, updated_at = now() where id = $1").bind(&pid).bind(json!({ "error": e.to_string() })).execute(db).await.map_err(db_err)?;
                return Err(ApiError::Json(StatusCode::BAD_GATEWAY, json!({ "type": "payment_error", "message": "Platební bránu se nepodařilo otevřít. Zkuste to prosím znovu, nebo zaplaťte převodem." })));
            }
        };
        let trans = comgate::transaction_id(&Value::Object(res.clone()));
        let redirect = res.get("redirect").and_then(Value::as_str).filter(|r| r.starts_with("https://")).map(String::from);
        let (Some(trans), Some(redirect)) = (trans, redirect) else {
            return Err(ApiError::Json(StatusCode::BAD_GATEWAY, json!({ "type": "payment_error", "message": "Platební brána vrátila neplatnou odpověď." })));
        };
        sqlx::query("update act_payment set state = 'pending', trans_id = $2, redirect_url = $3, raw = $4, updated_at = now() where id = $1")
            .bind(&pid).bind(&trans).bind(&redirect).bind(Value::Object(res)).execute(db).await.map_err(db_err)?;
        Ok(json!({ "payment_id": pid, "redirect_url": redirect }))
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

async fn payment_json(db: &sqlx::PgPool, id: &str) -> Result<Value, ApiError> {
    let v = json_query(
        db,
        "select p.id, p.state, p.amount_minor, p.method, coalesce((select array_agg(x.no order by x.no) from act_charge x where x.id = any(p.charge_ids)), '{}') as charges
           from act_payment p where p.id = $1",
        &[id.to_string()],
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(|| ApiError::NotFound(format!("Platba {id} nenalezena.")))?;
    Ok(json!({ "id": v["id"], "state": v["state"], "charges": v["charges"], "amount": kc_i(super::num(&v["amount_minor"])), "method": v["method"] }))
}

/// `GET /store/activities/payments/{id}` — po návratu z brány; nedokončenou platbu dorovná z ComGate.
pub async fn status(State(st): St, Extension(a): Extension<AuthContext>, Path(id): Path<String>) -> Response {
    let r: Result<Value, ApiError> = async {
        let db = super::act_db(&st);
        let row = sqlx::query("select state, trans_id from act_payment where id = $1 and customer_id = $2").bind(&id).bind(a.actor_id()).fetch_optional(db).await.map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("Platba {id} nenalezena.")))?;
        if row.get::<String, _>("state") == "pending" {
            if let Some(t) = row.get::<Option<String>, _>("trans_id") {
                if let Err(e) = settle(&st, &t).await {
                    tracing::warn!("aktivity: dorovnání platby {id}: {e:?}");
                }
            }
        }
        payment_json(db, &id).await
    }
    .await;
    match r { Ok(v) => Json(v).into_response(), Err(e) => err(e) }
}

/// Ověří platbu u ComGate a zapíše výsledek (webhook, návrat, job). Idempotentní.
pub async fn settle(st: &AppState, trans_id: &str) -> Result<String, ApiError> {
    let cfg = config().ok_or_else(unavailable)?;
    let d = comgate::Client { http: &st.http, cfg: &cfg }.details(trans_id).await.map_err(|e| ApiError::Other(anyhow::anyhow!("ComGate: {e}")))?;
    let db = super::act_db(st);
    let mut tx = db.begin().await.map_err(db_err)?;
    let p = sqlx::query("select id, state, amount_minor, charge_ids, method from act_payment where trans_id = $1 for update").bind(trans_id).fetch_optional(&mut *tx).await.map_err(db_err)?
        .ok_or_else(|| ApiError::NotFound(format!("Platba {trans_id} neexistuje.")))?;
    let pid: String = p.get("id");
    let state: String = p.get("state");
    if state == "paid" {
        return Ok(state);
    }
    if d.ref_id != pid || d.curr != "CZK" || d.price != p.get::<i64, _>("amount_minor") {
        tracing::error!("aktivity: ComGate {trans_id} nesedí (ref {}, {} {}) — platba {pid} se nezapisuje", d.ref_id, d.price, d.curr);
        super::notify::admin(st, "Platba aktivit nesedí", &format!("ComGate {trans_id}: částka nebo měna nesedí s platbou {pid}. Zkontrolujte v portálu ComGate.")).await;
        return Err(ApiError::Invalid("Platba nesedí.".into()));
    }
    let new_state = match d.status {
        Status::Paid => "paid",
        Status::Cancelled => "cancelled",
        _ => "pending",
    };
    if new_state == "pending" {
        return Ok(state);
    }
    sqlx::query("update act_payment set state = $2, paid_at = case when $2 = 'paid' then now() end, raw = $3, updated_at = now() where id = $1")
        .bind(&pid).bind(new_state).bind(Value::Object(d.raw.clone())).execute(&mut *tx).await.map_err(db_err)?;
    let mut paid_ids = Vec::new();
    if new_state == "paid" {
        let method: String = p.get("method");
        let ids_: Vec<String> = p.get("charge_ids");
        for cid in &ids_ {
            let n = sqlx::query("update act_charge set state = 'paid', paid_at = now(), paid_method = $2, payment_id = $3, updated_at = now() where id = $1 and state = 'open'")
                .bind(cid).bind(&method).bind(&pid).execute(&mut *tx).await.map_err(db_err)?;
            if n.rows_affected() == 1 {
                paid_ids.push(cid.clone());
            } else {
                super::notify::admin(st, "Přeplatek u aktivit", &format!("Platba {pid} zaplatila předpis, který mezitím někdo zrušil nebo zaplatil jinak. Vyřešte vratku ve Studiu.")).await;
            }
        }
    }
    tx.commit().await.map_err(db_err)?;
    for cid in &paid_ids {
        super::money::after_paid(db, cid).await?;
        super::money::issue_receipt(db, cid, &pid).await?;
        super::notify::payment_received(st, cid).await;
    }
    Ok(new_state.to_string())
}

/// `POST /hooks/activities/comgate` — notifikace ComGate (form nebo JSON). Vždy `code=0`, ať brána
/// neopakuje donekonečna; chyby jdou do logu a stav dorovná návrat rodiče nebo job.
async fn webhook(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let text = String::from_utf8_lossy(&body).to_string();
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| {
        let m: Map<String, Value> = url::form_urlencoded::parse(text.as_bytes()).map(|(k, v)| (k.to_string(), json!(v.to_string()))).collect();
        Value::Object(m)
    });
    if let Some(t) = comgate::transaction_id(&parsed) {
        if let Err(e) = settle(&st, &t).await {
            tracing::warn!("aktivity: webhook ComGate {t}: {e:?}");
        }
    }
    ([(axum::http::header::CONTENT_TYPE, "application/x-www-form-urlencoded")], "code=0&message=OK").into_response()
}

/// Job: dorovná nedokončené platby starší 10 minut (když nedošla notifikace).
pub async fn reconcile(st: &AppState) -> usize {
    if config().is_none() {
        return 0;
    }
    let ts: Vec<String> = sqlx::query_scalar("select trans_id from act_payment where state = 'pending' and trans_id is not null and created_at < now() - interval '10 minutes' and created_at > now() - interval '3 days'")
        .fetch_all(super::act_db(st)).await.unwrap_or_default();
    let mut n = 0;
    for t in ts {
        if settle(st, &t).await.is_ok() {
            n += 1;
        }
    }
    n
}
