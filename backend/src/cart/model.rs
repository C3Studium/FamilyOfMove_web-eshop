//! Košík z databáze: řádek košíku, položky a dopravy (se slevami a daněmi),
//! adresy a dobropisy. Řádky jsou JSON mapy jako u MikroORM (`db::row_json`).
//!
//! Pořadí vnořených řádků Medusa neurčuje (`populate` bez `orderBy`) — rozhoduje
//! plán dotazu. Ptáme se stejným tvarem (`where <fk> = … and deleted_at is null`,
//! index `IDX_cart_line_item_cart_id` atd.), takže pořadí sedí.

use serde_json::{Map, Value};
use sqlx::{PgPool, Postgres, Row};

use crate::db::row_json;

pub type Obj = Map<String, Value>;

/// Položka nebo doprava se svými slevami a daněmi.
#[derive(Clone, Debug, Default)]
pub struct Line {
    pub row: Obj,
    pub adjustments: Vec<Obj>,
    pub tax_lines: Vec<Obj>,
}

impl Line {
    pub fn id(&self) -> &str {
        self.row.get("id").and_then(Value::as_str).unwrap_or("")
    }
    pub fn str(&self, k: &str) -> Option<&str> {
        self.row.get(k).and_then(Value::as_str)
    }
}

#[derive(Clone, Debug, Default)]
pub struct CartGraph {
    pub cart: Obj,
    pub items: Vec<Line>,
    pub methods: Vec<Line>,
    pub shipping_address: Option<Obj>,
    pub billing_address: Option<Obj>,
    pub credit_lines: Vec<Obj>,
}

impl CartGraph {
    pub fn id(&self) -> &str {
        self.cart.get("id").and_then(Value::as_str).unwrap_or("")
    }
    pub fn str(&self, k: &str) -> Option<&str> {
        self.cart.get(k).and_then(Value::as_str)
    }
    pub fn completed(&self) -> bool {
        self.cart.get("completed_at").is_some_and(|v| !v.is_null())
    }
}

pub fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// Řádek s částkami jako v Meduse: `numeric` → číslo z přesného zápisu (`raw_*`),
/// správně zaokrouhlené na `f64` (převod přes `rust_decimal` se může lišit v poslední číslici).
pub fn money_row(mut row: Obj) -> Obj {
    for k in ["unit_price", "compare_at_unit_price", "amount"] {
        let raw = row.get(&format!("raw_{k}")).and_then(|r| r.get("value")).and_then(Value::as_str).map(str::to_string);
        if let Some(v) = raw.and_then(|r| r.parse::<f64>().ok()) {
            if row.get(k).is_some_and(|x| !x.is_null()) {
                row.insert(k.to_string(), crate::db::num_json(v));
            }
        }
    }
    row
}

async fn rows<'e, E>(ex: E, sql: &str, id: &str) -> Result<Vec<Obj>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    Ok(sqlx::query(sql).bind(id).fetch_all(ex).await?.iter().map(|r| money_row(row_json(r))).collect())
}

async fn children(pool: &PgPool, table: &str, fk: &str, ids: &[String]) -> Result<Vec<Obj>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let sql = format!("select * from {table} where {fk} = any($1) and deleted_at is null");
    Ok(sqlx::query(&sql).bind(ids).fetch_all(pool).await?.iter().map(|r| money_row(row_json(r))).collect())
}

fn attach(lines: &mut [Line], adj: Vec<Obj>, tax: Vec<Obj>, fk: &str) {
    for a in adj {
        if let Some(l) = lines.iter_mut().find(|l| s(&a, fk) == Some(l.id())) {
            l.adjustments.push(a);
        }
    }
    for t in tax {
        if let Some(l) = lines.iter_mut().find(|l| s(&t, fk) == Some(l.id())) {
            l.tax_lines.push(t);
        }
    }
}

/// Celý košík (nesmazaný). `None` = neexistuje.
pub async fn load(pool: &PgPool, id: &str) -> Result<Option<CartGraph>, sqlx::Error> {
    let Some(row) = sqlx::query("select * from cart where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? else {
        return Ok(None);
    };
    let cart = row_json(&row);
    let mut g = CartGraph { cart, ..Default::default() };
    let items = rows(pool, "select * from cart_line_item where cart_id = $1 and deleted_at is null", id).await?;
    g.items = items.into_iter().map(|row| Line { row, ..Default::default() }).collect();
    let item_ids: Vec<String> = g.items.iter().map(|l| l.id().to_string()).collect();
    let adj = children(pool, "cart_line_item_adjustment", "item_id", &item_ids).await?;
    let tax = children(pool, "cart_line_item_tax_line", "item_id", &item_ids).await?;
    attach(&mut g.items, adj, tax, "item_id");

    let methods = rows(pool, "select * from cart_shipping_method where cart_id = $1 and deleted_at is null", id).await?;
    g.methods = methods.into_iter().map(|row| Line { row, ..Default::default() }).collect();
    let method_ids: Vec<String> = g.methods.iter().map(|l| l.id().to_string()).collect();
    let adj = children(pool, "cart_shipping_method_adjustment", "shipping_method_id", &method_ids).await?;
    let tax = children(pool, "cart_shipping_method_tax_line", "shipping_method_id", &method_ids).await?;
    attach(&mut g.methods, adj, tax, "shipping_method_id");

    for (fk, slot) in [("shipping_address_id", 0), ("billing_address_id", 1)] {
        let Some(addr_id) = s(&g.cart, fk).map(str::to_string) else { continue };
        let addr = sqlx::query("select * from cart_address where id = $1 and deleted_at is null")
            .bind(&addr_id)
            .fetch_optional(pool)
            .await?
            .map(|r| row_json(&r));
        if slot == 0 {
            g.shipping_address = addr;
        } else {
            g.billing_address = addr;
        }
    }
    g.credit_lines = rows(pool, "select * from credit_line where cart_id = $1 and deleted_at is null", id).await?;
    Ok(Some(g))
}

/// Id platební kolekce košíku (odkaz `cart_payment_collection`), pokud je.
pub async fn payment_collection_id(pool: &PgPool, cart_id: &str) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "select l.payment_collection_id from cart_payment_collection l \
         join payment_collection pc on pc.id = l.payment_collection_id and pc.deleted_at is null \
         where l.cart_id = $1 and l.deleted_at is null limit 1",
    )
    .bind(cart_id)
    .fetch_optional(pool)
    .await
}

/// Kódy akcí v košíku (odkaz `cart_promotion`).
pub async fn promotion_codes(pool: &PgPool, cart_id: &str) -> Result<Vec<(String, Option<String>)>, sqlx::Error> {
    Ok(sqlx::query(
        "select p.id, p.code from cart_promotion l join promotion p on p.id = l.promotion_id and p.deleted_at is null \
         where l.cart_id = $1 and l.deleted_at is null",
    )
    .bind(cart_id)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| (r.get::<String, _>(0), r.get::<Option<String>, _>(1)))
    .collect())
}
