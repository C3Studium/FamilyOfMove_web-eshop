//! GET /store/products, GET /store/products/:id — jako Medusa 2.18 (`query.graph`
//! nad modulem výrobků, bez index enginu).
//!
//! - jen `published`, nesmazané; prodejní kanály klíče přes `product_sales_channel`
//!   (u seznamu jen když existuje víc než jeden kanál — stejně jako Medusa),
//! - výchozí řazení `id ASC`, `order=-x` = jen `x DESC` (bez dalšího klíče),
//! - `q`: každé slovo zvlášť (AND), v názvu / podtitulu / popisu nebo ve variantě
//!   (název, SKU, čárový kód, EAN, UPC), `ilike '%slovo%'`,
//! - `category_id` jen přímé kategorie (bez potomků, bez kontroly aktivní/interní —
//!   výchozí filtr Medusy se na tvar po validaci nikdy nepoužije),
//! - `region_id` → `variants.calculated_price` (`pricing.rs`),
//!   `+variants.inventory_quantity` → `inventory.rs`.
//!
//! - `created_at` / `updated_at` i s operátory (`$gte`…), přihlášený zákazník =
//!   ceny pro jeho skupiny (`customer.groups.id`).
//!
//! Co Rust neumí (daně podle země, košík, filtry podle variant / možností,
//! `deleted_at`, `$and` / `$or`), pošle Meduse — obchod nic z toho neposílá.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Postgres, QueryBuilder, Row};

use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    fields::{self, Sel},
    keys::PublishableKey,
    proxy,
    store::{
        catalog::{self, group_by, stub, str_of},
        inventory, list_params, pricing, ListParams,
    },
    AppState,
};

pub const DEFAULTS: &[&str] = &[
    "id",
    "title",
    "subtitle",
    "description",
    "handle",
    "is_giftcard",
    "discountable",
    "thumbnail",
    "collection_id",
    "type_id",
    "weight",
    "length",
    "height",
    "width",
    "hs_code",
    "origin_country",
    "mid_code",
    "material",
    "created_at",
    "updated_at",
    "*type",
    "*collection",
    "*options",
    "*options.values",
    "*tags",
    "*images",
    "*variants",
    "*variants.options",
];

const LIST_FILTERS: &[&str] = &[
    "q",
    "id",
    "title",
    "handle",
    "is_giftcard",
    "category_id",
    "external_id",
    "collection_id",
    "tag_id",
    "type_id",
    "sales_channel_id",
    "region_id",
];

/// Platné parametry Medusy, které Rust zatím nepočítá sám → Medusa. Obchod ani Studio
/// je neposílají (daně podle země / košíku, filtry podle variant a možností, `deleted_at`,
/// při kterém MikroORM čte i smazané).
const PROXY_PARAMS: &[&str] = &["country_code", "province", "cart_id", "deleted_at", "variants", "option_id", "option_value_id"];

/// Filtry dat (`created_at[$gte]=…` posílá katalog obchodu u „Novinek“).
const DATE_COLUMNS: &[&str] = &["created_at", "updated_at"];

const ORDER_COLUMNS: &[&str] = &[
    "id",
    "title",
    "subtitle",
    "description",
    "handle",
    "is_giftcard",
    "status",
    "thumbnail",
    "weight",
    "length",
    "height",
    "width",
    "origin_country",
    "hs_code",
    "mid_code",
    "material",
    "collection_id",
    "type_id",
    "discountable",
    "external_id",
    "created_at",
    "updated_at",
];

#[derive(Default, Debug)]
struct Filter {
    ids: Option<Vec<String>>,
    titles: Option<Vec<String>>,
    handles: Option<Vec<String>>,
    external_ids: Option<Vec<String>>,
    collection_ids: Option<Vec<String>>,
    type_ids: Option<Vec<String>>,
    tag_ids: Option<Vec<String>>,
    category_ids: Option<Vec<String>>,
    is_giftcard: Option<bool>,
    q: Option<String>,
    /// Kanály, do kterých výrobek musí patřit (`product_sales_channel`).
    channels: Option<Vec<String>>,
    dates: Vec<catalog::DateFilter>,
}

fn push_any(qb: &mut QueryBuilder<'_, Postgres>, col: &str, v: &Option<Vec<String>>) {
    if let Some(v) = v {
        qb.push(format!(" and {col} = any("));
        qb.push_bind(v.clone());
        qb.push(")");
    }
}

fn push_where(qb: &mut QueryBuilder<'_, Postgres>, f: &Filter) {
    qb.push(" where p.deleted_at is null and p.status = 'published'");
    catalog::push_date_filters(qb, "p", &f.dates);
    push_any(qb, "p.id", &f.ids);
    push_any(qb, "p.title", &f.titles);
    push_any(qb, "p.handle", &f.handles);
    push_any(qb, "p.external_id", &f.external_ids);
    push_any(qb, "p.collection_id", &f.collection_ids);
    push_any(qb, "p.type_id", &f.type_ids);
    if let Some(b) = f.is_giftcard {
        qb.push(" and p.is_giftcard = ");
        qb.push_bind(b);
    }
    if let Some(ids) = &f.category_ids {
        qb.push(
            " and exists (select 1 from product_category_product pcp \
             join product_category pc on pc.id = pcp.product_category_id and pc.deleted_at is null \
             where pcp.product_id = p.id and pc.id = any(",
        );
        qb.push_bind(ids.clone());
        qb.push("))");
    }
    if let Some(ids) = &f.tag_ids {
        qb.push(
            " and exists (select 1 from product_tags pt \
             join product_tag t on t.id = pt.product_tag_id and t.deleted_at is null \
             where pt.product_id = p.id and t.id = any(",
        );
        qb.push_bind(ids.clone());
        qb.push("))");
    }
    if let Some(ch) = &f.channels {
        qb.push(" and p.id in (select psc.product_id from product_sales_channel psc where psc.deleted_at is null and psc.sales_channel_id = any(");
        qb.push_bind(ch.clone());
        qb.push("))");
    }
    if let Some(q) = &f.q {
        for token in q.split_whitespace() {
            let pat = catalog::ilike(token);
            qb.push(" and (");
            for (i, col) in ["p.title", "p.subtitle", "p.description"].iter().enumerate() {
                if i > 0 {
                    qb.push(" or ");
                }
                qb.push(format!("{col} ilike "));
                qb.push_bind(pat.clone());
            }
            qb.push(" or exists (select 1 from product_variant v where v.product_id = p.id and v.deleted_at is null and (");
            for (i, col) in ["v.title", "v.sku", "v.barcode", "v.ean", "v.upc"].iter().enumerate() {
                if i > 0 {
                    qb.push(" or ");
                }
                qb.push(format!("{col} ilike "));
                qb.push_bind(pat.clone());
            }
            qb.push(")))");
        }
    }
}

/// Co se k výrobkům počítá navíc (podle `fields` a parametrů).
struct Ctx {
    sel: Sel,
    /// (region_id, currency_code) — `calculated_price`.
    pricing: Option<(String, String)>,
    /// Prodejní kanál pro `inventory_quantity`.
    inventory: Option<String>,
    /// Skupiny přihlášeného zákazníka (`customer.groups.id` v kontextu cen).
    groups: Vec<String>,
}

enum Plan {
    Proxy,
    Run(Box<Run>),
}

struct Run {
    p: ListParams,
    filter: Filter,
    ctx: Ctx,
    /// Detail výrobku: Medusa přidá `categories.is_internal` a interní kategorie skryje.
    retrieve: bool,
}

fn sel_fields_contain(fields: Option<&str>, defaults: &[&str], needle: &str) -> bool {
    let (plain, star) = fields::parse_list(fields, defaults);
    plain.iter().chain(star.iter()).any(|f| f.contains(needle))
}

/// Ověří parametry, kanály a region stejně jako middleware Medusy.
async fn plan(state: &AppState, key: &PublishableKey, raw: Vec<(String, String)>, customer: Option<String>, retrieve_id: Option<&str>) -> ApiResult<Plan> {
    // Filtry dat jen u seznamu (detail je nezná — odmítne je `list_params`).
    let (dates, raw) = if retrieve_id.is_some() { (vec![], raw) } else { catalog::take_date_filters(raw, DATE_COLUMNS) };
    if catalog::has_param(&raw, PROXY_PARAMS) || catalog::has_nested_param(&raw) {
        return Ok(Plan::Proxy);
    }
    // `setPricingContext`: přihlášený zákazník → `customer.groups.id` (jen má-li smysl:
    // bez pravidel na skupiny je cena stejná jako bez přihlášení).
    let groups: Vec<String> = match customer {
        Some(c) if catalog::has_customer_group_pricing(&state.db).await? => sqlx::query_scalar(
            "select cgc.customer_group_id from customer_group_customer cgc \
             join customer_group cg on cg.id = cgc.customer_group_id and cg.deleted_at is null \
             where cgc.customer_id = $1 and cgc.deleted_at is null order by cgc.customer_group_id",
        )
        .bind(&c)
        .fetch_all(&state.db)
        .await?,
        _ => vec![],
    };
    let allowed: &[&str] = if retrieve_id.is_some() { &["region_id"] } else { LIST_FILTERS };
    let p = list_params(&raw, allowed, 50)?;
    if let Some(o) = p.order.as_deref().filter(|o| !o.is_empty()) {
        let col = o.trim_start_matches('-');
        if !ORDER_COLUMNS.contains(&col) {
            return Err(ApiError::Invalid(format!("Order field {col} is not valid")));
        }
    }
    let one = |k: &str| p.filters.get(k).cloned();

    // Prodejní kanály: z klíče, případně zúžené parametrem.
    let requested = one("sales_channel_id").unwrap_or_default();
    if requested.iter().any(|c| !key.sales_channel_ids.contains(c)) {
        return Err(ApiError::Invalid("Requested sales channel is not part of the publishable key".into()));
    }
    let channels = if requested.is_empty() { key.sales_channel_ids.clone() } else { requested.clone() };
    if channels.is_empty() {
        return Err(ApiError::Invalid("Publishable key needs to have a sales channel configured".into()));
    }

    let mut filter = Filter {
        ids: one("id"),
        titles: one("title"),
        handles: one("handle"),
        external_ids: one("external_id"),
        collection_ids: one("collection_id"),
        type_ids: one("type_id"),
        tag_ids: one("tag_id"),
        category_ids: one("category_id"),
        q: one("q").and_then(|v| v.into_iter().next()),
        ..Default::default()
    };
    if let Some(v) = one("is_giftcard").and_then(|v| v.into_iter().next()) {
        // `booleanString()`: "true" / "false" bez ohledu na velikost písmen, jinak 400.
        filter.is_giftcard = match v.to_lowercase().as_str() {
            "true" => Some(true),
            "false" => Some(false),
            _ => return Err(ApiError::Invalid(format!("Invalid request: Invalid value for field 'is_giftcard', got: '{v}'"))),
        };
    }
    filter.dates = dates;
    if let Some(id) = retrieve_id {
        filter.ids = Some(vec![id.to_string()]);
        filter.channels = Some(channels.clone());
    } else if catalog::sales_channel_count(&state.db).await? > 1 {
        filter.channels = Some(channels.clone());
    }

    let mut sel = fields::parse(p.fields.as_deref(), DEFAULTS);
    let region_id = one("region_id").and_then(|v| v.into_iter().next());
    let wants_price = sel.wants_path("variants.calculated_price") || region_id.is_some();
    let pricing = if wants_price {
        let rid = match region_id {
            Some(r) => r,
            None => {
                let def: Option<String> = sqlx::query_scalar("select default_region_id from store where deleted_at is null order by id limit 1")
                    .fetch_optional(&state.db)
                    .await?
                    .flatten();
                def.ok_or_else(|| ApiError::Invalid("Missing required pricing context to calculate prices - region_id".into()))?
            }
        };
        let cur: Option<String> = sqlx::query_scalar("select currency_code from region where id = $1 and deleted_at is null")
            .bind(&rid)
            .fetch_optional(&state.db)
            .await?;
        let cur = cur.ok_or_else(|| ApiError::Invalid(format!("Region with id {rid} not found when populating the pricing context")))?;
        sel.add_star("variants.calculated_price");
        if let Some(v) = sel.children.get_mut("variants") {
            // Spojka cen jde přes id varianty — Medusa ho vrátí vždy.
            v.children.entry("id".into()).or_default();
        }
        Some((rid, cur))
    } else {
        None
    };

    let inventory = if sel_fields_contain(p.fields.as_deref(), DEFAULTS, "variants.inventory_quantity") {
        let ch = if key.sales_channel_ids.len() == 1 {
            key.sales_channel_ids[0].clone()
        } else if channels.len() == 1 {
            channels[0].clone()
        } else {
            return Err(ApiError::Invalid(
                "Inventory availability cannot be calculated in the given context. Either provide a single sales channel id \
                 or configure a single sales channel in the publishable key"
                    .into(),
            ));
        };
        Some(ch)
    } else {
        None
    };

    let retrieve = retrieve_id.is_some();
    if retrieve {
        sel.children.entry("categories".into()).or_default().children.entry("is_internal".into()).or_default();
    }
    Ok(Plan::Run(Box::new(Run { p, filter, ctx: Ctx { sel, pricing, inventory, groups }, retrieve })))
}

/// Přihlášený zákazník (`authenticate("customer", ["session", "bearer"], { allowUnauthenticated })`).
async fn customer_of(state: &AppState, headers: axum::http::HeaderMap) -> Option<String> {
    if !catalog::has_customer_auth(&headers) {
        return None;
    }
    let r = crate::auth::context::resolve(state, &headers, &crate::auth::context::CUSTOMER).await;
    r.ctx.map(|c| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

pub async fn list(State(state): State<Arc<AppState>>, Extension(key): Extension<PublishableKey>, req: Request) -> Response {
    let run = match plan(&state, &key, catalog::query_pairs(&req), customer_of(&state, req.headers().clone()).await, None).await {
        Ok(Plan::Run(r)) => r,
        Ok(Plan::Proxy) => return proxy::fallback(State(state), req).await,
        Err(e) => return e.into_response(),
    };
    match list_run(&state, *run).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn list_run(state: &AppState, run: Run) -> ApiResult<Value> {
    let Run { p, filter, ctx, .. } = run;
    let pool = &state.db;
    let mut cq = QueryBuilder::new("select count(*) from product p");
    push_where(&mut cq, &filter);
    let count: i64 = cq.build_query_scalar().fetch_one(pool).await?;

    let order = match p.order.as_deref().filter(|o| !o.is_empty()) {
        Some(o) => match o.strip_prefix('-') {
            Some(c) => format!("p.{c} desc"),
            None => format!("p.{o} asc"),
        },
        None => "p.id asc".to_string(),
    };
    let mut q = QueryBuilder::new("select p.* from product p");
    push_where(&mut q, &filter);
    q.push(format!(" order by {order} limit {} offset {}", p.limit, p.offset));
    let rows: Vec<Map<String, Value>> = q.build().fetch_all(pool).await?.iter().map(row_json).collect();
    let products = build(pool, rows, &ctx, false).await?;
    Ok(json!({ "products": products, "count": count, "offset": p.offset, "limit": p.limit }))
}

pub async fn retrieve(
    State(state): State<Arc<AppState>>,
    Extension(key): Extension<PublishableKey>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let run = match plan(&state, &key, catalog::query_pairs(&req), customer_of(&state, req.headers().clone()).await, Some(&id)).await {
        Ok(Plan::Run(r)) => r,
        Ok(Plan::Proxy) => return proxy::fallback(State(state), req).await,
        Err(e) => return e.into_response(),
    };
    let res: ApiResult<Value> = async {
        let pool = &state.db;
        let mut q = QueryBuilder::new("select p.* from product p");
        push_where(&mut q, &run.filter);
        let rows: Vec<Map<String, Value>> = q.build().fetch_all(pool).await?.iter().map(row_json).collect();
        let mut products = build(pool, rows, &run.ctx, run.retrieve).await?;
        match products.pop() {
            Some(p) => Ok(json!({ "product": p })),
            None => Err(ApiError::NotFound(format!("Product with id: {id} was not found"))),
        }
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Načte vztahy pro stránku výrobků (vždy dávkou přes `= any($1)`) a ořízne podle `fields`.
async fn build(pool: &PgPool, rows: Vec<Map<String, Value>>, ctx: &Ctx, retrieve: bool) -> ApiResult<Vec<Value>> {
    let sel = &ctx.sel;
    let ids: Vec<String> = rows.iter().filter_map(|r| str_of(r, "id").map(String::from)).collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut products: Vec<Map<String, Value>> = rows;

    // Možnosti výrobku (sdílené přes product_product_option) a jejich hodnoty.
    let mut loaded_options: HashMap<String, Map<String, Value>> = HashMap::new();
    if sel.wants_relation("options") {
        let opt_rows = sqlx::query(
            "select ppo.product_id as __pid, o.* from product_product_option ppo \
             join product_option o on o.id = ppo.product_option_id and o.deleted_at is null \
             where ppo.product_id = any($1) and ppo.deleted_at is null order by ppo.ctid",
        )
        .bind(&ids)
        .fetch_all(pool)
        .await?;
        let opt_rows: Vec<Map<String, Value>> = opt_rows.iter().map(row_json).collect();
        let option_ids: Vec<String> = opt_rows.iter().filter_map(|r| str_of(r, "id").map(String::from)).collect();
        let want_values = sel.child("options").is_some_and(|o| o.wants_relation("values"));
        let mut values_by_option: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
        let mut allowed: HashMap<String, HashSet<String>> = HashMap::new();
        if want_values && !option_ids.is_empty() {
            let vals = sqlx::query("select * from product_option_value where option_id = any($1) and deleted_at is null order by ctid")
                .bind(&option_ids)
                .fetch_all(pool)
                .await?;
            values_by_option = group_by(vals.iter().map(row_json).collect(), "option_id");
            let pairs = sqlx::query(
                "select ppo.product_id, ppov.product_option_value_id from product_product_option_value ppov \
                 join product_product_option ppo on ppo.id = ppov.product_product_option_id and ppo.deleted_at is null \
                 where ppo.product_id = any($1) and ppov.deleted_at is null",
            )
            .bind(&ids)
            .fetch_all(pool)
            .await?;
            for r in &pairs {
                allowed.entry(r.get("product_id")).or_default().insert(r.get("product_option_value_id"));
            }
        }
        for o in &opt_rows {
            let mut o = o.clone();
            o.remove("__pid");
            if let Some(id) = str_of(&o, "id") {
                loaded_options.insert(id.to_string(), o.clone());
            }
        }
        let mut by_product = group_by(opt_rows, "__pid");
        for p in &mut products {
            let pid = str_of(p, "id").unwrap_or_default().to_string();
            let empty = HashSet::new();
            let ok = allowed.get(&pid).unwrap_or(&empty);
            let opts: Vec<Value> = by_product
                .remove(&pid)
                .unwrap_or_default()
                .into_iter()
                .map(|mut o| {
                    if want_values {
                        let oid = str_of(&o, "id").unwrap_or_default().to_string();
                        let vals: Vec<Value> = values_by_option
                            .get(&oid)
                            .map(|v| {
                                v.iter()
                                    .filter(|v| str_of(v, "id").is_some_and(|id| ok.contains(id)))
                                    .cloned()
                                    .map(Value::Object)
                                    .collect()
                            })
                            .unwrap_or_default();
                        o.insert("values".into(), Value::Array(vals));
                    }
                    Value::Object(o)
                })
                .collect();
            p.insert("options".into(), Value::Array(opts));
        }
    }

    // Varianty.
    if sel.wants_relation("variants") {
        let vsel = sel.child("variants").cloned().unwrap_or_default();
        let var_rows = catalog::fetch_lit(
            pool,
            &format!("select p0.* from product_variant as p0 where p0.deleted_at is null and p0.product_id in ({})", catalog::lit_list(&ids)),
        )
        .await?;
        let variant_ids: Vec<String> = var_rows.iter().filter_map(|r| str_of(r, "id").map(String::from)).collect();

        let mut options_by_variant: HashMap<String, Vec<Value>> = HashMap::new();
        if vsel.wants_relation("options") && !variant_ids.is_empty() {
            let rows = sqlx::query(
                "select pvo.variant_id as __vid, v.* from product_variant_option pvo \
                 join product_option_value v on v.id = pvo.option_value_id and v.deleted_at is null \
                 where pvo.variant_id = any($1)",
            )
            .bind(&variant_ids)
            .fetch_all(pool)
            .await?;
            for mut r in rows.iter().map(row_json) {
                let vid = r.remove("__vid").and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
                let opt = match str_of(&r, "option_id") {
                    Some(oid) => match loaded_options.get(oid) {
                        Some(o) => Value::Object(o.clone()),
                        None => stub(Some(oid)),
                    },
                    None => Value::Null,
                };
                r.insert("option".into(), opt);
                options_by_variant.entry(vid).or_default().push(Value::Object(r));
            }
        }

        let mut prices: HashMap<String, Value> = HashMap::new();
        let mut price_set_of: HashMap<String, String> = HashMap::new();
        if let Some((region_id, currency)) = &ctx.pricing {
            if !variant_ids.is_empty() {
                let links = sqlx::query(
                    "select l.variant_id, l.price_set_id from product_variant_price_set l \
                     join price_set ps on ps.id = l.price_set_id and ps.deleted_at is null \
                     where l.variant_id = any($1) and l.deleted_at is null",
                )
                .bind(&variant_ids)
                .fetch_all(pool)
                .await?;
                for r in &links {
                    price_set_of.insert(r.get("variant_id"), r.get("price_set_id"));
                }
                let set_ids: Vec<String> = variant_ids.iter().filter_map(|v| price_set_of.get(v).cloned()).collect();
                prices = pricing::calculate_for_groups(pool, &set_ids, Some(region_id), currency, &ctx.groups).await?;
            }
        }

        let stock = match &ctx.inventory {
            Some(ch) => {
                let managed: Vec<String> = var_rows
                    .iter()
                    .filter(|v| v.get("manage_inventory") == Some(&Value::Bool(true)))
                    .filter_map(|v| str_of(v, "id").map(String::from))
                    .collect();
                inventory::for_channel(pool, &managed, ch).await?
            }
            None => HashMap::new(),
        };

        let mut by_product: HashMap<String, Vec<Value>> = HashMap::new();
        for mut v in var_rows {
            let vid = str_of(&v, "id").unwrap_or_default().to_string();
            if vsel.wants_relation("options") {
                v.insert("options".into(), Value::Array(options_by_variant.remove(&vid).unwrap_or_default()));
            }
            if ctx.pricing.is_some() {
                if let Some(set) = price_set_of.get(&vid) {
                    v.insert("calculated_price".into(), prices.get(set).cloned().unwrap_or(Value::Null));
                }
            }
            if ctx.inventory.is_some() && v.get("manage_inventory") == Some(&Value::Bool(true)) {
                let q = stock.get(&vid).cloned().flatten();
                v.insert("inventory_quantity".into(), q.map(Value::from).unwrap_or(Value::Null));
            }
            let pid = str_of(&v, "product_id").unwrap_or_default().to_string();
            by_product.entry(pid).or_default().push(Value::Object(v));
        }
        for p in &mut products {
            let pid = str_of(p, "id").unwrap_or_default().to_string();
            p.insert("variants".into(), Value::Array(by_product.remove(&pid).unwrap_or_default()));
        }
    }

    // Obrázky (rank ASC).
    if sel.wants_relation("images") {
        let rows = catalog::fetch_lit(
            pool,
            &format!(
                "select p0.* from image as p0 where p0.deleted_at is null and p0.product_id in ({}) order by p0.rank asc",
                catalog::lit_list(&ids)
            ),
        )
        .await?;
        let mut by = group_by(rows, "product_id");
        for p in &mut products {
            let pid = str_of(p, "id").unwrap_or_default().to_string();
            p.insert(
                "images".into(),
                Value::Array(by.remove(&pid).unwrap_or_default().into_iter().map(Value::Object).collect()),
            );
        }
    }

    // Štítky.
    if sel.wants_relation("tags") {
        let rows = sqlx::query(
            "select pt.product_id as __pid, t.* from product_tags pt \
             join product_tag t on t.id = pt.product_tag_id and t.deleted_at is null where pt.product_id = any($1)",
        )
        .bind(&ids)
        .fetch_all(pool)
        .await?;
        let mut by = group_by(rows.iter().map(row_json).collect(), "__pid");
        for p in &mut products {
            let pid = str_of(p, "id").unwrap_or_default().to_string();
            p.insert("tags".into(), Value::Array(by.remove(&pid).unwrap_or_default().into_iter().map(Value::Object).collect()));
        }
    }

    // Typ a kolekce (k jednomu).
    for (rel, table, fk) in [("type", "product_type", "type_id"), ("collection", "product_collection", "collection_id")] {
        if !sel.wants_relation(rel) {
            continue;
        }
        let fks: Vec<String> = products.iter().filter_map(|p| str_of(p, fk).map(String::from)).collect();
        let mut by_id: HashMap<String, Map<String, Value>> = HashMap::new();
        if !fks.is_empty() {
            let rows = sqlx::query(&format!("select * from {table} where id = any($1) and deleted_at is null"))
                .bind(&fks)
                .fetch_all(pool)
                .await?;
            for r in rows.iter().map(row_json) {
                by_id.insert(str_of(&r, "id").unwrap_or_default().to_string(), r);
            }
        }
        for p in &mut products {
            let v = str_of(p, fk).and_then(|id| by_id.get(id)).cloned().map(Value::Object).unwrap_or(Value::Null);
            p.insert(rel.into(), v);
        }
    }

    // Kategorie; rodič je celý jen když je mezi načtenými kategoriemi, jinak `{id}`.
    if sel.wants_relation("categories") {
        let rows = sqlx::query(
            "select pcp.product_id as __pid, c.* from product_category_product pcp \
             join product_category c on c.id = pcp.product_category_id and c.deleted_at is null \
             where pcp.product_id = any($1) order by pcp.ctid",
        )
        .bind(&ids)
        .fetch_all(pool)
        .await?;
        let rows: Vec<Map<String, Value>> = rows.iter().map(row_json).collect();
        let mut loaded: HashMap<String, Map<String, Value>> = HashMap::new();
        for r in &rows {
            let mut c = r.clone();
            c.remove("__pid");
            loaded.insert(str_of(&c, "id").unwrap_or_default().to_string(), c);
        }
        let mut by = group_by(rows, "__pid");
        for p in &mut products {
            let pid = str_of(p, "id").unwrap_or_default().to_string();
            let cats: Vec<Value> = by
                .remove(&pid)
                .unwrap_or_default()
                .into_iter()
                .filter(|c| !(retrieve && c.get("is_internal") == Some(&Value::Bool(true))))
                .map(|mut c| {
                    let parent = match str_of(&c, "parent_category_id") {
                        Some(pid) => match loaded.get(pid) {
                            Some(full) => Value::Object(full.clone()),
                            None => stub(Some(pid)),
                        },
                        None => Value::Null,
                    };
                    c.insert("parent_category".into(), parent);
                    Value::Object(c)
                })
                .collect();
            p.insert("categories".into(), Value::Array(cats));
        }
    }

    // Sada (vlastní modul bundled-product, odkaz bundle ↔ product). Bez sady klíč chybí.
    if sel.wants_relation("bundle") {
        let rows = sqlx::query(
            "select l.product_id as __pid, b.* from bundledproduct_bundle_product_product l \
             join bundle b on b.id = l.bundle_id and b.deleted_at is null \
             where l.product_id = any($1) and l.deleted_at is null",
        )
        .bind(&ids)
        .fetch_all(pool)
        .await?;
        let mut by = group_by(rows.iter().map(row_json).collect(), "__pid");
        for p in &mut products {
            let pid = str_of(p, "id").unwrap_or_default().to_string();
            if let Some(b) = by.remove(&pid).and_then(|mut v| v.pop()) {
                p.insert("bundle".into(), Value::Object(b));
            }
        }
    }

    Ok(products.into_iter().map(|p| fields::project(&Value::Object(p), sel)).collect())
}
