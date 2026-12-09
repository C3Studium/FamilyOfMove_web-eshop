//! Objednávka pro reklamace — `CLAIM_ORDER_FIELDS` + `attachParcelTracking`
//! (`backend/src/lib/claims/context.ts`). Výsledek je JSON ve tvaru `query.graph`:
//! položky s `total` (jako `decorateCartTotals` — `store::orders::model`), jména,
//! dopravní metody, expedice se štítky, platby s vrácenými částkami, sledování ČP
//! a doručení elektronického poukazu.

use serde_json::{json, Map, Value};
use sqlx::PgPool;

use crate::{
    db::row_json,
    error::ApiResult,
    store::orders::model,
};

fn names(row: &Map<String, Value>, prefix: &str) -> Value {
    let f = row.get(&format!("{prefix}_first")).cloned().unwrap_or(Value::Null);
    let l = row.get(&format!("{prefix}_last")).cloned().unwrap_or(Value::Null);
    json!({ "first_name": f, "last_name": l })
}

/// `loadClaimOrder(container, id)` — `None`, když objednávka není.
pub async fn load(db: &PgPool, order_id: &str) -> ApiResult<Option<Value>> {
    let row = sqlx::query(
        r#"select o.id, o.display_id, o.email, o.status::text as status, o.created_at, o.currency_code, o.metadata, o.customer_id,
                  c.first_name as c_first, c.last_name as c_last, sa.first_name as s_first, sa.last_name as s_last,
                  ba.first_name as b_first, ba.last_name as b_last, sa.id as s_id, ba.id as b_id
             from "order" o
             left join customer c on c.id = o.customer_id and c.deleted_at is null
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null and o.is_draft_order = false"#,
    )
    .bind(order_id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let row = row_json(&row);
    let mut order = Map::new();
    for k in ["id", "display_id", "email", "status", "created_at", "currency_code", "metadata", "customer_id"] {
        order.insert(k.into(), row.get(k).cloned().unwrap_or(Value::Null));
    }
    order.insert("customer".into(), if row.get("customer_id").is_some_and(|v| !v.is_null()) { names(&row, "c") } else { Value::Null });
    order.insert("shipping_address".into(), if row.get("s_id").is_some_and(|v| !v.is_null()) { names(&row, "s") } else { Value::Null });
    order.insert("billing_address".into(), if row.get("b_id").is_some_and(|v| !v.is_null()) { names(&row, "b") } else { Value::Null });

    // Položky se součty (`total` na objednávce spustí `decorateCartTotals`).
    let plan = model::plan(Some("id,total,*items,*shipping_methods"), false).expect("plán objednávky");
    let base = sqlx::query(r#"select *, status::text as status from "order" where id = $1"#).bind(order_id).fetch_one(db).await?;
    let built = model::build(db, vec![row_json(&base)], &plan).await?.pop().unwrap_or(Value::Null);
    let mut items: Vec<Value> = built.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    // `query.graph` bez řazení vrací položky v pořadí řádků `order_item` (ctid).
    let physical: Vec<String> = sqlx::query_scalar(
        r#"select oi.item_id from order_item oi join "order" o on o.id = oi.order_id and o.version = oi.version
            where oi.order_id = $1 and oi.deleted_at is null order by oi.ctid"#,
    )
    .bind(order_id)
    .fetch_all(db)
    .await?;
    items.sort_by_key(|i| physical.iter().position(|p| Some(p.as_str()) == i.get("id").and_then(Value::as_str)).unwrap_or(usize::MAX));
    let product_ids: Vec<String> = items.iter().filter_map(|i| i.get("product_id").and_then(Value::as_str).map(String::from)).collect();
    let products = sqlx::query(
        r#"select p.id, p.metadata,
                  coalesce((select json_agg(json_build_object('handle', pc.handle))
                              from product_category_product pcp join product_category pc on pc.id = pcp.product_category_id and pc.deleted_at is null
                             where pcp.product_id = p.id), '[]'::json) as categories
             from product p where p.id = any($1)"#,
    )
    .bind(&product_ids)
    .fetch_all(db)
    .await?;
    let products: Vec<Map<String, Value>> = products.iter().map(row_json).collect();
    for item in items.iter_mut() {
        let pid = item.get("product_id").and_then(Value::as_str).map(String::from);
        let product = pid.and_then(|pid| products.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(pid.as_str())));
        if let Some(obj) = item.as_object_mut() {
            obj.insert(
                "product".into(),
                match product {
                    Some(p) => json!({ "id": p["id"], "metadata": p.get("metadata").cloned().unwrap_or(Value::Null), "categories": p.get("categories").cloned().unwrap_or(json!([])) }),
                    None => Value::Null,
                },
            );
        }
    }
    order.insert("items".into(), Value::Array(items));
    order.insert("total".into(), built.get("total").cloned().unwrap_or(Value::Null));

    // Dopravní metody s poskytovatelem volby.
    let mut methods: Vec<Value> = built.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default();
    for m in methods.iter_mut() {
        let so = m.get("shipping_option_id").and_then(Value::as_str).map(String::from);
        let provider: Option<String> = match &so {
            Some(so) => sqlx::query_scalar("select provider_id from shipping_option where id = $1").bind(so).fetch_optional(db).await?.flatten(),
            None => None,
        };
        if let Some(obj) = m.as_object_mut() {
            obj.insert("shipping_option".into(), if so.is_some() { json!({ "provider_id": provider }) } else { Value::Null });
        }
    }
    order.insert("shipping_methods".into(), Value::Array(methods));

    // Expedice se štítky.
    let fulfillments = sqlx::query(
        r#"select f.id, f.shipped_at, f.delivered_at, f.canceled_at, f.data,
                  coalesce((select json_agg(json_build_object('tracking_number', l.tracking_number))
                              from fulfillment_label l where l.fulfillment_id = f.id and l.deleted_at is null), '[]'::json) as labels
             from order_fulfillment of join fulfillment f on f.id = of.fulfillment_id and f.deleted_at is null
            where of.order_id = $1 and of.deleted_at is null order by f.created_at"#,
    )
    .bind(order_id)
    .fetch_all(db)
    .await?;
    order.insert("fulfillments".into(), Value::Array(fulfillments.iter().map(|r| Value::Object(row_json(r))).collect()));

    // Platby (kolekce → platby → vrácené částky).
    let collections: Vec<String> = sqlx::query_scalar(
        "select payment_collection_id from order_payment_collection where order_id = $1 and deleted_at is null order by created_at",
    )
    .bind(order_id)
    .fetch_all(db)
    .await?;
    let mut pcs = Vec::new();
    for pc in collections {
        let rows = sqlx::query(
            r#"select p.id, p.provider_id, p.amount, p.raw_amount, p.captured_at, p.canceled_at,
                      coalesce((select json_agg(json_build_object('amount', r.amount)) from refund r where r.payment_id = p.id and r.deleted_at is null), '[]'::json) as refunds
                 from payment p where p.payment_collection_id = $1 and p.deleted_at is null order by p.created_at"#,
        )
        .bind(&pc)
        .fetch_all(db)
        .await?;
        let payments: Vec<Value> = rows
            .iter()
            .map(|r| {
                let mut m = row_json(r);
                // `amount` jako BigNumber: přesná hodnota z `raw_amount`.
                if let Some(raw) = m.get("raw_amount").and_then(|r| r.get("value")).cloned() {
                    m.insert("amount".into(), json!(crate::provoz::customer_email::to_number(Some(&raw))));
                }
                m.remove("raw_amount");
                Value::Object(m)
            })
            .collect();
        pcs.push(json!({ "payments": payments }));
    }
    order.insert("payment_collections".into(), Value::Array(pcs));

    // attachParcelTracking: sledování ČP + doručení elektronického poukazu.
    let tracking = sqlx::query("select delivered_at, done from parcel_tracking where order_id = $1 and deleted_at is null limit 1")
        .bind(order_id)
        .fetch_optional(db)
        .await?;
    order.insert(
        "parcel_tracking".into(),
        tracking.map(|t| {
            let t = row_json(&t);
            json!({ "delivered_at": t.get("delivered_at").cloned().unwrap_or(Value::Null), "done": crate::store::orders::claims::rules::truthy(t.get("done")) })
        })
        .unwrap_or(Value::Null),
    );
    let sent: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
        "select max(sent_at) from gift_voucher where order_id = $1 and kind = 'electronic' and deleted_at is null",
    )
    .bind(order_id)
    .fetch_one(db)
    .await?;
    order.insert("electronic_delivery_at".into(), sent.map(|t| json!(crate::db::iso(t))).unwrap_or(Value::Null));
    Ok(Some(Value::Object(order)))
}

/// `listOrderClaims` — žádosti objednávky, nejnovější první.
pub async fn list_claims(db: &PgPool, order_id: &str) -> ApiResult<Vec<Value>> {
    let rows = sqlx::query("select * from return_request where order_id = $1 and deleted_at is null order by created_at desc")
        .bind(order_id)
        .fetch_all(db)
        .await?;
    Ok(rows.iter().map(|r| Value::Object(row_json(r))).collect())
}
