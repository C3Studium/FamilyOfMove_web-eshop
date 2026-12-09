//! Připojení k databázi Medusy a převod řádků na JSON ve tvaru, jaký vrací Medusa.

use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use rust_decimal::prelude::ToPrimitive;
use serde_json::{Map, Number, Value};
use sqlx::{
    postgres::{PgConnectOptions, PgPoolOptions, PgRow},
    Column, Executor, PgPool, Row, TypeInfo,
};

use crate::config::Config;

/// Pool. Bez `ENGINE_WRITE=1` je každé spojení jen pro čtení — i omylem napsaný
/// UPDATE skončí chybou Postgresu, ne změnou v databázi.
pub async fn connect(cfg: &Config, max: u32) -> Result<PgPool> {
    let opts: PgConnectOptions = cfg.database_url.parse()?;
    let opts = opts.application_name("backend-rs");
    let read_only = !cfg.writes;
    let pool = PgPoolOptions::new()
        .max_connections(max)
        .acquire_timeout(Duration::from_secs(10))
        .after_connect(move |conn, _| {
            Box::pin(async move {
                if read_only {
                    conn.execute("SET default_transaction_read_only = on").await?;
                }
                Ok(())
            })
        })
        .connect_with(opts)
        .await?;
    Ok(pool)
}

/// Čas jako v Medusě (JS `Date#toISOString`): milisekundy, `Z`.
pub fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Jeden řádek → JSON objekt se sloupci jako klíči (pořadí sloupců zachované).
pub fn row_json(row: &PgRow) -> Map<String, Value> {
    let mut m = Map::new();
    for (i, col) in row.columns().iter().enumerate() {
        // Enum Postgresu (`order_status_enum`, `payment_collection_status`…): binárně je to
        // jeho popisek, jen ho kontrolované čtení jako text odmítne.
        let v = if matches!(col.type_info().kind(), sqlx::postgres::PgTypeKind::Enum(_)) {
            row.try_get_unchecked::<Option<String>, _>(i).ok().flatten().map(Value::String).unwrap_or(Value::Null)
        } else {
            cell(row, i, col.type_info().name())
        };
        m.insert(col.name().to_string(), v);
    }
    m
}

fn cell(row: &PgRow, i: usize, ty: &str) -> Value {
    macro_rules! get {
        ($t:ty) => {
            row.try_get::<Option<$t>, _>(i).ok().flatten()
        };
    }
    match ty {
        "TEXT" | "VARCHAR" | "BPCHAR" | "NAME" | "CITEXT" => get!(String).map(Value::String).unwrap_or(Value::Null),
        "JSON" | "JSONB" => get!(Value).unwrap_or(Value::Null),
        "BOOL" => get!(bool).map(Value::Bool).unwrap_or(Value::Null),
        "INT2" => get!(i16).map(|v| Value::from(v)).unwrap_or(Value::Null),
        "INT4" => get!(i32).map(|v| Value::from(v)).unwrap_or(Value::Null),
        "INT8" => get!(i64).map(|v| Value::from(v)).unwrap_or(Value::Null),
        // `real`: Postgres ho vypíše nejkratším zápisem ("0.1") a JS z toho udělá 0.1;
        // prosté `as f64` by dalo 0.10000000149011612.
        "FLOAT4" => get!(f32).map(float4_json).unwrap_or(Value::Null),
        "FLOAT8" => get!(f64).and_then(Number::from_f64).map(Value::Number).unwrap_or(Value::Null),
        "NUMERIC" => get!(rust_decimal::Decimal)
            .map(|d| match d.to_i64() {
                Some(n) if d.fract().is_zero() => Value::from(n),
                _ => d.to_f64().and_then(Number::from_f64).map(Value::Number).unwrap_or(Value::Null),
            })
            .unwrap_or(Value::Null),
        "TIMESTAMPTZ" => get!(DateTime<Utc>).map(|t| Value::String(iso(t))).unwrap_or(Value::Null),
        // `timestamp without time zone` (jen `workflow_execution`): node-postgres ho čte jako
        // místní čas procesu a Medusa vrátí UTC — tedy posun o pásmo serveru. Stejně tady.
        "TIMESTAMP" => get!(NaiveDateTime)
            .map(|t| {
                use chrono::TimeZone;
                let utc = chrono::Local.from_local_datetime(&t).earliest().map(|l| l.with_timezone(&Utc)).unwrap_or_else(|| t.and_utc());
                Value::String(iso(utc))
            })
            .unwrap_or(Value::Null),
        "TEXT[]" | "VARCHAR[]" => get!(Vec<String>)
            .map(|v| Value::Array(v.into_iter().map(Value::String).collect()))
            .unwrap_or(Value::Null),
        // Enumy a ostatní textové typy: zkusit jako řetězec.
        _ => get!(String).map(Value::String).unwrap_or(Value::Null),
    }
}

/// Číslo jako v JS: celé bez `.0`, jinak f64.
pub fn num_json(v: f64) -> Value {
    if v.fract() == 0.0 && v.abs() < 9.0e15 {
        Value::from(v as i64)
    } else {
        Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null)
    }
}

pub fn float4_json(v: f32) -> Value {
    v.to_string().parse::<f64>().map(num_json).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn float4_like_postgres_text() {
        assert_eq!(float4_json(0.1), serde_json::json!(0.1));
        assert_eq!(float4_json(259.0), serde_json::json!(259));
    }

    #[test]
    fn iso_matches_js_dates() {
        let t = Utc.with_ymd_and_hms(2026, 12, 4, 18, 37, 4).unwrap() + chrono::Duration::microseconds(615_999);
        assert_eq!(iso(t), "2026-12-04T18:37:04.615Z");
    }
}
