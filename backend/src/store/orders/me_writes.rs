//! Zápisy účtu zákazníka, které chtěl storefront bez Medusy (díl „feat-store“):
//!
//! - `POST /store/customers/me/photo` / `DELETE` — profilová fotka (`lib/customer-photo.ts`
//!   `setCustomerPhoto` / `removeCustomerPhoto`): base64 (i s `data:`), nejvýš 1 MB, typ podle
//!   prvních bajtů (JPEG / PNG / WEBP), soubor `profil.<přípona>` do veřejného úložiště
//!   (`upload::create_file_with_key` = modul `minio-file`), řádek `customer_photo` (jeden na
//!   zákazníka), starý soubor pryč až po uložení řádku. Tělo nad 2 MB = 413 jako `bodyParser`.
//! - Oblíbené (`api/store/customers/me/wishlists/**`, workflow `create-wishlist`,
//!   `create-wishlist-item`, `delete-wishlist-item`): založení seznamu, přidání a odebrání
//!   varianty (měkké smazání), sdílecí token (`share`, JWT s `wishlist_id`) a čtení sdíleného
//!   seznamu `GET /store/wishlists/:token`.
//!
//! **Záměrná oprava** (`GET /store/wishlists/:token`): Medusa token jen dekóduje (`jwt.decode`,
//! bez ověření podpisu) — kdokoli si vyrobí token s cizím `wishlist_id`. Rust ověří podpis
//! i platnost (`jwt::verify`); neplatný token = 400 „Invalid token“ (Medusa 500 / cizí seznam).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Map, Value};

use crate::{auth::context::AuthContext, db::row_json, error::ApiError, keys::PublishableKey, AppState};

type Obj = Map<String, Value>;

const NO_CHANNEL: &str = "At least one sales channel ID is required to be associated with the publishable API key in the request header.";
/// `bodyParser: { sizeLimit: "2mb" }` (knihovna `bytes`: 2 × 1024 × 1024).
const PHOTO_BODY_LIMIT: usize = 2 * 1024 * 1024;
/// `CUSTOMER_PHOTO_MAX_BYTES`.
const PHOTO_MAX_BYTES: usize = 1024 * 1024;

fn unauthorized() -> Response {
    (StatusCode::UNAUTHORIZED, Json(json!({ "message": "Unauthorized" }))).into_response()
}

/// Chyba mimo `MedusaError` (obyčejné `Error` / `TypeError` ve workflow) → 500 jako error handler Medusy.
fn unknown() -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "code": "unknown_error", "type": "unknown_error", "message": "An unknown error occurred." }))).into_response()
}

async fn body_of(req: Request) -> Result<axum::body::Bytes, Response> {
    axum::body::to_bytes(req.into_body(), 64 * 1024 * 1024).await.map_err(|_| unknown())
}

/// První prodejní kanál klíče (`publishable_key_context.sales_channel_ids[0]`).
fn channel_of(key: Option<&PublishableKey>) -> Result<String, Response> {
    key.and_then(|k| k.sales_channel_ids.first().cloned()).ok_or_else(|| ApiError::Invalid(NO_CHANNEL.into()).into_response())
}

// ── oblíbené ────────────────────────────────────────────────────────────────────

/// `query.graph({ entity: "wishlist", fields: ["*", "items.*", "items.product_variant.*"] })` —
/// první seznam podle sloupce (`customer_id` / `id`). Varianta nese i `product: { id }`
/// (odkaz MikroORM na výrobek, který `*` vrací vedle `product_id`).
pub async fn wishlist_graph(db: &sqlx::PgPool, column: &str, value: &str) -> Result<Option<Value>, sqlx::Error> {
    let col = if column == "id" { "id" } else { "customer_id" };
    let Some(list) = sqlx::query(&format!("select * from wishlist where {col} = $1 and deleted_at is null limit 1")).bind(value).fetch_optional(db).await? else {
        return Ok(None);
    };
    let mut list: Obj = row_json(&list);
    let wid = list.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let items: Vec<Obj> = sqlx::query("select * from wishlist_item where wishlist_id = $1 and deleted_at is null").bind(&wid).fetch_all(db).await?.iter().map(row_json).collect();
    let vids: Vec<String> = items.iter().filter_map(|i| i.get("product_variant_id").and_then(Value::as_str).map(String::from)).collect();
    let variants: Vec<Obj> = sqlx::query("select * from product_variant where id = any($1) and deleted_at is null")
        .bind(&vids)
        .fetch_all(db)
        .await?
        .iter()
        .map(|r| {
            let mut v = row_json(r);
            let product = match v.get("product_id") {
                Some(Value::String(p)) => json!({ "id": p }),
                _ => Value::Null,
            };
            v.insert("product".into(), product);
            v
        })
        .collect();
    let items: Vec<Value> = items
        .into_iter()
        .map(|mut i| {
            let v = variants.iter().find(|v| v.get("id") == i.get("product_variant_id")).cloned().map(Value::Object).unwrap_or(Value::Null);
            i.insert("product_variant".into(), v);
            Value::Object(i)
        })
        .collect();
    list.insert("items".into(), Value::Array(items));
    Ok(Some(Value::Object(list)))
}

/// `POST /store/customers/me/wishlists` — `createWishlistWorkflow`.
pub async fn create_wishlist(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, key: Option<Extension<PublishableKey>>) -> Response {
    let customer = ctx.actor_id().to_string();
    if customer.is_empty() {
        return unauthorized();
    }
    let channel = match channel_of(key.as_deref()) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let r: Result<Response, ApiError> = async {
        // `validateCustomerCreateWishlistStep`: seznam v JAKÉMKOLI kanálu = už má (404 jako Medusa).
        if sqlx::query("select 1 from wishlist where customer_id = $1 and deleted_at is null limit 1").bind(&customer).fetch_optional(&state.db).await?.is_some() {
            return Ok(ApiError::NotFound("Customer already has a wishlist".into()).into_response());
        }
        if sqlx::query("select 1 from customer where id = $1 and deleted_at is null").bind(&customer).fetch_optional(&state.db).await?.is_none() {
            return Ok(ApiError::Invalid("Specified customer was not found".into()).into_response());
        }
        let id = crate::ids::ulid();
        let row = sqlx::query("insert into wishlist (id, customer_id, sales_channel_id, created_at, updated_at) values ($1, $2, $3, now(), now()) returning *")
            .bind(&id)
            .bind(&customer)
            .bind(&channel)
            .fetch_one(&state.db)
            .await?;
        // `createWishlists` vrací novou entitu s prázdnou kolekcí položek.
        let mut w = row_json(&row);
        w.insert("items".into(), json!([]));
        Ok(Json(json!({ "wishlist": w })).into_response())
    }
    .await;
    r.unwrap_or_else(IntoResponse::into_response)
}

/// `POST /store/customers/me/wishlists/items {variant_id}` — `createWishlistItemWorkflow`.
pub async fn add_item(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, key: Option<Extension<PublishableKey>>, req: Request) -> Response {
    let channel = match channel_of(key.as_deref()) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let body = match body_of(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    // `PostStoreCreateWishlistItem.safeParse(req.body)` — jinak holé `{message}` (route `res.status(400)`).
    let parsed: Value = if body.iter().all(u8::is_ascii_whitespace) { json!({}) } else { serde_json::from_slice(&body).unwrap_or(Value::Null) };
    let Some(variant_id) = parsed.as_object().and_then(|o| o.get("variant_id")).and_then(Value::as_str).map(str::to_string) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "Invalid request body" }))).into_response();
    };
    let customer = ctx.actor_id().to_string();
    let r: Result<Response, ApiError> = async {
        let Some(list) = wishlist_graph(&state.db, "customer_id", &customer).await? else {
            return Ok(ApiError::NotFound("No wishlist found for this customer".into()).into_response());
        };
        // `validateWishlistSalesChannelStep` hází obyčejné `Error` → 500.
        if list.get("sales_channel_id").and_then(Value::as_str) != Some(channel.as_str()) {
            return Ok(unknown());
        }
        let items = list.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        if items.iter().any(|i| i.get("product_variant_id").and_then(Value::as_str) == Some(variant_id.as_str())) {
            return Ok(ApiError::Invalid("Variant is already in wishlist".into()).into_response());
        }
        // `query.graph({ entity: "variant", fields: ["product.sales_channels.*"] })`: varianta
        // neexistuje = `data[0].product` na `undefined` → TypeError → 500.
        let Some(v) = sqlx::query("select product_id from product_variant where id = $1 and deleted_at is null").bind(&variant_id).fetch_optional(&state.db).await? else {
            return Ok(unknown());
        };
        let product_id: Option<String> = sqlx::Row::try_get(&v, "product_id").ok().flatten();
        let in_channel = match product_id {
            Some(p) => sqlx::query(
                "select 1 from product_sales_channel l join product p on p.id = l.product_id and p.deleted_at is null
                  join sales_channel s on s.id = l.sales_channel_id and s.deleted_at is null
                  where l.product_id = $1 and l.sales_channel_id = $2 and l.deleted_at is null limit 1",
            )
            .bind(&p)
            .bind(&channel)
            .fetch_optional(&state.db)
            .await?
            .is_some(),
            None => false,
        };
        if !in_channel {
            return Ok(ApiError::Invalid("Variant is not available in the specified sales channel".into()).into_response());
        }
        let wid = list.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        sqlx::query("insert into wishlist_item (id, product_variant_id, wishlist_id, created_at, updated_at) values ($1, $2, $3, now(), now())")
            .bind(crate::ids::ulid())
            .bind(&variant_id)
            .bind(&wid)
            .execute(&state.db)
            .await?;
        let fresh = wishlist_graph(&state.db, "id", &wid).await?;
        Ok(Json(json!({ "wishlist": fresh })).into_response())
    }
    .await;
    r.unwrap_or_else(IntoResponse::into_response)
}

/// `DELETE /store/customers/me/wishlists/items/:id` — `deleteWishlistItemWorkflow` (měkké smazání).
pub async fn remove_item(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, Path(item_id): Path<String>) -> Response {
    let customer = ctx.actor_id().to_string();
    let r: Result<Response, ApiError> = async {
        let Some(list) = wishlist_graph(&state.db, "customer_id", &customer).await? else {
            return Ok(ApiError::NotFound("No wishlist found for this customer".into()).into_response());
        };
        let items = list.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        if !items.iter().any(|i| i.get("id").and_then(Value::as_str) == Some(item_id.as_str())) {
            return Ok(ApiError::Invalid("Item does not exist in customer's wishlist".into()).into_response());
        }
        sqlx::query("update wishlist_item set deleted_at = now(), updated_at = now() where id = $1 and deleted_at is null").bind(&item_id).execute(&state.db).await?;
        let wid = list.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let fresh = wishlist_graph(&state.db, "id", &wid).await?;
        Ok(Json(json!({ "wishlist": fresh })).into_response())
    }
    .await;
    r.unwrap_or_else(IntoResponse::into_response)
}

/// `POST /store/customers/me/wishlists/share` — `jwt.sign({ wishlist_id }, jwtSecret, { expiresIn })`.
pub async fn share(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, key: Option<Extension<PublishableKey>>) -> Response {
    let channel = match channel_of(key.as_deref()) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let customer = ctx.actor_id().to_string();
    let row = match sqlx::query("select id, sales_channel_id from wishlist where customer_id = $1 and deleted_at is null limit 1").bind(&customer).fetch_optional(&state.db).await {
        Ok(r) => r,
        Err(e) => return ApiError::from(e).into_response(),
    };
    let Some(row) = row else {
        return ApiError::NotFound("No wishlist found for customer".into()).into_response();
    };
    let w = row_json(&row);
    if w.get("sales_channel_id").and_then(Value::as_str) != Some(channel.as_str()) {
        return ApiError::Invalid("Wishlist does not belong to the specified sales channel".into()).into_response();
    }
    let mut claims = Obj::new();
    claims.insert("wishlist_id".into(), w.get("id").cloned().unwrap_or(Value::Null));
    let expires = if state.cfg.jwt_expires_in.trim().is_empty() { "7d".to_string() } else { state.cfg.jwt_expires_in.clone() };
    let token = crate::auth::jwt::issue(claims, &state.cfg.jwt_secret, &expires, None);
    Json(json!({ "token": token })).into_response()
}

/// `GET /store/wishlists/:token` — sdílený seznam (podpis ověřený, viz hlavička).
pub async fn shared(State(state): State<Arc<AppState>>, key: Option<Extension<PublishableKey>>, Path(token): Path<String>) -> Response {
    let channel = match channel_of(key.as_deref()) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let id = crate::auth::jwt::verify(&token, &state.cfg.jwt_secret).ok().and_then(|c| c.get("wishlist_id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string));
    let Some(id) = id else {
        return ApiError::Invalid("Invalid token".into()).into_response();
    };
    match wishlist_graph(&state.db, "id", &id).await {
        Err(e) => ApiError::from(e).into_response(),
        Ok(None) => ApiError::NotFound("No wishlist found".into()).into_response(),
        Ok(Some(w)) if w.get("sales_channel_id").and_then(Value::as_str) != Some(channel.as_str()) => {
            ApiError::Invalid("Wishlist does not belong to the request's sales channel".into()).into_response()
        }
        Ok(Some(w)) => Json(json!({ "wishlist": w })).into_response(),
    }
}

// ── profilová fotka ─────────────────────────────────────────────────────────────

/// `Buffer.from(text, "base64")` v Node: obě abecedy (`+/` i `-_`), neplatné znaky se
/// přeskočí, `=` dekódování ukončí; neúplná čtveřice dá, co z ní jde.
pub fn node_base64(text: &str) -> Vec<u8> {
    let val = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => (c - b'A') as u32,
            b'a'..=b'z' => (c - b'a' + 26) as u32,
            b'0'..=b'9' => (c - b'0' + 52) as u32,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        })
    };
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut n) = (0u32, 0u8);
    for &c in text.as_bytes() {
        if c == b'=' {
            break;
        }
        let Some(v) = val(c) else { continue };
        acc = (acc << 6) | v;
        n += 1;
        if n == 4 {
            out.extend_from_slice(&[(acc >> 16) as u8, (acc >> 8) as u8, acc as u8]);
            acc = 0;
            n = 0;
        }
    }
    match n {
        2 => out.push((acc >> 4) as u8),
        3 => out.extend_from_slice(&[(acc >> 10) as u8, (acc >> 2) as u8]),
        _ => {}
    }
    out
}

/// `sniffImage` — typ podle prvních bajtů.
pub fn sniff_image(b: &[u8]) -> Option<(&'static str, &'static str)> {
    if b.len() > 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff {
        return Some(("image/jpeg", "jpg"));
    }
    if b.len() > 8 && b[..8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] {
        return Some(("image/png", "png"));
    }
    if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    None
}

fn view_of(row: &Obj) -> Value {
    match row.get("url").and_then(Value::as_str) {
        Some(u) if !u.is_empty() => json!({ "url": u, "updated_at": row.get("updated_at").cloned().unwrap_or(Value::Null) }),
        _ => Value::Null,
    }
}

/// `POST /store/customers/me/photo {data}` — `setCustomerPhoto`.
pub async fn photo_upload(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, req: Request) -> Response {
    let body = match body_of(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    if body.len() > PHOTO_BODY_LIMIT {
        // `bodyParser` odmítne tělo dřív, než se dostane k zapisovači deníku — v deníku nic.
        let mut r = (StatusCode::PAYLOAD_TOO_LARGE, Json(json!({ "message": "request entity too large", "type": "unknown_error" }))).into_response();
        r.extensions_mut().insert(super::denik::Zapsano);
        return r;
    }
    let parsed: Value = if body.iter().all(u8::is_ascii_whitespace) { json!({}) } else { serde_json::from_slice(&body).unwrap_or(Value::Null) };
    let customer = ctx.actor_id().to_string();
    // `decodeCustomerPhoto`.
    let raw = parsed.get("data").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let payload = if raw.starts_with("data:") { raw.find(',').map(|i| &raw[i + 1..]).unwrap_or(raw) } else { raw };
    if payload.is_empty() {
        return ApiError::Invalid("Vyberte prosím fotku.".into()).into_response();
    }
    let bytes = node_base64(payload);
    if bytes.len() > PHOTO_MAX_BYTES {
        return ApiError::Invalid("Fotka je příliš velká — vyberte prosím menší než 1 MB.".into()).into_response();
    }
    let Some((mime, ext)) = sniff_image(&bytes) else {
        return ApiError::Invalid("Vyberte prosím fotku ve formátu JPG, PNG nebo WEBP.".into()).into_response();
    };
    let r: Result<Value, ApiError> = async {
        let before = sqlx::query("select * from customer_photo where customer_id = $1 and deleted_at is null limit 1").bind(&customer).fetch_optional(&state.db).await?.map(|r| row_json(&r));
        let old_file = before.as_ref().and_then(|b| b.get("file_id")).and_then(Value::as_str).map(str::to_string);
        let (file_id, url) = super::upload::create_file_with_key(&state.http, &format!("profil.{ext}"), mime, bytes, false).await.map_err(ApiError::Other)?;
        let saved = match &before {
            Some(b) => {
                sqlx::query("update customer_photo set customer_id = $2, file_id = $3, url = $4, updated_at = now() where id = $1 returning *")
                    .bind(b.get("id").and_then(Value::as_str))
                    .bind(&customer)
                    .bind(&file_id)
                    .bind(&url)
                    .fetch_one(&state.db)
                    .await
            }
            None => {
                sqlx::query("insert into customer_photo (id, customer_id, file_id, url, created_at, updated_at) values ($1, $2, $3, $4, now(), now()) returning *")
                    .bind(crate::ids::entity_id("cphoto"))
                    .bind(&customer)
                    .bind(&file_id)
                    .bind(&url)
                    .fetch_one(&state.db)
                    .await
            }
        };
        let pctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
        let saved = match saved {
            Ok(r) => row_json(&r),
            Err(e) => {
                // Zápis řádku selhal: nový soubor uklidit, stará fotka platí dál.
                let _ = crate::integrations::s3::delete_file(&pctx, &file_id).await;
                return Err(e.into());
            }
        };
        if let Some(old) = old_file.filter(|o| *o != file_id) {
            if let Err(e) = crate::integrations::s3::delete_file(&pctx, &old).await {
                tracing::warn!("[customer-photo] Starou fotku {old} se nepodařilo smazat: {e}");
            }
        }
        Ok(view_of(&saved))
    }
    .await;
    match r {
        Ok(photo) => Json(json!({ "photo": photo })).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `DELETE /store/customers/me/photo` — `removeCustomerPhoto`: napřed soubor, pak řádek (natvrdo).
pub async fn photo_remove(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>) -> Response {
    let customer = ctx.actor_id().to_string();
    let r: Result<(), ApiError> = async {
        let Some(row) = sqlx::query("select * from customer_photo where customer_id = $1 and deleted_at is null limit 1").bind(&customer).fetch_optional(&state.db).await?.map(|r| row_json(&r)) else {
            return Ok(());
        };
        let pctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
        crate::integrations::s3::delete_file(&pctx, row.get("file_id").and_then(Value::as_str).unwrap_or("")).await.map_err(ApiError::Other)?;
        sqlx::query("delete from customer_photo where id = $1").bind(row.get("id").and_then(Value::as_str)).execute(&state.db).await?;
        Ok(())
    }
    .await;
    match r {
        Ok(()) => Json(json!({ "photo": null })).into_response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_jako_node() {
        assert_eq!(node_base64("aGVsbG8="), b"hello");
        assert_eq!(node_base64("aGVs bG8"), b"hello");
        assert_eq!(node_base64("aGV*sbG8"), b"hello");
        assert_eq!(node_base64("_-8"), vec![0xff, 0xef]);
        assert_eq!(node_base64("aGVsbG8=AAAA"), b"hello");
        assert_eq!(node_base64("a"), Vec::<u8>::new());
    }

    #[test]
    fn typ_fotky() {
        assert_eq!(sniff_image(&[0xff, 0xd8, 0xff, 0xe0]), Some(("image/jpeg", "jpg")));
        assert_eq!(sniff_image(b"RIFF\0\0\0\0WEBPVP8 "), Some(("image/webp", "webp")));
        assert_eq!(sniff_image(b"hello"), None);
    }
}
