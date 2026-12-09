//! Obecné čtení entit jako `query.graph` Medusy (remote joiner nad moduly):
//! entita = tabulka + vztahy, `fields` = strom výběru (`fields::Sel`), vztahy se
//! načítají dávkou po úrovních a JSON se skládá ve tvaru serializace Medusy.
//!
//! Pravidla tvaru (ověřená srovnáním, viz `tools/admin-check.mjs`):
//! - vztah uvnitř modulu „k jednomu“ (`BelongsTo`), který se nenačítal: `{id}`,
//!   s prázdným cizím klíčem `null` — kromě vztahu na typ, který je výš v cestě (cyklus),
//! - kolekce, které se nenačítaly, chybí,
//! - odkazy mezi moduly (`Link`, `Ref`) se objeví jen vyžádané,
//! - nakonec `fields::project` ořízne skaláry podle výběru.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};
use sqlx::PgPool;

use crate::{
    db::row_json,
    error::ApiResult,
    fields::Sel,
};

pub type Row = Map<String, Value>;

pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

#[derive(Clone, Copy, Debug)]
pub enum Kind {
    /// Cizí klíč na tomto řádku (`fk`) → cíl (`pk`). Uvnitř modulu: nenačtený = `{id}`.
    BelongsTo { fk: &'static str },
    /// Cíl má cizí klíč `fk` na tento řádek (1:n).
    HasMany { fk: &'static str },
    /// Jako `HasMany`, ale k jednomu (1:1 z druhé strany).
    HasOne { fk: &'static str },
    /// m:n uvnitř modulu přes spojovací tabulku (`own` = tento, `other` = cíl).
    Pivot { table: &'static str, own: &'static str, other: &'static str },
    /// Odkaz mezi moduly (tabulka linku); `list` = pole, jinak jeden.
    Link { table: &'static str, own: &'static str, other: &'static str, list: bool },
    /// Alias pole přes link (`shipping_option.prices` = `price_set_link.price_set.prices`):
    /// tabulka linku → cíle, které mají `fk` = druhý konec linku (vždy pole).
    LinkVia { table: &'static str, own: &'static str, other: &'static str, fk: &'static str },
    /// Odkaz mezi moduly jen přes sloupec (`fk` → `pk` cíle), bez `{id}` náhrady.
    Ref { fk: &'static str, list: bool },
    /// Odkaz mezi moduly obráceně: cíl má sloupec `fk` s naším klíčem.
    RefMany { fk: &'static str },
    /// `variant.prices` v adminu: `price_set.prices` přemapované (`remapVariantResponse`).
    VariantPrices,
    /// `variant.images`: obecné obrázky výrobku + obrázky přiřazené variantě.
    VariantImages,
}

#[derive(Debug)]
pub struct Rel {
    pub name: &'static str,
    pub target: &'static str,
    pub kind: Kind,
}

#[derive(Debug)]
pub struct Entity {
    pub name: &'static str,
    pub table: &'static str,
    pub pk: &'static str,
    /// Má sloupec `deleted_at` (měkké mazání).
    pub soft: bool,
    pub rels: &'static [Rel],
    /// Sloupce pro `q` (`.searchable()` v modelu Medusy); netextové se přetypují na text.
    pub q: &'static [&'static str],
}


macro_rules! rel {
    ($name:literal, $target:literal, $kind:expr) => {
        Rel { name: $name, target: $target, kind: $kind }
    };
}

use Kind::*;

/// Registr entit (jen co admin čte). Tabulky a sloupce = schéma Medusy 2.18.
pub static ENTITIES: &[Entity] = &[
    Entity { name: "user", table: "user", pk: "id", soft: true, rels: &[], q: &["first_name", "last_name", "email"] },
    Entity { name: "invite", table: "invite", pk: "id", soft: true, rels: &[], q: &["email"] },
    Entity {
        name: "api_key",
        table: "api_key",
        pk: "id",
        soft: true,
        rels: &[rel!("sales_channels", "sales_channel", Link { table: "publishable_api_key_sales_channel", own: "publishable_key_id", other: "sales_channel_id", list: true })],
        q: &["redacted", "title"],
    },
    Entity {
        name: "sales_channel",
        table: "sales_channel",
        pk: "id",
        soft: true,
        rels: &[
            rel!("stock_locations", "stock_location", Link { table: "sales_channel_stock_location", own: "sales_channel_id", other: "stock_location_id", list: true }),
            rel!("publishable_api_keys", "api_key", Link { table: "publishable_api_key_sales_channel", own: "sales_channel_id", other: "publishable_key_id", list: true }),
        ],
        q: &["name", "description"],
    },
    Entity {
        name: "region",
        table: "region",
        pk: "id",
        soft: true,
        rels: &[
            rel!("countries", "country", HasMany { fk: "region_id" }),
            rel!("payment_providers", "payment_provider", Link { table: "region_payment_provider", own: "region_id", other: "payment_provider_id", list: true }),
        ],
        q: &["name", "currency_code"],
    },
    Entity { name: "country", table: "region_country", pk: "iso_2", soft: true, rels: &[rel!("region", "region", BelongsTo { fk: "region_id" })], q: &["name"] },
    Entity { name: "payment_provider", table: "payment_provider", pk: "id", soft: true, rels: &[], q: &[] },
    Entity { name: "fulfillment_provider", table: "fulfillment_provider", pk: "id", soft: true, rels: &[], q: &[] },
    Entity { name: "tax_provider", table: "tax_provider", pk: "id", soft: true, rels: &[], q: &[] },
    Entity {
        name: "stock_location",
        table: "stock_location",
        pk: "id",
        soft: true,
        rels: &[
            rel!("address", "stock_location_address", BelongsTo { fk: "address_id" }),
            rel!("sales_channels", "sales_channel", Link { table: "sales_channel_stock_location", own: "stock_location_id", other: "sales_channel_id", list: true }),
            rel!("fulfillment_sets", "fulfillment_set", Link { table: "location_fulfillment_set", own: "stock_location_id", other: "fulfillment_set_id", list: true }),
            rel!("fulfillment_providers", "fulfillment_provider", Link { table: "location_fulfillment_provider", own: "stock_location_id", other: "fulfillment_provider_id", list: true }),
        ],
        q: &["name"],
    },
    Entity { name: "stock_location_address", table: "stock_location_address", pk: "id", soft: true, rels: &[], q: &[] },
    Entity {
        name: "fulfillment_set",
        table: "fulfillment_set",
        pk: "id",
        soft: true,
        rels: &[rel!("service_zones", "service_zone", HasMany { fk: "fulfillment_set_id" })],
        q: &[],
    },
    Entity {
        name: "service_zone",
        table: "service_zone",
        pk: "id",
        soft: true,
        rels: &[
            rel!("fulfillment_set", "fulfillment_set", BelongsTo { fk: "fulfillment_set_id" }),
            rel!("geo_zones", "geo_zone", HasMany { fk: "service_zone_id" }),
            rel!("shipping_options", "shipping_option", HasMany { fk: "service_zone_id" }),
        ],
        q: &[],
    },
    Entity { name: "geo_zone", table: "geo_zone", pk: "id", soft: true, rels: &[rel!("service_zone", "service_zone", BelongsTo { fk: "service_zone_id" })], q: &[] },
    Entity {
        name: "shipping_option",
        table: "shipping_option",
        pk: "id",
        soft: true,
        rels: &[
            rel!("service_zone", "service_zone", BelongsTo { fk: "service_zone_id" }),
            rel!("shipping_profile", "shipping_profile", BelongsTo { fk: "shipping_profile_id" }),
            rel!("provider", "fulfillment_provider", BelongsTo { fk: "provider_id" }),
            rel!("type", "shipping_option_type", BelongsTo { fk: "shipping_option_type_id" }),
            rel!("rules", "shipping_option_rule", HasMany { fk: "shipping_option_id" }),
            rel!("price_set", "price_set", Link { table: "shipping_option_price_set", own: "shipping_option_id", other: "price_set_id", list: false }),
            rel!("prices", "price", LinkVia { table: "shipping_option_price_set", own: "shipping_option_id", other: "price_set_id", fk: "price_set_id" }),
        ],
        q: &["name"],
    },
    Entity { name: "shipping_option_type", table: "shipping_option_type", pk: "id", soft: true, rels: &[], q: &[] },
    Entity {
        name: "shipping_option_rule",
        table: "shipping_option_rule",
        pk: "id",
        soft: true,
        rels: &[rel!("shipping_option", "shipping_option", BelongsTo { fk: "shipping_option_id" })],
        q: &[],
    },
    Entity { name: "shipping_profile", table: "shipping_profile", pk: "id", soft: true, rels: &[], q: &["name"] },
    Entity { name: "product_tag", table: "product_tag", pk: "id", soft: true, rels: &[], q: &["value"] },
    Entity { name: "product_type", table: "product_type", pk: "id", soft: true, rels: &[], q: &["value"] },
    Entity {
        name: "product_collection",
        table: "product_collection",
        pk: "id",
        soft: true,
        rels: &[rel!("products", "product", HasMany { fk: "collection_id" })],
        q: &["title"],
    },
    Entity {
        name: "product_category",
        table: "product_category",
        pk: "id",
        soft: true,
        rels: &[
            rel!("parent_category", "product_category", BelongsTo { fk: "parent_category_id" }),
            rel!("category_children", "product_category", HasMany { fk: "parent_category_id" }),
            rel!("products", "product", Pivot { table: "product_category_product", own: "product_category_id", other: "product_id" }),
        ],
        q: &["name", "description", "handle"],
    },
    Entity {
        name: "product",
        table: "product",
        pk: "id",
        soft: true,
        rels: &[
            rel!("type", "product_type", BelongsTo { fk: "type_id" }),
            rel!("collection", "product_collection", BelongsTo { fk: "collection_id" }),
            rel!("variants", "product_variant", HasMany { fk: "product_id" }),
            rel!("images", "product_image", HasMany { fk: "product_id" }),
            // Možnosti jsou v 2.18 sdílené (`product_product_option`); hodnoty se filtrují
            // na povolené pro výrobek (`filterOptionValues`), viz `load_rel`.
            rel!("options", "product_option", Pivot { table: "product_product_option", own: "product_id", other: "product_option_id" }),
            rel!("tags", "product_tag", Pivot { table: "product_tags", own: "product_id", other: "product_tag_id" }),
            rel!("categories", "product_category", Pivot { table: "product_category_product", own: "product_id", other: "product_category_id" }),
            rel!("sales_channels", "sales_channel", Link { table: "product_sales_channel", own: "product_id", other: "sales_channel_id", list: true }),
            rel!("shipping_profile", "shipping_profile", Link { table: "product_shipping_profile", own: "product_id", other: "shipping_profile_id", list: false }),
        ],
        q: &["title", "subtitle", "description"],
    },
    Entity {
        name: "product_variant",
        table: "product_variant",
        pk: "id",
        soft: true,
        rels: &[
            rel!("product", "product", BelongsTo { fk: "product_id" }),
            rel!("options", "product_option_value", Pivot { table: "product_variant_option", own: "variant_id", other: "option_value_id" }),
            // Obrázky varianty = obecné obrázky výrobku + přiřazené variantě (`getVariantImages`).
            rel!("images", "product_image", VariantImages),
            rel!("price_set", "price_set", Link { table: "product_variant_price_set", own: "variant_id", other: "price_set_id", list: false }),
            rel!("inventory_items", "product_variant_inventory_item", RefMany { fk: "variant_id" }),
            rel!("prices", "price", VariantPrices),
        ],
        q: &["title", "sku", "barcode", "ean", "upc"],
    },
    // Záznam linku výrobek–sklad: Medusa ho vrací i s `inventory` (položka skladu).
    Entity {
        name: "product_variant_inventory_item",
        table: "product_variant_inventory_item",
        pk: "id",
        soft: true,
        rels: &[
            rel!("inventory", "inventory_item", Ref { fk: "inventory_item_id", list: false }),
            rel!("variant", "product_variant", Ref { fk: "variant_id", list: false }),
        ],
        q: &[],
    },
    Entity {
        name: "product_option",
        table: "product_option",
        pk: "id",
        soft: true,
        rels: &[rel!("values", "product_option_value", HasMany { fk: "option_id" })],
        q: &["title"],
    },
    Entity {
        name: "product_option_value",
        table: "product_option_value",
        pk: "id",
        soft: true,
        rels: &[rel!("option", "product_option", BelongsTo { fk: "option_id" })],
        q: &["value"],
    },
    Entity {
        name: "product_image",
        table: "image",
        pk: "id",
        soft: true,
        rels: &[
            rel!("product", "product", BelongsTo { fk: "product_id" }),
            rel!("variants", "product_variant", Pivot { table: "product_variant_product_image", own: "image_id", other: "variant_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "price_set",
        table: "price_set",
        pk: "id",
        soft: true,
        rels: &[
            rel!("prices", "price", HasMany { fk: "price_set_id" }),
            rel!("variant", "product_variant", Link { table: "product_variant_price_set", own: "price_set_id", other: "variant_id", list: false }),
        ],
        q: &[],
    },
    Entity {
        name: "price",
        table: "price",
        pk: "id",
        soft: true,
        rels: &[
            // Medusa vrací s načteným `price_set` i `price_set_id` (jako odkaz).
            rel!("price_set", "price_set", Ref { fk: "price_set_id", list: false }),
            rel!("price_list", "price_list", BelongsTo { fk: "price_list_id" }),
            rel!("price_rules", "price_rule", HasMany { fk: "price_id" }),
        ],
        q: &[],
    },
    Entity { name: "price_rule", table: "price_rule", pk: "id", soft: true, rels: &[rel!("price", "price", BelongsTo { fk: "price_id" })], q: &[] },
    Entity {
        name: "price_list",
        table: "price_list",
        pk: "id",
        soft: true,
        rels: &[
            rel!("prices", "price", HasMany { fk: "price_list_id" }),
            rel!("price_list_rules", "price_list_rule", HasMany { fk: "price_list_id" }),
        ],
        q: &["title", "description"],
    },
    Entity {
        name: "price_list_rule",
        table: "price_list_rule",
        pk: "id",
        soft: true,
        rels: &[rel!("price_list", "price_list", BelongsTo { fk: "price_list_id" })],
        q: &[],
    },
    Entity { name: "price_preference", table: "price_preference", pk: "id", soft: true, rels: &[], q: &[] },
    Entity {
        name: "customer_group",
        table: "customer_group",
        pk: "id",
        soft: true,
        rels: &[rel!("customers", "customer", Pivot { table: "customer_group_customer", own: "customer_group_id", other: "customer_id" })],
        q: &["name"],
    },
    Entity {
        name: "customer",
        table: "customer",
        pk: "id",
        soft: true,
        rels: &[
            rel!("addresses", "customer_address", HasMany { fk: "customer_id" }),
            rel!("groups", "customer_group", Pivot { table: "customer_group_customer", own: "customer_id", other: "customer_group_id" }),
        ],
        q: &["company_name", "first_name", "last_name", "email", "phone"],
    },
    Entity {
        name: "customer_address",
        table: "customer_address",
        pk: "id",
        soft: true,
        rels: &[rel!("customer", "customer", BelongsTo { fk: "customer_id" })],
        q: &["address_name", "company", "first_name", "last_name", "city", "province", "postal_code"],
    },
    Entity {
        name: "inventory_item",
        table: "inventory_item",
        pk: "id",
        soft: true,
        rels: &[
            rel!("location_levels", "inventory_level", HasMany { fk: "inventory_item_id" }),
            rel!("reservation_items", "reservation_item", HasMany { fk: "inventory_item_id" }),
            rel!("variants", "product_variant", Link { table: "product_variant_inventory_item", own: "inventory_item_id", other: "variant_id", list: true }),
        ],
        q: &["sku", "hs_code", "mid_code", "description", "title"],
    },
    Entity {
        name: "inventory_level",
        table: "inventory_level",
        pk: "id",
        soft: true,
        rels: &[
            rel!("inventory_item", "inventory_item", BelongsTo { fk: "inventory_item_id" }),
            rel!("stock_locations", "stock_location", Ref { fk: "location_id", list: true }),
        ],
        q: &[],
    },
    Entity {
        name: "reservation_item",
        table: "reservation_item",
        pk: "id",
        soft: true,
        rels: &[rel!("inventory_item", "inventory_item", BelongsTo { fk: "inventory_item_id" })],
        q: &["description"],
    },
    Entity {
        name: "promotion",
        table: "promotion",
        pk: "id",
        soft: true,
        rels: &[
            // Kampaň vrací Medusa i s `campaign_id` a `campaign.id` (jako odkaz), ne jako `{id}`.
            rel!("campaign", "campaign", Ref { fk: "campaign_id", list: false }),
            rel!("application_method", "application_method", HasOne { fk: "promotion_id" }),
            rel!("rules", "promotion_rule", Pivot { table: "promotion_promotion_rule", own: "promotion_id", other: "promotion_rule_id" }),
        ],
        q: &["code"],
    },
    Entity {
        name: "application_method",
        table: "promotion_application_method",
        pk: "id",
        soft: true,
        rels: &[
            rel!("promotion", "promotion", BelongsTo { fk: "promotion_id" }),
            rel!("target_rules", "promotion_rule", Pivot { table: "application_method_target_rules", own: "application_method_id", other: "promotion_rule_id" }),
            rel!("buy_rules", "promotion_rule", Pivot { table: "application_method_buy_rules", own: "application_method_id", other: "promotion_rule_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "promotion_rule",
        table: "promotion_rule",
        pk: "id",
        soft: true,
        rels: &[rel!("values", "promotion_rule_value", HasMany { fk: "promotion_rule_id" })],
        q: &[],
    },
    Entity {
        name: "promotion_rule_value",
        table: "promotion_rule_value",
        pk: "id",
        soft: true,
        rels: &[rel!("promotion_rule", "promotion_rule", BelongsTo { fk: "promotion_rule_id" })],
        q: &[],
    },
    Entity {
        name: "campaign",
        table: "promotion_campaign",
        pk: "id",
        soft: true,
        rels: &[
            rel!("budget", "campaign_budget", HasOne { fk: "campaign_id" }),
            rel!("promotions", "promotion", HasMany { fk: "campaign_id" }),
        ],
        q: &["name", "description"],
    },
    Entity {
        name: "campaign_budget",
        table: "promotion_campaign_budget",
        pk: "id",
        soft: true,
        rels: &[rel!("campaign", "campaign", BelongsTo { fk: "campaign_id" })],
        q: &[],
    },
    Entity { name: "return_reason", table: "return_reason", pk: "id", soft: true, rels: &[
        rel!("parent_return_reason", "return_reason", BelongsTo { fk: "parent_return_reason_id" }),
        rel!("return_reason_children", "return_reason", HasMany { fk: "parent_return_reason_id" }),
    ], q: &["value", "label"] },
    Entity { name: "refund_reason", table: "refund_reason", pk: "id", soft: true, rels: &[], q: &["label", "code", "description"] },
    Entity { name: "currency", table: "currency", pk: "code", soft: true, rels: &[], q: &["code", "name"] },
    Entity {
        name: "store",
        table: "store",
        pk: "id",
        soft: true,
        rels: &[rel!("supported_currencies", "store_currency", HasMany { fk: "store_id" })],
        q: &["name"],
    },
    Entity {
        name: "store_currency",
        table: "store_currency",
        pk: "id",
        soft: true,
        rels: &[
            rel!("store", "store", BelongsTo { fk: "store_id" }),
            rel!("currency", "currency", Ref { fk: "currency_code", list: false }),
        ],
        q: &["currency_code"],
    },
    Entity {
        name: "tax_region",
        table: "tax_region",
        pk: "id",
        soft: true,
        rels: &[
            rel!("parent", "tax_region", BelongsTo { fk: "parent_id" }),
            rel!("children", "tax_region", HasMany { fk: "parent_id" }),
            rel!("tax_rates", "tax_rate", HasMany { fk: "tax_region_id" }),
        ],
        q: &["country_code", "province_code"],
    },
    Entity {
        name: "tax_rate",
        table: "tax_rate",
        pk: "id",
        soft: true,
        rels: &[
            rel!("tax_region", "tax_region", BelongsTo { fk: "tax_region_id" }),
            rel!("rules", "tax_rate_rule", HasMany { fk: "tax_rate_id" }),
        ],
        q: &["code", "name"],
    },
    Entity { name: "tax_rate_rule", table: "tax_rate_rule", pk: "id", soft: true, rels: &[rel!("tax_rate", "tax_rate", BelongsTo { fk: "tax_rate_id" })], q: &[] },
    // ── objednávky (admin díl 2): jen odkazy mezi moduly; položky, dopravu, souhrn a
    // adresy skládá modul objednávek (`store::orders::model::load_module`) ─────────────
    Entity {
        name: "order",
        table: "order",
        pk: "id",
        soft: true,
        rels: &[
            rel!("customer", "customer", Ref { fk: "customer_id", list: false }),
            rel!("sales_channel", "sales_channel", Ref { fk: "sales_channel_id", list: false }),
            rel!("region", "region", Ref { fk: "region_id", list: false }),
            rel!("promotions", "promotion", Link { table: "order_promotion", own: "order_id", other: "promotion_id", list: true }),
            rel!("payment_collections", "payment_collection", Link { table: "order_payment_collection", own: "order_id", other: "payment_collection_id", list: true }),
            rel!("fulfillments", "fulfillment", Link { table: "order_fulfillment", own: "order_id", other: "fulfillment_id", list: true }),
        ],
        q: &[],
    },
    Entity {
        name: "order_line_item",
        table: "order_line_item",
        pk: "id",
        soft: true,
        rels: &[
            rel!("variant", "product_variant", Ref { fk: "variant_id", list: false }),
            rel!("product", "product", Ref { fk: "product_id", list: false }),
        ],
        q: &[],
    },
    Entity {
        name: "payment_collection",
        table: "payment_collection",
        pk: "id",
        soft: true,
        rels: &[
            rel!("payments", "payment", HasMany { fk: "payment_collection_id" }),
            rel!("payment_sessions", "payment_session", HasMany { fk: "payment_collection_id" }),
            rel!("payment_providers", "payment_provider", Pivot { table: "payment_collection_payment_providers", own: "payment_collection_id", other: "payment_provider_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "payment",
        table: "payment",
        pk: "id",
        soft: true,
        rels: &[
            rel!("payment_collection", "payment_collection", BelongsTo { fk: "payment_collection_id" }),
            rel!("payment_session", "payment_session", BelongsTo { fk: "payment_session_id" }),
            rel!("refunds", "refund", HasMany { fk: "payment_id" }),
            rel!("captures", "capture", HasMany { fk: "payment_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "payment_session",
        table: "payment_session",
        pk: "id",
        soft: true,
        rels: &[
            rel!("payment_collection", "payment_collection", BelongsTo { fk: "payment_collection_id" }),
            rel!("payment", "payment", HasOne { fk: "payment_session_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "refund",
        table: "refund",
        pk: "id",
        soft: true,
        rels: &[
            rel!("payment", "payment", BelongsTo { fk: "payment_id" }),
            rel!("refund_reason", "refund_reason", BelongsTo { fk: "refund_reason_id" }),
        ],
        q: &[],
    },
    Entity { name: "capture", table: "capture", pk: "id", soft: true, rels: &[rel!("payment", "payment", BelongsTo { fk: "payment_id" })], q: &[] },
    Entity {
        name: "fulfillment",
        table: "fulfillment",
        pk: "id",
        soft: true,
        rels: &[
            rel!("provider", "fulfillment_provider", BelongsTo { fk: "provider_id" }),
            rel!("shipping_option", "shipping_option", BelongsTo { fk: "shipping_option_id" }),
            rel!("delivery_address", "fulfillment_address", BelongsTo { fk: "delivery_address_id" }),
            rel!("items", "fulfillment_item", HasMany { fk: "fulfillment_id" }),
            rel!("labels", "fulfillment_label", HasMany { fk: "fulfillment_id" }),
        ],
        q: &[],
    },
    Entity { name: "fulfillment_item", table: "fulfillment_item", pk: "id", soft: true, rels: &[rel!("fulfillment", "fulfillment", BelongsTo { fk: "fulfillment_id" })], q: &[] },
    Entity { name: "fulfillment_label", table: "fulfillment_label", pk: "id", soft: true, rels: &[rel!("fulfillment", "fulfillment", BelongsTo { fk: "fulfillment_id" })], q: &[] },
    // Vlastní modul projektu `product-review` (odkaz na výrobek jen přes `product_id`).
    Entity { name: "review", table: "review", pk: "id", soft: true, rels: &[rel!("product", "product", Ref { fk: "product_id", list: false })], q: &[] },
    Entity { name: "fulfillment_address", table: "fulfillment_address", pk: "id", soft: true, rels: &[], q: &[] },
    // Změny objednávky, vratky, reklamace a výměny (modul objednávek).
    Entity {
        name: "order_change",
        table: "order_change",
        pk: "id",
        soft: true,
        rels: &[
            rel!("order", "order", BelongsTo { fk: "order_id" }),
            rel!("actions", "order_change_action", HasMany { fk: "order_change_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "order_change_action",
        table: "order_change_action",
        pk: "id",
        soft: true,
        rels: &[rel!("order_change", "order_change", BelongsTo { fk: "order_change_id" })],
        q: &[],
    },
    Entity {
        name: "return",
        table: "return",
        pk: "id",
        soft: true,
        rels: &[
            rel!("order", "order", BelongsTo { fk: "order_id" }),
            rel!("exchange", "order_exchange", BelongsTo { fk: "exchange_id" }),
            rel!("claim", "order_claim", BelongsTo { fk: "claim_id" }),
            rel!("items", "return_item", HasMany { fk: "return_id" }),
            rel!("transactions", "order_transaction", HasMany { fk: "return_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "return_item",
        table: "return_item",
        pk: "id",
        soft: true,
        rels: &[
            rel!("reason", "return_reason", BelongsTo { fk: "reason_id" }),
            rel!("return", "return", BelongsTo { fk: "return_id" }),
            rel!("item", "order_line_item", BelongsTo { fk: "item_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "order_claim",
        table: "order_claim",
        pk: "id",
        soft: true,
        rels: &[
            rel!("order", "order", BelongsTo { fk: "order_id" }),
            rel!("return", "return", BelongsTo { fk: "return_id" }),
            rel!("additional_items", "order_claim_item", HasMany { fk: "claim_id" }),
            rel!("claim_items", "order_claim_item", HasMany { fk: "claim_id" }),
            rel!("transactions", "order_transaction", HasMany { fk: "claim_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "order_claim_item",
        table: "order_claim_item",
        pk: "id",
        soft: true,
        rels: &[
            rel!("claim", "order_claim", BelongsTo { fk: "claim_id" }),
            rel!("item", "order_line_item", BelongsTo { fk: "item_id" }),
            rel!("images", "order_claim_item_image", HasMany { fk: "claim_item_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "order_claim_item_image",
        table: "order_claim_item_image",
        pk: "id",
        soft: true,
        rels: &[rel!("claim_item", "order_claim_item", BelongsTo { fk: "claim_item_id" })],
        q: &[],
    },
    Entity {
        name: "order_exchange",
        table: "order_exchange",
        pk: "id",
        soft: true,
        rels: &[
            rel!("order", "order", BelongsTo { fk: "order_id" }),
            rel!("return", "return", BelongsTo { fk: "return_id" }),
            rel!("additional_items", "order_exchange_item", HasMany { fk: "exchange_id" }),
            rel!("transactions", "order_transaction", HasMany { fk: "exchange_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "order_exchange_item",
        table: "order_exchange_item",
        pk: "id",
        soft: true,
        rels: &[
            rel!("exchange", "order_exchange", BelongsTo { fk: "exchange_id" }),
            rel!("item", "order_line_item", BelongsTo { fk: "item_id" }),
        ],
        q: &[],
    },
    Entity {
        name: "order_transaction",
        table: "order_transaction",
        pk: "id",
        soft: true,
        rels: &[
            rel!("order", "order", BelongsTo { fk: "order_id" }),
            rel!("return", "return", BelongsTo { fk: "return_id" }),
            rel!("exchange", "order_exchange", BelongsTo { fk: "exchange_id" }),
            rel!("claim", "order_claim", BelongsTo { fk: "claim_id" }),
        ],
        q: &[],
    },
    Entity { name: "notification", table: "notification", pk: "id", soft: false, rels: &[], q: &["to", "from", "resource_id"] },
    Entity { name: "layout_configuration", table: "layout_configuration", pk: "id", soft: true, rels: &[], q: &["zone"] },
    Entity { name: "workflow_execution", table: "workflow_execution", pk: "id", soft: true, rels: &[], q: &[] },
    // Sady (modul `bundled-product` projektu) a jejich odkazy na výrobky / provedení.
    Entity {
        name: "bundle",
        table: "bundle",
        pk: "id",
        soft: true,
        rels: &[
            rel!("items", "bundle_item", HasMany { fk: "bundle_id" }),
            rel!("product", "product", Link { table: "bundledproduct_bundle_product_product", own: "bundle_id", other: "product_id", list: false }),
        ],
        q: &[],
    },
    Entity {
        name: "bundle_item",
        table: "bundle_item",
        pk: "id",
        soft: true,
        rels: &[
            rel!("bundle", "bundle", BelongsTo { fk: "bundle_id" }),
            rel!("product", "product", Link { table: "bundledproduct_bundle_item_product_product", own: "bundle_item_id", other: "product_id", list: false }),
            rel!("product_variant", "product_variant", Link { table: "bundledproduct_bundle_item_product_product_variant", own: "bundle_item_id", other: "product_variant_id", list: false }),
        ],
        q: &[],
    },
];

pub fn entity(name: &str) -> &'static Entity {
    ENTITIES.iter().find(|e| e.name == name).unwrap_or_else(|| panic!("neznámá entita {name}"))
}

/// Úprava výběru jako v remote joineru: u odkazů mezi moduly (`Link`, `Ref`, `RefMany`)
/// je vždy klíč cíle (podle něj se spojuje) a u `Ref` i cizí klíč na řádku.
pub fn normalize(ent: &'static Entity, sel: &mut Sel) {
    let names: Vec<String> = sel.children.keys().cloned().collect();
    for name in names {
        let Some(rel) = ent.rels.iter().find(|r| r.name == name) else { continue };
        let target = entity(rel.target);
        // Holé jméno vztahu bez polí (`fields=…,collection`): k jednomu jen `{id}`, kolekce nic.
        if sel.children.get(&name).is_some_and(|c| c.children.is_empty() && !c.all) {
            match rel.kind {
                BelongsTo { .. } => {
                    if let Some(c) = sel.children.get_mut(&name) {
                        c.children.entry(target.pk.to_string()).or_default();
                    }
                }
                _ => {
                    sel.children.remove(&name);
                    continue;
                }
            }
        }
        if let Some(child) = sel.children.get_mut(&name) {
            if matches!(rel.kind, VariantPrices) {
                // Tvar ceny je pevný (`remapVariantResponse`), výběr uvnitř neořezává.
                child.all = true;
                continue;
            }
            match rel.kind {
                Link { .. } | LinkVia { .. } | Ref { .. } => {
                    child.children.entry(target.pk.to_string()).or_default();
                }
                // Záznamy linku spojuje joiner podle cizího klíče (`variant_id`), ne podle `id`.
                RefMany { fk } => {
                    child.children.entry(fk.to_string()).or_default();
                }
                _ => {}
            }
            normalize(target, child);
        }
        if let Ref { fk, .. } = rel.kind {
            sel.children.entry(fk.to_string()).or_default();
        }
    }
}

/// Jak se čte: smazané řádky (`with_deleted`).
#[derive(Clone, Copy, Default)]
pub struct Opts {
    pub with_deleted: bool,
}

fn alive(e: &Entity, alias: &str, opts: Opts) -> String {
    if e.soft && !opts.with_deleted {
        format!(" and {alias}.deleted_at is null")
    } else {
        String::new()
    }
}

fn str_vals(rows: &[Row], key: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    rows.iter()
        .filter_map(|r| r.get(key).and_then(Value::as_str).map(String::from))
        .filter(|v| seen.insert(v.clone()))
        .collect()
}

fn q(table: &str) -> String {
    format!("\"{table}\"")
}

async fn fetch(pool: &PgPool, sql: &str, ids: &[String]) -> ApiResult<Vec<Row>> {
    Ok(sqlx::query(sql).bind(ids).fetch_all(pool).await?.iter().map(row_json).collect())
}

/// Seskupí řádky podle (a odebere) pomocný sloupec `__own`.
fn group_own(rows: Vec<Row>) -> HashMap<String, Vec<Row>> {
    let mut out: HashMap<String, Vec<Row>> = HashMap::new();
    for mut r in rows {
        if let Some(Value::String(k)) = r.remove("__own") {
            out.entry(k).or_default().push(r);
        }
    }
    out
}

fn group_by(rows: &[Row], key: &str) -> HashMap<String, Vec<Row>> {
    let mut out: HashMap<String, Vec<Row>> = HashMap::new();
    for r in rows {
        if let Some(k) = r.get(key).and_then(Value::as_str) {
            out.entry(k.to_string()).or_default().push(r.clone());
        }
    }
    out
}

/// Doplní do řádků entity vztahy podle výběru (rekurzivně) a náhrady `{id}`.
/// `path` = typy entit nad touto úrovní (cyklus = vztah vynechat).
pub fn attach<'a>(
    pool: &'a PgPool,
    ent: &'static Entity,
    rows: &'a mut Vec<Row>,
    sel: &'a Sel,
    path: Vec<&'static str>,
    opts: Opts,
) -> BoxFuture<'a, ApiResult<()>> {
    Box::pin(async move {
        if rows.is_empty() {
            return Ok(());
        }
        let mut below = path.clone();
        below.push(ent.name);
        for rel in ent.rels {
            let Some(child) = sel.children.get(rel.name) else {
                // Nenačtený vztah k jednomu uvnitř modulu → `{id}` / `null` (mimo cyklus).
                if let BelongsTo { fk } = rel.kind {
                    if !below.contains(&rel.target) || rel.target == ent.name && !path.contains(&rel.target) {
                        let target = entity(rel.target);
                        for r in rows.iter_mut() {
                            let v = match r.get(fk).and_then(Value::as_str) {
                                Some(id) => {
                                    let mut m = Map::new();
                                    m.insert(target.pk.into(), Value::from(id));
                                    Value::Object(m)
                                }
                                None => Value::Null,
                            };
                            r.entry(rel.name.to_string()).or_insert(v);
                        }
                    }
                }
                continue;
            };
            load_rel(pool, ent, rel, rows, child, below.clone(), opts).await?;
        }
        compute(pool, ent, rows, sel).await?;
        if ent.name == "product" {
            share_loaded_options(rows);
        }
        Ok(())
    })
}

/// MikroORM: možnost načtená u výrobku je v identitní mapě, takže hodnota možnosti
/// u varianty (`variants.options.option`) ji ukáže celou (bez `values` — cyklus), ne `{id}`.
fn share_loaded_options(rows: &mut [Row]) {
    for r in rows.iter_mut() {
        let Some(Value::Array(opts)) = r.get("options") else { continue };
        let full: HashMap<String, Value> = opts
            .iter()
            .filter_map(|o| {
                let mut o = o.as_object()?.clone();
                o.remove("values");
                Some((o.get("id")?.as_str()?.to_string(), Value::Object(o)))
            })
            .collect();
        let Some(Value::Array(variants)) = r.get_mut("variants") else { continue };
        for v in variants.iter_mut() {
            let Some(Value::Array(vals)) = v.get_mut("options") else { continue };
            for val in vals.iter_mut() {
                let Some(m) = val.as_object_mut() else { continue };
                let id = m.get("option").and_then(|o| o.get("id")).and_then(Value::as_str).map(String::from);
                if let Some(o) = id.and_then(|id| full.get(&id)) {
                    m.insert("option".into(), o.clone());
                }
            }
        }
    }
}

async fn load_rel(
    pool: &PgPool,
    ent: &'static Entity,
    rel: &'static Rel,
    rows: &mut [Row],
    child: &Sel,
    below: Vec<&'static str>,
    opts: Opts,
) -> ApiResult<()> {
    let target = entity(rel.target);
    let t = q(target.table);
    match rel.kind {
        VariantPrices => {
            let ids = str_vals(rows, ent.pk);
            let links = fetch(
                pool,
                "select l.variant_id, l.price_set_id from product_variant_price_set l                  join price_set ps on ps.id = l.price_set_id and ps.deleted_at is null                  where l.variant_id = any($1) and l.deleted_at is null",
                &ids,
            )
            .await?;
            let set_ids = str_vals(&links, "price_set_id");
            // Ceny ceníků (`price_list_id`) sem nepatří — ty ukazuje ceník.
            let prices = fetch(pool, "select t.* from price t where t.price_set_id = any($1) and t.price_list_id is null and t.deleted_at is null", &set_ids).await?;
            // Pravidla ceny jen když je výběr chce (jinak `rules: {}` jako Medusa).
            let mut rules: HashMap<String, Map<String, Value>> = HashMap::new();
            if child.wants_relation("price_rules") {
                let price_ids = str_vals(&prices, "id");
                for r in fetch(pool, "select t.* from price_rule t where t.price_id = any($1) and t.deleted_at is null", &price_ids).await? {
                    let (Some(pid), Some(attr)) = (r.get("price_id").and_then(Value::as_str), r.get("attribute").and_then(Value::as_str)) else {
                        continue;
                    };
                    rules.entry(pid.to_string()).or_default().insert(attr.to_string(), r.get("value").cloned().unwrap_or(Value::Null));
                }
            }
            let by_set = group_by(&prices, "price_set_id");
            let set_of: HashMap<String, String> = links
                .iter()
                .filter_map(|l| Some((l.get("variant_id")?.as_str()?.to_string(), l.get("price_set_id")?.as_str()?.to_string())))
                .collect();
            for r in rows.iter_mut() {
                let Some(vid) = r.get(ent.pk).and_then(Value::as_str).map(String::from) else { continue };
                let Some(set) = set_of.get(&vid) else { continue };
                let list: Vec<Value> = by_set
                    .get(set)
                    .map(|ps| {
                        ps.iter()
                            .map(|p| {
                                let g = |k: &str| p.get(k).cloned().unwrap_or(Value::Null);
                                let pid = p.get("id").and_then(Value::as_str).unwrap_or_default();
                                let mut m = Map::new();
                                m.insert("id".into(), g("id"));
                                m.insert("amount".into(), g("amount"));
                                m.insert("currency_code".into(), g("currency_code"));
                                m.insert("min_quantity".into(), g("min_quantity"));
                                m.insert("max_quantity".into(), g("max_quantity"));
                                m.insert("variant_id".into(), Value::from(vid.clone()));
                                m.insert("created_at".into(), g("created_at"));
                                m.insert("updated_at".into(), g("updated_at"));
                                m.insert("rules".into(), Value::Object(rules.get(pid).cloned().unwrap_or_default()));
                                Value::Object(m)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                r.insert("prices".into(), Value::Array(list));
            }
            let _ = (target, t, below, opts);
        }
        VariantImages => {
            let pids = str_vals(rows, "product_id");
            // Pod výrobkem pořadí jeho obrázků (`rank`), samostatně `listProductImages` (podle id).
            let order = if below.contains(&"product") { "t.rank asc, t.id asc" } else { "t.id asc" };
            let mut images = fetch(pool, &format!("select t.* from image t where t.product_id = any($1) and t.deleted_at is null order by {order}"), &pids).await?;
            let image_ids = str_vals(&images, "id");
            let pairs = fetch(pool, "select variant_id, image_id from product_variant_product_image where image_id = any($1) and deleted_at is null", &image_ids).await?;
            attach(pool, target, &mut images, child, below, opts).await?;
            let assigned: HashSet<String> = str_vals(&pairs, "image_id").into_iter().collect();
            let mut specific: HashMap<String, HashSet<String>> = HashMap::new();
            for p in &pairs {
                if let (Some(v), Some(i)) = (p.get("variant_id").and_then(Value::as_str), p.get("image_id").and_then(Value::as_str)) {
                    specific.entry(v.to_string()).or_default().insert(i.to_string());
                }
            }
            let by_product = group_by(&images, "product_id");
            for r in rows.iter_mut() {
                let vid = r.get(ent.pk).and_then(Value::as_str).unwrap_or_default().to_string();
                let own = specific.get(&vid);
                let list: Vec<Value> = r
                    .get("product_id")
                    .and_then(Value::as_str)
                    .and_then(|p| by_product.get(p))
                    .map(|imgs| {
                        let id = |i: &Row| i.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
                        let general = imgs.iter().filter(|i| !assigned.contains(&id(i)));
                        let mine = imgs.iter().filter(|i| assigned.contains(&id(i)) && own.is_some_and(|o| o.contains(&id(i))));
                        general.chain(mine).cloned().map(Value::Object).collect()
                    })
                    .unwrap_or_default();
                r.insert("images".into(), Value::Array(list));
            }
            let _ = t;
        }
        BelongsTo { fk } | Ref { fk, .. } => {
            let keys = str_vals(rows, fk);
            let mut found = if keys.is_empty() {
                Vec::new()
            } else {
                fetch(pool, &format!("select t.* from {t} t where t.{} = any($1){}", target.pk, alive(target, "t", opts)), &keys).await?
            };
            attach(pool, target, &mut found, child, below, opts).await?;
            let by = group_by(&found, target.pk);
            let list = matches!(rel.kind, Ref { list: true, .. });
            for r in rows.iter_mut() {
                let hit = r.get(fk).and_then(Value::as_str).and_then(|k| by.get(k)).cloned();
                let v = match (list, hit) {
                    (true, h) => Value::Array(h.unwrap_or_default().into_iter().map(Value::Object).collect()),
                    (false, Some(mut h)) => Value::Object(h.remove(0)),
                    (false, None) => Value::Null,
                };
                r.insert(rel.name.into(), v);
            }
        }
        HasMany { fk } | HasOne { fk } | RefMany { fk } => {
            let keys = str_vals(rows, ent.pk);
            let mut found = fetch(pool, &format!("select t.* from {t} t where t.{fk} = any($1){}", alive(target, "t", opts)), &keys).await?;
            attach(pool, target, &mut found, child, below, opts).await?;
            let by = group_by(&found, fk);
            let one = matches!(rel.kind, HasOne { .. });
            for r in rows.iter_mut() {
                let hit = r.get(ent.pk).and_then(Value::as_str).and_then(|k| by.get(k)).cloned().unwrap_or_default();
                let v = if one {
                    hit.into_iter().next().map(Value::Object).unwrap_or(Value::Null)
                } else {
                    Value::Array(hit.into_iter().map(Value::Object).collect())
                };
                r.insert(rel.name.into(), v);
            }
        }
        // Odkaz mezi moduly: remote joiner čte nejdřív tabulku odkazu (bez `order by`) a cíle
        // skládá v pořadí jejích řádků — pořadí určuje plán dotazu, proto přesně tvar dotazu
        // Medusy se seznamem literálů (ověřeno v logu Postgresu u `order_payment_collection`).
        Link { table, own, other, list } => {
            let keys = str_vals(rows, ent.pk);
            let sql = format!(
                r#"select "l0"."{own}", "l0"."{other}" from "{table}" as "l0" where "l0"."deleted_at" is null and "l0"."{own}" in ({})"#,
                crate::store::catalog::lit_list(&keys)
            );
            let links: Vec<Row> = if keys.is_empty() { vec![] } else { sqlx::query(&sql).persistent(false).fetch_all(pool).await?.iter().map(row_json).collect() };
            let target_ids = str_vals(&links, other);
            let mut found = fetch(pool, &format!("select t.* from {t} t where t.{} = any($1){}", target.pk, alive(target, "t", opts)), &target_ids).await?;
            attach(pool, target, &mut found, child, below, opts).await?;
            let by_id: HashMap<String, Row> = found.into_iter().filter_map(|r| Some((r.get(target.pk)?.as_str()?.to_string(), r.clone()))).collect();
            let mut by: HashMap<String, Vec<Row>> = HashMap::new();
            for l in &links {
                let (Some(o), Some(x)) = (l.get(own).and_then(Value::as_str), l.get(other).and_then(Value::as_str)) else { continue };
                if let Some(r) = by_id.get(x) {
                    by.entry(o.to_string()).or_default().push(r.clone());
                }
            }
            for r in rows.iter_mut() {
                let hit = r.get(ent.pk).and_then(Value::as_str).and_then(|k| by.get(k)).cloned().unwrap_or_default();
                let v = if list {
                    Value::Array(hit.into_iter().map(Value::Object).collect())
                } else {
                    hit.into_iter().next().map(Value::Object).unwrap_or(Value::Null)
                };
                r.insert(rel.name.into(), v);
            }
        }
        Pivot { table, own, other } | LinkVia { table, own, other, .. } => {
            let keys = str_vals(rows, ent.pk);
            let pivot_alive = if matches!(rel.kind, Link { .. } | LinkVia { .. }) || has_deleted_at(table) { " and p.deleted_at is null" } else { "" };
            let join_col = match rel.kind {
                LinkVia { fk, .. } => fk,
                _ => target.pk,
            };
            let sql = format!(
                "select p.{own} as __own, t.* from {} p join {t} t on t.{} = p.{other} where p.{own} = any($1){pivot_alive}{}",
                q(table),
                join_col,
                alive(target, "t", opts)
            );
            let found = fetch(pool, &sql, &keys).await?;
            let mut grouped = group_own(found);
            // Rekurze přes všechny cílové řádky naráz (pořadí ve skupinách zůstává).
            let mut flat: Vec<Row> = Vec::new();
            let mut index: Vec<(String, usize)> = Vec::new();
            for (k, list) in grouped.iter_mut() {
                for r in list.drain(..) {
                    index.push((k.clone(), flat.len()));
                    flat.push(r);
                }
            }
            attach(pool, target, &mut flat, child, below, opts).await?;
            let mut by: HashMap<String, Vec<Row>> = HashMap::new();
            for (k, i) in index {
                by.entry(k).or_default().push(flat[i].clone());
            }
            if ent.name == "product" && rel.name == "options" && child.wants_relation("values") {
                filter_option_values(pool, &mut by).await?;
            }
            let list = !matches!(rel.kind, Link { list: false, .. });
            for r in rows.iter_mut() {
                let hit = r.get(ent.pk).and_then(Value::as_str).and_then(|k| by.get(k)).cloned().unwrap_or_default();
                let v = if list {
                    Value::Array(hit.into_iter().map(Value::Object).collect())
                } else {
                    hit.into_iter().next().map(Value::Object).unwrap_or(Value::Null)
                };
                r.insert(rel.name.into(), v);
            }
        }
    }
    Ok(())
}

/// `filterOptionValues`: u výrobku jen hodnoty možností, které má povolené
/// (`product_product_option_value`). `by` = id výrobku → jeho možnosti.
async fn filter_option_values(pool: &PgPool, by: &mut HashMap<String, Vec<Row>>) -> ApiResult<()> {
    let pids: Vec<String> = by.keys().cloned().collect();
    let pairs = fetch(
        pool,
        "select ppo.product_id, ppov.product_option_value_id from product_product_option_value ppov \
         join product_product_option ppo on ppo.id = ppov.product_product_option_id and ppo.deleted_at is null \
         where ppo.product_id = any($1) and ppov.deleted_at is null",
        &pids,
    )
    .await?;
    let mut allowed: HashMap<String, HashSet<String>> = HashMap::new();
    for p in &pairs {
        if let (Some(pid), Some(v)) = (p.get("product_id").and_then(Value::as_str), p.get("product_option_value_id").and_then(Value::as_str)) {
            allowed.entry(pid.to_string()).or_default().insert(v.to_string());
        }
    }
    for (pid, options) in by.iter_mut() {
        let ok = allowed.get(pid);
        for o in options.iter_mut() {
            if let Some(Value::Array(vals)) = o.get_mut("values") {
                vals.retain(|v| v.get("id").and_then(Value::as_str).is_some_and(|id| ok.is_some_and(|a| a.contains(id))));
            }
        }
    }
    Ok(())
}

/// Spojovací tabulky bez `deleted_at` (m:n uvnitř modulů).
fn has_deleted_at(table: &str) -> bool {
    !matches!(
        table,
        "product_category_product" | "product_tags" | "product_variant_option" | "promotion_promotion_rule"
            | "application_method_target_rules" | "application_method_buy_rules" | "payment_collection_payment_providers"
    )
}

/// Vypočtená pole (Medusa je dopočítává v modulu nebo v remote joineru).
async fn compute(_pool: &PgPool, ent: &Entity, rows: &mut [Row], sel: &Sel) -> ApiResult<()> {
    // Vztah `hasOne` s cizím klíčem na tomto řádku: prázdný klíč MikroORM vůbec nevypíše.
    let hidden_if_null: &[&str] = match ent.name {
        "return" => &["claim_id", "exchange_id"],
        "order_claim" | "order_exchange" => &["return_id"],
        // Sloupec bez vlastnosti v modelu (pozůstatek starší verze).
        "order_line_item" => &["totals_id"],
        _ => &[],
    };
    for r in rows.iter_mut() {
        for k in hidden_if_null {
            if r.get(*k).is_some_and(|v| v.is_null() || *k == "totals_id") {
                r.remove(*k);
            }
        }
    }
    match ent.name {
        // BigNumber (`amount` z `raw_amount`, hodnota bez koncových nul) jako u objednávky.
        "payment_collection" | "payment" | "payment_session" | "refund" | "capture" | "fulfillment_item" | "return" | "return_item" | "order_claim"
        | "order_claim_item" | "order_exchange" | "order_exchange_item" | "order_transaction" | "order_change_action" => {
            for r in rows.iter_mut() {
                crate::store::orders::totals::normalize_raw(r);
            }
        }
        // Součty přes úrovně skladu (modul inventory: `reserved_quantity`, `stocked_quantity`).
        // Vzorce Medusy jsou „lazy“: spočtou se jen vyjmenované, u `*inventory` jsou `null`.
        "inventory_item" if !sel.children.contains_key("reserved_quantity") && !sel.children.contains_key("stocked_quantity") => {
            for r in rows.iter_mut() {
                r.insert("stocked_quantity".into(), Value::Null);
                r.insert("reserved_quantity".into(), Value::Null);
            }
        }
        "inventory_item" => {
            let ids = str_vals(rows, "id");
            let sums = sqlx::query_as::<_, (String, Option<f64>, Option<f64>)>(
                "select inventory_item_id, sum(stocked_quantity)::float8, sum(reserved_quantity)::float8 from inventory_level \
                 where inventory_item_id = any($1) and deleted_at is null group by inventory_item_id",
            )
            .bind(&ids)
            .fetch_all(_pool)
            .await?;
            let by: HashMap<String, (f64, f64)> = sums.into_iter().map(|(i, s, r)| (i, (s.unwrap_or(0.0), r.unwrap_or(0.0)))).collect();
            for r in rows.iter_mut() {
                let (s, res) = r.get("id").and_then(Value::as_str).and_then(|i| by.get(i)).copied().unwrap_or((0.0, 0.0));
                r.insert("stocked_quantity".into(), crate::db::num_json(s));
                r.insert("reserved_quantity".into(), crate::db::num_json(res));
            }
        }
        "inventory_level" => {
            for r in rows.iter_mut() {
                let n = |k: &str| r.get(k).and_then(Value::as_f64).unwrap_or(0.0);
                let avail = n("stocked_quantity") - n("reserved_quantity");
                r.insert("available_quantity".into(), crate::db::num_json(avail));
            }
        }
        _ => {}
    }
    Ok(())
}

