//! Zápisy do databáze tak, jak je dělá MikroORM v Meduse:
//!
//! - `insert` — řádek jako JSON → `json_populate_record` (typy sloupců si převede
//!   Postgres), `created_at`/`updated_at` = teď,
//! - `update` — jen změněné sloupce (MikroORM zapisuje jen „špinavé“ vlastnosti) +
//!   `updated_at = now()`; nic se nezměnilo → žádný zápis,
//! - `soft_delete` — `deleted_at = updated_at = now()`,
//! - odkazy mezi moduly (`link_create` = `upsertMany` přes dvojici klíčů, nové `id`,
//!   `deleted_at = null`; `link_dismiss` = měkké smazání).

use serde_json::{Map, Value};
use sqlx::{PgConnection, Row};

use crate::{db::row_json, error::ApiResult, ids};

pub type Obj = Map<String, Value>;

fn cols(row: &Obj) -> String {
    row.keys().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", ")
}

/// INSERT jednoho řádku (časy doplní, když chybí).
pub async fn insert(tx: &mut PgConnection, table: &str, row: &Obj) -> ApiResult<()> {
    let mut row = row.clone();
    let now = Value::String(crate::db::iso(chrono::Utc::now()));
    for k in ["created_at", "updated_at"] {
        row.entry(k.to_string()).or_insert_with(|| now.clone());
    }
    let c = cols(&row);
    let sql = format!(r#"insert into "{table}" ({c}) select {c} from json_populate_record(null::"{table}", $1::json)"#);
    sqlx::query(&sql).bind(Value::Object(row).to_string()).execute(&mut *tx).await?;
    Ok(())
}

/// Řádek podle `id` (i smazaný).
pub async fn get(tx: &mut PgConnection, table: &str, id: &str) -> ApiResult<Option<Obj>> {
    let r = sqlx::query(&format!(r#"select * from "{table}" where id = $1"#)).bind(id).fetch_optional(&mut *tx).await?;
    Ok(r.as_ref().map(row_json))
}

/// Řádky dotazem s jedním parametrem (text nebo pole textů).
pub async fn rows(tx: &mut PgConnection, sql: &str, p: &[String]) -> ApiResult<Vec<Obj>> {
    let r = sqlx::query(sql).bind(p).fetch_all(&mut *tx).await?;
    Ok(r.iter().map(row_json).collect())
}

/// UPDATE změněných sloupců. Vrací, jestli se něco zapsalo.
pub async fn update(tx: &mut PgConnection, table: &str, current: &Obj, changes: &Obj) -> ApiResult<bool> {
    let diff: Obj = changes.iter().filter(|(k, v)| !same(current.get(*k), v)).map(|(k, v)| (k.clone(), v.clone())).collect();
    if diff.is_empty() {
        return Ok(false);
    }
    force_update(tx, table, current.get("id").and_then(Value::as_str).unwrap_or(""), &diff).await?;
    Ok(true)
}

/// UPDATE bez porovnání (`upsertWithReplace` zapíše vždy) + `updated_at = now()`.
pub async fn force_update(tx: &mut PgConnection, table: &str, id: &str, changes: &Obj) -> ApiResult<()> {
    if changes.is_empty() {
        sqlx::query(&format!(r#"update "{table}" set updated_at = now() where id = $1"#)).bind(id).execute(&mut *tx).await?;
        return Ok(());
    }
    let c = cols(changes);
    let sql = format!(r#"update "{table}" set ({c}, updated_at) = (select {c}, now() from json_populate_record(null::"{table}", $2::json)) where id = $1"#);
    sqlx::query(&sql).bind(id).bind(Value::Object(changes.clone()).to_string()).execute(&mut *tx).await?;
    Ok(())
}

/// Hodnoty JSON stejné? Čísla podle hodnoty (`450` = `450.0`).
fn same(a: Option<&Value>, b: &Value) -> bool {
    match (a, b) {
        (Some(Value::Number(x)), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Some(x), y) => x == y,
        (None, Value::Null) => true,
        (None, _) => false,
    }
}

pub async fn soft_delete_ids(tx: &mut PgConnection, table: &str, ids: &[String]) -> ApiResult<u64> {
    if ids.is_empty() {
        return Ok(0);
    }
    let r = sqlx::query(&format!(r#"update "{table}" set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null"#))
        .bind(ids)
        .execute(&mut *tx)
        .await?;
    Ok(r.rows_affected())
}

pub async fn hard_delete_ids(tx: &mut PgConnection, table: &str, ids: &[String]) -> ApiResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    sqlx::query(&format!(r#"delete from "{table}" where id = any($1)"#)).bind(ids).execute(&mut *tx).await?;
    Ok(())
}

/// Odkaz modulů (`link.create` → `upsertMany`): dvojice klíčů je primární klíč tabulky.
/// Existující řádek (i měkce smazaný) dostane nové `id`, `deleted_at = null`.
pub async fn link_create(tx: &mut PgConnection, table: &str, prefix: &str, a: (&str, &str), b: (&str, &str), extra: &Obj) -> ApiResult<()> {
    let mut row = Obj::new();
    row.insert("id".into(), Value::String(ids::entity_id(prefix)));
    row.insert(a.0.into(), Value::String(a.1.into()));
    row.insert(b.0.into(), Value::String(b.1.into()));
    for (k, v) in extra {
        row.insert(k.clone(), v.clone());
    }
    row.insert("deleted_at".into(), Value::Null);
    let now = Value::String(crate::db::iso(chrono::Utc::now()));
    row.insert("created_at".into(), now.clone());
    row.insert("updated_at".into(), now);
    let c = cols(&row);
    let mut set = vec!["id = excluded.id".to_string(), "deleted_at = null".to_string(), "updated_at = excluded.updated_at".to_string()];
    for k in extra.keys() {
        set.push(format!("\"{k}\" = excluded.\"{k}\""));
    }
    let sql = format!(
        r#"insert into "{table}" ({c}) select {c} from json_populate_record(null::"{table}", $1::json)
           on conflict ("{}", "{}") do update set {}"#,
        a.0,
        b.0,
        set.join(", ")
    );
    sqlx::query(&sql).bind(Value::Object(row).to_string()).execute(&mut *tx).await?;
    Ok(())
}

/// `link.dismiss` — měkké smazání odkazů dané dvojice.
pub async fn link_dismiss(tx: &mut PgConnection, table: &str, a: (&str, &str), b: (&str, &str)) -> ApiResult<()> {
    sqlx::query(&format!(
        r#"update "{table}" set deleted_at = now(), updated_at = now() where "{}" = $1 and "{}" = $2 and deleted_at is null"#,
        a.0, b.0
    ))
    .bind(a.1)
    .bind(b.1)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

/// Jeden sloupec z dotazu (text).
pub async fn strings(tx: &mut PgConnection, sql: &str, p: &[String]) -> ApiResult<Vec<String>> {
    let r = sqlx::query(sql).bind(p).fetch_all(&mut *tx).await?;
    Ok(r.iter().filter_map(|r| r.try_get::<String, _>(0).ok()).collect())
}

pub fn s<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}

/// `dbErrorMapper` Medusy (`@medusajs/utils` `dal/mikro-orm/db-error-mapper.js`): chyba
/// Postgresu z jedinečného indexu, cizího klíče nebo `not null` → hláška Medusy.
/// - 23505 → 400 `"<Tabulka> with <klíč>: <hodnota>, already exists."` (`t`/`f` → true/false),
/// - 23503 → 404 `"You tried to set relationship <klíč>: <hodnota>, but such entity does not exist"`,
/// - 23502 → 400 `"Cannot set field '<sloupec>' of <Tabulka> to null"`.
///
/// Ostatní chyby beze změny (500).
pub fn medusa_db_error(e: crate::error::ApiError) -> crate::error::ApiError {
    use crate::error::ApiError;
    let ApiError::Db(sqlx::Error::Database(db)) = &e else { return e };
    let Some(pg) = db.try_downcast_ref::<sqlx::postgres::PgDatabaseError>() else { return e };
    let table = {
        let t = pg.table().unwrap_or("").replace('_', " ");
        let mut c = t.chars();
        match c.next() {
            Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
            None => String::new(),
        }
    };
    // `detail` = `Key (a, b)=(x, y) already exists.` → klíče a hodnoty.
    let info = pg.detail().and_then(|d| {
        let re = regex::Regex::new(r"\([^\(]*\)").ok()?;
        let mut m = re.find_iter(d).map(|m| m.as_str()[1..m.as_str().len() - 1].to_string());
        let keys: Vec<String> = m.next()?.split(',').map(|k| k.trim().to_string()).collect();
        let vals: Vec<String> = m.next()?.split(',').map(|v| v.trim().to_string()).collect();
        Some((keys, vals))
    });
    match pg.code() {
        "23505" => match info {
            Some((keys, vals)) => {
                let pairs: Vec<String> = keys
                    .iter()
                    .enumerate()
                    .map(|(i, k)| {
                        let v = vals.get(i).map(String::as_str).unwrap_or("undefined");
                        format!("{k}: {}", match v { "t" => "true", "f" => "false", x => x })
                    })
                    .collect();
                ApiError::Invalid(format!("{table} with {}, already exists.", pairs.join(", ")))
            }
            None => e,
        },
        "23503" => {
            let pairs = info
                .map(|(keys, vals)| keys.iter().enumerate().map(|(i, k)| format!("{k}: {}", vals.get(i).map(String::as_str).unwrap_or("undefined"))).collect::<Vec<_>>().join(","))
                .unwrap_or_else(|| "undefined".into());
            ApiError::NotFound(format!("You tried to set relationship {pairs}, but such entity does not exist"))
        }
        "23502" => ApiError::Invalid(format!("Cannot set field '{}' of {table} to null", pg.column().unwrap_or("undefined"))),
        _ => e,
    }
}
