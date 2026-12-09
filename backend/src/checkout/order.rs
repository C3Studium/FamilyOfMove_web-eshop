//! Objednávka z košíku — `createOrdersStep` (`OrderModuleService.createOrders_`) nad
//! daty `completeCartWorkflow` (`prepareLineItemData`, adresy bez `id`, doprava s daněmi
//! a slevami, dobropisy), rezervace skladu (`reserveInventoryStep` →
//! `createReservationItems_`) a evidence použití akcí (`registerUsage`).
//!
//! Vše v jedné transakci volajícího — při selhání autorizace platby se vrátí celé
//! (Medusa totéž dělá kompenzacemi workflow).

use std::collections::HashMap;

use serde_json::{json, Map, Value};
use sqlx::{PgConnection, Row};

use super::{dbx, payment::bn};
use crate::{
    cart::{bn::Bn, model::CartGraph},
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
};

type Obj = Map<String, Value>;

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// `a ?? b` pro JSON hodnoty (null/chybí → b).
fn or(a: Option<&Value>, b: Value) -> Value {
    match a {
        Some(v) if !v.is_null() => v.clone(),
        _ => b,
    }
}

/// Varianta s výrobkem pro `prepareLineItemData`.
#[derive(Default, Clone)]
struct VariantRow {
    v: Obj,
    product: Obj,
    type_value: Value,
    type_id: Value,
    collection_title: Value,
}

async fn variants(conn: &mut PgConnection, ids: &[String]) -> ApiResult<HashMap<String, VariantRow>> {
    let rows = sqlx::query(
        "select v.id, v.title, v.sku, v.barcode, v.thumbnail, v.product_id,
                p.id as p_id, p.title as p_title, p.description as p_description, p.subtitle as p_subtitle, p.thumbnail as p_thumbnail,
                p.handle as p_handle, p.discountable as p_discountable, p.is_giftcard as p_is_giftcard,
                t.value as type_value, t.id as type_id, c.title as collection_title
           from product_variant v
           left join product p on p.id = v.product_id and p.deleted_at is null
           left join product_type t on t.id = p.type_id and t.deleted_at is null
           left join product_collection c on c.id = p.collection_id and c.deleted_at is null
          where v.id = any($1) and v.deleted_at is null",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = HashMap::new();
    for r in rows {
        let m = row_json(&r);
        let mut product = Obj::new();
        if !m.get("p_id").is_none_or(Value::is_null) {
            for k in ["id", "title", "description", "subtitle", "thumbnail", "handle", "discountable", "is_giftcard"] {
                product.insert(k.into(), m.get(&format!("p_{k}")).cloned().unwrap_or(Value::Null));
            }
        }
        out.insert(
            r.get::<String, _>("id"),
            VariantRow {
                type_value: m.get("type_value").cloned().unwrap_or(Value::Null),
                type_id: m.get("type_id").cloned().unwrap_or(Value::Null),
                collection_title: m.get("collection_title").cloned().unwrap_or(Value::Null),
                v: m,
                product,
            },
        );
    }
    Ok(out)
}

fn address(a: &Obj) -> Obj {
    let mut m = Obj::new();
    m.insert("id".into(), json!(ids::entity_id("ordaddr")));
    for k in ["customer_id", "company", "first_name", "last_name", "address_1", "address_2", "city", "country_code", "province", "postal_code", "phone", "metadata"] {
        m.insert(k.into(), a.get(k).cloned().unwrap_or(Value::Null));
    }
    m
}

fn money(m: &mut Obj, key: &str, src: &Obj) {
    if src.get(key).is_none_or(Value::is_null) && src.get(&format!("raw_{key}")).is_none_or(Value::is_null) {
        m.insert(key.into(), Value::Null);
        m.insert(format!("raw_{key}"), Value::Null);
        return;
    }
    dbx::money(m, key, &bn(src, key));
}

/// Výsledek založení objednávky.
pub struct Created {
    pub order_id: String,
    /// (id položky objednávky, varianta, množství) pro rezervace.
    pub items: Vec<(String, Option<String>, i64)>,
}

/// `createOrdersStep([cartToOrder])` — řádky objednávky. `g` = košík se součty (`decorate`).
pub async fn create(conn: &mut PgConnection, g: &CartGraph) -> ApiResult<Created> {
    let cart = &g.cart;
    let order_id = ids::entity_id("order");
    let vids: Vec<String> = g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)).collect();
    let vmap = variants(&mut *conn, &vids).await?;

    // Adresy (fakturační první, jako `createOrderAddresses_`).
    let billing = g.billing_address.as_ref().map(address);
    let shipping = g.shipping_address.as_ref().map(address);
    for a in [&billing, &shipping].into_iter().flatten() {
        dbx::insert(&mut *conn, "order_address", a).await?;
    }

    // Souhrn (`calculateOrderChange` bez akcí a transakcí).
    // Součet jde do souhrnu jako číslo JS (Medusa: `calculateOrderChange` dostane `order.total`
    // jako číslo) — u rozpočítané slevy `raw` 2177, ne 2176.999999999999983 (celý test).
    let total = Bn::from_f64(bn(cart, "total").to_f64());
    let credit = g.credit_lines.iter().fold(Bn::ZERO, |a, c| a.add(bn(c, "amount")));
    let mut totals = Obj::new();
    let mut put = |k: &str, v: Bn| {
        totals.insert(k.into(), v.json());
        totals.insert(format!("raw_{k}"), v.raw());
    };
    put("paid_total", Bn::ZERO);
    put("refunded_total", Bn::ZERO);
    put("accounting_total", total);
    put("credit_line_total", credit);
    put("transaction_total", Bn::ZERO);
    put("pending_difference", total);
    put("current_order_total", total);
    put("original_order_total", total);

    let mut order = Obj::new();
    order.insert("id".into(), json!(order_id));
    order.insert("region_id".into(), cart.get("region_id").cloned().unwrap_or(Value::Null));
    order.insert("customer_id".into(), cart.get("customer_id").cloned().unwrap_or(Value::Null));
    order.insert("sales_channel_id".into(), cart.get("sales_channel_id").cloned().unwrap_or(Value::Null));
    order.insert("status".into(), json!("pending"));
    order.insert("email".into(), cart.get("email").cloned().unwrap_or(Value::Null));
    order.insert("currency_code".into(), json!(s(cart, "currency_code").unwrap_or("").to_lowercase()));
    order.insert("locale".into(), cart.get("locale").cloned().unwrap_or(Value::Null));
    order.insert("shipping_address_id".into(), shipping.as_ref().map(|a| a["id"].clone()).unwrap_or(Value::Null));
    order.insert("billing_address_id".into(), billing.as_ref().map(|a| a["id"].clone()).unwrap_or(Value::Null));
    order.insert("no_notification".into(), json!(false));
    order.insert("metadata".into(), cart.get("metadata").cloned().unwrap_or(Value::Null));
    order.insert("version".into(), json!(1));
    order.insert("is_draft_order".into(), json!(false));
    dbx::insert(&mut *conn, "order", &order).await?;

    let mut sum = Obj::new();
    sum.insert("id".into(), json!(ids::entity_id("ordsum")));
    sum.insert("order_id".into(), json!(order_id));
    sum.insert("version".into(), json!(1));
    sum.insert("totals".into(), Value::Object(totals));
    dbx::insert(&mut *conn, "order_summary", &sum).await?;

    // Dopravy.
    for m in &g.methods {
        let r = &m.row;
        let sm_id = ids::entity_id("ordsm");
        let mut row = Obj::new();
        row.insert("id".into(), json!(sm_id));
        row.insert("name".into(), r.get("name").cloned().unwrap_or(Value::Null));
        row.insert("description".into(), r.get("description").cloned().unwrap_or(Value::Null));
        money(&mut row, "amount", r);
        row.insert("is_tax_inclusive".into(), json!(r.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false)));
        row.insert("shipping_option_id".into(), r.get("shipping_option_id").cloned().unwrap_or(Value::Null));
        row.insert("data".into(), r.get("data").cloned().unwrap_or(Value::Null));
        row.insert("metadata".into(), r.get("metadata").cloned().unwrap_or(Value::Null));
        dbx::insert(&mut *conn, "order_shipping_method", &row).await?;
        let mut link = Obj::new();
        link.insert("id".into(), json!(ids::entity_id("ordspmv")));
        link.insert("order_id".into(), json!(order_id));
        link.insert("version".into(), json!(1));
        link.insert("shipping_method_id".into(), json!(sm_id));
        dbx::insert(&mut *conn, "order_shipping", &link).await?;
        for t in &m.tax_lines {
            let mut x = tax_row(t, "ordsmtxl");
            x.insert("shipping_method_id".into(), json!(sm_id));
            dbx::insert(&mut *conn, "order_shipping_method_tax_line", &x).await?;
        }
        for a in &m.adjustments {
            let mut x = adj_row(a, "ordsmadj");
            x.insert("shipping_method_id".into(), json!(sm_id));
            dbx::insert(&mut *conn, "order_shipping_method_adjustment", &x).await?;
        }
    }

    // Položky (`prepareLineItemData` + `createOrderLineItemsBulk_`).
    let mut created_items = Vec::new();
    for l in &g.items {
        let it = &l.row;
        if it.get("quantity").map(Bn::from_json).unwrap_or(Bn::ZERO).lte(&Bn::ZERO) {
            return Err(ApiError::Invalid("Item quantity must be greater than 0".into()));
        }
        let vr = l.str("variant_id").and_then(|v| vmap.get(v)).cloned();
        if let Some(v) = &vr {
            if v.product.is_empty() {
                return Err(ApiError::Invalid("Variant does not have a product".into()));
            }
        }
        let p = vr.as_ref().map(|v| v.product.clone()).unwrap_or_default();
        let vv = vr.as_ref().map(|v| v.v.clone()).unwrap_or_default();
        let li_id = ids::entity_id("ordli");
        let mut li = Obj::new();
        li.insert("id".into(), json!(li_id));
        li.insert("title".into(), or(it.get("title"), p.get("title").cloned().unwrap_or(Value::Null)));
        li.insert("subtitle".into(), or(it.get("subtitle"), vv.get("title").cloned().unwrap_or(Value::Null)));
        li.insert(
            "thumbnail".into(),
            or(it.get("thumbnail"), or(vv.get("thumbnail"), p.get("thumbnail").cloned().unwrap_or(Value::Null))),
        );
        li.insert("product_id".into(), or(p.get("id"), it.get("product_id").cloned().unwrap_or(Value::Null)));
        li.insert("product_title".into(), or(it.get("product_title"), p.get("title").cloned().unwrap_or(Value::Null)));
        li.insert("product_description".into(), or(it.get("product_description"), p.get("description").cloned().unwrap_or(Value::Null)));
        li.insert("product_subtitle".into(), or(it.get("product_subtitle"), p.get("subtitle").cloned().unwrap_or(Value::Null)));
        li.insert("product_type".into(), or(it.get("product_type"), vr.as_ref().map(|v| v.type_value.clone()).unwrap_or(Value::Null)));
        li.insert("product_type_id".into(), or(it.get("product_type_id"), vr.as_ref().map(|v| v.type_id.clone()).unwrap_or(Value::Null)));
        li.insert(
            "product_collection".into(),
            or(it.get("product_collection"), vr.as_ref().map(|v| v.collection_title.clone()).unwrap_or(Value::Null)),
        );
        li.insert("product_handle".into(), or(it.get("product_handle"), p.get("handle").cloned().unwrap_or(Value::Null)));
        li.insert("variant_id".into(), vv.get("id").cloned().unwrap_or(Value::Null));
        li.insert("variant_sku".into(), or(it.get("variant_sku"), vv.get("sku").cloned().unwrap_or(Value::Null)));
        li.insert("variant_barcode".into(), or(it.get("variant_barcode"), vv.get("barcode").cloned().unwrap_or(Value::Null)));
        li.insert("variant_title".into(), or(it.get("variant_title"), vv.get("title").cloned().unwrap_or(Value::Null)));
        li.insert("variant_option_values".into(), it.get("variant_option_values").cloned().unwrap_or(Value::Null));
        li.insert("is_discountable".into(), or(it.get("is_discountable"), p.get("discountable").cloned().unwrap_or(Value::Null)));
        li.insert("is_giftcard".into(), or(p.get("is_giftcard"), json!(false)));
        li.insert("requires_shipping".into(), it.get("requires_shipping").cloned().unwrap_or(json!(false)));
        money(&mut li, "unit_price", it);
        money(&mut li, "compare_at_unit_price", it);
        li.insert("is_tax_inclusive".into(), json!(it.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false)));
        li.insert("metadata".into(), or(it.get("metadata"), json!({})));
        dbx::insert(&mut *conn, "order_line_item", &li).await?;
        let qty = it.get("quantity").map(Bn::from_json).unwrap_or(Bn::ZERO);
        let mut oi = Obj::new();
        oi.insert("id".into(), json!(ids::entity_id("orditem")));
        oi.insert("order_id".into(), json!(order_id));
        oi.insert("version".into(), json!(1));
        oi.insert("item_id".into(), json!(li_id));
        dbx::money(&mut oi, "quantity", &qty);
        for k in ["fulfilled", "delivered", "shipped", "return_requested", "return_received", "return_dismissed", "written_off"] {
            dbx::money(&mut oi, &format!("{k}_quantity"), &Bn::ZERO);
        }
        oi.insert("metadata".into(), or(it.get("metadata"), json!({})));
        dbx::insert(&mut *conn, "order_item", &oi).await?;
        for t in &l.tax_lines {
            let mut x = tax_row(t, "ordlitxl");
            x.insert("item_id".into(), json!(li_id));
            dbx::insert(&mut *conn, "order_line_item_tax_line", &x).await?;
        }
        for a in &l.adjustments {
            let mut x = adj_row(a, "ordliadj");
            x.insert("item_id".into(), json!(li_id));
            dbx::insert(&mut *conn, "order_line_item_adjustment", &x).await?;
        }
        created_items.push((li_id, vv.get("id").and_then(Value::as_str).map(str::to_string), qty.to_f64() as i64));
    }

    // Dobropisy.
    for c in &g.credit_lines {
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("ordcl")));
        x.insert("order_id".into(), json!(order_id));
        dbx::money(&mut x, "amount", &bn(c, "amount"));
        x.insert("reference".into(), c.get("reference").cloned().unwrap_or(Value::Null));
        x.insert("reference_id".into(), c.get("reference_id").cloned().unwrap_or(Value::Null));
        x.insert("metadata".into(), c.get("metadata").cloned().unwrap_or(Value::Null));
        dbx::insert(&mut *conn, "order_credit_line", &x).await?;
    }
    Ok(Created { order_id, items: created_items })
}

fn tax_row(t: &Obj, prefix: &str) -> Obj {
    let mut x = Obj::new();
    x.insert("id".into(), json!(ids::entity_id(prefix)));
    for k in ["description", "tax_rate_id", "code", "rate", "provider_id"] {
        x.insert(k.into(), t.get(k).cloned().unwrap_or(Value::Null));
    }
    x.insert("metadata".into(), t.get("metadata").cloned().unwrap_or(Value::Null));
    x.insert("data".into(), t.get("data").cloned().unwrap_or(Value::Null));
    x
}

fn adj_row(a: &Obj, prefix: &str) -> Obj {
    let mut x = Obj::new();
    x.insert("id".into(), json!(ids::entity_id(prefix)));
    for k in ["code", "description", "promotion_id", "provider_id"] {
        x.insert(k.into(), a.get(k).cloned().unwrap_or(Value::Null));
    }
    dbx::money(&mut x, "amount", &bn(a, "amount"));
    x.insert("is_tax_inclusive".into(), json!(a.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false)));
    x.insert("version".into(), json!(1));
    x
}

// ── rezervace skladu ────────────────────────────────────────────────────────────

/// `prepareConfirmInventoryInput` + `createReservationItems_` (kontrola úrovní a
/// dostupnosti, `reserved_quantity += množství`).
pub async fn reserve(conn: &mut PgConnection, sales_channel_id: Option<&str>, items: &[(String, Option<String>, i64)]) -> ApiResult<usize> {
    let vids: Vec<String> = items.iter().filter_map(|(_, v, _)| v.clone()).collect();
    if vids.is_empty() {
        return Ok(0);
    }
    let vrows = sqlx::query("select id, manage_inventory, allow_backorder from product_variant where id = any($1) and deleted_at is null")
        .bind(&vids)
        .fetch_all(&mut *conn)
        .await?;
    let vinfo: HashMap<String, (bool, bool)> =
        vrows.iter().map(|r| (r.get::<String, _>("id"), (r.get::<bool, _>("manage_inventory"), r.get::<bool, _>("allow_backorder")))).collect();
    if !vinfo.values().any(|(m, _)| *m) {
        return Ok(0);
    }
    let links = sqlx::query(
        "select variant_id, inventory_item_id, required_quantity from product_variant_inventory_item where variant_id = any($1) and deleted_at is null",
    )
    .bind(&vids)
    .fetch_all(&mut *conn)
    .await?;
    let channel_locs: Vec<String> = match sales_channel_id {
        Some(sc) => sqlx::query_scalar(
            "select l.stock_location_id from sales_channel_stock_location l join stock_location s on s.id = l.stock_location_id and s.deleted_at is null
              where l.sales_channel_id = $1 and l.deleted_at is null",
        )
        .bind(sc)
        .fetch_all(&mut *conn)
        .await?,
        None => vec![],
    };
    let inv_ids: Vec<String> = links.iter().map(|r| r.get::<String, _>("inventory_item_id")).collect();
    let levels = sqlx::query("select * from inventory_level where inventory_item_id = any($1) and deleted_at is null for update")
        .bind(&inv_ids)
        .fetch_all(&mut *conn)
        .await?;
    let levels: Vec<Obj> = levels.iter().map(row_json).collect();
    let avail = |inv: &str, loc: &str| -> Option<Bn> {
        levels
            .iter()
            .find(|l| s(l, "inventory_item_id") == Some(inv) && s(l, "location_id") == Some(loc))
            .map(|l| bn(l, "stocked_quantity").sub(bn(l, "reserved_quantity")))
    };
    if sales_channel_id.is_some() {
        for (vid, (manage, backorder)) in &vinfo {
            let has = links.iter().any(|r| r.get::<String, _>("variant_id") == *vid && channel_locs.iter().any(|loc| avail(&r.get::<String, _>("inventory_item_id"), loc).is_some()));
            if *manage && !has && !*backorder {
                return Err(ApiError::Invalid(format!(
                    "Sales channel {} is not associated with any stock location for variant {vid}.",
                    sales_channel_id.unwrap_or("")
                )));
            }
        }
    }
    let mut reservations: Vec<Obj> = Vec::new();
    for (li_id, vid, qty) in items {
        let Some(vid) = vid else { continue };
        let Some((manage, backorder)) = vinfo.get(vid) else { continue };
        if !manage {
            continue;
        }
        let vlinks: Vec<_> = links.iter().filter(|r| r.get::<String, _>("variant_id") == *vid).collect();
        if vlinks.is_empty() {
            return Err(ApiError::Invalid(format!("Variant {vid} does not have any inventory items associated with it.")));
        }
        for r in vlinks {
            let inv: String = r.get("inventory_item_id");
            let req: i32 = r.get("required_quantity");
            let need = Bn::int(req as i64 * qty);
            let with_avail: Vec<&String> = channel_locs.iter().filter(|l| avail(&inv, l).unwrap_or(Bn::ZERO).gte(&need)).collect();
            let with_level: Vec<&String> = channel_locs.iter().filter(|l| avail(&inv, l).is_some()).collect();
            let loc = with_avail.first().or(with_level.first()).copied().or(channel_locs.first()).cloned();
            let mut x = Obj::new();
            x.insert("id".into(), json!(ids::entity_id("resitem")));
            x.insert("line_item_id".into(), json!(li_id));
            x.insert("inventory_item_id".into(), json!(inv));
            dbx::money(&mut x, "quantity", &need);
            x.insert("allow_backorder".into(), json!(backorder));
            x.insert("location_id".into(), loc.map(Value::String).unwrap_or(Value::Null));
            reservations.push(x);
        }
    }
    // `ensureInventoryLevels` (úroveň musí existovat) a dostupnost mimo backorder.
    let missing: Vec<String> = reservations
        .iter()
        .filter(|x| avail(s(x, "inventory_item_id").unwrap_or(""), s(x, "location_id").unwrap_or("")).is_none())
        .map(|x| format!("Item {} is not stocked at location {}", s(x, "inventory_item_id").unwrap_or(""), s(x, "location_id").unwrap_or("undefined")))
        .collect();
    if !missing.is_empty() {
        return Err(ApiError::NotFound(missing.join(", ")));
    }
    for x in &reservations {
        if x["allow_backorder"] == json!(true) {
            continue;
        }
        let (inv, loc) = (s(x, "inventory_item_id").unwrap_or(""), s(x, "location_id").unwrap_or(""));
        if avail(inv, loc).unwrap_or(Bn::ZERO).lt(&bn(x, "quantity")) {
            return Err(ApiError::NotAllowed(format!("Not enough stock available for item {inv} at location {loc}")));
        }
    }
    for x in &reservations {
        dbx::insert(&mut *conn, "reservation_item", x).await?;
    }
    // Úrovně: součet rezervací na (kus, sklad).
    let mut adj: HashMap<(String, String), Bn> = HashMap::new();
    for x in &reservations {
        let k = (s(x, "inventory_item_id").unwrap_or("").to_string(), s(x, "location_id").unwrap_or("").to_string());
        let cur = adj.remove(&k).unwrap_or(Bn::ZERO);
        adj.insert(k, cur.add(bn(x, "quantity")));
    }
    for l in &levels {
        let k = (s(l, "inventory_item_id").unwrap_or("").to_string(), s(l, "location_id").unwrap_or("").to_string());
        if let Some(a) = adj.get(&k) {
            let mut ch = Obj::new();
            dbx::money(&mut ch, "reserved_quantity", &bn(l, "reserved_quantity").add(*a));
            dbx::update(&mut *conn, "inventory_level", s(l, "id").unwrap_or(""), &ch).await?;
        }
    }
    Ok(reservations.len())
}

// ── akce ────────────────────────────────────────────────────────────────────────

/// `registerUsageStep` — limit použití akce a rozpočty kampaní (útrata / počet / podle zákazníka).
pub async fn register_usage(conn: &mut PgConnection, g: &CartGraph) -> ApiResult<()> {
    let mut actions: Vec<(String, Bn)> = Vec::new();
    for l in g.items.iter().chain(g.methods.iter()) {
        for a in &l.adjustments {
            if let Some(code) = s(a, "code").filter(|c| !c.is_empty()) {
                actions.push((code.to_string(), bn(a, "amount")));
            }
        }
    }
    if actions.is_empty() {
        return Ok(());
    }
    let codes: Vec<String> = actions.iter().map(|(c, _)| c.clone()).collect();
    sqlx::query("set local lock_timeout = '3s'").execute(&mut *conn).await?;
    let promos = sqlx::query(
        r#"select p.id, p.code, p."limit", p.used, b.id as budget_id, b.type as budget_type, b."limit" as budget_limit, b.raw_used as budget_raw_used, b.used as budget_used, b.attribute
             from promotion p
             left join promotion_campaign c on c.id = p.campaign_id and c.deleted_at is null
             left join promotion_campaign_budget b on b.campaign_id = c.id and b.deleted_at is null
            where p.code = any($1) and p.deleted_at is null and p.status = 'active'
              and (p.campaign_id is null or ((c.starts_at is null or c.starts_at <= now()) and (c.ends_at is null or c.ends_at > now())))
            order by p.id for update of p"#,
    )
    .bind(&codes)
    .fetch_all(&mut *conn)
    .await?;
    let promos: Vec<Obj> = promos.iter().map(row_json).collect();
    let mut used_promo: HashMap<String, i64> = HashMap::new();
    let mut budget_used: HashMap<String, Bn> = HashMap::new();
    let mut counted: Vec<String> = Vec::new();
    let customer_ctx = |attr: &str| -> Option<String> {
        match attr {
            "customer_id" => g.cart.get("customer_id").and_then(Value::as_str).map(str::to_string),
            "customer_email" => g.cart.get("email").and_then(Value::as_str).map(str::to_string),
            _ => None,
        }
    };
    for (code, amount) in &actions {
        let Some(p) = promos.iter().find(|p| s(p, "code") == Some(code.as_str())) else { continue };
        let pid = s(p, "id").unwrap_or("").to_string();
        if let Some(limit) = p.get("limit").and_then(Value::as_i64) {
            let n = p.get("used").and_then(Value::as_i64).unwrap_or(0) + 1;
            if n > limit {
                return Err(ApiError::NotAllowed("Promotion usage exceeds the limit.".into()));
            }
            used_promo.insert(pid.clone(), n);
        }
        let Some(budget) = s(p, "budget_id").map(str::to_string) else { continue };
        let limit = p.get("budget_limit").filter(|v| !v.is_null()).map(Bn::from_json);
        let base = budget_used.get(&budget).copied().unwrap_or_else(|| {
            p.get("budget_raw_used").filter(|v| !v.is_null()).map(Bn::from_json).unwrap_or_else(|| p.get("budget_used").map(Bn::from_json).unwrap_or(Bn::ZERO))
        });
        match s(p, "budget_type") {
            Some("spend") => {
                let n = base.add(*amount);
                if limit.is_some_and(|l| !l.is_zero() && n.gt(&l)) {
                    return Err(ApiError::NotAllowed("Promotion usage exceeds the budget limit.".into()));
                }
                budget_used.insert(budget, n);
            }
            Some("usage") => {
                if counted.contains(code) {
                    continue;
                }
                let n = base.add(Bn::int(1));
                if limit.is_some_and(|l| !l.is_zero() && n.gt(&l)) {
                    return Err(ApiError::NotAllowed("Promotion usage exceeds the budget limit.".into()));
                }
                budget_used.insert(budget, n);
                counted.push(code.clone());
            }
            Some("use_by_attribute") => {
                if counted.contains(code) {
                    continue;
                }
                let Some(val) = s(p, "attribute").and_then(customer_ctx) else { continue };
                let row = sqlx::query("select id, used, raw_used from promotion_campaign_budget_usage where budget_id = $1 and attribute_value = $2 and deleted_at is null")
                    .bind(&budget)
                    .bind(&val)
                    .fetch_optional(&mut *conn)
                    .await?
                    .map(|r| row_json(&r));
                match row {
                    None => {
                        let mut x = Obj::new();
                        x.insert("id".into(), json!(ids::entity_id("probudgus")));
                        x.insert("budget_id".into(), json!(budget));
                        x.insert("attribute_value".into(), json!(val));
                        dbx::money(&mut x, "used", &Bn::int(1));
                        dbx::insert(&mut *conn, "promotion_campaign_budget_usage", &x).await?;
                    }
                    Some(u) => {
                        let n = bn(&u, "used").add(Bn::int(1));
                        if limit.is_some_and(|l| !l.is_zero() && n.gt(&l)) {
                            return Err(ApiError::NotAllowed("Promotion usage exceeds the budget limit.".into()));
                        }
                        let mut ch = Obj::new();
                        dbx::money(&mut ch, "used", &n);
                        dbx::update(&mut *conn, "promotion_campaign_budget_usage", s(&u, "id").unwrap_or(""), &ch).await?;
                    }
                }
                budget_used.insert(budget, base.add(Bn::int(1)));
                counted.push(code.clone());
            }
            _ => {}
        }
    }
    for (id, n) in used_promo {
        let mut ch = Obj::new();
        ch.insert("used".into(), json!(n));
        dbx::update(&mut *conn, "promotion", &id, &ch).await?;
    }
    for (id, n) in budget_used {
        let mut ch = Obj::new();
        dbx::money(&mut ch, "used", &n);
        dbx::update(&mut *conn, "promotion_campaign_budget", &id, &ch).await?;
    }
    Ok(())
}

/// Odkazy objednávky (`createRemoteLinkStep`): košík, akce košíku, platební kolekce.
pub async fn links(conn: &mut PgConnection, order_id: &str, cart_id: &str, pc_id: Option<&str>) -> ApiResult<()> {
    let mut x = Obj::new();
    x.insert("id".into(), json!(ids::entity_id("ordercart")));
    x.insert("order_id".into(), json!(order_id));
    x.insert("cart_id".into(), json!(cart_id));
    dbx::insert(&mut *conn, "order_cart", &x).await?;
    let promos: Vec<String> = sqlx::query_scalar("select promotion_id from cart_promotion where cart_id = $1 and deleted_at is null")
        .bind(cart_id)
        .fetch_all(&mut *conn)
        .await?;
    for p in promos {
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("orderpromo")));
        x.insert("order_id".into(), json!(order_id));
        x.insert("promotion_id".into(), json!(p));
        dbx::insert(&mut *conn, "order_promotion", &x).await?;
    }
    if let Some(pc) = pc_id {
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("ordpay")));
        x.insert("order_id".into(), json!(order_id));
        x.insert("payment_collection_id".into(), json!(pc));
        dbx::insert(&mut *conn, "order_payment_collection", &x).await?;
    }
    Ok(())
}

/// `addOrderTransactionStep` — zachycení jako transakce objednávky (bez duplicit podle
/// `reference_id`) a souhrn ve verzi objednávky (`updateOrderPaidRefundableAmount_`).
pub async fn add_transactions(conn: &mut PgConnection, order_id: &str, currency: &str, captures: &[(String, Bn)]) -> ApiResult<()> {
    if captures.is_empty() {
        return Ok(());
    }
    let version: i32 = sqlx::query_scalar(r#"select version from "order" where id = $1"#).bind(order_id).fetch_one(&mut *conn).await?;
    let mut paid = Bn::ZERO;
    for (cid, amount) in captures {
        let dup: bool = sqlx::query_scalar(
            "select exists(select 1 from order_transaction where order_id = $1 and reference = 'capture' and reference_id = $2 and deleted_at is null)",
        )
        .bind(order_id)
        .bind(cid)
        .fetch_one(&mut *conn)
        .await?;
        if dup {
            continue;
        }
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("ordtrx")));
        x.insert("order_id".into(), json!(order_id));
        x.insert("version".into(), json!(version));
        dbx::money(&mut x, "amount", amount);
        x.insert("currency_code".into(), json!(currency.to_lowercase()));
        x.insert("reference".into(), json!("capture"));
        x.insert("reference_id".into(), json!(cid));
        dbx::insert(&mut *conn, "order_transaction", &x).await?;
        paid = paid.add(*amount);
    }
    if paid.is_zero() {
        return Ok(());
    }
    let row = sqlx::query("select id, totals from order_summary where order_id = $1 and version = $2 and deleted_at is null limit 1")
        .bind(order_id)
        .bind(version)
        .fetch_one(&mut *conn)
        .await?;
    let id: String = row.get("id");
    let mut t: Obj = row.get::<Option<Value>, _>("totals").and_then(|v| v.as_object().cloned()).unwrap_or_default();
    let paid_total = bn(&t, "paid_total").add(paid);
    let tr_total = bn(&t, "transaction_total").add(paid);
    let pending = bn(&t, "pending_difference").sub(paid);
    for (k, v) in [("paid_total", paid_total), ("transaction_total", tr_total), ("pending_difference", pending)] {
        t.insert(k.into(), v.json());
        t.insert(format!("raw_{k}"), v.raw());
    }
    let mut ch = Obj::new();
    ch.insert("totals".into(), Value::Object(t));
    dbx::update(&mut *conn, "order_summary", &id, &ch).await
}
