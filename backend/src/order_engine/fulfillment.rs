//! Expedice objednávky — workflow Medusy přepsané nad databází:
//!
//! | Workflow | Co zapíše |
//! |---|---|
//! | `createOrderFulfillmentWorkflow` | `fulfillment` (+ adresa, položky podle rezervací, data poskytovatele), sklad (úroveň −, rezervace smazat / zmenšit), změna `FULFILL_ITEM`, odkaz `order_fulfillment` |
//! | `createOrderShipmentWorkflow` | `fulfillment.shipped_at`, `marked_shipped_by`, štítky, změna `SHIP_ITEM` |
//! | `markOrderFulfillmentAsDeliveredWorkflow` | `fulfillment.delivered_at`, změna `DELIVER_ITEM` |
//! | `cancelOrderFulfillmentWorkflow` | sklad zpět (úroveň +, rezervace založit / zvětšit), změna `CANCEL_ITEM_FULFILLMENT`, `fulfillment.canceled_at` |
//! | `cancelOrderWorkflow` | rezervace pryč, nezachycené platby zrušené, dobropis (změna `credit_line`), kolekce `canceled`, objednávka `canceled` |
//!
//! Poskytovatelé projektu (`backend/src/modules/*Fulfillment`): Česká pošta bez přístupů
//! k nAPI a osobní odběr jen zaznamenají (`mode: "manual"`). S přístupy podá ČP zásilku přes
//! nAPI (`FulfillInput::cp_book` — štítek z widgetu i nativní expedice);
//! Zásilkovna podá zásilku (`createPacket`) a zrušení expedice ji stornuje (`cancelPacket`),
//! obojí v `carriers.rs`. Cokoli neobvyklého (chybí rezervace, jiný profil dopravy, sada
//! skladových položek, zachycená platba ke vrácení…)
//! volající pošle Meduse — funkce pak vrátí `None` dřív, než cokoli zapíše.

use rust_decimal::Decimal as D;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, PgPool};

use super::change::{self, money, Action, NewChange};
use crate::{
    admin::write::wdb,
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    store::orders::totals::{self, dec},
};

pub type Obj = Map<String, Value>;

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// Položka objednávky s tím, co workflow expedice čtou z varianty.
#[derive(Clone, Debug, Default)]
pub struct Line {
    pub id: String,
    pub title: Option<String>,
    pub variant_title: Option<String>,
    pub variant_sku: Option<String>,
    pub variant_barcode: Option<String>,
    pub requires_shipping: bool,
    pub quantity: D,
    pub manage_inventory: bool,
    pub allow_backorder: bool,
    pub product_id: Option<String>,
    pub shipping_profile_id: Option<String>,
    /// (`inventory_item_id`, `required_quantity`, `title`, `sku`)
    pub inventory_items: Vec<(String, D, Option<String>, Option<String>)>,
}

pub async fn lines(conn: &mut PgConnection, order_id: &str) -> ApiResult<Vec<Line>> {
    let rows = sqlx::query(
        r#"select li.id, li.title, li.variant_title, li.variant_sku, li.variant_barcode, li.requires_shipping, li.variant_id,
                  oi.raw_quantity, oi.quantity, v.manage_inventory, v.allow_backorder, v.product_id,
                  (select psp.shipping_profile_id from product_shipping_profile psp where psp.product_id = v.product_id and psp.deleted_at is null limit 1) as profile
             from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
             left join product_variant v on v.id = li.variant_id and v.deleted_at is null
            where oi.order_id = $1 and oi.deleted_at is null order by oi.ctid"#,
    )
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::new();
    for r in rows {
        let m = row_json(&r);
        let vid = s(&m, "variant_id").map(str::to_string);
        let mut inv = Vec::new();
        if let Some(v) = &vid {
            for ir in sqlx::query(
                "select l.inventory_item_id, l.required_quantity, i.title, i.sku from product_variant_inventory_item l
                   join inventory_item i on i.id = l.inventory_item_id and i.deleted_at is null
                  where l.variant_id = $1 and l.deleted_at is null order by l.id",
            )
            .bind(v)
            .fetch_all(&mut *conn)
            .await?
            {
                let x = row_json(&ir);
                inv.push((
                    s(&x, "inventory_item_id").unwrap_or_default().to_string(),
                    dec(x.get("required_quantity")).max(D::ONE),
                    s(&x, "title").map(str::to_string),
                    s(&x, "sku").map(str::to_string),
                ));
            }
        }
        let q = if m.get("raw_quantity").is_some_and(|v| !v.is_null()) { dec(m.get("raw_quantity")) } else { dec(m.get("quantity")) };
        out.push(Line {
            id: s(&m, "id").unwrap_or_default().to_string(),
            title: s(&m, "title").map(str::to_string),
            variant_title: s(&m, "variant_title").map(str::to_string),
            variant_sku: s(&m, "variant_sku").map(str::to_string),
            variant_barcode: s(&m, "variant_barcode").map(str::to_string),
            requires_shipping: m.get("requires_shipping").and_then(Value::as_bool).unwrap_or(false),
            quantity: q,
            manage_inventory: m.get("manage_inventory").and_then(Value::as_bool).unwrap_or(false),
            allow_backorder: m.get("allow_backorder").and_then(Value::as_bool).unwrap_or(false),
            product_id: s(&m, "product_id").map(str::to_string),
            shipping_profile_id: s(&m, "profile").map(str::to_string),
            inventory_items: inv,
        });
    }
    Ok(out)
}

/// Množství v `details` akce: číslo z požadavku, nebo `MathBN.div(…)` (řetězec), když
/// má varianta skladové položky.
fn qty_value(d: D, as_bignumber: bool) -> Value {
    if as_bignumber {
        Value::String(totals::trim_zeros(&d.normalize().to_string()))
    } else {
        crate::store::orders::totals::num(d)
    }
}

#[derive(Clone, Debug)]
struct Reservation {
    id: String,
    line_item_id: String,
    inventory_item_id: String,
    location_id: String,
    quantity: D,
}

async fn reservations(conn: &mut PgConnection, line_ids: &[String]) -> ApiResult<Vec<Reservation>> {
    let rows = sqlx::query("select * from reservation_item where line_item_id = any($1) and deleted_at is null order by ctid").bind(line_ids).fetch_all(&mut *conn).await?;
    Ok(rows
        .iter()
        .map(|r| {
            let m = row_json(r);
            Reservation {
                id: s(&m, "id").unwrap_or_default().into(),
                line_item_id: s(&m, "line_item_id").unwrap_or_default().into(),
                inventory_item_id: s(&m, "inventory_item_id").unwrap_or_default().into(),
                location_id: s(&m, "location_id").unwrap_or_default().into(),
                quantity: totals::get(&m, "quantity"),
            }
        })
        .collect())
}

/// `inventory_level` dané položky a místa: `stocked += d_stocked`, `reserved += d_reserved`.
pub(crate) async fn adjust_level(conn: &mut PgConnection, item: &str, location: &str, d_stocked: D, d_reserved: D) -> ApiResult<bool> {
    let row = sqlx::query("select * from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null limit 1")
        .bind(item)
        .bind(location)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else { return Ok(false) };
    let m = row_json(&row);
    let mut ch = Obj::new();
    if !d_stocked.is_zero() {
        money(&mut ch, "stocked_quantity", totals::get(&m, "stocked_quantity") + d_stocked);
    }
    if !d_reserved.is_zero() {
        money(&mut ch, "reserved_quantity", totals::get(&m, "reserved_quantity") + d_reserved);
    }
    if !ch.is_empty() {
        wdb::force_update(&mut *conn, "inventory_level", s(&m, "id").unwrap_or_default(), &ch).await?;
    }
    Ok(true)
}

async fn level_exists(conn: &mut PgConnection, item: &str, location: &str) -> ApiResult<bool> {
    Ok(sqlx::query_scalar::<_, bool>("select exists(select 1 from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null)")
        .bind(item)
        .bind(location)
        .fetch_one(&mut *conn)
        .await?)
}

// ── poskytovatelé ───────────────────────────────────────────────────────────────

/// Má Česká pošta všechny přístupy (`hasCredentials`)? Pak by se podávalo přes nAPI.
pub fn cp_has_credentials() -> bool {
    ["BALIKOVNA_API_URL", "BALIKOVNA_API_TOKEN", "BALIKOVNA_API_SECRET", "BALIKOVNA_API_CUSTOMER_ID", "BALIKOVNA_API_POST_CODE", "BALIKOVNA_API_LOCATION_NUMBER"]
        .iter()
        .all(|k| std::env::var(k).ok().is_some_and(|v| !v.trim().is_empty()))
}

/// Co udělá poskytovatel při `createFulfillment`.
enum Provider {
    /// Data bez volání ven (záznam).
    Data(Value),
    /// Česká pošta s přístupy: podání přes nAPI (`carriers::cp_book`).
    CpBook,
    /// Zásilkovna: `createPacket`.
    Packeta,
}

/// `useQueryGraphStep(... throwIfKeyNotFound)` nad objednávkou.
pub fn order_not_found(order_id: &str) -> ApiError {
    ApiError::NotFound(format!("Order id not found: {order_id}"))
}

/// `adjustInventory_` bez úrovně skladu.
fn level_not_found(item: &str, loc: &str) -> ApiError {
    ApiError::NotFound(format!("Inventory level for item {item} and location {loc} not found"))
}

/// `createFulfillment` poskytovatele. Neregistrovaný poskytovatel = chyba (500 jako Medusa).
fn provider_plan(provider_id: &str, method_data: &Value, requires_shipping: bool, country: &str, cp_book: bool) -> ApiResult<Provider> {
    if provider_id.starts_with("packeta_") {
        return Ok(Provider::Packeta);
    }
    if provider_id.starts_with("ceska-posta-fulfillment_") && requires_shipping && cp_has_credentials() && cp_book {
        let intl = method_data.get("service_code").map(crate::body::js_string).as_deref() == Some("INT")
            || method_data.get("international") == Some(&Value::Bool(true))
            || country != "cz";
        if !intl {
            // Podání u ČP (nevratné) jen tam, kde ho volající výslovně chce (štítek z widgetu).
            return Ok(Provider::CpBook);
        }
    }
    provider_data(provider_id, method_data, requires_shipping, country)
        .map(Provider::Data)
        .ok_or_else(|| ApiError::Other(anyhow::anyhow!("Fulfillment provider {provider_id} is not registered")))
}

/// `createFulfillment` poskytovatele bez volání ven (`None` = neznámý poskytovatel).
fn provider_data(provider_id: &str, method_data: &Value, requires_shipping: bool, country: &str) -> Option<Value> {
    let now = crate::db::iso(chrono::Utc::now());
    if provider_id.starts_with("pickup_") {
        return Some(json!({ "mode": "manual", "service_code": "PICKUP", "personal_pickup": true, "recorded_at": now }));
    }
    if provider_id.starts_with("ceska-posta-fulfillment_") {
        let code = match method_data.get("service_code") {
            Some(Value::Null) | None => "DR".to_string(),
            Some(v) => crate::body::js_string(v),
        };
        if !requires_shipping {
            return Some(json!({ "mode": "manual", "no_shipping": true, "service_code": code, "recorded_at": now }));
        }
        // Do zahraničí (kód `INT`, příznak `international` nebo jiná země než CZ) — ručně.
        if code == "INT" || method_data.get("international") == Some(&Value::Bool(true)) || country != "cz" {
            return Some(json!({ "mode": "manual", "service_code": "INT", "international": true, "weight_kg": default_weight(), "recorded_at": now }));
        }
        return Some(json!({ "mode": "manual", "service_code": code, "weight_kg": default_weight(), "recorded_at": now }));
    }
    // Výchozí ruční poskytovatel Medusy (`manual_manual`): prázdná data.
    if provider_id.starts_with("manual_") {
        return Some(json!({}));
    }
    None
}

/// Objednávka pro poskytovatele (pole dotazu `createOrderFulfillmentWorkflow` — bez e-mailu).
async fn provider_order(pool: &PgPool, order: &Obj) -> ApiResult<super::carriers::ProviderOrder> {
    let id = s(order, "id").unwrap_or_default().to_string();
    let g = crate::checkout::graph::order(pool, &id, &["id", "total", "shipping_address.*"]).await.map_err(ApiError::Other)?.unwrap_or_default();
    let mut addr = g.get("shipping_address").and_then(Value::as_object).cloned().unwrap_or_default();
    addr.remove("id");
    Ok(super::carriers::ProviderOrder {
        id,
        display_id: order.get("display_id").cloned(),
        email: None,
        metadata: order.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default(),
        shipping_address: addr,
        total: crate::provoz::customer_email::to_number(g.get("total")),
        currency_code: s(order, "currency_code").map(str::to_string),
    })
}

/// `parcelWeight` bez hmotností na položkách expedice (ty je nenesou) = výchozí 2,5 kg.
fn default_weight() -> Value {
    json!(2.5)
}

// ── createOrderFulfillmentWorkflow ──────────────────────────────────────────────

#[derive(Clone, Debug, Default)]
pub struct FulfillInput {
    /// (`id` položky, množství z požadavku tak, jak přišlo)
    pub items: Vec<(String, Value)>,
    pub location_id: Option<String>,
    pub shipping_option_id: Option<String>,
    pub created_by: Option<String>,
    pub metadata: Option<Value>,
    /// Česká pošta s přístupy smí podat zásilku přes nAPI (`generateCpLabelWorkflow`).
    pub cp_book: bool,
}

/// Výsledek: id expedice a události k vydání.
pub struct Fulfilled {
    /// Nová expedice (`fulfillment.id`).
    pub fulfillment_id: String,
    pub level_ids: Vec<String>,
    pub reservations_deleted: Vec<String>,
    pub reservations_updated: Vec<String>,
}

pub async fn create_fulfillment(pool: &PgPool, order_id: &str, input: &FulfillInput) -> ApiResult<Fulfilled> {
    let mut tx = pool.begin().await?;
    let conn = &mut *tx;
    let Some(order) = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(&mut *conn).await? else {
        return Err(order_not_found(order_id));
    };
    let order = row_json(&order);
    if input.items.is_empty() {
        return Err(ApiError::Invalid("No items to fulfill".into()));
    }
    if s(&order, "status") == Some("canceled") {
        return Err(ApiError::Invalid(format!("Order with id {order_id} has been canceled.")));
    }
    let lines = lines(conn, order_id).await?;
    let missing: Vec<&str> = input.items.iter().map(|(id, _)| id.as_str()).filter(|id| !lines.iter().any(|l| l.id == *id)).collect();
    if !missing.is_empty() {
        return Err(ApiError::Invalid(format!("Items with ids {} does not exist in order with id {order_id}.", missing.join(", "))));
    }
    let line = |id: &str| lines.iter().find(|l| l.id == id).cloned().unwrap_or_default();
    let with: usize = input.items.iter().filter(|(id, _)| line(id).requires_shipping).count();
    if with > 0 && with < input.items.len() {
        return Err(ApiError::Invalid("Fulfillment can only be created entirely with items with shipping or items without shipping. Split this request into 2 fulfillments.".into()));
    }
    // Doprava objednávky a volba dopravy.
    let methods: Vec<Obj> = sqlx::query(
        "select sm.* from order_shipping os join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
          where os.order_id = $1 and os.version = $2 and os.deleted_at is null order by sm.id",
    )
    .bind(order_id)
    .bind(order.get("version").and_then(Value::as_i64).unwrap_or(1) as i32)
    .fetch_all(&mut *conn)
    .await?
    .iter()
    .map(row_json)
    .collect();
    // Záměrná odchylka: bez volby dopravy (v požadavku ani na objednávce) by Medusa vzala
    // první libovolnou možnost dopravy (`useRemoteQueryStep` s `id: undefined`).
    let Some(option_id) = input.shipping_option_id.clone().or_else(|| methods.first().and_then(|m| s(m, "shipping_option_id")).map(str::to_string)) else {
        return Err(ApiError::Invalid("Objednávka nemá dopravu — zadejte shipping_option_id.".into()));
    };
    let method_data = methods.iter().find(|m| s(m, "shipping_option_id") == Some(&option_id)).and_then(|m| m.get("data").cloned()).unwrap_or(Value::Null);
    let opt = sqlx::query(
        "select so.id, so.provider_id, so.shipping_profile_id,
                (select lfs.stock_location_id from service_zone sz join location_fulfillment_set lfs on lfs.fulfillment_set_id = sz.fulfillment_set_id and lfs.deleted_at is null
                  where sz.id = so.service_zone_id limit 1) as location
           from shipping_option so where so.id = $1 and so.deleted_at is null",
    )
    .bind(&option_id)
    .fetch_optional(&mut *conn)
    .await?;
    // Neznámá volba: Medusa spadne na `undefined.service_zone` (500).
    let Some(opt) = opt.as_ref().map(row_json) else { return Err(ApiError::Other(anyhow::anyhow!("Shipping option {option_id} not found"))) };
    let provider_id = s(&opt, "provider_id").unwrap_or_default().to_string();
    let line_ids: Vec<String> = input.items.iter().map(|(id, _)| id.clone()).collect();
    let res = reservations(conn, &line_ids).await?;

    // Položky expedice (`prepareFulfillmentData`).
    let some_requires_shipping = with > 0;
    let mut fitems: Vec<Obj> = Vec::new();
    for (id, qv) in &input.items {
        let l = line(id);
        let q = dec(Some(qv));
        if l.requires_shipping && l.product_id.is_some() && l.shipping_profile_id.as_deref() != s(&opt, "shipping_profile_id") {
            return Err(ApiError::Invalid(format!(
                "Shipping profile {} does not match the shipping profile of the order item {id}",
                s(&opt, "shipping_profile_id").unwrap_or("undefined")
            )));
        }
        let mine: Vec<&Reservation> = res.iter().filter(|r| r.line_item_id == *id).collect();
        if mine.is_empty() {
            let mut fi = Obj::new();
            fi.insert("line_item_id".into(), json!(id));
            fi.insert("inventory_item_id".into(), Value::Null);
            fi.insert("quantity".into(), qv.clone());
            fi.insert("title".into(), json!(l.variant_title.clone().or(l.title.clone())));
            fi.insert("sku".into(), json!(l.variant_sku.clone().filter(|x| !x.is_empty()).unwrap_or_default()));
            fi.insert("barcode".into(), json!(l.variant_barcode.clone().filter(|x| !x.is_empty()).unwrap_or_default()));
            fitems.push(fi);
            continue;
        }
        for r in mine {
            let ii = l.inventory_items.iter().find(|i| i.0 == r.inventory_item_id);
            let req = ii.map(|i| i.1).unwrap_or(D::ONE);
            let mut fi = Obj::new();
            fi.insert("line_item_id".into(), json!(id));
            fi.insert("inventory_item_id".into(), json!(r.inventory_item_id));
            fi.insert("quantity".into(), crate::store::orders::totals::num(req * q));
            let title = ii.and_then(|i| i.2.clone()).filter(|t| !t.is_empty()).or(l.variant_title.clone().filter(|t| !t.is_empty())).or(l.title.clone());
            fi.insert("title".into(), json!(title));
            let sku = ii.and_then(|i| i.3.clone()).filter(|t| !t.is_empty()).or(l.variant_sku.clone().filter(|t| !t.is_empty())).unwrap_or_default();
            fi.insert("sku".into(), json!(sku));
            fi.insert("barcode".into(), json!(l.variant_barcode.clone().filter(|x| !x.is_empty()).unwrap_or_default()));
            fitems.push(fi);
        }
    }
    let Some(location_id) = input.location_id.clone().or_else(|| s(&opt, "location").map(str::to_string)) else {
        return Err(ApiError::Invalid(format!(
            "Cannot create fulfillment without stock location, either provide a location or you should link the shipping option {option_id} to a stock location."
        )));
    };

    // Sklad (`prepareInventoryUpdate`).
    let mut adjustments: Vec<(String, String, D)> = Vec::new();
    let mut to_delete: Vec<Reservation> = Vec::new();
    let mut to_update: Vec<(Reservation, D)> = Vec::new();
    for l in lines.iter().filter(|l| line_ids.contains(&l.id)) {
        let mine: Vec<&Reservation> = res.iter().filter(|r| r.line_item_id == l.id).collect();
        if mine.is_empty() {
            if l.manage_inventory {
                let js = |v: &Option<String>| v.clone().unwrap_or_else(|| "null".into());
                return Err(ApiError::Invalid(format!("No stock reservation found for item {} - {} ({})", l.id, js(&l.title), js(&l.variant_title))));
            }
            continue;
        }
        let q = input.items.iter().find(|(id, _)| *id == l.id).map(|(_, q)| dec(Some(q))).unwrap_or(l.quantity);
        for r in mine {
            let req = l.inventory_items.iter().find(|i| i.0 == r.inventory_item_id).map(|i| i.1).unwrap_or(D::ONE);
            let adj = q * req;
            let remaining = r.quantity - adj;
            if remaining < D::ZERO {
                return Err(ApiError::Invalid(format!("Quantity to fulfill exceeds the reserved quantity for the item: {}", l.id)));
            }
            let loc = input.location_id.clone().unwrap_or_else(|| r.location_id.clone());
            adjustments.push((r.inventory_item_id.clone(), loc, -adj));
            if remaining.is_zero() {
                to_delete.push(r.clone());
            } else {
                to_update.push((r.clone(), remaining));
            }
        }
    }
    for (item, loc, _) in &adjustments {
        if !level_exists(conn, item, loc).await? {
            return Err(level_not_found(item, loc));
        }
    }

    // Poskytovatel (data expedice).
    let country = sqlx::query_scalar::<_, Option<String>>("select country_code from order_address where id = $1")
        .bind(s(&order, "shipping_address_id"))
        .fetch_optional(&mut *conn)
        .await?
        .flatten()
        .unwrap_or_else(|| "cz".into())
        .to_lowercase();
    let plan = provider_plan(&provider_id, &method_data, some_requires_shipping || input.items.is_empty(), &country, input.cp_book)?;
    let (pdata, labels) = match plan {
        Provider::Data(v) => (v, vec![]),
        Provider::CpBook => {
            let po = provider_order(pool, &order).await?;
            let r = super::carriers::cp_book(&po, &method_data).await;
            (r.data, r.labels)
        }
        Provider::Packeta => {
            let po = provider_order(pool, &order).await?;
            match super::carriers::packeta_create(&reqwest::Client::new(), &po, &method_data).await {
                Ok(r) => (r.data, r.labels),
                Err(e) => {
                    // Medusa expedici založí před voláním poskytovatele a při chybě ji smaže —
                    // adresa expedice (`fulfillment_address`) ale zůstane viset. Stejně tady.
                    if let Some(aid) = s(&order, "shipping_address_id") {
                        if let Some(a) = sqlx::query("select * from order_address where id = $1").bind(aid).fetch_optional(pool).await?.map(|r| row_json(&r)) {
                            let mut x = Obj::new();
                            x.insert("id".into(), json!(ids::entity_id("fuladdr")));
                            for k in ["company", "first_name", "last_name", "address_1", "address_2", "city", "country_code", "province", "postal_code", "phone", "metadata"] {
                                x.insert(k.into(), a.get(k).cloned().unwrap_or(Value::Null));
                            }
                            let mut c = pool.acquire().await?;
                            wdb::insert(&mut c, "fulfillment_address", &x).await?;
                        }
                    }
                    return Err(e);
                }
            }
        }
    };

    // ── zápisy ──
    let address_id = match s(&order, "shipping_address_id") {
        Some(aid) => {
            let a = sqlx::query("select * from order_address where id = $1").bind(aid).fetch_optional(&mut *conn).await?.map(|r| row_json(&r));
            match a {
                Some(a) => {
                    let mut x = Obj::new();
                    let id = ids::entity_id("fuladdr");
                    x.insert("id".into(), json!(id));
                    for k in ["company", "first_name", "last_name", "address_1", "address_2", "city", "country_code", "province", "postal_code", "phone", "metadata"] {
                        x.insert(k.into(), a.get(k).cloned().unwrap_or(Value::Null));
                    }
                    wdb::insert(&mut *conn, "fulfillment_address", &x).await?;
                    Some(id)
                }
                None => None,
            }
        }
        None => None,
    };
    let fid = ids::entity_id("ful");
    let mut data = method_data.as_object().cloned().unwrap_or_default();
    for (k, v) in pdata.as_object().cloned().unwrap_or_default() {
        data.insert(k, v);
    }
    let mut f = Obj::new();
    f.insert("id".into(), json!(fid));
    f.insert("location_id".into(), json!(location_id));
    f.insert("packed_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    f.insert("data".into(), Value::Object(data));
    f.insert("provider_id".into(), json!(provider_id));
    f.insert("shipping_option_id".into(), json!(option_id));
    f.insert("metadata".into(), input.metadata.clone().unwrap_or(Value::Null));
    f.insert("delivery_address_id".into(), json!(address_id));
    f.insert("created_by".into(), json!(input.created_by));
    f.insert("requires_shipping".into(), json!(some_requires_shipping || input.items.is_empty()));
    wdb::insert(&mut *conn, "fulfillment", &f).await?;
    for l in &labels {
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("fulla")));
        x.insert("fulfillment_id".into(), json!(fid));
        for k in ["tracking_number", "tracking_url", "label_url"] {
            x.insert(k.into(), l.get(k).cloned().unwrap_or(Value::Null));
        }
        wdb::insert(&mut *conn, "fulfillment_label", &x).await?;
    }
    for mut fi in fitems {
        fi.insert("id".into(), json!(ids::entity_id("fulit")));
        fi.insert("fulfillment_id".into(), json!(fid));
        let q = dec(fi.get("quantity"));
        money(&mut fi, "quantity", q);
        wdb::insert(&mut *conn, "fulfillment_item", &fi).await?;
    }

    let mut level_ids = Vec::new();
    for (item, loc, adj) in &adjustments {
        adjust_level(conn, item, loc, *adj, D::ZERO).await?;
        if let Some(id) = sqlx::query_scalar::<_, String>("select id from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null limit 1")
            .bind(item)
            .bind(loc)
            .fetch_optional(&mut *conn)
            .await?
        {
            level_ids.push(id);
        }
    }
    for r in &to_delete {
        sqlx::query("update reservation_item set deleted_at = now(), updated_at = now() where id = $1").bind(&r.id).execute(&mut *conn).await?;
        adjust_level(conn, &r.inventory_item_id, &r.location_id, D::ZERO, -r.quantity).await?;
    }
    for (r, remaining) in &to_update {
        let loc = input.location_id.clone().unwrap_or_else(|| r.location_id.clone());
        let mut ch = Obj::new();
        money(&mut ch, "quantity", *remaining);
        ch.insert("location_id".into(), json!(loc));
        wdb::force_update(&mut *conn, "reservation_item", &r.id, &ch).await?;
        adjust_level(conn, &r.inventory_item_id, &loc, D::ZERO, *remaining - r.quantity).await?;
    }

    // Změna objednávky (`registerOrderFulfillmentStep`).
    let actions = input.items.iter().map(|(id, q)| Action::item("FULFILL_ITEM", "fulfillment", &fid, id, q.clone())).collect();
    change::register(conn, NewChange { order_id: order_id.into(), created_by: input.created_by.clone(), actions, ..Default::default() }).await?;
    // Odkaz objednávka ↔ expedice.
    let mut link = Obj::new();
    link.insert("id".into(), json!(ids::entity_id("ordful")));
    link.insert("order_id".into(), json!(order_id));
    link.insert("fulfillment_id".into(), json!(fid));
    wdb::insert(&mut *conn, "order_fulfillment", &link).await?;
    tx.commit().await?;
    Ok(Fulfilled {
        fulfillment_id: fid,
        level_ids,
        reservations_deleted: to_delete.into_iter().map(|r| r.id).collect(),
        reservations_updated: to_update.into_iter().map(|(r, _)| r.id).collect(),
    })
}

// ── expedice objednávky (čtení) ─────────────────────────────────────────────────

#[derive(Clone, Debug)]
pub struct FulfillmentRow {
    pub row: Obj,
    /// (`line_item_id`, `inventory_item_id`, množství)
    pub items: Vec<(String, Option<String>, D)>,
}

/// Expedice objednávky (přes odkaz `order_fulfillment`).
pub async fn order_fulfillment(conn: &mut PgConnection, order_id: &str, fulfillment_id: &str) -> ApiResult<Option<FulfillmentRow>> {
    let row = sqlx::query(
        "select f.* from fulfillment f join order_fulfillment ofu on ofu.fulfillment_id = f.id and ofu.deleted_at is null
          where ofu.order_id = $1 and f.id = $2 and f.deleted_at is null",
    )
    .bind(order_id)
    .bind(fulfillment_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let items = sqlx::query("select * from fulfillment_item where fulfillment_id = $1 and deleted_at is null order by ctid")
        .bind(fulfillment_id)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(|r| {
            let m = row_json(r);
            (s(&m, "line_item_id").unwrap_or_default().to_string(), s(&m, "inventory_item_id").map(str::to_string), totals::get(&m, "quantity"))
        })
        .collect();
    Ok(Some(FulfillmentRow { row: row_json(&row), items }))
}

/// Položky akce nad expedicí (`prepareRegisterShipmentData` a spol.): jedna za řádek,
/// množství z položky expedice, u variant se skladovými položkami děleno
/// `required_quantity` (bignumber → v `details` řetězec).
fn items_of_fulfillment(f: &FulfillmentRow, lines: &[Line], only_managed: bool) -> Vec<(String, Value)> {
    let mut seen: Vec<String> = Vec::new();
    for (li, _, _) in &f.items {
        if !seen.contains(li) {
            seen.push(li.clone());
        }
    }
    seen.into_iter()
        .map(|li| {
            let (_, inv, q) = f.items.iter().find(|(l, _, _)| *l == li).cloned().unwrap_or_default();
            let line = lines.iter().find(|l| l.id == li);
            let iitems = line.filter(|l| !only_managed || l.manage_inventory).map(|l| l.inventory_items.clone()).unwrap_or_default();
            if !iitems.is_empty() {
                let req = iitems.iter().find(|i| Some(&i.0) == inv.as_ref()).map(|i| i.1).unwrap_or(D::ONE);
                (li, qty_value(totals::div(q, req), true))
            } else {
                (li, qty_value(q, false))
            }
        })
        .collect()
}

// ── createOrderShipmentWorkflow ─────────────────────────────────────────────────

pub async fn create_shipment(pool: &PgPool, order_id: &str, fulfillment_id: &str, input_items: &[String], labels: &[Obj], created_by: Option<String>) -> ApiResult<()> {
    let mut tx = pool.begin().await?;
    let conn = &mut *tx;
    let status: Option<String> = sqlx::query_scalar(r#"select status::text from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(&mut *conn).await?;
    let Some(status) = status else { return Err(order_not_found(order_id)) };
    if status == "canceled" {
        return Err(ApiError::Invalid(format!("Order with id {order_id} has been canceled.")));
    }
    let lines = lines(conn, order_id).await?;
    let missing: Vec<&str> = input_items.iter().map(String::as_str).filter(|id| !lines.iter().any(|l| l.id == *id)).collect();
    if !missing.is_empty() {
        return Err(ApiError::Invalid(format!("Items with ids {} does not exist in order with id {order_id}.", missing.join(", "))));
    }
    // `createShipmentValidateOrder`: obyčejná `Error` → 500.
    let Some(f) = order_fulfillment(conn, order_id, fulfillment_id).await? else {
        return Err(ApiError::Other(anyhow::anyhow!("Fulfillment with id {fulfillment_id} not found in the order")));
    };
    // `validateShipmentStep`.
    if !f.row.get("shipped_at").is_none_or(Value::is_null) {
        return Err(ApiError::NotAllowed("Shipment has already been created".into()));
    }
    if !f.row.get("canceled_at").is_none_or(Value::is_null) {
        return Err(ApiError::NotAllowed("Cannot create shipment for a canceled fulfillment".into()));
    }
    if f.row.get("shipping_option_id").is_none_or(Value::is_null) {
        return Err(ApiError::NotAllowed("Cannot create shipment without a Shipping Option".into()));
    }
    let mut ch = Obj::new();
    ch.insert("shipped_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    ch.insert("marked_shipped_by".into(), json!(created_by));
    wdb::force_update(&mut *conn, "fulfillment", fulfillment_id, &ch).await?;
    // Medusa (`updateFulfillmentWorkflow({ labels: input.labels ?? [] })`) štítky expedice
    // nahradí seznamem z odeslání — bez štítků v požadavku tak zmizel i štítek z podání
    // a karta „Zásilka u České pošty“ pak ukazovala „Bez štítku“ (test 12. 12.).
    // Tady se štítky nahrazují, jen když odeslání nějaké nese; jinak zůstanou.
    if !labels.is_empty() {
        sqlx::query("delete from fulfillment_label where fulfillment_id = $1").bind(fulfillment_id).execute(&mut *conn).await?;
    }
    for l in labels {
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("fulla")));
        x.insert("fulfillment_id".into(), json!(fulfillment_id));
        for k in ["tracking_number", "tracking_url", "label_url"] {
            x.insert(k.into(), l.get(k).cloned().unwrap_or(Value::Null));
        }
        wdb::insert(&mut *conn, "fulfillment_label", &x).await?;
    }
    let actions = items_of_fulfillment(&f, &lines, false).into_iter().map(|(id, q)| Action::item("SHIP_ITEM", "fulfillment", fulfillment_id, &id, q)).collect();
    change::register(conn, NewChange { order_id: order_id.into(), created_by, actions, ..Default::default() }).await?;
    tx.commit().await?;
    Ok(())
}

// ── markOrderFulfillmentAsDeliveredWorkflow ─────────────────────────────────────

pub async fn mark_delivered(pool: &PgPool, order_id: &str, fulfillment_id: &str) -> ApiResult<()> {
    let mut tx = pool.begin().await?;
    let conn = &mut *tx;
    // `get-fulfillment` (throwIfKeyNotFound) jde před objednávkou.
    let exists: bool = sqlx::query_scalar("select exists(select 1 from fulfillment where id = $1 and deleted_at is null)").bind(fulfillment_id).fetch_one(&mut *conn).await?;
    if !exists {
        return Err(ApiError::NotFound(format!("Fulfillment id not found: {fulfillment_id}")));
    }
    let status: Option<String> = sqlx::query_scalar(r#"select status::text from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(&mut *conn).await?;
    let Some(status) = status else { return Err(order_not_found(order_id)) };
    if status == "canceled" {
        return Err(ApiError::Invalid(format!("Order with id {order_id} has been canceled.")));
    }
    let Some(f) = order_fulfillment(conn, order_id, fulfillment_id).await? else {
        return Err(ApiError::Invalid(format!("Fulfillment with id {fulfillment_id} not found in the order")));
    };
    // `validateFulfillmentDeliverabilityStep`.
    if !f.row.get("canceled_at").is_none_or(Value::is_null) {
        return Err(ApiError::NotAllowed("Cannot deliver an already canceled fulfillment".into()));
    }
    if !f.row.get("delivered_at").is_none_or(Value::is_null) {
        return Err(ApiError::NotAllowed("Fulfillment has already been marked delivered".into()));
    }
    let lines = lines(conn, order_id).await?;
    let mut ch = Obj::new();
    ch.insert("delivered_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    wdb::force_update(&mut *conn, "fulfillment", fulfillment_id, &ch).await?;
    let actions = items_of_fulfillment(&f, &lines, false).into_iter().map(|(id, q)| Action::item("DELIVER_ITEM", "fulfillment", fulfillment_id, &id, q)).collect();
    change::register(conn, NewChange { order_id: order_id.into(), actions, ..Default::default() }).await?;
    tx.commit().await?;
    Ok(())
}

// ── cancelOrderFulfillmentWorkflow ──────────────────────────────────────────────

pub struct Canceled {
    pub level_ids: Vec<String>,
    pub reservations_created: Vec<String>,
    pub reservations_updated: Vec<String>,
}

pub async fn cancel_fulfillment(pool: &PgPool, order_id: &str, fulfillment_id: &str) -> ApiResult<Canceled> {
    let mut tx = pool.begin().await?;
    let conn = &mut *tx;
    let status: Option<String> = sqlx::query_scalar(r#"select status::text from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(&mut *conn).await?;
    let Some(status) = status else { return Err(order_not_found(order_id)) };
    if status == "canceled" {
        return Err(ApiError::Invalid(format!("Order with id {order_id} has been canceled.")));
    }
    let Some(f) = order_fulfillment(conn, order_id, fulfillment_id).await? else {
        return Err(ApiError::Invalid(format!("Fulfillment with id {fulfillment_id} not found in the order")));
    };
    if !f.row.get("canceled_at").is_none_or(Value::is_null) {
        return Err(ApiError::NotAllowed("The fulfillment is already canceled".into()));
    }
    if !f.row.get("shipped_at").is_none_or(Value::is_null) {
        return Err(ApiError::NotAllowed("The fulfillment has already been shipped. Shipped fulfillments cannot be canceled".into()));
    }
    let provider = s(&f.row, "provider_id").unwrap_or_default().to_string();
    let lines = lines(conn, order_id).await?;
    let mut missing: Vec<&str> = Vec::new();
    for (li, _, _) in &f.items {
        if !lines.iter().any(|l| l.id == *li) && !missing.contains(&li.as_str()) {
            missing.push(li);
        }
    }
    if !missing.is_empty() {
        return Err(ApiError::Invalid(format!("Items with ids {} does not exist in order with id {order_id}.", missing.join(", "))));
    }
    // Poskytovatel musí být registrovaný (ruční `manual_` storno nic nedělá).
    if !["pickup_", "ceska-posta-fulfillment_", "packeta_", "manual_"].iter().any(|p| provider.starts_with(p)) {
        return Err(ApiError::Other(anyhow::anyhow!("Fulfillment provider {provider} is not registered")));
    }
    let location = s(&f.row, "location_id").unwrap_or_default().to_string();
    let line_ids: Vec<String> = f.items.iter().map(|(l, _, _)| l.clone()).collect();
    let res = reservations(conn, &line_ids).await?;
    // Všechno, co by Rust poslalo Meduse, napřed — volání dopravce už nejde vzít zpět.
    for (li, inv, _) in &f.items {
        let (Some(inv), Some(line)) = (inv, lines.iter().find(|l| l.id == *li)) else { continue };
        if line.inventory_items.iter().any(|i| i.0 == *inv) && !level_exists(conn, inv, &location).await? {
            return Err(level_not_found(inv, &location));
        }
    }
    // `cancelFulfillment` poskytovatele: Zásilkovna `cancelPacket` (chyba = nic se nezruší);
    // Česká pošta storno v nAPI nemá — podaná zásilka se jen nepředá při svozu.
    let data = f.row.get("data").cloned().unwrap_or(Value::Null);
    if provider.starts_with("packeta_") {
        // Záměrná odchylka: Medusa volá poskytovatele až posledním krokem workflow; po jeho chybě
        // kompenzace doběhne jen někdy (naměřeno: jednou zůstane potvrzená změna objednávky
        // `CANCEL_ITEM_FULFILLMENT` s novou verzí, jindy jen `updated_at`). Rust při chybě nezapíše nic.
        super::carriers::packeta_cancel(&reqwest::Client::new(), &data).await?;
    } else if data.get("mode").and_then(Value::as_str) == Some("api") {
        tracing::warn!(
            "[ceska-posta] Zásilka {} je u České pošty podaná a API pro storno nemá. Nepředávej ji při svozu; pokud už odešla, řeš ji v portálu ČP.",
            data.get("parcel_code").and_then(serde_json::Value::as_str).unwrap_or("?")
        );
    }
    let mut out = Canceled { level_ids: vec![], reservations_created: vec![], reservations_updated: vec![] };
    for (li, inv, q) in &f.items {
        let Some(inv) = inv else { continue };
        let Some(line) = lines.iter().find(|l| l.id == *li) else { continue };
        if !line.inventory_items.iter().any(|i| i.0 == *inv) {
            continue;
        }
        if !level_exists(conn, inv, &location).await? {
            return Err(level_not_found(inv, &location));
        }
        match res.iter().find(|r| r.inventory_item_id == *inv && r.line_item_id == *li) {
            None => {
                let id = ids::entity_id("resitem");
                let mut r = Obj::new();
                r.insert("id".into(), json!(id));
                r.insert("inventory_item_id".into(), json!(inv));
                r.insert("location_id".into(), json!(location));
                money(&mut r, "quantity", *q);
                r.insert("line_item_id".into(), json!(li));
                r.insert("allow_backorder".into(), json!(line.allow_backorder));
                wdb::insert(&mut *conn, "reservation_item", &r).await?;
                adjust_level(conn, inv, &location, D::ZERO, *q).await?;
                out.reservations_created.push(id);
            }
            Some(r) => {
                let mut ch = Obj::new();
                money(&mut ch, "quantity", r.quantity + *q);
                wdb::force_update(&mut *conn, "reservation_item", &r.id, &ch).await?;
                adjust_level(conn, inv, &r.location_id, D::ZERO, *q).await?;
                out.reservations_updated.push(r.id.clone());
            }
        }
        adjust_level(conn, inv, &location, *q, D::ZERO).await?;
        if let Some(id) = sqlx::query_scalar::<_, String>("select id from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null limit 1")
            .bind(inv)
            .bind(&location)
            .fetch_optional(&mut *conn)
            .await?
        {
            out.level_ids.push(id);
        }
    }
    let actions = items_of_fulfillment(&f, &lines, true).into_iter().map(|(id, q)| Action::item("CANCEL_ITEM_FULFILLMENT", "fulfillment", fulfillment_id, &id, q)).collect();
    change::register(conn, NewChange { order_id: order_id.into(), actions, ..Default::default() }).await?;
    let mut ch = Obj::new();
    ch.insert("canceled_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    wdb::force_update(&mut *conn, "fulfillment", fulfillment_id, &ch).await?;
    tx.commit().await?;
    Ok(out)
}

// ── cancelOrderWorkflow ─────────────────────────────────────────────────────────

/// Poskytovatelé plateb, jejichž `cancelPayment` jen přidá `canceled: true` do dat.
const LOCAL_PAY: &[&str] = &["pp_dobirka_ceska-posta", "pp_osobni-odber_pickup", "pp_system_default"];

pub struct OrderCanceled {
    pub reservations_deleted: Vec<String>,
}

/// Zrušení objednávky (`cancelOrderWorkflow`). Zachycené platby vrátí celé
/// (`refundCapturedPaymentsWorkflow` → `refund_payments`, chyba poskytovatele zrušení
/// nezastaví) a dobropisová řádka je JEDNA na součet skutečně vrácených částek (ne řádka
/// za vratku jako u `refundPaymentWorkflow`). Nezachycené platby u brány (ComGate) zruší
/// poskytovatel (`cancelPaymentStep`). Vždy `Some` (`Option` jen kvůli volajícím).
pub async fn cancel_order(ctx: &crate::provoz::Ctx, order_id: &str, canceled_by: Option<String>) -> ApiResult<Option<OrderCanceled>> {
    let pool = &ctx.db;
    let Some(order) = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(pool).await? else {
        return Err(order_not_found(order_id));
    };
    let order = row_json(&order);
    match s(&order, "status") {
        Some("canceled") => return Err(ApiError::Invalid(format!("Order with id {order_id} has been canceled."))),
        Some("completed") => {
            return Err(ApiError::NotAllowed("Cannot cancel a completed order. Please use the return process to handle refunds or exchanges.".into()))
        }
        _ => {}
    }
    let open_fulfillment: bool = sqlx::query_scalar(
        "select exists(select 1 from order_fulfillment ofu join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null
          where ofu.order_id = $1 and ofu.deleted_at is null and f.canceled_at is null)",
    )
    .bind(order_id)
    .fetch_one(pool)
    .await?;
    if open_fulfillment {
        return Err(ApiError::NotAllowed("All fulfillments must be canceled before canceling an order".into()));
    }
    let collections: Vec<String> = sqlx::query_scalar(
        "select pc.id from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
          where opc.order_id = $1 and opc.deleted_at is null order by pc.id",
    )
    .bind(order_id)
    .fetch_all(pool)
    .await?;
    let payments: Vec<Obj> = sqlx::query("select p.* from payment p where p.payment_collection_id = any($1) and p.deleted_at is null order by p.id")
        .bind(&collections)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .collect();
    // Zachycené platby: zbytek (zachyceno − vráceno) k vrácení; nezachycené ke zrušení.
    let mut to_refund: Vec<(String, crate::cart::bn::Bn)> = Vec::new();
    let mut uncaptured: Vec<&Obj> = Vec::new();
    for p in &payments {
        let id = s(p, "id").unwrap_or_default();
        let caps = crate::checkout::dbx::rows(pool, "select * from capture where payment_id = $1 and deleted_at is null", id).await?;
        if caps.is_empty() {
            uncaptured.push(p);
            continue;
        }
        let refs = crate::checkout::dbx::rows(pool, "select * from refund where payment_id = $1 and deleted_at is null", id).await?;
        let bn = |r: &Obj| crate::checkout::payment::bn(r, "amount");
        let left = caps.iter().fold(crate::cart::bn::Bn::ZERO, |a, c| a.add(bn(c))).sub(refs.iter().fold(crate::cart::bn::Bn::ZERO, |a, r| a.add(bn(r))));
        if left.gt(&crate::cart::bn::Bn::ZERO) {
            to_refund.push((id.to_string(), left));
        }
    }
    // `cancelPaymentStep` u brány (ComGate: zrušení transakce) — volání ven před zápisy.
    let mut gateway_canceled: Vec<(String, Map<String, Value>)> = Vec::new();
    for p in uncaptured.iter().filter(|p| !LOCAL_PAY.contains(&s(p, "provider_id").unwrap_or_default())) {
        let data = p.get("data").cloned().unwrap_or(json!({}));
        let d = crate::checkout::providers::cancel(ctx, s(p, "provider_id").unwrap_or_default(), &data).await?;
        gateway_canceled.push((s(p, "id").unwrap_or_default().to_string(), d));
    }
    // `refundCapturedPaymentsWorkflow` (jen když je co vracet).
    let refunded = if to_refund.is_empty() { Vec::new() } else { crate::checkout::refunds::refund_payments(ctx, &to_refund, canceled_by.clone()).await? };
    let credit = refunded.iter().fold(D::ZERO, |a, (_, amount)| a + dec(Some(&amount.json())));

    let mut tx = pool.begin().await?;
    let conn = &mut *tx;
    // Rezervace položek pryč.
    let line_ids: Vec<String> = lines(conn, order_id).await?.into_iter().map(|l| l.id).collect();
    let res = reservations(conn, &line_ids).await?;
    for r in &res {
        sqlx::query("update reservation_item set deleted_at = now(), updated_at = now() where id = $1").bind(&r.id).execute(&mut *conn).await?;
        adjust_level(conn, &r.inventory_item_id, &r.location_id, D::ZERO, -r.quantity).await?;
    }
    // Nezachycené platby zrušit (`cancelPayment` poskytovatele: `data.canceled = true`).
    // Medusa zruší i zrušenou (bez záchytu) znovu — data zůstanou, čas se přepíše.
    for (pid, data) in &gateway_canceled {
        let mut ch = Obj::new();
        ch.insert("canceled_at".into(), json!(crate::db::iso(chrono::Utc::now())));
        ch.insert("data".into(), Value::Object(data.clone()));
        wdb::force_update(&mut *conn, "payment", pid, &ch).await?;
    }
    for p in uncaptured.iter().filter(|p| LOCAL_PAY.contains(&s(p, "provider_id").unwrap_or_default())) {
        let mut data = p.get("data").and_then(Value::as_object).cloned().unwrap_or_default();
        data.insert("canceled".into(), json!(true));
        let mut ch = Obj::new();
        ch.insert("canceled_at".into(), json!(crate::db::iso(chrono::Utc::now())));
        ch.insert("data".into(), Value::Object(data));
        wdb::force_update(&mut *conn, "payment", s(p, "id").unwrap_or_default(), &ch).await?;
    }
    // Dobropis vrácené částky (`createOrderRefundCreditLinesWorkflow`): vráceno po − před
    // u vrácených plateb (bez záchytu 0).
    let reference_id = collections.first().cloned();
    change::register(
        conn,
        NewChange {
            order_id: order_id.into(),
            change_type: Some("credit_line".into()),
            created_by: None,
            actions: vec![Action {
                action: "CREDIT_LINE_ADD".into(),
                reference: Some("payment_collection".into()),
                reference_id: reference_id.clone(),
                details: json!({}),
                amount: Some(credit),
                ..Default::default()
            }],
            ..Default::default()
        },
    )
    .await?;
    if !collections.is_empty() {
        sqlx::query("update payment_collection set status = 'canceled', updated_at = now() where id = any($1)").bind(&collections).execute(&mut *conn).await?;
    }
    sqlx::query(r#"update "order" set status = 'canceled', canceled_at = now(), updated_at = now() where id = $1"#).bind(order_id).execute(&mut *conn).await?;
    tx.commit().await?;
    Ok(Some(OrderCanceled { reservations_deleted: res.into_iter().map(|r| r.id).collect() }))
}
