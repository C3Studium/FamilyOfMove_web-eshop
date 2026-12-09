//! `GET /store/orders/:id/documents` — dokumenty k objednávce na stránce objednávky
//! (`lib/order-documents.ts`): potvrzení objednávky / zakázky, faktury a dobropisy iDokladu,
//! obchodní podmínky a poučení ve verzi z objednávky, protokoly o nezávadnosti glazury.
//!
//! Přístup jako Medusa: přihlášený vlastník, nebo platný token (`?token=`). Chybějící PDF
//! potvrzení objednávky se vyrobí (vykreslí storefront, `checkout::documents`) a uloží do metadat.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use super::{access::verify_order_token, custom::optional_customer};
use crate::{
    checkout::{confirmation, documents, legal},
    error::ApiResult,
    provoz::Ctx,
    store::catalog::query_pairs,
    AppState,
};

const FIELDS: &[&str] = &[
    "id", "display_id", "created_at", "metadata", "payment_collections.metadata", "items.id", "items.title", "items.product_title", "items.metadata",
    "items.product.description",
];

/// `safe` — jen `[0-9A-Za-z_-]`, prázdné = „doklad“.
fn safe(v: &Value) -> String {
    let s: String = crate::body::js_string(v).chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    if s.is_empty() {
        "doklad".into()
    } else {
        s
    }
}

fn text(meta: &Value, key: &str) -> Option<String> {
    meta.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_string)
}

fn doc(key: String, title: &str, note: Option<String>, url: String, filename: String) -> Value {
    json!({ "key": key, "title": title, "note": note, "url": url, "filename": filename })
}

pub async fn get(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let customer = optional_customer(&state, req.headers()).await.ok().flatten();
    let token = crate::store::orders::access::single_param(&raw, "token").filter(|t| !t.is_empty()).map(str::to_string);
    let token_ok = token.is_some() && verify_order_token(&state.cfg, &id, token.as_deref());
    if customer.is_none() && !token_ok {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "message": "Přihlaste se prosím." }))).into_response();
    }
    let owner: Option<Option<String>> = sqlx::query_scalar(r#"select customer_id from "order" where id = $1 and deleted_at is null"#).bind(&id).fetch_optional(&state.db).await.unwrap_or(None);
    let Some(owner) = owner else { return (StatusCode::NOT_FOUND, Json(json!({ "message": "Objednávka nebyla nalezena." }))).into_response() };
    if !token_ok && owner != customer {
        return (StatusCode::NOT_FOUND, Json(json!({ "message": "Objednávka nebyla nalezena." }))).into_response();
    }
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    // Chybí PDF potvrzení → vyrobí se a zapíše (bez `ENGINE_WRITE` se jen vyrobí, adresa se neuloží).
    match documents_of(&ctx, &id).await {
        Ok(list) => Json(json!({ "documents": list })).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `orderDocuments`.
pub async fn documents_of(ctx: &Ctx, order_id: &str) -> ApiResult<Vec<Value>> {
    let Some(order) = crate::checkout::graph::order(&ctx.db, order_id, FIELDS).await.map_err(crate::error::ApiError::Other)? else { return Ok(vec![]) };
    let disp = order.get("display_id").cloned().unwrap_or(Value::Null);
    let number = safe(&disp);
    let mut docs = Vec::new();
    let meta = order.get("metadata").cloned().unwrap_or(Value::Null);

    // 1) Potvrzení objednávky / zakázky.
    let productions: Vec<(String, Option<String>, Option<String>)> =
        sqlx::query_as("select id, confirmation_pdf_url, line_item_id from production_order where order_id = $1 and deleted_at is null order by id")
            .bind(order_id)
            .fetch_all(&ctx.db)
            .await
            .unwrap_or_default();
    let commission_checkout = order.get("payment_collections").and_then(Value::as_array).is_some_and(|cs| {
        cs.iter().any(|c| {
            let m = c.get("metadata");
            m.and_then(|m| m.get("made_to_order")).is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)) && v != &json!(0) && v != &json!(""))
                && m.and_then(|m| m.get("production_lines")).and_then(Value::as_array).is_some_and(|a| !a.is_empty())
        })
    });
    let commission = commission_checkout || !productions.is_empty();
    if commission {
        let with_pdf: Vec<&(String, Option<String>, Option<String>)> = productions.iter().filter(|p| p.1.as_deref().is_some_and(|u| !u.is_empty())).collect();
        let n = with_pdf.len();
        for (i, (pid, url, line)) in with_pdf.into_iter().enumerate() {
            let note = if n > 1 {
                order
                    .get("items")
                    .and_then(Value::as_array)
                    .and_then(|a| a.iter().find(|it| it.get("id").and_then(Value::as_str) == line.as_deref()))
                    .and_then(|it| it.get("product_title").and_then(Value::as_str))
                    .map(str::to_string)
            } else {
                None
            };
            let file = format!("Potvrzeni-zakazky-{number}{}.pdf", if n > 1 { format!("-{}", i + 1) } else { String::new() });
            docs.push(doc(format!("potvrzeni-zakazky-{pid}"), "Potvrzení zakázky", note, url.clone().unwrap_or_default(), file));
        }
    } else {
        let url = match text(&meta, "confirmation_pdf_url") {
            Some(u) => Some(u),
            None => match documents::build_order_confirmation(ctx, order_id).await {
                Ok(b) => {
                    let saved = if ctx.cfg.writes { documents::save_order_confirmation_pdf(ctx, order_id, &b).await } else { Ok(()) };
                    if let Err(e) = saved {
                        tracing::warn!("[dokumenty] #{}: potvrzení objednávky — {e:#}", crate::body::js_string(&disp));
                    }
                    Some(b.url)
                }
                Err(e) => {
                    tracing::warn!("[dokumenty] #{}: potvrzení objednávky — {e:#}", crate::body::js_string(&disp));
                    None
                }
            },
        };
        if let Some(url) = url.filter(|u| !u.is_empty()) {
            docs.push(doc("potvrzeni-objednavky".into(), "Potvrzení objednávky", Some("Kupní smlouva — co bylo sjednáno".into()), url, format!("Potvrzeni-objednavky-{number}.pdf")));
        }
    }

    // 2) Faktury a dobropisy z iDokladu.
    if let Some(pdf) = text(&meta, "idoklad_invoice_pdf_url") {
        let num = text(&meta, "idoklad_invoice_number");
        let file = format!("faktura-{}.pdf", safe(&json!(num.clone().unwrap_or_else(|| number.clone()))));
        docs.push(doc("faktura".into(), if commission { "Faktura — záloha" } else { "Faktura" }, num.map(|n| format!("č. {n}")), pdf, file));
    }
    let bal_id = meta.get("idoklad_balance_invoice_id").map(|v| crate::provoz::customer_email::to_number(Some(v))).unwrap_or(0.0);
    let bal_num = text(&meta, "idoklad_balance_invoice_number");
    let bal_err = text(&meta, "idoklad_balance_invoice_error");
    if bal_id > 0.0 || bal_num.is_some() || bal_err.is_some() {
        if let Some(pdf) = text(&meta, "idoklad_balance_invoice_pdf_url") {
            let file = format!("faktura-{}.pdf", safe(&json!(bal_num.clone().unwrap_or_else(|| format!("{number}-doplatek")))));
            docs.push(doc("faktura-doplatek".into(), "Faktura — doplatek", bal_num.map(|n| format!("č. {n}")), pdf, file));
        }
    }
    let notes: Vec<Value> = meta
        .get("idoklad_credit_notes")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter(|e| e.get("refund_id").is_some_and(Value::is_string) && e.get("pdf_url").is_some_and(|u| !u.is_null() && u != &json!(""))).cloned().collect())
        .unwrap_or_default();
    for n in &notes {
        let nnum = n.get("number").filter(|v| !v.is_null() && v != &&json!("")).map(crate::body::js_string);
        docs.push(doc(
            format!("dobropis-{}", n.get("id").map(crate::body::js_string).unwrap_or_default()),
            "Opravný daňový doklad (dobropis)",
            nnum.map(|x| format!("č. {x}")),
            n.get("pdf_url").map(crate::body::js_string).unwrap_or_default(),
            format!("dobropis-{}.pdf", safe(n.get("number").unwrap_or(&Value::Null))),
        ));
    }
    if notes.is_empty() {
        if let Some(pdf) = text(&meta, "idoklad_credit_note_pdf_url") {
            let num = meta.get("idoklad_credit_note_number").and_then(Value::as_str).map(str::to_string);
            let file = format!("dobropis-{}.pdf", safe(&json!(num.clone().unwrap_or_else(|| number.clone()))));
            docs.push(doc("dobropis".into(), "Opravný daňový doklad (dobropis)", num.map(|n| format!("č. {n}")), pdf, file));
        }
    }

    // 3) Obchodní podmínky a poučení — verze z objednávky.
    let (legal_info, _) = legal::order_legal_info(ctx, &order, None);
    for key in ["terms", "withdrawal"] {
        let d = &legal_info[key];
        let Some(pdf) = d.get("pdf_url").and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue };
        let slug = d["slug"].as_str().unwrap_or("");
        docs.push(doc(
            slug.to_string(),
            if slug == "obchodni-podminky" { "Obchodní podmínky" } else { "Poučení o odstoupení a formulář" },
            Some(format!("verze ze dne {}", d["version_label"].as_str().unwrap_or(""))),
            pdf.to_string(),
            format!("{slug}-{}.pdf", d["version"].as_str().unwrap_or("")),
        ));
    }

    // 4) Protokol o nezávadnosti glazury.
    let glaze = confirmation::glaze_for_order(&order, &confirmation::fetch_glaze_protocols(ctx).await);
    for (i, d) in glaze.documents.iter().enumerate() {
        let note: Vec<String> = [d.get("glaze"), d.get("laboratory")].into_iter().flatten().filter(|v| !v.is_null() && v != &&json!("")).map(crate::body::js_string).collect();
        docs.push(doc(
            format!("protokol-glazury-{}", i + 1),
            "Protokol o nezávadnosti glazury",
            if note.is_empty() { None } else { Some(note.join(" · ")) },
            d.get("url").map(crate::body::js_string).unwrap_or_default(),
            glaze.attachments.get(i).map(|a| a.filename.clone()).unwrap_or_else(|| format!("protokol-glazury-{}.pdf", i + 1)),
        ));
    }
    Ok(docs)
}
