//! Platební odkazy mimo pokladnu (vlastní routy projektu):
//!
//! | Routa | TS |
//! |---|---|
//! | `POST /store/gift-vouchers/:id/pay?token=` | „Zaplatit poukaz“ na stránce poukazu (`ensureGiftVoucherPaymentLink`) |
//! | `GET /store/made-to-order/payment-session/:sessionId` | id platební relace doplatku → objednávka (návrat z ComGate) |
//! | `GET /store/made-to-order/:orderId/pay-balance?token=` | „Doplatit“ z e-mailu → ComGate (`ensureBalancePaymentLink`) |
//! | `GET /made-to-order/:orderId/pay-balance?token=` | totéž bez publishable klíče (odkaz v e-mailu) |
//! | `GET /kurzy/rezervace/:id/zaplatit?token=` | „Zaplatit“ z e-mailu kurzu (`course_book::pay_from_email`) |

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use super::{access::single_param, course_book::redirect};
use crate::{
    admin::write::gift_vouchers as gv,
    provoz::{customer_email as ce, Ctx},
    store::catalog::query_pairs,
    AppState,
};

fn ctx(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

fn message(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

/// Porovnání tokenu v konstantním čase (`crypto.timingSafeEqual`).
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ── POST /store/gift-vouchers/:id/pay ───────────────────────────────────────────

/// `POST /store/gift-vouchers/:id/pay?token=` — idempotentní: živý odkaz se vrátí beze
/// změny, zrušená platba dostane nový.
pub async fn gift_voucher_pay(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let c = ctx(&state);
    let wanted = crate::checkout::confirmation::hmac32(&c, &format!("gift-voucher:{id}"));
    if !single_param(&raw, "token").is_some_and(|t| same(t, &wanted)) {
        return message(StatusCode::NOT_FOUND, "Poukaz nebyl nalezen.");
    }
    let voucher = match gv::load(&state.db, &id).await {
        Ok(Some((v, _))) => v,
        Ok(None) => return message(StatusCode::NOT_FOUND, "Poukaz nebyl nalezen."),
        Err(e) => return e.into_response(),
    };
    if voucher.get("payment_method").and_then(Value::as_str) != Some("comgate") {
        return message(StatusCode::BAD_REQUEST, "Tento poukaz se platí hotově nebo převodem — online platba k němu není.");
    }
    match gv::ensure_payment_link(&state, &c, &voucher).await {
        Ok(url) => Json(json!({ "payment_url": url })).into_response(),
        Err(gv::LinkError::Invalid(m)) => message(StatusCode::BAD_REQUEST, m),
        Err(gv::LinkError::Other(m)) => {
            tracing::error!("[poukazy] Platbu poukazu {id} se nepodařilo založit: {m}");
            message(StatusCode::BAD_GATEWAY, "Platbu se teď nepodařilo založit. Zkuste to prosím za chvíli.")
        }
    }
}

// ── GET /store/made-to-order/payment-session/:sessionId ─────────────────────────

/// Id platební relace → `{order_id, type}` žádosti o platbu zakázky (`null`, když není).
pub async fn payment_session(State(state): State<Arc<AppState>>, Path(session_id): Path<String>) -> Response {
    let row: Result<Option<(Option<String>, Option<String>)>, sqlx::Error> = sqlx::query_as(
        "select po.order_id, r.type from production_payment_request r
           left join production_order po on po.id = r.production_order_id and po.deleted_at is null
          where r.payment_session_id = $1 and r.deleted_at is null order by r.id limit 1",
    )
    .bind(&session_id)
    .fetch_optional(&state.db)
    .await;
    match row {
        Ok(r) => {
            let (order_id, kind) = r.unwrap_or((None, None));
            Json(json!({ "order_id": order_id, "type": kind })).into_response()
        }
        Err(e) => crate::error::ApiError::Db(e).into_response(),
    }
}

// ── GET (/store)/made-to-order/:orderId/pay-balance ─────────────────────────────

/// `bounce` — zpět do obchodu na objednávku s výsledkem v dotazu; bez adresy obchodu text.
fn bounce(c: &Ctx, status: &str, order_id: &str) -> Response {
    let base = ce::storefront_base(c);
    if base.is_empty() {
        let text = if status == "paid" { "Tato objednávka je již zaplacena. Děkujeme!" } else { "Platební odkaz se nepodařilo otevřít. Napište nám prosím." };
        return (StatusCode::OK, [(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")], text).into_response();
    }
    let url = if order_id.is_empty() { format!("{base}/account/orders?platba={status}") } else { format!("{base}/order/{order_id}/confirmed?platba={status}") };
    redirect(StatusCode::FOUND, &url)
}

/// „Doplatit“ z e-mailu: podepsaný token objednávky, zakázka (`production_order_id`, jinak
/// jediná / jediná dlužící), odkaz na doplatek (u ceny po domluvě `castka=zaloha` jen záloha)
/// a přesměrování rovnou na ComGate; chyby jako přesměrování do obchodu s důvodem.
pub async fn pay_balance(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let c = ctx(&state);
    let wanted = super::custom::sign_balance_token(&state, &order_id);
    if !single_param(&raw, "token").is_some_and(|t| same(t, &wanted)) {
        return bounce(&c, "neplatny-odkaz", &order_id);
    }
    let r: crate::error::ApiResult<Response> = async {
        let commissions: Vec<_> = super::custom::commissions_of(&state.db, &order_id).await?.into_iter().filter(|p| p.get("stage").and_then(Value::as_str) != Some("cancelled")).collect();
        if commissions.is_empty() {
            return Ok(bounce(&c, "neplatny-odkaz", &order_id));
        }
        // `commissionIdFromRequest` — opakovaný parametr je v Expressu pole → žádný.
        let requested = single_param(&raw, "production_order_id").map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let po = match requested {
            Some(id) => commissions.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(id.as_str())).cloned(),
            None if commissions.len() == 1 => Some(commissions[0].clone()),
            None => {
                let mut owing = vec![];
                for p in &commissions {
                    let pid = p.get("id").and_then(Value::as_str).unwrap_or("");
                    let reqs: Vec<Value> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null order by created_at, id")
                        .bind(pid)
                        .fetch_all(&state.db)
                        .await?
                        .iter()
                        .map(|r| Value::Object(crate::db::row_json(r)))
                        .collect();
                    if crate::admin::wb::outstanding_for(&Value::Object(p.clone()), &reqs) > 0.005 {
                        owing.push(p.clone());
                    }
                }
                match owing.len() {
                    0 => return Ok(bounce(&c, "paid", &order_id)),
                    1 => owing.pop(),
                    _ => None,
                }
            }
        };
        let Some(po) = po else { return Ok(bounce(&c, "vyberte-zakazku", &order_id)) };
        let exists: bool = sqlx::query_scalar(r#"select exists(select 1 from "order" where id = $1 and deleted_at is null)"#).bind(&order_id).fetch_one(&state.db).await?;
        if !exists {
            return Ok(bounce(&c, "neplatny-odkaz", &order_id));
        }
        let deposit = single_param(&raw, "castka") == Some("zaloha");
        Ok(match crate::admin::write::made_to_order::money::ensure_balance_payment_link(&c, &order_id, &po, deposit).await {
            Ok(Some(url)) => redirect(StatusCode::FOUND, &url),
            Ok(None) => bounce(&c, "paid", &order_id),
            Err(e) => {
                let po_id = po.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                tracing::error!("[pay-balance] Odkaz pro objednávku {order_id} (zakázka {po_id}) se nepodařilo vytvořit: {e}");
                bounce(&c, "chyba", &order_id)
            }
        })
    }
    .await;
    r.unwrap_or_else(|e| e.into_response())
}
