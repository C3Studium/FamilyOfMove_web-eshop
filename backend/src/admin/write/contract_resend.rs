//! „Doposlat potvrzení smlouvy“ — `POST /admin/orders/:id/contract`
//! (`api/admin/orders/[id]/contract/route.ts`).
//!
//! Dokument se vyrobí znovu (objednávka se zakázkami: potvrzení každé zakázky zvlášť,
//! jinak potvrzení objednávky — `documents::build_*`, PDF pod pevným klíčem podle otisku)
//! a odejde samostatným e-mailem `contract-resent` s přílohami. E-mail pokaždé (klíč nese čas).

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use sqlx::Row;

use crate::{
    checkout::{confirmation::is_commission_checkout, documents, legal::Attachment},
    error::ApiError,
    provoz::{customer_email as ce, Ctx},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/orders/{id}/contract", post(resend))
}

fn msg(code: StatusCode, m: &str) -> Response {
    (code, Json(json!({ "message": m }))).into_response()
}

async fn resend(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Response {
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    run(&ctx, &order_id).await.unwrap_or_else(|e| e.into_response())
}

async fn run(ctx: &Ctx, order_id: &str) -> Result<Response, ApiError> {
    let pool = &ctx.db;
    let Some(o) = sqlx::query(
        r#"select o.id, o.display_id, o.email, c.first_name c_first, c.last_name c_last, ba.first_name b_first, ba.last_name b_last
             from "order" o left join customer c on c.id = o.customer_id and c.deleted_at is null
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_optional(pool)
    .await?
    else {
        return Ok(msg(StatusCode::NOT_FOUND, "Objednávka nebyla nalezena."));
    };
    let email: Option<String> = o.get("email");
    let Some(email) = email.filter(|e| !e.is_empty()) else {
        return Ok(msg(StatusCode::BAD_REQUEST, "Objednávka nemá e-mail — dokument nemá kam odejít."));
    };
    let collections: Vec<Value> = sqlx::query_scalar::<_, Option<Value>>(
        "select pc.metadata from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id and pc.deleted_at is null
          where l.order_id = $1 and l.deleted_at is null",
    )
    .bind(order_id)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|m| json!({ "metadata": m }))
    .collect();
    let commission = is_commission_checkout(&collections);

    // Zakázková objednávka má potvrzení na každou zakázku zvlášť.
    let built: anyhow::Result<Vec<Attachment>> = async {
        if commission {
            let pos: Vec<String> = sqlx::query_scalar("select id from production_order where order_id = $1 and deleted_at is null order by created_at, id").bind(order_id).fetch_all(pool).await?;
            let mut out = Vec::new();
            for pid in &pos {
                match documents::build_commission_confirmation(ctx, order_id, pid).await {
                    Ok(b) => out.push(b.attachment),
                    Err(e) => tracing::error!("[doposlání smlouvy] Zakázka {pid} u objednávky {order_id}: {e}"),
                }
            }
            Ok(out)
        } else {
            Ok(vec![documents::build_order_confirmation(ctx, order_id).await?.attachment])
        }
    }
    .await;
    let docs = match built {
        Ok(d) => d,
        Err(e) => {
            tracing::error!("[doposlání smlouvy] Objednávka {order_id}: {e}");
            return Ok(msg(StatusCode::BAD_GATEWAY, "Dokument se nepodařilo vyrobit. Zkuste to prosím za chvíli; když to bude trvat, ozvěte se vývojáři."));
        }
    };
    if docs.is_empty() {
        return Ok(msg(StatusCode::BAD_GATEWAY, "Dokument se nepodařilo vyrobit — nevzniklo žádné PDF."));
    }
    let join = |a: &str, b: &str| {
        [o.get::<Option<String>, _>(a), o.get::<Option<String>, _>(b)].into_iter().flatten().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ")
    };
    let name = Some(join("c_first", "c_last")).filter(|n| !n.is_empty()).or_else(|| Some(join("b_first", "b_last")).filter(|n| !n.is_empty()));
    let title = if commission {
        if docs.len() > 1 { "Potvrzení zakázek" } else { "Potvrzení zakázky" }
    } else {
        "Potvrzení objednávky"
    };
    let disp: Option<i64> = o.get::<Option<i32>, _>("display_id").map(i64::from);
    let mut data = serde_json::Map::new();
    if let Some(n) = name {
        data.insert("customerName".into(), json!(n));
    }
    data.insert("orderNumber".into(), json!(disp.filter(|d| *d != 0).map(|d| d.to_string()).unwrap_or_default()));
    data.insert("documentTitle".into(), json!(title));
    data.insert("documentUrl".into(), json!(docs[0].url));
    data.insert("orderLink".into(), json!(ce::order_link(ctx, order_id)));
    data.insert("__attachments".into(), Value::Array(docs.iter().map(|d| json!({ "filename": d.filename, "url": d.url })).collect()));
    let sent = ce::send_customer_email(
        ctx,
        ce::CustomerEmail {
            template: "contract-resent".into(),
            to: Some(email),
            key: format!("contract-resent:{order_id}:{}", chrono::Utc::now().timestamp_millis()),
            data,
            order_id: Some(order_id.to_string()),
            locale: None,
        },
    )
    .await
    .unwrap_or_else(|e| {
        tracing::error!("[doposlání smlouvy] E-mail k objednávce {order_id} se nepodařilo odeslat: {e}");
        false
    });
    if !sent {
        return Ok(msg(StatusCode::BAD_GATEWAY, "Dokument je hotový, ale e-mail se nepodařilo odeslat. Zkuste to prosím znovu."));
    }
    tracing::info!(
        "[doposlání smlouvy] Objednávka #{}: odesláno {}× {}.",
        disp.map(|d| d.to_string()).unwrap_or_else(|| order_id.to_string()),
        docs.len(),
        title.to_lowercase()
    );
    Ok(Json(json!({ "sent": true, "documents": docs.iter().map(|d| json!({ "filename": d.filename, "url": d.url })).collect::<Vec<_>>() })).into_response())
}
