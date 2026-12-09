//! Nativní vratky Medusy (`core-flows/order/workflows/return/*`) — zápisy modulu objednávek:
//! vratka (`return`, `return_item`), rozpracovaná změna objednávky (`order_change` + akce
//! `RETURN_ITEM`, `RECEIVE_RETURN_ITEM`, `RECEIVE_DAMAGED_RETURN_ITEM`, `SHIPPING_ADD`,
//! `CANCEL_RETURN_ITEM`), doprava vratky (`order_shipping_method` + `order_shipping` ve verzi
//! změny), potvrzení = nová verze objednávky (`change::confirm` / `register`), sklad při
//! přijetí (`adjustInventoryLevelsStep`) a platební kolekce (`createOrUpdateOrderPaymentCollection`).
//!
//! Společné pro reklamace a výměny (`claims.rs`, `exchanges.rs`): hledání rozpracované změny,
//! kontroly (`order-validation.ts`), zápis a úprava akcí.
//!
//! Pasti (změřeno proti Meduse):
//! - **úprava nebo měkké smazání akce vynuluje `return_id`** (háček `onInit_OrderChangeAction`:
//!   načtená akce bez `claim_id` / `exchange_id` si `return_id` vezme z nenačtené změny = `null`);
//!   nepovedená úprava (náhled odmítne) ho vynuluje taky — kompenzace zapíše akci znovu,
//! - chyba náhledu po zápisu akcí = kompenzace (akce natvrdo pryč); Rust akce napřed ověří
//!   nad objednávkou v paměti a nic nezapíše,
//! - `DELETE …/dismiss-items/:action_id` volá v Meduse odebrání **vyžádané** položky
//!   (`removeItemReturnActionWorkflow`) — u akce přijetí tedy vždy 500,
//! - chyby `throw new Error(…)` (ne `MedusaError`) jsou 500 „An unknown error occurred.“,
//! - potvrzení přepíše souhrn staré verze (`pending_difference` po `decorateCartTotals`
//!   načtené objednávky, viz `change::apply`).

use rust_decimal::Decimal as D;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, PgPool};

use super::change::{self, money, Obj};
use crate::{
    admin::write::wdb,
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    store::orders::totals::{self, dec},
};

pub fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

fn unknown(msg: String) -> ApiError {
    ApiError::Other(anyhow::anyhow!(msg))
}

// ── načtení ─────────────────────────────────────────────────────────────────────

/// Vratka (`useRemoteQueryStep` s `throw_if_key_not_found`).
pub async fn load_return(conn: &mut PgConnection, id: &str) -> ApiResult<Obj> {
    let r = sqlx::query(r#"select * from "return" where id = $1 and deleted_at is null"#).bind(id).fetch_optional(&mut *conn).await?;
    r.map(|r| row_json(&r)).ok_or_else(|| ApiError::NotFound(format!("Return id not found: {id}")))
}

pub async fn load_order(conn: &mut PgConnection, id: &str) -> ApiResult<Obj> {
    let r = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(id).fetch_optional(&mut *conn).await?;
    r.map(|r| row_json(&r)).ok_or_else(|| ApiError::NotFound(format!("Order id not found: {id}")))
}

/// Rozpracovaná změna objednávky navázaná na vratku / reklamaci / výměnu (`key` = sloupec).
pub async fn active_change(conn: &mut PgConnection, order_id: &str, key: &str, id: &str) -> ApiResult<Option<Obj>> {
    let col = match key {
        "return_id" | "claim_id" | "exchange_id" => key,
        _ => return Ok(None),
    };
    let r = sqlx::query(&format!(
        "select * from order_change where order_id = $1 and {col} = $2 and status::text in ('pending', 'requested') and deleted_at is null order by id limit 1"
    ))
    .bind(order_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(r.map(|r| row_json(&r)))
}

/// Akce změny (nesmazané, podle `ordering`).
pub async fn actions_of(conn: &mut PgConnection, change_id: &str) -> ApiResult<Vec<Obj>> {
    Ok(sqlx::query("select * from order_change_action where order_change_id = $1 and deleted_at is null order by ordering")
        .bind(change_id)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(row_json)
        .collect())
}

/// Id položek aktuální verze objednávky (`items.*`).
pub async fn order_item_ids(conn: &mut PgConnection, order_id: &str) -> ApiResult<Vec<String>> {
    Ok(sqlx::query_scalar(
        r#"select oi.item_id from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version where oi.order_id = $1 and oi.deleted_at is null order by oi.ctid"#,
    )
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await?)
}

// ── kontroly (`order-validation.ts`) ────────────────────────────────────────────

pub fn throw_if_cancelled(o: &Obj, kind: &str) -> ApiResult<()> {
    if o.get("canceled_at").is_some_and(|v| !v.is_null()) {
        return Err(ApiError::Invalid(format!("{kind} with id {} has been canceled.", s(o, "id").unwrap_or_default())));
    }
    Ok(())
}

pub fn throw_if_change_not_active(c: &Option<Obj>) -> ApiResult<&Obj> {
    let Some(c) = c else { return Err(ApiError::Invalid("An active Order Change is required to proceed".into())) };
    if ["canceled_at", "confirmed_at", "declined_at"].iter().any(|k| c.get(*k).is_some_and(|v| !v.is_null())) {
        return Err(ApiError::Invalid(format!("Order change {} is not active to be modified", s(c, "id").unwrap_or_default())));
    }
    Ok(c)
}

pub fn throw_if_items_not_in(have: &[String], input: &[String], what: &str, id: &str) -> ApiResult<()> {
    let diff: Vec<&String> = input.iter().filter(|i| !have.contains(i)).collect();
    if !diff.is_empty() {
        let list = diff.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ");
        return Err(ApiError::Invalid(format!("Items with ids {list} does not exist in {what} with id {id}.")));
    }
    Ok(())
}

/// `validateReturnReasons`: existují a nejsou nadřazené.
pub async fn validate_reasons(conn: &mut PgConnection, order_id: &str, reasons: &[String]) -> ApiResult<()> {
    if reasons.is_empty() {
        return Ok(());
    }
    let rows = sqlx::query(
        "select r.id, exists(select 1 from return_reason c where c.parent_return_reason_id = r.id and c.deleted_at is null) as nested from return_reason r where r.id = any($1) and r.deleted_at is null",
    )
    .bind(reasons)
    .fetch_all(&mut *conn)
    .await?;
    use sqlx::Row;
    let found: Vec<String> = rows.iter().map(|r| r.get::<String, _>("id")).collect();
    let missing: Vec<&String> = reasons.iter().filter(|r| !found.contains(r)).collect();
    if !missing.is_empty() {
        return Err(ApiError::Invalid(format!("Return reason with id {} does not exists.", missing.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", "))));
    }
    let nested: Vec<String> = rows.iter().filter(|r| r.get::<bool, _>("nested")).map(|r| r.get::<String, _>("id")).collect();
    if !nested.is_empty() {
        return Err(ApiError::Invalid(format!("Cannot apply return reason with id {} to order with id {order_id}. Return reason has nested reasons.", nested.join(", "))));
    }
    Ok(())
}

// ── akce změny ──────────────────────────────────────────────────────────────────

/// Nová akce (`createOrderChangeActionsWorkflow`).
#[derive(Clone, Debug, Default)]
pub struct NewAction {
    pub action: String,
    pub reference: Option<String>,
    pub reference_id: Option<String>,
    pub details: Value,
    pub internal_note: Option<String>,
    pub amount: Option<D>,
    pub return_id: Option<String>,
    pub claim_id: Option<String>,
    pub exchange_id: Option<String>,
}

/// Řádek akce tak, jak ho zapíše `addOrderAction_` + háček `onInit_OrderChangeAction`
/// (verze a objednávka ze změny, `claim_id` / `exchange_id` ze změny, když chybí; bez nich
/// `return_id` = vratka změny).
pub fn action_row(change: &Obj, a: &NewAction) -> Obj {
    let mut r = Obj::new();
    r.insert("id".into(), json!(ids::entity_id("ordchact")));
    r.insert("order_change_id".into(), change.get("id").cloned().unwrap_or(Value::Null));
    r.insert("order_id".into(), change.get("order_id").cloned().unwrap_or(Value::Null));
    r.insert("version".into(), change.get("version").cloned().unwrap_or(Value::Null));
    r.insert("reference".into(), json!(a.reference));
    r.insert("reference_id".into(), json!(a.reference_id));
    r.insert("action".into(), json!(a.action));
    r.insert("details".into(), if a.details.is_null() { json!({}) } else { a.details.clone() });
    r.insert("internal_note".into(), json!(a.internal_note));
    match a.amount {
        Some(d) => money(&mut r, "amount", d),
        None => {
            r.insert("amount".into(), Value::Null);
            r.insert("raw_amount".into(), Value::Null);
        }
    }
    let claim = a.claim_id.clone().or_else(|| s(change, "claim_id").map(str::to_string));
    let exchange = a.exchange_id.clone().or_else(|| s(change, "exchange_id").map(str::to_string));
    let ret = if claim.is_none() && exchange.is_none() { s(change, "return_id").map(str::to_string) } else { a.return_id.clone() };
    r.insert("claim_id".into(), json!(claim));
    r.insert("exchange_id".into(), json!(exchange));
    r.insert("return_id".into(), json!(ret));
    r.insert("applied".into(), json!(false));
    r
}

pub async fn insert_actions(conn: &mut PgConnection, rows: &[Obj]) -> ApiResult<()> {
    for r in rows {
        wdb::insert(&mut *conn, "order_change_action", r).await?;
    }
    Ok(())
}

/// `return_id` po načtení akce (`onInit`): bez reklamace a výměny `null`.
fn reinit_return_id(row: &Obj, ch: &mut Obj) {
    let none = |k: &str| row.get(k).is_none_or(Value::is_null);
    if none("claim_id") && none("exchange_id") {
        ch.insert("return_id".into(), Value::Null);
    }
}

/// `updateOrderChangeActionsStep` nad jednou akcí (+ háček `onInit`).
pub async fn update_action(conn: &mut PgConnection, row: &Obj, mut changes: Obj) -> ApiResult<()> {
    reinit_return_id(row, &mut changes);
    wdb::update(&mut *conn, "order_change_action", row, &changes).await?;
    Ok(())
}

/// `deleteOrderChangeActionsStep` (měkce, + háček `onInit`).
pub async fn soft_delete_action(conn: &mut PgConnection, row: &Obj) -> ApiResult<()> {
    let mut ch = Obj::new();
    reinit_return_id(row, &mut ch);
    let now = crate::db::iso(chrono::Utc::now());
    ch.insert("deleted_at".into(), json!(now));
    wdb::force_update(&mut *conn, "order_change_action", s(row, "id").unwrap_or_default(), &ch).await?;
    Ok(())
}

/// Ověří akce změny nad objednávkou v paměti (náhled by je odmítl → Medusa zápis vrátí).
/// `rows` = všechny akce změny po zamýšlené úpravě (podle `ordering`).
pub async fn validate_preview(pool: &PgPool, order_id: &str, rows: &[Obj]) -> ApiResult<()> {
    let Some(mut calc) = super::preview::base(pool, order_id).await? else { return Ok(()) };
    for r in rows {
        change::run(&mut calc, &super::preview::action_of(r))?;
    }
    Ok(())
}

// ── doprava vratky / reklamace / výměny ─────────────────────────────────────────

/// Cena volby dopravy s pevnou cenou v měně (`calculated_price` bez pravidel). `None` =
/// volba s počítanou cenou (→ Medusa).
pub async fn flat_option_price(conn: &mut PgConnection, option_id: &str, currency: &str) -> ApiResult<Option<(String, D, bool)>> {
    let opt = sqlx::query("select name, price_type::text as price_type from shipping_option where id = $1 and deleted_at is null").bind(option_id).fetch_optional(&mut *conn).await?;
    let Some(opt) = opt else { return Err(ApiError::NotFound(format!("Shipping option with id: {option_id} was not found"))) };
    use sqlx::Row;
    if opt.get::<String, _>("price_type") != "flat" {
        return Ok(None);
    }
    let name: String = opt.get("name");
    let amount: Option<String> = sqlx::query_scalar(
        "select p.amount::text from shipping_option_price_set l join price p on p.price_set_id = l.price_set_id and p.deleted_at is null and p.price_list_id is null
          where l.shipping_option_id = $1 and l.deleted_at is null and lower(p.currency_code) = lower($2) and coalesce(p.rules_count, 0) = 0
          order by p.amount asc limit 1",
    )
    .bind(option_id)
    .bind(currency)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(amount) = amount else { return Ok(None) };
    let incl: Option<bool> = sqlx::query_scalar("select is_tax_inclusive from price_preference where attribute = 'currency_code' and value = $1 and deleted_at is null limit 1")
        .bind(currency)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(Some((name, dec(Some(&json!(amount))), incl.unwrap_or(false))))
}

/// `createOrderShippingMethods` (`prepareShippingMethod`): řádek metody + `order_shipping`
/// ve verzi změny. Vrací id metody.
#[allow(clippy::too_many_arguments)]
pub async fn create_shipping_method(
    conn: &mut PgConnection,
    order_id: &str,
    version: &Value,
    option_id: &str,
    name: &str,
    amount: D,
    custom: bool,
    tax_inclusive: bool,
    links: (Option<String>, Option<String>, Option<String>),
) -> ApiResult<String> {
    let id = ids::entity_id("ordsm");
    let mut sm = Obj::new();
    sm.insert("id".into(), json!(id));
    sm.insert("name".into(), json!(name));
    sm.insert("description".into(), Value::Null);
    money(&mut sm, "amount", amount);
    sm.insert("is_tax_inclusive".into(), json!(tax_inclusive));
    sm.insert("shipping_option_id".into(), json!(option_id));
    sm.insert("data".into(), json!({}));
    sm.insert("metadata".into(), Value::Null);
    sm.insert("is_custom_amount".into(), json!(custom));
    wdb::insert(&mut *conn, "order_shipping_method", &sm).await?;
    let mut os = Obj::new();
    os.insert("id".into(), json!(ids::entity_id("ordspmv")));
    os.insert("order_id".into(), json!(order_id));
    os.insert("version".into(), version.clone());
    os.insert("shipping_method_id".into(), json!(id));
    os.insert("return_id".into(), json!(links.0));
    os.insert("claim_id".into(), json!(links.1));
    os.insert("exchange_id".into(), json!(links.2));
    wdb::insert(&mut *conn, "order_shipping", &os).await?;
    Ok(id)
}

/// Cena volby pro dopravu vratky (`fetchShippingOptionForOrderWorkflow`) → (název, částka, s DPH).
/// Pevná cena = cena sady v měně objednávky (bez ceny → 500 jako `calculated_price` `null`
/// v Meduse); počítaná = `calculatePrice` poskytovatele s kontextem objednávky (všechny
/// řádky, doručovací adresa). Počítat umí jen Česká pošta — ostatní poskytovatelé metodu
/// nemají (výchozí `AbstractFulfillmentProviderService` vyhodí chybu → 500).
pub async fn option_price_for_order(conn: &mut PgConnection, option_id: &str, order_id: &str, currency: &str) -> ApiResult<(String, D, bool)> {
    let opt = sqlx::query("select name, price_type::text as price_type, provider_id, data from shipping_option where id = $1 and deleted_at is null")
        .bind(option_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(opt) = opt else { return Err(ApiError::NotFound(format!("Shipping option with id: {option_id} was not found"))) };
    let opt = row_json(&opt);
    if s(&opt, "price_type") != Some("calculated") {
        return flat_option_price(conn, option_id, currency).await?.ok_or_else(|| unknown("Cannot read properties of null (reading 'calculated_amount')".into()));
    }
    if !s(&opt, "provider_id").unwrap_or_default().starts_with("ceska-posta-fulfillment") {
        return Err(unknown("calculatePrice must be overridden by the child class".into()));
    }
    let items: Vec<Obj> = sqlx::query(
        r#"select li.id, li.product_id, li.variant_id, li.requires_shipping, li.metadata, oi.quantity::float8 as quantity
             from "order" o
             join order_item oi on oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where o.id = $1 order by li.created_at, li.id"#,
    )
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let country: Option<String> = sqlx::query_scalar(r#"select a.country_code from "order" o join order_address a on a.id = o.shipping_address_id where o.id = $1"#)
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await?
        .flatten();
    let data = opt.get("data").cloned().unwrap_or(Value::Null);
    let (amount, incl) = crate::cart::calc_shipping::calculate(&data, &items, country.as_deref()).map_err(unknown)?;
    Ok((s(&opt, "name").unwrap_or_default().to_string(), dec(Some(&crate::db::num_json(amount))), incl))
}

/// Cena sady volby v měně bez ohledu na typ ceny (`calculated_price` z ceníku, jak ji čte
/// `useRemoteQueryStep` u `custom_amount: null`). `None` = bez ceny.
async fn price_set_price(conn: &mut PgConnection, option_id: &str, currency: &str) -> ApiResult<Option<D>> {
    let amount: Option<String> = sqlx::query_scalar(
        "select p.amount::text from shipping_option_price_set l
           join shipping_option so on so.id = l.shipping_option_id and so.deleted_at is null
           join price p on p.price_set_id = l.price_set_id and p.deleted_at is null and p.price_list_id is null
          where l.shipping_option_id = $1 and l.deleted_at is null and lower(p.currency_code) = lower($2) and coalesce(p.rules_count, 0) = 0
          order by p.amount asc limit 1",
    )
    .bind(option_id)
    .bind(currency)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(amount.map(|a| dec(Some(&json!(a)))))
}

/// `deleteOrderShippingMethods` (měkce: metoda i její `order_shipping`).
pub async fn soft_delete_shipping_method(conn: &mut PgConnection, sm_id: &str) -> ApiResult<()> {
    wdb::soft_delete_ids(&mut *conn, "order_shipping_method", &[sm_id.to_string()]).await?;
    let os: Vec<String> = sqlx::query_scalar("select id from order_shipping where shipping_method_id = $1 and deleted_at is null").bind(sm_id).fetch_all(&mut *conn).await?;
    wdb::soft_delete_ids(&mut *conn, "order_shipping", &os).await?;
    Ok(())
}

// ── vratka ──────────────────────────────────────────────────────────────────────

/// Nová změna objednávky (`createOrderChangeStep`): verze `order.version + 1`, `pending`.
pub async fn create_change(conn: &mut PgConnection, order: &Obj, change_type: &str, link: (&str, &str), created_by: Option<&str>, description: Option<&str>, internal_note: Option<&str>) -> ApiResult<Obj> {
    let order_id = s(order, "id").unwrap_or_default();
    let active: Option<String> = sqlx::query_scalar("select id from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null limit 1")
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await?;
    if active.is_some() {
        return Err(ApiError::Invalid(format!("Order ({order_id}) already has an existing active order change")));
    }
    let version = order.get("version").and_then(Value::as_i64).unwrap_or(1) + 1;
    let mut c = Obj::new();
    c.insert("id".into(), json!(ids::entity_id("ordch")));
    c.insert("order_id".into(), json!(order_id));
    c.insert(link.0.into(), json!(link.1));
    c.insert("version".into(), json!(version));
    c.insert("change_type".into(), json!(change_type));
    c.insert("status".into(), json!("pending"));
    c.insert("description".into(), json!(description));
    c.insert("internal_note".into(), json!(internal_note));
    c.insert("created_by".into(), json!(created_by));
    wdb::insert(&mut *conn, "order_change", &c).await?;
    Ok(c)
}

/// Je na objednávce rozpracovaná změna? (`createOrderChange` ji odmítne.)
pub async fn has_active_change(conn: &mut PgConnection, order_id: &str) -> ApiResult<bool> {
    Ok(sqlx::query_scalar("select exists(select 1 from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null)")
        .bind(order_id)
        .fetch_one(&mut *conn)
        .await?)
}

pub struct BeginReturn {
    pub order_id: String,
    pub location_id: Option<String>,
    pub description: Option<String>,
    pub internal_note: Option<String>,
    pub metadata: Option<Value>,
    pub created_by: Option<String>,
}

/// `beginReturnOrderWorkflow` → id vratky.
pub async fn begin(conn: &mut PgConnection, b: &BeginReturn) -> ApiResult<String> {
    let order = load_order(conn, &b.order_id).await?;
    if s(&order, "status") == Some("canceled") {
        return Err(ApiError::Invalid(format!("Order with id {} has been canceled.", b.order_id)));
    }
    // Rozpracovaná změna: Medusa vratku založí a kompenzace ji smaže — nic nezůstane.
    if has_active_change(conn, &b.order_id).await? {
        return Err(ApiError::Invalid(format!("Order ({}) already has an existing active order change", b.order_id)));
    }
    let id = insert_return(conn, &order, b.location_id.as_deref(), b.metadata.clone(), b.created_by.as_deref(), None, None).await?;
    create_change(conn, &order, "return_request", ("return_id", &id), b.created_by.as_deref(), b.description.as_deref(), b.internal_note.as_deref()).await?;
    Ok(id)
}

/// `createReturnsStep` (řádek `return`, stav `open`, `order_version` = verze objednávky).
pub async fn insert_return(conn: &mut PgConnection, order: &Obj, location_id: Option<&str>, metadata: Option<Value>, created_by: Option<&str>, claim_id: Option<&str>, exchange_id: Option<&str>) -> ApiResult<String> {
    let id = ids::entity_id("return");
    let mut r = Obj::new();
    r.insert("id".into(), json!(id));
    r.insert("order_id".into(), order.get("id").cloned().unwrap_or(Value::Null));
    r.insert("order_version".into(), order.get("version").cloned().unwrap_or(json!(1)));
    r.insert("status".into(), json!("open"));
    r.insert("location_id".into(), json!(location_id));
    r.insert("metadata".into(), metadata.unwrap_or(Value::Null));
    r.insert("created_by".into(), json!(created_by));
    r.insert("claim_id".into(), json!(claim_id));
    r.insert("exchange_id".into(), json!(exchange_id));
    wdb::insert(&mut *conn, "return", &r).await?;
    Ok(id)
}

/// Kontext kroku vratky: vratka, objednávka, rozpracovaná změna (bez kontrol).
pub struct Ctx {
    pub ret: Obj,
    pub order: Obj,
    pub change: Option<Obj>,
}

pub async fn context(conn: &mut PgConnection, return_id: &str) -> ApiResult<Ctx> {
    let ret = load_return(conn, return_id).await?;
    let order_id = s(&ret, "order_id").unwrap_or_default().to_string();
    let order = load_order(conn, &order_id).await?;
    let change = active_change(conn, &order_id, "return_id", return_id).await?;
    Ok(Ctx { ret, order, change })
}

/// Vstupní položka (`{id, quantity, reason_id?, internal_note?, metadata?}`).
#[derive(Clone, Debug)]
pub struct InItem {
    pub id: String,
    pub quantity: Value,
    pub reason_id: Option<String>,
    pub internal_note: Option<String>,
    pub metadata: Option<Value>,
}

fn item_details(it: &InItem, with_reason: bool) -> Value {
    let mut d = Map::new();
    d.insert("reference_id".into(), json!(it.id));
    if with_reason {
        if let Some(r) = &it.reason_id {
            d.insert("reason_id".into(), json!(r));
        }
    }
    d.insert("quantity".into(), it.quantity.clone());
    if with_reason {
        if let Some(m) = &it.metadata {
            d.insert("metadata".into(), m.clone());
        }
    }
    Value::Object(d)
}

/// Zapíše nové akce po ověření nad náhledem (všechny akce změny + nové).
async fn add_checked(conn: &mut PgConnection, pool: &PgPool, change: &Obj, new: Vec<NewAction>) -> ApiResult<()> {
    let order_id = s(change, "order_id").unwrap_or_default().to_string();
    let mut all = actions_of(conn, s(change, "id").unwrap_or_default()).await?;
    let rows: Vec<Obj> = new.iter().map(|a| action_row(change, a)).collect();
    all.extend(rows.iter().cloned());
    validate_preview(pool, &order_id, &all).await?;
    insert_actions(conn, &rows).await
}

/// `requestItemReturnWorkflow`.
pub async fn request_items(conn: &mut PgConnection, pool: &PgPool, return_id: &str, items: &[InItem]) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let order_id = s(&c.order, "id").unwrap_or_default().to_string();
    let have = order_item_ids(conn, &order_id).await?;
    throw_if_items_not_in(&have, &items.iter().map(|i| i.id.clone()).collect::<Vec<_>>(), "order", &order_id)?;
    let reasons: Vec<String> = items.iter().filter_map(|i| i.reason_id.clone()).filter(|r| !r.is_empty()).collect();
    validate_reasons(conn, &order_id, &reasons).await?;
    let new = items
        .iter()
        .map(|it| NewAction {
            action: "RETURN_ITEM".into(),
            reference: Some("return".into()),
            reference_id: Some(return_id.into()),
            details: item_details(it, true),
            internal_note: it.internal_note.clone(),
            return_id: Some(return_id.into()),
            ..Default::default()
        })
        .collect();
    add_checked(conn, pool, &change, new).await?;
    Ok(order_id)
}

/// Najde akci změny podle id; chyby jako Medusa (`Error` → 500).
fn find_action<'a>(actions: &'a [Obj], action_id: &str, missing: String) -> ApiResult<&'a Obj> {
    actions.iter().find(|a| s(a, "id") == Some(action_id)).ok_or_else(|| unknown(missing))
}

/// `updateRequestItemReturnWorkflow`.
pub async fn update_request_item(conn: &mut PgConnection, pool: &PgPool, return_id: &str, action_id: &str, quantity: Option<Value>, reason_id: Option<Option<String>>, internal_note: Option<Option<String>>) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    let order_id = s(&c.order, "id").unwrap_or_default().to_string();
    // Změna se hledá jen podle objednávky (`claim_id: undefined` ve filtru).
    let change = sqlx::query("select * from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null order by id limit 1")
        .bind(&order_id)
        .fetch_optional(&mut *conn)
        .await?
        .map(|r| row_json(&r));
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    let action = find_action(&actions, action_id, format!("No request return found for return {return_id} in order change {change_id}"))?.clone();
    if s(&action, "action") != Some("RETURN_ITEM") {
        return Err(unknown(format!("Action {action_id} is not requesting item return")));
    }
    if let Some(Some(r)) = &reason_id {
        if !r.is_empty() {
            validate_reasons(conn, &order_id, std::slice::from_ref(r)).await?;
        }
    }
    let orig = action.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
    // `details` = `{quantity, reason_id}` sloučené do původních (JSON sloupec se slučuje).
    let mut details = orig.clone();
    let q = quantity.clone().filter(|v| !v.is_null()).or_else(|| orig.get("quantity").cloned());
    match q {
        Some(q) => details.insert("quantity".into(), q),
        None => details.remove("quantity"),
    };
    let reason = match &reason_id {
        Some(Some(r)) => Some(json!(r)),
        _ => orig.get("reason_id").cloned(),
    };
    match reason {
        Some(r) if !r.is_null() => details.insert("reason_id".into(), r),
        _ => details.remove("reason_id"),
    };
    let mut ch = Obj::new();
    ch.insert("details".into(), Value::Object(details));
    if let Some(n) = &internal_note {
        ch.insert("internal_note".into(), json!(n));
    }
    // Náhled s upravenou akcí; odmítne-li ho, Medusa akci vrátí (a `return_id` vynuluje).
    let mut after = action.clone();
    for (k, v) in &ch {
        after.insert(k.clone(), v.clone());
    }
    let all: Vec<Obj> = actions.iter().map(|a| if s(a, "id") == Some(action_id) { after.clone() } else { a.clone() }).collect();
    if let Err(e) = validate_preview(pool, &order_id, &all).await {
        update_action(conn, &action, Obj::new()).await?;
        return Err(e);
    }
    update_action(conn, &action, ch).await?;
    Ok(order_id)
}

/// `removeItemReturnActionWorkflow` (i `DELETE …/dismiss-items/:action_id`).
pub async fn remove_request_item(conn: &mut PgConnection, return_id: &str, action_id: &str) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    let action = find_action(&actions, action_id, format!("No request return found for return {return_id} in order change {change_id}"))?.clone();
    if s(&action, "action") != Some("RETURN_ITEM") {
        return Err(unknown(format!("Action {action_id} is not requesting item return")));
    }
    soft_delete_action(conn, &action).await?;
    let left: Vec<&Obj> = actions.iter().filter(|a| s(a, "id") != Some(action_id)).collect();
    // Bez vyžádaných položek pryč i doprava vratky a sklad vratky.
    if !left.iter().any(|a| s(a, "action") == Some("RETURN_ITEM")) {
        if let Some(ship) = left.iter().find(|a| s(a, "action") == Some("SHIPPING_ADD") && s(a, "return_id") == Some(return_id)) {
            let ship = (*ship).clone();
            soft_delete_action(conn, &ship).await?;
            if let Some(sm) = s(&ship, "reference_id") {
                soft_delete_shipping_method(conn, sm).await?;
            }
            let mut ch = Obj::new();
            ch.insert("location_id".into(), Value::Null);
            wdb::update(&mut *conn, "return", &c.ret, &ch).await?;
        }
    }
    Ok(s(&c.order, "id").unwrap_or_default().to_string())
}

/// `updateReturnWorkflow` (sklad, upozornění, metadata).
pub async fn update_return(conn: &mut PgConnection, return_id: &str, changes: Obj) -> ApiResult<String> {
    let ret = load_return(conn, return_id).await?;
    let order_id = s(&ret, "order_id").unwrap_or_default().to_string();
    let change = active_change(conn, &order_id, "return_id", return_id).await?;
    throw_if_cancelled(&ret, "Return")?;
    throw_if_change_not_active(&change)?;
    if !changes.is_empty() {
        wdb::force_update(&mut *conn, "return", return_id, &changes).await?;
    }
    Ok(order_id)
}

/// `createReturnShippingMethodWorkflow` (cena volby pevná i počítaná, `option_price_for_order`).
pub async fn add_shipping(conn: &mut PgConnection, return_id: &str, option_id: &str, custom: Option<D>) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    let currency = s(&c.order, "currency_code").unwrap_or("czk").to_string();
    let order_id = s(&c.order, "id").unwrap_or_default().to_string();
    let (name, price, incl) = option_price_for_order(conn, option_id, &order_id, &currency).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let amount = custom.unwrap_or(price);
    let links = (Some(return_id.to_string()), s(&c.ret, "claim_id").map(str::to_string), s(&c.ret, "exchange_id").map(str::to_string));
    let sm = create_shipping_method(conn, &order_id, change.get("version").unwrap_or(&Value::Null), option_id, &name, amount, custom.is_some(), incl, links).await?;
    let row = action_row(
        &change,
        &NewAction {
            action: "SHIPPING_ADD".into(),
            reference: Some("order_shipping_method".into()),
            reference_id: Some(sm),
            amount: Some(amount),
            return_id: Some(return_id.into()),
            ..Default::default()
        },
    );
    insert_actions(conn, &[row]).await?;
    Ok(order_id)
}

/// `updateReturnShippingMethodWorkflow` s `custom_amount: null` (`rs/feat-admin`): cena volby
/// metody znovu (`calculated_price` v měně objednávky), akce i metoda s ní, metoda
/// `is_custom_amount: false`. Cena se čte z ceníku sady (`calculated_price` dotazem, ne
/// `calculatePrice` poskytovatele): bez ceny (počítaná volba po přepnutí, smazaná volba,
/// metoda bez volby) `option.calculated_price.calculated_amount` spadne → 500 bez zápisu.
pub async fn update_shipping_to_option(conn: &mut PgConnection, return_id: &str, action_id: &str, internal_note: Option<Option<String>>, metadata: Option<Value>) -> ApiResult<String> {
    let row = sqlx::query(
        r#"select sm.shipping_option_id, o.currency_code from order_change_action a
             join order_shipping_method sm on sm.id = a.reference_id
             join "order" o on o.id = a.order_id
            where a.id = $1 and a.deleted_at is null"#,
    )
    .bind(action_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        // Chybějící akce: chybu (`No shipping method found…`) vrátí běžná cesta.
        return update_shipping(conn, return_id, action_id, None, internal_note, metadata).await;
    };
    use sqlx::Row;
    let option: Option<String> = row.get("shipping_option_id");
    let currency: String = row.get("currency_code");
    let missing = || unknown("Cannot read properties of undefined (reading 'calculated_price')".into());
    let Some(option) = option else { return Err(missing()) };
    let Some(price) = price_set_price(conn, &option, &currency).await? else {
        let exists: bool = sqlx::query_scalar("select exists(select 1 from shipping_option where id = $1 and deleted_at is null)").bind(&option).fetch_one(&mut *conn).await?;
        return Err(if exists { unknown("Cannot read properties of null (reading 'calculated_amount')".into()) } else { missing() });
    };
    let order_id = update_shipping(conn, return_id, action_id, Some(price), internal_note, metadata).await?;
    sqlx::query("update order_shipping_method set is_custom_amount = false where id = (select reference_id from order_change_action where id = $1)").bind(action_id).execute(&mut *conn).await?;
    Ok(order_id)
}

/// `updateReturnShippingMethodWorkflow` s vlastní cenou.
pub async fn update_shipping(conn: &mut PgConnection, return_id: &str, action_id: &str, custom: Option<D>, internal_note: Option<Option<String>>, metadata: Option<Value>) -> ApiResult<String> {
    let ret = load_return(conn, return_id).await?;
    let order_id = s(&ret, "order_id").unwrap_or_default().to_string();
    let change = active_change(conn, &order_id, "return_id", return_id).await?;
    throw_if_cancelled(&ret, "Return")?;
    let change = throw_if_change_not_active(&change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    let action = find_action(&actions, action_id, format!("No shipping method found for return {return_id} in order change {change_id}"))?.clone();
    if s(&action, "action") != Some("SHIPPING_ADD") {
        return Err(unknown(format!("Action {action_id} is not adding a shipping method")));
    }
    let mut ach = Obj::new();
    match custom {
        Some(d) => money(&mut ach, "amount", d),
        None => {
            ach.insert("amount".into(), Value::Null);
            ach.insert("raw_amount".into(), Value::Null);
        }
    }
    if let Some(n) = internal_note {
        ach.insert("internal_note".into(), json!(n));
    }
    update_action(conn, &action, ach).await?;
    if let Some(sm_id) = s(&action, "reference_id") {
        if let Some(sm) = wdb::get(&mut *conn, "order_shipping_method", sm_id).await? {
            let mut ch = Obj::new();
            match custom {
                Some(d) => money(&mut ch, "amount", d),
                None => {
                    ch.insert("amount".into(), Value::Null);
                    ch.insert("raw_amount".into(), Value::Null);
                }
            }
            ch.insert("is_custom_amount".into(), json!(true));
            if let Some(m) = metadata {
                ch.insert("metadata".into(), m);
            }
            wdb::update(&mut *conn, "order_shipping_method", &sm, &ch).await?;
        }
    }
    Ok(order_id)
}

/// `removeReturnShippingMethodWorkflow`.
pub async fn remove_shipping(conn: &mut PgConnection, return_id: &str, action_id: &str) -> ApiResult<String> {
    let ret = load_return(conn, return_id).await?;
    let order_id = s(&ret, "order_id").unwrap_or_default().to_string();
    let change = active_change(conn, &order_id, "return_id", return_id).await?;
    throw_if_cancelled(&ret, "Return")?;
    let change = throw_if_change_not_active(&change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    let action = find_action(&actions, action_id, format!("No shipping method found for return {return_id} in order change {change_id}"))?.clone();
    if s(&action, "action") != Some("SHIPPING_ADD") {
        return Err(unknown(format!("Action {action_id} is not adding a shipping method")));
    }
    soft_delete_action(conn, &action).await?;
    if let Some(sm) = s(&action, "reference_id") {
        soft_delete_shipping_method(conn, sm).await?;
    }
    Ok(order_id)
}

/// Doprava vratky v rozpracované změně (`SHIPPING_ADD` s `return_id`) — potvrzení pak
/// zakládá vratnou expedici u poskytovatele (`confirm_with_return_shipping`).
pub async fn has_return_shipping(conn: &mut PgConnection, return_id: &str) -> ApiResult<bool> {
    Ok(sqlx::query_scalar(
        "select exists(select 1 from order_change_action a join order_change c on c.id = a.order_change_id and c.status::text in ('pending', 'requested') and c.deleted_at is null
          where a.action = 'SHIPPING_ADD' and a.return_id = $1 and a.deleted_at is null)",
    )
    .bind(return_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// Potvrzení vratky s dopravou vratky u poskytovatele projektu: `createReturnFulfillmentWorkflow`
/// založí adresu doručení (adresa skladu volby), poskytovatel pak vratnou expedici odmítne
/// a kompenzace vrátí všechno kromě té adresy — v DB zůstane osiřelý řádek
/// `fulfillment_address` a route vrátí 500. Registrovaní poskytovatelé jsou jen ti projektu
/// (Česká pošta, osobní odběr, Zásilkovna) a žádný `createReturnFulfillment` neumí (výchozí
/// metoda `AbstractFulfillmentProviderService` vyhodí chybu) — jiný v `fulfillment_provider`
/// není. `Ok(false)` = metoda bez volby (vratka se potvrdí bez expedice); smazaná volba →
/// `prepareFulfillmentData` spadne dřív, než cokoli zapíše (500).
pub async fn confirm_with_return_shipping(conn: &mut PgConnection, return_id: &str) -> ApiResult<bool> {
    let row = sqlx::query(
        r#"select so.provider_id, so.deleted_at as so_deleted_at, a.address_1, a.address_2, a.company, a.city, a.country_code, a.phone, a.province, a.postal_code
             from order_change_action act
             join order_change c on c.id = act.order_change_id and c.status::text in ('pending', 'requested') and c.deleted_at is null
             join order_shipping_method sm on sm.id = act.reference_id and sm.shipping_option_id is not null
             join shipping_option so on so.id = sm.shipping_option_id
             left join service_zone z on z.id = so.service_zone_id
             left join location_fulfillment_set lfs on lfs.fulfillment_set_id = z.fulfillment_set_id and lfs.deleted_at is null
             left join stock_location sl on sl.id = lfs.stock_location_id and sl.deleted_at is null
             left join stock_location_address a on a.id = sl.address_id
            where act.action = 'SHIPPING_ADD' and act.return_id = $1 and act.deleted_at is null
            order by act.ordering limit 1"#,
    )
    .bind(return_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(false) };
    let m = row_json(&row);
    if m.get("so_deleted_at").is_some_and(|v| !v.is_null()) {
        return Err(unknown("Cannot read properties of undefined (reading 'service_zone')".into()));
    }
    let mut a = Obj::new();
    a.insert("id".into(), json!(ids::entity_id("fuladdr")));
    for k in ["address_1", "address_2", "company", "city", "country_code", "phone", "province", "postal_code"] {
        a.insert(k.into(), m.get(k).cloned().unwrap_or(Value::Null));
    }
    a.insert("first_name".into(), Value::Null);
    a.insert("last_name".into(), Value::Null);
    a.insert("metadata".into(), Value::Null);
    wdb::insert(&mut *conn, "fulfillment_address", &a).await?;
    Ok(true)
}

/// `createReturnItemsFromActionsStep` → id založených řádků.
pub async fn create_return_items(conn: &mut PgConnection, return_id: &str, actions: &[&Obj]) -> ApiResult<Vec<String>> {
    let mut out = Vec::new();
    for a in actions {
        let d = a.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
        let id = ids::entity_id("retitem");
        let mut r = Obj::new();
        r.insert("id".into(), json!(id));
        r.insert("return_id".into(), json!(return_id));
        r.insert("item_id".into(), d.get("reference_id").cloned().unwrap_or(Value::Null));
        r.insert("reason_id".into(), d.get("reason_id").cloned().unwrap_or(Value::Null));
        money(&mut r, "quantity", dec(d.get("quantity")));
        r.insert("note".into(), a.get("internal_note").cloned().unwrap_or(Value::Null));
        r.insert("metadata".into(), d.get("metadata").cloned().filter(|v| !v.is_null()).unwrap_or(json!({})));
        wdb::insert(&mut *conn, "return_item", &r).await?;
        out.push(id);
    }
    Ok(out)
}

/// `confirmReturnRequestWorkflow` (bez dopravy vratky). Vrací id objednávky.
pub async fn confirm_request(conn: &mut PgConnection, return_id: &str, confirmed_by: Option<&str>) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    let items: Vec<&Obj> = actions.iter().filter(|a| s(a, "action") == Some("RETURN_ITEM")).collect();
    if items.is_empty() {
        return Err(ApiError::Invalid("Order return request should have at least 1 item".into()));
    }
    create_return_items(conn, return_id, &items).await?;
    let mut ch = Obj::new();
    ch.insert("status".into(), json!("requested"));
    ch.insert("requested_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    wdb::force_update(&mut *conn, "return", return_id, &ch).await?;
    change::confirm(conn, &change_id, confirmed_by).await?;
    Ok(s(&c.order, "id").unwrap_or_default().to_string())
}

/// `cancelReturnRequestWorkflow`: vratka, změna a její doprava měkce pryč.
pub async fn cancel_request(conn: &mut PgConnection, return_id: &str) -> ApiResult<()> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    wdb::soft_delete_ids(&mut *conn, "return", &[return_id.to_string()]).await?;
    soft_delete_change(conn, &change_id).await?;
    // `deleteOrderShippingMethods` dostane id AKCÍ (chyba Medusy) — žádná metoda se nesmaže.
    let _ = actions;
    Ok(())
}

/// `deleteOrderChangesStep`: změna i její akce měkce.
pub async fn soft_delete_change(conn: &mut PgConnection, change_id: &str) -> ApiResult<()> {
    wdb::soft_delete_ids(&mut *conn, "order_change", &[change_id.to_string()]).await?;
    let ids: Vec<String> = sqlx::query_scalar("select id from order_change_action where order_change_id = $1 and deleted_at is null").bind(change_id).fetch_all(&mut *conn).await?;
    wdb::soft_delete_ids(&mut *conn, "order_change_action", &ids).await?;
    Ok(())
}

/// `beginReceiveReturnWorkflow` → id objednávky.
pub async fn begin_receive(conn: &mut PgConnection, return_id: &str, description: Option<&str>, internal_note: Option<&str>) -> ApiResult<String> {
    let ret = load_return(conn, return_id).await?;
    let order_id = s(&ret, "order_id").unwrap_or_default().to_string();
    let order = load_order(conn, &order_id).await?;
    throw_if_cancelled(&order, "Order")?;
    throw_if_cancelled(&ret, "Return")?;
    create_change(conn, &order, "return_receive", ("return_id", return_id), None, description, internal_note).await?;
    Ok(order_id)
}

/// `receiveItemReturnRequestWorkflow` / `dismissItemReturnRequestWorkflow`.
pub async fn receive_items(conn: &mut PgConnection, pool: &PgPool, return_id: &str, items: &[InItem], damaged: bool) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let have: Vec<String> = sqlx::query_scalar("select item_id from return_item where return_id = $1 and deleted_at is null").bind(return_id).fetch_all(&mut *conn).await?;
    throw_if_items_not_in(&have, &items.iter().map(|i| i.id.clone()).collect::<Vec<_>>(), "Return", return_id)?;
    let new = items
        .iter()
        .map(|it| NewAction {
            action: if damaged { "RECEIVE_DAMAGED_RETURN_ITEM" } else { "RECEIVE_RETURN_ITEM" }.into(),
            reference: Some("return".into()),
            reference_id: Some(return_id.into()),
            details: item_details(it, false),
            internal_note: it.internal_note.clone(),
            return_id: Some(return_id.into()),
            ..Default::default()
        })
        .collect();
    add_checked(conn, pool, &change, new).await?;
    Ok(s(&c.order, "id").unwrap_or_default().to_string())
}

/// `updateReceiveItemReturnRequestWorkflow`.
pub async fn update_receive_item(conn: &mut PgConnection, pool: &PgPool, return_id: &str, action_id: &str, quantity: Option<Value>, internal_note: Option<Option<String>>) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let order_id = s(&c.order, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    let action = find_action(&actions, action_id, format!("No request return found for return {return_id} in order change {change_id}"))?.clone();
    if !matches!(s(&action, "action"), Some("RECEIVE_RETURN_ITEM" | "RECEIVE_DAMAGED_RETURN_ITEM")) {
        return Err(unknown(format!("Action {action_id} is not receiving an item return request")));
    }
    let orig = action.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut details = orig.clone();
    if let Some(q) = quantity.clone().filter(|v| !v.is_null()).or_else(|| orig.get("quantity").cloned()) {
        details.insert("quantity".into(), q);
    }
    let mut ch = Obj::new();
    ch.insert("details".into(), Value::Object(details));
    if let Some(n) = &internal_note {
        ch.insert("internal_note".into(), json!(n));
    }
    let mut after = action.clone();
    for (k, v) in &ch {
        after.insert(k.clone(), v.clone());
    }
    let all: Vec<Obj> = actions.iter().map(|a| if s(a, "id") == Some(action_id) { after.clone() } else { a.clone() }).collect();
    if let Err(e) = validate_preview(pool, &order_id, &all).await {
        update_action(conn, &action, Obj::new()).await?;
        return Err(e);
    }
    update_action(conn, &action, ch).await?;
    Ok(order_id)
}

/// `removeItemReceiveReturnActionWorkflow`.
pub async fn remove_receive_item(conn: &mut PgConnection, return_id: &str, action_id: &str) -> ApiResult<String> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = actions_of(conn, &change_id).await?;
    let action = find_action(&actions, action_id, format!("No request return found for return {return_id} in order change {change_id}"))?.clone();
    if !matches!(s(&action, "action"), Some("RECEIVE_RETURN_ITEM" | "RECEIVE_DAMAGED_RETURN_ITEM")) {
        return Err(unknown(format!("Action {action_id} is not receiving item return")));
    }
    soft_delete_action(conn, &action).await?;
    Ok(s(&c.order, "id").unwrap_or_default().to_string())
}

/// Výsledek potvrzení přijetí: id objednávky a změněné úrovně skladu (obnova obchodu).
pub struct Received {
    pub order_id: String,
    pub levels: Vec<String>,
}

/// `confirmReturnReceiveWorkflow`.
pub async fn confirm_receive(conn: &mut PgConnection, return_id: &str, confirmed_by: Option<&str>) -> ApiResult<Received> {
    let c = context(conn, return_id).await?;
    let order_id = s(&c.order, "id").unwrap_or_default().to_string();
    let location = s(&c.ret, "location_id").map(str::to_string);
    let items: Vec<Obj> = sqlx::query("select * from return_item where return_id = $1 and deleted_at is null order by id")
        .bind(return_id)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let change_actions = match &c.change {
        Some(ch) => actions_of(conn, s(ch, "id").unwrap_or_default()).await?,
        None => Vec::new(),
    };
    // Přijaté kusy podle varianty (jen nepoškozené) a změny řádků vratky.
    let mut by_variant: Vec<(String, D)> = Vec::new();
    let mut updates: Vec<(String, D, D)> = Vec::new(); // (item_id, received, damaged)
    for a in &change_actions {
        let kind = s(a, "action").unwrap_or_default();
        if !matches!(kind, "RECEIVE_RETURN_ITEM" | "RECEIVE_DAMAGED_RETURN_ITEM") {
            continue;
        }
        let d = a.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
        let item_id = d.get("reference_id").map(crate::body::js_string).unwrap_or_default();
        let q = dec(d.get("quantity"));
        if kind == "RECEIVE_RETURN_ITEM" {
            let variant: Option<String> = sqlx::query_scalar("select variant_id from order_line_item where id = $1").bind(&item_id).fetch_optional(&mut *conn).await?.flatten();
            if let Some(v) = variant.filter(|_| items.iter().any(|i| s(i, "item_id") == Some(item_id.as_str()))) {
                match by_variant.iter_mut().find(|(x, _)| *x == v) {
                    Some(e) => e.1 += q,
                    None => by_variant.push((v, q)),
                }
            }
        }
        let damaged = if kind == "RECEIVE_DAMAGED_RETURN_ITEM" { q } else { D::ZERO };
        match updates.iter_mut().find(|(i, _, _)| *i == item_id) {
            Some(e) => {
                e.1 += q;
                e.2 += damaged;
            }
            None => updates.push((item_id, q, damaged)),
        }
    }
    let all_received = items.iter().all(|it| {
        let item_id = s(it, "item_id").unwrap_or_default();
        let received = updates.iter().find(|(i, _, _)| i == item_id).map(|u| u.1).unwrap_or_else(|| totals::get(it, "received_quantity"));
        received == totals::get(it, "quantity")
    });
    // Sklad (`prepareInventoryUpdate`): spravované varianty musí mít úroveň na místě vratky.
    let mut adjust: Vec<(String, D)> = Vec::new();
    let mut managed = false;
    let mut stocked = false;
    for it in &items {
        let item_id = s(it, "item_id").unwrap_or_default();
        let links = sqlx::query(
            r#"select v.id as variant_id, v.manage_inventory, vi.inventory_item_id, vi.required_quantity, il.location_id
                 from order_line_item li join product_variant v on v.id = li.variant_id and v.deleted_at is null
                 left join product_variant_inventory_item vi on vi.variant_id = v.id and vi.deleted_at is null
                 left join inventory_level il on il.inventory_item_id = vi.inventory_item_id and il.deleted_at is null
                where li.id = $1"#,
        )
        .bind(item_id)
        .fetch_all(&mut *conn)
        .await?;
        use sqlx::Row;
        for l in links {
            if !l.get::<bool, _>("manage_inventory") {
                continue;
            }
            managed = true;
            if l.get::<Option<String>, _>("location_id") != location {
                continue;
            }
            stocked = true;
            let Some(inv) = l.get::<Option<String>, _>("inventory_item_id") else { continue };
            let variant: String = l.get("variant_id");
            let req: i32 = l.get::<Option<i32>, _>("required_quantity").unwrap_or(1);
            if !adjust.iter().any(|(i, _)| *i == inv) {
                if let Some((_, q)) = by_variant.iter().find(|(v, _)| *v == variant) {
                    adjust.push((inv, *q * D::from(req)));
                }
            }
        }
    }
    if managed && !stocked {
        return Err(unknown(format!("Cannot receive the Return at location {}", location.clone().unwrap_or_else(|| "undefined".into()))));
    }
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    // Vratka a její řádky.
    let mut rch = Obj::new();
    if all_received {
        rch.insert("status".into(), json!("received"));
        rch.insert("received_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    } else {
        rch.insert("status".into(), json!("partially_received"));
    }
    wdb::force_update(&mut *conn, "return", return_id, &rch).await?;
    for (item_id, received, damaged) in &updates {
        let Some(row) = items.iter().find(|i| s(i, "item_id") == Some(item_id.as_str())) else { continue };
        let mut ch = Obj::new();
        money(&mut ch, "received_quantity", *received);
        money(&mut ch, "damaged_quantity", *damaged);
        wdb::update(&mut *conn, "return_item", row, &ch).await?;
    }
    change::confirm(conn, s(&change, "id").unwrap_or_default(), confirmed_by).await?;
    let mut levels = Vec::new();
    for (inv, q) in &adjust {
        let loc = location.clone().unwrap_or_default();
        if super::fulfillment::adjust_level(&mut *conn, inv, &loc, *q, D::ZERO).await? {
            let id: Option<String> = sqlx::query_scalar("select id from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null limit 1")
                .bind(inv)
                .bind(&loc)
                .fetch_optional(&mut *conn)
                .await?;
            levels.extend(id);
        }
    }
    Ok(Received { order_id, levels })
}

/// `cancelReturnReceiveWorkflow`: změna přijetí měkce pryč.
pub async fn cancel_receive(conn: &mut PgConnection, return_id: &str) -> ApiResult<()> {
    let c = context(conn, return_id).await?;
    throw_if_cancelled(&c.order, "Order")?;
    throw_if_cancelled(&c.ret, "Return")?;
    let change = throw_if_change_not_active(&c.change)?.clone();
    soft_delete_change(conn, s(&change, "id").unwrap_or_default()).await
}

/// `cancelReturnWorkflow` → `OrderModuleService.cancelReturn`: změna `CANCEL_RETURN_ITEM`
/// (+ `SHIPPING_REMOVE`) hned potvrzená, vratka `canceled`. Nezrušená expedice vratky →
/// 400 jako `cancelReturnValidateOrder`.
pub async fn cancel(conn: &mut PgConnection, return_id: &str, canceled_by: Option<&str>) -> ApiResult<()> {
    let ret = load_return(conn, return_id).await?;
    throw_if_cancelled(&ret, "Return")?;
    let open_fulfillment: bool = sqlx::query_scalar(
        "select exists(select 1 from return_fulfillment rf join fulfillment f on f.id = rf.fulfillment_id and f.deleted_at is null
          where rf.return_id = $1 and rf.deleted_at is null and f.canceled_at is null)",
    )
    .bind(return_id)
    .fetch_one(&mut *conn)
    .await?;
    if open_fulfillment {
        return Err(ApiError::NotAllowed("All fulfillments must be canceled before canceling a return".into()));
    }
    let items: Vec<Obj> = sqlx::query("select * from return_item where return_id = $1 and deleted_at is null order by id").bind(return_id).fetch_all(&mut *conn).await?.iter().map(row_json).collect();
    if items.iter().any(|i| totals::get(i, "received_quantity") > D::ZERO) {
        return Err(ApiError::NotAllowed("Can't cancel a return which has returned items".into()));
    }
    let order_id = s(&ret, "order_id").unwrap_or_default().to_string();
    let shippings: Vec<Obj> = sqlx::query("select * from order_shipping where return_id = $1 and deleted_at is null order by id").bind(return_id).fetch_all(&mut *conn).await?.iter().map(row_json).collect();
    let mut actions = Vec::new();
    for it in &items {
        actions.push(change::Action {
            action: "CANCEL_RETURN_ITEM".into(),
            reference: Some("return".into()),
            reference_id: Some(return_id.into()),
            details: json!({ "reference_id": s(it, "item_id"), "quantity": totals::num(totals::get(it, "quantity")) }),
            return_id: Some(return_id.into()),
            ..Default::default()
        });
    }
    for sh in &shippings {
        // `shipping.id` je řádek `order_shipping` (ne metoda) a částku nemá — akce nic neodebere.
        actions.push(change::Action {
            action: "SHIPPING_REMOVE".into(),
            reference: Some("return".into()),
            reference_id: s(sh, "id").map(str::to_string),
            return_id: Some(return_id.into()),
            ..Default::default()
        });
    }
    let mut ch = Obj::new();
    ch.insert("canceled_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    ch.insert("status".into(), json!("canceled"));
    wdb::force_update(&mut *conn, "return", return_id, &ch).await?;
    // Načtené řádky vratky MikroORM zapíše znovu (jen `updated_at`).
    sqlx::query("update return_item set updated_at = now() where return_id = $1 and deleted_at is null").bind(return_id).execute(&mut *conn).await?;
    change::register(
        conn,
        change::NewChange { order_id, change_type: None, description: None, internal_note: None, created_by: canceled_by.map(str::to_string), metadata: None, actions, return_id: Some(return_id.into()), ..Default::default() },
    )
    .await?;
    Ok(())
}
