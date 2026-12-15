//! Migrace. Dvě situace:
//!
//! - **Sdílená databáze s Medusou** (má `mikro_orm_migrations`): schéma vlastní Medusa,
//!   Rust nic nemění a jen ověří, že má všechno, co potřebuje (`check`).
//! - **Prázdná databáze** (Rust běží sám): `migrate` založí celé schéma Medusy 2.18
//!   ze snímku `migrations/0001_medusa_baseline.sql` a zapíše ho do `rs_migrations`.
//!
//! Další migrace Rustu (`0002_…`) půjdou do `MIGRATIONS` a do stejné knihy.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use sqlx::{PgPool, Row};

pub const MIGRATIONS: &[(&str, &str)] = &[
    ("0001_medusa_baseline", include_str!("../migrations/0001_medusa_baseline.sql")),
    // Číselníky, které Medusa zakládá až při startu (měny, země, poskytovatelé).
    ("0002_reference_data", include_str!("../migrations/0002_reference_data.sql")),
];

const SCHEMA_JSON: &str = include_str!("../schema/medusa-schema.json");

#[derive(Deserialize)]
struct Snapshot {
    medusa: String,
    tables: BTreeMap<String, Vec<SnapColumn>>,
    migrations: Vec<String>,
}

#[derive(Deserialize)]
struct SnapColumn {
    name: String,
    #[serde(rename = "type")]
    ty: String,
}

#[derive(Debug, Default)]
pub struct Report {
    pub medusa: String,
    pub tables_expected: usize,
    pub tables_found: usize,
    pub missing_tables: Vec<String>,
    pub missing_columns: Vec<String>,
    pub type_changes: Vec<String>,
    pub extra_tables: Vec<String>,
    pub medusa_migrations_expected: usize,
    pub medusa_migrations_found: usize,
    pub medusa_migrations_missing: Vec<String>,
}

impl Report {
    pub fn ok(&self) -> bool {
        self.missing_tables.is_empty() && self.missing_columns.is_empty() && self.medusa_migrations_missing.is_empty()
    }
}

async fn public_tables(pool: &PgPool) -> Result<BTreeSet<String>> {
    let rows = sqlx::query(
        "select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace \
         where n.nspname = 'public' and c.relkind in ('r','p')",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(|r| r.get::<String, _>(0)).collect())
}

/// Porovná živou databázi se snímkem schématu. Jen čte.
pub async fn check(pool: &PgPool) -> Result<Report> {
    let snap: Snapshot = serde_json::from_str(SCHEMA_JSON).context("schema/medusa-schema.json")?;
    let live_tables = public_tables(pool).await?;
    let cols = sqlx::query(
        "select table_name::text, column_name::text, data_type::text, udt_name::text, character_maximum_length \
         from information_schema.columns where table_schema = 'public'",
    )
    .fetch_all(pool)
    .await?;
    let mut live: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for r in &cols {
        let (t, c, dt, udt): (String, String, String, String) = (r.get(0), r.get(1), r.get(2), r.get(3));
        let len: Option<i32> = r.get(4);
        let ty = match dt.as_str() {
            "character varying" => len.map(|l| format!("varchar({l})")).unwrap_or_else(|| "text".into()),
            "timestamp with time zone" => "timestamptz".into(),
            "timestamp without time zone" => "timestamp".into(),
            "ARRAY" => format!("{}[]", udt.trim_start_matches('_')),
            "USER-DEFINED" => format!("\"{udt}\""),
            _ => dt,
        };
        live.entry(t).or_default().insert(c, ty);
    }

    let mut rep = Report {
        medusa: snap.medusa.clone(),
        tables_expected: snap.tables.len(),
        tables_found: live_tables.len(),
        medusa_migrations_expected: snap.migrations.len(),
        ..Default::default()
    };
    for (t, want) in &snap.tables {
        let Some(have) = live.get(t) else {
            rep.missing_tables.push(t.clone());
            continue;
        };
        for c in want {
            match have.get(&c.name) {
                None => rep.missing_columns.push(format!("{t}.{}", c.name)),
                // numeric(p,s) se v information_schema hlásí jen jako numeric — to nevadí.
                Some(ty) if ty != &c.ty && !(c.ty.starts_with("numeric") && ty.starts_with("numeric")) => {
                    rep.type_changes.push(format!("{t}.{}: {} → {ty}", c.name, c.ty))
                }
                _ => {}
            }
        }
    }
    rep.extra_tables = live_tables.iter().filter(|t| !snap.tables.contains_key(*t)).cloned().collect();

    if live_tables.contains("mikro_orm_migrations") {
        let done: BTreeSet<String> = sqlx::query("select name from mikro_orm_migrations")
            .fetch_all(pool)
            .await?
            .iter()
            .map(|r| r.get::<String, _>(0))
            .collect();
        rep.medusa_migrations_found = done.len();
        rep.medusa_migrations_missing = snap.migrations.iter().filter(|m| !done.contains(*m)).cloned().collect();
    } else {
        rep.medusa_migrations_missing = snap.migrations.clone();
    }
    Ok(rep)
}

pub enum Outcome {
    /// Databáze patří Meduse — nic se nepustilo.
    SharedWithMedusa(Report),
    /// Prázdná databáze — založeno schéma, seznam použitých migrací.
    Applied(Vec<&'static str>),
    /// Vše už bylo použité.
    UpToDate,
}

/// Migrace vlastních modulů Rustu (tabulky, o kterých Medusa neví — `act_*` aktivit spolku).
/// Mají vlastní knihu `rs_module_migrations`, takže se pustí i nad databází, kterou ještě
/// sdílí Medusa (její schéma se nemění), i nad databází Rustu (po `MIGRATIONS`).
pub const MODULE_MIGRATIONS: &[(&str, &str)] = &[
    ("0003_activities", include_str!("../migrations/0003_activities.sql")),
    ("0004_activities_trials_inquiries", include_str!("../migrations/0004_activities_trials_inquiries.sql")),
    ("0005_activities_events_makeups", include_str!("../migrations/0005_activities_events_makeups.sql")),
    ("0006_activities_email_texts", include_str!("../migrations/0006_activities_email_texts.sql")),
    ("0008_activities_series", include_str!("../migrations/0008_activities_series.sql")),
    ("0009_activities_excuse_slots", include_str!("../migrations/0009_activities_excuse_slots.sql")),
    ("0010_shop_audit", include_str!("../migrations/0010_shop_audit.sql")),
    ("0011_activities_documents", include_str!("../migrations/0011_activities_documents.sql")),
    // Základ obchodu FOM (obchod, oblasti, klíč webu, sklad, doprava) — na prázdné DB po 0001/0002.
    ("0007_fom_bootstrap", include_str!("../migrations/0007_fom_bootstrap.sql")),
];

pub async fn migrate_modules(pool: &PgPool) -> Result<Vec<&'static str>> {
    let mut tx = pool.begin().await?;
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS rs_module_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    )
    .execute(&mut *tx)
    .await?;
    let done: BTreeSet<String> = sqlx::query("select name from rs_module_migrations").fetch_all(&mut *tx).await?.iter().map(|r| r.get::<String, _>(0)).collect();
    let mut applied = Vec::new();
    for (name, sql) in MODULE_MIGRATIONS {
        if done.contains(*name) {
            continue;
        }
        sqlx::raw_sql(sql).execute(&mut *tx).await.with_context(|| format!("migrace modulu {name}"))?;
        sqlx::query("insert into rs_module_migrations (name) values ($1)").bind(*name).execute(&mut *tx).await?;
        applied.push(*name);
    }
    tx.commit().await?;
    Ok(applied)
}

pub async fn migrate(pool: &PgPool, writes: bool) -> Result<Outcome> {
    let tables = public_tables(pool).await?;
    let has_ledger = tables.contains("rs_migrations");
    if tables.contains("mikro_orm_migrations") && !has_ledger {
        // Schéma Medusy se nechá být; vlastní moduly Rustu se ale doplní (jen se zápisem).
        if writes {
            let applied = migrate_modules(pool).await?;
            if !applied.is_empty() {
                println!("Moduly Rustu: {}", applied.join(", "));
            }
        }
        return Ok(Outcome::SharedWithMedusa(check(pool).await?));
    }
    if !tables.is_empty() && !has_ledger {
        bail!(
            "Databáze není prázdná a nepatří Meduse ani Rustu ({} tabulek). Nic nepouštím.",
            tables.len()
        );
    }
    if !writes {
        bail!("Migrace zapisují: spusť s ENGINE_WRITE=1 (jen nad místní databází).");
    }

    let mut tx = pool.begin().await?;
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS rs_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    )
    .execute(&mut *tx)
    .await?;
    let done: BTreeSet<String> = sqlx::query("select name from rs_migrations")
        .fetch_all(&mut *tx)
        .await?
        .iter()
        .map(|r| r.get::<String, _>(0))
        .collect();
    let mut applied = Vec::new();
    for (name, sql) in MIGRATIONS {
        if done.contains(*name) {
            continue;
        }
        sqlx::raw_sql(sql).execute(&mut *tx).await.with_context(|| format!("migrace {name}"))?;
        sqlx::query("insert into rs_migrations (name) values ($1)").bind(*name).execute(&mut *tx).await?;
        applied.push(*name);
    }
    tx.commit().await?;
    applied.extend(migrate_modules(pool).await?);
    Ok(if applied.is_empty() { Outcome::UpToDate } else { Outcome::Applied(applied) })
}
