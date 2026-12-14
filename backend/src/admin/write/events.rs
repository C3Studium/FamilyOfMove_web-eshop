//! Události zápisů adminu a subscribery projektu, které na ně v Meduse poslouchají
//! (`backend/src/subscribers/*`). Medusa je pouští po workflow asynchronně; Rust stejně
//! (`tokio::spawn` po potvrzení transakce). Chyba subscriberu nikdy neshodí zápis.
//!
//! | událost | subscribery |
//! |---|---|
//! | `product.created` | revalidate, product-shop-defaults, product-sku, default-backorder, default-inventory-level, default-shipping-profile, provoz-events, (sync-discountable, vyprodej-sync) |
//! | `product.updated` | revalidate, product-shop-defaults, product-sku, (sync-discountable, vyprodej-sync) |
//! | `product.deleted` | revalidate, (product-sale-refresh, vyprodej-sync) |
//! | `product-variant.created` | revalidate, default-backorder, default-inventory-level, (product-sale-refresh, vyprodej-sync) |
//! | `product-variant.updated` / `.deleted` | revalidate, (product-sale-refresh, vyprodej-sync) |
//! | `inventory-level.*`, `reservation-item.*` | revalidate (odloženě o 2 s, sloučeně) |
//! | `product-collection.*`, `product-category.*` | revalidate, catalog-menu-refresh (1,5 s, sloučeně) |
//! | `promotion.*`, `price-list.*` | revalidate |
//!
//! V závorce = účinek jen u výrobků ve výprodeji / se slevou / bez nároku na slevový kód
//! (`lib/vyprodej.ts`, `lib/product-sale.ts`, `lib/discountable.ts`). Ty v Rustu dělají joby
//! `sync-vyprodeje` a `sync-discountable` (větev `rs/jobs2`) — po sloučení je stačí zavolat
//! odsud (`after_merge_jobs2`). Do té doby je dorovná job (stejně jako v Meduse pojistka).

use std::{
    collections::{BTreeSet, HashSet},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use crate::{ids, provoz, AppState};

/// Událost workflow (`emitEventStep`): jméno + data (`{id}` nebo pole `{id}`).
#[derive(Clone, Debug)]
pub struct Event {
    pub name: &'static str,
    pub ids: Vec<String>,
}

impl Event {
    pub fn new(name: &'static str, ids: Vec<String>) -> Self {
        Self { name, ids }
    }
}

pub const CESTY_KATALOGU: [&str; 5] = [
    "/[countryCode]/store",
    "/[countryCode]",
    "/[countryCode]/products/[handle]",
    "/[countryCode]/categories/[...category]",
    "/[countryCode]/collections/[handle]",
];

/// `refreshStorefront` — `POST {obchod}/api/revalidate`. Adresa: `STOREFRONT_INTERNAL_URL`
/// (služba obchodu v síti), jinak veřejná jako Medusa. Bez adresy nebo tajemství nic.
pub async fn refresh_storefront(http: &reqwest::Client, body: &Value) {
    let var = |k: &str| std::env::var(k).ok().map(|v| v.trim().trim_end_matches('/').to_string()).filter(|v| !v.is_empty());
    let Some(base) = var("STOREFRONT_INTERNAL_URL").or_else(|| var("STOREFRONT_PUBLIC_URL")).or_else(|| var("MEDUSA_STOREFRONT_URL")) else {
        return;
    };
    let Some(secret) = var("REVALIDATE_SECRET") else { return };
    let r = http
        .post(format!("{base}/api/revalidate"))
        .header("x-revalidate-secret", secret)
        .json(body)
        .timeout(Duration::from_secs(5))
        .send()
        .await;
    match r {
        Ok(r) if !r.status().is_success() => tracing::warn!("[revalidate] Obchod odmítl obnovu ({body}): HTTP {}", r.status()),
        Err(e) => tracing::warn!("[revalidate] Obnovu obchodu se nepodařilo vyžádat: {e}"),
        _ => {}
    }
}

fn subscribed_revalidate(name: &str) -> bool {
    name.starts_with("product.")
        || name.starts_with("product-variant.")
        || name.starts_with("product-collection.")
        || name.starts_with("product-category.")
        || name.starts_with("promotion.")
        || name.starts_with("price-list.")
        || name.starts_with("reservation-item.")
        || name.starts_with("inventory-level.")
}

/// Pustí subscribery událostí na pozadí (po potvrzení zápisu).
pub fn emit(state: &Arc<AppState>, events: Vec<Event>) {
    for ev in events {
        let state = state.clone();
        tokio::spawn(async move { dispatch(&state, ev).await });
    }
}

async fn dispatch(state: &Arc<AppState>, ev: Event) {
    // Subscribery Medusy běží až po odpovědi workflow (odpověď je ještě nevidí — např. SKU
    // `ES-…` doplněné po zveřejnění). Bez prodlevy by je Rust stihl před znovunačtením.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let name = ev.name;
    if subscribed_revalidate(name) {
        // Událost s polem `{id}` = jedna zpráva na položku → subscriber (a obnova) pro každou
        // (varianty dávkou: dvě varianty = dvě obnovy); sklad se slučuje v `revalidate`.
        for _ in 0..ev.ids.len().max(1) {
            let http = state.http.clone();
            tokio::spawn(async move { revalidate(&http, name).await });
        }
    }
    if name.starts_with("product-collection.") || name.starts_with("product-category.") {
        catalog_menu_refresh(&state.http);
    }
    let pool = &state.db;
    let r: anyhow::Result<()> = async {
        match name {
            "product.created" => {
                // Pořadí nehraje roli (Medusa je pouští souběžně); každý je sám za sebe.
                let _ = shop_defaults(pool, &ev.ids, true).await.map_err(|e| tracing::error!("[obchod] {e:#}"));
                let _ = super::discountable::apply(pool, &ev.ids).await.map_err(|e| tracing::warn!("[discountable] {e:#}"));
                let _ = assign_skus(pool, &ev.ids).await.map_err(|e| tracing::error!("[sku] {e:#}"));
                let _ = backorder_default(pool, &ev.ids).await.map_err(|e| tracing::warn!("[backorder-default] {e:#}"));
                let _ = inventory_levels(pool, &ev.ids, true).await.map_err(|e| tracing::warn!("[sklad] {e:#}"));
                let _ = shipping_profile_default(pool, &ev.ids).await.map_err(|e| tracing::error!("[shipping-profile] {e:#}"));
                let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
                for id in &ev.ids {
                    provoz::hlidka::zapis_provoz(
                        &ctx,
                        provoz::hlidka::Zapis {
                            druh: "admin",
                            akce: "product.created".into(),
                            stav: "ok",
                            kdo: Some("systém".into()),
                            ceho_se_tyka: Some(("product".into(), id.clone())),
                            popis: Some("nový výrobek".into()),
                            ..Default::default()
                        },
                    )
                    .await;
                }
            }
            "product.updated" => {
                let _ = shop_defaults(pool, &ev.ids, false).await.map_err(|e| tracing::error!("[obchod] {e:#}"));
                let _ = assign_skus(pool, &ev.ids).await.map_err(|e| tracing::error!("[sku] {e:#}"));
                let _ = super::discountable::apply(pool, &ev.ids).await.map_err(|e| tracing::warn!("[discountable] {e:#}"));
            }
            "product-variant.updated" => {
                let products = product_ids_of_variants(pool, &ev.ids).await?;
                sale_refresh(state, &products).await;
            }
            // `zarazeni-po-smazani-kategorie`: vazby výrobků na smazanou kategorii pryč.
            "product-category.deleted" => {
                let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
                if let Err(e) = crate::jobs::catalog::srovnani_zarazeni(&ctx).await {
                    tracing::warn!("[zařazení] Úklid po smazání kategorie se nepovedl (dožene hodinová úloha): {e:#}");
                }
            }
            "product.deleted" => {
                for id in &ev.ids {
                    let _ = super::pricelists::remove_sale(pool, id).await.map_err(|e| tracing::warn!("[sleva] {e:#}"));
                }
            }
            "product-variant.created" => {
                let products = product_ids_of_variants(pool, &ev.ids).await?;
                sale_refresh(state, &products).await;
                let _ = backorder_default(pool, &products).await.map_err(|e| tracing::warn!("[backorder-default] {e:#}"));
                let _ = inventory_levels(pool, &ev.ids, false).await.map_err(|e| tracing::warn!("[sklad] {e:#}"));
            }
            _ => {}
        }
        Ok(())
    }
    .await;
    if let Err(e) = r {
        tracing::warn!("[události] {name}: {e:#}");
    }
}

/// `product-sale-refresh`: přepočet slevy výrobku; když nějaká byla, obnova obchodu.
async fn sale_refresh(state: &Arc<AppState>, products: &[String]) {
    for p in products {
        match super::pricelists::refresh_sale(&state.db, p).await {
            Ok(true) => refresh_storefront(&state.http, &json!({ "paths": CESTY_KATALOGU })).await,
            Ok(false) => {}
            Err(e) => tracing::warn!("[sleva] Přepočet slevy po změně {p} se nepodařil: {e:#}"),
        }
    }
}

/// `revalidate-storefront`: katalogové cesty hned; sklad jednou za 2 s.
async fn revalidate(http: &reqwest::Client, name: &str) {
    static SKLAD_CEKA: AtomicBool = AtomicBool::new(false);
    if name.starts_with("reservation-item.") || name.starts_with("inventory-level.") {
        if SKLAD_CEKA.swap(true, Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(2000)).await;
        SKLAD_CEKA.store(false, Ordering::SeqCst);
    }
    refresh_storefront(http, &json!({ "paths": CESTY_KATALOGU })).await;
}

/// `catalog-menu-refresh`: 1,5 s po poslední změně kolekce/kategorie celé obnovení.
fn catalog_menu_refresh(http: &reqwest::Client) {
    static GEN: AtomicU64 = AtomicU64::new(0);
    let moje = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let http = http.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        if GEN.load(Ordering::SeqCst) == moje {
            refresh_storefront(&http, &json!({ "everything": true })).await;
        }
    });
}

async fn product_ids_of_variants(pool: &PgPool, variant_ids: &[String]) -> anyhow::Result<Vec<String>> {
    let rows = sqlx::query("select distinct product_id from product_variant where id = any($1) and deleted_at is null and product_id is not null")
        .bind(variant_ids)
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(|r| r.get::<String, _>(0)).collect())
}

/// Výchozí prodejní kanál obchodu.
async fn default_sales_channel(pool: &PgPool) -> anyhow::Result<Option<String>> {
    Ok(sqlx::query_scalar::<_, Option<String>>("select default_sales_channel_id from store where deleted_at is null order by id limit 1")
        .fetch_optional(pool)
        .await?
        .flatten())
}

/// `link.create` přes `upsertMany` (viz `wdb::link_create`) — mimo transakci požadavku.
async fn link_upsert(pool: &PgPool, table: &str, prefix: &str, a: (&str, &str), b: (&str, &str)) -> anyhow::Result<()> {
    let mut c = pool.acquire().await?;
    super::wdb::link_create(&mut c, table, prefix, a, b, &Default::default()).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(())
}

/// `product-shop-defaults` (`lib/product-shop-defaults.ts`).
async fn shop_defaults(pool: &PgPool, ids: &[String], created: bool) -> anyhow::Result<()> {
    let rows = sqlx::query(
        "select p.id, p.title, p.handle, p.status::text as status,
                exists (select 1 from product_sales_channel l where l.product_id = p.id and l.deleted_at is null) as has_channel
           from product p where p.id = any($1) and p.deleted_at is null",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    let bez_kanalu: Vec<String> = rows
        .iter()
        .filter(|r| !r.get::<bool, _>("has_channel") && (created || r.get::<Option<String>, _>("status").as_deref() == Some("published")))
        .map(|r| r.get("id"))
        .collect();
    if !bez_kanalu.is_empty() {
        match default_sales_channel(pool).await? {
            Some(kanal) => {
                for id in &bez_kanalu {
                    link_upsert(pool, "product_sales_channel", "prodsc", ("product_id", id), ("sales_channel_id", &kanal)).await?;
                }
            }
            None => tracing::warn!("[obchod] {} výrobků je bez prodejního kanálu a obchod nemá výchozí.", bez_kanalu.len()),
        }
    }
    if created {
        for r in &rows {
            let handle: Option<String> = r.get("handle");
            let Some(handle) = handle.filter(|h| needs_ascii_handle(h)) else { continue };
            let title: Option<String> = r.get("title");
            let mut zaklad = ascii_handle(title.as_deref().filter(|t| !t.is_empty()).unwrap_or(&handle));
            if zaklad.is_empty() {
                zaklad = ascii_handle(&handle);
            }
            if zaklad.is_empty() {
                continue;
            }
            let mut kandidati = vec![zaklad.clone()];
            kandidati.extend((0..20).map(|i| format!("{zaklad}-{}", i + 2)));
            let taken: HashSet<String> = sqlx::query_scalar::<_, String>("select handle from product where handle = any($1) and deleted_at is null")
                .bind(&kandidati)
                .fetch_all(pool)
                .await?
                .into_iter()
                .collect();
            let novy = unique_handle(&zaklad, &taken);
            let id: String = r.get("id");
            sqlx::query("update product set handle = $2, updated_at = now() where id = $1").bind(&id).bind(&novy).execute(pool).await?;
        }
    }
    Ok(())
}

/// `asciiHandle` — bez diakritiky, malá písmena, pomlčky, nejvýš 120 znaků.
pub fn ascii_handle(text: &str) -> String {
    let base: String = deunicode_cz(text).to_lowercase();
    let mut out = String::new();
    let mut dash = false;
    for c in base.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let t = out.trim_matches('-');
    t.chars().take(120).collect()
}

/// `normalize("NFD").replace(/[̀-ͯ]/g, "")` pro latinku (čeština, slovenština, němčina…).
fn deunicode_cz(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
            'Á' | 'À' | 'Â' | 'Ä' | 'Ã' | 'Å' | 'Ā' | 'Ă' | 'Ą' => 'A',
            'č' | 'ć' | 'ç' => 'c',
            'Č' | 'Ć' | 'Ç' => 'C',
            'ď' => 'd',
            'Ď' => 'D',
            'é' | 'è' | 'ê' | 'ë' | 'ě' | 'ē' | 'ę' => 'e',
            'É' | 'È' | 'Ê' | 'Ë' | 'Ě' | 'Ē' | 'Ę' => 'E',
            'í' | 'ì' | 'î' | 'ï' | 'ī' => 'i',
            'Í' | 'Ì' | 'Î' | 'Ï' | 'Ī' => 'I',
            'ĺ' | 'ľ' => 'l',
            'Ĺ' | 'Ľ' => 'L',
            'ň' | 'ń' | 'ñ' => 'n',
            'Ň' | 'Ń' | 'Ñ' => 'N',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'ő' | 'ō' => 'o',
            'Ó' | 'Ò' | 'Ô' | 'Ö' | 'Õ' | 'Ő' | 'Ō' => 'O',
            'ř' | 'ŕ' => 'r',
            'Ř' | 'Ŕ' => 'R',
            'š' | 'ś' => 's',
            'Š' | 'Ś' => 'S',
            'ť' => 't',
            'Ť' => 'T',
            'ú' | 'ù' | 'û' | 'ü' | 'ů' | 'ű' | 'ū' => 'u',
            'Ú' | 'Ù' | 'Û' | 'Ü' | 'Ů' | 'Ű' | 'Ū' => 'U',
            'ý' | 'ÿ' => 'y',
            'Ý' | 'Ÿ' => 'Y',
            'ž' | 'ź' | 'ż' => 'z',
            'Ž' | 'Ź' | 'Ż' => 'Z',
            other => other,
        })
        .collect()
}

pub fn needs_ascii_handle(h: &str) -> bool {
    !h.is_empty() && h.chars().any(|c| !(c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'))
}

pub fn unique_handle(base: &str, taken: &HashSet<String>) -> String {
    if !taken.contains(base) {
        return base.to_string();
    }
    for n in 2..1000 {
        let c = format!("{base}-{n}");
        if !taken.contains(&c) {
            return c;
        }
    }
    format!("{base}-{}", chrono::Utc::now().timestamp_millis())
}

/// `product-sku` (`lib/product-sku.ts`): zveřejněný výrobek bez kódu dostane `ES-…`.
async fn assign_skus(pool: &PgPool, ids: &[String]) -> anyhow::Result<()> {
    let products = sqlx::query(
        "select p.id, p.created_at from product p where p.id = any($1) and p.deleted_at is null and p.status = 'published'",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    if products.is_empty() {
        return Ok(());
    }
    let existing: Vec<String> = sqlx::query_scalar::<_, Option<String>>("select sku from product_variant where deleted_at is null")
        .fetch_all(pool)
        .await?
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect();
    let mut taken: BTreeSet<String> = existing.iter().map(|s| s.trim().to_uppercase()).filter(|s| !s.is_empty()).collect();
    let mut next: i64 = 1;
    for s in &taken {
        if let Some(n) = s.strip_prefix("ES-").and_then(|r| r.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse::<i64>().ok()) {
            next = next.max(n + 1);
        }
    }
    let is_taken = |taken: &BTreeSet<String>, n: i64| {
        let base = format!("ES-{n:04}");
        taken.iter().any(|s| *s == base || s.starts_with(&format!("{base}-")))
    };
    let mut ordered: Vec<(String, chrono::DateTime<chrono::Utc>)> =
        products.iter().map(|r| (r.get("id"), r.get::<chrono::DateTime<chrono::Utc>, _>("created_at"))).collect();
    ordered.sort_by_key(|(_, c)| *c);
    for (pid, _) in ordered {
        let variants = sqlx::query(
            "select id, sku from product_variant where product_id = $1 and deleted_at is null order by coalesce(variant_rank, 0), created_at",
        )
        .bind(&pid)
        .fetch_all(pool)
        .await?;
        let missing = variants.iter().any(|v| v.get::<Option<String>, _>("sku").map(|s| s.trim().is_empty()).unwrap_or(true));
        if !missing {
            continue;
        }
        while is_taken(&taken, next) {
            next += 1;
        }
        let base = format!("ES-{next:04}");
        next += 1;
        let many = variants.len() > 1;
        for (i, v) in variants.iter().enumerate() {
            if v.get::<Option<String>, _>("sku").is_some_and(|s| !s.trim().is_empty()) {
                continue;
            }
            let sku = if many { format!("{base}-{}", i + 1) } else { base.clone() };
            taken.insert(sku.clone());
            let vid: String = v.get("id");
            // `updateProductVariants` → `upsertWithReplace` (updated_at vždy).
            sqlx::query("update product_variant set sku = $2, updated_at = now() where id = $1").bind(&vid).bind(&sku).execute(pool).await?;
        }
    }
    Ok(())
}

/// `default-backorder` (`lib/backorder-default.ts`): nové varianty běžných výrobků
/// se prodávají i bez skladu (ne výprodej, zakázka, balíček).
async fn backorder_default(pool: &PgPool, product_ids: &[String]) -> anyhow::Result<()> {
    if product_ids.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = sqlx::query_scalar(
        "select v.id from product_variant v join product p on p.id = v.product_id
          where p.id = any($1) and p.deleted_at is null and v.deleted_at is null and not v.allow_backorder
            and coalesce(p.metadata->'clearance', 'null'::jsonb) <> 'true'::jsonb
            and not exists (select 1 from product_production_profile pp where pp.product_id = p.id and pp.enabled and pp.deleted_at is null)
            and not exists (select 1 from bundledproduct_bundle_product_product l join bundle b on b.id = l.bundle_id and b.deleted_at is null
                             where l.product_id = p.id and l.deleted_at is null)",
    )
    .bind(product_ids)
    .fetch_all(pool)
    .await?;
    if !ids.is_empty() {
        sqlx::query("update product_variant set allow_backorder = true, updated_at = now() where id = any($1)").bind(&ids).execute(pool).await?;
    }
    Ok(())
}

/// `default-inventory-level` (`lib/inventory-levels.ts`): úroveň 0 ks na jediném
/// skladovém místě. `by_product` = id jsou výrobky (`product.created`), jinak varianty.
async fn inventory_levels(pool: &PgPool, ids: &[String], by_product: bool) -> anyhow::Result<()> {
    let filtr = if by_product { "v.product_id = any($1)" } else { "v.id = any($1)" };
    let items: Vec<String> = sqlx::query_scalar(&format!(
        "select l.inventory_item_id from product_variant v join product_variant_inventory_item l on l.variant_id = v.id and l.deleted_at is null
          where {filtr} and v.deleted_at is null and v.manage_inventory"
    ))
    .bind(ids)
    .fetch_all(pool)
    .await?;
    if items.is_empty() {
        return Ok(());
    }
    let locations: Vec<String> = sqlx::query_scalar("select id from stock_location where deleted_at is null limit 5").fetch_all(pool).await?;
    if locations.len() != 1 {
        tracing::warn!("[sklad] Úroveň zásoby se nedoplnila — obchod nemá právě jedno skladové místo.");
        return Ok(());
    }
    let misto = &locations[0];
    let maji: HashSet<String> = sqlx::query_scalar(
        "select inventory_item_id from inventory_level where inventory_item_id = any($1) and location_id = $2 and deleted_at is null",
    )
    .bind(&items)
    .bind(misto)
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    let mut seen = HashSet::new();
    for item in items.iter().filter(|i| !maji.contains(*i)) {
        if !seen.insert(item.clone()) {
            continue;
        }
        insert_inventory_level(pool, item, misto, 0.0, false).await?;
    }
    Ok(())
}

/// Řádek `inventory_level` jako `createInventoryLevels`. Volají ho přidání kusů na sklad,
/// takže když úroveň mezitím vznikla (souběžný subscriber `product.created` /
/// `product-variant.created` ji založí s 0 ks), kusy se k ní přičtou místo chyby
/// „duplicate key“.
pub async fn create_inventory_level(pool: &PgPool, item: &str, location: &str, stocked: f64) -> anyhow::Result<String> {
    insert_inventory_level(pool, item, location, stocked, true).await
}

/// Vloží úroveň; při souběhu (unikátní index položka + místo) buď přičte kusy (`add`),
/// nebo nechá existující být. Duplikace výrobku pouštěla oba subscribery naráz a druhý
/// padal na `IDX_inventory_level_location_id_inventory_item_id` (test 12. 12. 2026).
async fn insert_inventory_level(pool: &PgPool, item: &str, location: &str, stocked: f64, add: bool) -> anyhow::Result<String> {
    let id = ids::entity_id("ilev");
    let n = crate::db::num_json(stocked);
    let on_conflict = if add {
        "do update set stocked_quantity = inventory_level.stocked_quantity + excluded.stocked_quantity,
            raw_stocked_quantity = jsonb_build_object('value', (inventory_level.stocked_quantity + excluded.stocked_quantity)::text, 'precision', 20),
            updated_at = now()"
    } else {
        "do nothing"
    };
    let found: Option<String> = sqlx::query_scalar(&format!(
        "insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, raw_stocked_quantity, reserved_quantity,
            raw_reserved_quantity, incoming_quantity, raw_incoming_quantity, metadata, created_at, updated_at)
         values ($1, $2, $3, $4::numeric, $5, 0, '{{\"value\":\"0\",\"precision\":20}}', 0, '{{\"value\":\"0\",\"precision\":20}}', null, now(), now())
         on conflict (inventory_item_id, location_id) where deleted_at is null {on_conflict}
         returning id"
    ))
    .bind(&id)
    .bind(item)
    .bind(location)
    .bind(n.to_string())
    .bind(json!({ "value": n.to_string(), "precision": 20 }))
    .fetch_optional(pool)
    .await?;
    Ok(found.unwrap_or(id))
}

/// `default-shipping-profile` (`lib/shipping-profile-default.ts`).
pub(crate) async fn shipping_profile_default(pool: &PgPool, ids: &[String]) -> anyhow::Result<()> {
    let chybi: Vec<String> = sqlx::query_scalar(
        "select p.id from product p where p.id = any($1) and p.deleted_at is null
            and not exists (select 1 from product_shipping_profile l join shipping_profile s on s.id = l.shipping_profile_id and s.deleted_at is null
                             where l.product_id = p.id and l.deleted_at is null)",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    if chybi.is_empty() {
        return Ok(());
    }
    let profiles = sqlx::query("select id, type from shipping_profile where deleted_at is null order by id").fetch_all(pool).await?;
    let profil = profiles
        .iter()
        .find(|p| p.get::<Option<String>, _>("type").as_deref() == Some("default"))
        .or(if profiles.len() == 1 { profiles.first() } else { None })
        .map(|p| p.get::<String, _>("id"));
    let Some(profil) = profil else {
        tracing::warn!("[shipping-profile] {} nových produktů je bez profilu dopravy a výchozí profil nejde určit.", chybi.len());
        return Ok(());
    };
    for id in &chybi {
        link_upsert(pool, "product_shipping_profile", "prodsp", ("product_id", id), ("shipping_profile_id", &profil)).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_handles() {
        assert_eq!(ascii_handle("Hrnek s uchem – modrý"), "hrnek-s-uchem-modry");
        assert!(needs_ascii_handle("hrnek-modrý"));
        assert!(!needs_ascii_handle("hrnek-modry-2"));
        let taken: HashSet<String> = ["a".to_string(), "a-2".to_string()].into();
        assert_eq!(unique_handle("a", &taken), "a-3");
    }
}
