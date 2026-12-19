//! Odběratelé projektu na události vyřízení objednávky (Medusa je pouští souběžně po
//! dokončení workflow; tady po potvrzení zápisu na pozadí, každý sám za sebe):
//!
//! | Událost | Odběratelé |
//! |---|---|
//! | `shipment.created` | `provoz-events` (deník), `settle-service-lines` (balné / doběrečné vyskladněné a odeslané spolu se zbožím), `reconcile-merchant-order` (fáze → Odesláno), `idoklad-invoice` (faktura u dobírky), `customer-emails` (odesláno / u odběru „máte u sebe“), `clearance-settle` |
//! | `delivery.created` | `customer-emails` (jen osobní odběr), `clearance-settle` |
//! | `order.fulfillment_canceled` | `reconcile-merchant-order` (bez platné expedice → Připravujeme) |
//! | `order.canceled` | `provoz-events`, `reconcile-merchant-order` (→ Zrušeno), `customer-emails` (`order-cancelled`), `clearance-settle`, `gift-voucher-orders` (`claims::vouchers`) |
//! | `inventory-level.*`, `reservation-item.*` | `revalidate-storefront` (`admin::write::events`) |

use std::sync::Arc;

use serde_json::{json, Map, Value};
use sqlx::Row;

use super::change::{self, Action, NewChange};
use crate::{
    admin::write::{events as wev, merchant_orders as mo},
    provoz::{self, customer_email as ce, hlidka},
    AppState,
};

#[derive(Clone, Debug)]
pub enum OrderEvent {
    ShipmentCreated { fulfillment_id: String, order_id: String },
    DeliveryCreated { fulfillment_id: String, order_id: String },
    FulfillmentCanceled { order_id: String },
    OrderCanceled { order_id: String },
    /// `order.completed` (`completeOrderWorkflow` — sledování zásilky: převzato).
    OrderCompleted { order_id: String },
    /// `order.return_requested` (`confirmReturnRequestWorkflow`): `customer-emails` →
    /// „Vrácení schváleno“ (`return-approved`).
    ReturnRequested { order_id: String, return_id: String },
}

fn ctx_of(state: &AppState) -> provoz::Ctx {
    provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

/// Odběratelé na pozadí (po odpovědi).
pub fn emit(state: &Arc<AppState>, events: Vec<OrderEvent>) {
    let state = state.clone();
    tokio::spawn(async move {
        for ev in events {
            dispatch(&state, ev).await;
        }
    });
}

/// Úroveň skladu a rezervace → obnova obchodu (`revalidate-storefront`, sloučeně).
pub fn emit_stock(state: &Arc<AppState>, levels: &[String], reservations: &[String]) {
    let mut ev = Vec::new();
    if !levels.is_empty() {
        ev.push(wev::Event::new("inventory-level.updated", levels.to_vec()));
    }
    if !reservations.is_empty() {
        ev.push(wev::Event::new("reservation-item.updated", reservations.to_vec()));
    }
    if !ev.is_empty() {
        wev::emit(state, ev);
    }
}

/// Odběratelé jedné události hned (volající čeká — job i sledování zásilky).
pub async fn dispatch(state: &Arc<AppState>, ev: OrderEvent) {
    let ctx = ctx_of(state);
    match ev {
        OrderEvent::ShipmentCreated { fulfillment_id, order_id } => {
            hlidka::zapis_provoz(
                &ctx,
                hlidka::Zapis {
                    druh: "objednavka",
                    akce: "shipment.created".into(),
                    stav: "ok",
                    kdo: Some("systém".into()),
                    popis: Some("zásilka podána".into()),
                    ceho_se_tyka: Some(("shipment".into(), fulfillment_id.clone())),
                    ..Default::default()
                },
            )
            .await;
            // Faktura u dobírky (`idoklad-invoice`) dřív než balné a doběrečné: v Meduse běží
            // odběratelé souběžně a faktura si objednávku načte hned (stav po odeslání zboží,
            // `partially_shipped`), zatímco `settle-service-lines` teprve zakládá další dvě verze.
            // Rust po sobě — e-mail s fakturou by jinak nesl objednávku až po vyskladnění balného.
            if is_dobirka(&ctx, &order_id).await {
                if let Err(e) = crate::checkout::invoice::ensure_invoice(&ctx, &order_id, "handover", false).await {
                    tracing::warn!("[idoklad] {e:#}");
                }
            }
            if let Err(e) = settle_service_lines(state, &order_id).await {
                tracing::warn!("[balné] Servisní řádky k plnění {fulfillment_id} se nepodařilo zapsat: {e:?}");
            }
            mo::reconcile(state, &order_id, "shipped", &["cancelled"]).await;
            if let Err(e) = on_shipment_created(&ctx, &order_id, &fulfillment_id).await {
                tracing::warn!("[emails] shipment.created {fulfillment_id}: {e:#}");
            }
            clearance(&ctx).await;
        }
        OrderEvent::DeliveryCreated { fulfillment_id, order_id } => {
            if mo::is_pickup(&ctx.db, &order_id).await.unwrap_or(false) {
                if let Some((data, email, locale)) = common(&ctx, &order_id).await {
                    let mut data = data;
                    data.insert("withdrawalUrl".into(), json!(withdrawal_url(&ctx, &order_id).await));
                    let _ = ce::send_customer_email(
                        &ctx,
                        ce::CustomerEmail { template: "order-delivered".into(), to: email, key: format!("deliver:{fulfillment_id}"), data, order_id: Some(order_id.clone()), locale: Some(locale) },
                    )
                    .await
                    .map_err(|e| tracing::warn!("[emails] delivery.created: {e:#}"));
                }
            }
            clearance(&ctx).await;
        }
        OrderEvent::FulfillmentCanceled { order_id } => {
            let active: bool = sqlx::query_scalar(
                "select exists(select 1 from order_fulfillment ofu join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null
                  where ofu.order_id = $1 and ofu.deleted_at is null and f.canceled_at is null)",
            )
            .bind(&order_id)
            .fetch_one(&ctx.db)
            .await
            .unwrap_or(true);
            if !active {
                mo::reconcile(state, &order_id, "working", &["cancelled"]).await;
            }
        }
        OrderEvent::ReturnRequested { order_id, return_id } => {
            if let Err(e) = on_return_requested(&ctx, &order_id, &return_id).await {
                tracing::warn!("[emails] order.return_requested {order_id}: {e:#}");
            }
        }
        OrderEvent::OrderCompleted { order_id } => {
            hlidka::zapis_provoz(
                &ctx,
                hlidka::Zapis {
                    druh: "objednavka",
                    akce: "order.completed".into(),
                    stav: "ok",
                    kdo: Some("systém".into()),
                    popis: Some("objednávka dokončena".into()),
                    ceho_se_tyka: Some(("order".into(), order_id.clone())),
                    ..Default::default()
                },
            )
            .await;
            clearance(&ctx).await;
        }
        OrderEvent::OrderCanceled { order_id } => {
            hlidka::zapis_provoz(
                &ctx,
                hlidka::Zapis {
                    druh: "objednavka",
                    akce: "order.canceled".into(),
                    stav: "ok",
                    kdo: Some("systém".into()),
                    popis: Some("objednávka zrušena".into()),
                    ceho_se_tyka: Some(("order".into(), order_id.clone())),
                    ..Default::default()
                },
            )
            .await;
            mo::reconcile(state, &order_id, "cancelled", &["cancelled", "shipped"]).await;
            if let Err(e) = on_order_canceled(&ctx, &order_id).await {
                tracing::warn!("[emails] order.canceled {order_id}: {e:#}");
            }
            // `gift-voucher-orders`: uplatněné částky zpět na poukaz, koupené poukazy zrušit.
            if let Err(e) = crate::claims::vouchers::reverse_for_canceled_order(&ctx, &order_id).await {
                tracing::error!("[poukazy] order.canceled {order_id}: {e:#}");
            }
            clearance(&ctx).await;
        }
    }
}

async fn clearance(ctx: &provoz::Ctx) {
    if let Err(e) = crate::jobs::sales::settle_sold_clearance(ctx).await {
        tracing::warn!("[clearance] Dořešení prodaného kusu se nepovedlo (dožene hodinová úloha): {e:#}");
    }
}

async fn is_dobirka(ctx: &provoz::Ctx, order_id: &str) -> bool {
    sqlx::query_scalar::<_, bool>(
        "select exists(select 1 from order_payment_collection opc join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null
          where opc.order_id = $1 and opc.deleted_at is null and p.provider_id = 'pp_dobirka_ceska-posta')",
    )
    .bind(order_id)
    .fetch_one(&ctx.db)
    .await
    .unwrap_or(false)
}

// ── e-maily zákazníkovi ─────────────────────────────────────────────────────────

/// `common(order)` + adresát a jazyk (`customer-emails.ts`).
async fn common(ctx: &provoz::Ctx, order_id: &str) -> Option<(Map<String, Value>, Option<String>, &'static str)> {
    let o = sqlx::query(
        r#"select o.id, o.display_id, o.email, o.metadata, c.first_name c_first, c.last_name c_last,
                  sa.first_name s_first, sa.last_name s_last, sa.country_code ship_cc, ba.country_code bill_cc
             from "order" o left join customer c on c.id = o.customer_id
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await
    .ok()
    .flatten()?;
    let locale = ce::email_locale_of(&ce::LocaleSource { metadata: o.get("metadata"), shipping_country: o.get("ship_cc"), billing_country: o.get("bill_cc") });
    let pair = |f: &str, l: &str| -> (Option<String>, Option<String>) { (o.get(f), o.get(l)) };
    let mut data = Map::new();
    data.insert("customerName".into(), json!(ce::customer_name(&[pair("c_first", "c_last"), pair("s_first", "s_last")])));
    let display: Option<i32> = o.get("display_id");
    data.insert("orderNumber".into(), json!(format!("#{}", display.map(|d| d.to_string()).unwrap_or_default()).trim().to_string()));
    data.insert("orderLink".into(), json!(ce::order_link(ctx, order_id)));
    Some((data, o.get("email"), locale))
}

/// `onReturnRequested` (`customer-emails.ts`): nativní vratka vznikla = majitelka ji
/// se zákazníkem domluvila → „Vrácení schváleno“ s adresou, kam věci poslat. Přeskočí se,
/// když už k objednávce rozhodla žádost z modulu Vrácení (ta poslala vlastní e-mail).
async fn on_return_requested(ctx: &provoz::Ctx, order_id: &str, return_id: &str) -> anyhow::Result<()> {
    let Some((mut data, email, locale)) = common(ctx, order_id).await else { return Ok(()) };
    let decided: bool = sqlx::query_scalar(
        "select exists(select 1 from return_request where order_id = $1 and deleted_at is null and status in ('approved', 'received', 'resolved', 'rejected'))",
    )
    .bind(order_id)
    .fetch_one(&ctx.db)
    .await
    .unwrap_or(false);
    if decided {
        tracing::info!("[emails] Přeskakuji nativní return-approved pro objednávku {order_id} — modul Vrácení už rozhodl a e-mail poslal.");
        return Ok(());
    }
    // Položky vratky jmény v pořadí řádků vratky: `query.graph` je čte bez ORDER BY (fyzické pořadí =
    // pořadí založení z akcí); podle `id` (náhodná část ULID v téže ms) by se u dvou kusů přehazovaly.
    let lines = sqlx::query(
        r#"select ri.quantity::text as quantity, li.title, li.product_title, li.metadata
             from return_item ri
             join "order" o on o.id = $2
             join order_item oi on oi.item_id = ri.item_id and oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
             join order_line_item li on li.id = ri.item_id
            where ri.return_id = $1 and ri.deleted_at is null order by ri.ctid"#,
    )
    .bind(return_id)
    .bind(order_id)
    .fetch_all(&ctx.db)
    .await
    .unwrap_or_default();
    let pieces = match locale {
        "cs" | "sk" => "ks",
        "pl" => "szt.",
        "de" => "Stk.",
        _ => "pcs",
    };
    let names: Vec<String> = lines
        .iter()
        .map(|r| {
            let item = json!({ "title": r.get::<Option<String>, _>("title"), "product_title": r.get::<Option<String>, _>("product_title"), "metadata": r.get::<Option<Value>, _>("metadata") });
            let mut title = ce::localized_line_title(&item, locale);
            if title.is_empty() {
                title = r.get::<Option<String>, _>("title").unwrap_or_default();
            }
            let q: f64 = r.get::<Option<String>, _>("quantity").and_then(|q| q.parse().ok()).unwrap_or(0.0);
            if q > 1.0 {
                format!("{title} ({} {pieces})", crate::body::js_string(&json!(q)))
            } else {
                title
            }
        })
        .collect();
    let approved = names.join(", ");
    if !approved.is_empty() {
        data.insert("approvedItems".into(), json!(approved));
    }
    data.insert("resolution".into(), json!("refund"));
    data.insert("goodsReturnRequired".into(), json!(true));
    let method = match locale {
        "cs" => "Zásilka na adresu provozovny",
        "sk" => "Zásielka na adresu provozovny",
        "pl" => "Przesyłka na adres pracowni",
        "de" => "Paket an die Adresse der Werkstatt",
        _ => "Parcel sent to the studio address",
    };
    data.insert("returnMethod".into(), json!(method));
    // Adresa a pokyny z nastavení obchodu (výchozí hodnota `getMerchantSettings`).
    let settings = crate::provoz::settings::load(&ctx.db).await.ok();
    let raw = settings.as_ref().map(|s| s.raw.clone()).unwrap_or_default();
    let address = match raw.get("return_address") {
        Some(Value::String(a)) if !a.is_empty() => a.clone(),
        Some(Value::String(_)) => "Family of Move\nMírové náměstí 1396\n397 01 Písek".to_string(),
        _ => "Radek Keclík\nMírové náměstí 1396\n397 01 Písek".to_string(),
    };
    data.insert("returnAddress".into(), json!(address));
    if let Some(i) = raw.get("return_instructions").and_then(Value::as_str).map(str::trim).filter(|i| !i.is_empty()) {
        data.insert("returnInstructions".into(), json!(i));
    }
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "return-approved".into(), to: email, key: format!("return-approved:{return_id}"), data, order_id: Some(order_id.into()), locale: Some(locale) }).await?;
    Ok(())
}

/// `withdrawalUrlFor` — prázdný u čisté zakázky a zrušené objednávky.
pub async fn withdrawal_url(ctx: &provoz::Ctx, order_id: &str) -> String {
    let Ok(Some(order)) = crate::store::orders::claims::order::load(&ctx.db, order_id).await else { return String::new() };
    use crate::store::orders::claims::rules;
    if rules::all_made_to_order(&order) || rules::is_order_cancelled(&order) {
        return String::new();
    }
    crate::checkout::confirmation::order_access_url(ctx, order_id, "odstoupeni")
}

const CP_TRACKING_URL_BASE: &str = "https://www.postaonline.cz/trackandtrace/-/zasilka/cislo?parcelNumbers=";

/// „Objednávka odeslána“ (`order-shipment`, klíč `ship:<objednávka>`): `shipmentTracking`
/// z metadat objednávky (`cp_label_tracking`), jinak ze štítku expedice (`fallback`).
pub async fn send_shipment_email(ctx: &provoz::Ctx, order_id: &str, fallback: Option<(String, String)>) -> anyhow::Result<()> {
    let Some((mut data, email, locale)) = common(ctx, order_id).await else { return Ok(()) };
    let meta: Option<Value> = sqlx::query_scalar(r#"select metadata from "order" where id = $1"#).bind(order_id).fetch_optional(&ctx.db).await?.flatten();
    let method = sqlx::query(
        r#"select sm.name, sm.data from order_shipping os join "order" o on o.id = os.order_id and os.version = o.version
             join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
            where os.order_id = $1 and os.deleted_at is null order by sm.id limit 1"#,
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await?;
    let (name, mdata): (Option<String>, Option<Value>) = method.map(|r| (r.get("name"), r.get("data"))).unwrap_or((None, None));
    let code = mdata.as_ref().and_then(|d| d.get("service_code")).map(crate::body::js_string).unwrap_or_default().to_uppercase();
    let carrier = match code.as_str() {
        "NB" => "Česká pošta – Balíkovna".to_string(),
        "DR" => "Česká pošta".to_string(),
        _ => name.unwrap_or_default().trim().to_string(),
    };
    let from_meta = meta.as_ref().and_then(|m| m.get("cp_label_tracking")).and_then(Value::as_str).map(|s| s.trim().to_string()).unwrap_or_default();
    let (number, link) = if !from_meta.is_empty() {
        let url = format!("{CP_TRACKING_URL_BASE}{}", urlencoding(&from_meta));
        (from_meta, url)
    } else {
        fallback.unwrap_or_default()
    };
    data.insert("carrierName".into(), json!(carrier));
    data.insert("trackingNumber".into(), json!(number));
    data.insert("trackingLink".into(), json!(link));
    data.insert("withdrawalUrl".into(), json!(withdrawal_url(ctx, order_id).await));
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "order-shipment".into(), to: email, key: format!("ship:{order_id}"), data, order_id: Some(order_id.into()), locale: Some(locale) }).await?;
    Ok(())
}

fn urlencoding(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

async fn on_shipment_created(ctx: &provoz::Ctx, order_id: &str, fulfillment_id: &str) -> anyhow::Result<()> {
    if mo::is_pickup(&ctx.db, order_id).await.unwrap_or(false) {
        let Some((mut data, email, locale)) = common(ctx, order_id).await else { return Ok(()) };
        data.insert("withdrawalUrl".into(), json!(withdrawal_url(ctx, order_id).await));
        ce::send_customer_email(ctx, ce::CustomerEmail { template: "order-delivered".into(), to: email, key: format!("ship:{fulfillment_id}"), data, order_id: Some(order_id.into()), locale: Some(locale) }).await?;
        return Ok(());
    }
    let label = sqlx::query("select tracking_number, tracking_url from fulfillment_label where fulfillment_id = $1 and deleted_at is null order by ctid limit 1")
        .bind(fulfillment_id)
        .fetch_optional(&ctx.db)
        .await?;
    let fallback = label.map(|r| (r.get::<Option<String>, _>("tracking_number").unwrap_or_default(), r.get::<Option<String>, _>("tracking_url").unwrap_or_default()));
    send_shipment_email(ctx, order_id, fallback).await
}

/// „Objednávka zrušena“ (`order-cancelled`) — ne u auto-zrušení ze žádosti (§ 13.1).
async fn on_order_canceled(ctx: &provoz::Ctx, order_id: &str) -> anyhow::Result<()> {
    let auto: bool = sqlx::query_scalar(
        "select exists(select 1 from return_request where order_id = $1 and deleted_at is null and status = 'resolved' and decision_note = any($2))",
    )
    .bind(order_id)
    .bind(vec![
        "Automaticky — nezaplaceno, neodesláno".to_string(),
        "Automaticky — zrušení zakázky zákazníkem (OP, čl. Výroba na zakázku)".to_string(),
        "Automaticky — doplatek nezaplacen 30 dnů po výzvě a připomenutí (OP, čl. Výroba na zakázku)".to_string(),
    ])
    .fetch_one(&ctx.db)
    .await
    .unwrap_or(false);
    if auto {
        return Ok(());
    }
    let Some((mut data, email, locale)) = common(ctx, order_id).await else { return Ok(()) };
    let (meta, currency): (Option<Value>, Option<String>) =
        sqlx::query_as(r#"select metadata, currency_code from "order" where id = $1"#).bind(order_id).fetch_one(&ctx.db).await?;
    let refunded: f64 = meta
        .as_ref()
        .and_then(|m| m.get("refund_history"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter(|e| e.is_object()).map(|e| ce::to_number(e.get("amount"))).sum())
        .unwrap_or(0.0);
    data.insert("refundRecorded".into(), json!(refunded > 0.0));
    if refunded > 0.0 {
        data.insert("refundAmount".into(), json!(ce::format_money(refunded, currency.as_deref(), locale)));
    }
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "order-cancelled".into(), to: email, key: format!("cancel:{order_id}"), data, order_id: Some(order_id.into()), locale: Some(locale) }).await?;
    Ok(())
}

// ── settle-service-lines ────────────────────────────────────────────────────────

/// `settleServiceLines`: balné a doběrečné (`!requires_shipping` a značka servisního
/// řádku) se zapíšou jako vyskladněné a odeslané (`registerFulfillment` /
/// `registerShipment`, reference `service_line`).
pub async fn settle_service_lines(state: &AppState, order_id: &str) -> anyhow::Result<()> {
    let rows = sqlx::query(
        r#"select o.status::text as status, li.id, li.requires_shipping, li.metadata, li.variant_id, li.product_id, li.title,
                  oi.quantity, oi.raw_quantity, oi.fulfilled_quantity, oi.raw_fulfilled_quantity, oi.shipped_quantity, oi.raw_shipped_quantity
             from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where oi.order_id = $1 and oi.deleted_at is null order by oi.ctid"#,
    )
    .bind(order_id)
    .fetch_all(&state.db)
    .await?;
    if rows.first().map(|r| r.get::<String, _>("status")).as_deref() == Some("canceled") || rows.is_empty() {
        return Ok(());
    }
    let progress = |r: &sqlx::postgres::PgRow, field: &str| -> f64 {
        let m = crate::db::row_json(r);
        let direct = ce::to_number(m.get(field));
        if direct > 0.0 {
            direct
        } else {
            ce::to_number(m.get(&format!("raw_{field}")).and_then(|v| v.get("value")))
        }
    };
    let mut fulfill = Vec::new();
    let mut ship = Vec::new();
    for r in &rows {
        let m = crate::db::row_json(r);
        let item = json!({ "metadata": m.get("metadata"), "variant_id": m.get("variant_id"), "product_id": m.get("product_id"), "title": m.get("title") });
        if m.get("requires_shipping").and_then(Value::as_bool).unwrap_or(false) || !ce::is_service_line(&item) {
            continue;
        }
        let q = ce::to_number(m.get("raw_quantity").and_then(|v| v.get("value"))).max(ce::to_number(m.get("quantity")));
        let id = m.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        let f = q - progress(r, "fulfilled_quantity");
        if f > 0.0 {
            fulfill.push((id.clone(), f));
        }
        let s = q - progress(r, "shipped_quantity");
        if s > 0.0 {
            ship.push((id, s));
        }
    }
    let desc = "Balné / doběrečné — zapsáno spolu s odesláním zboží";
    for (action, list) in [("FULFILL_ITEM", &fulfill), ("SHIP_ITEM", &ship)] {
        if list.is_empty() {
            continue;
        }
        let mut tx = state.db.begin().await?;
        let actions = list.iter().map(|(id, q)| Action::item(action, "service_line", order_id, id, crate::db::num_json(*q))).collect();
        change::register(&mut tx, NewChange { order_id: order_id.into(), description: Some(desc.into()), actions, ..Default::default() }).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
        tx.commit().await?;
    }
    Ok(())
}
