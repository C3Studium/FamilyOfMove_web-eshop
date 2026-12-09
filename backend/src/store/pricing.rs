//! `calculated_price` u variant — přepis `PricingModuleService.calculatePrices`
//! a `PricingRepository.calculatePrices` z `@medusajs/pricing` 2.18.
//!
//! Kontext obchodu je `{ region_id, currency_code }` (bez přihlášeného zákazníka).
//! Postup jako v Meduse:
//!
//! 1. SQL vybere kandidáty: ceny v měně regionu, `min_quantity` ≤ 1 nebo prázdné,
//!    bez pravidel nebo se všemi pravidly splněnými (`region_id`), ceníky jen aktivní,
//!    v platnosti a s pravidly splněnými. Řazení: nejdřív ceníkové, pak víc pravidel,
//!    pak nižší částka.
//! 2. Pro každou sadu cen: ceníková (první s ceníkem) proti výchozí (první bez).
//!    `override` vyhraje vždy; `sale` jen když je ≤ výchozí. Původní cena = první
//!    ne-`sale` ceníková, jinak výchozí.
//! 3. `is_*_tax_inclusive` podle preferencí (region, měna) a pravidel ceny.
//!
//! Vlastní ceníky projektu (`shop:product-sale:…`, `shop:vyprodej:…`) jsou obyčejné
//! ceníky typu `sale` — žádná zvláštní logika v API, jen data (testovací katalog
//! má popisy `kz:…` z původního obchodu; tady jsou to prostě další ceníky).

use std::collections::HashMap;

use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use crate::db::num_json;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PriceRow {
    pub id: String,
    pub price_set_id: String,
    /// `numeric` jako text (tak ho vrací `pg` a Medusa z něj dělá `parseFloat`).
    pub amount: Option<String>,
    pub raw_amount: Value,
    pub min_quantity: Option<String>,
    pub max_quantity: Option<String>,
    pub currency_code: Option<String>,
    pub price_list_id: Option<String>,
    pub price_list_type: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pref {
    pub attribute: String,
    pub value: Option<String>,
    pub is_tax_inclusive: bool,
}

/// Vybraná dvojice (vypočtená, původní) pro jednu sadu cen.
#[derive(Clone, Debug, PartialEq)]
pub struct Picked {
    pub calculated: PriceRow,
    pub original: Option<PriceRow>,
}

fn amount_f64(a: &Option<String>) -> Option<f64> {
    a.as_deref().and_then(|s| s.trim().parse::<f64>().ok())
}

/// Krok 2 — `prices` jsou kandidáti jedné sady v pořadí z SQL.
pub fn pick(prices: &[PriceRow]) -> Option<Picked> {
    let price_list_price = prices.iter().find(|p| p.price_list_id.is_some());
    let default_price = prices.iter().find(|p| p.price_list_id.is_none());
    if price_list_price.is_none() && default_price.is_none() {
        return None;
    }
    let non_sale_list_price = prices
        .iter()
        .filter(|p| p.price_list_type.as_deref() != Some("sale"))
        .find(|p| p.price_list_id.is_some());
    let mut calculated = default_price;
    let mut original = non_sale_list_price.or(default_price);
    if let Some(pl) = price_list_price {
        match pl.price_list_type.as_deref() {
            Some("override") => {
                calculated = Some(pl);
                original = Some(pl);
            }
            Some("sale") => {
                let mut lowest = pl;
                // JS: `defaultPrice?.amount && priceListPrice.amount` — částky jsou řetězce,
                // takže stačí, aby existovaly.
                if let Some(d) = default_price {
                    if let (Some(_), Some(_)) = (&d.amount, &pl.amount) {
                        let (a, b) = (amount_f64(&pl.amount), amount_f64(&d.amount));
                        lowest = match (a, b) {
                            (Some(a), Some(b)) if a <= b => pl,
                            (Some(_), Some(_)) => d,
                            _ => pl,
                        };
                    }
                }
                calculated = Some(lowest);
            }
            _ => {}
        }
    }
    calculated.map(|c| Picked { calculated: c.clone(), original: original.cloned() })
}

/// `isTaxInclusive` z pricing modulu.
pub fn tax_inclusive(rules: &[(String, String)], prefs: &[Pref], currency: Option<&str>, region_id: Option<&str>) -> bool {
    let region_rule = region_id.is_some_and(|r| rules.iter().any(|(a, v)| a == "region_id" && v == r));
    let region_pref = prefs.iter().find(|p| p.attribute == "region_id" && region_id.is_some() && p.value.as_deref() == region_id);
    let currency_pref = prefs.iter().find(|p| p.attribute == "currency_code" && p.value.as_deref() == currency);
    if let (true, Some(r)) = (region_rule, region_pref) {
        return r.is_tax_inclusive;
    }
    currency_pref.map(|p| p.is_tax_inclusive).unwrap_or(false)
}

/// JS `parseFloat(x || "") || null`.
fn qty(v: &Option<String>) -> Value {
    match amount_f64(v) {
        Some(n) if n != 0.0 => num_json(n),
        _ => Value::Null,
    }
}

fn price_ref(p: Option<&PriceRow>) -> Value {
    json!({
        "id": p.map(|p| p.id.clone()),
        "price_list_id": p.and_then(|p| p.price_list_id.clone()),
        "price_list_type": p.and_then(|p| p.price_list_type.clone()),
        "min_quantity": p.map(|p| qty(&p.min_quantity)).unwrap_or(Value::Null),
        "max_quantity": p.map(|p| qty(&p.max_quantity)).unwrap_or(Value::Null),
    })
}

/// Objekt `calculated_price` přesně ve tvaru Medusy.
pub fn to_json(
    price_set_id: &str,
    picked: &Picked,
    rules: &HashMap<String, Vec<(String, String)>>,
    prefs: &[Pref],
    region_id: Option<&str>,
) -> Value {
    let c = &picked.calculated;
    let o = picked.original.as_ref();
    let empty = Vec::new();
    let c_incl = tax_inclusive(rules.get(&c.id).unwrap_or(&empty), prefs, c.currency_code.as_deref(), region_id);
    let o_incl = match o {
        Some(o) => tax_inclusive(
            rules.get(&o.id).unwrap_or(&empty),
            prefs,
            o.currency_code.as_deref().or(c.currency_code.as_deref()),
            region_id,
        ),
        None => false,
    };
    let raw = |p: Option<&PriceRow>| match p.map(|p| &p.raw_amount) {
        Some(Value::Null) | None => Value::Null,
        Some(v) => v.clone(),
    };
    json!({
        "id": price_set_id,
        "is_calculated_price_price_list": c.price_list_id.is_some(),
        "is_calculated_price_tax_inclusive": c_incl,
        "calculated_amount": amount_f64(&c.amount).map(num_json).unwrap_or(Value::Null),
        "raw_calculated_amount": raw(Some(c)),
        "is_original_price_price_list": o.is_some_and(|o| o.price_list_id.is_some()),
        "is_original_price_tax_inclusive": o_incl,
        "original_amount": o.and_then(|o| amount_f64(&o.amount)).map(num_json).unwrap_or(Value::Null),
        "raw_original_amount": raw(o),
        "currency_code": c.currency_code.clone(),
        "calculated_price": price_ref(Some(c)),
        "original_price": price_ref(o),
    })
}

/// Kroky 1–3 pro dané sady cen. Výsledek: sada → `calculated_price` (sady bez ceny chybí,
/// volající z nich udělá `null`).
///
/// `region_id: None` = kontext jen s měnou: Medusa pak nemá „složitý kontext" a bere
/// jen ceny i ceníky úplně bez pravidel (druhá větev `PricingRepository.calculatePrices`).
pub async fn calculate(
    pool: &PgPool,
    price_set_ids: &[String],
    region_id: Option<&str>,
    currency: &str,
) -> Result<HashMap<String, Value>, sqlx::Error> {
    calculate_for_groups(pool, price_set_ids, region_id, currency, &[]).await
}

/// `calculate` s přihlášeným zákazníkem: `setPricingContext` přidá
/// `customer.groups.id` = skupiny zákazníka (pravidla cen i ceníků na skupiny).
/// Prázdný seznam = totéž co bez zákazníka (Medusa prázdné pole z kontextu vyhodí).
pub async fn calculate_for_groups(
    pool: &PgPool,
    price_set_ids: &[String],
    region_id: Option<&str>,
    currency: &str,
    groups: &[String],
) -> Result<HashMap<String, Value>, sqlx::Error> {
    let mut out = HashMap::new();
    if price_set_ids.is_empty() {
        return Ok(out);
    }
    let rows = match region_id {
        Some(region_id) => {
            sqlx::query(SQL_REGION)
                .bind(price_set_ids)
                .bind(currency.to_lowercase())
                .bind(Value::String(region_id.to_string()))
                .bind(region_id)
                .bind(groups)
                .fetch_all(pool)
                .await?
        }
        None => sqlx::query(SQL_CURRENCY_ONLY).bind(price_set_ids).bind(currency.to_lowercase()).fetch_all(pool).await?,
    };
    calculate_rows(pool, price_set_ids, region_id, currency, rows, &mut out).await?;
    Ok(out)
}

/// Kandidáti bez pravidel — kontext jen s měnou.
const SQL_CURRENCY_ONLY: &str = r#"
        select price.id, price.price_set_id, price.amount::text as amount, price.raw_amount,
               price.min_quantity::text as min_quantity, price.max_quantity::text as max_quantity,
               price.currency_code, price.price_list_id, pl.type as price_list_type
        from price
        left join price_list as pl on pl.id = price.price_list_id
             and pl.status = 'active' and pl.deleted_at is null
             and (pl.starts_at is null or pl.starts_at <= now())
             and (pl.ends_at is null or pl.ends_at >= now())
        where price.price_set_id = any($1)
          and price.currency_code = $2
          and price.deleted_at is null
          and (price.min_quantity <= 1 or price.min_quantity is null)
          and ((price.price_list_id is null and price.rules_count = 0)
               or (price.price_list_id is not null and price.rules_count = 0 and pl.rules_count = 0))
        order by price.price_list_id is not null desc,
                 price.rules_count + coalesce(pl.rules_count, 0) desc,
                 price.amount asc
"#;

/// Kandidáti pro kontext s regionem (pravidla `region_id` u cen i ceníků) a případně
/// skupinami zákazníka (`customer.groups.id`, `$5`; prázdné pole = žádná shoda).
const SQL_REGION: &str = r#"
        select price.id, price.price_set_id, price.amount::text as amount, price.raw_amount,
               price.min_quantity::text as min_quantity, price.max_quantity::text as max_quantity,
               price.currency_code, price.price_list_id, pl.type as price_list_type
        from price
        left join (
            select pl.id, pl.type, pl.rules_count
            from price_list pl
            where pl.status = 'active'
              and pl.deleted_at is null
              and (pl.starts_at is null or pl.starts_at <= now())
              and (pl.ends_at is null or pl.ends_at >= now())
              and (
                pl.rules_count = 0
                or pl.rules_count = (
                  select count(*) filter (where (plr.attribute = 'region_id' and plr.value @> $3)
                      or (plr.attribute = 'customer.groups.id' and exists (select 1 from unnest($5::text[]) g where plr.value @> to_jsonb(g))))
                  from price_list_rule plr
                  where plr.price_list_id = pl.id and plr.deleted_at is null
                )
              )
        ) as pl on pl.id = price.price_list_id
        left join lateral (
            select count(*) filter (where (pr.attribute = 'region_id' and pr.value in ($4))
                                       or (pr.attribute = 'customer.groups.id' and pr.value = any($5::text[]))) as matched_count,
                   count(*) as total_count
            from price_rule pr
            where pr.price_id = price.id and pr.deleted_at is null
        ) pr_stats on true
        where price.price_set_id = any($1)
          and price.currency_code = $2
          and price.deleted_at is null
          and (price.min_quantity <= 1 or price.min_quantity is null)
          and (
            (price.price_list_id is null and (price.rules_count = 0 or pr_stats.matched_count = price.rules_count))
            or (price.price_list_id is not null and pl.id is not null
                and (price.rules_count = 0 or pr_stats.matched_count = price.rules_count))
          )
        order by price.price_list_id is not null desc,
                 price.rules_count + coalesce(pl.rules_count, 0) desc,
                 price.amount asc
"#;

async fn calculate_rows(
    pool: &PgPool,
    price_set_ids: &[String],
    region_id: Option<&str>,
    currency: &str,
    rows: Vec<sqlx::postgres::PgRow>,
    out: &mut HashMap<String, Value>,
) -> Result<(), sqlx::Error> {
    let mut by_set: HashMap<String, Vec<PriceRow>> = HashMap::new();
    for r in &rows {
        let p = PriceRow {
            id: r.get("id"),
            price_set_id: r.get("price_set_id"),
            amount: r.get("amount"),
            raw_amount: r.get::<Option<Value>, _>("raw_amount").unwrap_or(Value::Null),
            min_quantity: r.get("min_quantity"),
            max_quantity: r.get("max_quantity"),
            currency_code: r.get("currency_code"),
            price_list_id: r.get("price_list_id"),
            price_list_type: r.get("price_list_type"),
        };
        by_set.entry(p.price_set_id.clone()).or_default().push(p);
    }
    let mut picked: Vec<(String, Picked)> = Vec::new();
    let mut price_ids: Vec<String> = Vec::new();
    for id in price_set_ids {
        let Some(prices) = by_set.get(id) else { continue };
        if let Some(p) = pick(prices) {
            price_ids.push(p.calculated.id.clone());
            if let Some(o) = &p.original {
                price_ids.push(o.id.clone());
            }
            picked.push((id.clone(), p));
        }
    }
    if picked.is_empty() {
        return Ok(());
    }
    price_ids.sort();
    price_ids.dedup();
    let rule_rows = sqlx::query("select price_id, attribute, value from price_rule where price_id = any($1) and deleted_at is null")
        .bind(&price_ids)
        .fetch_all(pool)
        .await?;
    let mut rules: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for r in &rule_rows {
        rules.entry(r.get("price_id")).or_default().push((r.get("attribute"), r.get("value")));
    }
    // Preference jen podle klíčů, které kontext má (region_id chybí = jen měna).
    let prefs: Vec<Pref> = sqlx::query(
        "select attribute, value, is_tax_inclusive from price_preference where deleted_at is null \
         and (($1::text is not null and attribute = 'region_id' and value = $1) or (attribute = 'currency_code' and value = $2))",
    )
    .bind(region_id)
    .bind(currency)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| Pref { attribute: r.get("attribute"), value: r.get("value"), is_tax_inclusive: r.get("is_tax_inclusive") })
    .collect();

    for (set_id, p) in &picked {
        out.insert(set_id.clone(), to_json(set_id, p, &rules, &prefs, region_id));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn price(id: &str, amount: &str, list: Option<(&str, &str)>) -> PriceRow {
        PriceRow {
            id: id.into(),
            price_set_id: "pset".into(),
            amount: Some(amount.into()),
            raw_amount: json!({"value": amount, "precision": 20}),
            currency_code: Some("czk".into()),
            price_list_id: list.map(|l| l.0.to_string()),
            price_list_type: list.map(|l| l.1.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn default_only() {
        let p = pick(&[price("a", "890", None)]).unwrap();
        assert_eq!(p.calculated.id, "a");
        assert_eq!(p.original.unwrap().id, "a");
    }

    #[test]
    fn sale_lower_than_default_wins_original_stays_default() {
        // SQL řadí ceníkové napřed.
        let p = pick(&[price("s", "712", Some(("pl", "sale"))), price("d", "890", None)]).unwrap();
        assert_eq!(p.calculated.id, "s");
        assert_eq!(p.original.unwrap().id, "d");
    }

    #[test]
    fn sale_higher_than_default_loses() {
        let p = pick(&[price("s", "990", Some(("pl", "sale"))), price("d", "890", None)]).unwrap();
        assert_eq!(p.calculated.id, "d");
    }

    #[test]
    fn override_wins_even_when_higher_and_is_original_too() {
        let p = pick(&[price("o", "1020", Some(("pl", "override"))), price("d", "890", None)]).unwrap();
        assert_eq!(p.calculated.id, "o");
        assert_eq!(p.original.unwrap().id, "o");
    }

    #[test]
    fn sale_stacked_on_override_keeps_override_as_original() {
        let p = pick(&[
            price("s", "700", Some(("pl1", "sale"))),
            price("o", "1020", Some(("pl2", "override"))),
            price("d", "890", None),
        ])
        .unwrap();
        assert_eq!(p.calculated.id, "s");
        assert_eq!(p.original.unwrap().id, "o");
    }

    #[test]
    fn sale_without_default_has_no_original() {
        let p = pick(&[price("s", "700", Some(("pl", "sale")))]).unwrap();
        assert_eq!(p.calculated.id, "s");
        assert!(p.original.is_none());
        let j = to_json("pset", &p, &HashMap::new(), &[], Some("reg"));
        assert_eq!(j["original_amount"], Value::Null);
        assert_eq!(j["original_price"]["id"], Value::Null);
        assert_eq!(j["is_original_price_price_list"], false);
    }

    #[test]
    fn json_shape_and_numbers() {
        let p = pick(&[price("s", "712.5", Some(("pl", "sale"))), price("d", "890", None)]).unwrap();
        let j = to_json("pset", &p, &HashMap::new(), &[], Some("reg"));
        assert_eq!(j["calculated_amount"], json!(712.5));
        assert_eq!(j["original_amount"], json!(890));
        assert_eq!(j["is_calculated_price_price_list"], true);
        assert_eq!(j["calculated_price"]["price_list_type"], "sale");
        assert_eq!(j["calculated_price"]["min_quantity"], Value::Null);
        assert_eq!(j["currency_code"], "czk");
    }

    #[test]
    fn tax_inclusive_prefers_region_rule_then_currency() {
        let prefs = vec![
            Pref { attribute: "region_id".into(), value: Some("reg".into()), is_tax_inclusive: true },
            Pref { attribute: "currency_code".into(), value: Some("czk".into()), is_tax_inclusive: false },
        ];
        assert!(!tax_inclusive(&[], &prefs, Some("czk"), Some("reg")));
        assert!(tax_inclusive(&[("region_id".into(), "reg".into())], &prefs, Some("czk"), Some("reg")));
        assert!(!tax_inclusive(&[("region_id".into(), "reg".into())], &prefs, Some("czk"), None));
    }
}
