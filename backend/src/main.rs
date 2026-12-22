//! backend-rs — backend ValeEcom v Rustu nad stejnou databází (a Studiem) jako Medusa.
//!
//!   cargo run                 # serve: API na ENGINE_PORT (výchozí 9300)
//!   cargo run -- status       # databáze, Medusa, Studio — co je dostupné
//!   cargo run -- check        # schéma databáze proti snímku Medusy 2.18
//!   cargo run -- migrate      # prázdná DB: založí schéma; sdílená DB: jen check
//!   cargo run -- jobs         # joby: které umí Rust, rozvrh, další běh
//!   cargo run -- job <název>  # pustí job hned (pod zámkem, zapíše do deníku)
//!   cargo run -- scheduler    # jen plánovač jobů, bez API
//!   cargo run -- demo seed    # ukázková data: demo status | seed | remove

mod activities;
mod admin;
mod auth;
mod cart;
mod checkout;
mod claims;
mod body;
mod config;
mod customers;
mod db;
mod demo;
mod email;
mod error;
mod fields;
mod ids;
mod integrations;
mod jobs;
mod keys;
mod migrate;
mod order_engine;
mod provoz;
mod proxy;
mod proxylog;
mod store;

use std::{net::SocketAddr, sync::Arc, time::Duration};

use anyhow::Result;
use axum::{
    http::HeaderValue,
    middleware,
    routing::{get, post},
    Router,
};
use regex::Regex;
use sqlx::PgPool;
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, CorsLayer};

use crate::config::Config;

pub struct AppState {
    pub cfg: Config,
    pub db: PgPool,
    pub http: reqwest::Client,
    pub keys: keys::KeyCache,
    /// Session, strop obnovy hesla, poslední návštěvy — v paměti procesu.
    pub auth: auth::AuthState,
}

/// CORS jako Medusa: seznam adres, položka `/…/` je regulární výraz.
fn cors(origins: &[String]) -> CorsLayer {
    let exact: Vec<String> = origins.iter().filter(|o| !o.starts_with('/')).cloned().collect();
    let patterns: Vec<Regex> = origins
        .iter()
        .filter_map(|o| o.strip_prefix('/').and_then(|o| o.strip_suffix('/')))
        .filter_map(|p| Regex::new(p).ok())
        .collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin: &HeaderValue, _| {
            let Ok(o) = origin.to_str() else { return false };
            exact.iter().any(|e| e == o) || patterns.iter().any(|p| p.is_match(o))
        }))
        .allow_credentials(true)
        .allow_methods(AllowMethods::mirror_request())
        .allow_headers(AllowHeaders::mirror_request())
}

fn router(state: Arc<AppState>) -> Router {
    let store = Router::new()
        .route("/store/regions", get(store::regions::list))
        .route("/store/regions/{id}", get(store::regions::retrieve))
        .route("/store/products", get(store::products::list))
        .route("/store/products/{id}", get(store::products::retrieve))
        .route("/store/product-categories", get(store::categories::list))
        .route("/store/product-categories/{id}", get(store::categories::retrieve))
        .route("/store/collections", get(store::collections::list))
        .route("/store/collections/{id}", get(store::collections::retrieve))
        // Vlastní routy projektu (jen čtení).
        .route("/store/shop-status", get(store::shop_status::get))
        .route("/store/products/{id}/reviews", get(store::reviews::list))
        .route("/store/products/{id}/production-profile", get(store::production_profile::get))
        .route("/store/price-history/reference", get(store::price_history::reference))
        .route("/store/texty", get(store::texty::texty))
        .route("/store/bundle-products", get(store::bundle_products::list))
        .route("/store/bundle-products/{id}", get(store::bundle_products::retrieve))
        .route("/store/legal/facts", get(store::texty::legal_facts))
        .route("/store/legal/shipping-prices", get(store::texty::shipping_prices))
        .route("/store/comgate/methods", get(store::comgate_methods::get))
        .route(
            "/store/consent-log",
            post(store::consent_log::post).route_layer(middleware::from_fn_with_state(state.clone(), proxy::require_writes)),
        )
        .route_layer(middleware::from_fn_with_state(state.clone(), keys::require_publishable_key))
        .layer(cors(&state.cfg.store_cors));

    Router::new()
        .route("/health", get(|| async { "OK" }))
        // Medusa Cloud (`/cloud/auth`): admin se ptá, jestli je zapnuté přihlášení přes Cloud.
        .route("/cloud/auth", get(auth::cloud_auth))
        .merge(store)
        .merge(auth::router(state.clone()))
        .merge(admin::router(state.clone()))
        .merge(store::customers::router(state.clone()))
        .merge(store::orders::router(state.clone()))
        .merge(cart::router(state.clone()))
        .merge(checkout::router(state.clone()))
        .merge(store::public::router(state.clone()))
        .merge(activities::router(state.clone()))
        .merge(activities::public_router(state.clone()).layer(cors(&state.cfg.store_cors)))
        .fallback(proxy::fallback)
        // Známá cesta, jiná metoda (např. GET /store/customers) → také Medusa, ne 405.
        .method_not_allowed_fallback(proxy::fallback)
        // Provozní deník `/store/*` (`zapisovacProvozu`) — uvnitř `mark_rust`, aby poznal
        // odpovědi přeposlané Meduse (ty si zapíše Medusa sama).
        .layer(middleware::from_fn_with_state(state.clone(), store::orders::denik::zapisovac_obchod))
        .layer(middleware::from_fn(proxy::mark_rust))
        .layer(middleware::from_fn(proxylog::record))
        .with_state(state)
}

async fn status(cfg: &Config, pool: &PgPool, http: &reqwest::Client) -> Result<bool> {
    let mut ok = true;
    println!("Databáze   {}  ({})", cfg.database_label(), if cfg.writes { "ZÁPIS povolen" } else { "jen čtení" });
    let ver: String = sqlx::query_scalar("show server_version").fetch_one(pool).await?;
    let ro: String = sqlx::query_scalar("show default_transaction_read_only").fetch_one(pool).await?;
    let regions: i64 = sqlx::query_scalar("select count(*) from region where deleted_at is null").fetch_one(pool).await.unwrap_or(-1);
    let products: i64 = sqlx::query_scalar("select count(*) from product where deleted_at is null").fetch_one(pool).await.unwrap_or(-1);
    println!("           Postgres {ver}, read_only={ro}, regionů {regions}, výrobků {products}");

    match &cfg.medusa_url {
        Some(u) => match http.get(format!("{u}/health")).timeout(Duration::from_secs(5)).send().await {
            Ok(r) if r.status().is_success() => println!("Medusa     {u}  OK"),
            Ok(r) => println!("Medusa     {u}  odpověď {}", r.status()),
            Err(e) => println!("Medusa     {u}  nedostupná ({e})"),
        },
        None => println!("Medusa     (MEDUSA_URL nenastaveno — neznámé routy vrátí 404)"),
    }

    match (&cfg.studio_url, &cfg.studio_key) {
        (Some(u), Some(k)) => {
            let r = http
                .get(format!("{}/rest/v1/", u.trim_end_matches('/')))
                .header("apikey", k)
                .bearer_auth(k)
                .timeout(Duration::from_secs(8))
                .send()
                .await;
            match r {
                Ok(r) if r.status().is_success() => println!("Studio     {u}  OK"),
                Ok(r) => {
                    ok = false;
                    println!("Studio     {u}  odpověď {}", r.status())
                }
                Err(e) => {
                    ok = false;
                    println!("Studio     {u}  nedostupné ({e})")
                }
            }
        }
        (Some(u), None) => println!("Studio     {u}  (chybí SUPABASE_SERVICE_ROLE_KEY)"),
        _ => println!("Studio     (SUPABASE_URL nenastaveno)"),
    }
    Ok(ok)
}

fn print_report(r: &migrate::Report) {
    println!(
        "Schéma Medusy {}: tabulek čekám {}, v databázi {} (navíc vlastních {}), migrací Medusy {}/{}",
        r.medusa,
        r.tables_expected,
        r.tables_found,
        r.extra_tables.len(),
        r.medusa_migrations_found,
        r.medusa_migrations_expected
    );
    for (title, list) in [
        ("Chybí tabulky", &r.missing_tables),
        ("Chybí sloupce", &r.missing_columns),
        ("Jiný typ", &r.type_changes),
        ("Chybí migrace Medusy", &r.medusa_migrations_missing),
    ] {
        if !list.is_empty() {
            println!("  {title} ({}):", list.len());
            for x in list.iter().take(20) {
                println!("    {x}");
            }
        }
    }
    println!("{}", if r.ok() { "Schéma OK" } else { "Schéma NESEDÍ" });
}

/// `JOBS_ONLY=a,b` — plánovat jen vybrané joby (ostatní nechat Meduse).
fn jobs_only() -> Option<Vec<String>> {
    std::env::var("JOBS_ONLY").ok().map(|v| v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
}

/// `JOBS_EXCLUDE=a,b` — tyhle neplánovat.
fn jobs_exclude() -> Vec<String> {
    std::env::var("JOBS_EXCLUDE").ok().map(|v| v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()).unwrap_or_default()
}

/// Hlavní vlákno Windows má 1 MB zásobníku — sestavení routeru se stovkami rout v debug buildu
/// ho přeteče (segfault bez výpisu). Běh proto jde ve vlákně s větším zásobníkem a s většími
/// zásobníky pracovních vláken Tokia; v release buildu to nic nestojí.
fn main() -> Result<()> {
    std::thread::Builder::new()
        .name("backend-rs".into())
        .stack_size(64 * 1024 * 1024)
        .spawn(|| tokio::runtime::Builder::new_multi_thread().enable_all().thread_stack_size(16 * 1024 * 1024).build()?.block_on(run()))?
        .join()
        .map_err(|_| anyhow::anyhow!("hlavní vlákno backend-rs spadlo"))?
}

async fn run() -> Result<()> {
    let env_files = config::load_env_files();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_env("RUST_LOG").unwrap_or_else(|_| "backend_rs=info".into()))
        .init();
    let cfg = Config::from_env()?;
    let cmd = std::env::args().nth(1).unwrap_or_else(|| "serve".into());
    let http = reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).build()?;

    match cmd.as_str() {
        "status" => {
            for f in &env_files {
                println!("env        {}", f.display());
            }
            let pool = db::connect(&cfg, 2).await?;
            let ok = status(&cfg, &pool, &http).await?;
            std::process::exit(if ok { 0 } else { 1 });
        }
        "check" => {
            let pool = db::connect(&cfg, 2).await?;
            let r = migrate::check(&pool).await?;
            print_report(&r);
            std::process::exit(if r.ok() { 0 } else { 1 });
        }
        "migrate" => {
            let pool = db::connect(&cfg, 2).await?;
            match migrate::migrate(&pool, cfg.writes).await? {
                migrate::Outcome::SharedWithMedusa(r) => {
                    println!("Databáze patří Meduse — schéma nechávám být, jen kontroluji.");
                    print_report(&r);
                    std::process::exit(if r.ok() { 0 } else { 1 });
                }
                migrate::Outcome::Applied(list) => println!("Použito: {}", list.join(", ")),
                migrate::Outcome::UpToDate => println!("Vše použité."),
            }
        }
        "jobs" => {
            let now = chrono::Utc::now();
            println!("Rust ({}):", jobs::registry().len());
            for j in jobs::registry() {
                let next = jobs::cron::Cron::parse(j.schedule).ok().and_then(|c| c.next_after(now));
                println!("  {:34} {:22} další {}", j.name, j.schedule, next.map(|n| n.to_rfc3339()).unwrap_or_default());
            }
            println!("Zůstává v Meduse ({}):", jobs::REMAINING_IN_MEDUSA.len());
            for (n, s) in jobs::REMAINING_IN_MEDUSA {
                println!("  {n:34} {s}");
            }
        }
        "job" => {
            let Some(name) = std::env::args().nth(2) else {
                eprintln!("Použij: backend-rs job <název>   (seznam: backend-rs jobs)");
                std::process::exit(2);
            };
            if !cfg.writes {
                eprintln!("Joby zapisují: spusť s ENGINE_WRITE=1 (jen nad místní databází).");
                std::process::exit(2);
            }
            let pool = db::connect(&cfg, 4).await?;
            let mut ctx = provoz::Ctx::new(pool, http, cfg);
            // `JOBS_NOW=2026-12-05T12:00:00Z` — job počítá, jako by bylo tehdy (srovnání s Medusou).
            if let Some(t) = std::env::var("JOBS_NOW").ok().and_then(|t| chrono::DateTime::parse_from_rfc3339(&t).ok()) {
                ctx.clock = Some(t.with_timezone(&chrono::Utc));
            }
            match jobs::run_now(&ctx, &name).await {
                Ok(o) => println!("{name}: {o:?}"),
                Err(e) => {
                    eprintln!("{name}: {e:#}");
                    std::process::exit(1);
                }
            }
        }
        "demo" => {
            let action = std::env::args().nth(2).unwrap_or_else(|| "status".into());
            let pool = db::connect(&cfg, 2).await?;
            demo::run(&pool, cfg.writes, &action).await?;
        }
        "scheduler" => {
            if !cfg.writes {
                eprintln!("Joby zapisují: spusť s ENGINE_WRITE=1 (jen nad místní databází).");
                std::process::exit(2);
            }
            let pool = db::connect(&cfg, 6).await?;
            let planned = jobs::scheduler::spawn(provoz::Ctx::new(pool, http, cfg), jobs_only(), jobs_exclude());
            tracing::info!(jobs = ?planned, "plánovač jobů běží");
            let _ = tokio::signal::ctrl_c().await;
        }
        "serve" => {
            let pool = db::connect(&cfg, 10).await?;
            if std::env::var("JOBS").ok().as_deref() == Some("1") {
                if cfg.writes {
                    let planned = jobs::scheduler::spawn(provoz::Ctx::new(pool.clone(), http.clone(), cfg.clone()), jobs_only(), jobs_exclude());
                    tracing::info!(jobs = ?planned, "plánovač jobů běží");
                } else {
                    tracing::warn!("JOBS=1 bez ENGINE_WRITE=1 — joby zapisují, plánovač nepouštím");
                }
            }
            // ENGINE_HOST=:: na Railway (soukromá síť i přes IPv6); místně 0.0.0.0.
            let host: std::net::IpAddr = std::env::var("ENGINE_HOST").ok().and_then(|h| h.trim().parse().ok()).unwrap_or(std::net::IpAddr::from([0, 0, 0, 0]));
            let addr = SocketAddr::new(host, cfg.port);
            tracing::info!(
                db = %cfg.database_label(),
                writes = cfg.writes,
                medusa = cfg.medusa_url.as_deref().unwrap_or("-"),
                "backend-rs na http://localhost:{}",
                cfg.port
            );
            let state = Arc::new(AppState { cfg, db: pool, http, keys: Default::default(), auth: Default::default() });
            activities::ensure_schema(&state).await;
            if state.cfg.writes {
                match crate::auth::identity::ensure_bootstrap_admin(&state.db).await {
                    Ok(true) => tracing::info!("založen správce obchodu z ADMIN_BOOTSTRAP_EMAIL"),
                    Ok(false) => {}
                    Err(e) => tracing::warn!(error = ?e, "správce z ADMIN_BOOTSTRAP_EMAIL se nepodařilo založit"),
                }
            }
            activities::jobs::spawn(state.clone());
            let listener = tokio::net::TcpListener::bind(addr).await?;
            axum::serve(listener, router(state))
                .with_graceful_shutdown(async {
                    let _ = tokio::signal::ctrl_c().await;
                })
                .await?;
        }
        other => {
            eprintln!("Neznámý příkaz {other}. Použij: serve | status | check | migrate | jobs | job <název> | scheduler | demo [status|seed|remove]");
            std::process::exit(2);
        }
    }
    Ok(())
}
