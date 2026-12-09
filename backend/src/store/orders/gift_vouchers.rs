//! Dárkový poukaz pro zákazníka (vlastní routy projektu, `backend/src/api/store/gift-*`):
//!
//! | Routa | TS |
//! |---|---|
//! | `GET /store/gift-vouchers/:id?token=` | stránka poukazu `/poukaz/:id` (+ rychlé potvrzení platby u ComGate) |
//! | `GET /store/gift-vouchers/:id/pdf?token=[&format=print]` | odkaz na PDF poukazu (shrnutí / list k tisku) |
//! | `GET /store/gift-voucher-codes/:code` | je zadaný kód poukaz? (pole slevového kódu v košíku) |
//!
//! Bez platného tokenu 404, ať se nedá zjistit, jestli id existuje.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use serde_json::{json, Map, Value};

use super::access::single_param;
use crate::{
    checkout::vouchers,
    db::{num_json, row_json},
    jobs::payments,
    provoz::{customer_email::to_number, Ctx},
    store::catalog::query_pairs,
    AppState,
};

type Obj = Map<String, Value>;

const ALPHABET: &str = "ABCDEFGHJKMNPQRTUVWXYZ2346789";

fn ctx(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

fn message(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

fn s<'a>(v: &'a Obj, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

/// `verifyGiftVoucherToken` — HMAC `gift-voucher:<id>`, porovnání v konstantním čase.
fn token_ok(c: &Ctx, id: &str, raw: &[(String, String)]) -> bool {
    let wanted = crate::checkout::confirmation::hmac32(c, &format!("gift-voucher:{id}"));
    single_param(raw, "token").is_some_and(|t| t.len() == wanted.len() && t.bytes().zip(wanted.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0)
}

async fn load(state: &AppState, id: &str) -> Result<Option<Obj>, sqlx::Error> {
    Ok(sqlx::query("select * from gift_voucher where id = $1 and deleted_at is null").bind(id).fetch_optional(&state.db).await?.as_ref().map(row_json))
}

/// `VOUCHER_STATE_LABEL`.
fn state_label(st: &str) -> &'static str {
    match st {
        "pending_payment" => "Čeká na platbu",
        "active" => "Platný",
        "used" => "Vyčerpaný",
        "expired" => "Propadlý",
        "cancelled" => "Zrušený",
        _ => "Peníze vráceny",
    }
}

/// `serializePublicVoucher` — bez interní poznámky a kontaktu kupujícího; kód až po zaplacení.
fn public_voucher(v: &Obj) -> Value {
    let g = |k: &str| v.get(k).cloned().unwrap_or(Value::Null);
    let st = vouchers::voucher_state(v, Utc::now());
    let paid = s(v, "payment_status") == Some("paid");
    json!({
        "id": g("id"),
        "code": if paid { g("code") } else { Value::Null },
        "kind": g("kind"),
        "initial_value": num_json(to_number(v.get("initial_value"))),
        "balance": num_json(to_number(v.get(if paid { "balance" } else { "initial_value" }))),
        "currency_code": g("currency_code"),
        "valid_until": g("valid_until"),
        "recipient_name": g("recipient_name"),
        "dedication": g("dedication"),
        "buyer_name": g("buyer_name"),
        "payment_method": g("payment_method"),
        "payment_status": g("payment_status"),
        "can_pay_online": !paid && s(v, "status") != Some("cancelled") && s(v, "payment_method") == Some("comgate"),
        "state": st,
        "state_label": state_label(st),
        "valid_until_label": vouchers::voucher_date(v.get("valid_until"), "cs"),
    })
}

/// `captureIfPaid` — nezaplacený poukaz s platbou se hned zeptá ComGate a zaplacenou
/// platbu zachytí (táž cesta jako oznámení / dohledový job). Nejvýš jednou za 2 s na poukaz.
/// Bez `ENGINE_WRITE` se nezapisuje (zachytí to pak dohled).
async fn capture_if_paid(state: &AppState, c: &Ctx, v: &Obj) -> anyhow::Result<()> {
    if !state.cfg.writes || s(v, "payment_status") != Some("pending") || s(v, "payment_method") != Some("comgate") {
        return Ok(());
    }
    let Some(sid) = s(v, "payment_session_id").filter(|x| !x.is_empty()) else { return Ok(()) };
    let id = s(v, "id").unwrap_or_default().to_string();
    {
        static LAST: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
        let mut last = LAST.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
        if last.get(&id).is_some_and(|t| t.elapsed() < Duration::from_millis(2000)) {
            return Ok(());
        }
        last.insert(id, Instant::now());
        if last.len() > 500 {
            last.clear();
        }
    }
    let session: Option<(String, Option<Value>)> =
        sqlx::query_as("select provider_id, data from payment_session where id = $1 and deleted_at is null").bind(sid).fetch_optional(&c.db).await?;
    let Some((provider, data)) = session else { return Ok(()) };
    let data = data.unwrap_or(Value::Null);
    let (status, _) = payments::comgate_status(c, &provider, &data).await?;
    let status = status.to_lowercase();
    if status != "captured" && status != "authorized" {
        return Ok(());
    }
    payments::capture_via_verified_notification(c, &data).await
}

/// `GET /store/gift-vouchers/:id?token=`.
pub async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let c = ctx(&state);
    if !token_ok(&c, &id, &raw) {
        return message(StatusCode::NOT_FOUND, "Poukaz nebyl nalezen.");
    }
    let v = match load(&state, &id).await {
        Ok(Some(v)) => v,
        Ok(None) => return message(StatusCode::NOT_FOUND, "Poukaz nebyl nalezen."),
        Err(e) => return crate::error::ApiError::Db(e).into_response(),
    };
    if let Err(e) = capture_if_paid(&state, &c, &v).await {
        tracing::debug!("[poukazy] rychlé potvrzení platby poukazu {id}: {e}");
    }
    // TS odpovídá poukazem načteným PŘED zachycením („zaplaceno" uvidí další dotaz).
    Json(json!({ "gift_voucher": public_voucher(&v) })).into_response()
}

/// `GET /store/gift-vouchers/:id/pdf?token=` — adresa PDF v úložišti (ne soubor).
pub async fn pdf(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let c = ctx(&state);
    if !token_ok(&c, &id, &raw) {
        return message(StatusCode::NOT_FOUND, "Poukaz nebyl nalezen.");
    }
    let v = match load(&state, &id).await {
        Ok(Some(v)) => v,
        Ok(None) => return message(StatusCode::NOT_FOUND, "Poukaz nebyl nalezen."),
        Err(e) => return crate::error::ApiError::Db(e).into_response(),
    };
    if s(&v, "payment_status") != Some("paid") || s(&v, "status") == Some("cancelled") {
        return message(StatusCode::CONFLICT, "Poukaz zatím není platný — vystavíme ho po zaplacení.");
    }
    // `req.query.format === "print"` (jen jedna hodnota; pole není řetězec).
    let print = single_param(&raw, "format") == Some("print");
    match vouchers::customer_pdf(&c, &v, print).await {
        Ok(a) => Json(json!({ "url": a.url, "filename": a.filename })).into_response(),
        Err(e) => {
            tracing::error!("[poukazy] PDF poukazu {} pro zákazníka selhalo: {e}", s(&v, "code").unwrap_or_default());
            message(StatusCode::BAD_GATEWAY, "Poukaz se teď nepodařilo vystavit. Zkuste to prosím za chvíli.")
        }
    }
}

/// `normalizeVoucherCode` — velká písmena, jen A–Z a 0–9.
fn normalize_code(raw: &str) -> String {
    raw.to_uppercase().chars().filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).collect()
}

/// `looksLikeVoucherCode` — 8 znaků z abecedy poukazů.
fn looks_like_code(raw: &str) -> bool {
    let code = normalize_code(raw);
    code.chars().count() == 8 && code.chars().all(|c| ALPHABET.contains(c))
}

/// `GET /store/gift-voucher-codes/:code`.
pub async fn by_code(State(state): State<Arc<AppState>>, Path(raw): Path<String>) -> Response {
    if !looks_like_code(&raw) {
        return Json(json!({ "is_voucher": false })).into_response();
    }
    let code = normalize_code(&raw);
    let row = sqlx::query("select * from gift_voucher where code = $1 and deleted_at is null limit 1").bind(&code).fetch_optional(&state.db).await;
    let v = match row {
        Ok(Some(r)) => row_json(&r),
        Ok(None) => return Json(json!({ "is_voucher": false })).into_response(),
        Err(e) => return crate::error::ApiError::Db(e).into_response(),
    };
    let st = vouchers::voucher_state(&v, Utc::now());
    Json(json!({
        "is_voucher": true,
        "code": code,
        "state": st,
        "balance": if st == "active" { num_json(to_number(v.get("balance"))) } else { json!(0) },
        "valid_until_label": vouchers::voucher_date(v.get("valid_until"), "cs"),
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voucher_code_shape() {
        assert!(looks_like_code("7hq4 m2xp"));
        assert_eq!(normalize_code("7hq4-m2xp"), "7HQ4M2XP");
        assert!(!looks_like_code("SLEVA10"));
        assert!(!looks_like_code("OOOOIIII"));
    }
}
