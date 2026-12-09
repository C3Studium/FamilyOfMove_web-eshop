//! Dárkové poukazy v adminu (`api/admin/gift-vouchers/**`, modul `gift-voucher`):
//!
//! - `POST /admin/gift-vouchers` — ruční vystavení (hotově / převodem; zaplacený elektronický
//!   odejde e-mailem s PDF z obchodu), zaplacený dostane slevový kód (`syncVoucherPromotion`),
//! - `POST /admin/gift-vouchers/:id` — úprava údajů (jméno, e-maily, věnování, platnost…),
//! - `POST /admin/gift-vouchers/:id/actions` — zaplaceno / nezaplaceno, poslat e-mailem,
//!   uplatnit / vrátit uplatnění, vrátit peníze (hotově / převodem), zrušit / obnovit.
//!
//! Platba online (díl 7): `payment: "comgate"` a akce `payment_link` založí kolekci poukazu a relaci
//! ComGate (`ensureGiftVoucherPaymentLink`), vrácení zaplaceného online jde přes modul plateb.
//! Tělo, které neprojde validátorem, → 400 `invalid_data` s krátkou hláškou.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use chrono::Utc;
use serde_json::{json, Map, Value};

use super::{products::raw, wdb, Raw};
use crate::{
    admin::project::{serialize_voucher, voucher_state},
    checkout::vouchers as gv,
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    provoz::Ctx,
    AppState,
};

type Obj = Map<String, Value>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/gift-vouchers", post(create))
        .route("/admin/gift-vouchers/{id}", post(update))
        .route("/admin/gift-vouchers/{id}/actions", post(action))
        .route("/admin/gift-vouchers/{id}/pdf", axum::routing::get(pdf))
}

fn ctx(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

fn bad(m: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "message": m }))).into_response()
}

/// Neplatné tělo → 400 `invalid_data` (krátká hláška).
fn invalid(m: &str) -> Response {
    ApiError::Invalid(m.into()).into_response()
}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "message": "Poukaz nebyl nalezen." }))).into_response()
}

/// `z.string().email()` (zod 3).
fn is_email(s: &str) -> bool {
    // Regex crate neumí lookahead: `(?!\.)` a `(?!.*\.\.)` zvlášť.
    !s.starts_with('.')
        && !s.contains("..")
        && regex::Regex::new(r"(?i)^([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$").map(|r| r.is_match(s)).unwrap_or(false)
}

/// `optionalText(max)` — text (ořezaný) nebo `null`; `Err` = neplatné (→ Medusa).
fn opt_text(b: &Obj, k: &str, max: usize) -> Result<Option<String>, ()> {
    match b.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.encode_utf16().count() > max {
                return Err(());
            }
            Ok((!t.is_empty()).then(|| t.to_string()))
        }
        _ => Err(()),
    }
}

fn opt_email(b: &Obj, k: &str) -> Result<Option<String>, ()> {
    let v = opt_text(b, k, 320)?;
    match &v {
        Some(e) if !is_email(e) => Err(()),
        _ => Ok(v),
    }
}

fn date_str(v: Option<&Value>) -> Result<Option<String>, ()> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$").map(|r| r.is_match(s)).unwrap_or(false) => Ok(Some(s.clone())),
        _ => Err(()),
    }
}

/// Poukaz + jeho uplatnění (`listGiftVouchers({id}, {relations: ["redemptions"]})`).
pub(crate) async fn load(pool: &sqlx::PgPool, id: &str) -> ApiResult<Option<(Obj, Vec<Obj>)>> {
    let Some(v) = sqlx::query("select * from gift_voucher where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? else { return Ok(None) };
    let reds = sqlx::query("select * from gift_voucher_redemption where voucher_id = $1 and deleted_at is null order by id").bind(id).fetch_all(pool).await?.iter().map(row_json).collect();
    Ok(Some((row_json(&v), reds)))
}

async fn serialized(state: &AppState, id: &str) -> ApiResult<Value> {
    let (v, reds) = load(&state.db, id).await?.ok_or_else(|| ApiError::NotFound("Poukaz nebyl nalezen.".into()))?;
    Ok(serialize_voucher(state, &v, &reds, Utc::now()))
}

async fn set(pool: &sqlx::PgPool, id: &str, ch: Obj) -> ApiResult<()> {
    let mut tx = pool.begin().await?;
    if let Some(cur) = wdb::get(&mut tx, "gift_voucher", id).await? {
        wdb::update(&mut tx, "gift_voucher", &cur, &ch).await?;
    }
    tx.commit().await?;
    Ok(())
}

// ── POST /admin/gift-vouchers ───────────────────────────────────────────────────

async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let Ok(p) = parse_create(&b) else { return invalid("Neplatné údaje poukazu.") };
    let r: ApiResult<Result<Value, &'static str>> = async {
        let ctx = ctx(&state);
        let valid_until = match &p.valid_until {
            Some(d) => {
                let u = gv::prague_end_of_day_str(d).ok_or_else(|| ApiError::Invalid("Neplatné datum.".into()))?;
                if u < Utc::now() {
                    return Ok(Err("Datum platnosti musí být v budoucnu."));
                }
                u
            }
            None => {
                let facts = crate::checkout::legal::live_facts(&ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
                gv::default_valid_until(Utc::now(), gv::months_from_validity_text(facts.get("voucher.validity").and_then(Value::as_str)))
            }
        };
        let paid = p.payment != "comgate" && p.paid;
        let mut id = String::new();
        for _ in 0..5 {
            let code = gv::generate_code();
            let taken: bool = sqlx::query_scalar("select exists(select 1 from gift_voucher where code = $1 and deleted_at is null)").bind(&code).fetch_one(&state.db).await?;
            if taken {
                continue;
            }
            id = ids::entity_id("gv");
            let mut row = Obj::new();
            row.insert("id".into(), json!(id));
            row.insert("code".into(), json!(code));
            row.insert("kind".into(), json!(p.kind));
            row.insert("initial_value".into(), json!(p.value));
            row.insert("balance".into(), json!(p.value));
            row.insert("currency_code".into(), json!("czk"));
            row.insert("valid_until".into(), json!(crate::db::iso(valid_until)));
            for (k, v) in [("recipient_name", &p.recipient_name), ("recipient_email", &p.recipient_email), ("dedication", &p.dedication), ("buyer_email", &p.buyer_email), ("buyer_phone", &p.buyer_phone), ("note", &p.note)] {
                row.insert(k.into(), json!(v));
            }
            row.insert("buyer_name".into(), json!(p.buyer_name));
            row.insert("payment_method".into(), json!(p.payment));
            row.insert("payment_status".into(), json!(if paid { "paid" } else { "pending" }));
            row.insert("paid_at".into(), json!(paid.then(|| crate::db::iso(Utc::now()))));
            row.insert("order_id".into(), Value::Null);
            row.insert("order_line_item_id".into(), Value::Null);
            row.insert("status".into(), json!("active"));
            let mut tx = state.db.begin().await?;
            wdb::insert(&mut tx, "gift_voucher", &row).await?;
            tx.commit().await?;
            break;
        }
        if id.is_empty() {
            return Err(ApiError::Other(anyhow::anyhow!("Nepodařilo se vygenerovat jedinečný kód poukazu.")));
        }
        let mut out = Obj::new();
        if p.payment == "comgate" {
            let (v, _) = load(&state.db, &id).await?.ok_or_else(|| ApiError::NotFound(String::new()))?;
            match ensure_payment_link(&state, &ctx, &v).await {
                Ok(url) => {
                    out.insert("payment_url".into(), json!(url));
                    if p.send {
                        let (fresh, _) = load(&state.db, &id).await?.ok_or_else(|| ApiError::NotFound(String::new()))?;
                        if send_payment_email(&ctx, &fresh, &url).await {
                            out.insert("email".into(), json!(format!("Platební odkaz odešel na {}.", fresh.get("buyer_email").and_then(Value::as_str).unwrap_or(""))));
                        } else {
                            out.insert("warning".into(), json!("Platební odkaz se nepodařilo poslat e-mailem — zkopírujte ho a pošlete ručně."));
                        }
                    }
                }
                Err(LinkError::Invalid(m)) => {
                    out.insert("warning".into(), json!(m));
                }
                Err(LinkError::Other(e)) => {
                    tracing::error!("[poukazy] Platební odkaz se nepodařilo založit: {e}");
                    out.insert("warning".into(), json!("Poukaz je vystavený, ale platební odkaz se teď nepodařilo založit. Zkuste ho vytvořit znovu v detailu poukazu."));
                }
            }
        } else if paid && p.kind == "electronic" && p.send {
            let (v, _) = load(&state.db, &id).await?.ok_or_else(|| ApiError::NotFound(String::new()))?;
            match gv::send_email(&ctx, &v, None, true).await {
                Ok((true, Some(to))) => {
                    out.insert("email".into(), json!(format!("Poukaz odešel na {to}.")));
                }
                _ => {
                    out.insert("warning".into(), json!("Poukaz je vystavený, ale e-mail se nepodařilo poslat — zkuste „Poslat e-mailem“ v detailu."));
                }
            }
        }
        if paid {
            gv::sync_voucher_promotion_safe(&ctx, &id).await;
        }
        out.insert("gift_voucher".into(), serialized(&state, &id).await?);
        Ok(Ok(Value::Object(out)))
    }
    .await;
    match r {
        Ok(Ok(v)) => (StatusCode::CREATED, Json(v)).into_response(),
        Ok(Err(m)) => bad(m),
        Err(e) => e.into_response(),
    }
}

struct Create {
    kind: String,
    value: i64,
    valid_until: Option<String>,
    recipient_name: Option<String>,
    recipient_email: Option<String>,
    dedication: Option<String>,
    buyer_name: String,
    buyer_email: Option<String>,
    buyer_phone: Option<String>,
    note: Option<String>,
    payment: String,
    paid: bool,
    send: bool,
}

fn parse_create(b: &Obj) -> Result<Create, ()> {
    let kind = b.get("kind").and_then(Value::as_str).filter(|k| ["physical", "electronic"].contains(k)).ok_or(())?.to_string();
    // `z.coerce.number().int().min(100).max(50000)`
    let value = match b.get("value") {
        Some(Value::Number(n)) => n.as_f64().ok_or(())?,
        Some(Value::String(s)) if !s.trim().is_empty() => s.trim().parse::<f64>().map_err(|_| ())?,
        _ => return Err(()),
    };
    if value.fract() != 0.0 || !(100.0..=50000.0).contains(&value) {
        return Err(());
    }
    let buyer_name = b.get("buyer_name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && s.encode_utf16().count() <= 200).ok_or(())?.to_string();
    let payment = b.get("payment").and_then(Value::as_str).filter(|k| ["cash", "transfer", "comgate"].contains(k)).ok_or(())?.to_string();
    let flag = |k: &str| match b.get(k) {
        None => Ok(true),
        Some(Value::Bool(x)) => Ok(*x),
        _ => Err(()),
    };
    let c = Create {
        kind,
        value: value as i64,
        valid_until: date_str(b.get("valid_until"))?,
        recipient_name: opt_text(b, "recipient_name", 200)?,
        recipient_email: opt_email(b, "recipient_email")?,
        dedication: opt_text(b, "dedication", 500)?,
        buyer_name,
        buyer_email: opt_email(b, "buyer_email")?,
        buyer_phone: opt_text(b, "buyer_phone", 40)?,
        note: opt_text(b, "note", 2000)?,
        payment,
        paid: flag("paid")?,
        send: flag("send")?,
    };
    if (c.payment == "comgate" && c.buyer_email.is_none()) || (c.kind == "electronic" && c.recipient_email.is_none() && c.buyer_email.is_none()) {
        return Err(());
    }
    Ok(c)
}

// ── POST /admin/gift-vouchers/:id ───────────────────────────────────────────────

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let Ok((mut ch, valid_until)) = parse_update(&b) else { return invalid("Neplatné údaje poukazu.") };
    let r: ApiResult<Result<Value, Response>> = async {
        let Some((v, _)) = load(&state.db, &id).await? else { return Ok(Err(not_found())) };
        if v.get("status").and_then(Value::as_str) == Some("cancelled") {
            return Ok(Err(bad("Zrušený poukaz nejde upravovat — nejdřív ho obnovte.")));
        }
        if let Some(d) = valid_until {
            let until = gv::prague_end_of_day_str(&d).ok_or_else(|| ApiError::Invalid("Neplatné datum.".into()))?;
            if until < Utc::now() {
                return Ok(Err(bad("Datum platnosti musí být v budoucnu.")));
            }
            ch.insert("valid_until".into(), json!(crate::db::iso(until)));
        }
        let after = |k: &str| ch.get(k).or(v.get(k)).filter(|x| !x.is_null() && x.as_str() != Some("")).is_some();
        let kind = ch.get("kind").or(v.get("kind")).and_then(Value::as_str);
        if kind == Some("electronic") && !after("recipient_email") && !after("buyer_email") {
            return Ok(Err(bad("Elektronický poukaz potřebuje e-mail obdarovaného nebo kupujícího.")));
        }
        set(&state.db, &id, ch).await?;
        gv::sync_voucher_promotion_safe(&ctx(&state), &id).await;
        Ok(Ok(json!({ "gift_voucher": serialized(&state, &id).await? })))
    }
    .await;
    match r {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(res)) => res,
        Err(e) => e.into_response(),
    }
}

fn parse_update(b: &Obj) -> Result<(Obj, Option<String>), ()> {
    let mut ch = Obj::new();
    // `nullableText(max)`: undefined = beze změny, prázdné = null.
    for (k, max) in [("recipient_name", 200), ("dedication", 500), ("buyer_phone", 40), ("note", 2000)] {
        if b.contains_key(k) {
            ch.insert(k.into(), json!(opt_text(b, k, max)?));
        }
    }
    for k in ["recipient_email", "buyer_email"] {
        if b.contains_key(k) {
            ch.insert(k.into(), json!(opt_email(b, k)?));
        }
    }
    if let Some(v) = b.get("buyer_name") {
        let t = v.as_str().ok_or(())?.trim();
        if t.is_empty() || t.encode_utf16().count() > 200 {
            return Err(());
        }
        ch.insert("buyer_name".into(), json!(t));
    }
    if let Some(v) = b.get("kind") {
        ch.insert("kind".into(), json!(v.as_str().filter(|k| ["physical", "electronic"].contains(k)).ok_or(())?));
    }
    let valid_until = match b.get("valid_until") {
        None => None,
        Some(Value::Null) => return Err(()),
        v => date_str(v)?,
    };
    Ok((ch, valid_until))
}

// ── POST /admin/gift-vouchers/:id/actions ───────────────────────────────────────

fn czk_cs(n: f64) -> String {
    // `Number(x).toLocaleString("cs-CZ")` celých korun (NBSP po tisících).
    gv::czk(n, "cs").trim_end_matches(" Kč").to_string()
}

async fn action(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let kind = b.get("action").and_then(Value::as_str).unwrap_or_default().to_string();
    if !["mark_paid", "mark_unpaid", "payment_link", "send", "redeem", "reverse", "refund", "cancel", "restore"].contains(&kind.as_str()) || !action_valid(&kind, &b) {
        return invalid("Neplatná akce poukazu nebo její údaje.");
    }
    let pool = state.db.clone();
    let loaded = match load(&pool, &id).await {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let Some((v, reds)) = loaded else { return not_found() };
    let ctx = ctx(&state);
    let st = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let is_null = |k: &str| v.get(k).is_none_or(Value::is_null);
    let live_reds = reds.iter().any(|r| r.get("reversed_at").is_none_or(Value::is_null));
    let mut extra = Obj::new();
    let r: ApiResult<Option<Response>> = async {
        match kind.as_str() {
            "mark_paid" => {
                if st("payment_status").as_deref() == Some("paid") {
                    return Ok(Some(bad("Poukaz je už zaplacený.")));
                }
                if st("status").as_deref() == Some("cancelled") {
                    return Ok(Some(bad("Poukaz je zrušený — nejdřív ho obnovte.")));
                }
                let mut ch = Obj::new();
                ch.insert("payment_status".into(), json!("paid"));
                ch.insert("paid_at".into(), json!(crate::db::iso(Utc::now())));
                ch.insert("payment_method".into(), b["method"].clone());
                set(&pool, &id, ch).await?;
                if st("kind").as_deref() == Some("electronic") && b.get("send") != Some(&Value::Bool(false)) {
                    // Medusa posílá s poukazem z doby před zápisem (`{...voucher, payment_status: "paid"}`).
                    let mut vv = v.clone();
                    vv.insert("payment_status".into(), json!("paid"));
                    match gv::send_email(&ctx, &vv, None, true).await {
                        Ok((true, Some(to))) => {
                            extra.insert("email".into(), json!(format!("Poukaz odešel na {to}.")));
                        }
                        _ => {
                            extra.insert("warning".into(), json!("Zaplaceno, ale e-mail s poukazem se nepodařilo poslat."));
                        }
                    }
                }
            }
            "mark_unpaid" => {
                if !is_null("refunded_at") {
                    return Ok(Some(bad("Za poukaz už se vrátily peníze — platbu nejde vzít zpět.")));
                }
                if live_reds {
                    return Ok(Some(bad("Poukaz už byl uplatněný — platbu nejde vzít zpět.")));
                }
                if st("payment_method").as_deref() == Some("comgate") && st("payment_status").as_deref() == Some("paid") {
                    return Ok(Some(bad("Online platbu zapsala brána ComGate — vrátit ji jde jen v ComGate.")));
                }
                let mut ch = Obj::new();
                ch.insert("payment_status".into(), json!("pending"));
                ch.insert("paid_at".into(), Value::Null);
                set(&pool, &id, ch).await?;
            }
            "payment_link" => {
                let mut vv = v.clone();
                vv.insert("payment_method".into(), json!("comgate"));
                let url = match ensure_payment_link(&state, &ctx, &vv).await {
                    Ok(u) => u,
                    Err(LinkError::Invalid(m)) => return Ok(Some(bad(m))),
                    Err(LinkError::Other(e)) => {
                        tracing::error!("[poukazy] Akce payment_link u {} selhala: {e}", st("code").unwrap_or_default());
                        return Ok(Some((StatusCode::BAD_GATEWAY, Json(json!({ "message": "Akce se teď nepodařila. Zkuste to prosím za chvíli." }))).into_response()));
                    }
                };
                if st("payment_method").as_deref() != Some("comgate") {
                    let mut ch = Obj::new();
                    ch.insert("payment_method".into(), json!("comgate"));
                    set(&pool, &id, ch).await?;
                }
                extra.insert("payment_url".into(), json!(url));
                if b.get("send") == Some(&Value::Bool(true)) {
                    let (fresh, _) = load(&pool, &id).await?.ok_or_else(|| ApiError::NotFound(String::new()))?;
                    let buyer = fresh.get("buyer_email").and_then(Value::as_str).filter(|e| !e.is_empty()).map(str::to_string);
                    if send_payment_email(&ctx, &fresh, &url).await {
                        extra.insert("email".into(), json!(format!("Platební odkaz odešel na {}.", buyer.unwrap_or_default())));
                    } else {
                        extra.insert("warning".into(), json!(if buyer.is_some() { "E-mail se nepodařilo poslat." } else { "Kupující nemá e-mail — odkaz zkopírujte a pošlete ručně." }));
                    }
                }
            }
            "send" => {
                if st("payment_status").as_deref() != Some("paid") {
                    return Ok(Some(bad("Nezaplacený poukaz se neposílá — nejdřív zapište platbu, nebo pošlete platební odkaz.")));
                }
                if st("status").as_deref() == Some("cancelled") {
                    return Ok(Some(bad("Zrušený poukaz se neposílá.")));
                }
                let to = b.get("to").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
                let (sent, to) = gv::send_email(&ctx, &v, to.as_deref(), true).await.unwrap_or((false, None));
                if !sent {
                    return Ok(Some(bad(if to.is_some() { "E-mail se nepodařilo poslat." } else { "Poukaz nemá žádný e-mail — zadejte adresu." })));
                }
                extra.insert("email".into(), json!(format!("Poukaz odešel na {}.", to.unwrap_or_default())));
            }
            "redeem" => {
                let amount = coerce_int(b.get("amount")).unwrap_or(0) as f64;
                let state_now = voucher_state(&v, Utc::now());
                let msg = match state_now {
                    "refunded" => Some("Za poukaz už se vrátily peníze — uplatnit ho nejde.".to_string()),
                    "cancelled" => Some("Poukaz je zrušený.".to_string()),
                    "pending_payment" => Some("Poukaz ještě není zaplacený.".to_string()),
                    "expired" => Some("Poukazu skončila platnost.".to_string()),
                    _ => None,
                };
                let balance = crate::provoz::customer_email::to_number(v.get("balance"));
                let msg = msg.or_else(|| (amount > balance).then(|| format!("Na poukazu zbývá jen {} Kč.", czk_cs(balance))));
                if let Some(m) = msg {
                    return Ok(Some(bad(&m)));
                }
                let mut tx = pool.begin().await?;
                let cur = wdb::get(&mut tx, "gift_voucher", &id).await?.unwrap_or_default();
                let mut ch = Obj::new();
                ch.insert("balance".into(), crate::db::num_json(balance - amount));
                wdb::update(&mut tx, "gift_voucher", &cur, &ch).await?;
                let mut row = Obj::new();
                row.insert("id".into(), json!(ids::entity_id("gvr")));
                row.insert("voucher_id".into(), json!(id));
                row.insert("amount".into(), crate::db::num_json(amount));
                row.insert("order_id".into(), json!(text_or_null(b.get("order_id"))));
                row.insert("note".into(), json!(text_or_null(b.get("note"))));
                wdb::insert(&mut tx, "gift_voucher_redemption", &row).await?;
                tx.commit().await?;
            }
            "reverse" => {
                let rid = b.get("redemption_id").and_then(Value::as_str).unwrap_or_default();
                let Some(red) = reds.iter().find(|r| r.get("id").and_then(Value::as_str) == Some(rid)) else {
                    return Ok(Some((StatusCode::NOT_FOUND, Json(json!({ "message": "Uplatnění k tomuto poukazu nepatří." }))).into_response()));
                };
                if !red.get("reversed_at").is_none_or(Value::is_null) {
                    return Ok(Some(bad("Toto uplatnění už bylo vrácené.")));
                }
                let mut tx = pool.begin().await?;
                let cur = wdb::get(&mut tx, "gift_voucher", &id).await?.unwrap_or_default();
                let balance = crate::provoz::customer_email::to_number(cur.get("balance")) + crate::provoz::customer_email::to_number(red.get("amount"));
                let mut ch = Obj::new();
                ch.insert("balance".into(), crate::db::num_json(balance));
                wdb::update(&mut tx, "gift_voucher", &cur, &ch).await?;
                let mut rc = Obj::new();
                rc.insert("reversed_at".into(), json!(crate::db::iso(Utc::now())));
                rc.insert("reverse_note".into(), json!(text_or_null(b.get("note"))));
                wdb::update(&mut tx, "gift_voucher_redemption", red, &rc).await?;
                tx.commit().await?;
            }
            "refund" => {
                if !is_null("refunded_at") {
                    return Ok(Some(bad("Peníze za tenhle poukaz už vrácené jsou.")));
                }
                if !is_null("order_line_item_id") {
                    return Ok(Some(bad("Poukaz je koupený v objednávce z obchodu — peníze vraťte u objednávky (Reklamace a vrácení). Poukaz se tím zneplatní sám.")));
                }
                if st("payment_status").as_deref() != Some("paid") {
                    return Ok(Some(bad("Poukaz není zaplacený — není co vracet. Stačí ho zrušit.")));
                }
                if live_reds {
                    return Ok(Some(bad("Poukaz už byl uplatněný — od jeho koupě odstoupit nejde (OP čl. XI). Pokud přesto vracíte peníze, nejdřív vraťte uplatnění.")));
                }
                let mut how = if st("payment_method").as_deref() == Some("cash") { "hotově" } else { "převodem" };
                if st("payment_method").as_deref() == Some("comgate") {
                    // Peníze zpět stejnou cestou: zachycená platba v kolekci poukazu → vratka přes
                    // modul plateb napřímo (poukaz nemá objednávku, jako kurzy).
                    let pc = st("payment_collection_id").unwrap_or_default();
                    let pay = sqlx::query("select * from payment where payment_collection_id = $1 and deleted_at is null and captured_at is not null and canceled_at is null order by id limit 1")
                        .bind(&pc)
                        .fetch_optional(&pool)
                        .await?
                        .map(|r| row_json(&r));
                    let Some(pay) = pay else {
                        return Ok(Some(bad("Online platbu k poukazu se nepodařilo dohledat — vraťte peníze ručně v ComGate a pak to zapište znovu.")));
                    };
                    let value = crate::provoz::customer_email::to_number(v.get("initial_value"));
                    let note = format!("Vrácení dárkového poukazu {}", st("code").unwrap_or_default());
                    match crate::checkout::refunds::module_refund(&ctx, &pay, crate::cart::bn::Bn::from_f64(value), None, Some(note), None).await {
                        Ok(_) => {}
                        Err(ApiError::Invalid(m)) | Err(ApiError::NotAllowed(m)) | Err(ApiError::NotFound(m)) => return Ok(Some(bad(&m))),
                        Err(e) => {
                            tracing::error!("[poukazy] Akce refund u {} selhala: {e}", st("code").unwrap_or_default());
                            return Ok(Some((StatusCode::BAD_GATEWAY, Json(json!({ "message": "Akce se teď nepodařila. Zkuste to prosím za chvíli." }))).into_response()));
                        }
                    }
                    how = "přes ComGate na kartu / účet, ze kterého se platilo";
                    extra.insert("email".into(), json!(format!("Peníze {} Kč se vracejí přes ComGate.", crate::body::js_string(&crate::db::num_json(value)))));
                }
                let note = [Some(format!("Peníze vráceny {how}")), text_or_null(b.get("note"))].into_iter().flatten().collect::<Vec<_>>().join(" — ");
                // `markVoucherRefunded` (uplatnění tu žádné není → bez zprávy majitelce).
                let now = crate::db::iso(Utc::now());
                let mut ch = Obj::new();
                ch.insert("status".into(), json!("cancelled"));
                ch.insert("cancelled_at".into(), if is_null("cancelled_at") { json!(now) } else { v["cancelled_at"].clone() });
                ch.insert("refunded_at".into(), json!(now));
                ch.insert("refund_note".into(), json!(note));
                set(&pool, &id, ch).await?;
                gv::sync_voucher_promotion_safe(&ctx, &id).await;
            }
            "cancel" => {
                let mut ch = Obj::new();
                ch.insert("status".into(), json!("cancelled"));
                ch.insert("cancelled_at".into(), json!(crate::db::iso(Utc::now())));
                set(&pool, &id, ch).await?;
            }
            "restore" => {
                if !is_null("refunded_at") {
                    return Ok(Some(bad("Za poukaz se vrátily peníze — obnovit ho nejde, jinak by šel použít podruhé.")));
                }
                let mut ch = Obj::new();
                ch.insert("status".into(), json!("active"));
                ch.insert("cancelled_at".into(), Value::Null);
                set(&pool, &id, ch).await?;
            }
            _ => {}
        }
        Ok(None)
    }
    .await;
    match r {
        Ok(Some(res)) => return res,
        Ok(None) => {}
        Err(e) => return e.into_response(),
    }
    gv::sync_voucher_promotion_safe(&ctx, &id).await;
    match serialized(&state, &id).await {
        Ok(v) => {
            let mut out = extra;
            out.insert("gift_voucher".into(), v);
            Json(Value::Object(out)).into_response()
        }
        Err(e) => e.into_response(),
    }
}

/// `z.string().trim().max(n).optional().nullable()` → text nebo `null` (prázdný = `null` v modulu).
fn text_or_null(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

/// `z.coerce.number().int().positive()`.
fn coerce_int(v: Option<&Value>) -> Option<i64> {
    let f = match v? {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) if !s.trim().is_empty() => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    (f.fract() == 0.0 && f > 0.0).then_some(f as i64)
}

/// Tělo akce přesně podle `ActionSchema` (jinak rozhodne Medusa i s hláškou).
fn action_valid(kind: &str, b: &Obj) -> bool {
    let str_max = |k: &str, max: usize| match b.get(k) {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().encode_utf16().count() <= max,
        _ => false,
    };
    match kind {
        "mark_paid" => matches!(b.get("method").and_then(Value::as_str), Some("cash" | "transfer")) && matches!(b.get("send"), None | Some(Value::Bool(_))),
        "send" => match b.get("to") {
            None => true,
            Some(Value::String(s)) => s.is_empty() || (s.trim().encode_utf16().count() <= 320 && is_email(s.trim())),
            _ => false,
        },
        "redeem" => coerce_int(b.get("amount")).is_some() && str_max("order_id", 100) && str_max("note", 500),
        "reverse" => b.get("redemption_id").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) && str_max("note", 500),
        "refund" => str_max("note", 500),
        "payment_link" => matches!(b.get("send"), None | Some(Value::Bool(_))),
        _ => true,
    }
}

// ── platba online (ComGate, admin díl 7) ─────────────────────────────────────────

/// Chyba platebního odkazu: `Invalid` = `MedusaError.INVALID_DATA` (hláška se ukáže),
/// `Other` = cokoli jiného (502 / obecné varování).
pub(crate) enum LinkError {
    Invalid(&'static str),
    Other(String),
}

impl From<ApiError> for LinkError {
    fn from(e: ApiError) -> Self {
        LinkError::Other(e.to_string())
    }
}

/// `giftVoucherPath(id, výsledek)` — relativní návratová adresa ComGate.
fn voucher_path(ctx: &Ctx, cfg: &crate::config::Config, id: &str, outcome: &str) -> String {
    let token = crate::checkout::confirmation::hmac32(ctx, &format!("gift-voucher:{id}"));
    format!("/{}/poukaz/{id}?token={token}&vysledek={outcome}", cfg.storefront_country)
}

/// `ensureGiftVoucherPaymentLink` — živý odkaz znovu, jinak kolekce poukazu (bez objednávky)
/// + relace ComGate; odkaz a relace se zapíší k poukazu.
pub(crate) async fn ensure_payment_link(state: &AppState, ctx: &Ctx, v: &Obj) -> Result<String, LinkError> {
    let s = |k: &str| v.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string);
    if s("payment_status").as_deref() == Some("paid") {
        return Err(LinkError::Invalid("Tento poukaz je už zaplacený."));
    }
    if s("status").as_deref() == Some("cancelled") {
        return Err(LinkError::Invalid("Tento poukaz je zrušený."));
    }
    let pool = &state.db;
    let id = s("id").unwrap_or_default();
    if let (Some(url), Some(sid)) = (s("payment_url"), s("payment_session_id")) {
        let sess = crate::checkout::payment::session(pool, &sid).await?;
        if let Some(sess) = sess {
            let data = sess.get("data").cloned().unwrap_or(Value::Null);
            let ps = data.get("provider_status").or_else(|| data.get("providerStatus")).filter(|x| !x.is_null()).map(crate::body::js_string).unwrap_or_default().to_uppercase();
            if sess.get("status").and_then(Value::as_str) != Some("canceled") && ps != "CANCELLED" {
                return Ok(url);
            }
        }
    }
    let amount = crate::provoz::customer_email::to_number(v.get("initial_value")).round();
    if !(amount > 0.0) {
        return Err(LinkError::Other("Poukaz nemá kladnou hodnotu — platbu nelze vytvořit.".into()));
    }
    let pc_id = match s("payment_collection_id") {
        Some(p) => {
            crate::checkout::payment::collection(pool, &p).await?.ok_or_else(|| LinkError::Other(format!("PaymentCollection with id: {p} was not found")))?;
            p
        }
        None => {
            let pc = ids::entity_id("pay_col");
            let mut row = Obj::new();
            row.insert("id".into(), json!(pc));
            row.insert("currency_code".into(), json!(s("currency_code").unwrap_or_else(|| "czk".into())));
            crate::checkout::dbx::money(&mut row, "amount", &crate::cart::bn::Bn::from_f64(amount));
            row.insert("status".into(), json!("not_paid"));
            row.insert("metadata".into(), json!({ "gift_voucher_id": id }));
            crate::checkout::dbx::insert(pool, "payment_collection", &row).await?;
            let mut ch = Obj::new();
            ch.insert("payment_collection_id".into(), json!(pc));
            set(pool, &id, ch).await?;
            pc
        }
    };
    let locale = gv::voucher_locale(ctx, v).await;
    let mut data = json!({ "method": "ALL" });
    if let Some(e) = s("buyer_email") {
        data["email"] = json!(e);
    }
    if let Some(p) = s("buyer_phone") {
        data["phone"] = json!(p);
    }
    data["full_name"] = v.get("buyer_name").cloned().unwrap_or(Value::Null);
    data["country_code"] = json!("CZ");
    data["label"] = json!("Darkovy poukaz");
    data["name"] = json!(format!("Dárkový poukaz {}", v.get("code").and_then(Value::as_str).unwrap_or("")));
    data["lang"] = json!(locale);
    data["category"] = json!("OTHER");
    data["delivery"] = json!(if s("kind").as_deref() == Some("electronic") { "ELECTRONIC_DELIVERY" } else { "HOME_DELIVERY" });
    for (k, o) in [("url_paid", "paid"), ("url_cancelled", "cancelled"), ("url_pending", "pending")] {
        data[k] = json!(voucher_path(ctx, &state.cfg, &id, o));
    }
    let session = crate::checkout::payment::create_session(ctx, &pc_id, "pp_comgate_comgate", Some(&data), None).await?;
    let d = session.get("data").cloned().unwrap_or(Value::Null);
    let url = ["redirectUrl", "redirect", "payment_url"]
        .iter()
        .find_map(|k| d.get(*k).and_then(Value::as_str).filter(|u| u.starts_with("https://")).map(str::to_string))
        .ok_or_else(|| LinkError::Other("ComGate nevrátil platební odkaz.".into()))?;
    let mut ch = Obj::new();
    ch.insert("payment_session_id".into(), session.get("id").cloned().unwrap_or(Value::Null));
    ch.insert("payment_url".into(), json!(url));
    set(pool, &id, ch).await?;
    Ok(url)
}

/// `sendGiftVoucherPaymentEmail` — odkaz k zaplacení kupujícímu.
async fn send_payment_email(ctx: &Ctx, v: &Obj, url: &str) -> bool {
    use crate::provoz::customer_email as ce;
    let to = v.get("buyer_email").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if to.is_empty() {
        return false;
    }
    let locale = gv::voucher_locale(ctx, v).await;
    let id = v.get("id").and_then(Value::as_str).unwrap_or("");
    let tail: String = {
        let u: Vec<u16> = url.encode_utf16().collect();
        String::from_utf16_lossy(&u[u.len().saturating_sub(24)..])
    };
    let opt = |k: &str| v.get(k).filter(|x| crate::admin::merchant_orders::truthy(Some(x))).cloned().unwrap_or(Value::Null);
    let kind = v.get("kind").cloned().unwrap_or(Value::Null);
    let mut data = Obj::new();
    data.insert("buyerName".into(), opt("buyer_name"));
    data.insert("value".into(), json!(gv::czk(crate::provoz::customer_email::to_number(v.get("initial_value")), locale)));
    data.insert("recipientName".into(), opt("recipient_name"));
    data.insert("kind".into(), kind.clone());
    data.insert("sendTo".into(), if kind == json!("electronic") { json!(gv::recipient_email(v)) } else { Value::Null });
    data.insert("validUntil".into(), json!(gv::voucher_date(v.get("valid_until"), locale)));
    data.insert("paymentUrl".into(), json!(url));
    data.insert("voucherUrl".into(), json!(gv::voucher_link(ctx, id)));
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "gift-voucher-payment".into(), to: Some(to), key: format!("gift-voucher:pay:{id}:{tail}"), data, order_id: None, locale: Some(locale) })
        .await
        .unwrap_or(false)
}

/// `GET /admin/gift-vouchers/:id/pdf[?format=print]` — poukaz načerstvo jako PDF v base64
/// (nové okno adminu nenese přihlášení, blob z base64 se otevře vždycky) + adresa v úložišti
/// (tatáž jako v e-mailu; když uložení selže, `url: null`). Vykreslení selže → 502.
async fn pdf(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    use base64::Engine;
    let print = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).any(|(k, v)| k == "format" && v == "print");
    let ctx = ctx(&state);
    let v = match gv::load(&ctx, &id).await {
        Ok(Some(v)) => v,
        Ok(None) => return not_found(),
        Err(e) => return ApiError::Other(e).into_response(),
    };
    match gv::admin_pdf(&ctx, &v, print).await {
        Ok((filename, bytes, url)) => Json(json!({
            "filename": filename,
            "pdf_base64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "url": url,
        }))
        .into_response(),
        Err(e) => {
            tracing::error!("[poukazy] PDF poukazu {} se nepodařilo vystavit: {e}", v.get("code").and_then(serde_json::Value::as_str).unwrap_or(""));
            (StatusCode::BAD_GATEWAY, Json(json!({ "message": "Poukaz se teď nepodařilo vystavit. Zkuste to prosím za chvíli." }))).into_response()
        }
    }
}
