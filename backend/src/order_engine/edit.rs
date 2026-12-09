//! Potvrzení úpravy objednávky a platby po ní (díl „edits“):
//!
//! - `confirm_edit` = `confirmOrderEditRequestWorkflow`: změna `confirmed` + nová verze
//!   objednávky (`change::confirm`), rezervace skladu znovu (smazat u odebraných a změněných
//!   řádků, nové = počet − vyskladněno; bez kontroly zásoby — tu dělá brána úpravy), obnova
//!   obchodu po událostech rezervací, `createOrUpdateOrderPaymentCollectionWorkflow`.
//!   Volá ji uložení úpravy (`store/orders/edit.rs`) i zaplacený doplatek úpravy
//!   (odběratel `order-edit-payment`, `checkout::webhook`).
//! - `create_or_update_collection` = `createOrUpdateOrderPaymentCollectionWorkflow`:
//!   otevřená kolekce objednávky (`not_paid` / `awaiting`) dostane částku „zbývá doplatit“
//!   (`summary.pending_difference`); autorizovaná (dobírka, odběr) se **zruší** (platby
//!   bez zachycení zrušené u poskytovatele, kolekce `canceled`) a vznikne nová nezaplacená.
//! - `repair_payments` = `repairPaymentsAfterEdit` (`lib/order-edit/payments.ts`): na nové
//!   kolekci znovu platba „při převzetí“ (relace + autorizace) a doplatek zakázky zpátky
//!   na částku před úpravou.
//!
//! Pasti (změřeno proti Meduse):
//! - `cancelPaymentCollectionWorkflow` nastaví kolekci `canceled` a zruší platby — relace
//!   staré kolekce zůstávají `authorized`, stav kolekce se nepřepočítá.
//! - Nová kolekce vzniká dřív, než se stará zruší (pořadí kroků workflow).

use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    cart::bn::Bn,
    checkout::{dbx, payment},
    error::ApiResult,
    ids,
    provoz::Ctx,
};

type Obj = Map<String, Value>;

/// `confirmOrderEditRequestWorkflow` nad rozpracovanou změnou `change_id`.
pub async fn confirm_edit(ctx: &Ctx, change_id: &str, confirmed_by: Option<&str>) -> ApiResult<()> {
    let order_id: String = sqlx::query_scalar("select order_id from order_change where id = $1").bind(change_id).fetch_one(&ctx.db).await?;
    let sc: Option<String> = sqlx::query_scalar(r#"select sales_channel_id from "order" where id = $1"#).bind(&order_id).fetch_one(&ctx.db).await?;
    let mut tx = ctx.db.begin().await?;
    let before_lines: Vec<String> = sqlx::query_scalar(
        r#"select oi.item_id from order_item oi join "order" o on o.id = oi.order_id and o.version = oi.version where oi.order_id = $1 and oi.deleted_at is null"#,
    )
    .bind(&order_id)
    .fetch_all(&mut *tx)
    .await?;
    // Řádky, kterých se akce úpravy týkají (`ITEM_ADD` / `ITEM_UPDATE` v náhledu).
    let touched: Vec<String> = sqlx::query_scalar(
        "select distinct details->>'reference_id' from order_change_action where order_change_id = $1 and deleted_at is null and action in ('ITEM_ADD', 'ITEM_UPDATE')",
    )
    .bind(change_id)
    .fetch_all(&mut *tx)
    .await?;
    let updated_actions: Vec<String> = sqlx::query_scalar(
        "select distinct details->>'reference_id' from order_change_action where order_change_id = $1 and deleted_at is null and action = 'ITEM_UPDATE'",
    )
    .bind(change_id)
    .fetch_all(&mut *tx)
    .await?;
    super::change::confirm(&mut tx, change_id, confirmed_by).await?;
    let after_items = sqlx::query(
        r#"select oi.item_id, li.variant_id, oi.quantity::float8 as quantity, oi.fulfilled_quantity::float8 as fulfilled
             from order_item oi join "order" o on o.id = oi.order_id and o.version = oi.version
             join order_line_item li on li.id = oi.item_id
            where oi.order_id = $1 and oi.deleted_at is null"#,
    )
    .bind(&order_id)
    .fetch_all(&mut *tx)
    .await?;
    let after_ids: Vec<String> = after_items.iter().map(|r| r.get::<String, _>("item_id")).collect();
    let mut to_unreserve: Vec<String> = before_lines.iter().filter(|id| !after_ids.contains(id)).cloned().collect();
    to_unreserve.extend(updated_actions.iter().filter(|id| after_ids.contains(id)).cloned());
    let to_reserve: Vec<(String, Option<String>, f64)> = after_items
        .iter()
        .filter(|r| touched.contains(&r.get::<String, _>("item_id")))
        .map(|r| (r.get::<String, _>("item_id"), r.get::<Option<String>, _>("variant_id"), r.get::<f64, _>("quantity") - r.get::<Option<f64>, _>("fulfilled").unwrap_or(0.0)))
        .collect();
    let (deleted, created) = rereserve(&mut tx, sc.as_deref(), &to_unreserve, &to_reserve).await?;
    tx.commit().await?;
    if !deleted.is_empty() || !created.is_empty() {
        crate::checkout::pickup::schedule_revalidate(ctx);
    }
    create_or_update_collection(ctx, &order_id).await
}

/// `deleteReservationsByLineItemsStep` + `prepareConfirmInventoryInput` + `reserveInventoryStep`:
/// rezervace řádků pryč (úroveň `reserved −`), nové rezervace na `počet − vyskladněno`
/// (místo podle dostupnosti PŘED smazáním). Vrací (smazané, založené).
pub async fn rereserve(
    tx: &mut sqlx::PgConnection,
    sales_channel_id: Option<&str>,
    unreserve: &[String],
    reserve: &[(String, Option<String>, f64)],
) -> ApiResult<(Vec<String>, Vec<String>)> {
    use rust_decimal::Decimal as D;
    let d = |v: f64| D::try_from(v).unwrap_or(D::ZERO);
    // Dostupnost na úrovních před smazáním (jako dotaz `refreshedOrder` ve workflow).
    let vids: Vec<String> = reserve.iter().filter_map(|(_, v, _)| v.clone()).collect();
    let vrows = sqlx::query("select id, manage_inventory, allow_backorder from product_variant where id = any($1) and deleted_at is null").bind(&vids).fetch_all(&mut *tx).await?;
    let links = sqlx::query("select variant_id, inventory_item_id, required_quantity from product_variant_inventory_item where variant_id = any($1) and deleted_at is null")
        .bind(&vids)
        .fetch_all(&mut *tx)
        .await?;
    let inv_ids: Vec<String> = links.iter().map(|r| r.get::<String, _>("inventory_item_id")).collect();
    let levels = sqlx::query("select id, inventory_item_id, location_id, stocked_quantity - reserved_quantity as avail from inventory_level where inventory_item_id = any($1) and deleted_at is null")
        .bind(&inv_ids)
        .fetch_all(&mut *tx)
        .await?;
    let channel_locs: Vec<String> = match sales_channel_id {
        Some(sc) => sqlx::query_scalar(
            "select l.stock_location_id from sales_channel_stock_location l join stock_location s on s.id = l.stock_location_id and s.deleted_at is null
              where l.sales_channel_id = $1 and l.deleted_at is null",
        )
        .bind(sc)
        .fetch_all(&mut *tx)
        .await?,
        None => vec![],
    };
    let avail = |inv: &str, loc: &str| -> Option<D> {
        levels.iter().find(|l| l.get::<String, _>("inventory_item_id") == inv && l.get::<String, _>("location_id") == loc).map(|l| l.get::<D, _>("avail"))
    };

    // Smazat rezervace řádků.
    let old = sqlx::query("select id, inventory_item_id, location_id, quantity from reservation_item where line_item_id = any($1) and deleted_at is null")
        .bind(unreserve)
        .fetch_all(&mut *tx)
        .await?;
    let mut deleted = Vec::new();
    for r in &old {
        let id: String = r.get("id");
        let q: D = r.get("quantity");
        sqlx::query("update reservation_item set deleted_at = now(), updated_at = now() where id = $1").bind(&id).execute(&mut *tx).await?;
        bump_reserved(tx, r.get("inventory_item_id"), r.get("location_id"), -q).await?;
        deleted.push(id);
    }

    // Nové rezervace.
    let mut created = Vec::new();
    for (line, vid, qty) in reserve {
        let Some(vid) = vid else { continue };
        let Some(v) = vrows.iter().find(|r| r.get::<String, _>("id") == *vid) else { continue };
        if !v.get::<bool, _>("manage_inventory") {
            continue;
        }
        let backorder: bool = v.get("allow_backorder");
        for l in links.iter().filter(|r| r.get::<String, _>("variant_id") == *vid) {
            let inv: String = l.get("inventory_item_id");
            let need = D::from(l.get::<i32, _>("required_quantity")) * d(*qty);
            let with_avail: Vec<&String> = channel_locs.iter().filter(|loc| avail(&inv, loc).is_some_and(|a| a >= need)).collect();
            let with_level: Vec<&String> = channel_locs.iter().filter(|loc| avail(&inv, loc).is_some()).collect();
            let loc = with_avail.first().or(with_level.first()).copied().or(channel_locs.first()).cloned();
            let id = ids::entity_id("resitem");
            let mut x = Obj::new();
            x.insert("id".into(), json!(id));
            x.insert("line_item_id".into(), json!(line));
            x.insert("inventory_item_id".into(), json!(inv));
            super::change::money(&mut x, "quantity", need);
            x.insert("allow_backorder".into(), json!(backorder));
            x.insert("location_id".into(), json!(loc));
            crate::admin::write::wdb::insert(&mut *tx, "reservation_item", &x).await?;
            if let Some(loc) = &loc {
                bump_reserved(tx, inv.clone(), loc.clone(), need).await?;
            }
            created.push(id);
        }
    }
    Ok((deleted, created))
}

/// `inventory_level.reserved_quantity += d` (kus, místo).
async fn bump_reserved(tx: &mut sqlx::PgConnection, inv: String, loc: String, d: rust_decimal::Decimal) -> ApiResult<()> {
    let row = sqlx::query("select id, reserved_quantity from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null limit 1")
        .bind(&inv)
        .bind(&loc)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = row else { return Ok(()) };
    let id: String = row.get("id");
    let cur: rust_decimal::Decimal = row.get("reserved_quantity");
    let mut ch = Obj::new();
    super::change::money(&mut ch, "reserved_quantity", cur + d);
    crate::admin::write::wdb::force_update(&mut *tx, "inventory_level", &id, &ch).await?;
    Ok(())
}

/// `summary.pending_difference` aktuální verze objednávky.
async fn pending_difference(ctx: &Ctx, order_id: &str) -> ApiResult<Bn> {
    let totals: Option<Value> = sqlx::query_scalar(
        r#"select s.totals from order_summary s join "order" o on o.id = s.order_id and o.version = s.version where s.order_id = $1 and s.deleted_at is null limit 1"#,
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await?
    .flatten();
    let t = totals.unwrap_or(Value::Null);
    // Workflow čte objednávku se součty: `decorateCartTotals` souhrn přepočítá
    // (`total − vyžádané vratky − transakce`) — liší se od uloženého jen s vratkou.
    if let Some(o) = super::preview::base(&ctx.db, order_id).await? {
        let requested = crate::store::orders::totals::get(&o, "return_requested_total");
        if !requested.is_zero() {
            if let Some(r) = o.get("summary").and_then(|s| s.get("raw_pending_difference")).filter(|r| !r.is_null()) {
                return Ok(Bn::from_json(r));
            }
        }
    }
    Ok(match t.get("raw_pending_difference") {
        Some(r) if !r.is_null() => Bn::from_json(r),
        _ => t.get("pending_difference").map(Bn::from_json).unwrap_or(Bn::ZERO),
    })
}

/// `createOrderPaymentCollectionWorkflow` (kolekce + odkaz na objednávku) → id kolekce.
pub async fn create_order_collection(ctx: &Ctx, order_id: &str, amount: &Bn) -> ApiResult<String> {
    let currency: String = sqlx::query_scalar(r#"select currency_code from "order" where id = $1"#).bind(order_id).fetch_one(&ctx.db).await?;
    let id = ids::entity_id("pay_col");
    let mut row = Obj::new();
    row.insert("id".into(), json!(id));
    row.insert("currency_code".into(), json!(currency));
    dbx::money(&mut row, "amount", amount);
    row.insert("status".into(), json!("not_paid"));
    dbx::insert(&ctx.db, "payment_collection", &row).await?;
    let mut link = Obj::new();
    link.insert("id".into(), json!(ids::entity_id("ordpay")));
    link.insert("order_id".into(), json!(order_id));
    link.insert("payment_collection_id".into(), json!(id));
    dbx::insert(&ctx.db, "order_payment_collection", &link).await?;
    Ok(id)
}

/// `createOrUpdateOrderPaymentCollectionWorkflow({ order_id })` (bez částky).
pub async fn create_or_update_collection(ctx: &Ctx, order_id: &str) -> ApiResult<()> {
    let existing = sqlx::query(
        "select pc.id, pc.status::text as status, pc.raw_amount from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
          where opc.order_id = $1 and opc.deleted_at is null and pc.status::text in ('not_paid', 'awaiting', 'authorized', 'partially_authorized')
          order by pc.created_at, pc.id limit 1",
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await?
    .map(|r| (r.get::<String, _>("id"), r.get::<String, _>("status"), r.get::<Option<Value>, _>("raw_amount")));
    let pending = pending_difference(ctx, order_id).await?;
    let recreate = existing.as_ref().is_some_and(|(_, st, _)| st == "authorized" || st == "partially_authorized");
    if let Some((id, _, raw)) = &existing {
        // Stejná částka = MikroORM nic nezapíše.
        let same = raw.as_ref().is_some_and(|r| Bn::from_json(r) == pending);
        if !recreate && pending.gte(&Bn::ZERO) && !same {
            let mut ch = Obj::new();
            dbx::money(&mut ch, "amount", &pending);
            dbx::update(&ctx.db, "payment_collection", id, &ch).await?;
        }
    }
    if (existing.is_none() || recreate) && pending.gt(&Bn::ZERO) {
        create_order_collection(ctx, order_id, &pending).await?;
    }
    if let (Some((id, _, _)), true) = (&existing, recreate && pending.gt(&Bn::ZERO)) {
        cancel_collection(ctx, id).await?;
    }
    Ok(())
}

/// `cancelPaymentCollectionWorkflow`: stav `canceled` (se zachycením `partially_captured`),
/// platby bez zachycení zrušené u poskytovatele.
pub async fn cancel_collection(ctx: &Ctx, pc_id: &str) -> ApiResult<()> {
    let pc = payment::collection(&ctx.db, pc_id).await?.unwrap_or_default();
    let captured = payment::bn(&pc, "captured_amount");
    let mut ch = Obj::new();
    ch.insert("status".into(), json!(if captured.gt(&Bn::ZERO) { "partially_captured" } else { "canceled" }));
    dbx::update(&ctx.db, "payment_collection", pc_id, &ch).await?;
    let ids: Vec<String> = sqlx::query_scalar("select id from payment where payment_collection_id = $1 and deleted_at is null and captured_at is null order by created_at, id")
        .bind(pc_id)
        .fetch_all(&ctx.db)
        .await?;
    for id in ids {
        payment::cancel_payment(ctx, &id).await?;
    }
    Ok(())
}

/// Stav plateb PŘED potvrzením úpravy (`payLaterProviderOf`, `balanceSnapshotOf`).
#[derive(Clone, Debug, Default)]
pub struct PaymentsBefore {
    pub pay_later: Option<String>,
    pub balance: Option<(String, Bn)>,
}

impl PaymentsBefore {
    /// Z kolekcí objednávky (`payment_collections` s `payments`).
    pub fn of(order: &Value) -> Self {
        let cols: Vec<Value> = order.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
        let pay_later = cols
            .iter()
            .flat_map(|c| c.get("payments").and_then(Value::as_array).cloned().unwrap_or_default())
            .find(|p| p.get("canceled_at").is_none_or(Value::is_null) && p.get("provider_id").and_then(Value::as_str).is_some_and(|x| x.to_lowercase().contains("dobirka") || x.to_lowercase().contains("pickup")))
            .and_then(|p| p.get("provider_id").and_then(Value::as_str).map(str::to_string));
        // `findOpenBalanceCollection(order)` + příznak doplatku.
        let open: Vec<&Value> = cols
            .iter()
            .filter(|c| {
                ["not_paid", "awaiting"].contains(&c.get("status").and_then(Value::as_str).unwrap_or("").to_lowercase().as_str())
                    && crate::store::orders::totals::dec(c.get("captured_amount")) <= rust_decimal::Decimal::new(5, 3)
            })
            .collect();
        let flag = |c: &Value| c.get("metadata").and_then(|m| m.get("made_to_order_balance")).is_some_and(crate::cart::project::truthy_js);
        let tagged = |c: &Value| c.get("metadata").and_then(|m| m.get("production_order_id")).is_some_and(crate::cart::project::truthy_js);
        let balance = open.iter().find(|c| flag(c) && !tagged(c)).or(open.first()).filter(|c| flag(c));
        Self {
            pay_later,
            balance: balance.map(|c| (c.get("id").and_then(Value::as_str).unwrap_or("").to_string(), Bn::from_json(c.get("amount").unwrap_or(&Value::Null)))),
        }
    }
}

/// `repairPaymentsAfterEdit` → `pay_later`: `kept` | `restored` | `missing` | `None`.
pub async fn repair_payments(ctx: &Ctx, order_id: &str, before: &PaymentsBefore) -> ApiResult<Option<&'static str>> {
    if let Some((id, amount)) = &before.balance {
        let pc = payment::collection(&ctx.db, id).await?;
        if let Some(pc) = pc {
            let st = pc.get("status").and_then(Value::as_str).unwrap_or("").to_lowercase();
            let cur = payment::bn(&pc, "amount");
            let d = cur.sub(*amount);
            let d = if d.lt(&Bn::ZERO) { d.neg() } else { d };
            if (st == "not_paid" || st == "awaiting") && d.gt(&Bn::from_f64(0.01)) {
                let mut ch = Obj::new();
                dbx::money(&mut ch, "amount", amount);
                dbx::update(&ctx.db, "payment_collection", id, &ch).await?;
            }
        }
    }
    let Some(provider) = &before.pay_later else { return Ok(None) };
    let active = |provider: String| async move {
        sqlx::query_scalar::<_, bool>(
            "select exists(select 1 from order_payment_collection opc join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null
              where opc.order_id = $1 and opc.deleted_at is null and p.canceled_at is null and p.provider_id = $2)",
        )
        .bind(order_id)
        .bind(provider)
        .fetch_one(&ctx.db)
        .await
    };
    if active(provider.clone()).await? {
        return Ok(Some("kept"));
    }
    let target: Option<String> = sqlx::query_scalar(
        "select pc.id from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
          where opc.order_id = $1 and opc.deleted_at is null and lower(pc.status::text) in ('not_paid', 'awaiting')
            and not coalesce((pc.metadata->>'made_to_order_balance') in ('true'), false)
            and not exists(select 1 from payment p where p.payment_collection_id = pc.id and p.deleted_at is null and p.canceled_at is null)
          order by pc.created_at, pc.id limit 1",
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await?;
    let Some(target) = target else { return Ok(Some("missing")) };
    let session = payment::create_session(ctx, &target, provider, None, None).await?;
    let sid = session.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    if let Err(e) = payment::authorize_session(ctx, &sid).await {
        return Err(e.into_api());
    }
    Ok(Some(if active(provider.clone()).await? { "restored" } else { "missing" }))
}
