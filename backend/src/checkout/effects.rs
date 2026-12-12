//! Vedlejší účinky objednávky a platby — subscribery projektu na `order.placed` a
//! `payment.captured` (`backend/src/subscribers/**`). Běží po odpovědi (jako lokální
//! sběrnice událostí Medusy); chyba jednoho nezastaví ostatní.
//!
//! V Rustu (shodně s Medusou, `tools/checkout-check.mjs`):
//! - `provoz-events` — řádek provozního deníku `order.placed` / `payment.captured`,
//! - `order-consent` — razítko souhlasu s OP serverovým časem / upozornění vývojáři,
//! - `merchant-notifications` (`order.placed`) — zvonek + e-mail majitelce se souhrnem,
//!   u zakázky i „přečtěte si zadání“,
//! - `emit-capture-on-order-placed` — objednávka vzniklá zaplacená vydá `payment.captured`.
//!
//! - `order-placed-email` / `commission-confirmation` (`confirmation`, `documents`) —
//!   potvrzení objednávky s PDF (vykresluje storefront), OP a poučení, protokol glazury,
//! - list pro dílnu v e-mailu majitelce (`workshop`), `initialize-merchant-order`
//!   (zakázky, platební požadavky, kolekce doplatku — `commission`),
//! - `idoklad-invoice` (`invoice`), `international-shipping-name` (`shipping_name`),
//!   `pickup-shipping-address` a `revalidate-storefront` po rezervacích (`pickup`).
//!
//! - koupě poukazu v košíku a platba za poukaz (`vouchers`), `clearance-sold-out`
//!   (prodaný poškozený kus se schová), `vyprodej-sync` (srovnání výprodejů chvíli po
//!   objednávce), `reconcile-merchant-order`, „Platba přijata“ a `loyalty-code-auto`
//!   (`captured`), zaplacená rezervace kurzu (`courses`).
//!
//! Zůstává v Meduse: `order-edit-payment` (platba úpravy objednávky — oznámení ComGate
//! k relaci s `order_change_id` předá `webhook` Meduse celé).

use chrono::{DateTime, Datelike, Duration, TimeZone, Timelike, Utc};
use serde_json::{json, Map, Value};

use crate::{
    cart::project::truthy_js,
    checkout::providers,
    db::row_json,
    provoz::{
        customer_email::format_money,
        hlidka::{self, Zapis},
        notify::{self, Audience, MerchantNotification},
        Ctx,
    },
};

type Obj = Map<String, Value>;

/// Událost `order.placed` (+ zachycená platba, když objednávka vznikla zaplacená).
#[derive(Clone, Debug)]
pub struct Placed {
    pub order_id: String,
    pub captured_payment: Option<String>,
}

pub async fn after_order_placed(ctx: &Ctx, ev: Placed) {
    after_order_placed_signal(ctx, ev, None).await
}

/// Totéž; `upozorneno` dá vědět, až doběhne upozornění majitelce (`merchant-notifications`) —
/// poptávka → objednávka posílá domluvenou cenu (nová kolekce doplatku) až po něm, jako když
/// odběratelé Medusy přečtou objednávku hned po `emit`.
pub async fn after_order_placed_signal(ctx: &Ctx, ev: Placed, upozorneno: Option<tokio::sync::oneshot::Sender<()>>) {
    let id = ev.order_id.as_str();
    activity(ctx, "order.placed", "objednavka", "objednávka přijata", id).await;
    // `revalidate-storefront` na `reservation-item.created` (rezervace skladu objednávky)
    let reserved: bool = sqlx::query_scalar("select exists(select 1 from reservation_item r join order_item oi on oi.item_id = r.line_item_id where oi.order_id = $1 and r.deleted_at is null)")
        .bind(id)
        .fetch_one(&ctx.db)
        .await
        .unwrap_or(false);
    if reserved {
        super::pickup::schedule_revalidate(ctx);
    }
    if let Err(e) = merchant_order_state(ctx, id).await {
        tracing::warn!("[fáze] objednávka {id}: {e}");
    }
    if let Err(e) = order_consent(ctx, id).await {
        tracing::warn!("[souhlas] Souhlas u objednávky {id} se nepodařilo zpracovat: {e}");
    }
    // `gift-voucher-orders`: uplatněné kódy poukazů, pak poukazy koupené v objednávce.
    if let Err(e) = redeem_vouchers(ctx, id).await {
        tracing::error!("[poukazy] order.placed {id}: {e}");
    } else if let Err(e) = super::vouchers::sync_purchased_vouchers(ctx, id).await {
        tracing::error!("[poukazy] order.placed {id}: {e}");
    }
    // `clearance-sold-out` — prodaný poškozený kus hned pryč z obchodu.
    if let Err(e) = mark_clearance_sold(ctx, id).await {
        tracing::warn!("[clearance] Schování prodaného poškozeného kusu se nepovedlo (dožene hodinová úloha): {e}");
    }
    // `vyprodej-sync` — srovnat výprodeje chvíli po poslední události.
    schedule_vyprodej_sync(ctx);
    if let Err(e) = merchant_new_order(ctx, id).await {
        tracing::warn!("[oznámení] nová objednávka {id}: {e}");
    }
    if let Some(tx) = upozorneno {
        let _ = tx.send(());
    }
    // `emit-capture-on-order-placed`: zaplacená už při vzniku → „platba zachycena“ (faktura).
    // V Meduse běží souběžně a doběhne dřív než zakládání zakázek: zaplacená celá zakázka
    // dostane běžnou fakturu, záloha (není plně uhrazeno) zálohovou až od zakázky.
    if let Some(p) = ev.captured_payment {
        after_payment_captured(ctx, &p).await;
    }
    // `initialize-merchant-order` (zakázky) → `commission-confirmation` (potvrzení zakázky)
    if let Err(e) = super::commission::initialize(ctx, id).await {
        tracing::warn!("[zakázka] objednávka {id}: {e}");
    }
    // `order-placed-email` — ruční objednávka s `notify: false` (Studio, 10. 12.) potvrzení neposílá.
    let quiet: bool = sqlx::query_scalar(r#"select coalesce(metadata->'manual_order'->>'notify', 'true') = 'false' from "order" where id = $1"#)
        .bind(id)
        .fetch_optional(&ctx.db)
        .await
        .ok()
        .flatten()
        .unwrap_or(false);
    if quiet {
        tracing::info!("[order-placed] ruční objednávka {id} bez potvrzení zákazníkovi (notify: false).");
    } else if let Err(e) = super::confirmation::on_order_placed(ctx, id).await {
        tracing::error!("[order-placed] potvrzení objednávky {id}: {e}");
    }
    // `pickup-shipping-address` — v Meduse doběhne až po e-mailech (ty ukazují adresu
    // z košíku); výdejna je pak v objednávce pro štítek ČP.
    super::pickup::apply_pickup_address(ctx, id).await;
}

/// Událost `payment.captured` — všichni odběratelé projektu kromě `order-edit-payment`.
pub async fn after_payment_captured(ctx: &Ctx, payment_id: &str) {
    // Opakované oznámení brány vydá událost znovu (jako `capturePaymentWorkflow`); běhy
    // za touž platbu jdou za sebou, ať se e-mail ani PDF nezakládá souběžně dvakrát.
    let lock = {
        static LOCKS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = std::sync::OnceLock::new();
        let mut m = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
        m.retain(|_, l| std::sync::Arc::strong_count(l) > 1);
        m.entry(payment_id.to_string()).or_default().clone()
    };
    let _guard = lock.lock().await;
    activity(ctx, "payment.captured", "platba", "platba zachycena", payment_id).await;
    // `idoklad-invoice`
    if let Err(e) = super::invoice::on_payment_captured(ctx, payment_id).await {
        tracing::warn!("[idoklad] payment.captured {payment_id}: {e}");
    }
    let c = match super::captured::load(ctx, payment_id).await {
        Ok(Some(c)) => c,
        Ok(None) => return,
        Err(e) => {
            tracing::warn!("[platby] payment.captured {payment_id}: {e}");
            return;
        }
    };
    if let Err(e) = super::captured::reconcile_merchant_order(ctx, &c).await {
        tracing::warn!("[fáze] payment.captured {payment_id}: {e}");
    }
    if let Err(e) = super::captured::payment_received(ctx, &c).await {
        tracing::warn!("[emails] payment-received {payment_id}: {e}");
    }
    if let Err(e) = super::captured::loyalty_code_auto(ctx, &c).await {
        tracing::error!("[slevový kód] Automatický kód po platbě {payment_id} se nepodařil: {e}");
    }
    if let Err(e) = super::vouchers::on_payment_captured(ctx, c.session_id(), c.collection_id(), c.captured_at()).await {
        tracing::warn!("[poukazy] payment.captured {payment_id}: {e}");
    }
    // `order-edit-payment` — zaplacený doplatek potvrdí čekající úpravu objednávky.
    if let Err(e) = crate::store::orders::edit::on_edit_paid(ctx, payment_id).await {
        tracing::warn!("[order-edit] payment.captured {payment_id}: {e:#}");
    }
    // `course-payment`
    if let Err(e) = super::courses::on_payment_captured(ctx, &c).await {
        tracing::error!("[kurzy] payment.captured {payment_id}: {e}");
    }
}

/// `markClearanceSold` (`lib/clearance-lifecycle.ts`) — poškozený kus po objednávce
/// měkce pryč: koncept, Archivované, `clearance_sold`, pryč ze sezónních akcí,
/// rezervace v košíku zahozena. Smaže se až po odeslání (`settle-sold-clearance`).
async fn mark_clearance_sold(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let rows: Vec<(String, String, Option<Value>, Option<String>)> = sqlx::query_as(
        r#"select distinct p.id, p.title, p.metadata, li.variant_id from order_item oi join order_line_item li on li.id = oi.item_id
             join "order" o on o.id = oi.order_id and oi.version = o.version join product p on p.id = li.product_id
            where oi.order_id = $1 and oi.deleted_at is null"#,
    )
    .bind(id)
    .fetch_all(&ctx.db)
    .await?;
    let clearance = |m: &Option<Value>| m.as_ref().and_then(|m| m.get("clearance")) == Some(&Value::Bool(true));
    let mut sold: Vec<(String, String, Option<Value>)> = vec![];
    for (pid, title, meta, _) in &rows {
        if clearance(meta) && !sold.iter().any(|x| &x.0 == pid) {
            sold.push((pid.clone(), title.clone(), meta.clone()));
        }
    }
    if sold.is_empty() {
        return Ok(());
    }
    let disp_id: Option<i32> = sqlx::query_scalar(r#"select display_id from "order" where id = $1"#).bind(id).fetch_optional(&ctx.db).await?;
    let at = crate::db::iso(Utc::now());
    for (pid, _, meta) in &sold {
        let mut m = meta.as_ref().and_then(Value::as_object).cloned().unwrap_or_default();
        m.insert("archived".into(), json!(true));
        m.insert("clearance_sold".into(), json!({ "order_id": id, "display_id": disp_id, "at": at }));
        crate::jobs::products::update_product(ctx, pid, Some("draft"), Some(&Value::Object(m))).await?;
    }
    crate::jobs::products::revalidate_storefront(ctx, "product.updated").await;
    let ids: Vec<String> = sold.iter().map(|x| x.0.clone()).collect();
    crate::jobs::sales::remove_from_selections(ctx, &ids).await?;
    // `releaseClearanceHolds` — rezervace kusu v košíku (metadata skladové položky) pryč.
    let variants: Vec<String> = rows.iter().filter(|r| clearance(&r.2)).filter_map(|r| r.3.clone()).collect();
    if let Err(e) = sqlx::query(
        "update inventory_item i set metadata = i.metadata || jsonb_build_object('shop_cart_hold', null), updated_at = now()
          from product_variant_inventory_item l join product_variant v on v.id = l.variant_id and v.manage_inventory
         where l.inventory_item_id = i.id and l.deleted_at is null and l.variant_id = any($1)
           and i.metadata ? 'shop_cart_hold' and i.metadata->'shop_cart_hold' <> 'null'::jsonb",
    )
    .bind(&variants)
    .execute(&ctx.db)
    .await
    {
        tracing::warn!("[clearance] Rezervaci v košíku se nepodařilo zahodit: {e}");
    }
    tracing::info!(
        "[clearance] Objednávka #{}: {} — schováno z obchodu, smaže se po odeslání.",
        disp_id.map(|d| d.to_string()).unwrap_or_default(),
        sold.iter().map(|x| x.1.as_str()).collect::<Vec<_>>().join(", ")
    );
    Ok(())
}

/// `scheduleVyprodejSync` — jedno srovnání výprodejů 2,5 s po poslední události z dávky.
pub fn schedule_vyprodej_sync(ctx: &Ctx) {
    static PENDING: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>> = std::sync::Mutex::new(None);
    let ctx = ctx.clone();
    let handle = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
        if let Err(e) = crate::jobs::vyprodej::run(&ctx).await {
            tracing::warn!("[výprodej] Srovnání se nepodařilo: {e}");
        }
    });
    if let Ok(mut p) = PENDING.lock() {
        if let Some(old) = p.replace(handle) {
            old.abort();
        }
    }
}

/// `initialize-merchant-order` (první část): fáze objednávky podle stavu platby.
/// Výrobní zakázky z platební kolekce (`planCommissions`) zatím zakládá jen Medusa.
pub(crate) async fn merchant_order_state(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let exists: bool = sqlx::query_scalar("select exists(select 1 from merchant_order_state where order_id = $1 and deleted_at is null)").bind(id).fetch_one(&ctx.db).await?;
    if exists {
        return Ok(());
    }
    let pcs: Vec<Obj> = sqlx::query("select pc.* from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id where l.order_id = $1 and l.deleted_at is null and pc.deleted_at is null")
        .bind(id)
        .fetch_all(&ctx.db)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let currency: Option<String> = sqlx::query_scalar(r#"select currency_code from "order" where id = $1"#).bind(id).fetch_optional(&ctx.db).await?;
    let mut o = Obj::new();
    o.insert("currency_code".into(), json!(currency));
    o.insert("payment_collections".into(), Value::Array(pcs.into_iter().map(Value::Object).collect()));
    let status = crate::store::orders::model::payment_status(&o);
    let reason = match status {
        "not_paid" => Some("Platba zatím nedorazila."),
        "awaiting" => Some("Čekáme na potvrzení platby."),
        "requires_action" => Some("Platba vyžaduje zásah."),
        "canceled" => Some("Platba byla zrušena."),
        _ => None,
    };
    let stage = if reason.is_some() { "payment_problem" } else { "received" };
    let mut row = Obj::new();
    row.insert("id".into(), json!(crate::ids::ulid()));
    row.insert("order_id".into(), json!(id));
    row.insert("stage".into(), json!(stage));
    row.insert("stage_changed_at".into(), json!(crate::db::iso(Utc::now())));
    row.insert("requires_attention".into(), json!(stage == "payment_problem"));
    row.insert("attention_reason".into(), json!(reason));
    row.insert("stage_history".into(), json!([]));
    crate::checkout::dbx::insert(&ctx.db, "merchant_order_state", &row).await?;
    Ok(())
}

/// `gift-voucher-orders` → `redeemVouchersFromOrder`: slevy s kódem poukazu z objednávky
/// se odečtou ze zůstatku (řádek uplatnění), slevový kód poukazu se srovná se zůstatkem.
/// Koupě poukazů v objednávce (`syncPurchasedVouchers`) zatím Medusa.
async fn redeem_vouchers(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let db = &ctx.db;
    let adj: Vec<(String, f64)> = sqlx::query_as(
        r#"select a.code, a.amount::float8 from order_line_item_adjustment a join order_item oi on oi.item_id = a.item_id where oi.order_id = $1 and a.deleted_at is null and a.code is not null
           union all
           select a.code, a.amount::float8 from order_shipping_method_adjustment a join order_shipping s on s.shipping_method_id = a.shipping_method_id where s.order_id = $1 and a.deleted_at is null and a.code is not null"#,
    )
    .bind(id)
    .fetch_all(db)
    .await?;
    let mut by_code: Vec<(String, f64)> = Vec::new();
    for (c, a) in adj {
        let c: String = c.to_uppercase().chars().filter(|x| x.is_ascii_alphanumeric()).collect();
        if c.is_empty() {
            continue;
        }
        match by_code.iter_mut().find(|(k, _)| *k == c) {
            Some(e) => e.1 += a,
            None => by_code.push((c, a)),
        }
    }
    if by_code.is_empty() {
        return Ok(());
    }
    let disp: Option<i32> = sqlx::query_scalar(r#"select display_id from "order" where id = $1"#).bind(id).fetch_optional(db).await?;
    let disp = disp.map(|d| d.to_string()).unwrap_or_default();
    let codes: Vec<String> = by_code.iter().map(|(c, _)| c.clone()).collect();
    let vouchers: Vec<Obj> = sqlx::query("select * from gift_voucher where code = any($1) and deleted_at is null").bind(&codes).fetch_all(db).await?.iter().map(row_json).collect();
    for v in vouchers {
        let vid = v["id"].as_str().unwrap_or("").to_string();
        let code = v["code"].as_str().unwrap_or("").to_string();
        let used = by_code.iter().find(|(c, _)| *c == code).map(|x| x.1).unwrap_or(0.0).round() as i64;
        if used <= 0 {
            continue;
        }
        let already: bool = sqlx::query_scalar("select exists(select 1 from gift_voucher_redemption where voucher_id = $1 and order_id = $2 and reversed_at is null and deleted_at is null)")
            .bind(&vid)
            .bind(id)
            .fetch_one(db)
            .await?;
        if already {
            continue;
        }
        let balance = v.get("balance").and_then(Value::as_i64).unwrap_or(0);
        let amount = used.min(balance);
        if amount > 0 {
            // `service.redeem` — pod zámkem řádku poukazu.
            let mut tx = db.begin().await?;
            let cur: i32 = sqlx::query_scalar("select balance from gift_voucher where id = $1 for update").bind(&vid).fetch_one(&mut *tx).await?;
            let amount = amount.min(cur as i64);
            if amount > 0 {
                sqlx::query("update gift_voucher set balance = balance - $2, updated_at = now() where id = $1").bind(&vid).bind(amount as i32).execute(&mut *tx).await?;
                let mut r = Obj::new();
                r.insert("id".into(), json!(crate::ids::entity_id("gvr")));
                r.insert("voucher_id".into(), json!(vid));
                r.insert("amount".into(), json!(amount));
                r.insert("order_id".into(), json!(id));
                r.insert("note".into(), json!(format!("Objednávka #{disp} (slevový kód v košíku)")));
                crate::checkout::dbx::insert(&mut *tx, "gift_voucher_redemption", &r).await?;
            }
            tx.commit().await?;
        }
        if used > balance {
            let czk = |x: i64| format_money(x as f64, Some("czk"), "cs").replace(",00", "");
            let _ = notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("mn:gift-voucher-overdrawn:{vid}:{id}"),
                    title: format!("Poukaz {code} přečerpán objednávkou #{disp}"),
                    description: Some(format!(
                        "Objednávka odečetla {}, na poukazu ale zbývalo jen {}. Rozdíl {} je potřeba vyřešit se zákazníkem (doplatek).",
                        czk(used),
                        czk(balance),
                        czk(used - balance)
                    )),
                    audience: Some(Audience::Owner),
                    urgent: true,
                    ..Default::default()
                },
            )
            .await;
        }
        super::vouchers::sync_voucher_promotion_safe(ctx, &vid).await;
    }
    Ok(())
}

/// `provoz-events` — `zapisProvoz({ druh, akce, stav: "ok", kdo: "systém", popis, cehoSeTyka })`.
pub(crate) async fn activity(ctx: &Ctx, akce: &str, druh: &'static str, popis: &str, id: &str) {
    let typ = akce.split('.').next().unwrap_or(akce).to_string();
    hlidka::zapis_provoz(
        ctx,
        Zapis {
            druh,
            akce: akce.to_string(),
            stav: "ok",
            kdo: Some("systém".into()),
            ceho_se_tyka: Some((typ, id.to_string())),
            popis: Some(popis.to_string()),
            ..Default::default()
        },
    )
    .await;
}

async fn load_order(ctx: &Ctx, id: &str) -> anyhow::Result<Option<Obj>> {
    let r = sqlx::query(r#"select *, status::text as status from "order" where id = $1 and deleted_at is null"#).bind(id).fetch_optional(&ctx.db).await?;
    Ok(r.as_ref().map(row_json))
}

fn filled(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
}

/// `order-consent` (`planConsentStamp`).
async fn order_consent(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let Some(o) = load_order(ctx, id).await? else { return Ok(()) };
    let meta = o.get("metadata").cloned().filter(|v| v.is_object()).unwrap_or(json!({}));
    let disp = o.get("display_id").cloned().unwrap_or(Value::Null);
    let from_cart: bool = sqlx::query_scalar("select exists(select 1 from order_cart where order_id = $1 and deleted_at is null)").bind(id).fetch_one(&ctx.db).await?;
    if !filled(meta.get("terms_version")) {
        if !from_cart {
            tracing::info!("[souhlas] Objednávka #{disp} nevznikla z košíku (ruční z administrace) — záznam souhlasu s OP nemá.");
            return Ok(());
        }
        tracing::warn!("[souhlas] Objednávka #{disp} ({id}) nemá záznam souhlasu s OP — objednávka běží dál.");
        notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("mn:order-consent-missing:{id}"),
                title: format!("Objednávka #{disp} bez záznamu souhlasu s obchodními podmínkami"),
                description: Some("Pokladna k objednávce neuložila verzi obchodních podmínek ani čas souhlasu. Objednávka platí a vyřizuje se normálně — jde o chybu záznamu, kterou je potřeba prověřit v kódu pokladny.".into()),
                audience: Some(Audience::Dev),
                email: true,
                resource: Some((id.to_string(), "order".into())),
                ..Default::default()
            },
        )
        .await?;
        return Ok(());
    }
    if filled(meta.get("terms_recorded_at")) {
        return Ok(());
    }
    // `updateOrders([{ id, metadata: { terms_recorded_at } }])` — sloučení metadat.
    sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('terms_recorded_at', $2::text), updated_at = now() where id = $1"#)
        .bind(id)
        .bind(crate::db::iso(Utc::now()))
        .execute(&ctx.db)
        .await?;
    tracing::info!("[souhlas] Objednávka #{disp}: souhlas s OP (verze {}) orazítkován serverovým časem.", meta["terms_version"].as_str().unwrap_or(""));
    Ok(())
}

// ── oznámení majitelce ──────────────────────────────────────────────────────────

fn num(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(|s| s.trim().to_string()).unwrap_or_default()
}

fn is_packaging(it: &Obj) -> bool {
    it.get("metadata").and_then(|m| m.get("packaging_fee")).is_some_and(truthy_js) && it.get("product_id").is_none_or(Value::is_null)
}

fn is_service(it: &Obj) -> bool {
    crate::provoz::customer_email::is_service_line(&Value::Object(it.clone()))
}

/// Čas v Praze `D. M. YYYY HH:MM` (`toLocaleString("cs-CZ", { timeZone: "Europe/Prague", … })`).
pub fn prague_datetime(t: DateTime<Utc>) -> String {
    let last_sunday = |month: u32| {
        let mut d = Utc.with_ymd_and_hms(t.year(), month + 1, 1, 1, 0, 0).single().unwrap_or(t) - Duration::days(1);
        while d.weekday() != chrono::Weekday::Sun {
            d -= Duration::days(1);
        }
        d
    };
    let dst = t >= last_sunday(3) && t < last_sunday(10);
    let l = t + Duration::hours(if dst { 2 } else { 1 });
    format!("{}. {}. {} {:02}:{:02}", l.day(), l.month(), l.year(), l.hour(), l.minute())
}

fn address_lines(a: Option<&Obj>) -> String {
    let Some(a) = a else { return String::new() };
    let g = |k: &str| text(a.get(k));
    [
        [g("first_name"), g("last_name")].iter().filter(|x| !x.is_empty()).cloned().collect::<Vec<_>>().join(" "),
        g("company"),
        g("address_1"),
        g("address_2"),
        [g("postal_code"), g("city")].iter().filter(|x| !x.is_empty()).cloned().collect::<Vec<_>>().join(" "),
        g("country_code").to_uppercase(),
    ]
    .into_iter()
    .filter(|x| !x.is_empty())
    .collect::<Vec<_>>()
    .join("\n")
}

struct OrderView {
    o: Obj,
    items: Vec<Obj>,
    methods: Vec<Obj>,
    shipping: Option<Obj>,
    billing: Option<Obj>,
    collections: Vec<Obj>,
    payments: Vec<Obj>,
    total: f64,
    shipping_total: f64,
    discount_total: f64,
    customer: Option<Obj>,
}

async fn order_view(ctx: &Ctx, id: &str) -> anyhow::Result<Option<OrderView>> {
    let Some(o) = load_order(ctx, id).await? else { return Ok(None) };
    let db = &ctx.db;
    let rows = |sql: &'static str| async move { anyhow::Ok(sqlx::query(sql).bind(id).fetch_all(db).await?.iter().map(row_json).collect::<Vec<Obj>>()) };
    let mut items = rows(
        r#"select li.*, oi.quantity, oi.raw_quantity, oi.fulfilled_quantity, oi.shipped_quantity,
                  (select coalesce(sum(a.amount), 0) from order_line_item_adjustment a where a.item_id = li.id and a.version = o.version and a.deleted_at is null)::float8 as adj
             from order_item oi join order_line_item li on li.id = oi.item_id
             join "order" o on o.id = oi.order_id and oi.version = o.version where oi.order_id = $1 and oi.deleted_at is null order by li.id"#,
    )
    .await?;
    for it in items.iter_mut() {
        let t = num(it.get("unit_price")) * num(it.get("quantity")) - num(it.get("adj"));
        it.insert("total".into(), json!(t));
    }
    let methods = rows(
        r#"select m.*, (select coalesce(sum(a.amount), 0) from order_shipping_method_adjustment a where a.shipping_method_id = m.id and a.deleted_at is null)::float8 as adj
             from order_shipping s join order_shipping_method m on m.id = s.shipping_method_id join "order" o on o.id = s.order_id and s.version = o.version
            where s.order_id = $1 and s.deleted_at is null"#,
    )
    .await?;
    let addr = |aid: Option<&Value>| {
        let aid = aid.and_then(Value::as_str).map(str::to_string);
        async move {
            match aid {
                Some(a) => anyhow::Ok(sqlx::query("select * from order_address where id = $1").bind(a).fetch_optional(db).await?.as_ref().map(row_json)),
                None => Ok(None),
            }
        }
    };
    let shipping = addr(o.get("shipping_address_id")).await?;
    let billing = addr(o.get("billing_address_id")).await?;
    let collections = rows("select pc.* from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id where l.order_id = $1 and l.deleted_at is null and pc.deleted_at is null").await?;
    let payments = rows("select p.* from order_payment_collection l join payment p on p.payment_collection_id = l.payment_collection_id where l.order_id = $1 and l.deleted_at is null and p.deleted_at is null order by p.created_at").await?;
    let customer = match o.get("customer_id").and_then(Value::as_str) {
        Some(c) => sqlx::query("select first_name, last_name from customer where id = $1").bind(c).fetch_optional(db).await?.as_ref().map(row_json),
        None => None,
    };
    let totals = crate::provoz::order_totals::order_totals(db, &[id.to_string()]).await?;
    let total = totals.get(id).copied().unwrap_or(0.0);
    let shipping_total: f64 = methods.iter().map(|m| num(m.get("amount")) - num(m.get("adj"))).sum();
    let discount_total: f64 = items.iter().map(|i| num(i.get("adj"))).sum::<f64>() + methods.iter().map(|m| num(m.get("adj"))).sum::<f64>();
    Ok(Some(OrderView { o, items, methods, shipping, billing, collections, payments, total, shipping_total, discount_total, customer }))
}

fn is_made_to_order(v: &OrderView) -> bool {
    v.collections.iter().any(|c| {
        let m = c.get("metadata");
        m.and_then(|m| m.get("made_to_order")).is_some_and(truthy_js)
            && m.and_then(|m| m.get("production_lines")).and_then(Value::as_array).is_some_and(|a| !a.is_empty())
    })
}

fn pocet_polozek(n: usize) -> String {
    format!("{n} {}", if n == 1 { "položka" } else if (2..=4).contains(&n) { "položky" } else { "položek" })
}

/// `buildMerchantOrderSummary`.
fn order_summary(ctx: &Ctx, v: &OrderView) -> Value {
    let currency = v.o.get("currency_code").and_then(Value::as_str);
    let money = |x: f64| format_money(x, currency, "cs");
    let qty = |it: &Obj| crate::provoz::customer_email::line_quantity_of(&Value::Object(it.clone()));
    let line_total = |it: &Obj| {
        let t = num(it.get("total"));
        if t > 0.0 { t } else { num(it.get("unit_price")) * qty(it) }
    };
    let goods: Vec<&Obj> = v.items.iter().filter(|i| !is_service(i) && qty(i) > 0.0).collect();
    let packaging: f64 = v.items.iter().filter(|i| is_packaging(i)).map(|i| line_total(i)).sum();
    let service: f64 = v.items.iter().filter(|i| is_service(i) && !is_packaging(i)).map(|i| line_total(i)).sum();
    let subtotal: f64 = goods.iter().map(|i| line_total(i)).sum();
    let method = v.methods.first();
    let shipping = v.shipping_total;
    let ship_addr = address_lines(v.shipping.as_ref());
    let bill_addr = address_lines(v.billing.as_ref());
    let meta = v.o.get("metadata").cloned().unwrap_or(json!({}));
    let vat = [
        Some(text(meta.get("firma_ico"))).filter(|x| !x.is_empty()).map(|x| format!("IČO {x}")),
        Some(text(meta.get("firma_dic"))).filter(|x| !x.is_empty()).map(|x| format!("DIČ {x}")),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ");
    let nm = |a: &Option<Obj>| a.as_ref().map(|a| [text(a.get("first_name")), text(a.get("last_name"))].iter().filter(|x| !x.is_empty()).cloned().collect::<Vec<_>>().join(" ")).unwrap_or_default();
    let name = Some(nm(&v.billing)).filter(|x| !x.is_empty()).or_else(|| Some(nm(&v.shipping)).filter(|x| !x.is_empty())).unwrap_or_else(|| text(v.o.get("email")));
    let phone = Some(text(v.shipping.as_ref().and_then(|a| a.get("phone")))).filter(|x| !x.is_empty()).unwrap_or_else(|| text(v.billing.as_ref().and_then(|a| a.get("phone"))));
    let created = v.o.get("created_at").and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|t| prague_datetime(t.with_timezone(&Utc))).unwrap_or_default();
    let provider = v.payments.first().and_then(|p| p.get("provider_id")).and_then(Value::as_str).unwrap_or("").to_string();
    let captured = v.payments.iter().any(|p| !p.get("captured_at").is_none_or(Value::is_null));
    let payment = if provider == providers::DOBIRKA {
        "Dobírka — zaplatí při převzetí".to_string()
    } else if provider == providers::PICKUP || provider == "pp_pickup_pickup" {
        "Platba při vyzvednutí v provozovně".into()
    } else if provider.starts_with(providers::SYSTEM) {
        "Bez platby při objednání".into()
    } else if provider.contains("comgate") {
        if captured { "Online platba (ComGate) — zaplaceno".into() } else { "Online platba (ComGate)".into() }
    } else if provider.is_empty() {
        "—".into()
    } else {
        provider.clone()
    };
    let items: Vec<Value> = goods
        .iter()
        .map(|it| {
            let variant = text(it.get("variant_title"));
            let lower = variant.to_lowercase();
            let show = !variant.is_empty() && !(lower.starts_with("standard") || lower.starts_with("default"));
            let title = Some(text(it.get("product_title"))).filter(|x| !x.is_empty()).unwrap_or_else(|| text(it.get("title")));
            let q = qty(it);
            json!({
                "label": format!("{}× {title}{}", crate::db::num_json(q), if show { format!(" · {variant}") } else { String::new() }),
                "total": money(line_total(it)),
            })
        })
        .collect();
    let admin = ctx.env.backend_public_url.trim_end_matches('/').to_string();
    let contact = [text(v.o.get("email")), phone].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join("
");
    let billing = if !bill_addr.is_empty() && (bill_addr != ship_addr || !vat.is_empty()) {
        json!([bill_addr.clone(), vat.clone()].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join("
"))
    } else {
        Value::Null
    };
    json!({
        "number": format!("#{}", v.o.get("display_id").map(crate::body::js_string).unwrap_or_default()),
        "created": created,
        "customer": name,
        "contact": contact,
        "shipping_method": Some(text(method.and_then(|m| m.get("name")))).filter(|x| !x.is_empty()).unwrap_or_else(|| "—".into()),
        "shipping_price": money(method.map(|m| num(m.get("amount"))).unwrap_or(shipping)),
        "shipping_address": ship_addr,
        "billing_address": billing,
        "payment": payment,
        "items": items,
        "subtotal": money(subtotal),
        "packaging": if packaging > 0.005 { json!(money(packaging)) } else { Value::Null },
        "service": if service > 0.005 { json!(money(service)) } else { Value::Null },
        "discount": if v.discount_total > 0.005 { json!(format!("− {}", money(v.discount_total))) } else { Value::Null },
        "shipping": money(shipping),
        "total": money(v.total),
        "customer_note": Some(text(meta.get("customer_note"))).filter(|x| !x.is_empty()),
        "admin_url": if admin.is_empty() { Value::Null } else { json!(format!("{admin}/app/orders/{}", v.o["id"].as_str().unwrap_or(""))) },
    })
}

/// `merchant-notifications` → `onOrderPlaced`.
async fn merchant_new_order(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    // Doprava do zahraničí: název vybrané služby ČP dřív, než ho e-mail ukáže.
    super::shipping_name::ensure_international_method_name(ctx, id).await;
    let Some(v) = order_view(ctx, id).await? else { return Ok(()) };
    let currency = v.o.get("currency_code").and_then(Value::as_str);
    let money = |x: f64| format_money(x, currency, "cs");
    let mut for_status = Obj::new();
    for_status.insert("currency_code".into(), v.o.get("currency_code").cloned().unwrap_or(Value::Null));
    for_status.insert("payment_collections".into(), Value::Array(v.collections.iter().cloned().map(Value::Object).collect()));
    let status = crate::store::orders::model::payment_status(&for_status);
    let problem = ["not_paid", "awaiting", "requires_action", "canceled"].contains(&status);
    let disp = v.o.get("display_id").map(crate::body::js_string).unwrap_or_default();
    let item_count = v.items.iter().filter(|i| !is_service(i)).count();
    let pays_later = v.payments.iter().any(|p| matches!(p.get("provider_id").and_then(Value::as_str), Some(providers::PICKUP | providers::DOBIRKA | "pp_pickup_pickup")));
    let meta = v.o.get("metadata").cloned().unwrap_or(json!({}));
    let from_inquiry = meta.get("created_from").and_then(Value::as_str) == Some("commission-inquiry");
    let cust_name = {
        let c = v.customer.as_ref();
        let first = Some(text(c.and_then(|c| c.get("first_name")))).filter(|x| !x.is_empty()).or_else(|| Some(text(v.shipping.as_ref().and_then(|a| a.get("first_name")))).filter(|x| !x.is_empty()));
        let last = Some(text(c.and_then(|c| c.get("last_name")))).filter(|x| !x.is_empty()).or_else(|| Some(text(v.shipping.as_ref().and_then(|a| a.get("last_name")))).filter(|x| !x.is_empty()));
        let n = [first, last].into_iter().flatten().collect::<Vec<_>>().join(" ");
        if !n.trim().is_empty() { n.trim().to_string() } else { Some(text(v.o.get("email"))).filter(|x| !x.is_empty()).unwrap_or_else(|| "Zákazník".into()) }
    };
    let mto = is_made_to_order(&v);
    // List pro dílnu (PDF) přílohou k PRVNÍMU e-mailu o objednávce.
    let sheet: Vec<Value> = if !problem || mto { super::workshop::attachments(ctx, id).await.iter().map(|a| a.json()).collect() } else { vec![] };
    let mut sheet_attached = false;
    if !problem {
        // `madeToOrderMoney`
        let commission = mto.then(|| {
            let paid: f64 = v
                .collections
                .iter()
                .filter(|c| !c.get("metadata").and_then(|m| m.get("made_to_order_balance")).is_some_and(truthy_js))
                .flat_map(|c| v.payments.iter().filter(move |p| p.get("payment_collection_id") == c.get("id")))
                .filter(|p| p.get("canceled_at").is_none_or(Value::is_null))
                .map(|p| num(p.get("amount")))
                .sum();
            let product_lines = v.items.iter().filter(|i| !is_service(i)).count();
            let production_lines: usize = v
                .collections
                .iter()
                .filter(|c| c.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy_js))
                .filter_map(|c| c.get("metadata").and_then(|m| m.get("production_lines")).and_then(Value::as_array).map(Vec::len))
                .sum();
            let outstanding = ((v.total - paid) * 100.0).round() / 100.0;
            (paid, v.total, outstanding.max(0.0), production_lines > 0 && production_lines >= product_lines)
        });
        let (title, description) = match commission {
            Some((paid, total, outstanding, pure)) => {
                let zaplaceno = if pure { "zaplacená záloha" } else { "zaplaceno" };
                let title = if from_inquiry {
                    format!("Objednávka #{disp} z poptávky — založená")
                } else if total <= 0.5 {
                    format!("Nová zakázka #{disp} — cena po domluvě")
                } else if outstanding > 0.5 {
                    format!("Nová zakázka #{disp} — {zaplaceno} {}", money(paid))
                } else {
                    format!("Nová zakázka #{disp} — zaplacená celá")
                };
                let mut parts = vec![cust_name.clone(), "zakázka".into(), format!("celkem {}", money(total)), format!("{zaplaceno} {}", money(paid))];
                if outstanding > 0.5 {
                    parts.push(format!("zbývá doplatit {}", money(outstanding)));
                }
                parts.push(pocet_polozek(item_count));
                (title, parts.join(" · "))
            }
            None => {
                let title = if from_inquiry {
                    format!("Objednávka #{disp} z poptávky — založená")
                } else if pays_later {
                    format!("Nová objednávka #{disp} — platba při převzetí")
                } else {
                    format!("Nová zaplacená objednávka #{disp}")
                };
                (title, format!("{cust_name} · {} · {}", money(v.total), pocet_polozek(item_count)))
            }
        };
        notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("mn:new-order:{id}"),
                title,
                description: Some(description),
                audience: Some(Audience::Owner),
                email: true,
                resource: Some((id.to_string(), "order".into())),
                order: Some(order_summary(ctx, &v)),
                attachments: sheet.clone(),
                ..Default::default()
            },
        )
        .await?;
        sheet_attached = !sheet.is_empty();
    }
    if mto && !from_inquiry {
        notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("mn:mto-new:{id}"),
                title: format!("Nová zakázka #{disp} — přečtěte si zadání"),
                description: Some(format!("{cust_name} si objednal(a) výrobu na míru. Zadání najdete v Zakázkách.")),
                audience: Some(Audience::Owner),
                email: true,
                resource: Some((id.to_string(), "order".into())),
                attachments: if sheet_attached { vec![] } else { sheet.clone() },
                ..Default::default()
            },
        )
        .await?;
    }
    Ok(())
}
