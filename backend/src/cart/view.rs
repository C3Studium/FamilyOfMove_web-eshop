//! Odpověď s košíkem ve tvaru Medusy (`refetchCart` = `query.graph` nad modulem košíku
//! a odkazy na další moduly) podle parametru `fields`.
//!
//! Pravidla tvaru (změřená na Meduse 2.18):
//!
//! - entity modulu košíku (košík, položky, dopravy, adresy, slevy, daně, dobropisy)
//!   mají jen vyžádaná pole — bez automatického `id` (jen košík sám má `id` vždy),
//! - odkaz do jiného modulu (region, zákazník, akce, platební kolekce, výrobek,
//!   varianta) přidá rodiči cizí klíč (`region_id`, `product_id`…) a cíli `id`;
//!   když cíl chybí, klíč vztahu v odpovědi není vůbec,
//! - adresa, která chybí, je `null`; `billing_address_id`/`shipping_address_id`
//!   s prázdnou hodnotou se nevypíše,
//! - `*vztah` = všechny sloupce a u nenačtených vztahů „k jednomu" odkaz `{ id }`
//!   (nebo `null`), kolekce jen vyžádané,
//! - součty se počítají jen když jde o součet na úrovni košíku (`total`, `subtotal`…);
//!   pak mají i položky a dopravy své součty a `raw_*`.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};
use sqlx::PgPool;

use super::model::{s, CartGraph, Obj};
use super::totals;
use crate::{
    db::row_json,
    fields::{self, Sel},
};

/// `defaultStoreCartFields` (Medusa 2.18, `api/store/carts/query-config`).
pub const DEFAULTS: &[&str] = &[
    "id",
    "currency_code",
    "email",
    "locale",
    "region_id",
    "created_at",
    "updated_at",
    "completed_at",
    "total",
    "subtotal",
    "tax_total",
    "discount_total",
    "discount_subtotal",
    "discount_tax_total",
    "original_total",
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
    "credit_line_subtotal",
    "credit_line_tax_total",
    "credit_line_total",
    "metadata",
    "sales_channel_id",
    "promotions.id",
    "promotions.code",
    "promotions.is_automatic",
    "promotions.is_tax_inclusive",
    "promotions.application_method.value",
    "promotions.application_method.type",
    "promotions.application_method.currency_code",
    "items.id",
    "items.thumbnail",
    "items.product",
    "items.product.id",
    "items.variant",
    "items.variant_id",
    "items.product_id",
    "items.is_giftcard",
    "items.product.categories.id",
    "items.product.tags.id",
    "items.product.collection_id",
    "items.product.type_id",
    "items.product_type_id",
    "items.product_title",
    "items.product_description",
    "items.product_subtitle",
    "items.product_type",
    "items.product_collection",
    "items.product_handle",
    "items.variant_sku",
    "items.variant_barcode",
    "items.variant_title",
    "items.requires_shipping",
    "items.metadata",
    "items.created_at",
    "items.updated_at",
    "items.title",
    "items.quantity",
    "items.unit_price",
    "items.compare_at_unit_price",
    "items.is_tax_inclusive",
    "items.tax_lines.id",
    "items.tax_lines.description",
    "items.tax_lines.code",
    "items.tax_lines.rate",
    "items.tax_lines.provider_id",
    "items.tax_lines.data",
    "items.tax_lines.metadata",
    "items.adjustments.id",
    "items.adjustments.code",
    "items.adjustments.promotion_id",
    "items.adjustments.amount",
    "items.adjustments.is_tax_inclusive",
    "customer.id",
    "customer.email",
    "customer.groups.id",
    "shipping_methods.tax_lines.id",
    "shipping_methods.tax_lines.description",
    "shipping_methods.tax_lines.code",
    "shipping_methods.tax_lines.rate",
    "shipping_methods.tax_lines.provider_id",
    "shipping_methods.tax_lines.data",
    "shipping_methods.tax_lines.metadata",
    "shipping_methods.amount",
    "shipping_methods.is_tax_inclusive",
    "shipping_methods.adjustments.id",
    "shipping_methods.adjustments.code",
    "shipping_methods.adjustments.amount",
    "shipping_methods.shipping_option_id",
    "shipping_address_id",
    "shipping_address.id",
    "shipping_address.first_name",
    "shipping_address.last_name",
    "shipping_address.company",
    "shipping_address.address_1",
    "shipping_address.address_2",
    "shipping_address.city",
    "shipping_address.postal_code",
    "shipping_address.country_code",
    "shipping_address.region_code",
    "shipping_address.province",
    "shipping_address.phone",
    "billing_address_id",
    "billing_address.id",
    "billing_address.first_name",
    "billing_address.last_name",
    "billing_address.company",
    "billing_address.address_1",
    "billing_address.address_2",
    "billing_address.city",
    "billing_address.postal_code",
    "billing_address.country_code",
    "billing_address.region_code",
    "billing_address.province",
    "billing_address.phone",
    "region.id",
    "region.name",
    "region.currency_code",
    "region.automatic_taxes",
    "*region.countries",
    "*payment_collection",
    "*payment_collection.payment_sessions",
    "*credit_lines",
];

/// Pole, která Medusa ve Store API zakazuje (`disallowedStorePivotFields`): cesta
/// z košíku do cizích objednávek a košíků.
const DISALLOWED: &[&str] = &["orders", "carts", "order", "cart"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Ent {
    Cart,
    Item,
    Method,
    Adjustment,
    TaxLine,
    Address,
    CreditLine,
    Region,
    Country,
    PaymentProvider,
    Customer,
    Group,
    CustomerAddress,
    Promotion,
    AppMethod,
    Campaign,
    Budget,
    PromoRule,
    PromoRuleValue,
    PaymentCollection,
    PaymentSession,
    Product,
    Variant,
    ProductType,
    Collection,
    Category,
    Tag,
    ProductOption,
    OptionValue,
    Image,
    ShippingOption,
    SalesChannel,
    ServiceZone,
    FulfillmentSet,
    StockLocation,
    LocAddress,
    SoType,
    SoProvider,
    SoRule,
    Price,
    PriceRule,
    PriceList,
    GeoZone,
    ShippingProfile,
}

#[derive(Clone, Copy)]
enum Kind {
    One,
    Many,
}

/// Vztah entity. `link` = odkaz do jiného modulu (cizí klíč rodiči, `id` cíli,
/// chybějící cíl = klíč chybí). `id` = cíl dostane `id` i uvnitř modulu.
#[derive(Clone, Copy)]
struct Rel {
    name: &'static str,
    target: Ent,
    kind: Kind,
    fk: Option<&'static str>,
    link: bool,
    id: bool,
}

const fn one(name: &'static str, target: Ent, fk: &'static str) -> Rel {
    Rel { name, target, kind: Kind::One, fk: Some(fk), link: false, id: false }
}
const fn many(name: &'static str, target: Ent) -> Rel {
    Rel { name, target, kind: Kind::Many, fk: None, link: false, id: false }
}
const fn link_one(name: &'static str, target: Ent, fk: &'static str) -> Rel {
    Rel { name, target, kind: Kind::One, fk: Some(fk), link: true, id: true }
}
const fn link_many(name: &'static str, target: Ent) -> Rel {
    Rel { name, target, kind: Kind::Many, fk: None, link: true, id: true }
}

fn rels(e: Ent) -> &'static [Rel] {
    use Ent::*;
    match e {
        Cart => {
            const R: &[Rel] = &[
            many("items", Item),
            many("shipping_methods", Method),
            one("shipping_address", Address, "shipping_address_id"),
            one("billing_address", Address, "billing_address_id"),
            many("credit_lines", CreditLine),
            link_one("region", Region, "region_id"),
            link_one("customer", Customer, "customer_id"),
            link_one("sales_channel", SalesChannel, "sales_channel_id"),
            link_many("promotions", Promotion),
            Rel { name: "payment_collection", target: PaymentCollection, kind: Kind::One, fk: None, link: true, id: true },
            ];
            R
        }
        Item => {
            const R: &[Rel] = &[
            many("adjustments", Adjustment),
            many("tax_lines", TaxLine),
            link_one("product", Product, "product_id"),
            link_one("variant", Variant, "variant_id"),
            ];
            R
        }
        Method => {
            const R: &[Rel] = &[
            many("adjustments", Adjustment),
            many("tax_lines", TaxLine),
            link_one("shipping_option", ShippingOption, "shipping_option_id"),
            ];
            R
        }
        Region => {
            const R: &[Rel] = &[many("countries", Country), many("payment_providers", PaymentProvider)];
            R
        }
        Customer => {
            const R: &[Rel] = &[many("groups", Group), many("addresses", CustomerAddress)];
            R
        }
        Promotion => {
            const R: &[Rel] = &[
            Rel { name: "application_method", target: AppMethod, kind: Kind::One, fk: None, link: false, id: true },
            one("campaign", Campaign, "campaign_id"),
            many("rules", PromoRule),
            ];
            R
        }
        AppMethod => {
            const R: &[Rel] = &[many("target_rules", PromoRule), many("buy_rules", PromoRule)];
            R
        }
        Campaign => {
            const R: &[Rel] = &[Rel { name: "budget", target: Budget, kind: Kind::One, fk: None, link: false, id: false }];
            R
        }
        PromoRule => {
            const R: &[Rel] = &[many("values", PromoRuleValue)];
            R
        }
        PaymentCollection => {
            const R: &[Rel] = &[many("payment_sessions", PaymentSession), many("payment_providers", PaymentProvider)];
            R
        }
        Product => {
            const R: &[Rel] = &[
            one("type", ProductType, "type_id"),
            one("collection", Collection, "collection_id"),
            many("categories", Category),
            many("tags", Tag),
            Rel { name: "variants", target: Variant, kind: Kind::Many, fk: None, link: false, id: true },
            many("options", ProductOption),
            many("images", Image),
            ];
            R
        }
        Variant => {
            const R: &[Rel] = &[
            Rel { name: "product", target: Product, kind: Kind::One, fk: Some("product_id"), link: false, id: true },
            many("options", OptionValue),
            ];
            R
        }
        ProductOption => {
            const R: &[Rel] = &[many("values", OptionValue)];
            R
        }
        ShippingOption => {
            const R: &[Rel] = &[
            Rel { name: "service_zone", target: ServiceZone, kind: Kind::One, fk: None, link: false, id: true },
            Rel { name: "type", target: SoType, kind: Kind::One, fk: None, link: false, id: true },
            Rel { name: "provider", target: SoProvider, kind: Kind::One, fk: None, link: false, id: true },
            Rel { name: "shipping_profile", target: ShippingProfile, kind: Kind::One, fk: None, link: false, id: true },
            many("rules", SoRule),
            Rel { name: "prices", target: Price, kind: Kind::Many, fk: None, link: false, id: true },
            ];
            R
        }
        ServiceZone => {
            const R: &[Rel] = &[
            Rel { name: "fulfillment_set", target: FulfillmentSet, kind: Kind::One, fk: None, link: false, id: true },
            many("geo_zones", GeoZone),
            ];
            R
        }
        FulfillmentSet => {
            const R: &[Rel] = &[Rel { name: "location", target: StockLocation, kind: Kind::One, fk: None, link: false, id: true }];
            R
        }
        StockLocation => {
            const R: &[Rel] = &[one("address", LocAddress, "address_id")];
            R
        }
        Price => {
            const R: &[Rel] = &[many("price_rules", PriceRule), one("price_list", PriceList, "price_list_id")];
            R
        }
        _ => &[],
    }
}

fn rel_of(e: Ent, name: &str) -> Option<Rel> {
    rels(e).iter().find(|r| r.name == name).copied()
}

/// Umí Rust vyrobit tenhle výběr? Neznámý vztah = ne (požadavek pak vyřídí Medusa).
pub fn supported(e: Ent, sel: &Sel) -> bool {
    for (k, child) in &sel.children {
        if DISALLOWED.contains(&k.as_str()) {
            return false;
        }
        match rel_of(e, k) {
            Some(r) => {
                if !supported(r.target, child) {
                    return false;
                }
            }
            None => {
                // Skalár — ale nesmí mít vnořený výběr.
                if !child.children.is_empty() || child.all {
                    // `metadata.*`, `*items.metadata` — JSON sloupec, ne vztah: projde jako celek.
                    if !(k == "metadata" || k == "data" || k == "thumbnail" || k == "calculated_price") {
                        return false;
                    }
                }
            }
        }
    }
    true
}

/// Výběr pro `GET` / odpovědi mutací: výchozí pole + `fields`.
pub fn selection(fields: Option<&str>) -> Sel {
    let mut sel = fields::parse(fields, DEFAULTS);
    strip_disallowed(&mut sel);
    sel
}

/// `DisallowedFieldFilter`: pole, jehož cesta obsahuje `orders`/`carts`/`order`/`cart`,
/// Medusa tiše zahodí (bezpečnostní hranice Store API).
fn strip_disallowed(sel: &mut Sel) {
    sel.children.retain(|k, _| !DISALLOWED.contains(&k.as_str()));
    for c in sel.children.values_mut() {
        strip_disallowed(c);
    }
}

/// Má košík počítat součty? Jen když je vyžádaný součet košíku.
pub fn wants_totals(sel: &Sel) -> bool {
    totals::CART_TOTAL_FIELDS.iter().any(|f| sel.children.contains_key(*f))
}

/// Vykreslí entitu podle výběru. `obj` nese skaláry i (načtené) vztahy pod jejich jmény.
/// Vykreslí jednu entitu podle výběru (volby dopravy).
pub fn render_entity(e: Ent, obj: &Obj, sel: &Sel) -> Value {
    let mut anc = Vec::new();
    render(e, obj, sel, &mut anc)
}

fn render(e: Ent, obj: &Obj, sel: &Sel, ancestors: &mut Vec<Ent>) -> Value {
    let mut out = Map::new();
    let rs = rels(e);
    for (k, v) in obj {
        if rs.iter().any(|r| r.name == k) {
            continue;
        }
        if sel.all || sel.children.contains_key(k) {
            out.insert(k.clone(), v.clone());
        }
    }
    ancestors.push(e);
    for r in rs {
        let child = sel.children.get(r.name);
        match child {
            Some(c) if c.all || !c.children.is_empty() => {
                if let Some(fk) = r.fk {
                    let fk_val = obj.get(fk).cloned().unwrap_or(Value::Null);
                    if r.link || r.id {
                        out.insert(fk.to_string(), fk_val);
                    }
                }
                let val = obj.get(r.name);
                match (r.kind, val) {
                    (Kind::One, Some(Value::Object(o))) => {
                        let mut v = render(r.target, o, c, ancestors);
                        if r.link || r.id {
                            add_id(&mut v, o);
                        }
                        out.insert(r.name.to_string(), v);
                    }
                    (Kind::One, _) => {
                        if !r.link {
                            out.insert(r.name.to_string(), Value::Null);
                        }
                    }
                    (Kind::Many, Some(Value::Array(items))) => {
                        let arr = items
                            .iter()
                            .map(|it| match it {
                                Value::Object(o) => {
                                    let mut v = render(r.target, o, c, ancestors);
                                    if r.link || r.id {
                                        add_id(&mut v, o);
                                    }
                                    v
                                }
                                other => other.clone(),
                            })
                            .collect();
                        out.insert(r.name.to_string(), Value::Array(arr));
                    }
                    (Kind::Many, _) => {
                        out.insert(r.name.to_string(), Value::Array(vec![]));
                    }
                }
            }
            Some(_) => {}
            None if sel.all => {
                // `*entita`: nenačtený vztah „k jednomu" s klíčem u sebe → odkaz; cyklus vynechat.
                if let (Kind::One, Some(fk)) = (r.kind, r.fk) {
                    if !r.link && !ancestors.contains(&r.target) {
                        let v = match obj.get(fk).and_then(Value::as_str) {
                            Some(id) => serde_json::json!({ "id": id }),
                            None => Value::Null,
                        };
                        out.insert(r.name.to_string(), v);
                    }
                }
            }
            None => {}
        }
    }
    ancestors.pop();
    // Doprava v košíku má `id` vždy (změřeno: `shipping_methods.amount` → `{ amount, id }`).
    if e == Ent::Method {
        if let Some(id) = obj.get("id") {
            out.entry("id").or_insert_with(|| id.clone());
        }
    }
    // Prázdný cizí klíč adresy MikroORM nevypíše.
    if e == Ent::Cart {
        for k in ["shipping_address_id", "billing_address_id"] {
            if out.get(k).is_some_and(Value::is_null) {
                out.remove(k);
            }
        }
    }
    Value::Object(out)
}

fn add_id(v: &mut Value, src: &Obj) {
    if let (Value::Object(m), Some(id)) = (v, src.get("id")) {
        m.entry("id").or_insert_with(|| id.clone());
    }
}

// ── načtení odkazů podle výběru ─────────────────────────────────────────────────

async fn fetch(pool: &PgPool, sql: &str, ids: &[String]) -> Result<Vec<Obj>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    Ok(sqlx::query(sql).bind(ids).fetch_all(pool).await?.iter().map(row_json).collect())
}

fn by_id(rows: Vec<Obj>) -> HashMap<String, Obj> {
    rows.into_iter().filter_map(|r| s(&r, "id").map(|id| (id.to_string(), r.clone()))).collect()
}

fn group(rows: Vec<Obj>, key: &str) -> HashMap<String, Vec<Obj>> {
    let mut m: HashMap<String, Vec<Obj>> = HashMap::new();
    for mut r in rows {
        let Some(k) = s(&r, key).map(str::to_string) else { continue };
        if key.starts_with("__") {
            r.remove(key);
        }
        m.entry(k).or_default().push(r);
    }
    m
}

fn uniq(ids: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.filter(|i| seen.insert(i.clone())).collect()
}

/// Výrobky s vyžádanými vztahy.
pub async fn load_products(pool: &PgPool, ids: &[String], sel: &Sel) -> Result<HashMap<String, Obj>, sqlx::Error> {
    let mut products = by_id(fetch(pool, "select * from product where id = any($1) and deleted_at is null", ids).await?);
    let pids: Vec<String> = products.keys().cloned().collect();
    if let Some(c) = sel.children.get("type").filter(|c| c.all || !c.children.is_empty()) {
        let _ = c;
        let tids = uniq(products.values().filter_map(|p| s(p, "type_id").map(str::to_string)));
        let types = by_id(fetch(pool, "select * from product_type where id = any($1) and deleted_at is null", &tids).await?);
        for p in products.values_mut() {
            let t = s(p, "type_id").and_then(|t| types.get(t)).cloned().map(Value::Object).unwrap_or(Value::Null);
            p.insert("type".into(), t);
        }
    }
    if sel.children.get("collection").is_some_and(|c| c.all || !c.children.is_empty()) {
        let cids = uniq(products.values().filter_map(|p| s(p, "collection_id").map(str::to_string)));
        let cols = by_id(fetch(pool, "select * from product_collection where id = any($1) and deleted_at is null", &cids).await?);
        for p in products.values_mut() {
            let t = s(p, "collection_id").and_then(|t| cols.get(t)).cloned().map(Value::Object).unwrap_or(Value::Null);
            p.insert("collection".into(), t);
        }
    }
    let m2m = [
        (
            "categories",
            "select c.*, pc.product_id as __pid from product_category_product pc join product_category c on c.id = pc.product_category_id and c.deleted_at is null where pc.product_id = any($1)",
        ),
        (
            "tags",
            "select t.*, pt.product_id as __pid from product_tags pt join product_tag t on t.id = pt.product_tag_id and t.deleted_at is null where pt.product_id = any($1)",
        ),
        ("variants", "select v.*, v.product_id as __pid from product_variant v where v.product_id = any($1) and v.deleted_at is null"),
        ("options", "select o.*, o.product_id as __pid from product_option o where o.product_id = any($1) and o.deleted_at is null"),
        ("images", "select i.*, i.product_id as __pid from image i where i.product_id = any($1) and i.deleted_at is null"),
    ];
    for (name, sql) in m2m {
        if !sel.children.get(name).is_some_and(|c| c.all || !c.children.is_empty()) {
            continue;
        }
        let mut grouped = group(fetch(pool, sql, &pids).await?, "__pid");
        if name == "options" {
            let child = sel.children.get("options").cloned().unwrap_or_default();
            if child.children.get("values").is_some() {
                let oids: Vec<String> = grouped.values().flatten().filter_map(|o| s(o, "id").map(str::to_string)).collect();
                let vals = group(
                    fetch(pool, "select v.*, v.option_id as __oid from product_option_value v where v.option_id = any($1) and v.deleted_at is null", &oids)
                        .await?,
                    "__oid",
                );
                for list in grouped.values_mut() {
                    for o in list.iter_mut() {
                        let v = s(o, "id").and_then(|id| vals.get(id)).cloned().unwrap_or_default();
                        o.insert("values".into(), Value::Array(v.into_iter().map(Value::Object).collect()));
                    }
                }
            }
        }
        for (pid, p) in products.iter_mut() {
            let list = grouped.remove(pid).unwrap_or_default();
            p.insert(name.into(), Value::Array(list.into_iter().map(Value::Object).collect()));
        }
    }
    Ok(products)
}

/// Varianty s vyžádanými vztahy.
pub async fn load_variants(pool: &PgPool, ids: &[String], sel: &Sel) -> Result<HashMap<String, Obj>, sqlx::Error> {
    let mut variants = by_id(fetch(pool, "select * from product_variant where id = any($1) and deleted_at is null", ids).await?);
    if let Some(c) = sel.children.get("product").filter(|c| c.all || !c.children.is_empty()) {
        let pids = uniq(variants.values().filter_map(|v| s(v, "product_id").map(str::to_string)));
        let products = load_products(pool, &pids, c).await?;
        for v in variants.values_mut() {
            let p = s(v, "product_id").and_then(|p| products.get(p)).cloned().map(Value::Object).unwrap_or(Value::Null);
            v.insert("product".into(), p);
        }
    }
    if sel.children.get("options").is_some_and(|c| c.all || !c.children.is_empty()) {
        let vids: Vec<String> = variants.keys().cloned().collect();
        let mut grouped = group(
            fetch(
                pool,
                "select ov.*, pvo.variant_id as __vid from product_variant_option pvo join product_option_value ov on ov.id = pvo.option_value_id and ov.deleted_at is null where pvo.variant_id = any($1)",
                &vids,
            )
            .await?,
            "__vid",
        );
        for (vid, v) in variants.iter_mut() {
            let list = grouped.remove(vid).unwrap_or_default();
            v.insert("options".into(), Value::Array(list.into_iter().map(Value::Object).collect()));
        }
    }
    Ok(variants)
}

/// Akce v košíku (odkaz `cart_promotion`) s vyžádanými vztahy.
pub async fn load_promotions(pool: &PgPool, cart_id: &str, sel: &Sel) -> Result<Vec<Obj>, sqlx::Error> {
    let mut promos: Vec<Obj> = sqlx::query(
        "select p.* from cart_promotion l join promotion p on p.id = l.promotion_id and p.deleted_at is null \
         where l.cart_id = $1 and l.deleted_at is null",
    )
    .bind(cart_id)
    .fetch_all(pool)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let ids: Vec<String> = promos.iter().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    if let Some(c) = sel.children.get("application_method").filter(|c| c.all || !c.children.is_empty()) {
        let _ = c;
        let methods = group(
            fetch(pool, "select * from promotion_application_method where promotion_id = any($1) and deleted_at is null", &ids).await?,
            "promotion_id",
        );
        for p in promos.iter_mut() {
            let m = s(p, "id").and_then(|id| methods.get(id)).and_then(|l| l.first()).cloned();
            let m = m.map(|mut m| {
                // bigNumber sloupec: číslo z `raw_value`.
                if let Some(v) = m.get("raw_value").cloned().filter(|v| !v.is_null()) {
                    m.insert("value".into(), super::bn::Bn::from_json(&v).json());
                }
                m
            });
            p.insert("application_method".into(), m.map(Value::Object).unwrap_or(Value::Null));
        }
    }
    if sel.children.get("campaign").is_some_and(|c| c.all || !c.children.is_empty()) {
        let cids = uniq(promos.iter().filter_map(|p| s(p, "campaign_id").map(str::to_string)));
        let camps = by_id(fetch(pool, "select * from promotion_campaign where id = any($1) and deleted_at is null", &cids).await?);
        for p in promos.iter_mut() {
            let c = s(p, "campaign_id").and_then(|id| camps.get(id)).cloned().map(Value::Object).unwrap_or(Value::Null);
            p.insert("campaign".into(), c);
        }
    }
    Ok(promos)
}

/// Sestaví celý strom košíku pro výběr (načte jen vyžádané odkazy) a vykreslí ho.
pub async fn render_cart(pool: &PgPool, g: &CartGraph, sel: &Sel) -> Result<Value, sqlx::Error> {
    let mut g = g.clone();
    if wants_totals(sel) {
        totals::decorate(&mut g, false);
    }
    let mut cart = g.cart.clone();

    // Položky + výrobky a varianty.
    if let Some(isel) = sel.children.get("items") {
        let prod_sel = isel.children.get("product").filter(|c| c.all || !c.children.is_empty());
        let var_sel = isel.children.get("variant").filter(|c| c.all || !c.children.is_empty());
        let products = match prod_sel {
            Some(ps) => {
                let ids = uniq(g.items.iter().filter_map(|l| l.str("product_id").map(str::to_string)));
                load_products(pool, &ids, ps).await?
            }
            None => HashMap::new(),
        };
        let variants = match var_sel {
            Some(vs) => {
                let ids = uniq(g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)));
                load_variants(pool, &ids, vs).await?
            }
            None => HashMap::new(),
        };
        let items: Vec<Value> = g
            .items
            .iter()
            .map(|l| {
                let mut o = l.row.clone();
                o.insert("adjustments".into(), Value::Array(l.adjustments.iter().cloned().map(Value::Object).collect()));
                o.insert("tax_lines".into(), Value::Array(l.tax_lines.iter().cloned().map(Value::Object).collect()));
                if let Some(p) = l.str("product_id").and_then(|p| products.get(p)) {
                    o.insert("product".into(), Value::Object(p.clone()));
                }
                if let Some(v) = l.str("variant_id").and_then(|v| variants.get(v)) {
                    o.insert("variant".into(), Value::Object(v.clone()));
                }
                Value::Object(o)
            })
            .collect();
        cart.insert("items".into(), Value::Array(items));
    }
    if sel.children.contains_key("shipping_methods") {
        let opt_sel = sel.children.get("shipping_methods").and_then(|m| m.children.get("shipping_option")).cloned();
        let options = match opt_sel {
            Some(_) => {
                let ids = uniq(g.methods.iter().filter_map(|l| l.str("shipping_option_id").map(str::to_string)));
                by_id(fetch(pool, "select * from shipping_option where id = any($1) and deleted_at is null", &ids).await?)
            }
            None => HashMap::new(),
        };
        let methods: Vec<Value> = g
            .methods
            .iter()
            .map(|l| {
                let mut o = l.row.clone();
                o.insert("adjustments".into(), Value::Array(l.adjustments.iter().cloned().map(Value::Object).collect()));
                o.insert("tax_lines".into(), Value::Array(l.tax_lines.iter().cloned().map(Value::Object).collect()));
                if let Some(so) = l.str("shipping_option_id").and_then(|id| options.get(id)) {
                    o.insert("shipping_option".into(), Value::Object(so.clone()));
                }
                Value::Object(o)
            })
            .collect();
        cart.insert("shipping_methods".into(), Value::Array(methods));
    }
    cart.insert("shipping_address".into(), g.shipping_address.clone().map(Value::Object).unwrap_or(Value::Null));
    cart.insert("billing_address".into(), g.billing_address.clone().map(Value::Object).unwrap_or(Value::Null));
    cart.insert("credit_lines".into(), Value::Array(g.credit_lines.iter().cloned().map(Value::Object).collect()));

    if let Some(rsel) = sel.children.get("region").filter(|c| c.all || !c.children.is_empty()) {
        if let Some(rid) = g.str("region_id") {
            let region = sqlx::query("select * from region where id = $1 and deleted_at is null").bind(rid).fetch_optional(pool).await?;
            if let Some(r) = region {
                let mut r = row_json(&r);
                if rsel.children.contains_key("countries") {
                    let rows = sqlx::query("select * from region_country where region_id = $1 and deleted_at is null")
                        .bind(rid)
                        .fetch_all(pool)
                        .await?;
                    r.insert("countries".into(), Value::Array(rows.iter().map(|x| Value::Object(row_json(x))).collect()));
                }
                if rsel.children.contains_key("payment_providers") {
                    let rows = sqlx::query(
                        "select pp.* from region_payment_provider l join payment_provider pp on pp.id = l.payment_provider_id \
                         where l.region_id = $1 and l.deleted_at is null and pp.deleted_at is null",
                    )
                    .bind(rid)
                    .fetch_all(pool)
                    .await?;
                    r.insert("payment_providers".into(), Value::Array(rows.iter().map(|x| Value::Object(row_json(x))).collect()));
                }
                cart.insert("region".into(), Value::Object(r));
            }
        }
    }
    if let Some(csel) = sel.children.get("customer").filter(|c| c.all || !c.children.is_empty()) {
        if let Some(cid) = g.str("customer_id") {
            let row = sqlx::query("select * from customer where id = $1 and deleted_at is null").bind(cid).fetch_optional(pool).await?;
            if let Some(r) = row {
                let mut c = row_json(&r);
                if csel.children.contains_key("groups") {
                    let rows = sqlx::query(
                        "select g.* from customer_group_customer l join customer_group g on g.id = l.customer_group_id and g.deleted_at is null \
                         where l.customer_id = $1 and l.deleted_at is null",
                    )
                    .bind(cid)
                    .fetch_all(pool)
                    .await?;
                    c.insert("groups".into(), Value::Array(rows.iter().map(|x| Value::Object(row_json(x))).collect()));
                }
                if csel.children.contains_key("addresses") {
                    let rows = sqlx::query("select * from customer_address where customer_id = $1 and deleted_at is null")
                        .bind(cid)
                        .fetch_all(pool)
                        .await?;
                    c.insert("addresses".into(), Value::Array(rows.iter().map(|x| Value::Object(row_json(x))).collect()));
                }
                cart.insert("customer".into(), Value::Object(c));
            }
        }
    }
    if let Some(psel) = sel.children.get("promotions").filter(|c| c.all || !c.children.is_empty()) {
        let promos = load_promotions(pool, g.id(), psel).await?;
        cart.insert("promotions".into(), Value::Array(promos.into_iter().map(Value::Object).collect()));
    }
    if let Some(pcsel) = sel.children.get("payment_collection").filter(|c| c.all || !c.children.is_empty()) {
        let row = sqlx::query(
            "select pc.* from cart_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id and pc.deleted_at is null \
             where l.cart_id = $1 and l.deleted_at is null limit 1",
        )
        .bind(g.id())
        .fetch_optional(pool)
        .await?;
        if let Some(r) = row {
            let mut pc = money_columns(row_json(&r));
            let pc_id = s(&pc, "id").unwrap_or("").to_string();
            if pcsel.children.contains_key("payment_sessions") {
                let rows = sqlx::query("select * from payment_session where payment_collection_id = $1 and deleted_at is null")
                    .bind(&pc_id)
                    .fetch_all(pool)
                    .await?;
                // Vztah `payment` relace (null, dokud relace nemá platbu) — jako `*payment_sessions` v Meduse.
                let mut list = Vec::new();
                for x in &rows {
                    let mut m = money_columns(row_json(x));
                    let p = sqlx::query("select * from payment where payment_session_id = $1 and deleted_at is null")
                        .bind(s(&m, "id").unwrap_or(""))
                        .fetch_optional(pool)
                        .await?;
                    m.insert("payment".into(), p.map(|p| Value::Object(row_json(&p))).unwrap_or(Value::Null));
                    list.push(Value::Object(m));
                }
                pc.insert("payment_sessions".into(), Value::Array(list));
            }
            if pcsel.children.contains_key("payment_providers") {
                let rows = sqlx::query(
                    "select pp.* from payment_collection_payment_providers l join payment_provider pp on pp.id = l.payment_provider_id \
                     where l.payment_collection_id = $1",
                )
                .bind(&pc_id)
                .fetch_all(pool)
                .await?;
                pc.insert("payment_providers".into(), Value::Array(rows.iter().map(|x| Value::Object(row_json(x))).collect()));
            }
            cart.insert("payment_collection".into(), Value::Object(pc));
        }
    }
    let mut anc = Vec::new();
    Ok(render(Ent::Cart, &cart, sel, &mut anc))
}

/// Sloupce `bigNumber()` (vedle nich `raw_*`) jako čísla z přesné hodnoty.
fn money_columns(mut row: Obj) -> Obj {
    let keys: Vec<String> = row.keys().filter_map(|k| k.strip_prefix("raw_").map(str::to_string)).collect();
    for k in keys {
        if let Some(raw) = row.get(&format!("raw_{k}")).cloned().filter(|v| !v.is_null()) {
            row.insert(k, super::bn::Bn::from_json(&raw).json());
        }
    }
    row
}
