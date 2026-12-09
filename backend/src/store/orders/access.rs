//! Kdo smí na objednávku — `lib/order-access-link.ts` a `lib/made-to-order/customer-access.ts`.
//!
//! Token z e-mailu = HMAC-SHA256(`order-access:<id>`) pod `JWT_SECRET` (jinak
//! `COOKIE_SECRET`), prvních 32 hex znaků. Nehádatelný, na jinou objednávku nesedí,
//! neexpiruje (pravidla hlídají endpointy). Porovnání v konstantním čase.

use hmac::{Hmac, Mac};
use sha2::Sha256;

use crate::config::Config;

/// Tajemství jako `secret()` v Meduse: `JWT_SECRET || COOKIE_SECRET`.
fn secret(cfg: &Config) -> &str {
    if !cfg.jwt_secret.is_empty() {
        &cfg.jwt_secret
    } else {
        &cfg.cookie_secret
    }
}

pub fn sign_order_token(cfg: &Config, order_id: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret(cfg).as_bytes()).expect("HMAC bere libovolný klíč");
    mac.update(format!("order-access:{order_id}").as_bytes());
    let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
    hex[..32].to_string()
}

/// `verifyOrderAccessToken` — prázdný / jiný token = false.
pub fn verify_order_token(cfg: &Config, order_id: &str, token: Option<&str>) -> bool {
    let Some(token) = token.filter(|t| !t.is_empty()) else { return false };
    let wanted = sign_order_token(cfg, order_id);
    let (a, b) = (token.as_bytes(), wanted.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ── ORDER_ACCESS_STRICT ─────────────────────────────────────────────────────────────────
//
// Medusa (a výchozí Rust) pustí na objednávku každého, kdo zná její id: `/self-service`
// vydá token k e-mailu pro jakékoli id a routy zakázek (`made-to-order/:id/notes|balance|
// cancellation…`) přihlášení nechtějí. Obchod na tom stojí, proto je to výchozí chování.
//
// `ORDER_ACCESS_STRICT=1` díru zavře:
// - `/self-service` vydá token jen přihlášenému vlastníkovi objednávky, nebo hostovi, který
//   prokáže dokončení pokladny: `?cart_id=` košíku, ze kterého objednávka vznikla
//   (`order_cart`), nejpozději 24 h po objednání. Jinak 404 (neprozradit, že id existuje).
//   Host jinak token dostává jen v e-mailu.
// - zakázkové routy chtějí přihlášeného vlastníka, nebo platný token objednávky
//   (`?token=` / `token` v těle), jinak 401.

/// `ORDER_ACCESS_STRICT=1`.
pub fn strict() -> bool {
    std::env::var("ORDER_ACCESS_STRICT").ok().as_deref() == Some("1")
}

/// Jediná hodnota parametru (Express: opakovaný parametr = pole → „žádný“).
pub fn single_param<'a>(raw: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let all: Vec<&String> = raw.iter().filter(|(k, _)| k == name).map(|(_, v)| v).collect();
    match all.as_slice() {
        [one] if !one.is_empty() => Some(one.as_str()),
        _ => None,
    }
}

/// Přihlášený vlastník objednávky?
async fn is_owner(state: &crate::AppState, headers: &axum::http::HeaderMap, order_id: &str) -> crate::error::ApiResult<bool> {
    let customer = super::custom::optional_customer(state, headers).await.ok().flatten();
    let Some(customer) = customer else { return Ok(false) };
    let owner: Option<Option<String>> = sqlx::query_scalar(r#"select customer_id from "order" where id = $1 and deleted_at is null"#)
        .bind(order_id)
        .fetch_optional(&state.db)
        .await?;
    Ok(owner.flatten().as_deref() == Some(customer.as_str()))
}

/// Přísný režim u zakázkových rout: vlastník nebo token objednávky. Bez přísného režimu nic.
pub async fn require_strict_order_access(
    state: &crate::AppState,
    headers: &axum::http::HeaderMap,
    order_id: &str,
    raw: &[(String, String)],
    body: &serde_json::Value,
) -> crate::error::ApiResult<()> {
    if !strict() {
        return Ok(());
    }
    let token = single_param(raw, "token").or_else(|| body.get("token").and_then(serde_json::Value::as_str));
    if verify_order_token(&state.cfg, order_id, token) || is_owner(state, headers, order_id).await? {
        return Ok(());
    }
    Err(crate::error::ApiError::Unauthorized("Přihlaste se prosím, nebo otevřete odkaz z e-mailu k objednávce.".into()))
}

/// Přísný režim u `/self-service`: vlastník, nebo košík, ze kterého objednávka před < 24 h vznikla.
pub async fn self_service_allowed(
    state: &crate::AppState,
    headers: &axum::http::HeaderMap,
    order_id: &str,
    raw: &[(String, String)],
) -> crate::error::ApiResult<bool> {
    if !strict() {
        return Ok(true);
    }
    if is_owner(state, headers, order_id).await? {
        return Ok(true);
    }
    let Some(cart_id) = single_param(raw, "cart_id") else { return Ok(false) };
    let ok: bool = sqlx::query_scalar(
        r#"select exists(select 1 from order_cart oc join "order" o on o.id = oc.order_id
             where oc.order_id = $1 and oc.cart_id = $2 and oc.deleted_at is null
               and o.created_at > now() - interval '24 hours')"#,
    )
    .bind(order_id)
    .bind(cart_id)
    .fetch_one(&state.db)
    .await?;
    Ok(ok)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(secret: &str) -> Config {
        Config {
            database_url: String::new(),
            port: 0,
            jwt_secret: secret.into(),
            cookie_secret: "c".into(),
            store_cors: vec![],
            admin_cors: vec![],
            auth_cors: vec![],
            medusa_url: None,
            studio_url: None,
            studio_key: None,
            writes: false,
            db_is_local: true,
            jwt_expires_in: "30d".into(),
            production: false,
            storefront_public_url: None,
            storefront_internal_url: None,
            storefront_country: "cz".into(),
            service_pair_secret: None,
            store_api_private: false,
        }
    }

    #[test]
    fn token_like_node_crypto() {
        // node -e 'require("crypto").createHmac("sha256","supersecret").update("order-access:order_1").digest("hex").slice(0,32)'
        let c = cfg("supersecret");
        let t = sign_order_token(&c, "order_1");
        assert_eq!(t, "f0918e54c4f5ca36e5c7024d02c36606");
        assert!(verify_order_token(&c, "order_1", Some(&t)));
        assert!(!verify_order_token(&c, "order_2", Some(&t)));
        assert!(!verify_order_token(&c, "order_1", Some("")));
        assert!(!verify_order_token(&c, "order_1", None));
    }
}
