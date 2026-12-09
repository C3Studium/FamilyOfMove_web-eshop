//! `POST /store/withdrawals` — veřejný formulář odstoupení (§ 1830a OZ),
//! `backend/src/lib/claims/public-withdrawal.ts`.
//!
//! Odpověď je pro každý výsledek stejná. Když číslo a e-mail sedí a pravidla projdou,
//! založí se odstoupení přes společný intake (auto-zrušení → Medusa); jinak jde
//! zákazníkovi potvrzení přijetí (`withdrawal-received`) a majitelce urgentní upozornění
//! k ruční kontrole (s `reply_to` zákazníka). Strop: 3 za hodinu na e-mail, 10 na IP —
//! v paměti procesu jako v Meduse.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{
    body::Bytes,
    extract::{ConnectInfo, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use serde_json::{json, Map, Value};

use super::{intake, order, rules::*};
use crate::{
    error::ApiResult,
    provoz::{
        customer_email::{send_customer_email, CustomerEmail},
        notify::{self, Audience, MerchantNotification},
    },
    AppState,
};

static HITS: Mutex<Option<HashMap<String, Vec<i64>>>> = Mutex::new(None);

fn allowed(key: String, limit: usize, now: i64) -> bool {
    let mut g = HITS.lock().unwrap_or_else(|p| p.into_inner());
    let map = g.get_or_insert_with(HashMap::new);
    let mut recent: Vec<i64> = map.get(&key).cloned().unwrap_or_default().into_iter().filter(|t| now - t < 60 * 60 * 1000).collect();
    if recent.len() >= limit {
        map.insert(key, recent);
        return false;
    }
    recent.push(now);
    map.insert(key, recent);
    true
}

/// `orderNumberFrom`: první skupina 1–9 číslic.
fn order_number_from(raw: &str) -> Option<i64> {
    let re = regex::Regex::new(r"(\d{1,9})").expect("regex");
    re.captures(raw).and_then(|c| c[1].parse::<i64>().ok()).filter(|n| *n > 0)
}

fn bad() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "message": "Vyplňte prosím jméno, číslo objednávky a e-mail, na který vám pošleme potvrzení." })),
    )
        .into_response()
}

/// Klientská IP jako `req.ip` v Expressu (bez `trust proxy` = adresa spojení).
fn client_ip(req: &Request) -> Option<String> {
    req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| {
        let ip = c.0.ip();
        match ip {
            std::net::IpAddr::V4(v4) => format!("::ffff:{v4}"),
            v6 => v6.to_string(),
        }
    })
}

/// Chyba zpracování = 500 s vlastní hláškou (route.ts: `try … catch`).
pub async fn post(state: State<Arc<AppState>>, req: Request) -> Response {
    match inner(state, req).await {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "[odstoupení] veřejné oznámení se nepodařilo zpracovat");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "message": "Oznámení se teď nepodařilo odeslat. Zkuste to prosím znovu, nebo nám ho pošlete e-mailem." })),
            )
                .into_response()
        }
    }
}

async fn inner(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Response> {
    let ip = client_ip(&req);
    let (parts, body) = req.into_parts();
    let bytes: Bytes = axum::body::to_bytes(body, 2 * 1024 * 1024).await.unwrap_or_default();
    let Ok(body) = crate::body::parse(&bytes) else { return Ok(bad()) };
    let Some(o) = body.as_object() else { return Ok(bad()) };
    let field = |k: &str, max: usize, min: usize, trim: bool| -> Result<Option<String>, ()> {
        match o.get(k) {
            None => Ok(None),
            Some(Value::String(s)) => {
                let v = if trim { s.trim().to_string() } else { s.clone() };
                let n = v.encode_utf16().count();
                if n < min || n > max { Err(()) } else { Ok(Some(v)) }
            }
            _ => Err(()),
        }
    };
    let (Ok(Some(name)), Ok(Some(number)), Ok(Some(email)), Ok(note), Ok(website)) = (
        field("name", 200, 1, true),
        field("order_number", 40, 1, true),
        field("email", 320, 0, true),
        field("note", 2000, 0, true),
        field("website", 400, 0, false),
    ) else {
        return Ok(bad());
    };
    if !crate::body::is_email(&email) {
        return Ok(bad());
    }
    if website.is_some_and(|w| !w.is_empty()) {
        return Ok(Json(json!({ "received": true })).into_response());
    }
    let now_ms = Utc::now().timestamp_millis();
    let ok = allowed(format!("e:{}", email.to_lowercase()), 3, now_ms) && ip.clone().is_none_or(|ip| allowed(format!("i:{ip}"), 10, now_ms));
    if !ok {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "message": "Oznámení přišlo několikrát krátce po sobě. Pokud jste potvrzení nedostali, napište nám prosím e-mailem." })),
        )
            .into_response());
    }

    let now = Utc::now();
    let submitted_text = prague_datetime(Some(now));
    let input = intake::Input {
        kind: Some("odstoupeni".into()),
        reason: Some(note.clone().unwrap_or_default()),
        customer_name: Some(name.clone()),
        ..Default::default()
    };
    let order_id: Option<String> = match order_number_from(&number) {
        Some(n) => sqlx::query_scalar(r#"select id from "order" where display_id = $1 and deleted_at is null and is_draft_order = false limit 1"#)
            .bind(n as i32)
            .fetch_optional(&state.db)
            .await?,
        None => None,
    };
    let loaded = match &order_id {
        Some(id) => order::load(&state.db, id).await?,
        None => None,
    };
    let same = |a: Option<&str>| a.unwrap_or("").trim().to_lowercase() == email.trim().to_lowercase();
    let reason: Result<(Value, Vec<Value>), String> = match &loaded {
        None => Err("Objednávka s tímto číslem neexistuje.".into()),
        Some(o) if !same(s(o, "email")) => Err("E-mail neodpovídá e-mailu u objednávky.".into()),
        Some(o) => {
            let existing = order::list_claims(&state.db, s(o, "id").unwrap_or_default()).await?;
            match intake::check_rules(o, &existing, &input, now) {
                Ok(()) => Ok((o.clone(), existing)),
                Err(m) => Err(m),
            }
        }
    };
    match reason {
        Ok((o, existing)) => {
            if intake::auto_cancels(&state.db, &o, Some("odstoupeni")).await? {
                return Ok(crate::proxy::forward_parts(&state, parts.method, parts.uri, parts.headers, bytes).await);
            }
            intake::create(&state, &o, &input, &existing).await?;
        }
        Err(why) => {
            let ctx = crate::checkout::ctx(&state.db);
            let stamp = now.timestamp_millis();
            let mut data = Map::new();
            data.insert("customerName".into(), json!(name));
            data.insert("orderNumber".into(), json!(number));
            data.insert("email".into(), json!(email));
            data.insert("note".into(), note.clone().map(Value::from).unwrap_or(Value::Null));
            data.insert("submittedAt".into(), json!(submitted_text));
            send_customer_email(
                &ctx,
                CustomerEmail {
                    template: "withdrawal-received".into(),
                    to: Some(email.clone()),
                    key: format!("withdrawal-received:{}:{stamp}", email.to_lowercase()),
                    data,
                    order_id: None,
                    locale: Some("cs"),
                },
            )
            .await
            .map_err(crate::error::ApiError::Other)?;
            let mut desc = vec![
                format!("Odesláno {submitted_text} z veřejného formuláře na webu. Zákazník dostal potvrzení přijetí."),
                format!("Proč ručně: {why}"),
                format!("Jméno: {name} · číslo objednávky: {number} · e-mail: {email}"),
            ];
            if let Some(n) = note.as_ref().filter(|n| !n.is_empty()) {
                desc.push(format!("Poznámka: {n}"));
            }
            let n = MerchantNotification {
                key: format!("mn:withdrawal-manual:{stamp}"),
                title: format!("Odstoupení od smlouvy k ruční kontrole (objednávka {number})"),
                description: Some(desc.join("\n")),
                audience: Some(Audience::Owner),
                urgent: true,
                ..Default::default()
            };
            // `notifyMerchant` s `replyTo` → `reply_to` v datech e-mailu.
            let mut payloads = vec![notify::feed_notification(&n)];
            let (dev, owner) = crate::provoz::settings::notification_addresses(&state.db, &ctx.env).await;
            if let Some(to) = notify::resolve_recipient(Audience::Owner, &dev, &owner) {
                let mut e = notify::email_notification(&n, &to);
                if let Some(d) = e.data.as_object_mut() {
                    d.insert("reply_to".into(), json!(email));
                }
                payloads.push(e);
            }
            notify::create_notifications(&ctx, payloads).await.map_err(crate::error::ApiError::Other)?;
        }
    }
    Ok(Json(json!({
        "received": true,
        "submitted_at": crate::db::iso(now),
        "submitted_at_text": submitted_text,
    }))
    .into_response())
}
