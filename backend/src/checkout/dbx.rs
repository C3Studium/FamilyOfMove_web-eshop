//! Zápisy pokladny: řádek jako JSON → `json_populate_record` (Postgres si typy sloupců
//! převede sám: `numeric`, `jsonb`, časy, výčty), takže pokladna nepotřebuje znát typ
//! každého sloupce. `created_at`/`updated_at` doplní výchozí hodnota tabulky.

use serde_json::{Map, Value};
use sqlx::{Executor, Postgres};

use crate::error::ApiResult;

fn cols(row: &Map<String, Value>) -> String {
    row.keys().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", ")
}

/// INSERT jednoho řádku.
pub async fn insert<'e, E: Executor<'e, Database = Postgres>>(ex: E, table: &str, row: &Map<String, Value>) -> ApiResult<()> {
    let c = cols(row);
    let sql = format!(r#"insert into "{table}" ({c}) select {c} from json_populate_record(null::"{table}", $1::json)"#);
    sqlx::query(&sql).bind(Value::Object(row.clone()).to_string()).execute(ex).await?;
    Ok(())
}

/// UPDATE řádku podle `id` (+ `updated_at = now()`).
pub async fn update<'e, E: Executor<'e, Database = Postgres>>(ex: E, table: &str, id: &str, changes: &Map<String, Value>) -> ApiResult<()> {
    if changes.is_empty() {
        return Ok(());
    }
    let c = cols(changes);
    let sql = format!(
        r#"update "{table}" set ({c}, updated_at) = (select {c}, now() from json_populate_record(null::"{table}", $2::json)) where id = $1"#
    );
    sqlx::query(&sql).bind(id).bind(Value::Object(changes.clone()).to_string()).execute(ex).await?;
    Ok(())
}

/// Částka pro sloupec `numeric` + `raw_*` (bignumber.js: `{value, precision: 20}`).
///
/// Sloupec dostane číslo JS (`BigNumber#numeric` = `Number(raw)`), ne přesný zápis: MikroORM
/// Medusy ukládá `numeric` z čísla JS, přesnost drží jen `raw_*`. Rozdíl je vidět u součtu
/// s rozpočítanou slevou — `raw` 2176.999999999999983, sloupec 2177 (celý test, poukaz
/// rozdělený na položky); s přesným zápisem dostala relace ComGate `raw_amount` 2176.99…
pub fn money(m: &mut Map<String, Value>, key: &str, v: &crate::cart::bn::Bn) {
    m.insert(key.to_string(), Value::String(format!("{}", v.to_f64())));
    m.insert(format!("raw_{key}"), v.raw());
}

/// Řádek JSON (`row_json`) z dotazu.
pub async fn rows<'e, E: Executor<'e, Database = Postgres>>(ex: E, sql: &str, id: &str) -> ApiResult<Vec<Map<String, Value>>> {
    let r = sqlx::query(sql).bind(id).fetch_all(ex).await?;
    Ok(r.iter().map(crate::db::row_json).collect())
}
