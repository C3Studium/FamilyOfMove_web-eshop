//! „Pošlete zákazníkovi výzvu k zaplacení“ — `POST /admin/merchant-orders/:orderId/payment-request`
//! (`api/admin/merchant-orders/[orderId]/payment-request/route.ts`).
//!
//! E-mail `payment-pending` s odkazem na objednávku v obchodě (ne na bránu — relace dávno
//! vypršela), částka = zbývá doplatit (celkem − zachycené + vrácené), jinak celá objednávka.
//! Zaplacená objednávka je jen varování v odpovědi, ne zákaz. Klíč nese čas — druhé kliknutí
//! opravdu pošle druhý e-mail.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};

use crate::{
    checkout::captured,
    error::ApiError,
    provoz::{customer_email as ce, Ctx},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/merchant-orders/{id}/payment-request", post(payment_request))
}

/// `zaplacenoZObjednavky` — zachycené platby mínus jejich vrácení.
async fn paid_of(ctx: &Ctx, order_id: &str) -> Result<f64, ApiError> {
    let paid: Option<f64> = sqlx::query_scalar(
        "select sum(p.amount - coalesce((select sum(r.amount) from refund r where r.payment_id = p.id and r.deleted_at is null), 0))::float8
           from order_payment_collection l
           join payment p on p.payment_collection_id = l.payment_collection_id and p.deleted_at is null
          where l.order_id = $1 and l.deleted_at is null and p.captured_at is not null",
    )
    .bind(order_id)
    .fetch_one(&ctx.db)
    .await?;
    Ok(paid.unwrap_or(0.0))
}

/// `Intl.NumberFormat(intlLocale(locale), {style: "currency", maximumFractionDigits: 0})`.
fn money0(amount: f64, currency: &str, locale: &str) -> String {
    let s = ce::format_money(amount.round(), Some(currency), locale);
    if locale == "en" { s.replacen(".00", "", 1) } else { s.replacen(",00\u{a0}", "\u{a0}", 1) }
}

async fn payment_request(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Response {
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    run(&ctx, &order_id).await.unwrap_or_else(|e| e.into_response())
}

async fn run(ctx: &Ctx, order_id: &str) -> Result<Response, ApiError> {
    let Some((o, items, locale)) = captured::email_order(ctx, order_id).await.map_err(ApiError::Other)? else {
        return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
    };
    let email = o.get("email").and_then(Value::as_str).filter(|e| !e.is_empty()).map(str::to_string);
    let Some(email) = email else {
        return Err(ApiError::Invalid("Objednávka nemá e-mailovou adresu, není kam výzvu poslat.".into()));
    };
    let total = crate::provoz::order_totals::order_totals(&ctx.db, &[order_id.to_string()]).await.map_err(ApiError::Other)?.get(order_id).copied().unwrap_or(0.0);
    let paid = paid_of(ctx, order_id).await?;
    let left = (total - paid).max(0.0);
    let amount = if left > 0.0 { left } else { total };
    let currency = o.get("currency_code").and_then(Value::as_str).unwrap_or("czk").to_string();
    let en = locale == "en";
    // `customerName(order)` — dotaz route nenačítá zákazníka, jen jméno z doručovací adresy.
    let pair = |a: &str, b: &str| (o.get(a).and_then(Value::as_str).map(str::to_string), o.get(b).and_then(Value::as_str).map(str::to_string));
    let mut data = captured::common(ctx, &o);
    data.insert("customerName".into(), json!(ce::customer_name(&[pair("s_first", "s_last")])));
    data.insert("paymentAmount".into(), json!(money0(amount, &currency, locale)));
    data.insert("paymentMethod".into(), json!(if en { "Card or bank transfer" } else { "Platební karta nebo převod" }));
    data.insert("paymentLink".into(), data.get("orderLink").cloned().unwrap_or(json!("")));
    data.insert(
        "estimatedConfirmationTime".into(),
        json!(if en {
            "Payments are usually confirmed within a few minutes. As soon as yours arrives, we'll be in touch to confirm it."
        } else {
            "Platba se obvykle potvrdí do několika minut. Jakmile dorazí, ozveme se s potvrzením."
        }),
    );
    data.insert("makingPhotoUrl".into(), Value::Null);
    data.insert("paidFor".into(), Value::Array(ce::email_line_items(&items, Some(&currency), locale)));
    let sent = ce::send_customer_email(
        ctx,
        ce::CustomerEmail {
            template: "payment-pending".into(),
            to: Some(email.clone()),
            key: format!("paylink:manual:{order_id}:{}", chrono::Utc::now().timestamp_millis()),
            data,
            order_id: Some(order_id.to_string()),
            locale: Some(locale),
        },
    )
    .await
    .map_err(ApiError::Other)?;
    Ok(Json(json!({
        "sent": sent,
        "to": email,
        "amount": crate::db::num_json(amount),
        "currency_code": o.get("currency_code").cloned().unwrap_or(Value::Null),
        "warning": if left <= 0.0 { json!("Objednávka vypadá jako zaplacená — výzva se přesto odeslala.") } else { Value::Null },
    }))
    .into_response())
}
