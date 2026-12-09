//! Pokladna a platby (díl 6): platební kolekce a relace, poskytovatelé projektu
//! (ComGate, dobírka, platba při vyzvednutí, systémový pro 0 Kč), dokončení košíku
//! (`completeCartWorkflow`), vlastní routy pokladny, oznámení ComGate a vedlejší
//! účinky objednávky.
//!
//! - `payment` — modul plateb Medusy (kolekce, relace, autorizace, zachycení),
//! - `providers` — poskytovatelé, `comgate` přes `integrations::comgate`,
//! - `complete` + `order` — dokončení košíku, objednávka, rezervace, akce,
//! - `project` — pravidla projektu (země, doběrečné, háček validate…),
//! - `routes` — HTTP, `effects` — subscribery `order.placed` / `payment.captured`,
//! - `webhook` — `POST /hooks/payment/pp_comgate_comgate` a `processPaymentWorkflow`.

pub mod captured;
pub mod commission;
pub mod complete;
pub mod confirmation;
pub mod courses;
pub mod dbx;
pub mod documents;
pub mod effects;
pub mod graph;
pub mod idoklad_hook;
pub mod invoice;
pub mod legal;
pub mod order;
pub mod payment;
pub mod pickup;
pub mod project;
pub mod providers;
pub mod refunds;
pub mod routes;
pub mod shipping_name;
pub mod vouchers;
pub mod workshop;
pub mod webhook;

use std::sync::OnceLock;

use sqlx::PgPool;

use crate::{config::Config, provoz::Ctx};

pub use routes::router;

static SHARED: OnceLock<(Config, reqwest::Client, crate::provoz::Env)> = OnceLock::new();

/// Kontext pro práci pokladny (HTTP klient, nastavení, adresy služeb). Košík ho
/// potřebuje i tam, kde má jen pool (přepočet platební kolekce zahodí relaci u ComGate).
pub fn ctx(pool: &PgPool) -> Ctx {
    let (cfg, http, env) = SHARED.get_or_init(|| {
        let cfg = Config::from_env().expect("konfigurace");
        (cfg, reqwest::Client::new(), crate::provoz::Env::from_env())
    });
    Ctx { db: pool.clone(), http: http.clone(), cfg: cfg.clone(), env: env.clone(), clock: None }
}

pub(crate) fn init(cfg: &Config, http: &reqwest::Client) {
    let _ = SHARED.set((cfg.clone(), http.clone(), crate::provoz::Env::from_env()));
}
