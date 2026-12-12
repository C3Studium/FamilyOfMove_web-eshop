//! Admin API (`/admin/*`) — díl 1: přihlášení správce a čtení, které admin UI volá.
//!
//! - přihlášení: `authenticate("user", ["session", "bearer", "api-key"])` jako Medusa
//!   (`auth::context::ADMIN`); tajný klíč (Basic) ověřuje zatím Medusa,
//! - seznamy a detaily: obecně přes `graph` (jako `query.graph` / `refetchEntities`)
//!   s konfigurací routy (`Cfg`: výchozí pole, výchozí limit, filtry, hláška „nenalezeno“),
//! - dotazy jako Medusa (`query.rs`: `$and`/`$or`, operátory, řazení přes vztahy, chyby),
//!
//! Pokrytí (co admin opravdu volá): `docs/admin-pokryti.md`, ověření: `tools/admin-check.mjs`.

pub mod audit;
mod catalog;
pub mod export;
mod custom;
mod pricing;
pub mod graph;
pub mod query;
pub mod merchant_orders;
pub mod merchant_settings;
mod operations;
pub mod orders;
mod project;
mod special;
pub mod wb;
pub mod wb_orders;
pub mod mto_read;
pub mod courses;
pub(crate) mod native;
mod ops;
mod promo_rules;
mod line_items;
mod order_reads;
mod reads7;
mod misc;
mod ops7;
pub(crate) mod jsort;
pub(crate) mod workbench;
pub(crate) mod write;

use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
};

use axum::{
    extract::{Request, State},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Map, Value};
use tokio::sync::RwLock;

use self::{
    graph::{Opts, Row},
    query::{boolean, date, sub, text, FilterDef, QueryError, Ty, Q, Q_IGNORED},
};
use crate::{
    auth::context::{self, ADMIN},
    db::row_json,
    error::{ApiError, ApiResult},
    fields::{self, Sel},
    store::catalog::query_pairs,
    AppState,
};

/// Jak routa odpoví na neexistující id.
#[derive(Clone, Copy)]
pub enum NotFound {
    /// 404 s hláškou (`{id}` se nahradí).
    Msg(&'static str),
    /// Medusa vrátí `200 {}` (klíč s `undefined`).
    Empty,
}

/// Konfigurace jedné čtecí routy (seznam + detail).
pub struct Cfg {
    pub entity: &'static str,
    pub plural: &'static str,
    pub single: &'static str,
    pub defaults: &'static [&'static str],
    /// Detail má jiné výchozí pole (např. `return-reasons`).
    pub retrieve_defaults: Option<&'static [&'static str]>,
    /// Výchozí `limit` (zod výchozí hodnota validátoru routy).
    pub limit: i64,
    pub filters: &'static [FilterDef],
    pub not_found: NotFound,
}

const DATES: [FilterDef; 3] = [date("created_at"), date("updated_at"), date("deleted_at")];

macro_rules! filters {
    ($($f:expr),* $(,)?) => { &[$($f),*] };
}

pub static API_KEYS: Cfg = Cfg {
    entity: "api_key",
    plural: "api_keys",
    single: "api_key",
    defaults: &[
        "id", "title", "token", "redacted", "type", "last_used_at", "updated_at", "created_at", "created_by", "revoked_at", "revoked_by",
        "sales_channels.id", "sales_channels.name",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![Q, text("id"), text("title"), text("token"), text("type"), DATES[0], DATES[1], DATES[2], date("revoked_at")],
    not_found: NotFound::Msg("API Key with id: {id} was not found"),
};

pub static SALES_CHANNELS: Cfg = Cfg {
    entity: "sales_channel",
    plural: "sales_channels",
    single: "sales_channel",
    defaults: &["id", "name", "description", "is_disabled", "created_at", "updated_at", "deleted_at", "metadata"],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![
        Q, text("id"), text("name"), text("description"), boolean("is_disabled"), DATES[0], DATES[1], DATES[2],
        sub("location_id", "{a}.id in (select l.sales_channel_id from sales_channel_stock_location l where l.deleted_at is null and l.stock_location_id = any($X))"),
        sub("publishable_key_id", "{a}.id in (select l.sales_channel_id from publishable_api_key_sales_channel l where l.deleted_at is null and l.publishable_key_id = any($X))"),
    ],
    not_found: NotFound::Msg("Sales channel with id: {id} not found"),
};

pub static REGIONS: Cfg = Cfg {
    entity: "region",
    plural: "regions",
    single: "region",
    defaults: &["id", "name", "currency_code", "created_at", "updated_at", "deleted_at", "automatic_taxes", "metadata", "*countries"],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![Q, text("id"), text("currency_code"), text("name"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Msg("Region with id: {id} not found"),
};

pub static STOCK_LOCATIONS: Cfg = Cfg {
    entity: "stock_location",
    plural: "stock_locations",
    single: "stock_location",
    defaults: &[
        "id", "name", "metadata", "created_at", "updated_at", "address.id", "address.address_1", "address.address_2", "address.city",
        "address.country_code", "address.phone", "address.province", "address.postal_code", "address.metadata",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![
        Q, text("id"), text("name"), text("address_id"), DATES[0], DATES[1], DATES[2],
        sub("sales_channel_id", "{a}.id in (select l.stock_location_id from sales_channel_stock_location l where l.deleted_at is null and l.sales_channel_id = any($X))"),
    ],
    not_found: NotFound::Msg("Stock location with id: {id} was not found"),
};

pub static PRODUCT_TAGS: Cfg = Cfg {
    entity: "product_tag",
    plural: "product_tags",
    single: "product_tag",
    defaults: &["id", "value", "external_id", "created_at", "updated_at", "metadata"],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![Q, text("id"), text("value"), text("external_id"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

pub static PRODUCT_TYPES: Cfg = Cfg {
    entity: "product_type",
    plural: "product_types",
    single: "product_type",
    defaults: &["id", "value", "external_id", "created_at", "updated_at", "metadata"],
    retrieve_defaults: None,
    limit: 10,
    filters: filters![Q, text("id"), text("value"), text("external_id"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

pub static COLLECTIONS: Cfg = Cfg {
    entity: "product_collection",
    plural: "collections",
    single: "collection",
    defaults: &["id", "title", "handle", "external_id", "created_at", "updated_at", "metadata"],
    retrieve_defaults: None,
    limit: 10,
    filters: filters![Q, text("id"), text("title"), text("handle"), text("external_id"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

pub static CUSTOMER_GROUPS: Cfg = Cfg {
    entity: "customer_group",
    plural: "customer_groups",
    single: "customer_group",
    defaults: &["id", "name", "created_by", "created_at", "updated_at", "deleted_at", "metadata"],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![
        Q, text("id"), text("name"), text("created_by"), DATES[0], DATES[1], DATES[2],
        sub("customers", "{a}.id in (select l.customer_group_id from customer_group_customer l where l.deleted_at is null and l.customer_id = any($X))"),
    ],
    not_found: NotFound::Msg("Customer group with id: {id} not found"),
};

pub static CUSTOMERS: Cfg = Cfg {
    entity: "customer",
    plural: "customers",
    single: "customer",
    defaults: &[
        "id", "company_name", "first_name", "last_name", "email", "phone", "metadata", "has_account", "created_by", "created_at", "updated_at",
        "deleted_at",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![
        Q, text("id"), text("email"), text("company_name"), text("first_name"), text("last_name"), boolean("has_account"), text("created_by"),
        DATES[0], DATES[1], DATES[2],
        sub("groups", "{a}.id in (select l.customer_id from customer_group_customer l where l.deleted_at is null and l.customer_group_id = any($X))"),
    ],
    not_found: NotFound::Msg("Customer with id: {id} not found"),
};

pub static INVENTORY_ITEMS: Cfg = Cfg {
    entity: "inventory_item",
    plural: "inventory_items",
    single: "inventory_item",
    defaults: &[
        "id", "sku", "title", "description", "thumbnail", "origin_country", "hs_code", "requires_shipping", "mid_code", "material", "weight",
        "length", "height", "width", "metadata", "reserved_quantity", "stocked_quantity", "created_at", "updated_at", "*location_levels",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![
        Q, text("id"), text("sku"), text("origin_country"), text("mid_code"), text("hs_code"), text("material"), boolean("requires_shipping"),
        query::col("weight", Ty::Num), query::col("length", Ty::Num), query::col("height", Ty::Num), query::col("width", Ty::Num),
        sub("location_levels", "{a}.id in (select l.inventory_item_id from inventory_level l where l.deleted_at is null and l.location_id = any($X))"),
    ],
    not_found: NotFound::Msg("Inventory item with id: {id} was not found"),
};

pub static RETURN_REASONS: Cfg = Cfg {
    entity: "return_reason",
    plural: "return_reasons",
    single: "return_reason",
    defaults: &["id", "value", "label", "parent_return_reason_id", "description", "created_at", "updated_at", "deleted_at"],
    retrieve_defaults: Some(&[
        "id", "value", "label", "parent_return_reason_id", "description", "created_at", "updated_at", "deleted_at", "parent_return_reason.*",
        "return_reason_children.*",
    ]),
    limit: 20,
    filters: filters![Q, text("id"), text("value"), text("label"), text("description"), text("parent_return_reason_id"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Msg("Return reason with id: {id} was not found"),
};

pub static TAX_REGIONS: Cfg = Cfg {
    entity: "tax_region",
    plural: "tax_regions",
    single: "tax_region",
    defaults: &[
        "id", "country_code", "province_code", "parent_id", "provider_id", "created_by", "created_at", "updated_at", "deleted_at", "metadata",
        "*children", "*children.tax_rates", "*children.tax_rates.rules", "*parent", "*tax_rates", "*tax_rates.rules",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![Q, text("id"), text("country_code"), text("province_code"), text("parent_id"), text("created_by"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

pub static TAX_RATES: Cfg = Cfg {
    entity: "tax_rate",
    plural: "tax_rates",
    single: "tax_rate",
    defaults: &[
        "id", "name", "code", "rate", "tax_region_id", "is_default", "is_combinable", "created_by", "created_at", "updated_at", "deleted_at",
        "metadata", "*tax_region", "*rules",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![Q, text("tax_region_id"), boolean("is_default"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

pub static SHIPPING_PROFILES: Cfg = Cfg {
    entity: "shipping_profile",
    plural: "shipping_profiles",
    single: "shipping_profile",
    defaults: &["id", "name", "type", "metadata", "created_at", "updated_at"],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![text("id"), Q_IGNORED, text("type"), text("name"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

pub static NOTIFICATIONS: Cfg = Cfg {
    entity: "notification",
    plural: "notifications",
    single: "notification",
    defaults: &["id", "to", "channel", "template", "data", "trigger_type", "resource_id", "resource_type", "receiver_id", "created_at", "updated_at"],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![Q, text("id"), text("channel"), text("to")],
    not_found: NotFound::Empty,
};

pub static REFUND_REASONS: Cfg = Cfg {
    entity: "refund_reason",
    plural: "refund_reasons",
    single: "refund_reason",
    defaults: &["id", "label", "code", "description", "created_at", "updated_at", "deleted_at"],
    retrieve_defaults: None,
    limit: 15,
    filters: filters![text("id"), Q, DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

pub static CURRENCIES: Cfg = Cfg {
    entity: "currency",
    plural: "currencies",
    single: "currency",
    defaults: &["code", "name", "symbol", "symbol_native", "decimal_digits", "rounding"],
    retrieve_defaults: None,
    limit: 200,
    filters: filters![Q, text("code")],
    not_found: NotFound::Msg("Currency with code: {id} was not found"),
};

pub static INVITES: Cfg = Cfg {
    entity: "invite",
    plural: "invites",
    single: "invite",
    defaults: &["id", "email", "accepted", "token", "expires_at", "metadata", "created_at", "updated_at", "deleted_at"],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![Q, text("id"), text("email"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Msg("Invite with id: {id} was not found"),
};

pub static RESERVATIONS: Cfg = Cfg {
    entity: "reservation_item",
    plural: "reservations",
    single: "reservation",
    defaults: &[
        "id", "location_id", "inventory_item_id", "quantity", "line_item_id", "description", "metadata", "created_at", "updated_at",
        "inventory_item.id", "inventory_item.sku", "inventory_item.title", "inventory_item.description", "inventory_item.thumbnail",
        "inventory_item.origin_country", "inventory_item.hs_code", "inventory_item.requires_shipping", "inventory_item.mid_code",
        "inventory_item.material", "inventory_item.weight", "inventory_item.length", "inventory_item.height", "inventory_item.width",
        "inventory_item.metadata", "inventory_item.reserved_quantity", "inventory_item.stocked_quantity", "inventory_item.created_at",
        "inventory_item.updated_at", "inventory_item.*location_levels",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![
        Q, text("location_id"), text("inventory_item_id"), text("line_item_id"), text("created_by"), text("description"),
        query::col("quantity", Ty::Num), DATES[0], DATES[1], DATES[2],
    ],
    not_found: NotFound::Msg("Reservation with id: {id} was not found"),
};

pub static PRICE_PREFERENCES: Cfg = Cfg {
    entity: "price_preference",
    plural: "price_preferences",
    single: "price_preference",
    defaults: &["id", "attribute", "value", "is_tax_inclusive", "created_at", "deleted_at", "updated_at"],
    retrieve_defaults: None,
    limit: 300,
    filters: filters![Q_IGNORED, text("id"), text("attribute"), text("value")],
    not_found: NotFound::Empty,
};

pub static WORKFLOW_EXECUTIONS: Cfg = Cfg {
    entity: "workflow_execution",
    plural: "workflow_executions",
    single: "workflow_execution",
    defaults: &["id", "workflow_id", "transaction_id", "state", "execution", "created_at", "updated_at", "deleted_at"],
    retrieve_defaults: Some(&["id", "workflow_id", "transaction_id", "context", "execution", "state", "created_at", "updated_at", "deleted_at"]),
    limit: 100,
    filters: filters![Q, text("transaction_id"), text("workflow_id"), text("state"), date("created_at")],
    not_found: NotFound::Empty,
};

pub static USERS: Cfg = Cfg {
    entity: "user",
    plural: "users",
    single: "user",
    defaults: &["id", "first_name", "last_name", "email", "avatar_url", "metadata", "created_at", "updated_at", "deleted_at"],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![Q, text("id"), DATES[0], DATES[1], DATES[2], text("email"), text("first_name"), text("last_name")],
    not_found: NotFound::Msg("User with id: {id} was not found"),
};

pub static STORES: Cfg = Cfg {
    entity: "store",
    plural: "stores",
    single: "store",
    defaults: &[
        "id", "name", "*supported_currencies", "*supported_currencies.currency", "default_sales_channel_id", "default_region_id",
        "default_location_id", "metadata", "created_at", "updated_at",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![Q, text("id"), text("name")],
    not_found: NotFound::Empty,
};

pub static CAMPAIGNS: Cfg = Cfg {
    entity: "campaign",
    plural: "campaigns",
    single: "campaign",
    defaults: &["id", "name", "description", "currency", "campaign_identifier", "*budget", "starts_at", "ends_at", "created_at", "updated_at", "deleted_at"],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![
        Q, text("campaign_identifier"),
        sub("budget", "{a}.id in (select b.campaign_id from promotion_campaign_budget b where b.deleted_at is null and b.currency_code = any($X))"),
    ],
    not_found: NotFound::Msg("Campaign with id: {id} was not found"),
};

pub static PROMOTIONS: Cfg = Cfg {
    entity: "promotion",
    plural: "promotions",
    single: "promotion",
    defaults: &[
        "id", "code", "is_automatic", "is_tax_inclusive", "type", "limit", "used", "status", "created_at", "updated_at", "deleted_at",
        "*campaign", "*campaign.budget", "*application_method", "*application_method.buy_rules", "application_method.buy_rules.values.value",
        "*application_method.target_rules", "application_method.target_rules.values.value", "rules.id", "rules.attribute", "rules.operator",
        "rules.values.value",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: filters![
        Q, text("code"), text("id"), text("campaign_id"), DATES[0], DATES[1], DATES[2],
        sub("application_method", "{a}.id in (select m.promotion_id from promotion_application_method m where m.deleted_at is null and m.currency_code = any($X))"),
    ],
    not_found: NotFound::Msg("Promotion with id or code: {id} was not found"),
};

const ORDER_RELATED: [FilterDef; 6] = [text("id"), text("order_id"), text("status"), DATES[0], DATES[1], DATES[2]];

/// Vratky (`entryPoint: "returns"`, modul objednávek).
pub static RETURNS: Cfg = Cfg {
    entity: "return",
    plural: "returns",
    single: "return",
    defaults: &[
        "id", "order_id", "exchange_id", "claim_id", "display_id", "location_id", "order_version", "status", "metadata", "no_notification",
        "refund_amount", "created_by", "created_at", "updated_at", "canceled_at", "requested_at", "received_at",
    ],
    retrieve_defaults: Some(&[
        "id", "order_id", "exchange_id", "claim_id", "display_id", "location_id", "order_version", "status", "metadata", "no_notification",
        "refund_amount", "created_by", "created_at", "updated_at", "canceled_at", "requested_at", "received_at", "items.*", "items.reason.*",
    ]),
    limit: 15,
    filters: &ORDER_RELATED,
    not_found: NotFound::Msg("Return with id: {id} was not found"),
};

/// Reklamace (`order_claims`). Sloupec `status` nemají — Medusa na filtru spadne (500).
pub static CLAIMS: Cfg = Cfg {
    entity: "order_claim",
    plural: "claims",
    single: "claim",
    defaults: &["id", "type", "order_id", "return_id", "display_id", "order_version", "refund_amount", "created_by", "created_at", "updated_at", "canceled_at"],
    retrieve_defaults: None,
    limit: 15,
    filters: &[text("id"), text("order_id"), query::broken("status"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

/// Výměny (`order_exchanges`).
pub static EXCHANGES: Cfg = Cfg {
    entity: "order_exchange",
    plural: "exchanges",
    single: "exchange",
    defaults: &[
        "id", "order_id", "return_id", "display_id", "order_version", "created_by", "created_at", "updated_at", "canceled_at",
    ],
    retrieve_defaults: None,
    limit: 15,
    filters: &[text("id"), text("order_id"), query::broken("status"), DATES[0], DATES[1], DATES[2]],
    not_found: NotFound::Empty,
};

/// Recenze (`/admin/reviews`, `GetAdminReviewsSchema` v `middlewares.ts`).
pub static REVIEWS: Cfg = Cfg {
    entity: "review",
    plural: "reviews",
    single: "review",
    defaults: &[
        "id", "title", "content", "rating", "first_name", "last_name", "product_id", "customer_id", "status", "created_at", "updated_at", "product.*",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: &[text("status"), text("customer_id")],
    not_found: NotFound::Empty,
};

/// `status` je `z.enum` — jiná hodnota je chyba validace.
async fn reviews_list(State(s): State<Arc<AppState>>, req: Request) -> Response {
    const STATUSES: &[&str] = &["čeká na schválení", "schváleno", "zamítnuto", "archivováno"];
    let raw = query_pairs(&req);
    let bad = raw.iter().find(|(k, v)| k.starts_with("status") && (k != "status" || !STATUSES.contains(&v.as_str())));
    if let Some((_, v)) = bad {
        return ApiError::Invalid(format!("Invalid request: Expected: '{}' for field 'status', but got: '{v}'", STATUSES.join(", "))).into_response();
    }
    list(s, &REVIEWS, req).await
}

pub static LAYOUT_CONFIGURATIONS: Cfg = Cfg {
    entity: "layout_configuration",
    plural: "layout_configurations",
    single: "layout_configuration",
    defaults: &["id", "zone", "user_id", "is_system_default", "configuration", "created_at", "updated_at"],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![text("id"), text("zone"), text("user_id"), boolean("is_system_default")],
    not_found: NotFound::Empty,
};

/// Možnosti dopravy (`GET /admin/shipping-options`). Filtry přes pravidla (`is_return`,
/// `admin_only`) Medusa 2.18 nezvládne (500, naměřeno); sklad (`stock_location_id`) = zóny
/// sad expedice napojených na místo.
pub static SHIPPING_OPTIONS: Cfg = Cfg {
    entity: "shipping_option",
    plural: "shipping_options",
    single: "shipping_option",
    defaults: &[
        // MikroORM k načteným vztahům zóny a profilu přidá i jejich cizí klíče.
        "id", "name", "price_type", "data", "provider_id", "metadata", "created_at", "updated_at", "service_zone_id", "shipping_profile_id",
        "*rules", "*type", "*prices",
        "*prices.price_rules", "*service_zone", "*shipping_profile", "*provider",
    ],
    retrieve_defaults: None,
    limit: 20,
    filters: filters![
        Q, text("id"), text("service_zone_id"), text("shipping_profile_id"), text("provider_id"), text("shipping_option_type_id"),
        sub(
            "stock_location_id",
            "{a}.service_zone_id in (select sz.id from service_zone sz join location_fulfillment_set l on l.fulfillment_set_id = sz.fulfillment_set_id and l.deleted_at is null where sz.deleted_at is null and l.stock_location_id = any($X))",
        ),
        query::broken("is_return"), query::broken("admin_only"), DATES[0], DATES[1], DATES[2],
    ],
    not_found: NotFound::Empty,
};

/// Sloupce tabulek (kontrola `order`) — z katalogu, drží se po dobu běhu.
async fn table_columns(state: &AppState, table: &str) -> ApiResult<Vec<String>> {
    static CACHE: OnceLock<RwLock<HashMap<String, Vec<String>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(c) = cache.read().await.get(table) {
        return Ok(c.clone());
    }
    let cols = query::columns(&state.db, table).await?;
    cache.write().await.insert(table.to_string(), cols.clone());
    Ok(cols)
}

/// Čtení seznamu: filtry → řádky kořene → vztahy → oříznutí podle `fields`.
/// `extra` = doplňková podmínka routy (`{a}` = alias, už bez parametrů).
pub async fn list_rows(
    state: &AppState,
    cfg: &Cfg,
    raw: &[(String, String)],
    extra: Option<String>,
) -> Result<(Vec<Value>, i64, i64, i64), QueryError> {
    let lenient: &[&str] = if cfg.entity == "product" { &["*"] } else { &[] };
    let p = query::parse(raw, cfg.filters, lenient)?;
    let ent = graph::entity(cfg.entity);
    // `with_deleted` validátor přijme, ale kromě výrobků ho routy Medusy nepoužijí.
    let with_deleted = cfg.entity == "product" && p.with_deleted;
    let mut w = query::Where::new(ent, "t", with_deleted);
    query::apply(&mut w, ent, "t", &p, cfg.filters)?;
    if let Some(x) = extra {
        w.and(x.replace("{a}", "t"));
    }
    let cols = table_columns(state, ent.table).await.map_err(QueryError::Api)?;
    // Výchozí řazení validátoru (zod `order` s výchozí hodnotou) — jen oznámení.
    let order_param = p.order.as_deref().or(if cfg.entity == "notification" { Some("-created_at") } else { None });
    let order = query::order_sql_ent(order_param, "t", ent, &cols, &format!("t.{} asc", ent.pk))?;
    let limit = p.limit.unwrap_or(cfg.limit);
    let table = format!("\"{}\"", ent.table);
    let count_sql = format!("select count(*) from {table} t where {}", w.sql);
    let count: i64 = {
        let row = w.query(&count_sql).fetch_one(&state.db).await.map_err(|e| QueryError::Api(e.into()))?;
        sqlx::Row::get(&row, 0)
    };
    let sql = format!("select t.* from {table} t where {} order by {order} limit {limit} offset {}", w.sql, p.offset);
    let mut rows: Vec<Row> = w.query(&sql).fetch_all(&state.db).await.map_err(|e| QueryError::Api(e.into()))?.iter().map(row_json).collect();
    let mut sel = fields::parse(p.fields.as_deref(), cfg.defaults);
    graph::normalize(ent, &mut sel);
    // `inventory_quantity` se z výběru vyřadí a dopočítá zvlášť (`wrapVariantsWithTotalInventoryQuantity`).
    sel.children.remove("inventory_quantity");
    graph::attach(&state.db, ent, &mut rows, &sel, Vec::new(), Opts { with_deleted }).await.map_err(QueryError::Api)?;
    let out = rows.into_iter().map(|r| finish(ent, fields::project(&Value::Object(r), &sel))).collect();
    Ok((out, count, p.offset, limit))
}

/// Jeden záznam podle klíče (detail).
pub async fn retrieve_row(state: &AppState, cfg: &Cfg, id: &str, raw: &[(String, String)], extra: &[FilterDef]) -> Result<Option<Value>, QueryError> {
    let p = query::parse(raw, extra, &[])?;
    let ent = graph::entity(cfg.entity);
    // Parametry detailu (jen `ProxyIfTrue` apod.) — podmínka se nepoužije.
    query::apply(&mut query::Where::new(ent, "t", false), ent, "t", &p, extra)?;
    let sel = fields::parse(p.fields.as_deref(), cfg.retrieve_defaults.unwrap_or(cfg.defaults));
    retrieve_sel(state, ent, id, &sel, false).await.map_err(QueryError::Api)
}

/// Poslední úpravy hotového objektu: entita bez sloupce `id` (měna podle `code`),
/// ze které výběr nevzal nic, je v Meduse `null`.
pub fn finish(ent: &graph::Entity, v: Value) -> Value {
    match &v {
        Value::Object(m) if m.is_empty() && ent.pk != "id" => Value::Null,
        _ => v,
    }
}

pub async fn retrieve_sel(state: &AppState, ent: &'static graph::Entity, id: &str, sel: &Sel, with_deleted: bool) -> ApiResult<Option<Value>> {
    let mut sel = sel.clone();
    graph::normalize(ent, &mut sel);
    let sel = &sel;
    let alive = if ent.soft && !with_deleted { " and t.deleted_at is null" } else { "" };
    let sql = format!("select t.* from \"{}\" t where t.{} = $1{alive}", ent.table, ent.pk);
    let mut rows: Vec<Row> = sqlx::query(&sql).bind(id).fetch_all(&state.db).await?.iter().map(row_json).collect();
    graph::attach(&state.db, ent, &mut rows, sel, Vec::new(), Opts { with_deleted }).await?;
    Ok(rows.into_iter().next().map(|r| finish(ent, fields::project(&Value::Object(r), sel))).filter(|v| !v.is_null()))
}

pub async fn list(state: Arc<AppState>, cfg: &'static Cfg, req: Request) -> Response {
    let raw = query_pairs(&req);
    match list_rows(&state, cfg, &raw, None).await {
        Ok((items, count, offset, limit)) => {
            let mut m = Map::new();
            m.insert(cfg.plural.into(), Value::Array(items));
            m.insert("count".into(), Value::from(count));
            m.insert("offset".into(), Value::from(offset));
            m.insert("limit".into(), Value::from(limit));
            Json(Value::Object(m)).into_response()
        }
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => write::unsupported_query().into_response(),
    }
}

/// Filtr, který Rust nepočítá (`proxied` — výrobky, objednávky; tyhle routy ho nemají).
pub fn unsupported() -> Response {
    ApiError::Invalid("Invalid request: unsupported filter".into()).into_response()
}

pub async fn retrieve(state: Arc<AppState>, cfg: &'static Cfg, id: String, req: Request) -> Response {
    let raw = query_pairs(&req);
    match retrieve_row(&state, cfg, &id, &raw, &[]).await {
        Ok(Some(v)) => single(cfg.single, v),
        Ok(None) => not_found(cfg.not_found, &id),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => write::unsupported_query().into_response(),
    }
}

pub fn single(key: &str, v: Value) -> Response {
    let mut m = Map::new();
    m.insert(key.into(), v);
    Json(Value::Object(m)).into_response()
}

pub fn not_found(nf: NotFound, id: &str) -> Response {
    match nf {
        NotFound::Msg(m) => ApiError::NotFound(m.replace("{id}", id)).into_response(),
        NotFound::Empty => Json(json!({})).into_response(),
    }
}

/// `get(list)` + `get(retrieve)` pro konfiguraci.
macro_rules! crud {
    ($router:expr, $path:literal, $cfg:expr) => {
        $router
            .route(
                $path,
                get(|State(s): State<Arc<AppState>>, req: Request| async move { list(s, &$cfg, req).await }),
            )
            .route(
                concat!($path, "/{id}"),
                get(|State(s): State<Arc<AppState>>, axum::extract::Path(id): axum::extract::Path<String>, req: Request| async move {
                    retrieve(s, &$cfg, id, req).await
                }),
            )
    };
}

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let r = Router::new();
    let r = crud!(r, "/admin/api-keys", API_KEYS);
    let r = crud!(r, "/admin/sales-channels", SALES_CHANNELS);
    let r = crud!(r, "/admin/regions", REGIONS);
    let r = crud!(r, "/admin/stock-locations", STOCK_LOCATIONS);
    let r = crud!(r, "/admin/product-tags", PRODUCT_TAGS);
    let r = crud!(r, "/admin/product-types", PRODUCT_TYPES);
    let r = crud!(r, "/admin/collections", COLLECTIONS);
    let r = crud!(r, "/admin/customer-groups", CUSTOMER_GROUPS);
    let r = crud!(r, "/admin/customers", CUSTOMERS);
    let r = crud!(r, "/admin/inventory-items", INVENTORY_ITEMS);
    let r = crud!(r, "/admin/return-reasons", RETURN_REASONS);
    let r = crud!(r, "/admin/tax-regions", TAX_REGIONS);
    let r = crud!(r, "/admin/tax-rates", TAX_RATES);
    let r = crud!(r, "/admin/shipping-profiles", SHIPPING_PROFILES);
    let r = crud!(r, "/admin/notifications", NOTIFICATIONS);
    let r = crud!(r, "/admin/refund-reasons", REFUND_REASONS);
    let r = crud!(r, "/admin/currencies", CURRENCIES);
    let r = crud!(r, "/admin/invites", INVITES);
    let r = crud!(r, "/admin/reservations", RESERVATIONS);
    let r = crud!(r, "/admin/price-preferences", PRICE_PREFERENCES);
    let r = crud!(r, "/admin/workflows-executions", WORKFLOW_EXECUTIONS);
    let r = crud!(r, "/admin/users", USERS);
    let r = crud!(r, "/admin/stores", STORES);
    let r = crud!(r, "/admin/campaigns", CAMPAIGNS);
    let r = catalog::routes(r);
    let r = pricing::routes(r);
    let r = custom::routes(r);
    let r = r
        .route("/admin/users/me", get(special::users_me))
        .route("/admin/promotions", get(|State(s): State<Arc<AppState>>, req: Request| async move { list(s, &PROMOTIONS, req).await }))
        .route("/admin/promotions/{id}", get(special::promotion_retrieve))
        .route("/admin/promotions/{id}/{rule_type}", get(promo_rules::rules))
        .route(
            "/admin/layouts/configurations",
            get(|State(s): State<Arc<AppState>>, axum::Extension(ctx): axum::Extension<context::AuthContext>, req: Request| async move {
                special::layout_configurations(s, ctx, req).await
            }),
        )
        .route("/admin/layouts/{zone}/configuration", get(special::layout_zone))
        .route("/admin/plugins", get(special::plugins))
        .route("/admin/returns", get(|State(s): State<Arc<AppState>>, req: Request| async move { list(s, &RETURNS, req).await }))
        .route("/admin/claims", get(|State(s): State<Arc<AppState>>, req: Request| async move { list(s, &CLAIMS, req).await }))
        .route("/admin/exchanges", get(|State(s): State<Arc<AppState>>, req: Request| async move { list(s, &EXCHANGES, req).await }))
        .route("/admin/merchant-settings", get(merchant_settings::get))
        .route("/admin/reviews", get(reviews_list))
        .route("/admin/orders/{id}/delay", get(orders::delay))
        .route("/admin/orders/{id}/workshop-sheet", get(order_reads::workshop_sheet))
        .route("/admin/search", get(order_reads::search))
        .route(crate::store::private_files::PRIVATE_FILE_PATH, get(crate::store::private_files::admin_file))
        .route("/admin/inventory-alerts", get(order_reads::inventory_alerts))
        .route("/admin/workbench/orders/{id}", get(order_reads::workbench_order))
        .route("/admin/merchant-orders/{id}/self-service", get(order_reads::self_service))
        .route("/admin/return-requests/counts", get(project::return_requests_counts))
        .route("/admin/merchant-orders/backfill", get(project::merchant_orders_backfill))
        .route("/admin/merchant-orders", get(merchant_orders::list))
        .route("/admin/merchant-orders/{id}", get(merchant_orders::retrieve))
        .route("/admin/merchant-orders/{id}/product-links", get(merchant_orders::product_links))
        .route("/admin/workbench/products/{id}", get(workbench::product_detail))
        .route("/admin/workbench/products/statistics", get(wb::product_statistics))
        .route("/admin/workbench/products", get(wb::products))
        .route("/admin/workbench/inventory", get(wb::inventory))
        .route("/admin/workbench/inventory/statistics", get(wb::inventory_statistics))
        .route("/admin/workbench/product-sales", get(wb::product_sales))
        .route("/admin/workbench/storefront-check", get(wb::storefront_check))
        .route("/admin/workbench/orders", get(wb_orders::orders))
        .route("/admin/workbench/orders/statistics", get(wb_orders::order_statistics))
        .route("/admin/workbench/customers", get(wb_orders::customers))
        .route("/admin/workbench/customers/statistics", get(wb_orders::customer_statistics))
        .route("/admin/workbench/customers/{id}", get(wb_orders::customer_detail))
        .route("/admin/workbench/customers/{id}/emails", get(wb_orders::customer_emails))
        .route("/admin/workbench/discounts", get(wb_orders::discounts))
        .route("/admin/made-to-order/products/{id}", get(mto_read::product))
        .route("/admin/made-to-order/orders", get(mto_read::queue))
        .route("/admin/made-to-order/orders/{id}", get(mto_read::mto_order))
        .route("/admin/idoklad/orders/{id}", get(mto_read::idoklad_order))
        .route("/admin/courses/terms", get(courses::terms))
        .route("/admin/inventory-items/{id}/location-levels", get(native::location_levels))
        .route("/admin/products/{id}/wishlist", get(native::wishlist))
        .route("/admin/bundled-products", get(native::bundles))
        .route("/admin/bundled-products/{id}", get(native::bundle_detail))
        .route("/admin/shipping-rates", get(native::shipping_rates))
        .route("/admin/osirele-ucty", get(native::osirele_ucty))
        .route("/admin/operations/catalog-health", get(ops::catalog_health))
        .route("/admin/operations/provoz", get(ops::provoz))
        .route("/admin/operations/payments", get(ops::payments))
        .route("/admin/operations/products", get(ops::products))
        .route("/admin/courses/terms/{id}", get(courses::term))
        .route("/admin/courses/cancellation-requests", get(courses::cancellation_requests))
        .route("/admin/courses/reservation-requests", get(courses::reservation_requests))
        .route("/admin/workbench/products/{id}/sale", get(workbench::product_sale))
        .route("/admin/workbench/products/{id}/vyprodej", get(workbench::product_vyprodej))
        .route("/admin/workbench/products/{id}/price-reference", get(crate::store::price_history::admin_reference))
        .route("/admin/workbench/vyprodeje", get(workbench::vyprodeje))
        .route("/admin/operations/emails", get(operations::emails))
        .route("/admin/workbench/materials", get(workbench::materials))
        .route("/admin/gift-vouchers/limits", get(workbench::voucher_limits))
        .route("/admin/made-to-order/products", get(workbench::mto_products))
        .route("/admin/shipping-options", get(|State(s): State<Arc<AppState>>, req: Request| async move { list(s, &SHIPPING_OPTIONS, req).await }))
        .route("/admin/gift-vouchers", get(project::gift_vouchers))
        .route("/admin/gift-vouchers/{id}", get(project::gift_voucher))
        .route("/admin/orders", get(orders::list))
        .route("/admin/orders/{id}", get(orders::retrieve))
        .route("/admin/orders/{id}/preview", get(orders::preview))
        .route("/admin/orders/{id}/changes", get(orders::changes))
        .route("/admin/orders/{id}/line-items", get(line_items::line_items))
        .route("/admin/draft-orders", get(orders::draft_list))
        .route("/admin/draft-orders/{id}", get(orders::draft_retrieve))
        .route("/admin/made-to-order/orders/{id}/notes", get(reads7::mto_notes))
        .route("/admin/made-to-order/shipping-options", get(reads7::mto_shipping_options))
        .route("/admin/fulfillment-providers", get(|State(s): State<Arc<AppState>>, req: Request| async move { list(s, &reads7::FULFILLMENT_PROVIDERS, req).await }))
        .route("/admin/translations/settings", get(reads7::translations_settings))
        .route("/admin/operations/discounts", get(ops7::discounts))
        .route("/admin/operations/statistics", get(ops7::statistics))
        .route("/admin/operations/summary", get(ops7::summary))
        .route("/admin/storefront-bridge", get(misc::storefront_bridge))
        .route("/admin/workbench/stahnout", get(misc::stahnout))
        .route("/admin/workbench/zkusebni-emaily", axum::routing::post(misc::zkusebni_emaily))
        .route("/admin/workbench/vyprodej-preview", axum::routing::post(misc::vyprodej_preview))
        .route("/admin/merchant-catalog/seasonal-selections/{id}/discount", axum::routing::post(misc::seasonal_discount));
    // Zápisy (díl 3): co Rust neumí, handler sám přepošle Meduse; ostatní POST/DELETE
    // bez routy → „method not allowed“ → Medusa (fallback v main.rs).
    let r = write::routes(r);
    // Historie, záloha a ruční objednávka pro Studio (10. 12.).
    let r = audit::routes(r).route("/admin/export", get(export::export)).route("/admin/orders/manual", axum::routing::post(write::manual_order::create));
    // Historie: uvnitř deníku (vidí přihlášení), stav před a po se čte routami adminu.
    let r = r.route_layer(middleware::from_fn_with_state(state.clone(), audit::zapis));
    // Deník a obnova obchodu běží uvnitř přihlášení (vidí, kdo zápis udělal).
    let r = r.route_layer(middleware::from_fn_with_state(state.clone(), write::denik_a_obnova));
    let authed =r.route_layer(middleware::from_fn_with_state((state.clone(), ADMIN), context::authenticate));
    // Veřejné (AUTHENTICATE = false v Meduse).
    let public = Router::new().route("/admin/feature-flags", get(special::feature_flags));
    authed.merge(public).layer(crate::cors(&state.cfg.admin_cors))
}
