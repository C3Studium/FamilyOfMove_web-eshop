//! Store API (`/store/*`). Společné čtení parametrů seznamu jako v Meduse.

pub mod bundle_products;
pub mod catalog;
pub mod comgate_methods;
pub mod consent_log;
pub mod categories;
pub mod collections;
pub mod inventory;
pub mod price_history;
pub mod pricing;
pub mod products;
pub mod account;
pub mod customers;
pub mod orders;
pub mod private_files;
pub mod production_profile;
pub mod public;
pub mod regions;
pub mod reviews;
pub mod shop_status;
pub mod studio_preview;
pub mod texty;

use std::collections::BTreeMap;

use crate::error::ApiError;

#[derive(Debug, Default)]
pub struct ListParams {
    pub limit: i64,
    pub offset: i64,
    pub fields: Option<String>,
    pub order: Option<String>,
    /// Filtry: `x=a` i `x[]=a&x[]=b` → x: [a, b].
    pub filters: BTreeMap<String, Vec<String>>,
}

impl ListParams {
    /// `order=-name` → `name desc`. Jen povolené sloupce (jinak výchozí).
    pub fn order_sql(&self, allowed: &[&str], default: &str) -> String {
        let Some(o) = self.order.as_deref().filter(|o| !o.is_empty()) else {
            return default.to_string();
        };
        let (col, dir) = match o.strip_prefix('-') {
            Some(c) => (c, "desc"),
            None => (o, "asc"),
        };
        if allowed.contains(&col) {
            format!("{col} {dir}, id asc")
        } else {
            default.to_string()
        }
    }
}

fn number(field: &str, v: &str) -> Result<i64, ApiError> {
    v.parse::<i64>()
        .map_err(|_| ApiError::Invalid(format!("Invalid request: Expected type: 'number' for field '{field}', got: '{v}'")))
}

/// Přečte `limit`, `offset`, `fields`, `order` a povolené filtry; neznámý parametr = 400 jako Medusa.
pub fn list_params(raw: &[(String, String)], allowed_filters: &[&str], default_limit: i64) -> Result<ListParams, ApiError> {
    let mut p = ListParams { limit: default_limit, ..Default::default() };
    let mut unknown: Vec<String> = Vec::new();
    for (k, v) in raw {
        let key = k.strip_suffix("[]").unwrap_or(k);
        // `x[0]=a` (qs zápis) → x
        let key = key.split('[').next().unwrap_or(key);
        match key {
            "limit" => p.limit = number("limit", v)?,
            "offset" => p.offset = number("offset", v)?,
            "fields" => p.fields = Some(v.clone()),
            "order" => p.order = Some(v.clone()),
            k if allowed_filters.contains(&k) => p.filters.entry(k.to_string()).or_default().push(v.clone()),
            k => {
                if !unknown.iter().any(|u| u == k) {
                    unknown.push(k.to_string())
                }
            }
        }
    }
    if !unknown.is_empty() {
        let list = unknown.iter().map(|u| format!("'{u}'")).collect::<Vec<_>>().join(", ");
        return Err(ApiError::Invalid(format!("Invalid request: Unrecognized fields: {list}")));
    }
    if p.offset < 0 || p.limit < 0 {
        return Err(ApiError::Other(anyhow::anyhow!("záporný limit/offset")));
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(q: &[(&str, &str)]) -> Vec<(String, String)> {
        q.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn unknown_param_is_rejected_like_medusa() {
        let e = list_params(&raw(&[("nesmysl", "1")]), &["q"], 50).unwrap_err();
        assert_eq!(e.to_string(), "Invalid request: Unrecognized fields: 'nesmysl'");
    }

    #[test]
    fn array_filters_collect() {
        let p = list_params(&raw(&[("id[]", "a"), ("id[]", "b"), ("limit", "5")]), &["id"], 50).unwrap();
        assert_eq!(p.filters["id"], vec!["a", "b"]);
        assert_eq!(p.limit, 5);
    }

    #[test]
    fn bad_limit_message() {
        let e = list_params(&raw(&[("limit", "abc")]), &[], 50).unwrap_err();
        assert_eq!(e.to_string(), "Invalid request: Expected type: 'number' for field 'limit', got: 'abc'");
    }

    #[test]
    fn order_desc() {
        let p = list_params(&raw(&[("order", "-name")]), &[], 50).unwrap();
        assert_eq!(p.order_sql(&["name"], "id asc"), "name desc, id asc");
    }
}
