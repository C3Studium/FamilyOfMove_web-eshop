//! Změny objednávky jako modul objednávek Medusy (`OrderModuleService`):
//!
//! - `register` = `createOrderChange_` + `confirmOrderChange` (`registerFulfillment`,
//!   `registerShipment`, `registerDelivery`, `cancelFulfillment`, dobropis při zrušení):
//!   změna dostane verzi `order.version + 1`, akce se hned použijí (`applied = true`)
//!   a vznikne nová verze objednávky,
//! - `apply` = `applyOrderChanges_` → `applyChangesToOrder`: akce se přehrají nad
//!   objednávkou (`OrderChangeProcessing`), a když je verze akcí vyšší než verze
//!   objednávky, zapíšou se **nové řádky celé verze**: `order_item` (všechny položky
//!   s množstvím > 0, cena z položky), slevy položek a dopravy, `order_shipping`,
//!   dobropisy, `order_summary`; `order.version` se zvýší.
//!
//! Souhrn (`getSummaryFromOrder`): `original_order_total` = součet objednávky před akcemi,
//! `current_order_total` = `accounting_total` = součet po akcích (`decorateCartTotals`),
//! transakce ze všech verzí, `credit_line_total` jen z dobropisů přidaných akcí
//! (stávající dobropisy mají `id`, Medusa je do nového souhrnu nepočítá).
//!
//! Pasti (změřeno proti Meduse):
//! - nový řádek `order_item` bere `unit_price` / `compare_at_unit_price` z položky
//!   (verze 1 je má prázdné, od verze 2 jsou vyplněné),
//! - `order_shipping` nové verze je kopie staré (i se starým `created_at`),
//! - slevy položek a dopravy se do nové verze kopírují jen s `amount`, `description`,
//!   `promotion_id`, `code` (a `is_tax_inclusive` u položek) — bez `provider_id`,
//! - `ordering` akcí jde ze sekvence `order_change_action_ordering_seq`.

use rust_decimal::Decimal as D;
use serde_json::{json, Map, Value};
use sqlx::PgConnection;

use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    store::orders::totals::{self, dec},
};

pub type Obj = Map<String, Value>;

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// Číslo pro sloupec `numeric` (bez koncových nul — `row_to_json` by je ukázal).
pub fn plain(d: D) -> Value {
    Value::String(d.normalize().to_string())
}

/// `raw_x` jako `createRawPropertiesFromBigNumber`.
pub fn raw(d: D) -> Value {
    json!({ "value": totals::precision20(d), "precision": 20 })
}

/// Částka do řádku: `x` + `raw_x`.
pub fn money(m: &mut Obj, key: &str, d: D) {
    m.insert(key.into(), plain(d));
    m.insert(format!("raw_{key}"), raw(d));
}

/// Akce změny objednávky (vstup `createOrderChange_` / `addOrderAction`).
#[derive(Clone, Debug, Default)]
pub struct Action {
    pub action: String,
    pub reference: Option<String>,
    pub reference_id: Option<String>,
    /// `details` tak, jak je Medusa uloží (`{reference_id, quantity, …}`).
    pub details: Value,
    pub internal_note: Option<String>,
    pub amount: Option<D>,
    pub return_id: Option<String>,
    pub claim_id: Option<String>,
    pub exchange_id: Option<String>,
}

impl Action {
    /// Akce nad položkou (`FULFILL_ITEM`, `SHIP_ITEM`, …): `details = {reference_id, quantity}`.
    pub fn item(action: &str, reference: &str, reference_id: &str, item_id: &str, quantity: Value) -> Self {
        Self {
            action: action.into(),
            reference: Some(reference.into()),
            reference_id: Some(reference_id.into()),
            details: json!({ "reference_id": item_id, "quantity": quantity }),
            ..Default::default()
        }
    }
}

/// Nová změna (`CreateOrderChangeDTO`).
#[derive(Clone, Debug, Default)]
pub struct NewChange {
    pub order_id: String,
    pub change_type: Option<String>,
    pub description: Option<String>,
    pub internal_note: Option<String>,
    pub created_by: Option<String>,
    pub metadata: Option<Value>,
    pub actions: Vec<Action>,
    /// Vratka / reklamace / výměna změny (`cancelReturn` zakládá změnu s `return_id`).
    pub return_id: Option<String>,
    pub claim_id: Option<String>,
    pub exchange_id: Option<String>,
}

/// `registerFulfillment` & spol.: změna + akce, hned potvrzená a použitá. Vrátí id změny.
pub async fn register(conn: &mut PgConnection, c: NewChange) -> ApiResult<String> {
    let active: Option<String> = sqlx::query_scalar(
        "select id from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null limit 1",
    )
    .bind(&c.order_id)
    .fetch_optional(&mut *conn)
    .await?;
    if active.is_some() {
        return Err(ApiError::Invalid(format!("Order ({}) already has an existing active order change", c.order_id)));
    }
    let version: Option<i32> = sqlx::query_scalar(r#"select version from "order" where id = $1 and deleted_at is null"#)
        .bind(&c.order_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(version) = version else {
        return Err(ApiError::Invalid(format!("Order could not be found: {}", c.order_id)));
    };
    let version = version + 1;
    let change_id = ids::entity_id("ordch");
    let now = crate::db::iso(chrono::Utc::now());
    let mut row = Obj::new();
    row.insert("id".into(), json!(change_id));
    row.insert("order_id".into(), json!(c.order_id));
    row.insert("version".into(), json!(version));
    row.insert("change_type".into(), json!(c.change_type));
    row.insert("description".into(), json!(c.description));
    row.insert("internal_note".into(), json!(c.internal_note));
    row.insert("created_by".into(), json!(c.created_by));
    row.insert("metadata".into(), c.metadata.clone().unwrap_or(Value::Null));
    for (k, v) in [("return_id", &c.return_id), ("claim_id", &c.claim_id), ("exchange_id", &c.exchange_id)] {
        if v.is_some() {
            row.insert(k.into(), json!(v));
        }
    }
    row.insert("status".into(), json!("confirmed"));
    row.insert("confirmed_at".into(), json!(now));
    crate::admin::write::wdb::insert(&mut *conn, "order_change", &row).await?;
    let mut rows = Vec::with_capacity(c.actions.len());
    for a in &c.actions {
        let mut r = Obj::new();
        r.insert("id".into(), json!(ids::entity_id("ordchact")));
        r.insert("order_change_id".into(), json!(change_id));
        r.insert("order_id".into(), json!(c.order_id));
        r.insert("version".into(), json!(version));
        r.insert("reference".into(), json!(a.reference));
        r.insert("reference_id".into(), json!(a.reference_id));
        r.insert("action".into(), json!(a.action));
        r.insert("details".into(), a.details.clone());
        r.insert("internal_note".into(), json!(a.internal_note));
        r.insert("return_id".into(), json!(a.return_id));
        r.insert("claim_id".into(), json!(a.claim_id));
        r.insert("exchange_id".into(), json!(a.exchange_id));
        match a.amount {
            Some(d) => money(&mut r, "amount", d),
            None => {
                r.insert("amount".into(), Value::Null);
                r.insert("raw_amount".into(), Value::Null);
            }
        }
        r.insert("applied".into(), json!(true));
        crate::admin::write::wdb::insert(&mut *conn, "order_change_action", &r).await?;
        rows.push(a.clone());
    }
    apply(conn, &c.order_id, version, &rows).await?;
    Ok(change_id)
}

/// `confirmOrderChange` nad rozpracovanou změnou (úprava objednávky): stav `confirmed`,
/// `confirmed_at` / `confirmed_by`, akce `applied` a nová verze objednávky z akcí
/// (seřazených podle `ordering`).
pub async fn confirm(conn: &mut PgConnection, change_id: &str, confirmed_by: Option<&str>) -> ApiResult<()> {
    let row = sqlx::query("select order_id, version from order_change where id = $1 and deleted_at is null and status::text in ('pending', 'requested')")
        .bind(change_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else { return Err(ApiError::Invalid(format!("Order Change {change_id} is not active"))) };
    use sqlx::Row;
    let order_id: String = row.get("order_id");
    let version: i32 = row.get("version");
    sqlx::query("update order_change set status = 'confirmed', confirmed_at = now(), confirmed_by = $2, updated_at = now() where id = $1")
        .bind(change_id)
        .bind(confirmed_by)
        .execute(&mut *conn)
        .await?;
    let acts = sqlx::query("select * from order_change_action where order_change_id = $1 and deleted_at is null order by ordering")
        .bind(change_id)
        .fetch_all(&mut *conn)
        .await?;
    let mut actions = Vec::new();
    for a in &acts {
        let m = row_json(a);
        actions.push(Action {
            action: s(&m, "action").unwrap_or_default().to_string(),
            reference: s(&m, "reference").map(str::to_string),
            reference_id: s(&m, "reference_id").map(str::to_string),
            details: m.get("details").cloned().unwrap_or(Value::Null),
            internal_note: s(&m, "internal_note").map(str::to_string),
            amount: m.get("amount").filter(|v| !v.is_null()).map(|v| dec(Some(v))),
            return_id: s(&m, "return_id").map(str::to_string),
            claim_id: s(&m, "claim_id").map(str::to_string),
            exchange_id: s(&m, "exchange_id").map(str::to_string),
        });
    }
    sqlx::query("update order_change_action set applied = true, updated_at = now() where order_change_id = $1 and deleted_at is null")
        .bind(change_id)
        .execute(&mut *conn)
        .await?;
    apply(conn, &order_id, version, &actions).await
}

// ── stav objednávky (modul objednávek, verze `order.version`) ───────────────────

/// Objednávka jako `listOrders_({select: [items.detail, summary, total]}, relations:
/// [transactions, credit_lines])`: položky s `detail`, slevami a daněmi, dopravy
/// s `detail`, dobropisy, souhrn, transakce.
pub async fn load(conn: &mut PgConnection, order_id: &str) -> ApiResult<Option<Obj>> {
    let Some(order) = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(&mut *conn).await? else {
        return Ok(None);
    };
    let mut order = row_json(&order);
    let version = order.get("version").and_then(Value::as_i64).unwrap_or(1) as i32;
    let q = |sql: &'static str| sqlx::query(sql);

    let details: Vec<Obj> = q("select * from order_item where order_id = $1 and version = $2 and deleted_at is null order by ctid")
        .bind(order_id)
        .bind(version)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let item_ids: Vec<String> = details.iter().filter_map(|d| s(d, "item_id").map(str::to_string)).collect();
    let lines: Vec<Obj> = q("select * from order_line_item where id = any($1) and deleted_at is null").bind(&item_ids).fetch_all(&mut *conn).await?.iter().map(row_json).collect();
    let taxes: Vec<Obj> =
        q("select * from order_line_item_tax_line where item_id = any($1) and deleted_at is null order by id").bind(&item_ids).fetch_all(&mut *conn).await?.iter().map(row_json).collect();
    let adjs: Vec<Obj> = q("select * from order_line_item_adjustment where item_id = any($1) and version = $2 and deleted_at is null order by id")
        .bind(&item_ids)
        .bind(version)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let mut items = Vec::new();
    for detail in details {
        let Some(item_id) = s(&detail, "item_id") else { continue };
        let Some(li) = lines.iter().find(|l| s(l, "id") == Some(item_id)) else { continue };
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
        totals::normalize_raw(&mut item);
        let mine = |list: &Vec<Obj>| Value::Array(list.iter().filter(|t| s(t, "item_id") == Some(item_id)).cloned().map(Value::Object).collect());
        item.insert("tax_lines".into(), mine(&taxes));
        item.insert("adjustments".into(), mine(&adjs));
        item.insert("detail".into(), Value::Object(detail.clone()));
        items.push(Value::Object(item));
    }
    order.insert("items".into(), Value::Array(items));

    let shippings: Vec<Obj> =
        q("select * from order_shipping where order_id = $1 and version = $2 and deleted_at is null order by ctid").bind(order_id).bind(version).fetch_all(&mut *conn).await?.iter().map(row_json).collect();
    let sm_ids: Vec<String> = shippings.iter().filter_map(|d| s(d, "shipping_method_id").map(str::to_string)).collect();
    let methods: Vec<Obj> = q("select * from order_shipping_method where id = any($1) and deleted_at is null").bind(&sm_ids).fetch_all(&mut *conn).await?.iter().map(row_json).collect();
    let sm_taxes: Vec<Obj> = q("select * from order_shipping_method_tax_line where shipping_method_id = any($1) and deleted_at is null order by id")
        .bind(&sm_ids)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let sm_adjs: Vec<Obj> = q("select * from order_shipping_method_adjustment where shipping_method_id = any($1) and version = $2 and deleted_at is null order by id")
        .bind(&sm_ids)
        .bind(version)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let mut sms = Vec::new();
    for detail in shippings {
        let Some(sm_id) = s(&detail, "shipping_method_id") else { continue };
        let Some(sm) = methods.iter().find(|m| s(m, "id") == Some(sm_id)) else { continue };
        let mut m = sm.clone();
        totals::normalize_raw(&mut m);
        let mine = |list: &Vec<Obj>| Value::Array(list.iter().filter(|t| s(t, "shipping_method_id") == Some(sm_id)).cloned().map(Value::Object).collect());
        m.insert("tax_lines".into(), mine(&sm_taxes));
        m.insert("adjustments".into(), mine(&sm_adjs));
        m.insert("detail".into(), Value::Object(detail.clone()));
        sms.push(Value::Object(m));
    }
    order.insert("shipping_methods".into(), Value::Array(sms));

    let credit: Vec<Value> = q("select * from order_credit_line where order_id = $1 and version = $2 and deleted_at is null order by id")
        .bind(order_id)
        .bind(version)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(|r| {
            let mut m = row_json(r);
            totals::normalize_raw(&mut m);
            Value::Object(m)
        })
        .collect();
    order.insert("credit_lines".into(), Value::Array(credit));
    let summary = q("select * from order_summary where order_id = $1 and version = $2 and deleted_at is null limit 1").bind(order_id).bind(version).fetch_optional(&mut *conn).await?;
    order.insert("summary".into(), summary.as_ref().map(|r| Value::Object(row_json(r))).unwrap_or(Value::Null));
    let trx: Vec<Value> = q("select * from order_transaction where order_id = $1 and deleted_at is null order by id")
        .bind(order_id)
        .fetch_all(&mut *conn)
        .await?
        .iter()
        .map(|r| Value::Object(row_json(r)))
        .collect();
    order.insert("transactions".into(), Value::Array(trx));
    Ok(Some(order))
}

/// Součet objednávky (`decorateCartTotals(order).total`).
pub fn total_of(order: &Obj) -> D {
    let mut o = order.clone();
    totals::decorate(&mut o);
    totals::get(&o, "total")
}

fn item_mut<'a>(order: &'a mut Obj, id: &str) -> Option<&'a mut Obj> {
    order.get_mut("items")?.as_array_mut()?.iter_mut().filter_map(Value::as_object_mut).find(|i| s(i, "id") == Some(id))
}

fn detail_get(item: &Obj, key: &str) -> D {
    item.get("detail").and_then(Value::as_object).map(|d| totals::get(d, key)).unwrap_or(D::ZERO)
}

fn detail_set(item: &mut Obj, key: &str, v: D) {
    if let Some(Value::Object(d)) = item.get_mut("detail") {
        d.insert(key.into(), totals::num(v));
        d.insert(format!("raw_{key}"), raw(v));
    }
}

fn invalid(m: String) -> ApiError {
    ApiError::Invalid(m)
}

/// Výsledek jedné akce (`processAction_`): dobropis, spočtená částka operace (když akce
/// `amount` nemá, Medusa ho do akce doplní) a objekt, ke kterému náhled akci připíše
/// (`setActionReference`: `items` / `shipping_methods` + id, `credit_lines` = poslední).
#[derive(Debug, Default)]
pub struct Outcome {
    pub credit: D,
    pub calculated: Option<D>,
    pub target: Option<(&'static str, String)>,
}

/// Kusové akce vratek a reklamací (`return-item.ts`, `receive-return-item.ts`, …).
fn run_return(order: &mut Obj, a: &Action) -> ApiResult<Option<Outcome>> {
    let details = a.details.as_object().cloned().unwrap_or_default();
    let qty_v = details.get("quantity").cloned().unwrap_or(Value::Null);
    let qty = dec(Some(&qty_v));
    let falsy_qty = matches!(&qty_v, Value::Null | Value::Bool(false)) || qty.is_zero() || matches!(&qty_v, Value::String(x) if x.is_empty());
    // Jen akce, které tahle funkce zná; ostatní `process`.
    let (detail_msg, qty_msg): (&str, &str) = match a.action.as_str() {
        "RETURN_ITEM" | "RECEIVE_DAMAGED_RETURN_ITEM" => ("Details reference ID is required.", "Quantity to return of item {id} is required."),
        "RECEIVE_RETURN_ITEM" => ("Details reference ID is required.", "Quantity to receive return of item {id} is required."),
        "CANCEL_RETURN_ITEM" => ("Details reference ID is required.", "Quantity to cancel return of item {id} is required."),
        "WRITE_OFF_ITEM" => ("Details reference ID is required.", "Quantity to write-off item {id} is required."),
        "REINSTATE_ITEM" => ("Details reference ID is required.", "Quantity to reinstate item {id} is required."),
        "ITEM_REMOVE" => ("Reference ID is required.", "Quantity of item {id} is required."),
        "SHIPPING_UPDATE" => {
            if a.reference_id.is_none() {
                return Err(invalid("Reference ID is required.".into()));
            }
            return Ok(Some(Outcome::default()));
        }
        _ => return Ok(None),
    };
    // `details.reference_id == null` (i chybějící), pak položka objednávky.
    let id = match details.get("reference_id") {
        None | Some(Value::Null) => return Err(invalid(detail_msg.into())),
        Some(v) => crate::body::js_string(v),
    };
    let Some(it) = item_mut(order, &id) else { return Err(invalid(format!("Item ID \"{id}\" not found."))) };
    if falsy_qty {
        return Err(invalid(qty_msg.replace("{id}", &id)));
    }
    let unit = totals::get(it, "unit_price");
    let calculated = Some(unit * qty);
    let mut out = Outcome { target: Some(("items", id.clone())), calculated, ..Default::default() };
    match a.action.as_str() {
        "RETURN_ITEM" => {
            let available = detail_get(it, "fulfilled_quantity") - detail_get(it, "return_requested_quantity");
            if qty > available {
                return Err(invalid(format!("Cannot request to return more items than what was fulfilled for item {id}.")));
            }
            let v = detail_get(it, "return_requested_quantity") + qty;
            detail_set(it, "return_requested_quantity", v);
        }
        "RECEIVE_RETURN_ITEM" | "RECEIVE_DAMAGED_RETURN_ITEM" => {
            if qty > detail_get(it, "return_requested_quantity") {
                return Err(invalid(format!("Cannot receive more items than what was requested to be returned for item {id}.")));
            }
            let requested = detail_get(it, "return_requested_quantity") - qty;
            if a.action == "RECEIVE_RETURN_ITEM" {
                let v = detail_get(it, "return_received_quantity") + qty;
                detail_set(it, "return_received_quantity", v);
            } else {
                let v = detail_get(it, "return_dismissed_quantity") + qty;
                detail_set(it, "return_dismissed_quantity", v);
            }
            detail_set(it, "return_requested_quantity", requested);
            if a.action == "RECEIVE_DAMAGED_RETURN_ITEM" {
                let v = detail_get(it, "written_off_quantity") + qty;
                detail_set(it, "written_off_quantity", v);
            }
        }
        "CANCEL_RETURN_ITEM" => {
            if qty > detail_get(it, "return_requested_quantity") {
                return Err(invalid(format!("Cannot cancel more items than what was requested to return for item {id}.")));
            }
            let v = detail_get(it, "return_requested_quantity") - qty;
            detail_set(it, "return_requested_quantity", v);
        }
        "WRITE_OFF_ITEM" | "REINSTATE_ITEM" => {
            if qty > totals::get(it, "quantity") {
                return Err(invalid(if a.action == "WRITE_OFF_ITEM" { "Cannot claim more items than what was ordered." } else { "Cannot unclaim more items than what was ordered." }.into()));
            }
            let d = if a.action == "WRITE_OFF_ITEM" { qty } else { -qty };
            let v = detail_get(it, "written_off_quantity") + d;
            detail_set(it, "written_off_quantity", v);
            // Operace nic nevrací → `amount` akce 0.
            out.calculated = None;
        }
        "ITEM_REMOVE" => {
            if qty < D::ONE {
                return Err(invalid(format!("Quantity of item {id} must be greater than 0.")));
            }
            let not_fulfilled = totals::get(it, "quantity") - detail_get(it, "fulfilled_quantity");
            if qty > not_fulfilled {
                return Err(invalid(format!("Cannot remove fulfilled item: Item {id}.")));
            }
            let q = totals::get(it, "quantity") - qty;
            it.insert("quantity".into(), totals::num(q));
            it.insert("raw_quantity".into(), raw(q));
            let dq = detail_get(it, "quantity") - qty;
            detail_set(it, "quantity", dq);
        }
        _ => unreachable!(),
    }
    Ok(Some(out))
}

/// `processAction_` i se spočtenou částkou a cílem odkazu (náhled změny).
pub fn run(order: &mut Obj, a: &Action) -> ApiResult<Outcome> {
    if let Some(o) = run_return(order, a)? {
        return Ok(o);
    }
    let details = a.details.as_object().cloned().unwrap_or_default();
    let ref_id = details.get("reference_id").and_then(Value::as_str).map(str::to_string);
    let qty = dec(details.get("quantity"));
    // Částka operace spočtená z objednávky PŘED akcí.
    let calculated = match a.action.as_str() {
        "ITEM_ADD" => Some(dec(details.get("unit_price")) * qty),
        "ITEM_UPDATE" => ref_id.as_deref().and_then(|id| item_mut(order, id)).map(|it| {
            let has_detail = |k: &str| it.get("detail").and_then(|d| d.get(k)).is_some_and(|v| !v.is_null());
            let orig_q = if has_detail("quantity") { detail_get(it, "quantity") } else { totals::get(it, "quantity") };
            let orig_p = if has_detail("unit_price") { detail_get(it, "unit_price") } else { totals::get(it, "unit_price") };
            match details.get("unit_price").filter(|v| !v.is_null()) {
                Some(p) => dec(Some(p)) * qty - orig_p * orig_q,
                None => totals::get(it, "unit_price") * (qty - orig_q),
            }
        }),
        _ => None,
    };
    let credit = process(order, a)?;
    let target = match a.action.as_str() {
        "FULFILL_ITEM" | "SHIP_ITEM" | "DELIVER_ITEM" | "CANCEL_ITEM_FULFILLMENT" | "ITEM_UPDATE" | "ITEM_ADD" | "ITEM_ADJUSTMENTS_REPLACE" => ref_id.map(|i| ("items", i)),
        "SHIPPING_ADD" | "SHIPPING_ADJUSTMENTS_REPLACE" => a.reference_id.clone().map(|i| ("shipping_methods", i)),
        "CREDIT_LINE_ADD" => Some(("credit_lines", String::new())),
        _ => None,
    };
    Ok(Outcome { credit, calculated, target })
}

/// `OrderChangeProcessing.processAction_` — kontrola a provedení jedné akce nad
/// objednávkou. Vrací částku dobropisu (`CREDIT_LINE_ADD`), jinak nulu.
fn process(order: &mut Obj, a: &Action) -> ApiResult<D> {
    let details = a.details.as_object().cloned().unwrap_or_default();
    let ref_id = details.get("reference_id").and_then(Value::as_str).map(str::to_string);
    let qty_v = details.get("quantity").cloned().unwrap_or(Value::Null);
    let qty = dec(Some(&qty_v));
    let falsy_qty = matches!(&qty_v, Value::Null) || qty.is_zero() || matches!(&qty_v, Value::String(x) if x.is_empty());
    let need_item = |order: &mut Obj, what: &str| -> ApiResult<String> {
        let Some(id) = ref_id.clone() else { return Err(invalid("Reference ID is required.".into())) };
        if item_mut(order, &id).is_none() {
            let _ = what;
            return Err(invalid(format!("Item ID \"{id}\" not found.")));
        }
        Ok(id)
    };
    match a.action.as_str() {
        "FULFILL_ITEM" => {
            let id = need_item(order, "fulfill")?;
            if falsy_qty {
                return Err(invalid(format!("Quantity to fulfill of item {id} is required.")));
            }
            if qty < D::ONE {
                return Err(invalid(format!("Quantity of item {id} must be greater than 0.")));
            }
            let it = item_mut(order, &id).expect("položka");
            let not_fulfilled = totals::get(it, "quantity") - detail_get(it, "fulfilled_quantity");
            if qty > not_fulfilled {
                return Err(invalid(format!("Cannot fulfill more items than what was ordered for item {id}.")));
            }
            let v = detail_get(it, "fulfilled_quantity") + qty;
            detail_set(it, "fulfilled_quantity", v);
        }
        "SHIP_ITEM" => {
            let id = need_item(order, "ship")?;
            if falsy_qty {
                return Err(invalid(format!("Quantity to ship of item {id} is required.")));
            }
            if qty < D::ONE {
                return Err(invalid(format!("Quantity of item {id} must be greater than 0.")));
            }
            let it = item_mut(order, &id).expect("položka");
            let not_shipped = detail_get(it, "fulfilled_quantity") - detail_get(it, "shipped_quantity");
            if qty > not_shipped {
                return Err(invalid(format!("Cannot ship more items than what was fulfilled for item {id}.")));
            }
            let v = detail_get(it, "shipped_quantity") + qty;
            detail_set(it, "shipped_quantity", v);
        }
        "DELIVER_ITEM" => {
            let id = need_item(order, "deliver")?;
            let it = item_mut(order, &id).expect("položka");
            let delivered = detail_get(it, "delivered_quantity") + qty;
            if qty <= D::ZERO {
                return Err(invalid(format!("Quantity of item {id} must be greater than 0.")));
            }
            if delivered > detail_get(it, "fulfilled_quantity") {
                return Err(invalid(format!("Cannot deliver more items than what was fulfilled for item {id}.")));
            }
            if delivered > totals::get(it, "quantity") {
                return Err(invalid(format!("Cannot deliver more items than what was ordered for item {id}.")));
            }
            detail_set(it, "delivered_quantity", delivered);
        }
        "CANCEL_ITEM_FULFILLMENT" => {
            let id = need_item(order, "cancel")?;
            if falsy_qty {
                return Err(invalid(format!("Quantity to cancel item fulfillment {id} is required.")));
            }
            if qty < D::ONE {
                return Err(invalid(format!("Quantity to cancel item {id} must be greater than 0.")));
            }
            let it = item_mut(order, &id).expect("položka");
            if qty > detail_get(it, "fulfilled_quantity") {
                return Err(invalid(format!("Cannot cancel more items than what was fulfilled for item {id}.")));
            }
            let v = detail_get(it, "fulfilled_quantity") - qty;
            detail_set(it, "fulfilled_quantity", v);
        }
        "ITEM_UPDATE" => {
            let id = need_item(order, "update")?;
            if matches!(&qty_v, Value::Null) {
                return Err(invalid(format!("Quantity of item {id} is required.")));
            }
            let it = item_mut(order, &id).expect("položka");
            if qty < detail_get(it, "fulfilled_quantity") {
                return Err(invalid(format!(
                    "Item {id} has already been fulfilled and quantity cannot be lower than {}.",
                    detail_get(it, "fulfilled_quantity").normalize()
                )));
            }
            it.insert("quantity".into(), totals::num(qty));
            it.insert("raw_quantity".into(), raw(qty));
            detail_set(it, "quantity", qty);
            if let Some(up) = details.get("unit_price").filter(|v| !v.is_null()) {
                let p = dec(Some(up));
                it.insert("unit_price".into(), totals::num(p));
                it.insert("raw_unit_price".into(), raw(p));
                detail_set(it, "unit_price", p);
            }
        }
        "ITEM_ADD" => {
            // Nový řádek (`orderEditAddNewItem`): položka bez `detail` — nový řádek `order_item`
            // vznikne až zápisem verze. Existující řádek jen přičte počet.
            let Some(id) = ref_id.clone() else { return Err(invalid("Reference ID is required.".into())) };
            if a.amount.is_none() && details.get("unit_price").is_none_or(Value::is_null) {
                return Err(invalid(format!("Unit price of item {id} is required if no action.amount is provided.")));
            }
            if falsy_qty {
                return Err(invalid(format!("Quantity of item {id} is required.")));
            }
            if qty < D::ONE {
                return Err(invalid(format!("Quantity of item {id} must be greater than 0.")));
            }
            if let Some(it) = item_mut(order, &id) {
                let q = totals::get(it, "quantity") + qty;
                it.insert("quantity".into(), totals::num(q));
                it.insert("raw_quantity".into(), raw(q));
                let dq = detail_get(it, "quantity") + qty;
                detail_set(it, "quantity", dq);
            } else {
                let mut it = Obj::new();
                it.insert("id".into(), json!(id));
                it.insert("order_id".into(), order.get("id").cloned().unwrap_or(Value::Null));
                let up = dec(details.get("unit_price"));
                it.insert("unit_price".into(), totals::num(up));
                it.insert("raw_unit_price".into(), raw(up));
                match details.get("compare_at_unit_price").filter(|v| !v.is_null()) {
                    Some(c) => {
                        let c = dec(Some(c));
                        it.insert("compare_at_unit_price".into(), totals::num(c));
                        it.insert("raw_compare_at_unit_price".into(), raw(c));
                    }
                    None => {
                        it.insert("compare_at_unit_price".into(), Value::Null);
                    }
                }
                it.insert("quantity".into(), totals::num(qty));
                it.insert("raw_quantity".into(), raw(qty));
                if let Some(m) = details.get("metadata") {
                    it.insert("metadata".into(), m.clone());
                }
                it.insert("tax_lines".into(), json!([]));
                it.insert("adjustments".into(), json!([]));
                if let Some(Value::Array(list)) = order.get_mut("items") {
                    list.push(Value::Object(it));
                }
            }
        }
        "ITEM_ADJUSTMENTS_REPLACE" | "SHIPPING_ADJUSTMENTS_REPLACE" => {
            // Přepočtená sleva z kódu: slevy řádku / dopravy celé nahradit.
            let item = a.action == "ITEM_ADJUSTMENTS_REPLACE";
            let Some(list) = details.get("adjustments").filter(|v| !v.is_null()).cloned() else {
                let what = if item { "item" } else { "shipping method" };
                return Err(invalid(format!("Adjustments of {what} {} must exist.", ref_id.clone().unwrap_or_default())));
            };
            let key = if item { "items" } else { "shipping_methods" };
            if let (Some(id), Some(Value::Array(arr))) = (ref_id.clone(), order.get_mut(key)) {
                if let Some(x) = arr.iter_mut().filter_map(Value::as_object_mut).find(|x| x.get("id").and_then(Value::as_str) == Some(id.as_str())) {
                    x.insert("adjustments".into(), list);
                }
            }
        }
        "SHIPPING_REMOVE" => {
            let Some(id) = a.reference_id.clone() else { return Err(invalid("Reference ID is required.".into())) };
            if let Some(Value::Array(list)) = order.get_mut("shipping_methods") {
                list.retain(|m| m.get("id").and_then(Value::as_str) != Some(id.as_str()));
            }
        }
        "SHIPPING_ADD" => {
            let Some(id) = a.reference_id.clone() else { return Err(invalid("Reference ID is required.".into())) };
            let Some(amount) = a.amount else { return Err(invalid("Amount is required.".into())) };
            let oid = order.get("id").cloned().unwrap_or(Value::Null);
            if let Some(Value::Array(list)) = order.get_mut("shipping_methods") {
                if !list.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(id.as_str())) {
                    // Nová doprava bez `detail`: řádek `order_shipping` ve verzi úpravy už má
                    // (`createOrderShippingMethods`), zápis verze ho znovu nezakládá.
                    list.push(json!({ "id": id, "order_id": oid, "amount": totals::num(amount), "raw_amount": raw(amount), "tax_lines": [], "adjustments": [] }));
                }
            }
        }
        "CREDIT_LINE_ADD" => {
            let amount = a.amount.unwrap_or(D::ZERO);
            let mut cl = Obj::new();
            cl.insert("order_id".into(), order.get("id").cloned().unwrap_or(Value::Null));
            cl.insert("amount".into(), totals::num(amount));
            cl.insert("raw_amount".into(), raw(amount));
            cl.insert("reference".into(), json!(a.reference));
            cl.insert("reference_id".into(), json!(a.reference_id));
            cl.insert("metadata".into(), details.get("metadata").cloned().unwrap_or(Value::Null));
            if let Some(Value::Array(list)) = order.get_mut("credit_lines") {
                list.push(Value::Object(cl));
            }
            return Ok(amount);
        }
        other => return Err(ApiError::Other(anyhow::anyhow!("akce {other} zatím v Rustu není"))),
    }
    Ok(D::ZERO)
}

/// `applyOrderChanges_` pro jednu objednávku: akce (seřazené podle `ordering`) ve verzi
/// `version`. Vyšší verze = nové řádky celé verze; stejná = úprava stávajících.
pub async fn apply(conn: &mut PgConnection, order_id: &str, version: i32, actions: &[Action]) -> ApiResult<()> {
    let Some(order) = load(conn, order_id).await? else {
        return Err(ApiError::Invalid(format!("Order could not be found: {order_id}")));
    };
    let old_version = order.get("version").and_then(Value::as_i64).unwrap_or(1) as i32;
    let total_before = total_of(&order);
    let mut calc = order.clone();
    let mut credit_added = D::ZERO;
    for a in actions {
        credit_added += run(&mut calc, a)?.credit;
    }
    let total_after = total_of(&calc);

    // Transakce (všechny verze).
    let (mut paid, mut refunded, mut trx_total) = (D::ZERO, D::ZERO, D::ZERO);
    for t in calc.get("transactions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
        let a = totals::get(t, "amount");
        if a < D::ZERO {
            refunded += -a;
        } else {
            paid += a;
        }
        trx_total += a;
    }

    if version > old_version {
        // Položky nové verze — Medusa je zakládá seřazené podle `item_id` (změřeno na celém
        // testu 1:1: řádky verze 2+ leží fyzicky v pořadí id položek, ne v pořadí verze 1).
        // Pořadí řádků čte `query.graph` (bez ORDER BY) → položky v e-mailech, pořadí expedice.
        let mut new_items: Vec<&Obj> = calc.get("items").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object).collect();
        new_items.sort_by(|a, b| s(a, "id").cmp(&s(b, "id")));
        for item in new_items {
            let q = totals::get(item, "quantity");
            if q <= D::ZERO {
                continue;
            }
            // Nový řádek (`ITEM_ADD`) nemá `detail` — řádek verze se skládá z položky samé.

            let detail = item.get("detail").and_then(Value::as_object).cloned().unwrap_or_else(|| {
                let mut d = Obj::new();
                d.insert("quantity".into(), item.get("quantity").cloned().unwrap_or(Value::Null));
                d.insert("raw_quantity".into(), item.get("raw_quantity").cloned().unwrap_or(Value::Null));
                d.insert("metadata".into(), item.get("metadata").cloned().unwrap_or(Value::Null));
                d
            });
            let mut row = Obj::new();
            row.insert("id".into(), json!(ids::entity_id("orditem")));
            row.insert("item_id".into(), json!(s(item, "id")));
            row.insert("order_id".into(), json!(order_id));
            row.insert("version".into(), json!(version));
            money(&mut row, "quantity", totals::get(&detail, "quantity"));
            for k in ["unit_price", "compare_at_unit_price"] {
                let has = item.get(k).is_some_and(|v| !v.is_null()) || detail.get(k).is_some_and(|v| !v.is_null());
                if has {
                    let v = if item.get(k).is_some_and(|v| !v.is_null()) { totals::get(item, k) } else { totals::get(&detail, k) };
                    money(&mut row, k, v);
                } else {
                    row.insert(k.into(), Value::Null);
                    row.insert(format!("raw_{k}"), Value::Null);
                }
            }
            for k in ["fulfilled", "delivered", "shipped", "return_requested", "return_received", "return_dismissed", "written_off"] {
                let key = format!("{k}_quantity");
                money(&mut row, &key, totals::get(&detail, &key));
            }
            row.insert("metadata".into(), detail.get("metadata").cloned().unwrap_or(Value::Null));
            crate::admin::write::wdb::insert(&mut *conn, "order_item", &row).await?;
            // Slevy položky ve verzi.
            for adj in item.get("adjustments").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
                let mut r = Obj::new();
                r.insert("id".into(), json!(ids::entity_id("ordliadj")));
                r.insert("item_id".into(), json!(s(item, "id")));
                r.insert("version".into(), json!(version));
                money(&mut r, "amount", totals::get(adj, "amount"));
                for k in ["description", "promotion_id", "code"] {
                    r.insert(k.into(), adj.get(k).cloned().unwrap_or(Value::Null));
                }
                r.insert("is_tax_inclusive".into(), json!(adj.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false)));
                crate::admin::write::wdb::insert(&mut *conn, "order_line_item_adjustment", &r).await?;
            }
        }
        // Dobropisy nové verze (stávající i přidané akcí).
        for cl in calc.get("credit_lines").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
            let existing = cl.get("id").is_some_and(|v| !v.is_null());
            let mut r = Obj::new();
            r.insert("id".into(), json!(ids::entity_id("ordcl")));
            r.insert("order_id".into(), json!(order_id));
            r.insert("version".into(), json!(version));
            r.insert("reference".into(), cl.get("reference").cloned().unwrap_or(Value::Null));
            r.insert("reference_id".into(), cl.get("reference_id").cloned().unwrap_or(Value::Null));
            r.insert("amount".into(), plain(totals::get(cl, "amount")));
            r.insert("raw_amount".into(), cl.get("raw_amount").cloned().unwrap_or_else(|| raw(totals::get(cl, "amount"))));
            let meta = if existing {
                cl.get("metadata").cloned().unwrap_or(Value::Null)
            } else {
                let mut m = cl.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
                m.insert("created_in_version".into(), json!(version));
                Value::Object(m)
            };
            r.insert("metadata".into(), meta);
            crate::admin::write::wdb::insert(&mut *conn, "order_credit_line", &r).await?;
        }
        // Dopravy nové verze.
        for sm in calc.get("shipping_methods").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
            // Nová doprava (`SHIPPING_ADD`) má řádek verze už založený — Medusa ji přeskočí.
            if sm.get("detail").is_none_or(Value::is_null) {
                continue;
            }
            let detail = sm.get("detail").and_then(Value::as_object).cloned().unwrap_or_default();
            let mut r = Obj::new();
            r.insert("id".into(), json!(ids::entity_id("ordspmv")));
            r.insert("order_id".into(), json!(order_id));
            r.insert("version".into(), json!(version));
            r.insert("shipping_method_id".into(), detail.get("shipping_method_id").cloned().unwrap_or(Value::Null));
            for k in ["return_id", "exchange_id", "claim_id"] {
                r.insert(k.into(), detail.get(k).cloned().unwrap_or(Value::Null));
            }
            for k in ["created_at", "updated_at"] {
                if let Some(v) = detail.get(k) {
                    r.insert(k.into(), v.clone());
                }
            }
            crate::admin::write::wdb::insert(&mut *conn, "order_shipping", &r).await?;
            for adj in sm.get("adjustments").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
                let mut x = Obj::new();
                x.insert("id".into(), json!(ids::entity_id("ordsmadj")));
                x.insert("shipping_method_id".into(), detail.get("shipping_method_id").cloned().unwrap_or(Value::Null));
                x.insert("version".into(), json!(version));
                money(&mut x, "amount", totals::get(adj, "amount"));
                for k in ["description", "promotion_id", "code"] {
                    x.insert(k.into(), adj.get(k).cloned().unwrap_or(Value::Null));
                }
                crate::admin::write::wdb::insert(&mut *conn, "order_shipping_method_adjustment", &x).await?;
            }
        }
    }

    // Souhrn verze.
    let mut t = Obj::new();
    let mut put = |k: &str, d: D| {
        t.insert(k.into(), totals::num(d));
        t.insert(format!("raw_{k}"), raw(d));
    };
    put("paid_total", paid);
    put("refunded_total", refunded);
    put("accounting_total", total_after);
    put("credit_line_total", credit_added);
    put("transaction_total", trx_total);
    put("pending_difference", total_after - trx_total);
    put("current_order_total", total_after);
    // `original_order_total` = `this.order.total` jako JS číslo (BigNumber z čísla): přesná
    // hodnota se slevou (3375.999999999999985) se uloží zaokrouhlená na f64 („3376“).
    put("original_order_total", dec(Some(&totals::num(total_before))));
    let existing_summary = order.get("summary").and_then(Value::as_object).filter(|sm| sm.get("version").and_then(Value::as_i64) == Some(version as i64));
    // Nová verze: `createRawPropertiesFromBigNumber(calculated)` přepíše i načtený souhrn staré
    // verze (spravovaná entita) — `raw_pending_difference` = přesný součet před akcemi minus
    // transakce; MikroORM ho zapíše, jen když se liší (u slev s desetinným zbytkem).
    if version > old_version {
        if let Some(old) = order.get("summary").and_then(Value::as_object).filter(|sm| sm.get("version").and_then(Value::as_i64) == Some(old_version as i64)) {
            let mut ot = old.get("totals").and_then(Value::as_object).cloned().unwrap_or_default();
            // `decorateCartTotals` načtené objednávky: součet − vyžádané vratky − transakce.
            let requested = {
                let mut o = order.clone();
                totals::decorate(&mut o);
                totals::get(&o, "return_requested_total")
            };
            // V rámci epsilonu měny nula (`MathBN.convert(0)`); číslo v JSONu = `BigNumber#toJSON`
            // přesné hodnoty — MikroORM zapíše obojí, jakmile se souhrn liší (změřeno na celém
            // testu 1:1: vrácení 100 Kč u slevy s desetinným zbytkem → 99.99999999999999).
            let pending = total_before - requested - trx_total;
            let pending = if pending.abs() <= totals::currency_epsilon(s(&order, "currency_code")) { D::ZERO } else { pending };
            let precise = raw(pending);
            let number_differs = ot.get("pending_difference") != Some(&totals::num(pending));
            if number_differs || ot.get("raw_pending_difference").and_then(|r| r.get("value")) != precise.get("value") {
                ot.insert("raw_pending_difference".into(), precise);
                if number_differs {
                    ot.insert("pending_difference".into(), totals::num(pending));
                }
                let mut ch = Obj::new();
                ch.insert("totals".into(), Value::Object(ot));
                crate::admin::write::wdb::force_update(&mut *conn, "order_summary", s(old, "id").unwrap_or_default(), &ch).await?;
            }
        }
    }
    match existing_summary {
        Some(sm) => {
            let id = s(sm, "id").unwrap_or_default().to_string();
            let mut ch = Obj::new();
            ch.insert("totals".into(), Value::Object(t));
            crate::admin::write::wdb::force_update(&mut *conn, "order_summary", &id, &ch).await?;
        }
        None => {
            let mut r = Obj::new();
            r.insert("id".into(), json!(ids::entity_id("ordsum")));
            r.insert("order_id".into(), json!(order_id));
            r.insert("version".into(), json!(version));
            r.insert("totals".into(), Value::Object(t));
            crate::admin::write::wdb::insert(&mut *conn, "order_summary", &r).await?;
        }
    }
    if version > old_version {
        sqlx::query(r#"update "order" set version = $2, updated_at = now() where id = $1"#).bind(order_id).bind(version).execute(&mut *conn).await?;
    }
    Ok(())
}
