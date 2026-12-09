//! Testovací souprava jobů: vlastní databáze (`eshop_jobs`, nikdy sdílená
//! `eshop`), čisté tabulky před každým testem, mock server místo obchodu
//! (e-maily), ComGate, ČP, iDoklad i Medusy.
//!
//! Databáze: `JOBS_TEST_DATABASE_URL`, jinak `DATABASE_URL` z `backend-rs/.env`
//! — ale jen když jméno databáze končí na `_jobs` nebo `_test`. Schéma založí
//! `ENGINE_WRITE=1 cargo run -- migrate`.
//!
//! Testy nad databází běží po jednom (globální zámek): joby čtou celé tabulky.

use std::{sync::OnceLock, time::Duration};

use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sqlx::{postgres::PgPoolOptions, PgPool};
use tokio::sync::{Mutex, MutexGuard};

use crate::{
    config::Config,
    integrations::{
        comgate,
        mock::{MockServer, Reply},
    },
    provoz::{Ctx, Env},
};

static DB_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// Tabulky, které se mezi testy nemažou (číselníky a knihy migrací).
const KEEP: &[&str] = &[
    "currency",
    "region_country",
    "notification_provider",
    "payment_provider",
    "fulfillment_provider",
    "tax_provider",
    "mikro_orm_migrations",
    "link_module_migrations",
    "script_migrations",
    "rs_migrations",
];

fn test_database_url() -> String {
    crate::config::load_env_files();
    let mut url = std::env::var("JOBS_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("JOBS_TEST_DATABASE_URL ani DATABASE_URL");
    // Bez JOBS_TEST_DATABASE_URL: místní `eshop` → `eshop_jobs` vedle (sdílená DB se nikdy nemaže).
    if std::env::var("JOBS_TEST_DATABASE_URL").is_err() {
        if let Ok(mut u) = url::Url::parse(&url) {
            let name = u.path().trim_start_matches('/').to_string();
            if !name.is_empty() && !name.ends_with("_jobs") && !name.ends_with("_test") {
                u.set_path(&format!("/{name}_jobs"));
                url = u.to_string();
            }
        }
    }
    let name = url::Url::parse(&url).ok().map(|u| u.path().trim_start_matches('/').to_string()).unwrap_or_default();
    assert!(
        name.ends_with("_jobs") || name.ends_with("_test"),
        "testy jobů mažou tabulky — databáze „{name}“ nekončí na _jobs/_test (nastav JOBS_TEST_DATABASE_URL)"
    );
    assert!(crate::config::is_local_host(&url), "testy jobů jen nad místní databází");
    url
}

pub struct Kit {
    pub db: PgPool,
    pub mock: MockServer,
    _guard: MutexGuard<'static, ()>,
}

pub fn email_reply() -> Reply {
    Reply::json("POST /api/internal/email/send", 200, json!({"id": "em_test", "status": "sent", "subject": "test"}))
}

impl Kit {
    /// Zamkne databázi, vyčistí ji a pustí mock (e-maily vždy + `replies`).
    pub async fn start(replies: &[Reply]) -> Self {
        Self::start_with_email(email_reply(), replies).await
    }

    /// Jako `start`, ale s vlastní odpovědí e-mailové služby obchodu.
    pub async fn start_with_email(email: Reply, replies: &[Reply]) -> Self {
        let guard = DB_LOCK.get_or_init(|| Mutex::new(())).lock().await;
        let db = PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(10))
            .connect(&test_database_url())
            .await
            .expect("testovací databáze (ENGINE_WRITE=1 cargo run -- migrate)");
        let tables: Vec<String> = sqlx::query_scalar(
            "select c.relname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'public' and c.relkind in ('r','p') and not (c.relname::text = any($1))",
        )
        .bind(KEEP.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        .fetch_all(&db)
        .await
        .unwrap();
        if !tables.is_empty() {
            let list = tables.iter().map(|t| format!("\"{t}\"")).collect::<Vec<_>>().join(", ");
            sqlx::raw_sql(&format!("truncate {list} cascade")).execute(&db).await.unwrap();
        }
        let mut all = vec![email];
        all.extend_from_slice(replies);
        let mock = MockServer::start(all).await;
        Self { db, mock, _guard: guard }
    }

    pub fn ctx_at(&self, now: &str) -> Ctx {
        let cfg = Config {
            database_url: "postgres://test@127.0.0.1/eshop_jobs".into(),
            port: 0,
            jwt_secret: "s".into(),
            cookie_secret: "c".into(),
            store_cors: vec![],
            admin_cors: vec![],
            auth_cors: vec![],
            medusa_url: Some(self.mock.url.clone()),
            studio_url: None,
            studio_key: None,
            writes: true,
            db_is_local: true,
            jwt_expires_in: "30d".into(),
            production: false,
            storefront_public_url: Some("https://obchod.test".into()),
            storefront_internal_url: Some(self.mock.url.clone()),
            storefront_country: "cz".into(),
            service_pair_secret: Some("pair-test".into()),
            store_api_private: false,
        };
        let env = Env {
            email_daily_quota: 0.0,
            backend_public_url: "https://admin.obchod.test".into(),
            comgate: Some(comgate::Config {
                merchant: "m".into(),
                secret: "s".into(),
                base_url: format!("{}/comgate", self.mock.url),
                timeout: Duration::from_secs(2),
            }),
            cp_tracking_url: format!("{}/cp-tracking", self.mock.url),
            medusa_url: Some(self.mock.url.clone()),
            ..Default::default()
        };
        Ctx {
            db: self.db.clone(),
            http: reqwest::Client::new(),
            cfg,
            env,
            clock: Some(DateTime::parse_from_rfc3339(now).unwrap().with_timezone(&Utc)),
        }
    }

    /// Těla e-mailů, které došly „obchodu“.
    pub fn emails(&self) -> Vec<Value> {
        self.mock.calls_to("POST /api/internal/email/send").iter().map(|c| c.json()).collect()
    }
}

pub async fn exec(ctx: &Ctx, sql: &str) {
    sqlx::raw_sql(sql).execute(&ctx.db).await.unwrap_or_else(|e| panic!("{e}\n{sql}"));
}

pub async fn rows(ctx: &Ctx, sql: &str) -> Vec<Value> {
    sqlx::query(sql).fetch_all(&ctx.db).await.unwrap().iter().map(|r| Value::Object(crate::db::row_json(r))).collect()
}

pub async fn notifications(ctx: &Ctx) -> Vec<Value> {
    rows(ctx, r#"select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status, external_id
                 from notification order by created_at, idempotency_key"#)
        .await
}

/// Obchod s nastavením (`store.metadata.merchant_settings`).
pub async fn store(ctx: &Ctx, merchant_settings: Value) {
    sqlx::query("insert into store (id, name, metadata) values ('store_test', 'Obchod', $1)")
        .bind(json!({ "merchant_settings": merchant_settings }))
        .execute(&ctx.db)
        .await
        .unwrap();
}
