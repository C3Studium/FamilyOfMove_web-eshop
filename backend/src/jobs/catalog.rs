//! Údržba katalogu bez rozhodování:
//!
//! - `backfill-inventory-levels` (15 */2 * * *) — každé skladové položce bez
//!   úrovně zásoby na jediném skladovém místě založí úroveň 0
//!   (`backend/src/jobs/backfill-inventory-levels.ts`, `lib/inventory-levels.ts`).
//!   Bez úrovně Medusa nezaloží rezervaci a prodej bez skladu spadne.
//! - `srovnani-zarazeni` (50 * * * *) — smaže vazby výrobků na smazané
//!   kategorie a publikovanému výrobku bez prodejního kanálu doplní výchozí kanál
//!   obchodu (`backend/src/jobs/srovnani-zarazeni.ts`, `lib/zarazeni-hlidka.ts`).
//!
//! Události: `createInventoryLevels` ani `link.create` v projektu nikdo neposlouchá.

use std::collections::HashSet;

use anyhow::Result;

use crate::{ids, provoz::Ctx};

const RAW_ZERO: &str = r#"{"value":"0","precision":20}"#;

/// `jedineSkladoveMisto`: jediné skladové místo, jinak `None` (dvě = hádání).
async fn jedine_skladove_misto(ctx: &Ctx) -> Result<Option<String>> {
    let ids: Vec<String> =
        sqlx::query_scalar("select id from stock_location where deleted_at is null limit 5").fetch_all(&ctx.db).await?;
    Ok(if ids.len() == 1 { ids.into_iter().next() } else { None })
}

/// `doplnUrovne` — vrací založené položky.
pub async fn dopln_urovne(ctx: &Ctx, item_ids: &[String], misto: &str) -> Result<Vec<String>> {
    if item_ids.is_empty() {
        return Ok(vec![]);
    }
    let maji: HashSet<String> = sqlx::query_scalar(
        "select inventory_item_id from inventory_level
          where inventory_item_id = any($1) and location_id = $2 and deleted_at is null",
    )
    .bind(item_ids)
    .bind(misto)
    .fetch_all(&ctx.db)
    .await?
    .into_iter()
    .collect();
    let mut seen = HashSet::new();
    let zalozit: Vec<String> =
        item_ids.iter().filter(|id| !id.is_empty() && !maji.contains(*id) && seen.insert((*id).clone())).cloned().collect();
    if zalozit.is_empty() {
        return Ok(vec![]);
    }
    let mut tx = ctx.db.begin().await?;
    for item in &zalozit {
        sqlx::query(
            "insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, reserved_quantity, incoming_quantity,
                                          raw_stocked_quantity, raw_reserved_quantity, raw_incoming_quantity)
             values ($1, $2, $3, 0, 0, 0, $4::jsonb, $4::jsonb, $4::jsonb)",
        )
        .bind(ids::entity_id("ilev"))
        .bind(item)
        .bind(misto)
        .bind(RAW_ZERO)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(zalozit)
}

/// `backfill-inventory-levels` — po stránkách celý sklad; chyba se jen zaloguje
/// (job v TS chybu chytá, aby se zkusil příště).
pub async fn backfill_inventory_levels(ctx: &Ctx) -> Result<()> {
    let r: Result<(usize, usize, Option<String>)> = async {
        let Some(misto) = jedine_skladove_misto(ctx).await? else { return Ok((0, 0, None)) };
        let page = 200i64;
        let (mut skip, mut zalozeno, mut proslo) = (0i64, 0usize, 0usize);
        loop {
            let polozky: Vec<String> =
                sqlx::query_scalar("select id from inventory_item where deleted_at is null order by id limit $1 offset $2")
                    .bind(page)
                    .bind(skip)
                    .fetch_all(&ctx.db)
                    .await?;
            if polozky.is_empty() {
                break;
            }
            zalozeno += dopln_urovne(ctx, &polozky, &misto).await?.len();
            proslo += polozky.len();
            if (polozky.len() as i64) < page {
                break;
            }
            skip += page;
        }
        Ok((zalozeno, proslo, Some(misto)))
    }
    .await;
    match r {
        Ok((_, _, None)) => tracing::warn!("[sklad] Sweep přeskočen — obchod nemá právě jedno skladové místo."),
        Ok((z, p, Some(_))) if z > 0 => {
            tracing::info!("[sklad] Sweep: {z} z {p} skladových položek dostalo chybějící úroveň zásoby (0 ks).")
        }
        Ok(_) => {}
        Err(e) => tracing::warn!("[sklad] Sweep úrovní zásob selhal, zkusí se znovu příště: {e}"),
    }
    Ok(())
}

/// `srovnejZarazeni` — bezpečné opravy bez rozhodování.
pub async fn srovnani_zarazeni(ctx: &Ctx) -> Result<()> {
    let smazano = sqlx::query(
        "delete from product_category_product
          where product_category_id in (select id from product_category where deleted_at is not null)",
    )
    .execute(&ctx.db)
    .await?
    .rows_affected();

    let bez_kanalu: Vec<String> = sqlx::query_scalar(
        "select p.id from product p
          where p.deleted_at is null and p.status = 'published'
            and not exists (select 1 from product_sales_channel x where x.product_id = p.id and x.deleted_at is null)
          order by p.id",
    )
    .fetch_all(&ctx.db)
    .await?;
    let mut doplnen = 0;
    if !bez_kanalu.is_empty() {
        let kanal: Option<Option<String>> = sqlx::query_scalar(
            "select default_sales_channel_id from store where deleted_at is null order by created_at limit 1",
        )
        .fetch_optional(&ctx.db)
        .await?;
        if let Some(kanal) = kanal.flatten().filter(|k| !k.is_empty()) {
            let mut tx = ctx.db.begin().await?;
            for p in &bez_kanalu {
                // `link.create` = `upsertMany` na klíči dvojice: měkce smazaná vazba ožije (s novým id).
                sqlx::query(
                    "insert into product_sales_channel (product_id, sales_channel_id, id) values ($1, $2, $3)
                     on conflict (product_id, sales_channel_id) do update set id = excluded.id, deleted_at = null, updated_at = now()",
                )
                    .bind(p)
                    .bind(&kanal)
                    .bind(ids::entity_id("prodsc"))
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
            doplnen = bez_kanalu.len();
        }
    }
    if smazano > 0 || doplnen > 0 {
        tracing::info!("[zařazení] Srovnáno: {smazano} vazeb na smazané kategorie pryč, {doplnen} výrobkům doplněn kanál obchodu.");
    }
    Ok(())
}

/// `cms-heartbeat` (33 5 * * *) — drží projekt Supabase (Studio) vzhůru:
/// `POST {obchod}/api/cms/heartbeat` s `CMS_CRON_SECRET`. Bez nastavení jen log;
/// chyba se zaloguje, job nikdy nespadne (`backend/src/jobs/cms-heartbeat.ts`).
pub async fn cms_heartbeat(ctx: &Ctx) -> Result<()> {
    let secret = ctx.env.cms_cron_secret.clone().unwrap_or_default();
    let storefront = ctx.cfg.storefront_public_url.clone().unwrap_or_default().trim_end_matches('/').to_string();
    if secret.is_empty() || storefront.is_empty() {
        tracing::info!(
            "[cms-heartbeat] přeskočeno — chybí CMS_CRON_SECRET nebo STOREFRONT_PUBLIC_URL/MEDUSA_STOREFRONT_URL"
        );
        return Ok(());
    }
    let url = format!("{storefront}/api/cms/heartbeat");
    let res = ctx.http.post(&url).bearer_auth(&secret).timeout(std::time::Duration::from_secs(30)).send().await;
    match res {
        Err(e) => tracing::error!("[cms-heartbeat] volání {url} selhalo: {e}"),
        Ok(r) => {
            let status = r.status();
            let body: Option<serde_json::Value> = r.json().await.ok();
            if !status.is_success() {
                let err = body.as_ref().and_then(|b| b.get("error").cloned()).or(body.clone()).unwrap_or(serde_json::Value::Null);
                tracing::error!("[cms-heartbeat] {url} odpověděla {}: {err}", status.as_u16());
            } else {
                let mailed = body.as_ref().and_then(|b| b.pointer("/mail/sent")).filter(|v| !v.is_null() && v != &&serde_json::json!(0) && v != &&serde_json::json!(false));
                match mailed {
                    Some(m) => tracing::info!("[cms-heartbeat] databáze dotčena, přehled odeslán ({m} příjemců)"),
                    None => tracing::info!("[cms-heartbeat] databáze dotčena"),
                }
            }
        }
    }
    Ok(())
}
