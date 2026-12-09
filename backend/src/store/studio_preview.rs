//! `GET /store/studio-preview` — ukázková data pro náhled ve Studiu (ValeCMS).
//! Přepis `backend/src/api/store/studio-preview/route.ts` + `backend/src/lib/studio-preview.ts`.
//!
//! Volá to jen server storefrontu (`src/app/api/studio/ukazka`) poté, co ověřil redaktora
//! Studia. Odpověď nese podepsané tokeny k objednávkám, rezervaci a poukazům, takže bez
//! důkazu se nevydá nic: hlavička `x-studio-preview` = krátkodobý token administrátorské
//! lišty (`lib/admin-bridge-token.ts`, `ADMIN_BRIDGE_SECRET`) s `email: "studio:…"`
//! a platností nejvýš 5 minut.
//!
//! - bez parametru: nejnovější objednávka, zakázka, rezervace, poukaz, výrobek od každého
//!   druhu, první kategorie a kolekce (`readStudioPreviewData`) — každý dotaz zvlášť,
//!   chyba jednoho = chybí jen jeho ukázka,
//! - `?customer=1`: patnáctiminutový token zákazníka pro stránky účtu,
//! - `?cart=1`: sdílený ukázkový košík (`metadata.preview`, bez e-mailu, týden).

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    cart::project::{is_clearance, is_gift_voucher_product, is_price_on_request},
    db::row_json,
    provoz::customer_email::to_number,
    store::{catalog::query_pairs, orders::access::single_param},
    AppState,
};

type Obj = Map<String, Value>;

const MAX_TTL_SECONDS: i64 = 5 * 60;
const CUSTOMER_TOKEN_TTL: &str = "15m";
const PREVIEW_CART_MAX_AGE_MS: i64 = 7 * 24 * 60 * 60 * 1000;

fn no_store(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

/// `verifyAdminBridgeToken` — `base64url(json).base64url(hmacSha256(json))`, `{email, exp}`.
fn verify_bridge_token(token: &str, secret: &str, now: i64) -> Option<(String, i64)> {
    if token.is_empty() || secret.is_empty() {
        return None;
    }
    let mut parts = token.split('.');
    let (Some(payload), Some(provided), None) = (parts.next(), parts.next(), parts.next()) else { return None };
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(payload.as_bytes());
    let expected = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    if provided.len() != expected.len() || provided.bytes().zip(expected.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) != 0 {
        return None;
    }
    // `Buffer.from(…, "base64")` snese i doplnění `=` — bez něj stačí URL_SAFE_NO_PAD.
    let raw = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let claims: Value = serde_json::from_slice(&raw).ok()?;
    let email = claims.get("email")?.as_str()?.to_string();
    let exp = claims.get("exp")?.as_f64()?;
    if exp * 1000.0 <= (now * 1000) as f64 {
        return None;
    }
    Some((email, exp as i64))
}

pub async fn get(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let secret = std::env::var("ADMIN_BRIDGE_SECRET").unwrap_or_default();
    if secret.is_empty() {
        return no_store(StatusCode::SERVICE_UNAVAILABLE, json!({ "message": "Náhled Studia není nastavený (chybí ADMIN_BRIDGE_SECRET)." }));
    }
    let token = req.headers().get("x-studio-preview").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let now = Utc::now().timestamp();
    match verify_bridge_token(&token, &secret, now) {
        Some((email, exp)) if email.starts_with("studio:") && exp - now <= MAX_TTL_SECONDS => {}
        _ => return no_store(StatusCode::UNAUTHORIZED, json!({ "message": "Neplatný požadavek náhledu." })),
    }
    let raw = query_pairs(&req);
    if single_param(&raw, "customer") == Some("1") {
        let customer = mint_customer(&state).await.unwrap_or_else(|e| {
            tracing::debug!("[studio-preview] token zákazníka: {e}");
            None
        });
        return no_store(StatusCode::OK, json!({ "customer": customer }));
    }
    if single_param(&raw, "cart") == Some("1") {
        // Bez `ENGINE_WRITE` Rust nezakládá — bez košíku stránka ukáže prázdný stav.
        if !state.cfg.writes {
            return no_store(StatusCode::OK, json!({ "cart_id": null }));
        }
        let cart_id = ensure_cart(&state).await.unwrap_or_else(|e| {
            tracing::debug!("[studio-preview] ukázkový košík: {e}");
            None
        });
        return no_store(StatusCode::OK, json!({ "cart_id": cart_id }));
    }
    no_store(StatusCode::OK, read_data(&state).await)
}

// ── výrobky ─────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Default)]
struct PreviewVariant {
    id: String,
    manage_inventory: bool,
    allow_backorder: bool,
    /// Součet `stocked − reserved` přes všechny úrovně skladu.
    available: f64,
}

#[derive(Clone, Debug, Default)]
struct PreviewProduct {
    id: String,
    handle: Option<String>,
    title: Option<String>,
    metadata: Option<Value>,
    sales_channels: Vec<String>,
    variants: Vec<PreviewVariant>,
    has_production_profile: bool,
}

/// `outOfStock` — sledovaný sklad je všude pryč a žádná varianta nejde na objednávku.
fn out_of_stock(variants: &[PreviewVariant]) -> bool {
    let tracked: Vec<&PreviewVariant> = variants.iter().filter(|v| v.manage_inventory).collect();
    if tracked.is_empty() || tracked.iter().any(|v| v.allow_backorder) {
        return false;
    }
    tracked.iter().all(|v| v.available <= 0.0)
}

/// `productKind` — nejkonkrétnější druh vyhrává.
fn product_kind(p: &PreviewProduct) -> &'static str {
    let meta = p.metadata.as_ref();
    if is_gift_voucher_product(meta) {
        return "giftVoucher";
    }
    if is_price_on_request(meta) {
        return "priceOnRequest";
    }
    let mto = meta.and_then(|m| m.get("made_to_order"));
    if mto == Some(&Value::Bool(true)) || mto.and_then(Value::as_str) == Some("true") || p.has_production_profile {
        return "madeToOrder";
    }
    if is_clearance(meta) {
        return "clearance";
    }
    if out_of_stock(&p.variants) {
        return "soldOut";
    }
    "regular"
}

const KINDS: [&str; 6] = ["regular", "madeToOrder", "priceOnRequest", "giftVoucher", "clearance", "soldOut"];

/// `pickProducts` — první výrobek od každého druhu (volající dává od nejnovějšího).
fn pick_products(products: &[PreviewProduct]) -> Value {
    let mut picked: HashMap<&str, String> = HashMap::new();
    for p in products {
        let Some(handle) = p.handle.as_deref().filter(|h| !h.is_empty()) else { continue };
        picked.entry(product_kind(p)).or_insert_with(|| handle.to_string());
    }
    let mut out = Obj::new();
    for k in KINDS {
        out.insert(k.into(), picked.get(k).map(|h| json!(h)).unwrap_or(Value::Null));
    }
    Value::Object(out)
}

/// `readProducts` — publikované výrobky od nejnovějších (500), kanály, varianty se skladem
/// a zapnutý výrobní profil.
async fn read_products(pool: &sqlx::PgPool) -> Result<Vec<PreviewProduct>, sqlx::Error> {
    let rows = sqlx::query(
        "select id, handle, title, metadata from product where deleted_at is null and status = 'published' \
         order by created_at desc limit 500",
    )
    .fetch_all(pool)
    .await?;
    let mut products: Vec<PreviewProduct> = rows
        .iter()
        .map(|r| PreviewProduct {
            id: r.get("id"),
            handle: r.get("handle"),
            title: r.get("title"),
            metadata: r.get("metadata"),
            ..Default::default()
        })
        .collect();
    let ids: Vec<String> = products.iter().map(|p| p.id.clone()).collect();
    let channels = sqlx::query(
        "select psc.product_id, psc.sales_channel_id from product_sales_channel psc \
         join sales_channel sc on sc.id = psc.sales_channel_id and sc.deleted_at is null \
         where psc.product_id = any($1) and psc.deleted_at is null order by psc.created_at, psc.id",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let mut channels_of: HashMap<String, Vec<String>> = HashMap::new();
    for r in &channels {
        channels_of.entry(r.get("product_id")).or_default().push(r.get("sales_channel_id"));
    }
    let variants = sqlx::query(
        "select v.id, v.product_id, coalesce(v.manage_inventory, false) as manage_inventory, coalesce(v.allow_backorder, false) as allow_backorder, \
                coalesce((select sum(coalesce(il.stocked_quantity, 0)::float8 - coalesce(il.reserved_quantity, 0)::float8) \
                            from product_variant_inventory_item pvi \
                            join inventory_item ii on ii.id = pvi.inventory_item_id and ii.deleted_at is null \
                            join inventory_level il on il.inventory_item_id = ii.id and il.deleted_at is null \
                           where pvi.variant_id = v.id and pvi.deleted_at is null), 0)::float8 as available \
           from product_variant v where v.product_id = any($1) and v.deleted_at is null \
          order by v.variant_rank nulls last, v.created_at, v.id",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let mut variants_of: HashMap<String, Vec<PreviewVariant>> = HashMap::new();
    for r in &variants {
        variants_of.entry(r.get("product_id")).or_default().push(PreviewVariant {
            id: r.get("id"),
            manage_inventory: r.get("manage_inventory"),
            allow_backorder: r.get("allow_backorder"),
            available: r.get("available"),
        });
    }
    // Chyba modulu zakázek = žádné profily (`safe(…, new Set())`).
    let profiled: HashSet<String> = sqlx::query_scalar(
        "select product_id from product_production_profile where product_id = any($1) and enabled = true and deleted_at is null limit 1000",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();
    for p in &mut products {
        p.sales_channels = channels_of.remove(&p.id).unwrap_or_default();
        p.variants = variants_of.remove(&p.id).unwrap_or_default();
        p.has_production_profile = profiled.contains(&p.id);
    }
    Ok(products)
}

// ── readStudioPreviewData ───────────────────────────────────────────────────────

fn order_ref(state: &AppState, id: Option<&str>) -> Value {
    match id.filter(|i| !i.is_empty()) {
        Some(id) => json!({ "id": id, "token": crate::store::orders::access::sign_order_token(&state.cfg, id) }),
        None => Value::Null,
    }
}

/// `isAgreedPriceCommission`.
fn is_agreed_price(po: &Obj) -> bool {
    match po.get("line_total").filter(|v| !v.is_null()) {
        Some(v) => to_number(Some(v)) <= 0.005,
        None => to_number(po.get("original_total")) <= 0.005,
    }
}

async fn first_id(pool: &sqlx::PgPool, sql: &str) -> Option<String> {
    sqlx::query_scalar::<_, Option<String>>(sql).fetch_optional(pool).await.ok().flatten().flatten()
}

async fn read_data(state: &AppState) -> Value {
    let pool = &state.db;
    let latest_order = first_id(pool, r#"select id from "order" where deleted_at is null order by created_at desc limit 1"#).await;
    let production: Vec<Obj> = sqlx::query("select * from production_order where deleted_at is null order by created_at desc limit 100")
        .fetch_all(pool)
        .await
        .map(|rows| rows.iter().map(row_json).collect())
        .unwrap_or_default();
    let course = first_id(pool, "select id from course_reservation where deleted_at is null order by created_at desc limit 1")
        .await
        .map(|id| { let token = crate::store::orders::courses::sign_reservation_token(state, &id); json!({ "id": id, "token": token }) })
        .unwrap_or(Value::Null);
    let c = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let voucher_of = |status: &'static str| {
        let c = &c;
        async move {
            let sql = format!("select id from gift_voucher where deleted_at is null and payment_status = '{status}' order by created_at desc limit 1");
            first_id(pool, &sql)
                .await
                .map(|id| { let token = crate::checkout::confirmation::hmac32(c, &format!("gift-voucher:{id}")); json!({ "id": id, "token": token }) })
                .unwrap_or(Value::Null)
        }
    };
    let paid_voucher = voucher_of("paid").await;
    let pending_voucher = voucher_of("pending").await;
    let products = match read_products(pool).await {
        Ok(list) => pick_products(&list),
        Err(_) => pick_products(&[]),
    };
    let category = first_id(
        pool,
        "select handle from product_category where deleted_at is null and is_active = true and parent_category_id is null order by created_at asc limit 1",
    )
    .await;
    let collection = first_id(pool, "select handle from product_collection where deleted_at is null order by created_at asc limit 1").await;
    let po_order = |po: Option<&Obj>| po.and_then(|p| p.get("order_id")).and_then(Value::as_str).map(str::to_string);
    json!({
        "order": order_ref(state, latest_order.as_deref()),
        "commissionOrder": order_ref(state, po_order(production.first()).as_deref()),
        "priceOnRequestOrder": order_ref(state, po_order(production.iter().find(|p| is_agreed_price(p))).as_deref()),
        "awaitingBalanceOrder": order_ref(state, po_order(production.iter().find(|p| p.get("stage").and_then(Value::as_str) == Some("awaiting_balance"))).as_deref()),
        "courseReservation": course,
        "paidVoucher": paid_voucher,
        "pendingVoucher": pending_voucher,
        "products": products,
        "categoryHandle": category,
        "collectionHandle": collection,
    })
}

// ── mintStudioPreviewCustomer ───────────────────────────────────────────────────

/// Token zákazníka s účtem z nejnovější objednávky (ověřený e-mail napřed), 15 minut.
async fn mint_customer(state: &AppState) -> Result<Option<Value>, sqlx::Error> {
    let secret = &state.cfg.jwt_secret;
    if secret.is_empty() {
        return Ok(None);
    }
    let pool = &state.db;
    let orders = sqlx::query(
        r#"select o.id, o.customer_id, c.has_account, c.metadata from "order" o
             left join customer c on c.id = o.customer_id and c.deleted_at is null
            where o.deleted_at is null order by o.created_at desc limit 50"#,
    )
    .fetch_all(pool)
    .await?;
    let identities = sqlx::query("select id, app_metadata from auth_identity where deleted_at is null order by created_at, id").fetch_all(pool).await?;
    let providers = sqlx::query("select auth_identity_id, provider, user_metadata from provider_identity where deleted_at is null order by created_at, id")
        .fetch_all(pool)
        .await?;
    let identity_of = |customer_id: &str| {
        identities.iter().find(|i| {
            i.get::<Option<Value>, _>("app_metadata").and_then(|m| m.get("customer_id").and_then(Value::as_str).map(|s| s == customer_id)).unwrap_or(false)
        })
    };
    // Stabilní řazení: ověřený e-mail (`metadata.email_verified` pravdivé) napřed.
    let verified = |r: &sqlx::postgres::PgRow| {
        let m: Option<Value> = r.get("metadata");
        if m.as_ref().and_then(|m| m.get("email_verified")).is_some_and(crate::store::orders::custom::truthy) {
            0
        } else {
            1
        }
    };
    let mut candidates: Vec<&sqlx::postgres::PgRow> = orders.iter().collect();
    candidates.sort_by_key(|r| verified(r));
    for o in candidates {
        let Some(customer_id) = o.get::<Option<String>, _>("customer_id").filter(|c| !c.is_empty()) else { continue };
        if !o.get::<Option<bool>, _>("has_account").unwrap_or(false) {
            continue;
        }
        let Some(identity) = identity_of(&customer_id) else { continue };
        let identity_id: String = identity.get("id");
        let provider = providers.iter().find(|p| p.get::<String, _>("auth_identity_id") == identity_id);
        let mut app: Obj = identity.get::<Option<Value>, _>("app_metadata").and_then(|v| v.as_object().cloned()).unwrap_or_default();
        app.insert("customer_id".into(), json!(customer_id));
        let mut claims = Obj::new();
        claims.insert("actor_id".into(), json!(customer_id));
        claims.insert("actor_type".into(), json!("customer"));
        claims.insert("auth_identity_id".into(), json!(identity_id));
        if let Some(p) = provider.and_then(|p| p.get::<Option<String>, _>("provider")).filter(|p| !p.is_empty()) {
            claims.insert("auth_provider".into(), json!(p));
        }
        claims.insert("app_metadata".into(), Value::Object(app));
        claims.insert(
            "user_metadata".into(),
            provider.and_then(|p| p.get::<Option<Value>, _>("user_metadata")).filter(|v| !v.is_null()).unwrap_or_else(|| json!({})),
        );
        let token = crate::auth::jwt::issue(claims, secret, CUSTOMER_TOKEN_TTL, None);
        let order_id: String = o.get("id");
        return Ok(Some(json!({ "token": token, "order_id": order_id })));
    }
    Ok(None)
}

// ── ensureStudioPreviewCart ─────────────────────────────────────────────────────

/// Sdílený ukázkový košík, dokud je čerstvý (týden); jinak nový s běžným výrobkem
/// (a zakázkou a cenou po domluvě, jsou-li). Bez e-mailu, `metadata.preview = true`.
async fn ensure_cart(state: &AppState) -> anyhow::Result<Option<String>> {
    let pool = &state.db;
    let existing: Option<String> = async {
        let rows = sqlx::query(
            "select c.id, c.metadata, c.created_at, \
                    (select count(*) from cart_line_item i where i.cart_id = c.id and i.deleted_at is null) as items \
               from cart c where c.deleted_at is null and c.completed_at is null and c.email is null \
              order by c.created_at desc limit 50",
        )
        .fetch_all(pool)
        .await?;
        let now = Utc::now();
        Ok::<_, sqlx::Error>(rows.iter().find_map(|r| {
            let m: Option<Value> = r.get("metadata");
            let m = m.unwrap_or(Value::Null);
            let created: chrono::DateTime<Utc> = r.get("created_at");
            let ok = m.get("preview") == Some(&Value::Bool(true))
                && m.get("preview_source").and_then(Value::as_str) == Some("studio")
                && r.get::<i64, _>("items") > 0
                && (now - created).num_milliseconds() < PREVIEW_CART_MAX_AGE_MS;
            ok.then(|| r.get::<String, _>("id"))
        }))
    }
    .await
    .unwrap_or(None);
    if existing.is_some() {
        return Ok(existing);
    }

    let country = std::env::var("STOREFRONT_COUNTRY").ok().filter(|c| !c.is_empty()).unwrap_or_else(|| "cz".into()).to_lowercase();
    let region: Option<(String, String)> = sqlx::query_as(
        "select r.id, r.currency_code from region r where r.deleted_at is null \
            and exists (select 1 from region_country rc where rc.region_id = r.id and rc.deleted_at is null and lower(rc.iso_2) = $1) \
          order by r.created_at, r.id limit 1",
    )
    .bind(&country)
    .fetch_optional(pool)
    .await?;
    let Some((region_id, currency)) = region else { return Ok(None) };

    let products = read_products(pool).await?;
    let pick = |kind: &str, require_stock: bool| -> Option<(&PreviewProduct, &PreviewVariant)> {
        for p in &products {
            if p.sales_channels.is_empty() || product_kind(p) != kind {
                continue;
            }
            let v = if require_stock {
                p.variants.iter().find(|v| !v.manage_inventory || v.available > 0.0)
            } else {
                p.variants.iter().find(|v| !v.manage_inventory || v.available > 0.0 || v.allow_backorder)
            };
            if let Some(v) = v {
                return Some((p, v));
            }
        }
        None
    };
    let Some(regular) = pick("regular", true).or_else(|| pick("regular", false)) else { return Ok(None) };
    let extras: Vec<(&PreviewProduct, &PreviewVariant)> = [pick("madeToOrder", false), pick("priceOnRequest", false)].into_iter().flatten().collect();
    let sales_channel_id = regular.0.sales_channels[0].clone();

    let input = crate::cart::flows::CreateInput {
        region_id: Some(region_id),
        currency_code: Some(currency),
        sales_channel_id: Some(Some(sales_channel_id.clone())),
        metadata: Some(json!({ "preview": true, "preview_source": "studio", "preview_created_at": crate::db::iso(Utc::now()) })),
        ..Default::default()
    };
    let cart_id = crate::cart::flows::create_cart(pool, &input, None).await.map_err(|e| anyhow::anyhow!("{e}"))?;

    let mut added = 0;
    for (p, v) in std::iter::once(regular).chain(extras) {
        if !p.sales_channels.iter().any(|s| *s == sales_channel_id) {
            continue;
        }
        match crate::cart::routes::custom_add_to_cart(state, &cart_id, &v.id, Some(1.0), None).await {
            Ok(()) => added += 1,
            Err(e) => tracing::warn!("[studio-preview] {} se do ukázkového košíku nevešel: {e}", p.title.as_deref().unwrap_or_default()),
        }
    }
    Ok((added > 0).then_some(cart_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign(claims: &str, secret: &str) -> String {
        let payload = URL_SAFE_NO_PAD.encode(claims);
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        format!("{payload}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
    }

    #[test]
    fn bridge_token() {
        let t = sign(r#"{"email":"studio:redaktor","exp":2000}"#, "s");
        assert_eq!(verify_bridge_token(&t, "s", 1900), Some(("studio:redaktor".into(), 2000)));
        assert_eq!(verify_bridge_token(&t, "s", 2000), None);
        assert_eq!(verify_bridge_token(&t, "x", 1900), None);
        assert_eq!(verify_bridge_token("a.b.c", "s", 1900), None);
    }

    #[test]
    fn kinds() {
        let v = |manage, back, avail| PreviewVariant { id: "v".into(), manage_inventory: manage, allow_backorder: back, available: avail };
        let p = |meta: Value, variants| PreviewProduct { handle: Some("h".into()), metadata: Some(meta), variants, ..Default::default() };
        assert_eq!(product_kind(&p(json!({"gift_voucher": true}), vec![])), "giftVoucher");
        assert_eq!(product_kind(&p(json!({"made_to_order": "true"}), vec![])), "madeToOrder");
        assert_eq!(product_kind(&p(json!({}), vec![v(true, false, 0.0)])), "soldOut");
        assert_eq!(product_kind(&p(json!({}), vec![v(true, true, 0.0)])), "regular");
        assert_eq!(product_kind(&p(json!({}), vec![v(false, false, 0.0)])), "regular");
    }
}
