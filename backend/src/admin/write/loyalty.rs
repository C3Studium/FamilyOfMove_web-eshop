//! Slevový kód z karty zákazníka (Zákazníci+, `api/admin/workbench/customers/:id/…`,
//! `lib/loyalty-code.ts`):
//!
//! - `POST …/loyalty-code` (a starší `…/thank-you`) `{percentage?, valid_days?}` — kód jen pro
//!   tohoto člověka (pravidlo `customer.id` přes všechny jeho záznamy), jednorázový (kampaň
//!   s rozpočtem 1), hned e-mail `loyalty-code`; jen potvrzeným odběratelům newsletteru,
//! - `POST …/loyalty-code/preview` — náhled e-mailu (kreslí ho služba obchodu), nic nezakládá.
//!
//! Výchozí sleva a platnost z nastavení „Kód pro stálé zákazníky“ (`loyalty_code`).

use std::{sync::Arc, time::Duration as StdDuration};

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use chrono::{Duration, Utc};
use serde_json::{json, Map, Value};

use super::products::raw;
use crate::{
    checkout::{captured, vouchers},
    error::ApiError,
    provoz::Ctx,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/workbench/customers/{id}/loyalty-code", post(issue))
        .route("/admin/workbench/customers/{id}/thank-you", post(issue))
        .route("/admin/workbench/customers/{id}/loyalty-code/preview", post(preview))
}

/// `parseLoyaltyCodeBody` — `None` = chyba (400 s hláškou).
fn parse_body(b: &Map<String, Value>) -> Option<(Option<i64>, Option<i64>)> {
    let int = |k: &str, min: i64, max: i64| -> Option<Option<i64>> {
        match b.get(k) {
            None => Some(None),
            Some(Value::Number(n)) => {
                let f = n.as_f64()?;
                (f.fract() == 0.0 && f >= min as f64 && f <= max as f64).then_some(Some(f as i64))
            }
            _ => None,
        }
    };
    Some((int("percentage", 1, 50)?, int("valid_days", 1, 365)?))
}

fn bad_body() -> Response {
    ApiError::Invalid("Sleva musí být 1–50 % a platnost 1–365 dní (celá čísla).".into()).into_response()
}

/// `loadNewsletterStatus` → (stav, smí dostat obchodní sdělení).
async fn newsletter(ctx: &Ctx, email: Option<&str>) -> (Option<&'static str>, bool) {
    let Some(e) = email.map(|e| e.trim().to_lowercase()).filter(|e| !e.is_empty()) else { return (None, false) };
    let row: Option<(Option<String>, Option<chrono::DateTime<Utc>>, Option<chrono::DateTime<Utc>>)> =
        sqlx::query_as("select email, confirmed_at, unsubscribed_at from newsletter_subscriber where email = $1 and deleted_at is null limit 1").bind(&e).fetch_optional(&ctx.db).await.ok().flatten();
    match row {
        None => (None, false),
        Some((em, confirmed, unsub)) => {
            let state = if unsub.is_some() { "unsubscribed" } else if confirmed.is_some() { "confirmed" } else { "pending" };
            (Some(state), em.is_some_and(|x| !x.trim().is_empty()) && confirmed.is_some() && unsub.is_none())
        }
    }
}

/// `manualBlockReason(person, newsletter)`.
fn block_reason(email: Option<&str>, nl: (Option<&str>, bool)) -> Option<&'static str> {
    if email.is_none_or(|e| e.is_empty()) {
        return Some("Zákazník nemá e-mailovou adresu.");
    }
    if !nl.1 {
        return Some(match nl.0 {
            Some("pending") => "Zákazník se přihlásil k newsletteru, ale odběr zatím nepotvrdil. Slevový kód posíláme jen potvrzeným odběratelům.",
            Some("unsubscribed") => "Zákazník se z newsletteru odhlásil. Slevový kód mu poslat nesmíme.",
            _ => "Zákazník neodebírá newsletter. Slevový kód posíláme jen odběratelům (je to obchodní sdělení).",
        });
    }
    None
}

async fn defaults(ctx: &Ctx) -> captured::LoyaltySettings {
    let s = crate::provoz::settings::load(&ctx.db).await.unwrap_or_default();
    captured::loyalty_settings(s.raw.get("loyalty_code"))
}

async fn issue(State(state): State<Arc<AppState>>, Path(customer_id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let b = raw.json().unwrap_or_default();
    let Some((pct, days)) = parse_body(&b) else { return bad_body() };
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let d = defaults(&ctx).await;
    let (percentage, valid_days) = (pct.unwrap_or(d.percentage), days.unwrap_or(d.valid_days));
    let person = match captured::load_person(&ctx, Some(&customer_id), None).await {
        Ok(Some(p)) => p,
        Ok(None) => return ApiError::NotFound("Zákazník nebyl nalezen.".into()).into_response(),
        Err(e) => return ApiError::Other(e).into_response(),
    };
    if let Some(r) = block_reason(person.email.as_deref(), newsletter(&ctx, person.email.as_deref()).await) {
        return ApiError::NotAllowed(r.into()).into_response();
    }
    let starts = Utc::now();
    let ends = starts + Duration::milliseconds(valid_days * 86_400_000);
    let label = person.email.clone().unwrap_or_else(|| person.anchor_id.clone());
    let mut created: Option<(String, String)> = None;
    for _ in 0..5 {
        let code = captured::make_code();
        let identifier = format!("shop-kod-{}-{code}", person.anchor_id);
        let mut ids = person.customer_ids.clone();
        ids.dedup();
        let r = vouchers::create_promotion(
            &ctx,
            vouchers::NewPromotion {
                code: code.clone(),
                is_tax_inclusive: false,
                method_type: "percentage",
                value: percentage as f64,
                currency_code: None,
                rules: vec![("customer.id".into(), "in".into(), ids)],
                campaign: Some(vouchers::NewCampaign { name: format!("Kód pro zákazníka — {label}"), identifier: identifier.clone(), starts_at: starts, ends_at: ends, usage_budget: Some(1) }),
            },
        )
        .await;
        match r {
            Ok(_) => {
                created = Some((code, identifier));
                break;
            }
            Err(e) if regex::Regex::new(r"(?i)exists|duplicate|unique").expect("regex").is_match(&format!("{e:#}")) => continue,
            Err(e) => return ApiError::Other(e).into_response(),
        }
    }
    let Some((code, identifier)) = created else {
        return ApiError::Json(StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "unexpected_state", "message": "Nepodařilo se vytvořit jedinečný kód. Zkuste to prosím znovu." })).into_response();
    };
    if let Err(e) = captured::send_loyalty_email(&ctx, &person, &code, percentage, ends, &identifier, None).await {
        return ApiError::Other(e).into_response();
    }
    tracing::info!("[slevový kód] Ruční kód {code} ({percentage} %) odeslán na {}.", person.email.as_deref().unwrap_or(""));
    (StatusCode::CREATED, Json(json!({ "code": code, "percentage": percentage, "expires_at": crate::db::iso(ends), "sent_to": person.email }))).into_response()
}

const LOCALE_LABEL: &[(&str, &str)] = &[("cs", "česky"), ("sk", "slovensky"), ("pl", "polsky"), ("de", "německy"), ("en", "anglicky")];

async fn preview(State(state): State<Arc<AppState>>, Path(customer_id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let b = raw.json().unwrap_or_default();
    let Some((pct, days)) = parse_body(&b) else { return bad_body() };
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let d = defaults(&ctx).await;
    let (percentage, valid_days) = (pct.unwrap_or(d.percentage), days.unwrap_or(d.valid_days));
    let person = match captured::load_person(&ctx, Some(&customer_id), None).await {
        Ok(Some(p)) => p,
        Ok(None) => return ApiError::NotFound("Zákazník nebyl nalezen.".into()).into_response(),
        Err(e) => return ApiError::Other(e).into_response(),
    };
    let nl = newsletter(&ctx, person.email.as_deref()).await;
    let locale = crate::email::parse_email_locale(person.primary.get("metadata").and_then(|m| m.get("locale"))).map(|l| if l == "cs" || l == "sk" { "cs" } else { "en" }).unwrap_or("cs");
    let ends = Utc::now() + Duration::milliseconds(valid_days * 86_400_000);
    let data = captured::loyalty_email_data(&ctx, &person, "DIKY-UKAZKA", percentage, ends);
    let settings = crate::provoz::settings::load(&ctx.db).await.ok();
    let legal = settings.as_ref().map(|s| crate::provoz::legal_facts::resolve(s.raw.get("legal_facts"))).unwrap_or(Value::Null);
    let body = json!({ "template": "loyalty-code", "data": data, "locale": locale, "legal_facts": legal });
    let rendered = match render(&state, &body).await {
        Ok(r) => r,
        Err(e) => return ApiError::Other(anyhow::anyhow!(e)).into_response(),
    };
    Json(json!({
        "html": rendered.get("html").cloned().unwrap_or(Value::Null),
        "subject": rendered.get("subject").cloned().unwrap_or(Value::Null),
        "locale": locale,
        "locale_label": LOCALE_LABEL.iter().find(|(k, _)| *k == locale).map(|(_, v)| *v).unwrap_or(locale),
        "to": person.email,
        "percentage": percentage,
        "valid_days": valid_days,
        "blocked_reason": block_reason(person.email.as_deref(), nl),
    }))
    .into_response()
}

/// `renderEmailViaStorefront` — `POST {storefront}/api/internal/email/render`.
async fn render(state: &AppState, body: &Value) -> Result<Value, String> {
    let var = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let (Some(base), Some(secret)) = (var("STOREFRONT_INTERNAL_URL").or_else(|| var("STOREFRONT_PUBLIC_URL")), var("SERVICE_PAIR_SECRET").or_else(|| var("REVALIDATE_SECRET"))) else {
        return Err("E-mailová služba storefrontu není nastavená.".into());
    };
    let url = format!("{}/api/internal/email/render", base.trim_end_matches('/'));
    let res = state.http.post(&url).bearer_auth(secret).json(body).timeout(StdDuration::from_secs(30)).send().await.map_err(|e| format!("E-mailová služba storefrontu neodpovídá ({url}): {e}"))?;
    let status = res.status();
    let v: Value = res.json().await.map_err(|_| format!("E-mailová služba vrátila neplatnou odpověď ({url})."))?;
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    Ok(v)
}
