//! Nové řádky v úpravě objednávky (`orderEditAddNewItemWorkflow`): přidání výrobku, výměna
//! (= odebrání + přidání) a balné k přidanému výrobku (`applyPackagingRecalculation`).
//!
//! `addOrderLineItemsWorkflow` založí řádek `order_line_item` z varianty a její ceny pro
//! region objednávky (`getVariantsAndItemsWithPrices` s objednávkou místo košíku), akce
//! `ITEM_ADD` nese `{reference_id, quantity, unit_price, compare_at_unit_price}` (balné i
//! `metadata`). Řádky vznikají i v náhledu (`dry_run`) a po zahození změny zůstávají —
//! tak to dělá Medusa.
//!
//! Pasti (změřeno proti Meduse):
//! - `requires_shipping` řádku z objednávky je jen podle skladových položek varianty
//!   (pole varianty pro objednávku nenesou přepravní profil výrobku),
//! - řádek výrobku má `metadata: {}`, akce `ITEM_ADD` pak klíč `metadata` vůbec nemá,
//! - balné je vlastní cena (`is_custom_price: true`), bez výrobku a varianty.

use serde_json::{json, Map, Value};
use sqlx::PgPool;

use crate::{
    cart::pricing,
    error::{ApiError, ApiResult},
    ids,
};

type Obj = Map<String, Value>;

/// Nový řádek úpravy: řádek `order_line_item` (s id), počet a `details` akce `ITEM_ADD`.
#[derive(Clone, Debug)]
pub struct NewLine {
    pub row: Obj,
    pub quantity: f64,
    pub details: Value,
}

impl NewLine {
    /// Položka pro výpočet souhrnu (tvar položky z `change::load`, bez `detail`).
    pub fn calc_item(&self) -> Value {
        let mut i = self.row.clone();
        let q = rust_decimal::Decimal::try_from(self.quantity).unwrap_or_default();
        crate::order_engine::change::money(&mut i, "quantity", q);
        i.insert("quantity".into(), json!(self.quantity));
        i.insert("tax_lines".into(), json!([]));
        i.insert("adjustments".into(), json!([]));
        Value::Object(i)
    }
}

fn num(v: f64) -> Value {
    serde_json::Number::from_f64(v).map(|n| if v.fract() == 0.0 && v.abs() < 1e15 { json!(v as i64) } else { Value::Number(n) }).unwrap_or(Value::Null)
}

/// Kontext ceny objednávky (`fieldsForPricingContext`) — jen atributy z pravidel cen.
async fn price_ctx(pool: &PgPool, order: &Value, quantity: i64) -> ApiResult<pricing::PriceCtx> {
    let available = pricing::rule_attributes(pool).await?;
    let s = |k: &str| order.get(k).and_then(Value::as_str).map(str::to_string);
    let attrs = if available.is_empty() {
        vec![]
    } else {
        let customer: Option<Value> = match s("customer_id") {
            Some(cid) => {
                let row = sqlx::query("select * from customer where id = $1 and deleted_at is null").bind(&cid).fetch_optional(pool).await?;
                let groups: Vec<String> = sqlx::query_scalar("select customer_group_id from customer_group_customer where customer_id = $1 and deleted_at is null")
                    .bind(&cid)
                    .fetch_all(pool)
                    .await?;
                row.map(|r| {
                    let mut c = crate::db::row_json(&r);
                    c.insert("groups".into(), Value::Array(groups.into_iter().map(|id| json!({ "id": id })).collect()));
                    Value::Object(c)
                })
            }
            None => None,
        };
        let a = order.get("shipping_address");
        let ctx = json!({
            "id": s("id"),
            "sales_channel_id": s("sales_channel_id"),
            "region_id": s("region_id"),
            "shipping_address": a.filter(|a| !a.is_null()).map(|a| json!({
                "city": a.get("city"), "country_code": a.get("country_code"), "province": a.get("province"), "postal_code": a.get("postal_code"),
            })),
            "locale": order.get("locale"),
            "email": order.get("email"),
            "customer": customer,
            "customer_id": s("customer_id"),
        });
        pricing::cart_context_attrs(&ctx, &available)
    };
    Ok(pricing::PriceCtx {
        currency: s("currency_code").unwrap_or_default(),
        region_id: s("region_id"),
        quantity: Some(quantity),
        attrs,
        nums: vec![],
    })
}

/// `addOrderLineItemsWorkflow` pro jednu variantu: řádek objednávky s cenou regionu.
pub async fn variant_line(pool: &PgPool, order: &Value, variant_id: &str, quantity: i64) -> ApiResult<NewLine> {
    let variants = pricing::load_variants(pool, &[variant_id.to_string()]).await?;
    let Some(v) = variants.get(variant_id).filter(|v| v.product_published()) else {
        return Err(ApiError::Invalid(format!("Variants {variant_id} do not exist or belong to a product that is not published")));
    };
    let calc = match &v.price_set_id {
        Some(ps) => pricing::calculate(pool, ps, &price_ctx(pool, order, quantity).await?).await?,
        None => None,
    };
    let Some(calc) = calc else {
        return Err(ApiError::Invalid(format!("Variants with IDs {variant_id} do not have a price")));
    };
    let unit_price = calc.get("calculated_amount").and_then(Value::as_f64).unwrap_or(0.0);
    let incl = calc.get("is_calculated_price_tax_inclusive").and_then(Value::as_bool).unwrap_or(false);
    let is_sale = calc.get("calculated_price").and_then(|x| x.get("price_list_type")).and_then(Value::as_str) == Some("sale");
    let compare_at = match (calc.get("original_amount"), calc.get("calculated_amount")) {
        (Some(o), Some(c)) if is_sale && crate::cart::bn::Bn::from_json(o) != crate::cart::bn::Bn::from_json(c) => o.as_f64(),
        _ => None,
    };
    let p = &v.product;
    let mut row = Obj::new();
    let id = ids::entity_id("ordli");
    row.insert("id".into(), json!(id));
    row.insert("title".into(), p.get("title").cloned().unwrap_or(Value::Null));
    row.insert("subtitle".into(), v.row.get("title").cloned().unwrap_or(Value::Null));
    let thumb = v.row.get("thumbnail").filter(|t| !t.is_null()).or_else(|| p.get("thumbnail")).cloned().unwrap_or(Value::Null);
    row.insert("thumbnail".into(), thumb);
    row.insert("variant_id".into(), json!(variant_id));
    row.insert("product_id".into(), p.get("id").cloned().unwrap_or(Value::Null));
    row.insert("product_title".into(), p.get("title").cloned().unwrap_or(Value::Null));
    row.insert("product_description".into(), p.get("description").cloned().unwrap_or(Value::Null));
    row.insert("product_subtitle".into(), p.get("subtitle").cloned().unwrap_or(Value::Null));
    row.insert("product_type".into(), v.type_value.clone().map(Value::String).unwrap_or(Value::Null));
    row.insert("product_type_id".into(), p.get("type_id").cloned().unwrap_or(Value::Null));
    row.insert("product_collection".into(), v.collection_title.clone().map(Value::String).unwrap_or(Value::Null));
    row.insert("product_handle".into(), p.get("handle").cloned().unwrap_or(Value::Null));
    row.insert("variant_sku".into(), v.row.get("sku").cloned().unwrap_or(Value::Null));
    row.insert("variant_barcode".into(), v.row.get("barcode").cloned().unwrap_or(Value::Null));
    row.insert("variant_title".into(), v.row.get("title").cloned().unwrap_or(Value::Null));
    row.insert("variant_option_values".into(), Value::Null);
    row.insert("requires_shipping".into(), json!(v.inventory.iter().any(|i| i.requires_shipping)));
    row.insert("is_discountable".into(), p.get("discountable").cloned().filter(|x| !x.is_null()).unwrap_or(json!(true)));
    row.insert("is_giftcard".into(), p.get("is_giftcard").cloned().filter(|x| !x.is_null()).unwrap_or(json!(false)));
    row.insert("is_tax_inclusive".into(), json!(incl));
    row.insert("is_custom_price".into(), json!(false));
    row.extend(pricing::money_cols("unit_price", Some(unit_price)));
    row.extend(pricing::money_cols("compare_at_unit_price", compare_at));
    row.insert("metadata".into(), json!({}));
    let details = json!({
        "reference_id": id,
        "quantity": quantity,
        "unit_price": num(unit_price),
        "compare_at_unit_price": compare_at.map(num).unwrap_or(Value::Null),
    });
    Ok(NewLine { row, quantity: quantity as f64, details })
}

/// Balné k přidanému výrobku (vlastní řádek bez varianty, `is_custom_price`).
pub fn packaging_line(title: String, quantity: f64, unit_price: f64, variant_id: &str, product_id: Option<&str>) -> NewLine {
    let id = ids::entity_id("ordli");
    let mut meta = Obj::new();
    meta.insert("packaging_fee".into(), json!(true));
    meta.insert("packaging_variant_id".into(), json!(variant_id));
    if let Some(p) = product_id {
        meta.insert("packaging_product_id".into(), json!(p));
    }
    let mut row = Obj::new();
    row.insert("id".into(), json!(id));
    row.insert("title".into(), json!(title));
    for k in [
        "subtitle", "thumbnail", "variant_id", "product_id", "product_title", "product_description", "product_subtitle", "product_type", "product_type_id",
        "product_collection", "product_handle", "variant_sku", "variant_barcode", "variant_title", "variant_option_values",
    ] {
        row.insert(k.into(), Value::Null);
    }
    row.insert("requires_shipping".into(), json!(false));
    row.insert("is_discountable".into(), json!(true));
    row.insert("is_giftcard".into(), json!(false));
    row.insert("is_tax_inclusive".into(), json!(false));
    row.insert("is_custom_price".into(), json!(true));
    row.extend(pricing::money_cols("unit_price", Some(unit_price)));
    row.extend(pricing::money_cols("compare_at_unit_price", None));
    row.insert("metadata".into(), Value::Object(meta.clone()));
    let details = json!({
        "reference_id": id,
        "quantity": num(quantity),
        "unit_price": num(unit_price),
        "compare_at_unit_price": Value::Null,
        "metadata": meta,
    });
    NewLine { row, quantity, details }
}

/// Zápis řádků (`createOrderLineItemsStep`).
pub async fn insert_lines(tx: &mut sqlx::PgConnection, lines: &[NewLine]) -> ApiResult<()> {
    for l in lines {
        crate::checkout::dbx::insert(&mut *tx, "order_line_item", &l.row).await?;
    }
    Ok(())
}
