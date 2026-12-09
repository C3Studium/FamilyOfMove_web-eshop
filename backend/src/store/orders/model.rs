//! Objednávka ve tvaru Store API Medusy 2.18 — `getOrderDetailWorkflow` /
//! `getOrdersListWorkflow` nad modulem objednávek (`formatOrder`, `decorateCartTotals`)
//! a odkazy (platby, expedice, varianty, výrobky).
//!
//! Jak Medusa skládá odpověď (a proč je kód takový):
//!
//! - Objednávka má verze. Položky (`order_item` → `order_line_item`), doprava
//!   (`order_shipping` → `order_shipping_method`), souhrn a dobropisy se berou jen ve
//!   verzi `order.version`; slevy položek ve verzi řádku `order_item`.
//! - `formatOrder`: položka = řádek `order_line_item` + množství a cena z `order_item`
//!   (`detail`), `metadata` z `detail` (jinak z řádku), `line_item_metadata` z řádku.
//! - Součty jen když `fields` obsahuje některé součtové pole objednávky — pak se načtou
//!   i položky s daněmi a slevami, doprava a dobropisy (i když ve výstupu nebudou).
//! - Výstup objednávky ořízne joiner na vyžádaná pole; vztah se všemi poli (`*items`)
//!   nese vše, co modul vrátil (i `detail`, daně, slevy, součty a `raw_*`).
//! - `payment_status` / `fulfillment_status` z workflow (`aggregate-status`).

use std::collections::{BTreeMap, HashMap};

use serde_json::{Map, Value};
use sqlx::PgPool;

use super::totals::{self, normalize_raw};
use crate::{
    db::row_json,
    error::ApiResult,
    fields::{self, Sel},
    store::catalog::{nested_product, stub},
};

/// `defaultStoreRetrieveOrderFields`.
pub const RETRIEVE_DEFAULTS: &[&str] = &[
    "id",
    "status",
    "summary",
    "currency_code",
    "display_id",
    "custom_display_id",
    "region_id",
    "email",
    "total",
    "subtotal",
    "tax_total",
    "discount_total",
    "discount_subtotal",
    "discount_tax_total",
    "original_total",
    "original_subtotal",
    "original_tax_total",
    "item_total",
    "item_subtotal",
    "item_tax_total",
    "original_item_total",
    "original_item_subtotal",
    "original_item_tax_total",
    "shipping_total",
    "shipping_subtotal",
    "shipping_tax_total",
    "original_shipping_tax_total",
    "original_shipping_subtotal",
    "original_shipping_total",
    "credit_line_total",
    "credit_line_subtotal",
    "credit_line_tax_total",
    "created_at",
    "updated_at",
    "*credit_lines",
    "*items",
    "*items.tax_lines",
    "*items.adjustments",
    "*items.detail",
    "*items.variant",
    "*items.variant.product",
    "*shipping_address",
    "*billing_address",
    "*shipping_methods",
    "*shipping_methods.tax_lines",
    "*shipping_methods.adjustments",
    "*payment_collections",
];

/// `defaultStoreOrderFields` (seznam).
pub const LIST_DEFAULTS: &[&str] =
    &["id", "status", "summary", "display_id", "custom_display_id", "total", "currency_code", "metadata", "created_at", "updated_at"];

/// `shouldIncludeTotals` v modulu objednávek.
pub const TOTAL_TRIGGERS: &[&str] = &[
    "total",
    "subtotal",
    "tax_total",
    "discount_total",
    "discount_tax_total",
    "original_total",
    "original_tax_total",
    "pending_difference",
    "item_total",
    "item_subtotal",
    "item_tax_total",
    "original_item_total",
    "original_item_subtotal",
    "original_item_tax_total",
    "shipping_total",
    "shipping_subtotal",
    "shipping_tax_total",
    "original_shipping_tax_total",
    "original_shipping_subtotal",
    "original_shipping_total",
    "original_subtotal",
    "credit_line_total",
    "credit_line_tax_total",
    "credit_line_subtotal",
    "refundable_amount",
];

/// Součty, které `decorateCartTotals` zapíše na objednávku.
pub const COMPUTED: &[&str] = &[
    "total",
    "subtotal",
    "tax_total",
    "discount_total",
    "discount_subtotal",
    "discount_tax_total",
    "credit_line_total",
    "credit_line_subtotal",
    "credit_line_tax_total",
    "original_total",
    "original_subtotal",
    "original_tax_total",
    "item_total",
    "item_subtotal",
    "item_tax_total",
    "item_discount_total",
    "original_item_total",
    "original_item_subtotal",
    "original_item_tax_total",
    "shipping_total",
    "shipping_subtotal",
    "shipping_tax_total",
    "shipping_discount_total",
    "original_shipping_tax_total",
    "original_shipping_subtotal",
    "original_shipping_total",
];

pub const ORDER_COLUMNS: &[&str] = &[
    "id",
    "region_id",
    "display_id",
    "custom_display_id",
    "customer_id",
    "version",
    "sales_channel_id",
    "status",
    "is_draft_order",
    "email",
    "currency_code",
    "shipping_address_id",
    "billing_address_id",
    "no_notification",
    "metadata",
    "created_at",
    "updated_at",
    "deleted_at",
    "canceled_at",
    "locale",
    "summary",
];

/// Vztahy, které Rust umí načíst (cesta od objednávky).
const RELATIONS: &[&str] = &[
    "items",
    "items.tax_lines",
    "items.adjustments",
    "items.detail",
    "items.variant",
    "items.variant.product",
    "items.product",
    "shipping_address",
    "billing_address",
    "shipping_methods",
    "shipping_methods.tax_lines",
    "shipping_methods.adjustments",
    "shipping_methods.detail",
    "payment_collections",
    "payment_collections.payments",
    "fulfillments",
    "credit_lines",
];

/// JSON sloupce a pole bez vlastních vztahů (u `items.metadata` apod.).
const JSON_LEAVES: &[&str] = &["metadata", "line_item_metadata", "data", "variant_option_values"];

/// Jména vztahů v modelech Medusy, které Rust nenačítá — s nimi jde požadavek Meduse.
pub const FOREIGN_RELATIONS: &[&str] = &[
    "customer",
    "region",
    "sales_channel",
    "promotions",
    "transactions",
    "returns",
    "claims",
    "exchanges",
    "order_change",
    "order_changes",
    "options",
    "prices",
    "images",
    "tags",
    "variants",
    "categories",
    "collection",
    "type",
    "refunds",
    "captures",
    "payment_sessions",
    "payment_providers",
    "payment_session",
    "payment_collection",
    "items",
    "labels",
    "provider",
    "shipping_option",
    "delivery_address",
    "product",
    "variant",
    "inventory_items",
    "inventory",
    "summary",
    "totals",
    "order",
    "item",
    "shipping_method",
    "detail",
    "tax_lines",
    "adjustments",
    "payments",
];

/// Načtená pole po zpracování `fields` + doplňků workflow.
pub struct Plan {
    pub sel: Sel,
    pub totals: bool,
    /// Seznam: `payment_collections` / `fulfillments` ve výstupu jen když je volající chtěl.
    pub keep_payment_collections: bool,
    pub keep_fulfillments: bool,
    /// Detail (JOINED): položky v pořadí řádků `order_line_item`, ne `order_item`.
    pub detail: bool,
}

/// Plán z parametru `fields`. `None` = vztah, který Rust na objednávce nezná (routa odpoví 400).
pub fn plan(fields: Option<&str>, list: bool) -> Option<Plan> {
    let (mut plain, mut star) = fields::parse_list(fields, if list { LIST_DEFAULTS } else { RETRIEVE_DEFAULTS });
    let totals = plain.iter().any(|f| TOTAL_TRIGGERS.contains(&f.as_str()));
    // Spouštěče, které Rust na objednávce nepočítá (`summary` je má) — součty ano, pole ne.
    plain.retain(|p| p != "pending_difference" && p != "refundable_amount");
    // Součtové pole bez spouštěče (`shouldIncludeTotals` modulu objednávek) se nepočítá
    // a sloupec to není → ve výstupu chybí.
    if !totals {
        plain.retain(|f| !COMPUTED.contains(&f.as_str()));
    }
    if !supported(&plain, &star) {
        return None;
    }
    let user_all: Vec<&String> = plain.iter().chain(star.iter()).collect();
    let keep_pc = user_all.iter().any(|f| f.contains("payment_collections"));
    let keep_ful = user_all.iter().any(|f| f.contains("fulfillments"));
    // Detail (JOINED): `items.quantity` bez `*items` / `items.detail` Medusa nevrátí — pole
    // je na řádku objednávky a ten se nenačte (lib/order-quantity); položky zůstanou.
    if !list
        && plain.iter().any(|p| p == "items.quantity" || p == "items.raw_quantity")
        && !star.iter().any(|s| s == "items" || s == "items.detail")
        && !plain.iter().any(|p| p.starts_with("items.detail."))
    {
        plain.retain(|p| p != "items.quantity" && p != "items.raw_quantity");
        if !plain.iter().any(|p| p.starts_with("items.")) && !star.iter().any(|s| s.starts_with("items")) {
            plain.push("items.id".into());
        }
    }
    for f in ["id", "status", "version"] {
        if !plain.iter().any(|p| p == f) {
            plain.push(f.into());
        }
    }
    if list {
        star.push("items".into());
        for f in [
            "payment_collections.status",
            "payment_collections.amount",
            "payment_collections.captured_amount",
            "payment_collections.refunded_amount",
            "fulfillments.packed_at",
            "fulfillments.shipped_at",
            "fulfillments.delivered_at",
            "fulfillments.canceled_at",
        ] {
            plain.push(f.into());
        }
    } else {
        star.push("payment_collections".into());
        star.push("fulfillments".into());
    }
    let mut sel = Sel::default();
    for p in &plain {
        add(&mut sel, p, false);
    }
    for s in &star {
        add(&mut sel, s, true);
    }
    // Odkaz na variantu / výrobek: joiner si k položce přidá cizí klíč a ten zůstane ve výstupu.
    if sel.wants_path("items.variant") {
        add(&mut sel, "items.variant_id", false);
    }
    if sel.wants_path("items.product") {
        add(&mut sel, "items.product_id", false);
    }
    Some(Plan { sel, totals, detail: !list, keep_payment_collections: !list || keep_pc, keep_fulfillments: !list || keep_ful })
}

fn add(sel: &mut Sel, path: &str, star: bool) {
    let mut node = sel;
    for part in path.split('.').filter(|p| !p.is_empty()) {
        node = node.children.entry(part.to_string()).or_default();
    }
    if star {
        node.all = true;
    }
}

/// Umí Rust všechna pole? Vztahy jen z `RELATIONS`, holá pole objednávky jen známá.
fn supported(plain: &[String], star: &[String]) -> bool {
    for s in star {
        let ok = RELATIONS.contains(&s.as_str()) || s == "items.metadata" || s == "items.line_item_metadata";
        if !ok {
            return false;
        }
    }
    for p in plain {
        match p.rsplit_once('.') {
            None => {
                let known = ORDER_COLUMNS.contains(&p.as_str()) || COMPUTED.contains(&p.as_str()) || RELATIONS.contains(&p.as_str());
                // Neznámé holé pole Medusa tiše vynechá — ale jen když to není vztah.
                if !known && FOREIGN_RELATIONS.contains(&p.as_str()) {
                    return false;
                }
                if p == "pending_difference" || p == "refundable_amount" {
                    return false;
                }
            }
            Some((rel, leaf)) => {
                if !RELATIONS.contains(&rel) {
                    return false;
                }
                let nested = format!("{rel}.{leaf}");
                if RELATIONS.contains(&nested.as_str()) || JSON_LEAVES.contains(&leaf) {
                    continue;
                }
                if FOREIGN_RELATIONS.contains(&leaf) {
                    return false;
                }
            }
        }
    }
    true
}

/// Klíče, jejichž objektová hodnota je JSON sloupec, ne vztah.
fn is_leaf_object(k: &str) -> bool {
    k.starts_with("raw_") || matches!(k, "metadata" | "line_item_metadata" | "data" | "summary" | "variant_option_values" | "context")
}

/// Oříznutí jako joiner Medusy (vlastní kopie `fields::project` s JSON poli objednávky).
pub fn project(v: &Value, sel: &Sel) -> Value {
    match v {
        Value::Array(items) => Value::Array(items.iter().map(|x| project(x, sel)).collect()),
        Value::Object(obj) => {
            let mut out = Map::new();
            for (k, val) in obj {
                let is_rel = matches!(val, Value::Array(a) if a.iter().any(Value::is_object)) || (val.is_object() && !is_leaf_object(k));
                if is_rel {
                    match sel.child(k) {
                        Some(child) => {
                            out.insert(k.clone(), project(val, child));
                        }
                        None if sel.all => {
                            out.insert(k.clone(), val.clone());
                        }
                        None => {}
                    }
                } else if sel.wants(k) {
                    out.insert(k.clone(), val.clone());
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

const LINE_ITEM_COLUMNS: &str = "id, title, subtitle, thumbnail, variant_id, product_id, product_title, product_description, \
     product_subtitle, product_type, product_type_id, product_collection, product_handle, variant_sku, variant_barcode, \
     variant_title, variant_option_values, requires_shipping, is_giftcard, is_discountable, is_tax_inclusive, \
     is_custom_price, metadata, raw_compare_at_unit_price, raw_unit_price, created_at, updated_at, deleted_at, \
     compare_at_unit_price, unit_price";

fn s(m: &Map<String, Value>, k: &str) -> Option<String> {
    m.get(k).and_then(Value::as_str).map(str::to_string)
}

fn rows(r: Vec<sqlx::postgres::PgRow>) -> Vec<Map<String, Value>> {
    r.iter()
        .map(|row| {
            let mut m = row_json(row);
            normalize_raw(&mut m);
            m
        })
        .collect()
}

fn group(rows: Vec<Map<String, Value>>, key: &str) -> HashMap<String, Vec<Map<String, Value>>> {
    let mut out: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    for r in rows {
        if let Some(k) = s(&r, key) {
            out.entry(k).or_default().push(r);
        }
    }
    out
}

/// Co načíst (podle výběru a součtů).
pub struct Loads {
    pub items: bool,
    pub item_tax_lines: bool,
    pub item_adjustments: bool,
    pub variant: bool,
    pub variant_product: bool,
    pub product: bool,
    pub shipping_methods: bool,
    pub sm_tax_lines: bool,
    pub sm_adjustments: bool,
    pub credit_lines: bool,
    pub summary: bool,
    pub shipping_address: bool,
    pub billing_address: bool,
    pub payment_collections: bool,
    pub payments: bool,
    pub fulfillments: bool,
    /// Seznam (SELECT_IN): u dopravy z `order_shipping` jen klíče.
    pub list: bool,
}

impl Loads {
    pub fn of(p: &Plan) -> Self {
        let l = Self::from_sel(&p.sel, p.totals);
        Self { list: !p.detail, ..l }
    }

    /// Z výběru polí (`totals` = některé součtové pole objednávky je ve výběru).
    pub fn from_sel(sel: &Sel, totals: bool) -> Self {
        let w = |path: &str| sel.wants_path(path);
        Loads {
            items: w("items") || totals,
            item_tax_lines: totals || w("items.tax_lines"),
            item_adjustments: totals || w("items.adjustments"),
            variant: w("items.variant"),
            variant_product: w("items.variant.product"),
            product: w("items.product"),
            shipping_methods: w("shipping_methods") || totals,
            sm_tax_lines: totals || w("shipping_methods.tax_lines"),
            sm_adjustments: totals || w("shipping_methods.adjustments"),
            credit_lines: w("credit_lines") || totals,
            summary: sel.children.contains_key("summary"),
            shipping_address: w("shipping_address"),
            billing_address: w("billing_address"),
            payment_collections: w("payment_collections"),
            payments: w("payment_collections.payments"),
            fulfillments: w("fulfillments"),
            list: false,
        }
    }
}

/// Objednávky (řádky `order` už vybrané a seřazené) → JSON ve tvaru Store API.
pub async fn build(pool: &PgPool, orders: Vec<Map<String, Value>>, plan: &Plan) -> ApiResult<Vec<Value>> {
    if orders.is_empty() {
        return Ok(vec![]);
    }
    let l = Loads::of(plan);
    let mut orders = orders;
    load_module(pool, &mut orders, &l, None).await?;
    let ids: Vec<String> = orders.iter().filter_map(|o| s(o, "id")).collect();
    compose(pool, orders, &ids, &l, plan).await
}

/// Části objednávky z modulu objednávek (položky, doprava, dobropisy, souhrn, adresy)
/// přímo do řádků `order` — bez oříznutí a bez součtů. `version` = jiná verze než
/// `order.version` (parametr `?version=` detailu v adminu).
pub async fn load_module(pool: &PgPool, orders: &mut [Map<String, Value>], l: &Loads, version: Option<i32>) -> ApiResult<()> {
    if orders.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = orders.iter().filter_map(|o| s(o, "id")).collect();

    // ── položky ───────────────────────────────────────────────────────────────────────
    let mut items_by_order: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    if l.items {
        let details = rows(
            sqlx::query(
                r#"select oi.* from order_item oi join "order" o on o.id = oi.order_id and oi.version = coalesce($2::int4, o.version)
                   where oi.order_id = any($1) and oi.deleted_at is null order by oi.ctid"#,
            )
            .bind(&ids)
            .bind(version)
            .fetch_all(pool)
            .await?,
        );
        let item_ids: Vec<String> = details.iter().filter_map(|d| s(d, "item_id")).collect();
        let lines: HashMap<String, Map<String, Value>> = sqlx::query(&format!(
            "select {LINE_ITEM_COLUMNS} from order_line_item where id = any($1) and deleted_at is null"
        ))
        .bind(&item_ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .filter_map(|m| s(&m, "id").map(|id| (id, m)))
        .collect();
        let mut tax_lines = if l.item_tax_lines {
            group(
                rows(
                    sqlx::query("select * from order_line_item_tax_line where item_id = any($1) and deleted_at is null order by id")
                        .bind(&item_ids)
                        .fetch_all(pool)
                        .await?,
                ),
                "item_id",
            )
        } else {
            HashMap::new()
        };
        let mut adjustments = if l.item_adjustments {
            // slevy ve verzi řádku objednávky (loadItemAdjustments)
            group(
                rows(
                    sqlx::query(
                        r#"select a.* from order_line_item_adjustment a
                           join order_item oi on oi.item_id = a.item_id and oi.version = a.version and oi.deleted_at is null
                           join "order" o on o.id = oi.order_id and coalesce($2::int4, o.version) = oi.version
                           where a.item_id = any($1) and a.deleted_at is null order by a.id"#,
                    )
                    .bind(&item_ids)
            .bind(version)
                    .fetch_all(pool)
                    .await?,
                ),
                "item_id",
            )
        } else {
            HashMap::new()
        };
        let variants = if l.variant {
            let vids: Vec<String> = lines.values().filter_map(|li| s(li, "variant_id")).collect();
            load_variants(pool, &vids, l.variant_product).await?
        } else {
            HashMap::new()
        };
        let products = if l.product {
            let pids: Vec<String> = lines.values().filter_map(|li| s(li, "product_id")).collect();
            load_products(pool, &pids).await?
        } else {
            HashMap::new()
        };
        for detail in details {
            let Some(item_id) = s(&detail, "item_id") else { continue };
            let Some(li) = lines.get(&item_id) else { continue };
            let order_id = s(&detail, "order_id").unwrap_or_default();
            let mut item = li.clone();
            let pick = |k: &str| match detail.get(k) {
                Some(v) if !v.is_null() => v.clone(),
                _ => li.get(k).cloned().unwrap_or(Value::Null),
            };
            item.insert("quantity".into(), detail.get("quantity").cloned().unwrap_or(Value::Null));
            item.insert("raw_quantity".into(), detail.get("raw_quantity").cloned().unwrap_or(Value::Null));
            for k in ["unit_price", "raw_unit_price", "compare_at_unit_price", "raw_compare_at_unit_price", "metadata"] {
                item.insert(k.into(), pick(k));
            }
            item.insert("line_item_metadata".into(), li.get("metadata").cloned().unwrap_or(Value::Null));
            normalize_raw(&mut item);
            if l.item_tax_lines {
                item.insert("tax_lines".into(), Value::Array(tax_lines.remove(&item_id).unwrap_or_default().into_iter().map(Value::Object).collect()));
            }
            if l.item_adjustments {
                item.insert(
                    "adjustments".into(),
                    Value::Array(adjustments.remove(&item_id).unwrap_or_default().into_iter().map(Value::Object).collect()),
                );
            }
            item.insert("detail".into(), Value::Object(detail.clone()));
            if let Some(v) = s(li, "variant_id").and_then(|v| variants.get(&v)) {
                item.insert("variant".into(), v.clone());
            }
            if let Some(p) = s(li, "product_id").and_then(|p| products.get(&p)) {
                item.insert("product".into(), p.clone());
            }
            items_by_order.entry(order_id).or_default().push(item);
        }
        // Pořadí položek Medusa neurčuje (bez ORDER BY): index (order_id, version) je vrací
        // v pořadí řádků tabulky (ctid) — po úpravě řádku (expedice) se tedy mění.
    }

    // ── doprava ───────────────────────────────────────────────────────────────────────
    let mut methods_by_order: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    if l.shipping_methods {
        let shippings = rows(
            sqlx::query(
                r#"select os.* from order_shipping os join "order" o on o.id = os.order_id and os.version = coalesce($2::int4, o.version)
                   where os.order_id = any($1) and os.deleted_at is null"#,
            )
            .bind(&ids)
            .bind(version)
            .fetch_all(pool)
            .await?,
        );
        let sm_ids: Vec<String> = shippings.iter().filter_map(|d| s(d, "shipping_method_id")).collect();
        let methods: HashMap<String, Map<String, Value>> = rows(
            sqlx::query("select * from order_shipping_method where id = any($1) and deleted_at is null")
                .bind(&sm_ids)
                .fetch_all(pool)
                .await?,
        )
        .into_iter()
        .filter_map(|m| s(&m, "id").map(|id| (id, m)))
        .collect();
        let mut tax_lines = if l.sm_tax_lines {
            group(
                rows(
                    sqlx::query(
                        "select * from order_shipping_method_tax_line where shipping_method_id = any($1) and deleted_at is null order by id",
                    )
                    .bind(&sm_ids)
                    .fetch_all(pool)
                    .await?,
                ),
                "shipping_method_id",
            )
        } else {
            HashMap::new()
        };
        let mut adjustments = if l.sm_adjustments {
            group(
                rows(
                    sqlx::query(
                        r#"select a.* from order_shipping_method_adjustment a
                           join order_shipping os on os.shipping_method_id = a.shipping_method_id and os.version = a.version and os.deleted_at is null
                           join "order" o on o.id = os.order_id and coalesce($2::int4, o.version) = os.version
                           where a.shipping_method_id = any($1) and a.deleted_at is null order by a.id"#,
                    )
                    .bind(&sm_ids)
            .bind(version)
                    .fetch_all(pool)
                    .await?,
                ),
                "shipping_method_id",
            )
        } else {
            HashMap::new()
        };
        for detail in shippings {
            let Some(sm_id) = s(&detail, "shipping_method_id") else { continue };
            let Some(sm) = methods.get(&sm_id) else { continue };
            let order_id = s(&detail, "order_id").unwrap_or_default();
            let mut m = sm.clone();
            m.insert("order_id".into(), Value::String(order_id.clone()));
            if l.sm_tax_lines {
                m.insert("tax_lines".into(), Value::Array(tax_lines.remove(&sm_id).unwrap_or_default().into_iter().map(Value::Object).collect()));
            }
            if l.sm_adjustments {
                m.insert(
                    "adjustments".into(),
                    Value::Array(adjustments.remove(&sm_id).unwrap_or_default().into_iter().map(Value::Object).collect()),
                );
            }
            // Seznam (SELECT_IN, `ensureOrderItemFieldsSelection`): z `order_shipping` jen klíče.
            let detail = if !l.list {
                detail
            } else {
                detail.into_iter().filter(|(k, _)| matches!(k.as_str(), "id" | "version" | "order_id" | "shipping_method_id")).collect()
            };
            m.insert("detail".into(), Value::Object(detail));
            methods_by_order.entry(order_id).or_default().push(m);
        }
        for list in methods_by_order.values_mut() {
            list.sort_by(|a, b| s(a, "id").cmp(&s(b, "id")));
        }
    }

    // ── dobropisy, souhrn, adresy ─────────────────────────────────────────────────────
    let mut credit_by_order = if l.credit_lines {
        group(
            rows(
                sqlx::query(
                    r#"select cl.* from order_credit_line cl join "order" o on o.id = cl.order_id and cl.version = coalesce($2::int4, o.version)
                       where cl.order_id = any($1) and cl.deleted_at is null order by cl.id"#,
                )
                .bind(&ids)
            .bind(version)
                .fetch_all(pool)
                .await?,
            ),
            "order_id",
        )
    } else {
        HashMap::new()
    };
    let mut summary_by_order: HashMap<String, Value> = HashMap::new();
    if l.summary {
        for r in sqlx::query(
            r#"select s.order_id, s.totals from order_summary s join "order" o on o.id = s.order_id and s.version = coalesce($2::int4, o.version)
               where s.order_id = any($1) and s.deleted_at is null order by s.id"#,
        )
        .bind(&ids)
            .bind(version)
        .fetch_all(pool)
        .await?
        {
            let m = row_json(&r);
            if let (Some(id), Some(Value::Object(mut t))) = (s(&m, "order_id"), m.get("totals").cloned()) {
                normalize_raw(&mut t);
                summary_by_order.entry(id).or_insert(Value::Object(t));
            }
        }
    }
    let mut addresses: HashMap<String, Value> = HashMap::new();
    if l.shipping_address || l.billing_address {
        let mut aids = Vec::new();
        for o in orders.iter() {
            if l.shipping_address {
                aids.extend(s(o, "shipping_address_id"));
            }
            if l.billing_address {
                aids.extend(s(o, "billing_address_id"));
            }
        }
        for m in rows(sqlx::query("select * from order_address where id = any($1) and deleted_at is null").bind(&aids).fetch_all(pool).await?) {
            if let Some(id) = s(&m, "id") {
                addresses.insert(id, Value::Object(m));
            }
        }
    }

    // Vložení do řádků objednávky.
    for o in orders.iter_mut() {
        let id = s(o, "id").unwrap_or_default();
        normalize_raw(o);
        if l.summary {
            o.insert("summary".into(), summary_by_order.remove(&id).unwrap_or(Value::Null));
        }
        if l.credit_lines {
            o.insert("credit_lines".into(), objs(credit_by_order.remove(&id)));
        }
        if l.items {
            o.insert("items".into(), objs(items_by_order.remove(&id)));
        }
        // Adresa je `hasOne` s cizím klíčem na objednávce: bez adresy (koncept) klíč chybí.
        for (on, rel, fk) in [(l.shipping_address, "shipping_address", "shipping_address_id"), (l.billing_address, "billing_address", "billing_address_id")] {
            if let Some(a) = on.then(|| s(o, fk).and_then(|a| addresses.get(&a).cloned())).flatten() {
                o.insert(rel.into(), a);
            }
        }
        if l.shipping_methods {
            o.insert("shipping_methods".into(), objs(methods_by_order.remove(&id)));
        }
    }
    Ok(())
}

/// Store API: platby a expedice (odkazy), součty, oříznutí, stavy.
async fn compose(pool: &PgPool, mut orders: Vec<Map<String, Value>>, ids: &[String], l: &Loads, plan: &Plan) -> ApiResult<Vec<Value>> {
    // ── platby a expedice (odkazy) ────────────────────────────────────────────────────
    let mut pcs_by_order: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    if l.payment_collections {
        let pcs = rows(
            sqlx::query(
                "select opc.order_id as __order_id, pc.*, pc.status::text as status from order_payment_collection opc \
                 join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null \
                 where opc.order_id = any($1) and opc.deleted_at is null order by pc.id",
            )
            .bind(&ids)
            .fetch_all(pool)
            .await?,
        );
        let pc_ids: Vec<String> = pcs.iter().filter_map(|p| s(p, "id")).collect();
        let mut payments = if l.payments {
            group(
                rows(
                    sqlx::query("select * from payment where payment_collection_id = any($1) and deleted_at is null order by id")
                        .bind(&pc_ids)
                        .fetch_all(pool)
                        .await?,
                ),
                "payment_collection_id",
            )
        } else {
            HashMap::new()
        };
        for mut pc in pcs {
            let order_id = s(&pc, "__order_id").unwrap_or_default();
            pc.remove("__order_id");
            if l.payments {
                let id = s(&pc, "id").unwrap_or_default();
                let list: Vec<Value> = payments
                    .remove(&id)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|mut p| {
                        let sid = s(&p, "payment_session_id");
                        p.insert("payment_session".into(), stub(sid.as_deref()));
                        Value::Object(p)
                    })
                    .collect();
                pc.insert("payments".into(), Value::Array(list));
            }
            pcs_by_order.entry(order_id).or_default().push(pc);
        }
    }
    let mut fuls_by_order: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    if l.fulfillments {
        let fuls = rows(
            sqlx::query(
                "select ofu.order_id as __order_id, f.* from order_fulfillment ofu \
                 join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null \
                 where ofu.order_id = any($1) and ofu.deleted_at is null order by f.id",
            )
            .bind(&ids)
            .fetch_all(pool)
            .await?,
        );
        for mut f in fuls {
            let order_id = s(&f, "__order_id").unwrap_or_default();
            f.remove("__order_id");
            for (rel, fk) in [("provider", "provider_id"), ("shipping_option", "shipping_option_id"), ("delivery_address", "delivery_address_id")] {
                let id = s(&f, fk);
                f.insert(rel.into(), stub(id.as_deref()));
            }
            fuls_by_order.entry(order_id).or_default().push(f);
        }
    }

    // ── složení ───────────────────────────────────────────────────────────────────────
    let mut out = Vec::with_capacity(orders.len());
    for o in orders.iter_mut() {
        let id = s(o, "id").unwrap_or_default();
        if plan.totals {
            totals::decorate(o);
        }
        if l.payment_collections {
            o.insert("payment_collections".into(), objs(pcs_by_order.remove(&id)));
        }
        if l.fulfillments {
            o.insert("fulfillments".into(), objs(fuls_by_order.remove(&id)));
        }
        // Stavy počítá workflow až nad oříznutým výsledkem dotazu (položky jen když jsou ve výstupu).
        let mut v = match project(&Value::Object(o.clone()), &plan.sel) {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        let payment_status = payment_status(&v);
        let fulfillment_status = fulfillment_status(&v);
        v.insert("payment_status".into(), Value::String(payment_status.into()));
        v.insert("fulfillment_status".into(), Value::String(fulfillment_status.into()));
        if !plan.keep_payment_collections {
            v.remove("payment_collections");
        }
        if !plan.keep_fulfillments {
            v.remove("fulfillments");
        }
        out.push(Value::Object(v));
    }
    Ok(out)
}

fn objs(v: Option<Vec<Map<String, Value>>>) -> Value {
    Value::Array(v.unwrap_or_default().into_iter().map(Value::Object).collect())
}

/// Varianty (+ výrobek celý, nebo jen `{id}`) — odkaz položka → varianta.
async fn load_variants(pool: &PgPool, ids: &[String], with_product: bool) -> ApiResult<HashMap<String, Value>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let variants: Vec<Map<String, Value>> = sqlx::query("select * from product_variant where id = any($1) and deleted_at is null")
        .bind(ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let products = if with_product {
        let pids: Vec<String> = variants.iter().filter_map(|v| s(v, "product_id")).collect();
        load_products(pool, &pids).await?
    } else {
        HashMap::new()
    };
    let mut out = HashMap::new();
    for mut v in variants {
        let pid = s(&v, "product_id");
        let product = if with_product {
            pid.as_ref().and_then(|p| products.get(p).cloned()).unwrap_or(Value::Null)
        } else {
            stub(pid.as_deref())
        };
        v.insert("product".into(), product);
        if let Some(id) = s(&v, "id") {
            out.insert(id, Value::Object(v));
        }
    }
    Ok(out)
}

async fn load_products(pool: &PgPool, ids: &[String]) -> ApiResult<HashMap<String, Value>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(sqlx::query("select * from product where id = any($1) and deleted_at is null")
        .bind(ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .filter_map(|m| s(&m, "id").map(|id| (id, nested_product(m, true))))
        .collect())
}

fn d(m: &Map<String, Value>, k: &str) -> rust_decimal::Decimal {
    totals::get(m, k)
}

/// `getLastPaymentStatus`.
pub fn payment_status(order: &Map<String, Value>) -> &'static str {
    let eps = totals::currency_epsilon(order.get("currency_code").and_then(Value::as_str));
    let pcs: Vec<&Map<String, Value>> = match order.get("payment_collections") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_object).collect(),
        _ => vec![],
    };
    let mut count: BTreeMap<&str, f64> = BTreeMap::new();
    let zero = rust_decimal::Decimal::ZERO;
    for pc in &pcs {
        let amount_defined = pc.get("amount").is_some_and(|v| !v.is_null()) || pc.get("raw_amount").is_some_and(|v| !v.is_null());
        let (amount, captured, refunded) = (d(pc, "amount"), d(pc, "captured_amount"), d(pc, "refunded_amount"));
        if captured > zero || (amount_defined && amount == zero) {
            *count.entry("captured").or_default() += if amount - captured <= eps { 1.0 } else { 0.5 };
        }
        if refunded > zero {
            *count.entry("refunded").or_default() += if amount - refunded <= eps { 1.0 } else { 0.5 };
        }
        if let Some(st) = pc.get("status").and_then(Value::as_str) {
            let key: &'static str = match st {
                "not_paid" => "not_paid",
                "awaiting" => "awaiting",
                "authorized" => "authorized",
                "partially_authorized" => "partially_authorized",
                "canceled" => "canceled",
                "requires_action" => "requires_action",
                "captured" => "captured",
                "partially_captured" => "partially_captured",
                "refunded" => "refunded",
                "partially_refunded" => "partially_refunded",
                _ => "other",
            };
            *count.entry(key).or_default() += 1.0;
        }
    }
    let c = |k: &str| count.get(k).copied().unwrap_or(0.0);
    let total = pcs.len() as f64;
    let except_canceled = total - c("canceled");
    if c("requires_action") > 0.0 {
        return "requires_action";
    }
    if c("refunded") > 0.0 {
        return if c("refunded") == c("captured") { "refunded" } else { "partially_refunded" };
    }
    if c("captured") > 0.0 {
        return if c("captured") == except_canceled { "captured" } else { "partially_captured" };
    }
    if c("authorized") > 0.0 {
        return if c("authorized") == except_canceled { "authorized" } else { "partially_authorized" };
    }
    if c("canceled") > 0.0 && c("canceled") == total {
        return "canceled";
    }
    if c("awaiting") > 0.0 {
        return "awaiting";
    }
    "not_paid"
}

/// `getLastFulfillmentStatus`.
pub fn fulfillment_status(order: &Map<String, Value>) -> &'static str {
    let fuls: Vec<&Map<String, Value>> = match order.get("fulfillments") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_object).collect(),
        _ => vec![],
    };
    let set = |f: &Map<String, Value>, k: &str| f.get(k).is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
    let (mut canceled, mut delivered, mut shipped, mut fulfilled) = (0usize, 0usize, 0usize, 0usize);
    for f in &fuls {
        if set(f, "canceled_at") {
            canceled += 1;
        } else if set(f, "delivered_at") {
            delivered += 1;
        } else if set(f, "shipped_at") {
            shipped += 1;
        } else if set(f, "packed_at") {
            fulfilled += 1;
        }
    }
    let total = fuls.len();
    let except_canceled = total - canceled;
    let unfulfilled = match order.get("items") {
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_object).any(|i| {
            let Some(det) = i.get("detail").and_then(Value::as_object) else { return false };
            if det.get("raw_fulfilled_quantity").is_none_or(Value::is_null) {
                return false;
            }
            d(det, "fulfilled_quantity") < d(i, "quantity")
        }),
        _ => false,
    };
    let pick = |n: usize, full: &'static str, partial: &'static str| if n == except_canceled && !unfulfilled { full } else { partial };
    if delivered > 0 {
        return pick(delivered, "delivered", "partially_delivered");
    }
    if shipped > 0 {
        return pick(shipped, "shipped", "partially_shipped");
    }
    if fulfilled > 0 {
        return pick(fulfilled, "fulfilled", "partially_fulfilled");
    }
    if canceled > 0 && canceled == total {
        return "canceled";
    }
    "not_fulfilled"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn storefront_fields_are_supported() {
        assert!(plan(Some("*payment_collections.payments,*items,*items.metadata,*items.variant,*items.product"), false).is_some());
        assert!(plan(Some("*items,+items.metadata,*items.variant,*items.product"), true).is_some());
        assert!(plan(None, false).is_some());
        assert!(plan(Some("*customer"), false).is_none());
        assert!(plan(Some("id,items.variant.options"), false).is_none());
    }

    #[test]
    fn statuses() {
        let o = json!({"currency_code":"czk","payment_collections":[{"status":"authorized","amount":10,"captured_amount":0,"refunded_amount":0}],"fulfillments":[]});
        assert_eq!(payment_status(o.as_object().unwrap()), "authorized");
        assert_eq!(fulfillment_status(o.as_object().unwrap()), "not_fulfilled");
    }
}
