//! `backend-rs demo status|seed|remove` — ukázková data pro předvedení provozu.
//!
//! Vše má id s `demo` a e-maily `@ukazka.test` (storefront je neposílá), objednávky
//! `metadata.demo = true` a čísla od #9001. `remove` je smaže a ostrá data nechá být.
//! SQL generuje `node backend/demo/build.mjs`.

use anyhow::{bail, Result};
use sqlx::PgPool;

use crate::{activities::sessions, auth::password};

const BASE_SEED: &str = include_str!("../tools/activities-seed-fom.sql");
const SEED: &str = include_str!("../demo/seed.sql");
const REMOVE: &str = include_str!("../demo/remove.sql");
const DEFAULT_PASSWORD: &str = "Ukazka-2026";

const COUNTS: &[(&str, &str)] = &[
    ("zákazníci", "select count(*) from customer where id like 'cus_demo_%'"),
    ("děti", "select count(*) from act_child where id like 'achild_demo_%'"),
    ("přihlášky", "select count(*) from act_registration where id like 'areg_demo_%'"),
    ("předpisy plateb", "select count(*) from act_charge where id like 'achg_demo_%'"),
    ("tréninky", "select count(*) from act_session where id like 'ases_demo_%'"),
    ("docházka", "select count(*) from act_attendance a join act_session s on s.id = a.session_id where s.id like 'ases_demo_%'"),
    ("produkty", "select count(*) from product where id like 'prod_demo_%'"),
    ("objednávky", "select count(*) from \"order\" where id like 'order_demo_%'"),
    ("recenze", "select count(*) from review where id like 'rev_demo_%'"),
];

pub async fn run(pool: &PgPool, writes: bool, action: &str) -> Result<()> {
    match action {
        "status" => {}
        "seed" | "remove" if !writes => bail!("Ukázková data zapisují: spusť s ENGINE_WRITE=1."),
        "seed" => seed(pool).await?,
        "remove" => {
            let mut tx = pool.begin().await?;
            sqlx::raw_sql(REMOVE).execute(&mut *tx).await?;
            tx.commit().await?;
            println!("Ukázková data smazána.");
        }
        other => bail!("Neznámá akce {other}. Použij: backend-rs demo status | seed | remove"),
    }
    print_counts(pool).await
}

async fn seed(pool: &PgPool) -> Result<()> {
    let mut tx = pool.begin().await?;
    let club: bool = sqlx::query_scalar("select exists(select 1 from act_club where id = 'aclub_parkour_pisek')").fetch_one(&mut *tx).await?;
    if !club {
        println!("Chybí kroužek FOM — zakládám spolek, sezónu a skupiny.");
        sqlx::raw_sql(BASE_SEED).execute(&mut *tx).await?;
    }
    sqlx::raw_sql(SEED).execute(&mut *tx).await?;
    let pass = std::env::var("DEMO_PASSWORD").ok().filter(|p| !p.is_empty()).unwrap_or_else(|| DEFAULT_PASSWORD.into());
    sqlx::query("update provider_identity set provider_metadata = jsonb_build_object('password', $1::text) where id like 'provid_demo_%'")
        .bind(password::hash(&pass))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let made = sessions::generate_all(pool).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    println!("Ukázková data nahraná (nových budoucích tréninků: {made}).");
    println!("Přihlášení: jana.novakova@ukazka.test / heslo z DEMO_PASSWORD nebo výchozí.");
    Ok(())
}

async fn print_counts(pool: &PgPool) -> Result<()> {
    for (label, sql) in COUNTS {
        let n: i64 = sqlx::query_scalar(sql).fetch_one(pool).await?;
        println!("  {label:16} {n}");
    }
    Ok(())
}
