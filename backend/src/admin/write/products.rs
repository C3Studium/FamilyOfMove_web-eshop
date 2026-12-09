//! Výrobky a varianty — `updateProductsWorkflow`, `createProductsWorkflow`,
//! `deleteProductsWorkflow`, `updateProductVariantsWorkflow`, `batchProductVariantsWorkflow`
//! (jen `update`) z `@medusajs/core-flows` 2.18 a modul výrobků (`deepUpdate`).
//!
//! Účinek v databázi (ověřeno `tools/admin-write-check.mjs`):
//! - skalární pole výrobku: zapíše se jen změna (+ `updated_at`); `metadata` se slučuje
//!   (`mergeMetadata`: `""` klíč smaže), `is_giftcard: true` vypne `discountable`,
//! - `categories` / `tags`: pivot tabulky se přepíšou na nový seznam (natvrdo),
//! - `images`: obrázky mimo seznam se smažou natvrdo, ostatní dostanou `rank` podle pořadí,
//!   nové `img_…`,
//! - `sales_channels` / `shipping_profile_id`: staré odkazy měkce smazat, nové `upsert`,
//! - ceny varianty: základní ceny sady (bez ceníků) — s `id` upravit, bez `id` založit,
//!   ostatní smazat natvrdo (`updatePriceSets_`); varianta dostane `updated_at`,
//! - smazání výrobku: vše měkce (varianty, obrázky, možnosti, odkazy, sady cen + ceny,
//!   skladové položky + úrovně).
//!
//! Bez Medusy (`rs/fwd-products`): neplatné tělo → 400 `invalid_data` s krátkou hláškou;
//! chyby modulu (handle, možnosti, varianty, sklad) s texty Medusy; chyby databáze přes
//! `wdb::medusa_db_error` (obsazený handle/SKU, neexistující kategorie/kolekce/typ).
//! Úprava výrobku umí i `option_ids` a `variants` (`deepUpdate`: varianty mimo seznam
//! natvrdo pryč, nové bez skladu, ceny `upsertVariantPrices`); založení i možnosti
//! s `id` + `value_ids`, ceny s pravidly a množstvím, `inventory_items`; dávka variant
//! `create` / `update` / `delete`. Jádro: `prodmod.rs`.

use std::{collections::HashSet, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{
    events::{self, Event},
    prodmod,
    wdb::{self, s, Obj},
    Raw,
};
use crate::{
    admin::{catalog::{PRODUCTS, PRODUCT_VARIANTS_OF_PRODUCT}, list_rows, query::QueryError, retrieve_row, single},
    error::{ApiError, ApiResult},
    ids, AppState,
};

/// Neplatné tělo (krátká hláška místo přesného textu validátoru Medusy).
pub fn invalid(msg: impl Into<String>) -> Response {
    ApiError::Invalid(msg.into()).into_response()
}

pub fn not_object() -> Response {
    invalid("Tělo požadavku musí být objekt JSON.")
}

/// Dotaz, který Rust nečte (filtry/řazení mimo podporu).
pub fn unsupported_query() -> ApiError {
    ApiError::Invalid("Tento tvar dotazu (filtr, řazení, pole) Rust nepodporuje.".into())
}

pub fn bad_field(k: &str) -> Response {
    invalid(format!("Neplatné nebo neznámé pole '{k}'."))
}

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/products", post(create))
        .route("/admin/products/{id}", post(update).delete(delete))
        .route("/admin/products/{id}/variants/batch", post(variants_batch))
        .route("/admin/products/{id}/variants/{variant_id}", post(variant_update))
}

pub async fn raw(req: Request) -> Raw {
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap_or_default();
    Raw { method: parts.method, uri: parts.uri, headers: parts.headers, body }
}

// ── kontrola těla ───────────────────────────────────

#[derive(Clone, Copy)]
pub enum T {
    Str,
    NullStr,
    NullNum,
    Num,
    /// `booleanString()` — `true`/`false` i jako text.
    Bool,
    NullRecord,
    IdArr,
    Status,
    /// `[{id?, url}]`
    Images,
    /// `string[]`
    StrArr,
    /// `Record<string, string>`
    StrRecord,
}

pub fn fits(v: &Value, t: T) -> bool {
    match t {
        T::Str => v.is_string(),
        T::NullStr => v.is_string() || v.is_null(),
        T::NullNum => v.is_number() || v.is_null(),
        T::Num => v.is_number(),
        T::Bool => v.is_boolean() || matches!(v.as_str(), Some("true" | "false")),
        T::NullRecord => v.is_object() || v.is_null(),
        T::IdArr => v.as_array().is_some_and(|a| a.iter().all(|x| x.get("id").is_some_and(Value::is_string))),
        T::Status => matches!(v.as_str(), Some("draft" | "proposed" | "published" | "rejected")),
        T::Images => v.as_array().is_some_and(|a| a.iter().all(|i| i.get("url").is_some_and(Value::is_string) && i.get("id").is_none_or(Value::is_string))),
        T::StrArr => v.as_array().is_some_and(|a| a.iter().all(Value::is_string)),
        T::StrRecord => v.as_object().is_some_and(|o| o.values().all(Value::is_string)),
    }
}

pub fn as_bool(v: &Value) -> bool {
    matches!(v, Value::Bool(true)) || v.as_str() == Some("true")
}

/// Všechna pole těla jsou ve schématu a mají správný typ.
pub fn check(body: &Obj, schema: &[(&str, T)]) -> bool {
    body.iter().all(|(k, v)| schema.iter().any(|(n, t)| n == k && fits(v, *t)))
}

const PRODUCT_SCALARS: &[(&str, T)] = &[
    ("title", T::Str),
    ("subtitle", T::NullStr),
    ("description", T::NullStr),
    ("handle", T::Str),
    ("status", T::Status),
    ("thumbnail", T::NullStr),
    ("is_giftcard", T::Bool),
    ("discountable", T::Bool),
    ("weight", T::NullNum),
    ("length", T::NullNum),
    ("height", T::NullNum),
    ("width", T::NullNum),
    ("hs_code", T::NullStr),
    ("mid_code", T::NullStr),
    ("origin_country", T::NullStr),
    ("material", T::NullStr),
    ("collection_id", T::NullStr),
    ("type_id", T::NullStr),
    ("external_id", T::NullStr),
];

pub(super) fn update_schema() -> Vec<(&'static str, T)> {
    let mut s = PRODUCT_SCALARS.to_vec();
    s.extend([("metadata", T::NullRecord), ("categories", T::IdArr), ("tags", T::IdArr), ("sales_channels", T::IdArr), ("shipping_profile_id", T::NullStr), ("images", T::Images), ("option_ids", T::StrArr)]);
    s
}

/// `isValidHandle`: malá písmena / číslice (i Unicode) oddělené jednou pomlčkou.
pub fn is_valid_handle(h: &str) -> bool {
    if h.is_empty() || h.chars().any(|c| c.is_ascii_uppercase()) {
        return false;
    }
    h.split('-').all(|part| !part.is_empty() && part.chars().all(|c| c.is_lowercase() || c.is_numeric() || (c.is_alphabetic() && !c.is_uppercase())))
}

/// `toHandle` (Medusa): malá písmena, `ß` → `ss`, jen písmena/číslice/mezery/`_`/`-`,
/// mezery a `_` → `-`.
pub fn to_handle(v: &str) -> String {
    let lower = v.to_lowercase().replace('ß', "ss");
    let kept: String = lower.chars().filter(|c| c.is_alphanumeric() || c.is_whitespace() || *c == '_' || *c == '-').collect();
    let mut out = String::new();
    let mut prev_dash = false;
    for c in kept.chars() {
        let c = if c.is_whitespace() || c == '_' { '-' } else { c };
        if c == '-' {
            if prev_dash {
                continue;
            }
            prev_dash = true;
        } else {
            prev_dash = false;
        }
        out.push(c);
    }
    out.trim_matches('-').to_string()
}

/// `mergeMetadata`: klíče přes staré, `""` klíč smaže.
pub fn merge_metadata(old: Option<&Value>, new: &Map<String, Value>) -> Value {
    let mut m = old.and_then(Value::as_object).cloned().unwrap_or_default();
    for (k, v) in new {
        if v.as_str() == Some("") {
            m.remove(k);
        } else {
            m.insert(k.clone(), v.clone());
        }
    }
    Value::Object(m)
}

// ── odpověď ───────────────────────────────────────────────────────────────────

/// `refetchEntity("product")` s `fields` z dotazu.
pub(super) async fn product_response(state: &AppState, id: &str, raw: &Raw) -> Response {
    match retrieve_row(state, &PRODUCTS, id, &raw.query(), &[]).await {
        Ok(Some(v)) => single("product", v),
        // `refetchEntity` nic nenašel → `{ product: undefined }` = `{}`.
        Ok(None) => Json(json!({})).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported_query().into_response(),
    }
}

// ── úprava výrobku ──────────────────────────────────────────────────────────────

/// Ceny varianty v úpravě (`AdminUpdateVariantPrice`).
fn update_prices_ok(v: &Value) -> bool {
    v.as_array().is_some_and(|a| {
        a.iter().all(|p| {
            p.as_object().is_some_and(|o| {
                o.iter().all(|(k, v)| match k.as_str() {
                    "id" | "currency_code" => v.is_string(),
                    "amount" => v.is_number(),
                    "min_quantity" | "max_quantity" => v.is_number() || v.is_null(),
                    "rules" => fits(v, T::StrRecord),
                    _ => true,
                })
            })
        })
    })
}

/// Ceny varianty při zakládání (`AdminCreateVariantPrice`).
fn create_prices_ok(v: &Value) -> bool {
    update_prices_ok(v) && v.as_array().is_some_and(|a| a.iter().all(|p| p.get("currency_code").is_some() && p.get("amount").is_some()))
}

/// `UpdateProductVariant` (strict): první špatné pole.
fn variant_update_bad(body: &Obj, id_required: bool) -> Option<String> {
    if id_required && !body.get("id").is_some_and(Value::is_string) {
        return Some("id".into());
    }
    body.iter()
        .find(|(k, v)| {
            !match k.as_str() {
                "prices" => update_prices_ok(v),
                "id" => v.is_string(),
                "options" => fits(v, T::StrRecord),
                _ => VARIANT_UPDATE.iter().any(|(n, t)| n == k && fits(v, *t)),
            }
        })
        .map(|(k, _)| k.clone())
}

/// `CreateProductVariant` (strict): první špatné pole.
pub(super) fn variant_create_bad(body: &Obj) -> Option<String> {
    if !body.get("title").is_some_and(Value::is_string) {
        return Some("title".into());
    }
    if !body.get("prices").is_some_and(create_prices_ok) {
        return Some("prices".into());
    }
    body.iter()
        .find(|(k, v)| {
            !match k.as_str() {
                "prices" => true,
                "options" => fits(v, T::StrRecord),
                "inventory_items" => v.as_array().is_some_and(|a| {
                    a.iter().all(|i| i.get("inventory_item_id").is_some_and(Value::is_string) && i.get("required_quantity").is_some_and(Value::is_number))
                }),
                _ => VARIANT_CREATE.iter().any(|(n, t)| n == k && fits(v, *t)),
            }
        })
        .map(|(k, _)| k.clone())
}

/// Tělo úpravy výrobku (`AdminUpdateProduct`): první špatné pole.
fn update_bad(body: &Obj) -> Option<String> {
    for (k, v) in body {
        let ok = match k.as_str() {
            "variants" => v.as_array().is_some_and(|a| a.iter().all(|x| x.as_object().is_some_and(|o| variant_update_bad(o, false).is_none()))),
            _ => update_schema().iter().any(|(n, t)| n == k && fits(v, *t)),
        };
        if !ok {
            return Some(k.clone());
        }
    }
    None
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    if body.contains_key("options") {
        return invalid("The 'options' property was removed in version 2.16.0. Please remove it from your request payload.");
    }
    if let Some(k) = update_bad(&body) {
        return bad_field(&k);
    }
    match update_product(&state, &id, &body).await {
        Ok(Some(events)) => {
            events::emit(&state, events);
            product_response(&state, &id, &raw).await
        }
        Ok(None) => ApiError::NotFound(format!("Product with id \"{id}\" not found")).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Ponecháno pro volající (sady): úpravu teď Rust zvládne celou, chyby vrátí `update_product`.
#[allow(dead_code)] // volají sady (`rs/feat-admin`)
pub(super) async fn supported_update(_state: &AppState, _id: &str, _body: &Obj) -> bool {
    true
}

/// `isValidHandle` s hláškou Medusy (`validateProductPayload`).
fn check_handle(body: &Obj) -> ApiResult<()> {
    match body.get("handle").and_then(Value::as_str) {
        Some(h) if !h.is_empty() && !is_valid_handle(h) => Err(ApiError::Invalid(format!("Invalid product handle '{h}'. It must contain URL safe characters"))),
        _ => Ok(()),
    }
}

/// Zápis úpravy (`updateProductsWorkflow` s `selector: {id}`); `None` = výrobek neexistuje.
/// Vrací události k vydání.
pub async fn update_product(state: &AppState, id: &str, body: &Obj) -> ApiResult<Option<Vec<Event>>> {
    update_product_tx(state, id, body).await.map_err(wdb::medusa_db_error)
}

async fn update_product_tx(state: &AppState, id: &str, body: &Obj) -> ApiResult<Option<Vec<Event>>> {
    let mut tx = state.db.begin().await?;
    let Some(current) = wdb::get(&mut tx, "product", id).await?.filter(|p| p.get("deleted_at").is_none_or(Value::is_null)) else {
        return Ok(None);
    };
    let pid = id.to_string();

    // `option_ids` (`computeOptionLinkChanges`): nové přiřadit hned, staré odebrat až po variantách.
    let option_ids: Option<Vec<String>> = body.get("option_ids").map(|v| prodmod::strings_of(Some(v)));
    let variants_in: Option<Vec<Obj>> = body.get("variants").map(|v| prodmod::objects(Some(v)));
    let mut unlink: Vec<String> = Vec::new();
    if let Some(oids) = &option_ids {
        let found = wdb::strings(&mut tx, "select id from product_option where id = any($1) and deleted_at is null", oids).await?;
        let missing: Vec<String> = oids.iter().filter(|o| !found.contains(o)).cloned().collect();
        if !missing.is_empty() {
            return Err(ApiError::Invalid(format!("Some product options were not found: [{}]", missing.join(", "))));
        }
        let existing: Vec<String> = prodmod::product_options(&mut tx, &pid).await?.into_iter().map(|o| o.id).collect();
        let mut link: Vec<(String, Option<Vec<String>>)> = Vec::new();
        for o in oids {
            if !existing.contains(o) && !link.iter().any(|(x, _)| x == o) {
                link.push((o.clone(), None));
            }
        }
        unlink = existing.iter().filter(|e| !oids.contains(e)).cloned().collect();
        prodmod::add_options(&mut tx, &pid, &link).await?;
    }
    check_handle(body)?;

    // Varianty (`deepUpdate`): ověřit možnosti, upravit / založit, ostatní natvrdo pryč.
    let previous_variants: Vec<String> = if variants_in.is_some() {
        wdb::strings(&mut tx, "select id from product_variant where product_id = $1[1] and deleted_at is null order by id", std::slice::from_ref(&pid)).await?
    } else {
        Vec::new()
    };
    let mut final_ids: Vec<String> = Vec::new();
    if let Some(vs) = &variants_in {
        let opts = prodmod::product_options(&mut tx, &pid).await?;
        let allowed = prodmod::allowed_values(&mut tx, &pid).await?;
        let for_validation: Vec<prodmod::Opt> = match &option_ids {
            Some(oids) => opts.iter().filter(|o| oids.contains(&o.id)).cloned().collect(),
            None => opts.clone(),
        };
        let mut resolved: Vec<Option<Vec<String>>> = Vec::new();
        for v in vs {
            resolved.push(prodmod::assign_options(v, &for_validation, allowed.as_ref())?);
        }
        // `checkIfVariantsHaveUniqueOptionsCombinations`.
        for i in 0..vs.len() {
            for j in i + 1..vs.len() {
                let (Some(a), b) = (&resolved[i], &resolved[j]) else { continue };
                let Some(b) = b else { return Err(ApiError::Other(anyhow::anyhow!("varianta bez možností ve srovnání kombinací"))) };
                if a.iter().all(|x| b.contains(x)) {
                    let t = |k: usize| vs[k].get("title").map(crate::body::js_string).unwrap_or_else(|| "undefined".into());
                    return Err(ApiError::Invalid(format!("Variant \"{}\" has same combination of option values as \"{}\".", t(i), t(j))));
                }
            }
        }
        for (v, vals) in vs.iter().zip(&resolved) {
            match s(v, "id").filter(|x| previous_variants.iter().any(|p| p == x)) {
                Some(vid) => {
                    let cur = wdb::get(&mut tx, "product_variant", vid).await?.unwrap_or_default();
                    let mut ch = Obj::new();
                    for (k, _) in VARIANT_UPDATE {
                        if let Some(x) = v.get(*k) {
                            let x = if matches!(*k, "allow_backorder" | "manage_inventory") { Value::Bool(as_bool(x)) } else { x.clone() };
                            ch.insert((*k).to_string(), x);
                        }
                    }
                    wdb::update(&mut tx, "product_variant", &cur, &ch).await?;
                    if let Some(vals) = vals {
                        sqlx::query("delete from product_variant_option where variant_id = $1").bind(vid).execute(&mut *tx).await?;
                        for ov in vals {
                            sqlx::query("insert into product_variant_option (variant_id, option_value_id) values ($1, $2)").bind(vid).bind(ov).execute(&mut *tx).await?;
                        }
                    }
                    final_ids.push(vid.to_string());
                }
                None => {
                    // Nová varianta přímo v modulu: výchozí hodnoty modelu, bez skladu.
                    let mut row = v.clone();
                    row.remove("prices");
                    row.remove("options");
                    final_ids.push(prodmod::insert_variant(&mut tx, &pid, &row, vals.as_deref(), false).await?);
                }
            }
        }
        // Varianty mimo seznam: `orphanRemoval` = DELETE.
        let orphans: Vec<String> = previous_variants.iter().filter(|p| !final_ids.contains(p)).cloned().collect();
        wdb::hard_delete_ids(&mut tx, "product_variant", &orphans).await?;
    }

    let mut changes = Obj::new();
    for (k, _) in PRODUCT_SCALARS {
        if let Some(v) = body.get(*k) {
            let v = match k {
                &"is_giftcard" | &"discountable" => Value::Bool(as_bool(v)),
                _ => v.clone(),
            };
            changes.insert((*k).to_string(), v);
        }
    }
    if changes.get("is_giftcard") == Some(&Value::Bool(true)) {
        changes.insert("discountable".into(), Value::Bool(false));
    }
    if let Some(m) = body.get("metadata") {
        // `isPresent(metadata)` → sloučit; `{}` / `null` → přiřadit beze změny.
        let v = match m.as_object() {
            Some(o) if !o.is_empty() => merge_metadata(current.get("metadata"), o),
            _ => m.clone(),
        };
        changes.insert("metadata".into(), v);
    }
    wdb::update(&mut tx, "product", &current, &changes).await?;

    // Kategorie a štítky — pivot bez časů.
    for (key, table, col) in [("categories", "product_category_product", "product_category_id"), ("tags", "product_tags", "product_tag_id")] {
        let Some(a) = body.get(key).and_then(Value::as_array) else { continue };
        let want: Vec<String> = a.iter().filter_map(|x| x.get("id").and_then(Value::as_str).map(String::from)).collect();
        let have = wdb::strings(&mut tx, &format!("select {col} from {table} where product_id = $1[1]"), std::slice::from_ref(&pid)).await?;
        let remove: Vec<String> = have.iter().filter(|h| !want.contains(h)).cloned().collect();
        if !remove.is_empty() {
            sqlx::query(&format!("delete from {table} where product_id = $1 and {col} = any($2)")).bind(id).bind(&remove).execute(&mut *tx).await?;
        }
        let mut seen = HashSet::new();
        for w in want.iter().filter(|w| !have.contains(w)) {
            if seen.insert(w.clone()) {
                sqlx::query(&format!("insert into {table} (product_id, {col}) values ($1, $2)")).bind(id).bind(w).execute(&mut *tx).await?;
            }
        }
    }

    // Obrázky: pořadí = rank, chybějící natvrdo pryč, nové `img_…`.
    if let Some(a) = body.get("images").and_then(Value::as_array) {
        let have = wdb::rows(&mut tx, "select * from image where product_id = $1[1] and deleted_at is null", std::slice::from_ref(&pid)).await?;
        let mut keep = HashSet::new();
        for (i, img) in a.iter().enumerate() {
            let url = img.get("url").and_then(Value::as_str).unwrap_or("");
            let existing = img.get("id").and_then(Value::as_str).and_then(|iid| have.iter().find(|h| s(h, "id") == Some(iid)));
            match existing {
                Some(h) => {
                    keep.insert(s(h, "id").unwrap_or("").to_string());
                    let mut ch = Obj::new();
                    ch.insert("rank".into(), json!(i));
                    ch.insert("url".into(), json!(url));
                    wdb::update(&mut tx, "image", h, &ch).await?;
                }
                None => {
                    let mut row = Obj::new();
                    row.insert("id".into(), json!(ids::entity_id("img")));
                    row.insert("url".into(), json!(url));
                    row.insert("rank".into(), json!(i));
                    row.insert("product_id".into(), json!(id));
                    row.insert("metadata".into(), Value::Null);
                    wdb::insert(&mut tx, "image", &row).await?;
                }
            }
        }
        let gone: Vec<String> = have.iter().filter_map(|h| s(h, "id")).filter(|i| !keep.contains(*i)).map(String::from).collect();
        wdb::hard_delete_ids(&mut tx, "image", &gone).await?;
    }

    // Odebrané možnosti (bez kontroly variant, když přišly i varianty).
    if !unlink.is_empty() {
        prodmod::remove_options(&mut tx, &pid, &unlink, variants_in.is_none()).await?;
    }

    // Varianty: sklad u `manage_inventory: false`, ceny (`upsertVariantPricesWorkflow`).
    if let Some(vs) = &variants_in {
        for v in vs {
            if let Some(vid) = s(v, "id") {
                if v.get("manage_inventory") == Some(&Value::Bool(false)) {
                    prodmod::dismiss_inventory(&mut tx, vid).await?;
                }
            }
        }
        let removed: Vec<String> = previous_variants.iter().filter(|p| !final_ids.contains(p)).cloned().collect();
        prodmod::remove_variant_links(&mut tx, &removed).await?;
        for (v, vid) in vs.iter().zip(&final_ids) {
            let prices = v.get("prices").and_then(Value::as_array);
            if previous_variants.contains(vid) {
                if let (Some(prices), Some(ps)) = (prices, prodmod::price_set_of(&mut tx, vid).await?) {
                    prodmod::update_price_set(&mut tx, &ps, prices).await?;
                }
            } else {
                let ps = prodmod::create_price_set(&mut tx, prices.map(Vec::as_slice).unwrap_or(&[])).await?;
                wdb::link_create(&mut tx, "product_variant_price_set", "pvps", ("variant_id", vid), ("price_set_id", &ps), &Obj::new()).await?;
            }
        }
    }

    // Prodejní kanály: všechny staré odkazy pryč (měkce), nové upsert.
    if let Some(a) = body.get("sales_channels").and_then(Value::as_array) {
        let have = wdb::strings(&mut tx, "select sales_channel_id from product_sales_channel where product_id = $1[1] and deleted_at is null", std::slice::from_ref(&pid)).await?;
        for sc in &have {
            wdb::link_dismiss(&mut tx, "product_sales_channel", ("product_id", id), ("sales_channel_id", sc)).await?;
        }
        for sc in a.iter().filter_map(|x| x.get("id").and_then(Value::as_str)) {
            wdb::link_create(&mut tx, "product_sales_channel", "prodsc", ("product_id", id), ("sales_channel_id", sc), &Obj::new()).await?;
        }
    }
    if let Some(v) = body.get("shipping_profile_id") {
        let have = wdb::strings(&mut tx, "select shipping_profile_id from product_shipping_profile where product_id = $1[1] and deleted_at is null", std::slice::from_ref(&pid)).await?;
        for sp in &have {
            wdb::link_dismiss(&mut tx, "product_shipping_profile", ("product_id", id), ("shipping_profile_id", sp)).await?;
        }
        if let Some(sp) = v.as_str() {
            wdb::link_create(&mut tx, "product_shipping_profile", "prodsp", ("product_id", id), ("shipping_profile_id", sp), &Obj::new()).await?;
        }
    }

    // Háček `productsUpdated` projektu: název balíčku = název výrobku.
    sync_bundle_title(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Some(vec![Event::new("product.updated", vec![id.to_string()])]))
}

/// `workflows/hooks/sync-bundle-product-title.ts`.
async fn sync_bundle_title(tx: &mut sqlx::PgConnection, product_id: &str) -> ApiResult<()> {
    let rows = wdb::rows(
        tx,
        "select b.id, b.title as bundle_title, p.title from bundledproduct_bundle_product_product l
           join bundle b on b.id = l.bundle_id and b.deleted_at is null
           join product p on p.id = l.product_id
          where l.product_id = $1[1] and l.deleted_at is null",
        &[product_id.to_string()],
    )
    .await?;
    for r in rows {
        if let (Some(bid), Some(t)) = (s(&r, "id"), s(&r, "title")) {
            if !t.is_empty() && s(&r, "bundle_title") != Some(t) {
                sqlx::query("update bundle set title = $2, updated_at = now() where id = $1").bind(bid).bind(t).execute(&mut *tx).await?;
            }
        }
    }
    Ok(())
}

// ── smazání výrobku ─────────────────────────────────────────────────────────────

async fn delete(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    // Odkazy sad (sada ↔ výrobek, položka ↔ výrobek) zruší `delete_product` jako
    // `removeRemoteLink` Medusy; odkaz položky na pevnou variantu zůstává (Medusa ho nekaskáduje).
    let _ = &raw;
    match delete_product(&state, &id).await {
        Ok(ev) => {
            events::emit(&state, ev);
            Json(json!({ "id": id, "object": "product", "deleted": true })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

/// `deleteProductsWorkflow` pro jeden výrobek.
pub async fn delete_product(state: &AppState, id: &str) -> ApiResult<Vec<Event>> {
    let mut tx = state.db.begin().await?;
    let pid = [id.to_string()];
    let variants = wdb::strings(&mut tx, "select id from product_variant where product_id = $1[1] and deleted_at is null", &pid).await?;
    // Skladové položky jen těch variant, které žádná jiná varianta nepoužívá.
    let items = wdb::strings(
        &mut tx,
        "select distinct l.inventory_item_id from product_variant_inventory_item l join product_variant v on v.id = l.variant_id
          where v.product_id = $1[1] and v.deleted_at is null and v.manage_inventory and l.deleted_at is null
            and not exists (select 1 from product_variant_inventory_item o join product_variant ov on ov.id = o.variant_id
                             where o.inventory_item_id = l.inventory_item_id and o.deleted_at is null and ov.deleted_at is null
                               and ov.product_id <> $1[1])",
        &pid,
    )
    .await?;
    // `validateInventoryDeleteStep`: položka s rezervací se smazat nesmí.
    prodmod::inventory_to_delete(&mut tx, &variants).await?;
    // deleteInventoryItemWorkflow: úrovně a položky měkce.
    let levels = wdb::strings(&mut tx, "select id from inventory_level where inventory_item_id = any($1) and deleted_at is null", &items).await?;
    wdb::soft_delete_ids(&mut tx, "inventory_level", &levels).await?;
    wdb::soft_delete_ids(&mut tx, "inventory_item", &items).await?;
    // Odkazy výrobku a variant (removeRemoteLink) + kaskáda sady cen.
    let psets = wdb::strings(&mut tx, "select price_set_id from product_variant_price_set where variant_id = any($1) and deleted_at is null", &variants).await?;
    for (table, col, keys) in [
        ("product_sales_channel", "product_id", &pid[..]),
        ("product_shipping_profile", "product_id", &pid[..]),
        // Sady (`bundle ↔ product`, `bundle_item ↔ product`): jen podle výrobku.
        ("bundledproduct_bundle_product_product", "product_id", &pid[..]),
        ("bundledproduct_bundle_item_product_product", "product_id", &pid[..]),
        ("product_variant_price_set", "variant_id", &variants[..]),
        ("product_variant_inventory_item", "variant_id", &variants[..]),
    ] {
        let ids = wdb::strings(&mut tx, &format!("select id from {table} where {col} = any($1) and deleted_at is null"), keys).await?;
        wdb::soft_delete_ids(&mut tx, table, &ids).await?;
    }
    let prices = wdb::strings(&mut tx, "select id from price where price_set_id = any($1) and deleted_at is null", &psets).await?;
    wdb::soft_delete_ids(&mut tx, "price", &prices).await?;
    let rules = wdb::strings(&mut tx, "select id from price_rule where price_id = any($1) and deleted_at is null", &prices).await?;
    wdb::soft_delete_ids(&mut tx, "price_rule", &rules).await?;
    wdb::soft_delete_ids(&mut tx, "price_set", &psets).await?;
    // softDeleteProducts: výrobek, varianty, obrázky, pivoty možností.
    let images = wdb::strings(&mut tx, "select id from image where product_id = $1[1] and deleted_at is null", &pid).await?;
    wdb::soft_delete_ids(&mut tx, "image", &images).await?;
    wdb::soft_delete_ids(&mut tx, "product_variant", &variants).await?;
    let ppo = wdb::strings(&mut tx, "select id from product_product_option where product_id = $1[1] and deleted_at is null", &pid).await?;
    let ppov = wdb::strings(&mut tx, "select id from product_product_option_value where product_product_option_id = any($1) and deleted_at is null", &ppo).await?;
    wdb::soft_delete_ids(&mut tx, "product_product_option_value", &ppov).await?;
    wdb::soft_delete_ids(&mut tx, "product_product_option", &ppo).await?;
    // Výlučné možnosti (`is_exclusive`) i s hodnotami.
    let opts = wdb::strings(
        &mut tx,
        "select o.id from product_option o join product_product_option l on l.product_option_id = o.id
          where l.product_id = $1[1] and o.is_exclusive and o.deleted_at is null",
        &pid,
    )
    .await?;
    let vals = wdb::strings(&mut tx, "select id from product_option_value where option_id = any($1) and deleted_at is null", &opts).await?;
    wdb::soft_delete_ids(&mut tx, "product_option_value", &vals).await?;
    wdb::soft_delete_ids(&mut tx, "product_option", &opts).await?;
    wdb::soft_delete_ids(&mut tx, "product", &pid).await?;
    tx.commit().await?;
    Ok(vec![Event::new("product.deleted", pid.to_vec())])
}

// ── založení výrobku ────────────────────────────────────────────────────────────

const VARIANT_CREATE: &[(&str, T)] = &[
    ("title", T::Str),
    ("sku", T::NullStr),
    ("ean", T::NullStr),
    ("upc", T::NullStr),
    ("barcode", T::NullStr),
    ("hs_code", T::NullStr),
    ("mid_code", T::NullStr),
    ("allow_backorder", T::Bool),
    ("manage_inventory", T::Bool),
    ("variant_rank", T::Num),
    ("weight", T::NullNum),
    ("length", T::NullNum),
    ("height", T::NullNum),
    ("width", T::NullNum),
    ("origin_country", T::NullStr),
    ("material", T::NullStr),
    ("metadata", T::NullRecord),
];

/// `CreateProduct` (strict): první špatné pole.
fn create_bad(body: &Obj) -> Option<String> {
    if !body.get("title").is_some_and(Value::is_string) {
        return Some("title".into());
    }
    let mut schema = PRODUCT_SCALARS.to_vec();
    schema.retain(|(k, _)| *k != "status");
    schema.extend([
        ("metadata", T::NullRecord),
        ("categories", T::IdArr),
        ("tags", T::IdArr),
        ("sales_channels", T::IdArr),
        ("shipping_profile_id", T::Str),
    ]);
    for (k, v) in body {
        let ok = match k.as_str() {
            "status" => v.is_null() || fits(v, T::Status),
            "images" => v.as_array().is_some_and(|a| a.iter().all(|i| i.get("url").is_some_and(Value::is_string))),
            // `AdminCreateProductOption` nebo `{id, value_ids?}`.
            "options" => v.as_array().is_some_and(|a| {
                a.iter().all(|o| {
                    let Some(m) = o.as_object() else { return false };
                    let create = m.get("title").is_some_and(Value::is_string)
                        && m.get("values").is_some_and(|x| fits(x, T::StrArr))
                        && m.iter().all(|(k, v)| match k.as_str() {
                            "title" | "values" => true,
                            "ranks" => v.as_object().is_some_and(|r| r.values().all(Value::is_number)),
                            "is_exclusive" => v.is_boolean(),
                            "metadata" => v.is_object() || v.is_null(),
                            _ => false,
                        });
                    let link = m.get("id").is_some_and(Value::is_string) && m.get("value_ids").is_none_or(|x| fits(x, T::StrArr));
                    create || link
                })
            }),
            "variants" => v.as_array().is_some_and(|a| a.iter().all(|x| x.as_object().is_some_and(|o| variant_create_bad(o).is_none()))),
            _ => schema.iter().any(|(n, t)| n == k && fits(v, *t)),
        };
        if !ok {
            return Some(k.clone());
        }
    }
    None
}

/// Tělo založení projde validací (sady volají před `create_product`).
#[allow(dead_code)] // volají sady (`rs/feat-admin`)
pub(super) fn create_supported(body: &Obj) -> bool {
    let mut b = body.clone();
    b.remove("additional_data");
    create_bad(&b).is_none()
}

async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    if let Some(k) = create_bad(&body) {
        return bad_field(&k);
    }
    match create_product(&state, &body).await {
        Ok(Some((id, ev))) => {
            events::emit(&state, ev);
            product_response(&state, &id, &raw).await
        }
        Ok(None) => ApiError::Invalid("Výrobek se nepodařilo založit.".into()).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Ponecháno pro volající (sady): cíle ověří zápis sám (chyby Medusy).
#[allow(dead_code)] // volají sady (`rs/feat-admin`)
pub(super) async fn create_targets_exist(_state: &AppState, _body: &Obj) -> bool {
    true
}

/// Řádek `price` (+ pravidla) přes `normalizePrices` (ceník = `price_list`).
pub async fn insert_price(tx: &mut sqlx::PgConnection, price_set: &str, p: &Value, price_list: Option<&str>) -> ApiResult<String> {
    Ok(prodmod::insert_prices(tx, price_set, std::slice::from_ref(p), price_list).await?.into_iter().next().unwrap_or_default())
}

/// `createProductsWorkflow` pro jeden výrobek (`createProducts_` + odkazy +
/// `createProductVariantsWorkflow`). `Some` vždy (Option kvůli volajícím).
pub(super) async fn create_product(state: &AppState, body: &Obj) -> ApiResult<Option<(String, Vec<Event>)>> {
    create_product_tx(state, body).await.map_err(wdb::medusa_db_error)
}

async fn create_product_tx(state: &AppState, body: &Obj) -> ApiResult<Option<(String, Vec<Event>)>> {
    let title = body.get("title").and_then(Value::as_str).unwrap_or("").to_string();
    let options = prodmod::objects(body.get("options"));
    // `validateProductInputStep`
    if options.is_empty() {
        return Err(ApiError::Invalid(format!("Product options are not provided for: [{title}].")));
    }
    let mut tx = state.db.begin().await?;
    // Existující možnosti (`{id, value_ids?}`).
    let existing_ids: Vec<String> = options.iter().filter_map(|o| s(o, "id").map(String::from)).collect();
    if !existing_ids.is_empty() {
        let found = wdb::strings(&mut tx, "select id from product_option where id = any($1) and deleted_at is null", &existing_ids).await?;
        let missing: Vec<String> = existing_ids.iter().filter(|i| !found.contains(i)).cloned().collect();
        if !missing.is_empty() {
            return Err(ApiError::Invalid(format!("Some product options were not found: [{}]", missing.join(", "))));
        }
    }
    let handle = match body.get("handle").and_then(Value::as_str) {
        Some(h) if !h.is_empty() => h.to_string(),
        _ => to_handle(&title),
    };
    if !handle.is_empty() && !is_valid_handle(&handle) {
        return Err(ApiError::Invalid(format!("Invalid product handle '{handle}'. It must contain URL safe characters")));
    }
    if title.is_empty() {
        return Err(ApiError::Invalid("Product title is required".into()));
    }
    let mut seen = HashSet::new();
    let dups: Vec<String> = existing_ids.iter().filter(|i| !seen.insert((*i).clone())).cloned().collect();
    if !dups.is_empty() {
        return Err(ApiError::Invalid(format!("Product \"{title}\" has duplicate option assignments: [{}]", dups.join(", "))));
    }
    let tag_ids: Vec<String> = prodmod::objects(body.get("tags")).iter().filter_map(|t| s(t, "id").map(String::from)).collect();
    if !tag_ids.is_empty() {
        let found = wdb::strings(&mut tx, "select id from product_tag where id = any($1) and deleted_at is null", &tag_ids).await?;
        if let Some(t) = tag_ids.iter().find(|t| !found.contains(t)) {
            return Err(ApiError::Invalid(format!("Tag with id {t} not found. Please create the tag before associating it with the product.")));
        }
    }

    let pid = ids::entity_id("prod");
    let mut row = Obj::new();
    row.insert("id".into(), json!(pid));
    row.insert("title".into(), json!(title));
    row.insert("handle".into(), json!(handle));
    row.insert("subtitle".into(), body.get("subtitle").cloned().unwrap_or(Value::Null));
    row.insert("description".into(), body.get("description").cloned().unwrap_or(Value::Null));
    let is_giftcard = body.get("is_giftcard").map(as_bool).unwrap_or(false);
    row.insert("is_giftcard".into(), json!(is_giftcard));
    row.insert("discountable".into(), json!(if is_giftcard { false } else { body.get("discountable").map(as_bool).unwrap_or(true) }));
    row.insert("status".into(), json!(body.get("status").and_then(Value::as_str).unwrap_or("draft")));
    let images: Vec<String> = body.get("images").and_then(Value::as_array).map(|a| a.iter().filter_map(|i| i.get("url").and_then(Value::as_str).map(String::from)).collect()).unwrap_or_default();
    let thumbnail = body.get("thumbnail").and_then(Value::as_str).filter(|t| !t.is_empty()).map(String::from).or_else(|| images.first().cloned());
    row.insert("thumbnail".into(), thumbnail.map(Value::String).unwrap_or(Value::Null));
    for k in ["weight", "length", "height", "width", "hs_code", "mid_code", "origin_country", "material", "collection_id", "type_id", "external_id"] {
        row.insert(k.into(), body.get(k).cloned().unwrap_or(Value::Null));
    }
    row.insert("metadata".into(), body.get("metadata").cloned().unwrap_or(Value::Null));
    wdb::insert(&mut tx, "product", &row).await?;
    for (i, url) in images.iter().enumerate() {
        let mut r = Obj::new();
        r.insert("id".into(), json!(ids::entity_id("img")));
        r.insert("url".into(), json!(url));
        r.insert("rank".into(), json!(i));
        r.insert("product_id".into(), json!(pid));
        r.insert("metadata".into(), Value::Null);
        wdb::insert(&mut tx, "image", &r).await?;
    }
    for (key, table, col) in [("categories", "product_category_product", "product_category_id"), ("tags", "product_tags", "product_tag_id")] {
        let mut seen = HashSet::new();
        for c in body.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(|x| x.get("id").and_then(Value::as_str)) {
            if seen.insert(c.to_string()) {
                sqlx::query(&format!("insert into {table} (product_id, {col}) values ($1, $2)")).bind(&pid).bind(c).execute(&mut *tx).await?;
            }
        }
    }
    // Možnosti: nové (výlučné, `is_exclusive` výchozí true) a existující s `value_ids`.
    let mut pairs: Vec<(String, Option<Vec<String>>)> = Vec::new();
    for o in options.iter().filter(|o| o.contains_key("id")) {
        pairs.push((s(o, "id").unwrap_or("").to_string(), o.get("value_ids").map(|v| prodmod::strings_of(Some(v)))));
    }
    for o in options.iter().filter(|o| !o.contains_key("id")) {
        let oid = prodmod::create_option(&mut tx, o, true).await?;
        pairs.push((oid, None));
    }
    prodmod::add_options(&mut tx, &pid, &pairs).await?;
    // Kanály a profil dopravy.
    for sc in body.get("sales_channels").and_then(Value::as_array).into_iter().flatten().filter_map(|x| x.get("id").and_then(Value::as_str)) {
        wdb::link_create(&mut tx, "product_sales_channel", "prodsc", ("product_id", &pid), ("sales_channel_id", sc), &Obj::new()).await?;
    }
    if let Some(sp) = body.get("shipping_profile_id").and_then(Value::as_str) {
        wdb::link_create(&mut tx, "product_shipping_profile", "prodsp", ("product_id", &pid), ("shipping_profile_id", sp), &Obj::new()).await?;
    }
    let variants = prodmod::objects(body.get("variants"));
    let variant_ids = prodmod::create_variants(&mut tx, &pid, &variants).await?;
    tx.commit().await?;
    let mut ev = Vec::new();
    if !variant_ids.is_empty() {
        ev.push(Event::new("product-variant.created", variant_ids));
    }
    ev.push(Event::new("product.created", vec![pid.clone()]));
    Ok(Some((pid, ev)))
}

// ── varianty ───────────────────────────────────────────────────────────────────

const VARIANT_UPDATE: &[(&str, T)] = &[
    ("title", T::Str),
    ("sku", T::NullStr),
    ("ean", T::NullStr),
    ("upc", T::NullStr),
    ("barcode", T::NullStr),
    ("hs_code", T::NullStr),
    ("mid_code", T::NullStr),
    ("thumbnail", T::NullStr),
    ("allow_backorder", T::Bool),
    ("manage_inventory", T::Bool),
    ("variant_rank", T::Num),
    ("weight", T::NullNum),
    ("length", T::NullNum),
    ("height", T::NullNum),
    ("width", T::NullNum),
    ("origin_country", T::NullStr),
    ("material", T::NullStr),
    ("metadata", T::NullRecord),
];

/// `POST /admin/products/:id/variants/:variant_id` — `updateProductVariantsWorkflow`
/// se `selector: {id, product_id}`: varianta jiného výrobku / neexistující = nic se nezmění.
async fn variant_update(State(state): State<Arc<AppState>>, Path((pid, vid)): Path<(String, String)>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    if let Some(k) = variant_update_bad(&body, false) {
        return bad_field(&k);
    }
    let r: ApiResult<bool> = async {
        let mut tx = state.db.begin().await?;
        let exists: bool = sqlx::query_scalar("select exists (select 1 from product_variant where id = $1 and product_id = $2 and deleted_at is null)")
            .bind(&vid)
            .bind(&pid)
            .fetch_one(&mut *tx)
            .await?;
        if !exists {
            return Ok(false);
        }
        let mut u = body.clone();
        u.insert("id".into(), json!(vid));
        prodmod::update_variants(&mut tx, &[u]).await?;
        tx.commit().await?;
        Ok(true)
    }
    .await;
    match r.map_err(wdb::medusa_db_error) {
        Ok(true) => events::emit(&state, vec![Event::new("product-variant.updated", vec![vid])]),
        Ok(false) => {}
        Err(e) => return e.into_response(),
    }
    product_response(&state, &pid, &raw).await
}

/// `POST /admin/products/:id/variants/batch` — `batchProductVariantsWorkflow`
/// (`create`, `update` s `product_id` výrobku, `delete`).
async fn variants_batch(State(state): State<Arc<AppState>>, Path(pid): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return not_object() };
    for (k, v) in &body {
        let ok = match k.as_str() {
            "create" => v.as_array().is_some_and(|a| a.iter().all(|x| x.as_object().is_some_and(|o| variant_create_bad(o).is_none()))),
            "update" => v.as_array().is_some_and(|a| a.iter().all(|x| x.as_object().is_some_and(|o| variant_update_bad(o, true).is_none()))),
            "delete" => fits(v, T::StrArr),
            _ => false,
        };
        if !ok {
            return bad_field(k);
        }
    }
    let creates = prodmod::objects(body.get("create"));
    let mut updates = prodmod::objects(body.get("update"));
    for u in &mut updates {
        u.insert("product_id".into(), json!(pid));
    }
    let deletes = prodmod::strings_of(body.get("delete"));
    let r: ApiResult<(Vec<String>, Vec<String>)> = async {
        let mut tx = state.db.begin().await?;
        let created = prodmod::create_variants(&mut tx, &pid, &creates).await?;
        let updated = prodmod::update_variants(&mut tx, &updates).await?;
        prodmod::delete_variants(&mut tx, &deletes).await?;
        tx.commit().await?;
        Ok((created, updated))
    }
    .await;
    let (created, updated) = match r.map_err(wdb::medusa_db_error) {
        Ok(x) => x,
        Err(e) => return e.into_response(),
    };
    if !created.is_empty() {
        events::emit(&state, vec![Event::new("product-variant.created", created.clone())]);
    }
    if !updated.is_empty() {
        events::emit(&state, vec![Event::new("product-variant.updated", updated.clone())]);
    }
    if !deletes.is_empty() {
        events::emit(&state, vec![Event::new("product-variant.deleted", deletes.clone())]);
    }
    // Odpověď: varianty s poli z dotazu (`refetchBatchVariants`).
    let fetch = |ids: Vec<String>| {
        let state = state.clone();
        let q = raw.query();
        async move {
            if ids.is_empty() {
                return Ok(Vec::new());
            }
            let list = ids.iter().map(|v| format!("'{}'", v.replace('\'', "''"))).collect::<Vec<_>>().join(",");
            let mut q = q;
            q.push(("limit".into(), "1000".into()));
            match list_rows(&state, &PRODUCT_VARIANTS_OF_PRODUCT, &q, Some(format!("{{a}}.id in ({list})"))).await {
                Ok((items, ..)) => Ok(items),
                Err(QueryError::Api(e)) => Err(e),
                Err(QueryError::Unsupported) => Err(unsupported_query()),
            }
        }
    };
    let created = match fetch(created).await {
        Ok(x) => x,
        Err(e) => return e.into_response(),
    };
    let updated = match fetch(updated).await {
        Ok(x) => x,
        Err(e) => return e.into_response(),
    };
    Json(json!({ "created": created, "updated": updated, "deleted": { "ids": deletes, "object": "variant", "deleted": true } })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles() {
        assert!(is_valid_handle("hrnek-modry-2"));
        assert!(is_valid_handle("hrnek-modrý"));
        assert!(!is_valid_handle("Hrnek"));
        assert!(!is_valid_handle("a--b"));
        assert_eq!(to_handle("Hrnek s uchem – modrý"), "hrnek-s-uchem-modrý");
        assert_eq!(to_handle("aw3x Hrnek"), "aw3x-hrnek");
    }

    #[test]
    fn metadata_merge() {
        let old = json!({ "a": 1, "b": 2 });
        let new = json!({ "b": "", "c": 3 });
        assert_eq!(merge_metadata(Some(&old), new.as_object().unwrap()), json!({ "a": 1, "c": 3 }));
    }
}
