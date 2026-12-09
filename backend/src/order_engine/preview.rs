//! Náhled rozpracované změny objednávky (`OrderModuleService.previewOrderChange`) — odpověď
//! `GET /admin/orders/:id/preview` a `order_preview` každého kroku vratky, reklamace a výměny.
//!
//! Bez rozpracované změny (`pending` / `requested`) je to objednávka z modulu (`retrieveOrder`
//! s výběrem `id, version, items.detail, summary, total, email` + transakce a dobropisy): položky,
//! doprava, transakce, dobropisy, souhrn, součty i `raw_*`.
//!
//! S rozpracovanou změnou (`applyChangesToOrder(…, { addActionReferenceToObject: true })`):
//! - objednávka nese `order_change` (pole `getActiveOrderChange_`) a v něm `order` — entita
//!   objednávky tak, jak ji MikroORM načetl: řádky `order_item` s `item`, `order_shipping`
//!   s `shipping_method`, souhrn jako pole `[{id, totals}]`, transakce, dobropisy,
//! - akce (podle `ordering`) se přehrají nad položkami (`change::run`) a každá se připíše
//!   k objektu, kterého se týká (`actions`), i s dopočtenou částkou (`amount` bez hodnoty =
//!   výsledek operace; `raw_amount` jen u spočtené, nula zůstává bez něj),
//! - nové položky a dopravy (`includeTaxLinesAndAdjustmentsToPreview`) se nahradí řádkem
//!   z databáze se slevami a daněmi; `detail` je to, co by se zapsalo do verze,
//! - součty znovu (`decorateCartTotals`) a souhrn `getSummaryFromOrder`.

use rust_decimal::Decimal as D;
use serde_json::{json, Value};
use sqlx::PgPool;

use super::change::{self, raw, Action, Obj};
use crate::{
    admin::orders as ao,
    db::row_json,
    error::ApiResult,
    fields::Sel,
    store::orders::{
        model::{self, Loads, ORDER_COLUMNS},
        totals::{self, dec},
    },
};

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

fn rows(v: Vec<sqlx::postgres::PgRow>) -> Vec<Obj> {
    v.iter()
        .map(|r| {
            let mut m = row_json(r);
            totals::normalize_raw(&mut m);
            m
        })
        .collect()
}

/// Objednávka bez rozpracované změny (`retrieveOrder` + součty), jen pole náhledu.
pub async fn base(pool: &PgPool, order_id: &str) -> ApiResult<Option<Obj>> {
    let Some(row) = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(pool).await? else {
        return Ok(None);
    };
    let mut sel = Sel::default();
    for s in ["items", "items.tax_lines", "items.adjustments", "items.detail", "shipping_methods", "credit_lines", "summary"] {
        ao::add(&mut sel, s, true);
    }
    let l = Loads::from_sel(&sel, true);
    let mut list = vec![row_json(&row)];
    model::load_module(pool, &mut list, &l, None).await?;
    let mut o = list.pop().unwrap_or_default();
    // Transakce všech verzí (vztah bez verze), cizí klíče na vratku / výměnu / reklamaci jako `{id}`.
    let mut trx: Vec<Value> = Vec::new();
    for mut t in rows(sqlx::query("select * from order_transaction where order_id = $1 and deleted_at is null order by id").bind(order_id).fetch_all(pool).await?) {
        refs(&mut t);
        trx.push(Value::Object(t));
    }
    o.insert("transactions".into(), Value::Array(trx));
    totals::decorate(&mut o);
    // Z řádku objednávky jen pole, která `previewOrderChange` vybírá.
    for c in ORDER_COLUMNS {
        if !matches!(*c, "id" | "version" | "email" | "summary") {
            o.remove(*c);
        }
    }
    Ok(Some(o))
}

/// `return` / `exchange` / `claim` jako `{id}` (nebo `null`) podle cizích klíčů.
fn refs(t: &mut Obj) {
    for (rel, fk) in [("return", "return_id"), ("exchange", "exchange_id"), ("claim", "claim_id")] {
        let v = t.get(fk).and_then(Value::as_str).map(|i| json!({ "id": i })).unwrap_or(Value::Null);
        t.insert(rel.into(), v);
    }
}

/// Rozpracovaná změna objednávky (`pending` / `requested`), řádek.
pub async fn active_change(pool: &PgPool, order_id: &str) -> ApiResult<Option<Obj>> {
    Ok(sqlx::query("select * from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null order by id limit 1")
        .bind(order_id)
        .fetch_optional(pool)
        .await?
        .map(|r| row_json(&r)))
}

/// Pole `getActiveOrderChange_` (bez akcí).
pub const CHANGE_FIELDS: &[&str] = &[
    "id", "change_type", "order_id", "return_id", "claim_id", "exchange_id", "version", "requested_at", "requested_by", "status", "description", "internal_note",
    "carry_over_promotions",
];

pub fn change_fields(c: &Obj) -> Obj {
    CHANGE_FIELDS.iter().map(|k| (k.to_string(), c.get(*k).cloned().unwrap_or(Value::Null))).collect()
}

const LINE_ITEM_COLUMNS: &str = "id, title, subtitle, thumbnail, variant_id, product_id, product_title, product_description, \
     product_subtitle, product_type, product_type_id, product_collection, product_handle, variant_sku, variant_barcode, \
     variant_title, variant_option_values, requires_shipping, is_giftcard, is_discountable, is_tax_inclusive, \
     is_custom_price, metadata, raw_compare_at_unit_price, raw_unit_price, created_at, updated_at, deleted_at, \
     compare_at_unit_price, unit_price";

/// Entita objednávky po `retrieveOrder` náhledu (MikroORM, ještě bez `formatOrder`): to, co
/// `order_change.order` v náhledu ukáže.
pub async fn entity_order(pool: &PgPool, order_id: &str) -> ApiResult<Obj> {
    let o = sqlx::query(r#"select id, email, version from "order" where id = $1"#).bind(order_id).fetch_one(pool).await?;
    let o = row_json(&o);
    let version = o.get("version").and_then(Value::as_i64).unwrap_or(1) as i32;
    let mut out = o.clone();
    // Položky verze s řádkem `item` (slevy ve verzi, daně).
    let details = rows(sqlx::query("select * from order_item where order_id = $1 and version = $2 and deleted_at is null order by ctid").bind(order_id).bind(version).fetch_all(pool).await?);
    let ids: Vec<String> = details.iter().filter_map(|d| s(d, "item_id").map(str::to_string)).collect();
    let lines = rows(sqlx::query(&format!("select {LINE_ITEM_COLUMNS} from order_line_item where id = any($1) and deleted_at is null")).bind(&ids).fetch_all(pool).await?);
    let taxes = rows(sqlx::query("select * from order_line_item_tax_line where item_id = any($1) and deleted_at is null order by id").bind(&ids).fetch_all(pool).await?);
    let adjs = rows(
        sqlx::query("select * from order_line_item_adjustment where item_id = any($1) and version = $2 and deleted_at is null order by id").bind(&ids).bind(version).fetch_all(pool).await?,
    );
    let mine = |list: &Vec<Obj>, key: &str, id: &str| Value::Array(list.iter().filter(|t| s(t, key) == Some(id)).cloned().map(Value::Object).collect());
    let mut items = Vec::new();
    for mut d in details {
        let Some(item_id) = s(&d, "item_id").map(str::to_string) else { continue };
        let Some(mut li) = lines.iter().find(|l| s(l, "id") == Some(item_id.as_str())).cloned() else { continue };
        li.insert("tax_lines".into(), mine(&taxes, "item_id", &item_id));
        li.insert("adjustments".into(), mine(&adjs, "item_id", &item_id));
        d.insert("item".into(), Value::Object(li));
        items.push(Value::Object(d));
    }
    out.insert("items".into(), Value::Array(items));
    // Dopravy verze s `shipping_method`.
    let shippings = rows(sqlx::query("select * from order_shipping where order_id = $1 and version = $2 and deleted_at is null order by id").bind(order_id).bind(version).fetch_all(pool).await?);
    let sm_ids: Vec<String> = shippings.iter().filter_map(|d| s(d, "shipping_method_id").map(str::to_string)).collect();
    let methods = rows(sqlx::query("select * from order_shipping_method where id = any($1) and deleted_at is null").bind(&sm_ids).fetch_all(pool).await?);
    let sm_taxes = rows(sqlx::query("select * from order_shipping_method_tax_line where shipping_method_id = any($1) and deleted_at is null order by id").bind(&sm_ids).fetch_all(pool).await?);
    let sm_adjs = rows(
        sqlx::query("select * from order_shipping_method_adjustment where shipping_method_id = any($1) and version = $2 and deleted_at is null order by id")
            .bind(&sm_ids)
            .bind(version)
            .fetch_all(pool)
            .await?,
    );
    let mut sms = Vec::new();
    for mut d in shippings {
        let Some(sm_id) = s(&d, "shipping_method_id").map(str::to_string) else { continue };
        let Some(mut m) = methods.iter().find(|x| s(x, "id") == Some(sm_id.as_str())).cloned() else { continue };
        m.insert("tax_lines".into(), mine(&sm_taxes, "shipping_method_id", &sm_id));
        m.insert("adjustments".into(), mine(&sm_adjs, "shipping_method_id", &sm_id));
        refs(&mut d);
        d.insert("shipping_method".into(), Value::Object(m));
        sms.push(Value::Object(d));
    }
    out.insert("shipping_methods".into(), Value::Array(sms));
    let summary: Vec<Value> = sqlx::query("select id, totals from order_summary where order_id = $1 and version = $2 and deleted_at is null")
        .bind(order_id)
        .bind(version)
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| Value::Object(row_json(r)))
        .collect();
    out.insert("summary".into(), Value::Array(summary));
    let mut trx = Vec::new();
    for mut t in rows(sqlx::query("select * from order_transaction where order_id = $1 and deleted_at is null order by id").bind(order_id).fetch_all(pool).await?) {
        refs(&mut t);
        trx.push(Value::Object(t));
    }
    out.insert("transactions".into(), Value::Array(trx));
    let credit = rows(sqlx::query("select * from order_credit_line where order_id = $1 and version = $2 and deleted_at is null order by id").bind(order_id).bind(version).fetch_all(pool).await?);
    out.insert("credit_lines".into(), Value::Array(credit.into_iter().map(Value::Object).collect()));
    Ok(out)
}

/// Řádek akce → vstup `change::run`.
pub fn action_of(m: &Obj) -> Action {
    Action {
        action: s(m, "action").unwrap_or_default().to_string(),
        reference: s(m, "reference").map(str::to_string),
        reference_id: s(m, "reference_id").map(str::to_string),
        details: m.get("details").cloned().unwrap_or(Value::Null),
        internal_note: s(m, "internal_note").map(str::to_string),
        amount: m.get("amount").filter(|v| !v.is_null()).map(|v| dec(Some(v))),
        return_id: s(m, "return_id").map(str::to_string),
        claim_id: s(m, "claim_id").map(str::to_string),
        exchange_id: s(m, "exchange_id").map(str::to_string),
    }
}

fn push_action(target: &mut Obj, action: &Value) {
    match target.get_mut("actions") {
        Some(Value::Array(a)) => a.push(action.clone()),
        _ => {
            target.insert("actions".into(), Value::Array(vec![action.clone()]));
        }
    }
}

/// `previewOrderChange(orderId)`. `None` = objednávka neexistuje.
pub async fn preview(pool: &PgPool, order_id: &str) -> ApiResult<Option<Obj>> {
    let Some(base) = base(pool, order_id).await? else { return Ok(None) };
    let Some(change_row) = active_change(pool, order_id).await? else { return Ok(Some(base)) };
    let change_id = s(&change_row, "id").unwrap_or_default().to_string();
    let mut oc = change_fields(&change_row);
    let mut ent = entity_order(pool, order_id).await?;
    // Souhrn entity je týž objekt, který `formatOrder` (`decorateCartTotals`) přepočítal:
    // `pending_difference` = součet − vyžádané vratky − transakce (jen v paměti).
    if let (Some(Value::Array(sums)), Some(bs)) = (ent.get_mut("summary"), base.get("summary").and_then(Value::as_object)) {
        for sm in sums.iter_mut() {
            if let Some(t) = sm.get_mut("totals").and_then(Value::as_object_mut) {
                for k in ["pending_difference", "raw_pending_difference"] {
                    if let Some(v) = bs.get(k) {
                        t.insert(k.into(), v.clone());
                    }
                }
            }
        }
    }
    oc.insert("order".into(), Value::Object(ent));

    let mut calc = base.clone();
    calc.insert("order_change".into(), Value::Object(oc));
    let original_total = totals::get(&base, "total");
    let (mut paid, mut refunded, mut trx_total) = (D::ZERO, D::ZERO, D::ZERO);
    for t in base.get("transactions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
        let a = totals::get(t, "amount");
        if a < D::ZERO {
            refunded += -a;
        } else {
            paid += a;
        }
        trx_total += a;
    }
    // `newCreditLineTotal`: dobropisy bez id (žádné) + přidané akcemi.
    let mut credit_new = D::ZERO;

    let mut actions = rows(sqlx::query("select * from order_change_action where order_change_id = $1 and deleted_at is null order by ordering").bind(&change_id).fetch_all(pool).await?);
    // Háček `onInit_OrderChangeAction` nad akcemi načtenými se změnou: chybějící
    // `claim_id` / `exchange_id` ze změny, bez nich `return_id` = vratka změny (v paměti —
    // v databázi může být `return_id` po úpravě akce prázdné).
    for a in actions.iter_mut() {
        for k in ["claim_id", "exchange_id"] {
            if a.get(k).is_none_or(Value::is_null) {
                a.insert(k.into(), change_row.get(k).cloned().unwrap_or(Value::Null));
            }
        }
        if a.get("claim_id").is_none_or(Value::is_null) && a.get("exchange_id").is_none_or(Value::is_null) {
            a.insert("return_id".into(), change_row.get("return_id").cloned().unwrap_or(Value::Null));
        }
    }
    for row in &actions {
        let a = action_of(row);
        let out = change::run(&mut calc, &a)?;
        let mut aj = row.clone();
        if aj.get("amount").is_none_or(Value::is_null) {
            match out.calculated {
                Some(d) => {
                    aj.insert("amount".into(), totals::num(d));
                    aj.insert("raw_amount".into(), raw(d));
                }
                None => {
                    aj.insert("amount".into(), json!(0));
                }
            }
        }
        if a.action == "CREDIT_LINE_ADD" {
            credit_new += a.amount.unwrap_or(D::ZERO);
        }
        let aj = Value::Object(aj);
        match out.target {
            Some(("credit_lines", _)) => {
                if let Some(Value::Object(cl)) = calc.get_mut("credit_lines").and_then(Value::as_array_mut).and_then(|l| l.last_mut()) {
                    push_action(cl, &aj);
                }
            }
            Some((key, id)) => {
                if let Some(t) = calc.get_mut(key).and_then(Value::as_array_mut).and_then(|l| l.iter_mut().filter_map(Value::as_object_mut).find(|x| s(x, "id") == Some(id.as_str()))) {
                    push_action(t, &aj);
                }
            }
            None => {}
        }
    }
    let version = change_row.get("version").and_then(Value::as_i64).unwrap_or(1);
    include_added(pool, &mut calc, version).await?;
    totals::decorate(&mut calc);
    let total = totals::get(&calc, "total");
    let mut sm = Obj::new();
    let mut put = |k: &str, d: D| {
        sm.insert(k.into(), totals::num(d));
        sm.insert(format!("raw_{k}"), raw(d));
    };
    put("transaction_total", trx_total);
    put("original_order_total", dec(Some(&totals::num(original_total))));
    put("current_order_total", total);
    put("pending_difference", total - trx_total);
    put("paid_total", paid);
    put("refunded_total", refunded);
    put("credit_line_total", credit_new);
    put("accounting_total", total);
    calc.insert("summary".into(), Value::Object(sm));
    Ok(Some(calc))
}

/// `includeTaxLinesAndAdjustmentsToPreview`: nové položky (bez `detail.item_id`) a nové dopravy
/// (bez `shipping_option_id`) nahradí řádek z databáze se slevami a daněmi.
async fn include_added(pool: &PgPool, calc: &mut Obj, version: i64) -> ApiResult<()> {
    let oid = calc.get("id").cloned().unwrap_or(Value::Null);
    // Položky.
    let added: Vec<String> = calc
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .filter(|i| i.get("detail").and_then(|d| d.get("item_id")) != i.get("id"))
        .filter_map(|i| s(i, "id").map(str::to_string))
        .collect();
    if !added.is_empty() {
        let lines = rows(sqlx::query(&format!("select {LINE_ITEM_COLUMNS} from order_line_item where id = any($1) and deleted_at is null")).bind(&added).fetch_all(pool).await?);
        let taxes = rows(sqlx::query("select * from order_line_item_tax_line where item_id = any($1) and deleted_at is null order by id").bind(&added).fetch_all(pool).await?);
        if let Some(Value::Array(items)) = calc.get_mut("items") {
            for slot in items.iter_mut() {
                let Some(item) = slot.as_object_mut() else { continue };
                let Some(id) = s(item, "id").map(str::to_string) else { continue };
                if !added.contains(&id) {
                    continue;
                }
                let Some(mut li) = lines.iter().find(|l| s(l, "id") == Some(id.as_str())).cloned() else { continue };
                li.insert("tax_lines".into(), Value::Array(taxes.iter().filter(|t| s(t, "item_id") == Some(id.as_str())).cloned().map(Value::Object).collect()));
                let actions = item.remove("actions");
                // Objekt, který `ITEM_ADD` založil: `{id, order_id, return_id, claim_id, exchange_id,
                // unit_price, compare_at_unit_price, quantity, metadata?}` z akce (nedefinované klíče
                // v JSONu chybí).
                let add = actions
                    .as_ref()
                    .and_then(Value::as_array)
                    .and_then(|l| l.iter().filter_map(Value::as_object).find(|a| s(a, "action") == Some("ITEM_ADD")).cloned())
                    .unwrap_or_default();
                let d = add.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
                let mut created = Obj::new();
                created.insert("id".into(), json!(id));
                created.insert("order_id".into(), oid.clone());
                for k in ["return_id", "claim_id", "exchange_id"] {
                    created.insert(k.into(), add.get(k).cloned().unwrap_or(Value::Null));
                }
                for k in ["unit_price", "compare_at_unit_price", "quantity", "metadata"] {
                    if let Some(v) = d.get(k) {
                        created.insert(k.into(), v.clone());
                    }
                }
                // `itemsToUpsert` nového řádku.
                let mut up = Obj::new();
                up.insert("item_id".into(), json!(id));
                up.insert("order_id".into(), oid.clone());
                up.insert("version".into(), json!(version));
                for k in ["quantity", "unit_price", "compare_at_unit_price"] {
                    if let Some(v) = created.get(k) {
                        up.insert(k.into(), v.clone());
                    }
                }
                for k in ["fulfilled", "delivered", "shipped", "return_requested", "return_received", "return_dismissed", "written_off"] {
                    up.insert(format!("{k}_quantity"), json!(0));
                }
                if let Some(m) = created.get("metadata") {
                    up.insert("metadata".into(), m.clone());
                }
                let mut detail = up.clone();
                for (k, v) in created.iter() {
                    detail.insert(k.clone(), v.clone());
                }
                li.remove("raw_unit_price");
                li.remove("raw_compare_at_unit_price");
                if let Some(a) = actions {
                    li.insert("actions".into(), a);
                }
                li.insert("quantity".into(), up.get("quantity").cloned().unwrap_or(Value::Null));
                li.insert("unit_price".into(), up.get("unit_price").cloned().unwrap_or(Value::Null));
                let cmp = up.get("compare_at_unit_price").cloned().filter(|v| !v.is_null() && v.as_f64() != Some(0.0)).unwrap_or(Value::Null);
                li.insert("compare_at_unit_price".into(), cmp);
                li.insert("adjustments".into(), json!([]));
                li.insert("detail".into(), Value::Object(detail));
                *slot = Value::Object(li);
            }
        }
    }
    // Dopravy.
    let added: Vec<String> = calc
        .get("shipping_methods")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .filter(|m| m.get("shipping_option_id").is_none())
        .filter_map(|m| s(m, "id").map(str::to_string))
        .collect();
    if !added.is_empty() {
        let methods = rows(sqlx::query("select * from order_shipping_method where id = any($1) and deleted_at is null").bind(&added).fetch_all(pool).await?);
        let taxes = rows(sqlx::query("select * from order_shipping_method_tax_line where shipping_method_id = any($1) and deleted_at is null order by id").bind(&added).fetch_all(pool).await?);
        if let Some(Value::Array(list)) = calc.get_mut("shipping_methods") {
            for slot in list.iter_mut() {
                let Some(sm) = slot.as_object_mut() else { continue };
                let Some(id) = s(sm, "id").map(str::to_string) else { continue };
                if !added.contains(&id) {
                    continue;
                }
                let mut row = methods.iter().find(|m| s(m, "id") == Some(id.as_str())).cloned().unwrap_or_default();
                row.insert("tax_lines".into(), Value::Array(taxes.iter().filter(|t| s(t, "shipping_method_id") == Some(id.as_str())).cloned().map(Value::Object).collect()));
                let actions = sm.remove("actions");
                // Objekt, který `SHIPPING_ADD` založil: `{order_id, return_id, claim_id,
                // exchange_id, amount}` z akce, `id` → `shipping_method_id`.
                let add = actions
                    .as_ref()
                    .and_then(Value::as_array)
                    .and_then(|l| l.iter().filter_map(Value::as_object).find(|a| s(a, "action") == Some("SHIPPING_ADD")).cloned())
                    .unwrap_or_default();
                let mut detail = Obj::new();
                detail.insert("order_id".into(), oid.clone());
                for k in ["return_id", "claim_id", "exchange_id", "amount"] {
                    detail.insert(k.into(), add.get(k).cloned().unwrap_or(Value::Null));
                }
                detail.insert("shipping_method_id".into(), json!(id));
                if let Some(a) = actions {
                    row.insert("actions".into(), a);
                }
                row.insert("adjustments".into(), json!([]));
                row.insert("detail".into(), Value::Object(detail));
                *slot = Value::Object(row);
            }
        }
    }
    Ok(())
}
