//! Nastavení z proměnných prostředí — stejná jména jako u Medusy (`backend/.env`),
//! takže stačí zkopírovat její `.env`. Pořadí: prostředí procesu > `backend-rs/.env`
//! > `backend/.env` vedle (co chybí, doplní Medusin soubor).

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};

#[derive(Clone, Debug)]
pub struct Config {
    pub database_url: String,
    pub port: u16,
    pub jwt_secret: String,
    pub cookie_secret: String,
    pub store_cors: Vec<String>,
    pub admin_cors: Vec<String>,
    pub auth_cors: Vec<String>,
    /// Medusa, které se přepošle všechno, co Rust ještě neumí. Prázdné = 404.
    pub medusa_url: Option<String>,
    /// Studio (ValeCMS nad Supabase) — stejné jako ve storefrontu.
    pub studio_url: Option<String>,
    pub studio_key: Option<String>,
    /// Zápis do databáze. Výchozí je jen čtení; zápis mimo localhost chce druhý vypínač.
    pub writes: bool,
    pub db_is_local: bool,
    /// Platnost JWT jako `http.jwtExpiresIn` Medusy (`JWT_EXPIRES_IN`, medusa-config: výchozí `30d`).
    pub jwt_expires_in: String,
    /// `NODE_ENV` production/staging → session cookie `Secure; SameSite=Lax` jako Medusa.
    pub production: bool,
    /// Veřejná adresa obchodu (odkazy v e-mailech), `STOREFRONT_PUBLIC_URL` / `MEDUSA_STOREFRONT_URL`.
    pub storefront_public_url: Option<String>,
    /// Kam backend posílá e-maily (`/api/internal/email/send`); bez ní veřejná adresa.
    pub storefront_internal_url: Option<String>,
    /// Výchozí země odkazů (`STOREFRONT_COUNTRY`, jinak `cz`).
    pub storefront_country: String,
    /// Společné tajemství backend ↔ obchod (`SERVICE_PAIR_SECRET`, jinak `REVALIDATE_SECRET`).
    pub service_pair_secret: Option<String>,
    /// `STORE_API_PRIVATE=1`: /store a /auth/customer jen s hlavičkou `x-shop-server` (S2).
    pub store_api_private: bool,
}

fn env_files() -> Vec<PathBuf> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut out = vec![PathBuf::from(".env"), manifest.join(".env")];
    for base in [Path::new(".."), manifest.parent().unwrap_or(manifest)] {
        out.push(base.join("backend").join(".env"));
    }
    out
}

/// Načte `.env` soubory (nepřepisují, co už v prostředí je) a vrátí, které se našly.
pub fn load_env_files() -> Vec<PathBuf> {
    let mut seen = Vec::new();
    for f in env_files() {
        let Ok(canon) = f.canonicalize() else { continue };
        if seen.contains(&canon) {
            continue;
        }
        if dotenvy::from_path(&canon).is_ok() {
            seen.push(canon);
        }
    }
    seen
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn list(name: &str) -> Vec<String> {
    var(name)
        .map(|v| v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default()
}

fn flag(name: &str) -> bool {
    matches!(var(name).as_deref(), Some("1" | "true" | "yes"))
}

pub fn is_local_host(database_url: &str) -> bool {
    url::Url::parse(database_url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .is_some_and(|h| matches!(h.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]"))
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let database_url = var("DATABASE_URL").context("Chybí DATABASE_URL (zkopíruj backend/.env do backend-rs/.env)")?;
        let port = var("ENGINE_PORT")
            .or_else(|| var("PORT"))
            .map(|p| p.parse::<u16>().context("ENGINE_PORT/PORT není číslo"))
            .transpose()?
            .unwrap_or(9300);
        let db_is_local = is_local_host(&database_url);
        let want_writes = flag("ENGINE_WRITE");
        if want_writes && !db_is_local && !flag("ENGINE_ALLOW_REMOTE_WRITE") {
            bail!(
                "ENGINE_WRITE=1 nad vzdálenou databází je zakázané. Sdílenou databázi zapisuje Medusa; \
                 když to opravdu chceš, přidej ENGINE_ALLOW_REMOTE_WRITE=1."
            );
        }
        Ok(Self {
            database_url,
            port,
            jwt_secret: var("JWT_SECRET").unwrap_or_else(|| "supersecret".into()),
            cookie_secret: var("COOKIE_SECRET").unwrap_or_else(|| "supersecret".into()),
            store_cors: list("STORE_CORS"),
            admin_cors: list("ADMIN_CORS"),
            auth_cors: list("AUTH_CORS"),
            medusa_url: var("MEDUSA_URL").map(|u| u.trim_end_matches('/').to_string()),
            studio_url: var("SUPABASE_URL").or_else(|| var("NEXT_PUBLIC_SUPABASE_URL")),
            studio_key: var("SUPABASE_SERVICE_ROLE_KEY"),
            writes: want_writes,
            db_is_local,
            jwt_expires_in: var("JWT_EXPIRES_IN").unwrap_or_else(|| "30d".into()),
            production: matches!(var("NODE_ENV").as_deref(), Some("production" | "staging")),
            storefront_public_url: var("STOREFRONT_PUBLIC_URL")
                .or_else(|| var("MEDUSA_STOREFRONT_URL"))
                .map(|u| u.trim_end_matches('/').to_string()),
            storefront_internal_url: var("STOREFRONT_INTERNAL_URL").map(|u| u.trim_end_matches('/').to_string()),
            storefront_country: var("STOREFRONT_COUNTRY").unwrap_or_else(|| "cz".into()).to_lowercase(),
            service_pair_secret: var("SERVICE_PAIR_SECRET").or_else(|| var("REVALIDATE_SECRET")),
            store_api_private: var("STORE_API_PRIVATE").as_deref() == Some("1"),
        })
    }

    /// Adresa databáze bez hesla — do výpisů.
    pub fn database_label(&self) -> String {
        match url::Url::parse(&self.database_url) {
            Ok(u) => format!(
                "{}@{}:{}{}",
                u.username(),
                u.host_str().unwrap_or("?"),
                u.port().map(|p| p.to_string()).unwrap_or_else(|| "5432".into()),
                u.path()
            ),
            Err(_) => "(neplatná DATABASE_URL)".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_hosts() {
        assert!(is_local_host("postgres://a:b@127.0.0.1:55432/eshop"));
        assert!(is_local_host("postgres://a:b@localhost/eshop"));
        assert!(!is_local_host("postgres://a:b@roundhouse.proxy.rlwy.net:1234/railway"));
        assert!(!is_local_host("postgres://a:b@postgres.railway.internal:5432/railway"));
    }
}
