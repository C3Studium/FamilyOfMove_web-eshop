//! `variants.inventory_quantity` — přepis `getVariantAvailability` z `@medusajs/utils`.
//!
//! Pro každou variantu: přes `product_variant_inventory_item` její skladové položky,
//! u každé součet `stocked − reserved` jen na skladech napojených na prodejní kanál
//! (`sales_channel_stock_location`), vydělit potřebným množstvím a zaokrouhlit dolů;
//! dostupnost varianty je minimum přes položky. Bez položek = `null`.
//! Medusa ho dá jen variantám s `manage_inventory` (to řeší volající).

use std::collections::{HashMap, HashSet};

use sqlx::{PgPool, Row};

/// Jeden řádek vazby varianta → skladová položka.
#[derive(Clone, Debug)]
pub struct Link {
    pub required_quantity: f64,
    /// `None` = položka smazaná (Medusa ji pak počítá jako 0 kusů).
    pub levels: Option<Vec<(String, f64)>>,
}

/// Čistý výpočet pro jednu variantu.
pub fn availability(links: &[Link], locations: &HashSet<String>) -> Option<i64> {
    links
        .iter()
        .map(|l| {
            let available: f64 = l
                .levels
                .iter()
                .flatten()
                .filter(|(loc, _)| locations.contains(loc))
                .map(|(_, q)| *q)
                .sum();
            (available / l.required_quantity).floor() as i64
        })
        .min()
}

pub async fn for_channel(pool: &PgPool, variant_ids: &[String], sales_channel_id: &str) -> Result<HashMap<String, Option<i64>>, sqlx::Error> {
    let mut out = HashMap::new();
    if variant_ids.is_empty() {
        return Ok(out);
    }
    let links = sqlx::query(
        "select l.variant_id, l.required_quantity, l.inventory_item_id, (ii.id is not null) as alive \
         from product_variant_inventory_item l \
         left join inventory_item ii on ii.id = l.inventory_item_id and ii.deleted_at is null \
         where l.variant_id = any($1) and l.deleted_at is null",
    )
    .bind(variant_ids)
    .fetch_all(pool)
    .await?;
    let item_ids: Vec<String> = links.iter().map(|r| r.get::<String, _>("inventory_item_id")).collect();
    let level_rows = sqlx::query(
        "select inventory_item_id, location_id, (stocked_quantity - reserved_quantity)::float8 as available \
         from inventory_level where inventory_item_id = any($1) and deleted_at is null",
    )
    .bind(&item_ids)
    .fetch_all(pool)
    .await?;
    let mut levels: HashMap<String, Vec<(String, f64)>> = HashMap::new();
    for r in &level_rows {
        levels
            .entry(r.get("inventory_item_id"))
            .or_default()
            .push((r.get("location_id"), r.get::<Option<f64>, _>("available").unwrap_or(0.0)));
    }
    let locations: HashSet<String> = sqlx::query_scalar::<_, String>(
        "select stock_location_id from sales_channel_stock_location where sales_channel_id = $1 and deleted_at is null",
    )
    .bind(sales_channel_id)
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();

    let mut by_variant: HashMap<String, Vec<Link>> = HashMap::new();
    for r in &links {
        let item: String = r.get("inventory_item_id");
        let alive: bool = r.get("alive");
        by_variant.entry(r.get("variant_id")).or_default().push(Link {
            required_quantity: r.get::<i32, _>("required_quantity") as f64,
            levels: alive.then(|| levels.get(&item).cloned().unwrap_or_default()),
        });
    }
    for id in variant_ids {
        out.insert(id.clone(), by_variant.get(id).and_then(|l| availability(l, &locations)));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn min_over_items_and_only_channel_locations() {
        let locs: HashSet<String> = ["sloc_a".to_string()].into();
        let links = vec![
            Link { required_quantity: 1.0, levels: Some(vec![("sloc_a".into(), 10.0), ("sloc_b".into(), 50.0)]) },
            Link { required_quantity: 2.0, levels: Some(vec![("sloc_a".into(), 7.0)]) },
        ];
        assert_eq!(availability(&links, &locs), Some(3));
    }

    #[test]
    fn no_items_is_null_and_deleted_item_is_zero() {
        let locs: HashSet<String> = ["sloc_a".to_string()].into();
        assert_eq!(availability(&[], &locs), None);
        assert_eq!(availability(&[Link { required_quantity: 1.0, levels: None }], &locs), Some(0));
    }
}
