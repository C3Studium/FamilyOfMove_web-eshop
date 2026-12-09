//! Drobné subscribery `order.placed`:
//!
//! - `pickup-shipping-address` — zásilka do Balíkovny: doručovací adresa objednávky =
//!   výdejna (`balikovnaShippingAddress`), domácí adresa zůstane jako fakturační
//!   (když fakturační chybí, založí se z ní); `metadata.pickup_address_applied`.
//! - `revalidate-storefront` — rezervace skladu při objednávce (`reservation-item.created`)
//!   = obchod si za 2 s obnoví katalog (`POST {obchod}/api/revalidate`, jedna žádost
//!   na dávku událostí).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::{confirmation::ext_url, graph, project};
use crate::{checkout::dbx, ids, provoz::Ctx};

fn s(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").to_string()
}

/// `applyPickupShippingAddress` — nikdy nevyhodí.
pub async fn apply_pickup_address(ctx: &Ctx, order_id: &str) {
    if let Err(e) = inner(ctx, order_id).await {
        tracing::warn!("[pickup-adresa] Adresu výdejny se nepodařilo nastavit, objednávka jede dál: {e}");
    }
}

async fn inner(ctx: &Ctx, order_id: &str) -> anyhow::Result<()> {
    let Some(order) = graph::order(&ctx.db, order_id, &["id", "metadata", "shipping_address.*", "billing_address.*", "shipping_methods.name"]).await? else { return Ok(()) };
    let meta = order.get("metadata").cloned().filter(|m| m.is_object()).unwrap_or(json!({}));
    if crate::cart::project::truthy_js(&meta["pickup_address_applied"]) {
        return Ok(());
    }
    let zip = meta.get("balikovna_point_zip").and_then(Value::as_str).filter(|z| !z.is_empty());
    let name = meta.get("balikovna_point_name").and_then(Value::as_str).filter(|z| !z.is_empty());
    let (Some(zip), Some(name)) = (zip, name) else { return Ok(()) };
    // `shipping_methods.name` → MikroORM k vybranému poli přidá i `data`? Ne — rozhoduje název
    // a data dopravy z databáze (isBalikovnaPickupMethod čte `data.id`).
    let methods: Vec<Map<String, Value>> = sqlx::query(
        r#"select m.name, m.data from order_shipping s join order_shipping_method m on m.id = s.shipping_method_id join "order" o on o.id = s.order_id and s.version = o.version
            where s.order_id = $1 and s.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_all(&ctx.db)
    .await?
    .iter()
    .map(crate::db::row_json)
    .collect();
    if !methods.iter().any(project::is_balikovna_pickup) {
        return Ok(());
    }
    let home = order.get("shipping_address").cloned().filter(|a| a.is_object()).unwrap_or(json!({}));
    let point_address = meta.get("balikovna_point_address").and_then(Value::as_str).unwrap_or("");
    let country = home.get("country_code").and_then(Value::as_str).filter(|c| !c.is_empty()).unwrap_or("cz").to_string();
    let addr = |pairs: Vec<(&str, String)>| {
        let mut m = Map::new();
        m.insert("id".into(), json!(ids::entity_id("ordaddr")));
        for (k, v) in pairs {
            m.insert(k.into(), json!(v));
        }
        m
    };
    let pickup = addr(vec![
        ("first_name", s(home.get("first_name"))),
        ("last_name", s(home.get("last_name"))),
        ("phone", s(home.get("phone"))),
        ("company", String::new()),
        ("address_1", "Balíkovna".into()),
        ("address_2", [name, point_address].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(", ")),
        ("city", name.into()),
        ("postal_code", zip.into()),
        ("country_code", country.clone()),
    ]);
    let mut tx = ctx.db.begin().await?;
    dbx::insert(&mut *tx, "order_address", &pickup).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let has_billing = order.get("billing_address").is_some_and(|b| b.is_object());
    let billing_id = if has_billing {
        None
    } else {
        let b = addr(vec![
            ("first_name", s(home.get("first_name"))),
            ("last_name", s(home.get("last_name"))),
            ("phone", s(home.get("phone"))),
            ("company", s(home.get("company"))),
            ("address_1", s(home.get("address_1"))),
            ("address_2", s(home.get("address_2"))),
            ("city", s(home.get("city"))),
            ("postal_code", s(home.get("postal_code"))),
            ("country_code", country),
        ]);
        dbx::insert(&mut *tx, "order_address", &b).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
        b["id"].as_str().map(str::to_string)
    };
    sqlx::query(
        r#"update "order" set shipping_address_id = $2, billing_address_id = coalesce($3, billing_address_id),
                  metadata = coalesce(metadata, '{}'::jsonb) || '{"pickup_address_applied": true}'::jsonb, updated_at = now() where id = $1"#,
    )
    .bind(order_id)
    .bind(pickup["id"].as_str())
    .bind(billing_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    tracing::info!("[pickup-adresa] Objednávka {order_id}: doručovací adresa nastavena na výdejnu Balíkovny „{name}\" (PSČ {zip}); domácí adresa drží jako fakturační.");
    Ok(())
}

static WAITING: AtomicBool = AtomicBool::new(false);

const PATHS: &[&str] = &["/[countryCode]/store", "/[countryCode]", "/[countryCode]/products/[handle]", "/[countryCode]/categories/[...category]", "/[countryCode]/collections/[handle]"];

/// `revalidate-storefront` po událostech skladu (rezervace objednávky): jedna žádost
/// za 2 s na celou dávku.
pub fn schedule_revalidate(ctx: &Ctx) {
    if WAITING.swap(true, Ordering::SeqCst) {
        return;
    }
    let ctx = ctx.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(2000)).await;
        WAITING.store(false, Ordering::SeqCst);
        let base = ctx.cfg.storefront_public_url.clone().unwrap_or_default().trim_end_matches('/').to_string();
        let secret = std::env::var("REVALIDATE_SECRET").ok().filter(|s| !s.is_empty());
        let Some(secret) = secret.filter(|_| !base.is_empty()) else {
            tracing::debug!("[revalidate] Přeskočeno — chybí STOREFRONT_PUBLIC_URL nebo REVALIDATE_SECRET.");
            return;
        };
        let r = ctx
            .http
            .post(ext_url(&format!("{base}/api/revalidate")))
            .header("x-revalidate-secret", secret)
            .json(&json!({ "paths": PATHS }))
            .timeout(Duration::from_secs(5))
            .send()
            .await;
        match r {
            Ok(res) if res.status().is_success() => tracing::info!("[revalidate] Obchod si po události reservation-item.created obnoví katalog."),
            Ok(res) => tracing::warn!("[revalidate] Obchod odmítl obnovu po události reservation-item.created: HTTP {}.", res.status().as_u16()),
            Err(e) => tracing::warn!("[revalidate] Obnovu obchodu po události reservation-item.created se nepodařilo vyžádat: {e}"),
        }
    });
}
