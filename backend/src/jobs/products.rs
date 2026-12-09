//! Zápisy do katalogu, které joby dělají přes workflow Medusy — tady jako jejich
//! účinek v databázi (ověřeno `tools/jobs-check`):
//!
//! - `updateProductsWorkflow` se stavem / metadaty (`update_product`),
//! - `updateSeasonalSelectionWorkflow` (stav, výměna položek akce),
//! - `deleteProductsWorkflow` (`delete_product`: skladové položky, vazby, ceny,
//!   výrobek s variantami a možnostmi — vše měkce, jako Medusa).
//!
//! **Události.** Workflow Medusy vydají `product.updated` / `product.deleted`
//! a na ně v Meduse poslouchají: obnova obchodu (`revalidate-storefront`),
//! slevové kódy (`sync-discountable`), výprodeje (`vyprodej-sync`), výchozí
//! kanál a adresa (`product-shop-defaults`, `product-sku`) a sleva u výrobku
//! (`product-sale-refresh` na `product.deleted`). Rust z nich dělá hned jen
//! obnovu obchodu (`revalidate_storefront`); slevové kódy a výprodeje srovnají
//! joby `sync-discountable` (každou hodinu) a `sync-vyprodeje` (15 min), které
//! jsou na to v Meduse stejně jako pojistka. Kanál a adresu jobem měněný
//! výrobek nepotřebuje (mění se jen stav a metadata).

use anyhow::{bail, Result};
use serde_json::{json, Value};

use crate::{ids, provoz::Ctx};

/// Cesty obchodu, které po změně katalogu zastarají (`CESTY_KATALOGU`).
const CESTY_KATALOGU: &[&str] = &[
    "/[countryCode]/store",
    "/[countryCode]",
    "/[countryCode]/products/[handle]",
    "/[countryCode]/categories/[...category]",
    "/[countryCode]/collections/[handle]",
];

/// `revalidateStorefront` — zaklepe obchodu, ať zahodí uložené stránky katalogu.
/// Nikdy nevyhodí (úklid po zápisu, ne jeho součást).
pub async fn revalidate_storefront(ctx: &Ctx, event: &str) {
    let base = ctx.cfg.storefront_public_url.clone().unwrap_or_default().trim_end_matches('/').to_string();
    let secret = std::env::var("REVALIDATE_SECRET").ok().filter(|v| !v.is_empty());
    let (false, Some(secret)) = (base.is_empty(), secret) else {
        tracing::debug!("[revalidate] Přeskočeno — chybí STOREFRONT_PUBLIC_URL nebo REVALIDATE_SECRET.");
        return;
    };
    let res = ctx
        .http
        // Srovnávací testy: cizí hostitel → mock (`EXTERNAL_MOCK_URL`), jinak beze změny.
        .post(crate::checkout::confirmation::ext_url(&format!("{base}/api/revalidate")))
        .header("x-revalidate-secret", secret)
        .json(&json!({ "paths": CESTY_KATALOGU }))
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await;
    match res {
        Ok(r) if r.status().is_success() => tracing::info!("[revalidate] Obchod si po události {event} obnoví katalog."),
        Ok(r) => tracing::warn!("[revalidate] Obchod odmítl obnovu po události {event}: HTTP {}.", r.status().as_u16()),
        Err(e) => tracing::warn!("[revalidate] Obnovu obchodu po události {event} se nepodařilo vyžádat: {e}"),
    }
}

/// `updateProductsWorkflow` s `status` a/nebo celými `metadata` (volající je
/// skládá jako TS: `{...product.metadata, …}`).
pub async fn update_product(ctx: &Ctx, id: &str, status: Option<&str>, metadata: Option<&Value>) -> Result<()> {
    sqlx::query(
        "update product set status = coalesce($2, status), metadata = case when $3::boolean then $4 else metadata end, updated_at = now()
          where id = $1 and deleted_at is null",
    )
    .bind(id)
    .bind(status)
    .bind(metadata.is_some())
    .bind(metadata)
    .execute(&ctx.db)
    .await?;
    Ok(())
}

/// `updateSeasonalSelectionWorkflow({id, publication_status})`.
pub async fn set_selection_status(ctx: &Ctx, id: &str, status: &str) -> Result<()> {
    let n = sqlx::query("update seasonal_selection set publication_status = $2, updated_at = now() where id = $1 and deleted_at is null")
        .bind(id)
        .bind(status)
        .execute(&ctx.db)
        .await?
        .rows_affected();
    if n == 0 {
        bail!("seasonal_selection id not found: {id}");
    }
    Ok(())
}

/// `updateSeasonalSelectionWorkflow({id, items})` — staré položky pryč, nové
/// s pořadím podle indexu; výrobky musí existovat (`validateReferences`).
pub async fn replace_selection_items(ctx: &Ctx, id: &str, product_ids: &[String]) -> Result<()> {
    let mut distinct: Vec<String> = product_ids.to_vec();
    distinct.sort();
    distinct.dedup();
    if !distinct.is_empty() {
        let found: i64 = sqlx::query_scalar("select count(*) from product where id = any($1) and deleted_at is null")
            .bind(&distinct)
            .fetch_one(&ctx.db)
            .await?;
        if found as usize != distinct.len() {
            bail!("One or more seasonal-selection products do not exist.");
        }
    }
    let mut tx = ctx.db.begin().await?;
    sqlx::query("update seasonal_selection set updated_at = now() where id = $1 and deleted_at is null").bind(id).execute(&mut *tx).await?;
    sqlx::query("delete from seasonal_selection_item where selection_id = $1 and deleted_at is null").bind(id).execute(&mut *tx).await?;
    for (i, p) in product_ids.iter().enumerate() {
        sqlx::query("insert into seasonal_selection_item (id, selection_id, product_id, display_order) values ($1, $2, $3, $4)")
            .bind(ids::ulid())
            .bind(id)
            .bind(p)
            .bind(i as i32)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// `deleteProductsWorkflow({ids: [id]})`. Skladová položka s rezervací smazat
/// nejde (`validateInventoryDeleteStep`) — pak chyba a nic se nezmění.
pub async fn delete_product(ctx: &Ctx, id: &str) -> Result<()> {
    let variants: Vec<(String, bool)> =
        sqlx::query_as("select id, manage_inventory from product_variant where product_id = $1 and deleted_at is null")
            .bind(id)
            .fetch_all(&ctx.db)
            .await?;
    let variant_ids: Vec<String> = variants.iter().map(|v| v.0.clone()).collect();
    let managed: Vec<String> = variants.iter().filter(|v| v.1).map(|v| v.0.clone()).collect();
    // Skladové položky, jejichž všechny varianty se mažou.
    let items: Vec<String> = sqlx::query_scalar(
        "select distinct l.inventory_item_id from product_variant_inventory_item l
           join inventory_item i on i.id = l.inventory_item_id and i.deleted_at is null
          where l.variant_id = any($1) and l.deleted_at is null
            and not exists (select 1 from product_variant_inventory_item o
                              join product_variant v on v.id = o.variant_id and v.deleted_at is null
                             where o.inventory_item_id = l.inventory_item_id and o.deleted_at is null and not (o.variant_id = any($2)))",
    )
    .bind(&managed)
    .bind(&variant_ids)
    .fetch_all(&ctx.db)
    .await?;
    if !items.is_empty() {
        let reserved: Vec<String> = sqlx::query_scalar(
            "select inventory_item_id from inventory_level where inventory_item_id = any($1) and deleted_at is null
              group by inventory_item_id having sum(reserved_quantity) > 0",
        )
        .bind(&items)
        .fetch_all(&ctx.db)
        .await?;
        if !reserved.is_empty() {
            bail!("Cannot remove following inventory item(s) since they have reservations: [{}].", reserved.join(", "));
        }
    }
    let mut tx = ctx.db.begin().await?;
    // deleteInventoryItemWorkflow: položky (+ úrovně) a jejich vazby na varianty.
    sqlx::query("update inventory_item set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null")
        .bind(&items)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update inventory_level set deleted_at = now(), updated_at = now() where inventory_item_id = any($1) and deleted_at is null")
        .bind(&items)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "update product_variant_inventory_item set deleted_at = now(), updated_at = now()
          where (inventory_item_id = any($1) or variant_id = any($2)) and deleted_at is null",
    )
    .bind(&items)
    .bind(&variant_ids)
    .execute(&mut *tx)
    .await?;
    // removeRemoteLinkStep({product: {variant_id, product_id}}): vazby výrobku a variant,
    // ceny variant (sada cen se maže s vazbou).
    let price_sets: Vec<String> = sqlx::query_scalar(
        "select price_set_id from product_variant_price_set where variant_id = any($1) and deleted_at is null",
    )
    .bind(&variant_ids)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("update product_variant_price_set set deleted_at = now(), updated_at = now() where variant_id = any($1) and deleted_at is null")
        .bind(&variant_ids)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update price_set set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null")
        .bind(&price_sets)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update price set deleted_at = now(), updated_at = now() where price_set_id = any($1) and deleted_at is null")
        .bind(&price_sets)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "update price_rule set deleted_at = now(), updated_at = now()
          where price_id in (select id from price where price_set_id = any($1)) and deleted_at is null",
    )
    .bind(&price_sets)
    .execute(&mut *tx)
    .await?;
    for (table, col) in [
        ("product_sales_channel", "product_id"),
        ("product_shipping_profile", "product_id"),
        ("bundledproduct_bundle_product_product", "product_id"),
        ("bundledproduct_bundle_item_product_product", "product_id"),
    ] {
        sqlx::query(&format!("update {table} set deleted_at = now(), updated_at = now() where {col} = $1 and deleted_at is null"))
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "update bundledproduct_bundle_item_product_product_variant set deleted_at = now(), updated_at = now()
          where product_variant_id = any($1) and deleted_at is null",
    )
    .bind(&variant_ids)
    .execute(&mut *tx)
    .await?;
    // softDeleteProducts: výrobek a jeho varianty.
    sqlx::query("update product_variant set deleted_at = now(), updated_at = now() where product_id = $1 and deleted_at is null")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update image set deleted_at = now(), updated_at = now() where product_id = $1 and deleted_at is null")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update product set deleted_at = now(), updated_at = now() where id = $1 and deleted_at is null")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    // deleteProductOptionsWorkflow: výhradní možnosti výrobku i s hodnotami a vazbou
    // (sdílené možnosti zůstávají, i jejich vazba na smazaný výrobek).
    let exclusive: Vec<String> = sqlx::query_scalar(
        "select o.id from product_product_option x join product_option o on o.id = x.product_option_id and o.deleted_at is null
          where x.product_id = $1 and x.deleted_at is null and o.is_exclusive",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("update product_option_value set deleted_at = now(), updated_at = now() where option_id = any($1) and deleted_at is null")
        .bind(&exclusive)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update product_product_option set deleted_at = now(), updated_at = now() where product_option_id = any($1) and deleted_at is null")
        .bind(&exclusive)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update product_option set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null")
        .bind(&exclusive)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
