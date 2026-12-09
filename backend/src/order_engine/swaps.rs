//! Nativní reklamace a výměny Medusy (`core-flows/order/workflows/claim/*`, `exchange/*`) —
//! obě mají stejnou stavbu, liší se tabulkou a odpisem:
//!
//! - založení (`order_claim` / `order_exchange` + změna `claim` / `exchange`),
//! - reklamované položky (jen reklamace: `WRITE_OFF_ITEM` s důvodem),
//! - vracené položky (`RETURN_ITEM`; vratka se založí s prvním kusem — sklad z těla nebo
//!   z první úrovně skladu položky — a naváže na změnu i reklamaci / výměnu),
//! - nové položky (`ITEM_ADD`: řádek objednávky z varianty s cenou regionu),
//! - doprava vratky a odeslání (`SHIPPING_ADD`),
//! - potvrzení (`claim_items` / `exchange_items`, `return_items`, nová verze, rezervace nových
//!   položek, když je doprava odeslání, vratka `requested`, platební kolekce),
//! - zrušení rozpracované (měkce: vratka, reklamace / výměna, změna) a zrušení potvrzené
//!   (`REINSTATE_ITEM` / `ITEM_REMOVE` / `SHIPPING_REMOVE`, rezervace pryč, vratka zrušená).
//!
//! Potvrzení s dopravou vratky: poskytovatelé projektu vratnou expedici neumí — jako v Meduse
//! 500 a osiřelá adresa (`returns::confirm_with_return_shipping`). Volby bez pevné ceny
//! v měně objednávky (počítané) a zrušení se zrušenou vratnou expedicí = 400.

use rust_decimal::Decimal as D;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, PgPool, Row};

use super::{
    change::{self, money, Obj},
    returns::{self as rt, s, InItem, NewAction},
};
use crate::{
    admin::write::wdb,
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    store::orders::totals::{self, dec},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Claim,
    Exchange,
}

impl Kind {
    pub fn table(self) -> &'static str {
        match self {
            Kind::Claim => "order_claim",
            Kind::Exchange => "order_exchange",
        }
    }
    pub fn link(self) -> &'static str {
        match self {
            Kind::Claim => "claim_id",
            Kind::Exchange => "exchange_id",
        }
    }
    fn prefix(self) -> &'static str {
        match self {
            Kind::Claim => "claim",
            Kind::Exchange => "oexc",
        }
    }
    fn item_table(self) -> &'static str {
        match self {
            Kind::Claim => "order_claim_item",
            Kind::Exchange => "order_exchange_item",
        }
    }
    fn item_prefix(self) -> &'static str {
        match self {
            Kind::Claim => "claitem",
            Kind::Exchange => "oexcitem",
        }
    }
    /// Jméno v hláškách (`throwIfIsCancelled(orderClaim, "Claim")`).
    pub fn name(self) -> &'static str {
        match self {
            Kind::Claim => "Claim",
            Kind::Exchange => "Exchange",
        }
    }
    pub fn change_type(self) -> &'static str {
        match self {
            Kind::Claim => "claim",
            Kind::Exchange => "exchange",
        }
    }
    /// `reference` akcí (`order_claim` / `order_exchange`).
    fn reference(self) -> &'static str {
        self.table()
    }
}

fn unknown(msg: String) -> ApiError {
    ApiError::Other(anyhow::anyhow!(msg))
}

pub async fn load(conn: &mut PgConnection, kind: Kind, id: &str) -> ApiResult<Obj> {
    let r = sqlx::query(&format!(r#"select * from "{}" where id = $1 and deleted_at is null"#, kind.table())).bind(id).fetch_optional(&mut *conn).await?;
    r.map(|r| row_json(&r)).ok_or_else(|| ApiError::NotFound(format!("{} id not found: {id}", match kind {
        Kind::Claim => "Order claim",
        Kind::Exchange => "Order exchange",
    })))
}

/// Kontext kroku: reklamace / výměna, objednávka, rozpracovaná změna.
pub struct Ctx {
    pub kind: Kind,
    pub row: Obj,
    pub order: Obj,
    pub change: Option<Obj>,
}

impl Ctx {
    pub fn order_id(&self) -> String {
        s(&self.order, "id").unwrap_or_default().to_string()
    }
    fn checks(&self) -> ApiResult<Obj> {
        rt::throw_if_cancelled(&self.order, "Order")?;
        rt::throw_if_cancelled(&self.row, self.kind.name())?;
        Ok(rt::throw_if_change_not_active(&self.change)?.clone())
    }
}

pub async fn context(conn: &mut PgConnection, kind: Kind, id: &str) -> ApiResult<Ctx> {
    let row = load(conn, kind, id).await?;
    let order_id = s(&row, "order_id").unwrap_or_default().to_string();
    let order = rt::load_order(conn, &order_id).await?;
    let change = rt::active_change(conn, &order_id, kind.link(), id).await?;
    Ok(Ctx { kind, row, order, change })
}

// ── založení ────────────────────────────────────────────────────────────────────

pub struct Begin {
    pub order_id: String,
    pub claim_type: Option<String>,
    pub description: Option<String>,
    pub internal_note: Option<String>,
    pub metadata: Option<Value>,
    pub created_by: Option<String>,
}

/// `beginClaimOrderWorkflow` / `beginExchangeOrderWorkflow` → id.
pub async fn begin(conn: &mut PgConnection, kind: Kind, b: &Begin) -> ApiResult<String> {
    let order = rt::load_order(conn, &b.order_id).await?;
    match kind {
        Kind::Claim => rt::throw_if_cancelled(&order, "Order")?,
        Kind::Exchange => {
            if s(&order, "status") == Some("canceled") {
                return Err(ApiError::Invalid(format!("Order with id {} has been canceled.", b.order_id)));
            }
        }
    }
    if rt::has_active_change(conn, &b.order_id).await? {
        return Err(ApiError::Invalid(format!("Order ({}) already has an existing active order change", b.order_id)));
    }
    let id = ids::entity_id(kind.prefix());
    let mut r = Obj::new();
    r.insert("id".into(), json!(id));
    r.insert("order_id".into(), json!(b.order_id));
    r.insert("order_version".into(), order.get("version").cloned().unwrap_or(json!(1)));
    if kind == Kind::Claim {
        r.insert("type".into(), json!(b.claim_type));
    }
    r.insert("metadata".into(), b.metadata.clone().unwrap_or(Value::Null));
    r.insert("created_by".into(), json!(b.created_by));
    wdb::insert(&mut *conn, kind.table(), &r).await?;
    rt::create_change(conn, &order, kind.change_type(), (kind.link(), &id), b.created_by.as_deref(), b.description.as_deref(), b.internal_note.as_deref()).await?;
    Ok(id)
}

async fn add_checked(conn: &mut PgConnection, pool: &PgPool, change: &Obj, new: Vec<NewAction>) -> ApiResult<()> {
    let order_id = s(change, "order_id").unwrap_or_default().to_string();
    let mut all = rt::actions_of(conn, s(change, "id").unwrap_or_default()).await?;
    let rows: Vec<Obj> = new.iter().map(|a| rt::action_row(change, a)).collect();
    all.extend(rows.iter().cloned());
    rt::validate_preview(pool, &order_id, &all).await?;
    rt::insert_actions(conn, &rows).await
}

// ── reklamované položky (`orderClaimItemWorkflow`) ──────────────────────────────

pub struct ClaimItem {
    pub id: String,
    pub quantity: Value,
    pub reason: Option<String>,
    pub internal_note: Option<String>,
    pub metadata: Option<Value>,
}

pub async fn claim_items(conn: &mut PgConnection, pool: &PgPool, claim_id: &str, items: &[ClaimItem]) -> ApiResult<String> {
    let c = context(conn, Kind::Claim, claim_id).await?;
    let change = c.checks()?;
    let new = items
        .iter()
        .map(|it| {
            let mut d = Map::new();
            d.insert("reference_id".into(), json!(it.id));
            if let Some(r) = &it.reason {
                d.insert("reason".into(), json!(r));
            }
            d.insert("quantity".into(), it.quantity.clone());
            if let Some(m) = &it.metadata {
                d.insert("metadata".into(), m.clone());
            }
            NewAction {
                action: "WRITE_OFF_ITEM".into(),
                reference: Some("order_claim".into()),
                reference_id: Some(claim_id.into()),
                details: Value::Object(d),
                internal_note: it.internal_note.clone(),
                claim_id: Some(claim_id.into()),
                ..Default::default()
            }
        })
        .collect();
    add_checked(conn, pool, &change, new).await?;
    Ok(c.order_id())
}

/// Úprava akce (`quantity` + `internal_note`) s ověřením náhledu; `kinds` = povolené akce.
#[allow(clippy::too_many_arguments)]
async fn update_checked(conn: &mut PgConnection, pool: &PgPool, c: &Ctx, action_id: &str, kinds: &[&str], missing: String, wrong: String, quantity: Option<Value>, internal_note: Option<Option<String>>) -> ApiResult<String> {
    let change = c.checks()?;
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = rt::actions_of(conn, &change_id).await?;
    let Some(action) = actions.iter().find(|a| s(a, "id") == Some(action_id)).cloned() else { return Err(unknown(missing)) };
    if !kinds.contains(&s(&action, "action").unwrap_or_default()) {
        return Err(unknown(wrong));
    }
    let orig = action.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut details = orig.clone();
    if let Some(q) = quantity.filter(|v| !v.is_null()).or_else(|| orig.get("quantity").cloned()) {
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
    let order_id = c.order_id();
    if let Err(e) = rt::validate_preview(pool, &order_id, &all).await {
        rt::update_action(conn, &action, Obj::new()).await?;
        return Err(e);
    }
    rt::update_action(conn, &action, ch).await?;
    Ok(order_id)
}

pub async fn update_claim_item(conn: &mut PgConnection, pool: &PgPool, claim_id: &str, action_id: &str, quantity: Option<Value>, internal_note: Option<Option<String>>) -> ApiResult<String> {
    let c = context(conn, Kind::Claim, claim_id).await?;
    let cid = c.change.as_ref().and_then(|x| s(x, "id")).unwrap_or_default().to_string();
    update_checked(
        conn,
        pool,
        &c,
        action_id,
        &["WRITE_OFF_ITEM"],
        format!("No request claim found for claim {claim_id} in order change {cid}"),
        format!("Action {action_id} is not claiming the item"),
        quantity,
        internal_note,
    )
    .await
}

/// Měkké smazání akce s kontrolou druhu.
async fn remove_checked(conn: &mut PgConnection, c: &Ctx, action_id: &str, kinds: &[&str], missing: String, wrong: String) -> ApiResult<Obj> {
    let change = c.checks()?;
    let actions = rt::actions_of(conn, s(&change, "id").unwrap_or_default()).await?;
    let Some(action) = actions.iter().find(|a| s(a, "id") == Some(action_id)).cloned() else { return Err(unknown(missing)) };
    if !kinds.contains(&s(&action, "action").unwrap_or_default()) {
        return Err(unknown(wrong));
    }
    rt::soft_delete_action(conn, &action).await?;
    Ok(action)
}

pub async fn remove_claim_item(conn: &mut PgConnection, claim_id: &str, action_id: &str) -> ApiResult<String> {
    let c = context(conn, Kind::Claim, claim_id).await?;
    let cid = c.change.as_ref().and_then(|x| s(x, "id")).unwrap_or_default().to_string();
    remove_checked(conn, &c, action_id, &["WRITE_OFF_ITEM"], format!("No item claim found for claim {claim_id} in order change {cid}"), format!("Action {action_id} is not claiming an item")).await?;
    Ok(c.order_id())
}

// ── vracené položky (`orderClaimRequestItemReturnWorkflow` / výměna) ────────────

/// Sklad první úrovně skladu položky (`deepFlatMap(item, "variant.inventory_items.inventory.location_levels")`).
async fn first_item_location(conn: &mut PgConnection, item_id: &str) -> ApiResult<Option<String>> {
    Ok(sqlx::query_scalar(
        r#"select il.location_id from order_line_item li
             join product_variant_inventory_item vi on vi.variant_id = li.variant_id and vi.deleted_at is null
             join inventory_level il on il.inventory_item_id = vi.inventory_item_id and il.deleted_at is null
            where li.id = $1 order by vi.id, il.id limit 1"#,
    )
    .bind(item_id)
    .fetch_optional(&mut *conn)
    .await?)
}

/// `throwIfManagedItemsNotStockedAtReturnLocation`.
async fn stocked_at(conn: &mut PgConnection, order_id: &str, location: Option<&str>, items: &[String]) -> ApiResult<()> {
    let Some(location) = location else { return Ok(()) };
    let mut bad = Vec::new();
    let have = rt::order_item_ids(conn, order_id).await?;
    for id in items.iter().filter(|i| have.contains(i)) {
        let r = sqlx::query(
            r#"select v.manage_inventory, exists(select 1 from product_variant_inventory_item vi join inventory_level il on il.inventory_item_id = vi.inventory_item_id and il.deleted_at is null
                     where vi.variant_id = v.id and vi.deleted_at is null and il.location_id = $2) as stocked
                 from order_line_item li join product_variant v on v.id = li.variant_id where li.id = $1"#,
        )
        .bind(id)
        .bind(location)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(r) = r {
            if r.get::<bool, _>("manage_inventory") && !r.get::<bool, _>("stocked") {
                bad.push(id.clone());
            }
        }
    }
    if !bad.is_empty() {
        return Err(ApiError::Invalid(format!("Cannot request item return at location {location} for managed inventory items: {}", bad.join(", "))));
    }
    Ok(())
}

pub async fn inbound_items(conn: &mut PgConnection, pool: &PgPool, kind: Kind, id: &str, items: &[InItem], location_id: Option<&str>) -> ApiResult<String> {
    let c = context(conn, kind, id).await?;
    let order_id = c.order_id();
    let existing_return = match s(&c.row, "return_id") {
        Some(r) => Some(rt::load_return(conn, r).await?),
        None => None,
    };
    let location = match location_id {
        Some(l) => Some(l.to_string()),
        None => match items.first() {
            Some(i) => first_item_location(conn, &i.id).await?,
            None => None,
        },
    };
    // Kontroly (v Meduse po založení vratky — chyba ji kompenzací zase smaže).
    rt::throw_if_cancelled(&c.order, "Order")?;
    rt::throw_if_cancelled(&c.row, kind.name())?;
    if let Some(r) = &existing_return {
        rt::throw_if_cancelled(r, "Return")?;
    }
    let change = rt::throw_if_change_not_active(&c.change)?.clone();
    let have = rt::order_item_ids(conn, &order_id).await?;
    let ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    rt::throw_if_items_not_in(&have, &ids, "order", &order_id)?;
    let ret_location = existing_return.as_ref().map(|r| s(r, "location_id").map(str::to_string)).unwrap_or(location.clone());
    stocked_at(conn, &order_id, ret_location.as_deref(), &ids).await?;
    // Akce ověřit předem (náhled), vratku zatím jen „pojmenovat“.
    let return_id = match &existing_return {
        Some(r) => s(r, "id").unwrap_or_default().to_string(),
        None => ids::entity_id("return"),
    };
    let new: Vec<NewAction> = items
        .iter()
        .map(|it| {
            let mut d = Map::new();
            d.insert("reference_id".into(), json!(it.id));
            d.insert("quantity".into(), it.quantity.clone());
            if let Some(r) = &it.reason_id {
                d.insert("reason_id".into(), json!(r));
            }
            if let Some(m) = &it.metadata {
                d.insert("metadata".into(), m.clone());
            }
            NewAction {
                action: "RETURN_ITEM".into(),
                reference: Some("return".into()),
                reference_id: Some(return_id.clone()),
                details: Value::Object(d),
                internal_note: it.internal_note.clone(),
                return_id: Some(return_id.clone()),
                claim_id: (kind == Kind::Claim).then(|| id.to_string()),
                exchange_id: (kind == Kind::Exchange).then(|| id.to_string()),
                ..Default::default()
            }
        })
        .collect();
    let mut all = rt::actions_of(conn, s(&change, "id").unwrap_or_default()).await?;
    let rows: Vec<Obj> = new.iter().map(|a| rt::action_row(&change, a)).collect();
    all.extend(rows.iter().cloned());
    rt::validate_preview(pool, &order_id, &all).await?;
    if existing_return.is_none() {
        let mut r = Obj::new();
        r.insert("id".into(), json!(return_id));
        r.insert("order_id".into(), json!(order_id));
        r.insert("order_version".into(), c.order.get("version").cloned().unwrap_or(json!(1)));
        r.insert("status".into(), json!("open"));
        r.insert("location_id".into(), json!(location));
        r.insert(kind.link().into(), json!(id));
        wdb::insert(&mut *conn, "return", &r).await?;
        let mut ch = Obj::new();
        ch.insert("return_id".into(), json!(return_id));
        wdb::force_update(&mut *conn, "order_change", s(&change, "id").unwrap_or_default(), &ch).await?;
        let mut ch = Obj::new();
        ch.insert("return_id".into(), json!(return_id));
        wdb::force_update(&mut *conn, kind.table(), id, &ch).await?;
    }
    rt::insert_actions(conn, &rows).await?;
    Ok(order_id)
}

// ── nové položky (`orderClaimAddNewItemWorkflow` / výměna) ──────────────────────

pub struct OutItem {
    pub variant_id: String,
    pub quantity: i64,
    pub unit_price: Option<D>,
    pub internal_note: Option<String>,
    pub metadata: Option<Value>,
}

pub async fn outbound_items(conn: &mut PgConnection, pool: &PgPool, kind: Kind, id: &str, items: &[OutItem]) -> ApiResult<String> {
    let c = context(conn, kind, id).await?;
    let change = c.checks()?;
    let order_id = c.order_id();
    // Objednávka pro cenový kontext (adresa doručení).
    let mut order_v = Value::Object(c.order.clone());
    if let Some(aid) = s(&c.order, "shipping_address_id") {
        let a = sqlx::query("select * from order_address where id = $1").bind(aid).fetch_optional(&mut *conn).await?.map(|r| Value::Object(row_json(&r)));
        order_v["shipping_address"] = a.unwrap_or(Value::Null);
    }
    let mut lines = Vec::new();
    for it in items {
        let mut l = crate::store::orders::edit_add::variant_line(pool, &order_v, &it.variant_id, it.quantity).await?;
        if let Some(p) = it.unit_price {
            l.row.extend(crate::cart::pricing::money_cols("unit_price", Some(p.to_string().parse::<f64>().unwrap_or(0.0))));
            l.row.insert("is_custom_price".into(), json!(true));
        }
        lines.push(l);
    }
    let new: Vec<NewAction> = items
        .iter()
        .zip(lines.iter())
        .map(|(it, l)| {
            let unit = it.unit_price.map(totals::num).unwrap_or_else(|| l.row.get("unit_price").cloned().unwrap_or(Value::Null));
            let mut d = Map::new();
            d.insert("reference_id".into(), l.row.get("id").cloned().unwrap_or(Value::Null));
            d.insert("quantity".into(), json!(it.quantity));
            d.insert("unit_price".into(), unit);
            if let Some(m) = &it.metadata {
                d.insert("metadata".into(), m.clone());
            }
            NewAction {
                action: "ITEM_ADD".into(),
                reference: Some(kind.reference().into()),
                reference_id: Some(id.into()),
                details: Value::Object(d),
                internal_note: it.internal_note.clone(),
                claim_id: (kind == Kind::Claim).then(|| id.to_string()),
                exchange_id: (kind == Kind::Exchange).then(|| id.to_string()),
                ..Default::default()
            }
        })
        .collect();
    crate::store::orders::edit_add::insert_lines(&mut *conn, &lines).await?;
    let rows: Vec<Obj> = new.iter().map(|a| rt::action_row(&change, a)).collect();
    rt::insert_actions(conn, &rows).await?;
    Ok(order_id)
}

pub async fn update_outbound(conn: &mut PgConnection, pool: &PgPool, kind: Kind, id: &str, action_id: &str, quantity: Option<Value>, internal_note: Option<Option<String>>) -> ApiResult<String> {
    let c = context(conn, kind, id).await?;
    let cid = c.change.as_ref().and_then(|x| s(x, "id")).unwrap_or_default().to_string();
    let (missing, wrong) = match kind {
        Kind::Claim => (format!("No item claim found for claim {id} in order change {cid}"), format!("Action {action_id} is not adding an item")),
        Kind::Exchange => (format!("No item exchange found for exchange {id} in order change {cid}"), format!("Action {action_id} is not adding an item")),
    };
    update_checked(conn, pool, &c, action_id, &["ITEM_ADD"], missing, wrong, quantity, internal_note).await
}

pub async fn remove_outbound(conn: &mut PgConnection, kind: Kind, id: &str, action_id: &str) -> ApiResult<String> {
    let c = context(conn, kind, id).await?;
    let cid = c.change.as_ref().and_then(|x| s(x, "id")).unwrap_or_default().to_string();
    let missing = match kind {
        Kind::Claim => format!("No item claim found for claim {id} in order change {cid}"),
        Kind::Exchange => format!("No item exchange found for exchange {id} in order change {cid}"),
    };
    remove_checked(conn, &c, action_id, &["ITEM_ADD"], missing, format!("Action {action_id} is not adding an item")).await?;
    Ok(c.order_id())
}

// ── doprava (`createClaimShippingMethodWorkflow` / výměna) ───────────────────────

/// Pevná cena volby v měně objednávky; počítané ceny volby v obchodě nemají (→ 400).
async fn option_price(conn: &mut PgConnection, option_id: &str, currency: &str) -> ApiResult<(String, D, bool)> {
    rt::flat_option_price(conn, option_id, currency)
        .await?
        .ok_or_else(|| ApiError::Invalid(format!("Volba dopravy {option_id} nemá pevnou cenu v měně {currency}.")))
}

/// `return_id` = doprava vratky (inbound), jinak odeslání. Doprava vratky bez vratky
/// (`return_id` reklamace ještě null) je v Meduse doprava odeslání — totéž tady.
pub async fn add_shipping(conn: &mut PgConnection, kind: Kind, id: &str, option_id: &str, custom: Option<D>, inbound: bool) -> ApiResult<String> {
    let c = context(conn, kind, id).await?;
    let currency = s(&c.order, "currency_code").unwrap_or("czk").to_string();
    let (name, price, incl) = option_price(conn, option_id, &currency).await?;
    let change = c.checks()?;
    let order_id = c.order_id();
    let return_id = if inbound { s(&c.row, "return_id").map(str::to_string) } else { None };
    let amount = custom.unwrap_or(price);
    let (claim, exchange) = match kind {
        Kind::Claim => (Some(id.to_string()), None),
        Kind::Exchange => (None, Some(id.to_string())),
    };
    let sm = rt::create_shipping_method(conn, &order_id, change.get("version").unwrap_or(&Value::Null), option_id, &name, amount, custom.is_some(), incl, (return_id.clone(), claim.clone(), exchange.clone())).await?;
    let row = rt::action_row(
        &change,
        &NewAction { action: "SHIPPING_ADD".into(), reference: Some("order_shipping_method".into()), reference_id: Some(sm), amount: Some(amount), return_id, claim_id: claim, exchange_id: exchange, ..Default::default() },
    );
    rt::insert_actions(conn, &[row]).await?;
    Ok(order_id)
}

/// Cena volby dopravy metody, na kterou ukazuje akce (`custom_amount: null` = zpět na cenu
/// volby, `prepareShippingMethodUpdate`). `None` = akce / metoda není (chybu řekne krok).
pub async fn reset_price(conn: &mut PgConnection, action_id: &str, currency: &str) -> ApiResult<Option<D>> {
    let opt: Option<Option<String>> = sqlx::query_scalar(
        "select sm.shipping_option_id from order_change_action a join order_shipping_method sm on sm.id = a.reference_id where a.id = $1 and a.deleted_at is null",
    )
    .bind(action_id)
    .fetch_optional(&mut *conn)
    .await?;
    match opt.flatten() {
        Some(o) => Ok(Some(option_price(conn, &o, currency).await?.1)),
        None => Ok(None),
    }
}

/// Po návratu na cenu volby metoda už nemá vlastní cenu (`is_custom_amount: false`).
pub async fn clear_custom_flag(conn: &mut PgConnection, action_id: &str) -> ApiResult<()> {
    sqlx::query("update order_shipping_method set is_custom_amount = false where id = (select reference_id from order_change_action where id = $1)")
        .bind(action_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Měna objednávky reklamace / výměny.
pub async fn currency_of(conn: &mut PgConnection, kind: Kind, id: &str) -> ApiResult<String> {
    let c: Option<String> = sqlx::query_scalar(&format!(r#"select o.currency_code from "{}" x join "order" o on o.id = x.order_id where x.id = $1"#, kind.table()))
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(c.unwrap_or_else(|| "czk".into()))
}

/// Úprava dopravy reklamace / výměny s vlastní cenou (`reset` = `custom_amount: null`:
/// cena volby a `is_custom_amount: false`).
#[allow(clippy::too_many_arguments)]
pub async fn update_shipping(conn: &mut PgConnection, kind: Kind, id: &str, action_id: &str, custom: Option<D>, reset: bool, internal_note: Option<Option<String>>, metadata: Option<Value>) -> ApiResult<String> {
    let c = context(conn, kind, id).await?;
    let change = c.checks()?;
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = rt::actions_of(conn, &change_id).await?;
    let label = kind.change_type();
    let Some(action) = actions.iter().find(|a| s(a, "id") == Some(action_id)).cloned() else {
        return Err(unknown(format!("No shipping method found for {label} {id} in order change {change_id}")));
    };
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
    rt::update_action(conn, &action, ach).await?;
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
            ch.insert("is_custom_amount".into(), json!(!reset));
            if let Some(m) = metadata {
                ch.insert("metadata".into(), m);
            }
            wdb::update(&mut *conn, "order_shipping_method", &sm, &ch).await?;
        }
    }
    Ok(c.order_id())
}

pub async fn remove_shipping(conn: &mut PgConnection, kind: Kind, id: &str, action_id: &str) -> ApiResult<String> {
    let c = context(conn, kind, id).await?;
    let change = c.checks()?;
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let actions = rt::actions_of(conn, &change_id).await?;
    let label = kind.change_type();
    let Some(action) = actions.iter().find(|a| s(a, "id") == Some(action_id)).cloned() else {
        return Err(unknown(format!("No shipping method found for {label} {id} in order change {change_id}")));
    };
    if s(&action, "action") != Some("SHIPPING_ADD") {
        return Err(unknown(format!("Action {action_id} is not adding a shipping method")));
    }
    rt::soft_delete_action(conn, &action).await?;
    if let Some(sm) = s(&action, "reference_id") {
        rt::soft_delete_shipping_method(conn, sm).await?;
    }
    Ok(c.order_id())
}

/// Doprava vratky v rozpracované změně (potvrzení zakládá vratnou expedici).
pub async fn has_inbound_shipping(conn: &mut PgConnection, kind: Kind, id: &str) -> ApiResult<bool> {
    Ok(sqlx::query_scalar(&format!(
        "select exists(select 1 from order_change_action a join order_change c on c.id = a.order_change_id and c.status::text in ('pending', 'requested') and c.deleted_at is null
          where c.{} = $1 and a.action = 'SHIPPING_ADD' and a.return_id is not null and a.deleted_at is null)",
        kind.link()
    ))
    .bind(id)
    .fetch_one(&mut *conn)
    .await?)
}

// ── potvrzení ───────────────────────────────────────────────────────────────────

/// Potvrzení s dopravou vratky: kontroly jako `confirm`, pak vratná expedice — poskytovatelé
/// projektu ji neumí, kompenzace vrátí vše kromě adresy skladu
/// (`returns::confirm_with_return_shipping`). `Ok(true)` = route vrátí 500 (transakci
/// potvrdit kvůli osiřelé adrese), `Ok(false)` = bez vratné expedice, běžné potvrzení.
pub async fn confirm_return_shipping(conn: &mut PgConnection, kind: Kind, id: &str, confirmed_by: Option<&str>) -> ApiResult<bool> {
    if !has_inbound_shipping(conn, kind, id).await? {
        return Ok(false);
    }
    let c = context(conn, kind, id).await?;
    let change = c.checks()?;
    let actions = rt::actions_of(conn, s(&change, "id").unwrap_or_default()).await?;
    let own = actions.iter().any(|a| match kind {
        Kind::Claim => matches!(s(a, "action"), Some("ITEM_ADD" | "WRITE_OFF_ITEM")),
        Kind::Exchange => s(a, "action") == Some("ITEM_ADD"),
    });
    let return_id = actions.iter().find(|a| s(a, "action") == Some("RETURN_ITEM")).and_then(|a| s(a, "return_id")).map(str::to_string);
    if !own && return_id.is_none() {
        return Err(ApiError::Invalid(format!("Order {} request should have at least 1 item", kind.change_type())));
    }
    // Bez vracených položek Medusa vratnou expedici nezakládá (`returnId` z položek).
    let Some(return_id) = return_id else { return Ok(false) };
    if rt::confirm_with_return_shipping(conn, &return_id).await? {
        confirm_then_compensate(conn, kind, id, confirmed_by, &change).await?;
        return Ok(true);
    }
    Err(ApiError::Invalid("Poskytovatel dopravy vratky neumí vratnou expedici.".into()))
}

/// Co po spadlé vratné expedici zbude v Meduse (naměřeno): workflow potvrzení už proběhlo
/// (`confirmOrderChanges`, vratka `requested`) a kompenzace ho vrátí jen zčásti —
/// `deleteOrderClaimItems` / `deleteReturnItems` (natvrdo) a `undoLastChange`: změny verze
/// zpět do původního stavu bez `confirmed_at` (`confirmed_by` zůstane), akce `applied: false`,
/// souhrn, položky, doprava a dobropisy nové verze měkce pryč, objednávka o verzi níž.
/// Vratka zůstane `requested` (kompenzace `updateReturnsStep` se v Meduse neprojeví).
async fn confirm_then_compensate(conn: &mut PgConnection, kind: Kind, id: &str, confirmed_by: Option<&str>, change: &Obj) -> ApiResult<()> {
    let status = s(change, "status").unwrap_or("pending").to_string();
    let order_id = s(change, "order_id").unwrap_or_default().to_string();
    let before_items = wdb::strings(&mut *conn, &format!("select id from {} where {} = $1[1]", kind.item_table(), kind.link()), &[id.to_string()]).await?;
    let before_returns = wdb::strings(&mut *conn, "select ri.id from return_item ri join \"return\" r on r.id = ri.return_id where r.order_id = $1[1]", &[order_id.clone()]).await?;
    let done = confirm(conn, kind, id, confirmed_by).await?;
    if !done.reservations.is_empty() {
        // Rezervace nových položek (doprava odeslání) by kompenzace smazala — scénář bez dopravy
        // odeslání jen předpokládá; radši chyba než tiše jiný stav skladu.
        return Err(ApiError::Other(anyhow::anyhow!("potvrzení s dopravou vratky i odeslání: kompenzace rezervací není přeložená")));
    }
    sqlx::query(&format!("delete from {} where {} = $1 and not (id = any($2))", kind.item_table(), kind.link())).bind(id).bind(&before_items).execute(&mut *conn).await?;
    sqlx::query(r#"delete from return_item ri using "return" r where r.id = ri.return_id and r.order_id = $1 and not (ri.id = any($2))"#)
        .bind(&order_id)
        .bind(&before_returns)
        .execute(&mut *conn)
        .await?;
    // `undoLastChange_` nad verzí po potvrzení.
    let version: i32 = sqlx::query_scalar(r#"select version from "order" where id = $1"#).bind(&order_id).fetch_one(&mut *conn).await?;
    sqlx::query("update order_change set status = $3, confirmed_at = null, updated_at = now() where order_id = $1 and version = $2 and deleted_at is null")
        .bind(&order_id)
        .bind(version)
        .bind(&status)
        .execute(&mut *conn)
        .await?;
    sqlx::query("update order_change_action set applied = false, updated_at = now() where order_id = $1 and version = $2 and deleted_at is null")
        .bind(&order_id)
        .bind(version)
        .execute(&mut *conn)
        .await?;
    for t in ["order_summary", "order_item", "order_shipping", "order_credit_line"] {
        sqlx::query(&format!("update {t} set deleted_at = now(), updated_at = now() where order_id = $1 and version = $2 and deleted_at is null"))
            .bind(&order_id)
            .bind(version)
            .execute(&mut *conn)
            .await?;
    }
    sqlx::query(r#"update "order" set version = $2, updated_at = now() where id = $1"#).bind(&order_id).bind(version - 1).execute(&mut *conn).await?;
    Ok(())
}

pub struct Confirmed {
    pub order_id: String,
    pub reservations: Vec<String>,
}

/// `confirmClaimRequestWorkflow` / `confirmExchangeRequestWorkflow` (bez dopravy vratky).
pub async fn confirm(conn: &mut PgConnection, kind: Kind, id: &str, confirmed_by: Option<&str>) -> ApiResult<Confirmed> {
    let c = context(conn, kind, id).await?;
    let change = c.checks()?;
    let change_id = s(&change, "id").unwrap_or_default().to_string();
    let order_id = c.order_id();
    let actions = rt::actions_of(conn, &change_id).await?;
    let own: Vec<&Obj> = actions
        .iter()
        .filter(|a| match kind {
            Kind::Claim => matches!(s(a, "action"), Some("ITEM_ADD" | "WRITE_OFF_ITEM")),
            Kind::Exchange => s(a, "action") == Some("ITEM_ADD"),
        })
        .collect();
    let returns: Vec<&Obj> = actions.iter().filter(|a| s(a, "action") == Some("RETURN_ITEM")).collect();
    // Řádky reklamace / výměny (id podle první akce, jako `claimItems[0].claim_id`).
    let owner = own.first().and_then(|a| s(a, kind.link())).map(str::to_string);
    for a in &own {
        let d = a.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
        let mut r = Obj::new();
        r.insert("id".into(), json!(ids::entity_id(kind.item_prefix())));
        r.insert(kind.link().into(), json!(owner));
        r.insert("item_id".into(), d.get("reference_id").cloned().unwrap_or(Value::Null));
        money(&mut r, "quantity", dec(d.get("quantity")));
        r.insert("note".into(), a.get("internal_note").cloned().unwrap_or(Value::Null));
        r.insert("metadata".into(), d.get("metadata").cloned().filter(|v| !v.is_null()).unwrap_or(json!({})));
        if kind == Kind::Claim {
            if s(a, "action") == Some("ITEM_ADD") {
                r.insert("is_additional_item".into(), json!(true));
            } else {
                r.insert("reason".into(), d.get("reason").cloned().unwrap_or(Value::Null));
            }
        }
        wdb::insert(&mut *conn, kind.item_table(), &r).await?;
    }
    let return_id = returns.first().and_then(|a| s(a, "return_id")).map(str::to_string);
    if !returns.is_empty() {
        rt::create_return_items(conn, return_id.as_deref().unwrap_or_default(), &returns).await?;
    }
    if own.is_empty() && returns.is_empty() {
        return Err(ApiError::Invalid(format!("Order {} request should have at least 1 item", match kind {
            Kind::Claim => "claim",
            Kind::Exchange => "exchange",
        })));
    }
    change::confirm(conn, &change_id, confirmed_by).await?;
    if let Some(r) = &return_id {
        let mut ch = Obj::new();
        ch.insert("status".into(), json!("requested"));
        ch.insert("requested_at".into(), json!(crate::db::iso(chrono::Utc::now())));
        wdb::force_update(&mut *conn, "return", r, &ch).await?;
    }
    // Doprava odeslání → rezervace nových položek.
    let outbound = actions.iter().any(|a| s(a, "action") == Some("SHIPPING_ADD") && s(a, "return_id").is_none() && s(a, kind.link()) == Some(id));
    let mut reservations = Vec::new();
    if outbound {
        let adds: Vec<(String, Option<String>, f64)> = sqlx::query(&format!(
            "select ci.item_id, li.variant_id, ci.quantity::float8 as q from {} ci join order_line_item li on li.id = ci.item_id where ci.{} = $1 and ci.deleted_at is null{}",
            kind.item_table(),
            kind.link(),
            if kind == Kind::Claim { " and ci.is_additional_item" } else { "" }
        ))
        .bind(id)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(|r| (r.get::<String, _>("item_id"), r.get::<Option<String>, _>("variant_id"), r.get::<f64, _>("q")))
        .collect();
        let sc = s(&c.order, "sales_channel_id").map(str::to_string);
        let (_, created) = super::edit::rereserve(&mut *conn, sc.as_deref(), &[], &adds).await?;
        reservations = created;
    }
    Ok(Confirmed { order_id, reservations })
}

// ── zrušení ─────────────────────────────────────────────────────────────────────

/// `cancelBeginOrderClaimWorkflow` / výměna: vratka, reklamace / výměna, změna měkce pryč.
pub async fn cancel_begin(conn: &mut PgConnection, kind: Kind, id: &str) -> ApiResult<()> {
    let c = context(conn, kind, id).await?;
    let change = c.checks()?;
    if let Some(r) = s(&c.row, "return_id") {
        wdb::soft_delete_ids(&mut *conn, "return", &[r.to_string()]).await?;
    }
    wdb::soft_delete_ids(&mut *conn, kind.table(), &[id.to_string()]).await?;
    rt::soft_delete_change(conn, s(&change, "id").unwrap_or_default()).await?;
    Ok(())
}

pub struct Canceled {
    pub reservations: Vec<String>,
}

/// `cancelOrderClaimWorkflow` / `cancelOrderExchangeWorkflow`.
pub async fn cancel(conn: &mut PgConnection, kind: Kind, id: &str) -> ApiResult<Canceled> {
    let row = load(conn, kind, id).await?;
    rt::throw_if_cancelled(&row, kind.name())?;
    if let Some(r) = s(&row, "return_id") {
        // `cancelClaimValidateOrderStep`: nezrušená vratná expedice = 400 (text i s překlepem Medusy).
        let canceled: Vec<bool> = sqlx::query_scalar(
            "select f.canceled_at is not null from return_fulfillment rf join fulfillment f on f.id = rf.fulfillment_id and f.deleted_at is null where rf.return_id = $1 and rf.deleted_at is null",
        )
        .bind(r)
        .fetch_all(&mut *conn)
        .await?;
        if canceled.iter().any(|c| !c) {
            return Err(ApiError::NotAllowed(match kind {
                Kind::Claim => "All fulfillments must be canceled before canceling a claim".into(),
                Kind::Exchange => "All fulfillments must be canceled before canceling am exchange".into(),
            }));
        }
        // Vratné expedice poskytovatelé projektu neumí — zrušená tu vzniknout nemůže.
        if !canceled.is_empty() {
            return Err(ApiError::Invalid("Vratku se zrušenou vratnou expedicí Rust nezruší.".into()));
        }
    }
    let order_id = s(&row, "order_id").unwrap_or_default().to_string();
    let items: Vec<Obj> = sqlx::query(&format!("select * from {} where {} = $1 and deleted_at is null order by id", kind.item_table(), kind.link()))
        .bind(id)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let additional = |i: &Obj| kind == Kind::Exchange || i.get("is_additional_item").and_then(Value::as_bool).unwrap_or(false);
    let mut actions = Vec::new();
    let link = |a: &mut change::Action| match kind {
        Kind::Claim => a.claim_id = Some(id.to_string()),
        Kind::Exchange => a.exchange_id = Some(id.to_string()),
    };
    let reference = match kind {
        Kind::Claim => "claim",
        Kind::Exchange => "exchange",
    };
    if kind == Kind::Claim {
        for it in items.iter().filter(|i| !additional(i)) {
            let mut a = change::Action {
                action: "REINSTATE_ITEM".into(),
                reference: Some(reference.into()),
                reference_id: Some(id.into()),
                details: json!({ "reference_id": s(it, "item_id"), "quantity": totals::num(totals::get(it, "quantity")) }),
                ..Default::default()
            };
            link(&mut a);
            actions.push(a);
        }
    }
    for it in items.iter().filter(|i| additional(i)) {
        // Výměna dává do `details` i objednávku a výměnu (`cancelExchange`).
        let details = match kind {
            Kind::Claim => json!({ "reference_id": s(it, "item_id"), "quantity": totals::num(totals::get(it, "quantity")) }),
            Kind::Exchange => json!({ "order_id": order_id, "reference_id": s(it, "item_id"), "exchange_id": id, "quantity": totals::num(totals::get(it, "quantity")) }),
        };
        let mut a = change::Action {
            action: "ITEM_REMOVE".into(),
            reference: Some(reference.into()),
            reference_id: Some(id.into()),
            details,
            ..Default::default()
        };
        link(&mut a);
        actions.push(a);
    }
    let shippings: Vec<Obj> = sqlx::query(&format!("select * from order_shipping where {} = $1 and deleted_at is null order by id", kind.link())).bind(id).fetch_all(&mut *conn).await?.iter().map(row_json).collect();
    for sh in &shippings {
        let mut a = change::Action { action: "SHIPPING_REMOVE".into(), reference: Some(reference.into()), reference_id: s(sh, "id").map(str::to_string), ..Default::default() };
        link(&mut a);
        actions.push(a);
    }
    let mut ch = Obj::new();
    ch.insert("canceled_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    wdb::force_update(&mut *conn, kind.table(), id, &ch).await?;
    // Načtené řádky reklamace / výměny MikroORM zapíše znovu (jen `updated_at`).
    sqlx::query(&format!("update {} set updated_at = now() where {} = $1 and deleted_at is null", kind.item_table(), kind.link())).bind(id).execute(&mut *conn).await?;
    let mut nc = change::NewChange { order_id, actions, ..Default::default() };
    match kind {
        Kind::Claim => nc.claim_id = Some(id.into()),
        Kind::Exchange => nc.exchange_id = Some(id.into()),
    }
    change::register(conn, nc).await?;
    // Rezervace nových položek pryč.
    let lines: Vec<String> = items.iter().filter(|i| additional(i)).filter_map(|i| s(i, "item_id").map(str::to_string)).collect();
    let (deleted, _) = super::edit::rereserve(&mut *conn, None, &lines, &[]).await?;
    if let Some(r) = s(&row, "return_id") {
        rt::cancel(conn, r, None).await?;
    }
    Ok(Canceled { reservations: deleted })
}
