//! Doprava u zakázky s cenou po domluvě (`lib/made-to-order/shipping-choice.ts`,
//! `applyShippingChoice`) — výměna dopravce na hotové objednávce před e-mailem s cenou.
//!
//! - volba podle `query.graph` (`id`, `name`, `data`, `provider_id`; smazaná = 404),
//! - objednávka bez dopravy → nová metoda za 0 Kč (`createOrderShippingMethods`, odkaz
//!   `order_shipping` ve verzi objednávky), jedna metoda s toutéž volbou → nic,
//!   víc metod → 400, jinak `updateOrderShippingMethods` (název, volba, `data` SLOUČENÁ se
//!   starými — MikroORM `data` nepřepíše, jen doplní).
//! - `methodDataFor`: data volby + vždy `fragile` (název obsahuje „křehk“) a `personal_pickup`.
//!
//! Peníze se nemění — poštovné se platí přes zakázku (`shipping_total`).

use serde_json::{json, Map, Value};

use crate::{
    admin::write::wdb,
    error::{ApiError, ApiResult},
    provoz::Ctx,
};

type Obj = Map<String, Value>;

/// `isPickupOption`.
pub fn is_pickup(provider: Option<&str>) -> bool {
    provider.unwrap_or("").contains("pickup")
}

/// `methodDataFor(option)`.
pub fn method_data_for(name: &str, provider: Option<&str>, data: Option<&Value>) -> Value {
    let mut d = data.and_then(Value::as_object).cloned().unwrap_or_default();
    let fold = crate::store::orders::claims::rules::bez_diakritiky(name);
    d.insert("fragile".into(), json!(fold.contains("krehk")));
    // `jeOdber`: rozhoduje provider; bez něj příznak z dat volby.
    let pickup = match provider {
        Some(p) if !p.is_empty() => is_pickup(Some(p)),
        _ => d.get("personal_pickup") == Some(&Value::Bool(true)),
    };
    d.insert("personal_pickup".into(), json!(pickup));
    Value::Object(d)
}

/// `applyShippingChoice` → `true`, když se doprava změnila.
pub async fn apply_shipping_choice(ctx: &Ctx, order_id: &str, option_id: &str) -> ApiResult<bool> {
    let option = sqlx::query("select id, name, data, provider_id from shipping_option where id = $1 and deleted_at is null")
        .bind(option_id)
        .fetch_optional(&ctx.db)
        .await?
        .map(|r| crate::db::row_json(&r))
        .ok_or_else(|| ApiError::NotFound("Zvolená doprava neexistuje — načtěte stránku znovu.".into()))?;
    let id = option.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let name = option.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("Doprava").to_string();
    let provider = option.get("provider_id").and_then(Value::as_str);
    let data = method_data_for(option.get("name").and_then(Value::as_str).unwrap_or(""), provider, option.get("data"));

    let order = crate::checkout::graph::order(&ctx.db, order_id, &["id", "version", "shipping_methods.id", "shipping_methods.shipping_option_id", "shipping_methods.data"])
        .await
        .map_err(ApiError::Other)?
        .ok_or_else(|| ApiError::NotFound("Objednávka nebyla nalezena.".into()))?;
    let methods: Vec<Value> = order.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut tx = ctx.db.begin().await?;
    if methods.is_empty() {
        // Objednávka úplně bez dopravy — částka zůstává nula.
        let sm_id = crate::ids::entity_id("ordsm");
        let mut row = Obj::new();
        row.insert("id".into(), json!(sm_id));
        row.insert("name".into(), json!(name));
        row.insert("shipping_option_id".into(), json!(id));
        crate::checkout::dbx::money(&mut row, "amount", &crate::cart::bn::Bn::ZERO);
        row.insert("is_tax_inclusive".into(), json!(false));
        row.insert("is_custom_amount".into(), json!(false));
        row.insert("data".into(), data);
        wdb::insert(&mut tx, "order_shipping_method", &row).await?;
        let version = order.get("version").and_then(Value::as_i64).unwrap_or(1);
        let mut link = Obj::new();
        link.insert("id".into(), json!(crate::ids::entity_id("ordspmv")));
        link.insert("order_id".into(), json!(order_id));
        link.insert("version".into(), json!(version));
        link.insert("shipping_method_id".into(), json!(sm_id));
        wdb::insert(&mut tx, "order_shipping", &link).await?;
        tx.commit().await?;
        return Ok(true);
    }
    if methods.len() == 1 && methods[0].get("shipping_option_id").and_then(Value::as_str) == Some(id.as_str()) {
        return Ok(false);
    }
    if methods.len() > 1 {
        return Err(ApiError::NotAllowed("Objednávka má víc způsobů dopravy — tohle za vás neumím rozhodnout.".into()));
    }
    let mid = methods[0].get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let Some(current) = wdb::get(&mut tx, "order_shipping_method", &mid).await? else {
        return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
    };
    let mut merged = current.get("data").and_then(Value::as_object).cloned().unwrap_or_default();
    if let Value::Object(new) = data {
        merged.extend(new);
    }
    let mut ch = Obj::new();
    ch.insert("name".into(), json!(name));
    ch.insert("shipping_option_id".into(), json!(id));
    ch.insert("data".into(), Value::Object(merged));
    wdb::update(&mut tx, "order_shipping_method", &current, &ch).await?;
    tx.commit().await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_metody() {
        let d = method_data_for("Česká pošta — křehké zboží na adresu", Some("ceska-posta-fulfillment_balikovna"), Some(&json!({ "id": "cp-fragile", "service_code": "DR" })));
        assert_eq!(d, json!({ "id": "cp-fragile", "service_code": "DR", "fragile": true, "personal_pickup": false }));
        let d = method_data_for("Osobní odběr", None, Some(&json!({ "personal_pickup": true })));
        assert_eq!(d["personal_pickup"], json!(true));
        assert_eq!(d["fragile"], json!(false));
    }
}
