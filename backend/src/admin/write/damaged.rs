//! „Poškozený kus z existujícího produktu“ — `POST /admin/damaged-products`
//! (`api/admin/damaged-products/route.ts`).
//!
//! Zkopíruje zdrojový výrobek (texty, rozměry, kolekce, kategorie, fotky — nebo fotky vady)
//! jako koncept s jednou variantou „Standardní“ za akční cenu; původní cena a popis vady jdou
//! do metadat (`clearance`, `fragile`, `clearance_*`). Založení = `products::create_product`
//! (`createProductsWorkflow`), pak sklad přesně 1 kus na jediném skladu. Žádný ceník/sleva.
//! Tělo mimo `PostDamagedProductSchema` → 400 `invalid_data` s krátkou hláškou.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use sqlx::Row;

use super::{
    events::{self, Event},
    products,
    wdb::{self, Obj},
};
use crate::{db::row_json, error::ApiError, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/damaged-products", post(create))
}

struct Input {
    source_product_id: String,
    source_variant_id: String,
    sale_price: f64,
    original_price: Option<f64>,
    damage: Option<String>,
    images: Option<Vec<String>>,
    title: Option<String>,
}

/// `PostDamagedProductSchema` (striktně jako `validateAndTransformBody`).
fn parse(body: &Value) -> Result<Input, String> {
    let o = body.as_object().ok_or("Tělo požadavku musí být JSON objekt.")?;
    const KEYS: [&str; 7] = ["source_product_id", "source_variant_id", "sale_price", "original_price", "damage", "images", "title"];
    if let Some(k) = o.keys().find(|k| !KEYS.contains(&k.as_str())) {
        return Err(format!("Neznámé pole: {k}"));
    }
    let id = |k: &str| -> Result<String, String> {
        match o.get(k).and_then(Value::as_str) {
            Some(s) if !s.is_empty() => Ok(s.to_string()),
            _ => Err(format!("Pole {k} je povinné.")),
        }
    };
    let positive = |k: &str, required: bool| -> Result<Option<f64>, String> {
        match o.get(k) {
            None if !required => Ok(None),
            Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f > 0.0) => Ok(n.as_f64()),
            _ => Err(format!("Pole {k} musí být kladné číslo.")),
        }
    };
    let source_product_id = id("source_product_id")?;
    let source_variant_id = id("source_variant_id")?;
    let sale_price = positive("sale_price", true)?.unwrap_or(0.0);
    let original_price = positive("original_price", false)?;
    let damage = match o.get("damage") {
        None => None,
        Some(Value::String(s)) if s.trim().encode_utf16().count() <= 2000 => Some(s.trim().to_string()),
        _ => return Err("Popis vady může mít nejvýš 2000 znaků.".into()),
    };
    let images = match o.get("images") {
        None => None,
        Some(Value::Array(a)) => {
            let mut urls = Vec::new();
            for i in a {
                let m = i.as_object().filter(|m| m.keys().all(|k| k == "url")).ok_or("Neplatné fotky (images).")?;
                match m.get("url").and_then(Value::as_str) {
                    Some(u) if !u.is_empty() => urls.push(u.to_string()),
                    _ => return Err("Neplatné fotky (images).".into()),
                }
            }
            Some(urls)
        }
        _ => return Err("Neplatné fotky (images).".into()),
    };
    let title = match o.get("title") {
        None => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        _ => return Err("Název nesmí být prázdný.".into()),
    };
    Ok(Input { source_product_id, source_variant_id, sale_price, original_price, damage, images, title })
}

fn msg(code: StatusCode, m: &str) -> Response {
    (code, Json(json!({ "message": m }))).into_response()
}

async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = products::raw(req).await;
    let body = match crate::body::parse(&raw.body) {
        Ok(b) => b,
        Err(e) => return e.into_response(),
    };
    let input = match parse(&body) {
        Ok(i) => i,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    run(&state, input).await.unwrap_or_else(|e| e.into_response())
}

async fn run(state: &Arc<AppState>, b: Input) -> Result<Response, ApiError> {
    let pool = &state.db;
    let Some(source) = sqlx::query("select * from product where id = $1 and deleted_at is null").bind(&b.source_product_id).fetch_optional(pool).await? else {
        return Ok(msg(StatusCode::NOT_FOUND, "Zdrojový produkt neexistuje."));
    };
    let source = row_json(&source);
    let variant_ok: bool = sqlx::query_scalar("select exists(select 1 from product_variant where id = $1 and product_id = $2 and deleted_at is null)")
        .bind(&b.source_variant_id)
        .bind(&b.source_product_id)
        .fetch_one(pool)
        .await?;
    if !variant_ok {
        return Ok(msg(StatusCode::NOT_FOUND, "Zvolená varianta u zdrojového produktu neexistuje."));
    }
    // `czkAmount(variant)` — první cena v Kč z `variants.prices`.
    let czk: Option<f64> = sqlx::query_scalar(
        "select p.amount::float8 from product_variant_price_set l join price p on p.price_set_id = l.price_set_id and p.deleted_at is null
          where l.variant_id = $1 and l.deleted_at is null and lower(p.currency_code) = 'czk'
          order by (p.price_list_id is not null), p.rules_count, p.id limit 1",
    )
    .bind(&b.source_variant_id)
    .fetch_optional(pool)
    .await?;
    let original_price = b.original_price.or(czk).unwrap_or(b.sale_price);

    // Fotky vady, nebo fotky zdroje, když žádné nedodané.
    let images: Vec<String> = match b.images.filter(|i| !i.is_empty()) {
        Some(i) => i,
        None => sqlx::query_scalar("select url from image where product_id = $1 and deleted_at is null and url <> '' order by rank, id")
            .bind(&b.source_product_id)
            .fetch_all(pool)
            .await?,
    };
    let thumbnail = images.first().cloned().or_else(|| wdb::s(&source, "thumbnail").map(str::to_string));
    let categories: Vec<String> = sqlx::query_scalar("select product_category_id from product_category_product where product_id = $1 order by product_category_id")
        .bind(&b.source_product_id)
        .fetch_all(pool)
        .await?;
    // Prodejní kanál — `createProductsWorkflow` výchozí kanál sám nepřipojí (kus by byl neviditelný).
    let channel: Option<String> = sqlx::query("select default_sales_channel_id from store where deleted_at is null order by id limit 1")
        .fetch_optional(pool)
        .await?
        .and_then(|r| r.get::<Option<String>, _>("default_sales_channel_id"));

    let title = b.title.unwrap_or_else(|| format!("{} — poškozený", wdb::s(&source, "title").unwrap_or("undefined")));
    let mut p = Obj::new();
    p.insert("title".into(), json!(title));
    p.insert("status".into(), json!("draft"));
    if let Some(c) = &channel {
        p.insert("sales_channels".into(), json!([{ "id": c }]));
    }
    for k in ["subtitle", "description", "material", "weight", "length", "height", "width", "hs_code", "mid_code", "origin_country", "collection_id"] {
        if let Some(v) = source.get(k).filter(|v| !v.is_null()) {
            p.insert(k.into(), v.clone());
        }
    }
    p.insert("categories".into(), Value::Array(categories.iter().map(|id| json!({ "id": id })).collect()));
    p.insert("images".into(), Value::Array(images.iter().map(|u| json!({ "url": u })).collect()));
    if let Some(t) = thumbnail {
        p.insert("thumbnail".into(), json!(t));
    }
    p.insert(
        "metadata".into(),
        json!({
            "clearance": true,
            // Poškozený jedinečný kus je z definice křehký (lib/util/fragile).
            "fragile": true,
            "clearance_source_product_id": source.get("id"),
            "clearance_source_variant_id": b.source_variant_id,
            "clearance_original_price": crate::db::num_json(original_price),
            "clearance_damage": b.damage.unwrap_or_default(),
        }),
    );
    p.insert("options".into(), json!([{ "title": "Provedení", "values": ["Standardní"] }]));
    p.insert(
        "variants".into(),
        json!([{
            "title": "Standardní",
            // Jeden fyzický kus: hlídá sklad a neprodává se po vyprodání.
            "manage_inventory": true,
            "allow_backorder": false,
            "options": { "Provedení": "Standardní" },
            "prices": [{ "currency_code": "czk", "amount": crate::db::num_json(b.sale_price) }],
        }]),
    );
    // Stejný název podruhé = stejný handle → unikátní index jako v Meduse (422).
    let handle = products::to_handle(&title);
    let taken: Option<String> = sqlx::query_scalar("select id from product where handle = $1 and deleted_at is null").bind(&handle).fetch_optional(pool).await?;
    if taken.is_some() {
        return Err(ApiError::Duplicate(format!("Product with handle: {handle}, already exists.")));
    }
    let Some((pid, mut ev)) = products::create_product(state, &p).await? else {
        return Err(ApiError::Invalid(format!("Z názvu „{title}“ nejde vytvořit platný handle.")));
    };

    // Skladem přesně 1 kus (jen když je jediný sklad); chyba nevadí, kus už vznikl.
    match stock_one(state, &pid).await {
        Ok(Some(e)) => ev.push(e),
        Ok(None) => {}
        Err(e) => tracing::warn!("[poškozený] skladem 1 se nepodařilo nastavit pro {pid}: {e}"),
    }
    events::emit(state, ev);
    Ok((StatusCode::CREATED, Json(json!({ "product": { "id": pid } }))).into_response())
}

async fn stock_one(state: &AppState, pid: &str) -> anyhow::Result<Option<Event>> {
    let pool = &state.db;
    let item: Option<String> = sqlx::query_scalar(
        "select l.inventory_item_id from product_variant v join product_variant_inventory_item l on l.variant_id = v.id and l.deleted_at is null
          where v.product_id = $1 and v.deleted_at is null order by v.variant_rank, v.id limit 1",
    )
    .bind(pid)
    .fetch_optional(pool)
    .await?;
    let Some(item) = item else { return Ok(None) };
    let locations: Vec<String> = sqlx::query_scalar("select id from stock_location where deleted_at is null order by id limit 2").fetch_all(pool).await?;
    let [location] = locations.as_slice() else { return Ok(None) };
    let level = sqlx::query("select * from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null")
        .bind(&item)
        .bind(location)
        .fetch_optional(pool)
        .await?
        .map(|r| row_json(&r));
    match level {
        Some(level) => {
            let mut ch = Obj::new();
            ch.insert("stocked_quantity".into(), json!(1));
            ch.insert("raw_stocked_quantity".into(), json!({ "value": "1", "precision": 20 }));
            let mut tx = pool.begin().await?;
            wdb::update(&mut tx, "inventory_level", &level, &ch).await?;
            tx.commit().await?;
            Ok(Some(Event::new("inventory-level.updated", vec![wdb::s(&level, "id").unwrap_or("").to_string()])))
        }
        None => {
            let id = events::create_inventory_level(pool, &item, location, 1.0).await?;
            Ok(Some(Event::new("inventory-level.created", vec![id])))
        }
    }
}
