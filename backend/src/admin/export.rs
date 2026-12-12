//! Záloha obchodu pro Studio (`GET /admin/export`, rozhodnutí D6 z 10. 12.).
//!
//! Katalog (výrobky, varianty s cenami, kategorie, slevy) a objednávky s tím, co je potřeba
//! k doručení a fakturaci (jméno, e-mail, telefon, adresy, položky, doprava, platby). Objednávky
//! jsou účetní záznam, kopie se hodí. Jen majitel (role `owner` ve Studiu, nebo přihlášení
//! do adminu obchodu přímo); každé stažení je řádek historie „Stažena záloha“.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use crate::{auth::context::AuthContext, error::ApiError, AppState};

/// Majitel: Studio s rolí `owner`, nebo přímé přihlášení do adminu (bez Studia).
pub fn is_owner(ctx: Option<&AuthContext>) -> bool {
    match ctx {
        Some(c) if c.0.get("via").and_then(Value::as_str) == Some("studio") => c.0.get("studio_role").and_then(Value::as_str) == Some("owner"),
        Some(c) => !c.actor_id().is_empty(),
        None => false,
    }
}

async fn rows(db: &sqlx::PgPool, sql: &str) -> Result<Vec<Value>, ApiError> {
    Ok(sqlx::query_scalar(&format!("select to_jsonb(t) from ({sql}) t")).fetch_all(db).await?)
}

const PRODUCTS: &str = "select p.id, p.title, p.subtitle, p.description, p.handle, p.status, p.thumbnail, p.discountable, p.collection_id, p.metadata,
        coalesce((select array_agg(pc.product_category_id order by pc.product_category_id) from product_category_product pc where pc.product_id = p.id), '{}') as category_ids,
        p.created_at, p.updated_at
   from product p where p.deleted_at is null order by p.created_at";

const VARIANTS: &str = "select v.id, v.product_id, v.title, v.sku, v.barcode, v.manage_inventory, v.allow_backorder, v.variant_rank, v.metadata,
        coalesce((select json_agg(json_build_object('currency_code', pr.currency_code, 'amount', pr.amount, 'price_list_id', pr.price_list_id) order by pr.currency_code)
                    from product_variant_price_set vps join price pr on pr.price_set_id = vps.price_set_id and pr.deleted_at is null
                   where vps.variant_id = v.id and vps.deleted_at is null), '[]') as prices,
        coalesce((select sum(il.stocked_quantity) from product_variant_inventory_item vii join inventory_level il on il.inventory_item_id = vii.inventory_item_id and il.deleted_at is null
                   where vii.variant_id = v.id and vii.deleted_at is null), 0) as stocked_quantity
   from product_variant v where v.deleted_at is null order by v.product_id, v.variant_rank";

const CATEGORIES: &str = "select id, name, handle, description, is_active, is_internal, parent_category_id, rank, metadata from product_category where deleted_at is null order by parent_category_id nulls first, rank";

const PROMOTIONS: &str = "select p.id, p.code, p.status, p.is_automatic, p.type, p.limit, p.used, p.campaign_id, p.created_at,
        (select json_build_object('type', m.type, 'value', m.value, 'target_type', m.target_type, 'allocation', m.allocation, 'currency_code', m.currency_code)
           from promotion_application_method m where m.promotion_id = p.id and m.deleted_at is null limit 1) as application_method
   from promotion p where p.deleted_at is null order by p.created_at";

const PRICE_LISTS: &str = "select id, title, description, status, type, starts_at, ends_at, created_at from price_list where deleted_at is null order by created_at";

const ORDERS: &str = r#"select o.id, o.display_id, o.created_at, o.status, o.email, o.currency_code, o.canceled_at, o.metadata,
        (select json_build_object('first_name', c.first_name, 'last_name', c.last_name, 'email', c.email, 'phone', c.phone, 'company', c.company_name) from customer c where c.id = o.customer_id) as customer,
        (select to_jsonb(a) - 'metadata' - 'created_at' - 'updated_at' - 'deleted_at' - 'customer_id' from order_address a where a.id = o.shipping_address_id) as shipping_address,
        (select to_jsonb(a) - 'metadata' - 'created_at' - 'updated_at' - 'deleted_at' - 'customer_id' from order_address a where a.id = o.billing_address_id) as billing_address,
        coalesce((select json_agg(json_build_object('title', li.title, 'product_title', li.product_title, 'variant_title', li.variant_title, 'sku', li.variant_sku,
                     'quantity', oi.quantity, 'unit_price', coalesce(oi.unit_price, li.unit_price), 'variant_id', li.variant_id, 'product_id', li.product_id) order by li.created_at)
                    from order_item oi join order_line_item li on li.id = oi.item_id and li.deleted_at is null
                   where oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null), '[]') as items,
        coalesce((select json_agg(json_build_object('name', sm.name, 'amount', sm.amount, 'shipping_option_id', sm.shipping_option_id))
                    from order_shipping os join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
                   where os.order_id = o.id and os.version = o.version and os.deleted_at is null and os.return_id is null and os.claim_id is null and os.exchange_id is null), '[]') as shipping,
        (select s.totals from order_summary s where s.order_id = o.id and s.deleted_at is null order by s.version desc limit 1) as totals,
        coalesce((select json_agg(json_build_object('status', pc.status, 'amount', pc.amount, 'captured_amount', pc.captured_amount, 'refunded_amount', pc.refunded_amount,
                     'providers', (select array_agg(distinct p.provider_id) from payment p where p.payment_collection_id = pc.id and p.deleted_at is null)))
                    from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
                   where opc.order_id = o.id and opc.deleted_at is null), '[]') as payments
   from "order" o where o.deleted_at is null and o.is_draft_order = false order by o.created_at"#;

/// Tokeny a tajemství z metadat ven.
fn scrub(v: &mut Value) {
    match v {
        Value::Object(m) => {
            m.retain(|k, _| {
                let l = k.to_lowercase();
                !(l.contains("token") || l.contains("secret") || l.contains("password"))
            });
            m.values_mut().for_each(scrub);
        }
        Value::Array(a) => a.iter_mut().for_each(scrub),
        _ => {}
    }
}

pub async fn export(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let ctx = req.extensions().get::<AuthContext>().cloned();
    if !is_owner(ctx.as_ref()) {
        return ApiError::Json(StatusCode::FORBIDDEN, json!({ "type": "not_allowed", "message": "Zálohu smí stáhnout jen majitel." })).into_response();
    }
    let r: Result<Value, ApiError> = async {
        let db = &state.db;
        let products = rows(db, PRODUCTS).await?;
        let variants = rows(db, VARIANTS).await?;
        let categories = rows(db, CATEGORIES).await?;
        let promotions = rows(db, PROMOTIONS).await?;
        let price_lists = rows(db, PRICE_LISTS).await?;
        let mut orders = rows(db, ORDERS).await?;
        orders.iter_mut().for_each(scrub);
        let counts = json!({ "products": products.len(), "variants": variants.len(), "categories": categories.len(), "discounts": promotions.len() + price_lists.len(), "orders": orders.len() });
        let mut out = Map::new();
        out.insert("exported_at".into(), json!(chrono::Utc::now()));
        out.insert(
            "catalog".into(),
            json!({ "products": products, "variants": variants, "categories": categories, "discounts": { "promotions": promotions, "price_lists": price_lists } }),
        );
        out.insert("orders".into(), Value::Array(orders));
        out.insert("counts".into(), counts.clone());
        out.insert("note".into(), json!("Soubor obsahuje osobní údaje zákazníků. Uložte ho jen na zabezpečené místo a staré zálohy mažte."));
        super::audit::write_row(&state, ctx.as_ref(), "export", "export", "", "Záloha obchodu", None, Some(counts), None, false, None, "GET", "/admin/export").await;
        Ok(Value::Object(out))
    }
    .await;
    match r {
        Ok(v) => {
            let name = format!("obchod-zaloha-{}.json", chrono::Local::now().format("%Y-%m-%d"));
            ([(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))], Json(v)).into_response()
        }
        Err(e) => e.into_response(),
    }
}
