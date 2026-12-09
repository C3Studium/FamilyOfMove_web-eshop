//! Provoz: věci, které nepatří jedné routě — kontext pro práci na pozadí
//! (`Ctx`), oznámení majitelce a e-maily přes notifikační tabulku (`notify`),
//! provozní deník a alarmy (`hlidka`), nastavení obchodu (`settings`).
//!
//! Používají je joby (`crate::jobs`) a později pokladna a admin.

pub mod customer_email;
pub mod env;
pub mod hlidka;
pub mod legal_facts;
pub mod notify;
pub mod order_totals;
pub mod settings;

use chrono::{DateTime, Utc};
use sqlx::PgPool;

use crate::config::Config;

pub use env::Env;

/// Všechno, co práce na pozadí potřebuje. V testech se do `env` dají adresy
/// místního mock serveru a `clock` zastaví čas.
#[derive(Clone)]
pub struct Ctx {
    pub db: PgPool,
    pub http: reqwest::Client,
    pub cfg: Config,
    pub env: Env,
    pub clock: Option<DateTime<Utc>>,
}

impl Ctx {
    pub fn new(db: PgPool, http: reqwest::Client, cfg: Config) -> Self {
        Self { db, http, env: Env::from_env(), cfg, clock: None }
    }

    /// „Teď“ — v testech pevný čas.
    pub fn now(&self) -> DateTime<Utc> {
        self.clock.unwrap_or_else(Utc::now)
    }
}
