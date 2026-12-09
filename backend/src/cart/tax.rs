//! Daně položek a doprav — `getItemTaxLinesStep` + modul daní (`getTaxLines`)
//! + systémový poskytovatel (`SystemTaxService`), Medusa 2.18.
//!
//! Region daně = země doručovací adresy (a provincie). Sazby: výchozí sazba regionu
//! nebo sazba s pravidlem na výrobek / typ výrobku / volbu dopravy; přednost má
//! provincie a konkrétní pravidlo. Kombinovatelná sazba provincie přibere i sazbu země.

use serde_json::Value;
use sqlx::{PgPool, Row};

use crate::error::ApiError;

#[derive(Clone, Debug)]
pub struct Rate {
    pub id: String,
    pub rate: Option<f64>,
    pub code: String,
    pub name: String,
    pub is_default: bool,
    pub is_combinable: bool,
    pub region_id: String,
    pub region_parent: Option<String>,
    pub region_province: Option<String>,
    /// (reference, reference_id)
    pub rules: Vec<(String, String)>,
}

/// Řádek daně z poskytovatele (`SystemTaxService.getTaxLines`).
#[derive(Clone, Debug)]
pub struct TaxLine {
    pub target_id: String,
    pub rate_id: String,
    pub rate: f64,
    pub name: String,
    pub code: String,
    pub provider_id: String,
}

pub struct TaxTarget<'a> {
    pub id: &'a str,
    /// Položka: (product_id, product_type_id); doprava: shipping_option_id.
    pub product_id: Option<&'a str>,
    pub product_type_id: Option<&'a str>,
    pub shipping_option_id: Option<&'a str>,
    pub is_shipping: bool,
}

/// Kontext daně z košíku. `None` = daně se nepočítají (bez automatických daní / bez země).
pub fn context(automatic_taxes: bool, force: bool, country: Option<&str>, province: Option<&str>) -> Result<Option<(String, Option<String>)>, ApiError> {
    if !(force || automatic_taxes) {
        return Ok(None);
    }
    let country = country.filter(|c| !c.is_empty());
    if force && country.is_none() {
        return Err(ApiError::Invalid("country code is required to calculate taxes".into()));
    }
    let Some(country) = country else { return Ok(None) };
    Ok(Some((country.to_lowercase(), province.filter(|p| !p.is_empty()).map(str::to_lowercase))))
}

/// Řádky daní pro cíle (položky nebo dopravy).
pub async fn tax_lines(pool: &PgPool, country: &str, province: Option<&str>, targets: &[TaxTarget<'_>]) -> Result<Vec<TaxLine>, sqlx::Error> {
    if targets.is_empty() {
        return Ok(vec![]);
    }
    let regions = sqlx::query(
        "select id, province_code, parent_id, provider_id from tax_region where deleted_at is null and country_code = $1 \
         and (province_code is null or province_code = $2)",
    )
    .bind(country)
    .bind(province)
    .fetch_all(pool)
    .await?;
    let Some(parent) = regions.iter().find(|r| r.get::<Option<String>, _>("province_code").is_none()) else {
        return Ok(vec![]);
    };
    let _provider: Option<String> = parent.get("provider_id");
    let region_ids: Vec<String> = regions.iter().map(|r| r.get::<String, _>("id")).collect();
    let rates_rows = sqlx::query(
        "select tr.id, tr.rate, tr.code, tr.name, tr.is_default, tr.is_combinable, tr.tax_region_id, reg.parent_id, reg.province_code \
         from tax_rate tr join tax_region reg on reg.id = tr.tax_region_id \
         where tr.deleted_at is null and tr.tax_region_id = any($1)",
    )
    .bind(&region_ids)
    .fetch_all(pool)
    .await?;
    let rate_ids: Vec<String> = rates_rows.iter().map(|r| r.get::<String, _>("id")).collect();
    let rule_rows = sqlx::query("select tax_rate_id, reference, reference_id from tax_rate_rule where tax_rate_id = any($1) and deleted_at is null")
        .bind(&rate_ids)
        .fetch_all(pool)
        .await?;
    let rates: Vec<Rate> = rates_rows
        .iter()
        .map(|r| {
            let id: String = r.get("id");
            Rate {
                rules: rule_rows
                    .iter()
                    .filter(|x| x.get::<String, _>("tax_rate_id") == id)
                    .map(|x| (x.get("reference"), x.get("reference_id")))
                    .collect(),
                id,
                rate: r.get::<Option<f32>, _>("rate").map(|f| f.to_string().parse().unwrap_or(0.0)),
                code: r.get("code"),
                name: r.get("name"),
                is_default: r.get("is_default"),
                is_combinable: r.get("is_combinable"),
                region_id: r.get("tax_region_id"),
                region_parent: r.get("parent_id"),
                region_province: r.get("province_code"),
            }
        })
        .collect();
    let mut out = Vec::new();
    for t in targets {
        // Kandidáti: výchozí sazba nebo pravidlo, které se týká cíle.
        let matches = |rate: &Rate| -> (bool, bool) {
            let matching: Vec<&(String, String)> = rate
                .rules
                .iter()
                .filter(|(reference, rid)| {
                    if t.is_shipping {
                        reference == "shipping_option" && Some(rid.as_str()) == t.shipping_option_id
                    } else {
                        (reference == "product" && Some(rid.as_str()) == t.product_id)
                            || (reference == "product_type" && Some(rid.as_str()) == t.product_type_id)
                    }
                })
                .collect();
            let product_or_shipping = matching.iter().any(|(r, _)| r == "product" || r == "shipping_option");
            (product_or_shipping, !matching.is_empty())
        };
        let mut cands: Vec<(u8, &Rate)> = rates
            .iter()
            .filter(|r| r.is_default || matches(r).1)
            .map(|r| {
                let (exact, any) = matches(r);
                let province = r.region_province.is_some();
                let score = match (exact, any, r.is_default, province) {
                    (true, _, _, true) => 1,
                    (false, true, _, true) => 2,
                    (false, false, true, true) => 3,
                    (true, _, _, false) => 4,
                    (false, true, _, false) => 5,
                    (false, false, true, false) => 6,
                    _ => 7,
                };
                (score, r)
            })
            .collect();
        cands.sort_by_key(|(sc, _)| *sc);
        let Some((_, first)) = cands.first() else { continue };
        let mut chosen = vec![*first];
        if first.is_combinable {
            if let Some(parent_id) = &first.region_parent {
                if let Some((_, p)) = cands.iter().find(|(_, r)| &r.region_id == parent_id) {
                    chosen.push(p);
                }
            }
        }
        for r in chosen {
            out.push(TaxLine {
                target_id: t.id.to_string(),
                rate_id: r.id.clone(),
                rate: r.rate.unwrap_or(0.0),
                name: r.name.clone(),
                code: r.code.clone(),
                provider_id: "system".into(),
            });
        }
    }
    Ok(out)
}

/// Sazba jako JSON číslo (`real`).
pub fn rate_json(rate: f64) -> Value {
    crate::db::num_json(rate)
}
