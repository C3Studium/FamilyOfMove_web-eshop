//! `order.total` jako Medusa (`decorateCartTotals` v `@medusajs/utils/dist/totals`)
//! pro aktuální verzi objednávky:
//!
//! ```text
//! položka:  subtotal = cena × (kusy − vrácené − zamítnuté)   (u ceny s daní ÷ (1 + sazba))
//!           sleva    = Σ úprav (u úpravy s daní ÷ (1 + sazba)) / kusy × aktuální kusy
//!           daň      = (subtotal − sleva) × sazba
//! doprava:  totéž z `amount`, bez kusů
//! celkem  = Σ subtotal + Σ daň − Σ sleva − Σ kreditních řádků
//! ```
//!
//! `order_summary.totals` se k tomu nepoužívá: srovnání s Medusou ukázalo, že
//! `total` ze `getOrdersListWorkflow` se počítá z položek (souhrn může zaostat).

use std::collections::HashMap;

use anyhow::Result;
use sqlx::{PgPool, Row};

fn f(r: &sqlx::postgres::PgRow, col: &str) -> f64 {
    r.get::<Option<rust_decimal::Decimal>, _>(col).map(|d| d.to_string().parse().unwrap_or(0.0)).unwrap_or(0.0)
}

struct Line {
    owner: String,
    key: String,
    price: f64,
    quantity: f64,
    current_quantity: f64,
    tax_inclusive: bool,
}

/// Totály (celkem) pro seznam objednávek.
pub async fn order_totals(db: &PgPool, order_ids: &[String]) -> Result<HashMap<String, f64>> {
    let mut out: HashMap<String, f64> = order_ids.iter().map(|id| (id.clone(), 0.0)).collect();
    if order_ids.is_empty() {
        return Ok(out);
    }
    let items = sqlx::query(
        r#"select oi.order_id, li.id, li.unit_price, li.is_tax_inclusive, oi.quantity,
                  oi.return_received_quantity, oi.return_dismissed_quantity
             from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where oi.order_id = any($1) and oi.deleted_at is null"#,
    )
    .bind(order_ids)
    .fetch_all(db)
    .await?;
    let ships = sqlx::query(
        r#"select os.order_id, sm.id, sm.amount, sm.is_tax_inclusive
             from order_shipping os join "order" o on o.id = os.order_id and os.version = o.version
             join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
            where os.order_id = any($1) and os.deleted_at is null
              and os.return_id is null and os.claim_id is null and os.exchange_id is null"#,
    )
    .bind(order_ids)
    .fetch_all(db)
    .await?;
    let item_ids: Vec<String> = items.iter().map(|r| r.get("id")).collect();
    let ship_ids: Vec<String> = ships.iter().map(|r| r.get("id")).collect();

    let rates = |table: &'static str, fk: &'static str, ids: Vec<String>| async move {
        let rows = sqlx::query(&format!("select {fk} as k, rate from {table} where {fk} = any($1) and deleted_at is null"))
            .bind(ids)
            .fetch_all(db)
            .await?;
        let mut m: HashMap<String, f64> = HashMap::new();
        for r in &rows {
            *m.entry(r.get("k")).or_default() += f(r, "rate");
        }
        anyhow::Ok(m)
    };
    let adjustments = |table: &'static str, fk: &'static str, ids: Vec<String>| async move {
        let rows = sqlx::query(&format!(
            // úpravy jen aktuální verze objednávky (Medusa: `loadItemAdjustments` podle `order.version`)
            "select a.{fk} as k, a.amount, {inc} as inc from {table} a where a.{fk} = any($1) and a.deleted_at is null and a.version = (select o.version from {link} x join \"order\" o on o.id = x.order_id where x.{fk} = a.{fk} and x.deleted_at is null limit 1)",
            inc = if table == "order_line_item_adjustment" { "a.is_tax_inclusive" } else { "false" },
            link = if table == "order_line_item_adjustment" { "order_item" } else { "order_shipping" }
        ))
        .bind(ids)
        .fetch_all(db)
        .await?;
        let mut m: HashMap<String, Vec<(f64, bool)>> = HashMap::new();
        for r in &rows {
            m.entry(r.get("k")).or_default().push((f(r, "amount"), r.get("inc")));
        }
        anyhow::Ok(m)
    };
    let item_rates = rates("order_line_item_tax_line", "item_id", item_ids.clone()).await?;
    let ship_rates = rates("order_shipping_method_tax_line", "shipping_method_id", ship_ids.clone()).await?;
    let item_adj = adjustments("order_line_item_adjustment", "item_id", item_ids).await?;
    let ship_adj = adjustments("order_shipping_method_adjustment", "shipping_method_id", ship_ids).await?;

    let mut lines: Vec<(Line, bool)> = vec![];
    for r in &items {
        let q = f(r, "quantity");
        lines.push((
            Line {
                owner: r.get("order_id"),
                key: r.get("id"),
                price: f(r, "unit_price"),
                quantity: q,
                current_quantity: q - f(r, "return_received_quantity") - f(r, "return_dismissed_quantity"),
                tax_inclusive: r.get("is_tax_inclusive"),
            },
            true,
        ));
    }
    for r in &ships {
        lines.push((
            Line { owner: r.get("order_id"), key: r.get("id"), price: f(r, "amount"), quantity: 1.0, current_quantity: 1.0, tax_inclusive: r.get("is_tax_inclusive") },
            false,
        ));
    }
    for (l, is_item) in lines {
        let rate = if is_item { item_rates.get(&l.key) } else { ship_rates.get(&l.key) }.copied().unwrap_or(0.0) / 100.0;
        let adj = if is_item { item_adj.get(&l.key) } else { ship_adj.get(&l.key) };
        let adj_subtotal: f64 = adj.map(|a| a.iter().map(|(amt, inc)| if *inc { amt / (1.0 + rate) } else { *amt }).sum()).unwrap_or(0.0);
        let gross = l.price * l.current_quantity;
        let subtotal = if l.tax_inclusive { gross / (1.0 + rate) } else { gross };
        let discount = if is_item {
            let per_item = if l.quantity == 0.0 { 0.0 } else { adj_subtotal / l.quantity };
            per_item * l.current_quantity
        } else {
            adj_subtotal
        };
        let tax = (subtotal - discount) * rate;
        *out.entry(l.owner).or_default() += subtotal - discount + tax;
    }
    let credits = sqlx::query(
        r#"select cl.order_id, cl.amount from order_credit_line cl join "order" o on o.id = cl.order_id
            where cl.order_id = any($1) and cl.deleted_at is null"#,
    )
    .bind(order_ids)
    .fetch_all(db)
    .await?;
    let mut credit: HashMap<String, f64> = HashMap::new();
    for c in &credits {
        *credit.entry(c.get("order_id")).or_default() += f(c, "amount");
    }
    for (id, c) in credit {
        // `calculateCreditLinesTotal`: součet do epsilonu měny = 0.
        if c > 0.005 {
            *out.entry(id).or_default() -= c;
        }
    }
    Ok(out)
}
