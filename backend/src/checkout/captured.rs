//! Subscribery `payment.captured` (`backend/src/subscribers/**`), kromě faktury
//! (`invoice`) a poukazů (`vouchers`):
//!
//! - `reconcile-merchant-order` — objednávka v „problému s platbou“ se po zaplacení
//!   vrátí mezi nové (`transitionMerchantOrderWorkflow` s `reconcile: true`),
//! - `customer-emails` → `onPaymentCaptured` — „Platba přijata“, jen když peníze
//!   dorazily víc než 5 min po objednávce a nejde o doplatek zakázky (ten má vlastní
//!   e-mail „Doplatek přijat“ — `on_balance_paid`),
//! - `loyalty-code-auto` — slevový kód po N. zaplacené objednávce (výchozím vypnuto).
//!
//! `made-to-order.balance-paid` → `onBalancePaid`: e-mail „Doplatek přijat“ s rozpisem
//! a doplatková faktura.

use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};

use super::documents::commission_line_of;
use crate::{
    cart::project::truthy_js,
    db::row_json,
    provoz::{
        customer_email::{self, CustomerEmail, LocaleSource},
        Ctx,
    },
};

type Obj = Map<String, Value>;

fn s<'a>(v: &'a Obj, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn time(v: &Obj, k: &str) -> Option<DateTime<Utc>> {
    s(v, k).and_then(|t| DateTime::parse_from_rfc3339(t).ok()).map(|t| t.with_timezone(&Utc))
}

/// Platba se svou kolekcí a objednávkou (`payment → payment_collection → order`).
pub struct Captured {
    pub payment: Obj,
    pub collection: Option<Obj>,
    pub order: Option<Obj>,
}

impl Captured {
    pub fn id(&self) -> &str {
        s(&self.payment, "id").unwrap_or("")
    }
    pub fn session_id(&self) -> Option<&str> {
        s(&self.payment, "payment_session_id")
    }
    pub fn collection_id(&self) -> Option<&str> {
        s(&self.payment, "payment_collection_id")
    }
    pub fn captured_at(&self) -> Option<DateTime<Utc>> {
        time(&self.payment, "captured_at")
    }
    pub fn order_id(&self) -> Option<&str> {
        self.order.as_ref().and_then(|o| s(o, "id"))
    }
}

pub async fn load(ctx: &Ctx, payment_id: &str) -> anyhow::Result<Option<Captured>> {
    let db = &ctx.db;
    let Some(payment) = sqlx::query("select * from payment where id = $1 and deleted_at is null").bind(payment_id).fetch_optional(db).await?.as_ref().map(row_json) else {
        return Ok(None);
    };
    let pc = s(&payment, "payment_collection_id").unwrap_or("").to_string();
    let collection = sqlx::query("select * from payment_collection where id = $1 and deleted_at is null").bind(&pc).fetch_optional(db).await?.as_ref().map(row_json);
    let order = sqlx::query(
        r#"select o.id, o.email, o.customer_id, o.created_at, o.display_id from order_payment_collection l join "order" o on o.id = l.order_id and o.deleted_at is null
            where l.payment_collection_id = $1 and l.deleted_at is null limit 1"#,
    )
    .bind(&pc)
    .fetch_optional(db)
    .await?
    .as_ref()
    .map(row_json);
    Ok(Some(Captured { payment, collection, order }))
}

// ── reconcile-merchant-order ────────────────────────────────────────────────────

/// `onPaymentCaptured` (`reconcile-merchant-order`): „problém s platbou“ → „přijato“.
pub async fn reconcile_merchant_order(ctx: &Ctx, c: &Captured) -> anyhow::Result<()> {
    let Some(order_id) = c.order_id() else { return Ok(()) };
    let stage: Option<String> = sqlx::query_scalar("select stage from merchant_order_state where order_id = $1 and deleted_at is null order by created_at limit 1").bind(order_id).fetch_optional(&ctx.db).await?;
    if stage.as_deref() != Some("payment_problem") {
        return Ok(());
    }
    crate::admin::write::merchant_orders::reconcile_stage(ctx, order_id, "received").await
}

// ── „Platba přijata“ ────────────────────────────────────────────────────────────

/// `captureCoveredByBalanceMail` — ruční záznam doplatku, nebo zaplacená žádost
/// o doplatek na tutéž kolekci (či zaplacená v posledních 5 minutách).
fn covered_by_balance_mail(collection: Option<&Obj>, requests: &[Obj], now: DateTime<Utc>) -> bool {
    if collection.and_then(|c| c.get("metadata")).and_then(|m| m.get("offline_method")).is_some_and(truthy_js) {
        return true;
    }
    let cid = collection.and_then(|c| s(c, "id"));
    requests.iter().any(|r| {
        if s(r, "type") != Some("balance") || s(r, "status") != Some("paid") {
            return false;
        }
        if cid.is_some() && s(r, "payment_collection_id") == cid {
            return true;
        }
        time(r, "paid_at").is_some_and(|p| (now - p).num_milliseconds().abs() < 5 * 60 * 1000)
    })
}

/// Objednávka pro zákaznické e-maily (`customer-emails.ts` `ORDER_FIELDS`, součty
/// položek jako `decorateCartTotals` — pole `total` je ve výběru).
pub async fn email_order(ctx: &Ctx, order_id: &str) -> anyhow::Result<Option<(Obj, Vec<Value>, &'static str)>> {
    let db = &ctx.db;
    let Some(o) = sqlx::query(
        r#"select o.id, o.display_id, o.email, o.currency_code, o.metadata, c.first_name c_first, c.last_name c_last,
                  sa.first_name s_first, sa.last_name s_last, sa.country_code ship_cc, ba.country_code bill_cc
             from "order" o left join customer c on c.id = o.customer_id
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_optional(db)
    .await?
    .as_ref()
    .map(row_json) else {
        return Ok(None);
    };
    let items: Vec<Value> = sqlx::query(
        r#"select li.*, oi.quantity, oi.raw_quantity, p.metadata as p_meta,
                  (li.unit_price * oi.quantity - coalesce((select sum(a.amount) from order_line_item_adjustment a where a.item_id = li.id and a.version = o.version and a.deleted_at is null), 0))::float8 as total
             from order_item oi join order_line_item li on li.id = oi.item_id join "order" o on o.id = oi.order_id and oi.version = o.version
             left join product p on p.id = li.product_id
            where oi.order_id = $1 and oi.deleted_at is null order by li.id"#,
    )
    .bind(order_id)
    .fetch_all(db)
    .await?
    .iter()
    .map(|r| {
        let mut m = row_json(r);
        let pm = m.remove("p_meta").unwrap_or(Value::Null);
        if m.get("product_id").is_some_and(|p| !p.is_null()) {
            m.insert("product".into(), json!({ "metadata": pm }));
        }
        Value::Object(m)
    })
    .collect();
    let locale = customer_email::email_locale_of(&LocaleSource {
        metadata: o.get("metadata").cloned(),
        shipping_country: s(&o, "ship_cc").map(str::to_string),
        billing_country: s(&o, "bill_cc").map(str::to_string),
    });
    Ok(Some((o, items, locale)))
}

/// `common(order)` — oslovení, číslo a odkaz na objednávku.
pub fn common(ctx: &Ctx, o: &Obj) -> Obj {
    let pair = |a: &str, b: &str| (s(o, a).map(str::to_string), s(o, b).map(str::to_string));
    let mut d = Obj::new();
    d.insert("customerName".into(), json!(customer_email::customer_name(&[pair("c_first", "c_last"), pair("s_first", "s_last")])));
    d.insert("orderNumber".into(), json!(format!("#{}", o.get("display_id").map(crate::body::js_string).unwrap_or_default()).trim().to_string()));
    d.insert("orderLink".into(), json!(customer_email::order_link(ctx, s(o, "id").unwrap_or(""))));
    d
}

/// `capturedPaymentMethod(providerId, locale)`.
fn captured_payment_method(provider: &str, locale: &str) -> &'static str {
    let en = locale == "en";
    if provider == super::providers::DOBIRKA {
        if en { "Cash on delivery" } else { "Dobírka" }
    } else if provider == super::providers::PICKUP || provider == "pp_pickup_pickup" {
        if en { "Payment on collection" } else { "Platba na místě" }
    } else if en {
        "Online payment"
    } else {
        "Online platba"
    }
}

/// `customer-emails` → `onPaymentCaptured` (#2 „Platba přijata“).
pub async fn payment_received(ctx: &Ctx, c: &Captured) -> anyhow::Result<()> {
    let Some(order) = &c.order else { return Ok(()) };
    let order_id = s(order, "id").unwrap_or("").to_string();
    let placed = time(order, "created_at");
    let captured = c.captured_at().unwrap_or_else(Utc::now);
    if placed.is_some_and(|p| captured - p < Duration::minutes(5)) {
        return Ok(());
    }
    let requests: Result<Vec<Obj>, sqlx::Error> = sqlx::query(
        "select r.* from production_payment_request r join production_order o on o.id = r.production_order_id where o.order_id = $1 and r.deleted_at is null and o.deleted_at is null",
    )
    .bind(&order_id)
    .fetch_all(&ctx.db)
    .await
    .map(|rows| rows.iter().map(row_json).collect());
    if let Ok(reqs) = requests {
        if covered_by_balance_mail(c.collection.as_ref(), &reqs, Utc::now()) {
            tracing::info!("[emails] Přeskakuji payment-received pro objednávku {order_id} — doplatek zakázky má vlastní e-mail (balance-paid).");
            return Ok(());
        }
    }
    let Some((o, items, locale)) = email_order(ctx, &order_id).await? else { return Ok(()) };
    let currency = s(&o, "currency_code");
    let mut data = common(ctx, &o);
    let amount = customer_email::to_number(c.payment.get("amount"));
    data.insert("paymentAmount".into(), json!(customer_email::format_money(amount, s(&c.payment, "currency_code"), locale)));
    data.insert("paymentMethod".into(), json!(captured_payment_method(s(&c.payment, "provider_id").unwrap_or(""), locale)));
    data.insert("paidFor".into(), Value::Array(customer_email::email_line_items(&items, currency, locale)));
    customer_email::send_customer_email(
        ctx,
        CustomerEmail {
            template: "payment-received".into(),
            to: s(&o, "email").map(str::to_string),
            key: format!("payment-received:{}", c.id()),
            data,
            order_id: Some(order_id),
            locale: Some(locale),
        },
    )
    .await?;
    Ok(())
}

// ── „Doplatek přijat“ (`made-to-order.balance-paid`) ────────────────────────────

pub struct BalancePaid {
    pub order_id: String,
    pub production_order_id: Option<String>,
    pub payment_request_id: String,
    pub amount: Value,
    pub currency_code: Option<String>,
}

/// `commissionFor(orderId, productionOrderId)` — zakázka z události, jinak první živá.
pub(crate) async fn commission_for(ctx: &Ctx, order_id: &str, po: Option<&str>) -> Option<Obj> {
    let rows: Vec<Obj> = sqlx::query("select * from production_order where order_id = $1 and deleted_at is null order by created_at, id")
        .bind(order_id)
        .fetch_all(&ctx.db)
        .await
        .ok()?
        .iter()
        .map(row_json)
        .collect();
    if rows.is_empty() {
        return None;
    }
    match po {
        Some(p) => rows.into_iter().find(|r| s(r, "id") == Some(p)),
        None => rows.iter().find(|r| s(r, "stage") != Some("cancelled")).cloned().or_else(|| rows.into_iter().next()),
    }
}

/// `localizedCommissionTitle(order, po, locale)` a `commissionImageOf(order, po)`.
pub(crate) fn commission_title_and_image(items: &[Value], po: &Obj, locale: &str) -> (Option<String>, Value) {
    let order = json!({ "items": items });
    let line = commission_line_of(order.as_object().expect("objekt"), &Value::Object(po.clone()));
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    // `commissionTitleOf`: snímek názvu na zakázce, jinak název položky.
    let czech = text(po.get("line_title")).or_else(|| line.and_then(|l| text(l.get("product_title")).or_else(|| text(l.get("title")))));
    let title = match line {
        Some(l) if locale != "cs" => {
            let translated = customer_email::localized_line_title(l, locale);
            let czech_product = text(l.get("product_title")).or_else(|| text(l.get("title"))).unwrap_or_default();
            if translated.is_empty() || translated == czech_product {
                czech
            } else {
                let variant = text(l.get("variant_title")).unwrap_or_default();
                let plain = variant.is_empty() || regex::Regex::new(r"(?i)^(standardní|výchozí|default( variant| title)?)$").expect("regex").is_match(&variant);
                Some(format!("{translated}{}", if plain { String::new() } else { format!(" — {variant}") }))
            }
        }
        _ => czech,
    };
    let image = line.and_then(|l| l.get("thumbnail")).filter(|t| t.as_str().is_some_and(|x| !x.is_empty())).cloned().unwrap_or(Value::Null);
    (title, image)
}

/// `onBalancePaid` (#10 „Doplatek přijat“) + doplatková faktura.
pub async fn on_balance_paid(ctx: &Ctx, ev: &BalancePaid) {
    if let Err(e) = balance_paid_email(ctx, ev).await {
        tracing::warn!("[emails] doplatek objednávky {}: {e}", ev.order_id);
    }
    // Doplatková faktura (povinná jako záloha) — chyba nesmí shodit e-mail.
    if let Err(e) = super::invoice::ensure_made_to_order_invoices(ctx, &ev.order_id).await {
        tracing::warn!("[idoklad] doplatková faktura {}: {e}", ev.order_id);
    }
}

async fn balance_paid_email(ctx: &Ctx, ev: &BalancePaid) -> anyhow::Result<()> {
    let Some((o, items, locale)) = email_order(ctx, &ev.order_id).await? else { return Ok(()) };
    let currency = s(&o, "currency_code").map(str::to_string);
    let money = |x: f64| customer_email::format_money(x, currency.as_deref(), locale);
    let production = commission_for(ctx, &ev.order_id, ev.production_order_id.as_deref()).await;
    let mut commission_payments = Value::Null;
    if let Some(po) = &production {
        let reqs: Vec<Value> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null order by created_at, id")
            .bind(s(po, "id"))
            .fetch_all(&ctx.db)
            .await
            .map(|rows| rows.iter().map(|r| Value::Object(row_json(r))).collect())
            .unwrap_or_default();
        let number = o.get("metadata").and_then(|m| m.get("idoklad_invoice_number")).and_then(Value::as_str);
        commission_payments = super::invoice::commission_payments_text(&reqs, customer_email::to_number(po.get("surcharge")), &money, number);
    }
    let doplatek = if locale == "en" { "Balance payment" } else { "Doplatek" };
    let (title, image) = production.as_ref().map(|po| commission_title_and_image(&items, po, locale)).unwrap_or((None, Value::Null));
    let mut data = common(ctx, &o);
    data.insert("paymentAmount".into(), json!(customer_email::format_money(customer_email::to_number(Some(&ev.amount)), ev.currency_code.as_deref(), locale)));
    data.insert("paymentMethod".into(), json!(match &title {
        Some(t) => format!("{doplatek} — {t}"),
        None => doplatek.to_string(),
    }));
    data.insert(
        "paidFor".into(),
        match (&production, &title) {
            (Some(_), Some(t)) => json!([{ "title": t, "thumbnail": image }]),
            _ => Value::Array(customer_email::email_line_items(&items, currency.as_deref(), locale)),
        },
    );
    data.insert("commissionPayments".into(), commission_payments);
    customer_email::send_customer_email(
        ctx,
        CustomerEmail {
            template: "payment-received".into(),
            to: s(&o, "email").map(str::to_string),
            key: format!("balpaid:{}", ev.payment_request_id),
            data,
            order_id: Some(ev.order_id.clone()),
            locale: Some(locale),
        },
    )
    .await?;
    Ok(())
}

// ── loyalty-code-auto ───────────────────────────────────────────────────────────

pub(crate) struct LoyaltySettings {
    pub auto_enabled: bool,
    pub after_orders: i64,
    pub percentage: i64,
    pub valid_days: i64,
}

fn clamp_int(v: Option<&Value>, min: i64, max: i64, fallback: i64) -> i64 {
    let n = match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(t)) => t.trim().parse::<f64>().ok().or(if t.trim().is_empty() { Some(0.0) } else { None }),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(Value::Null) => Some(0.0),
        _ => None,
    };
    match n.filter(|x| x.is_finite()) {
        Some(x) => ((x + 0.5).floor() as i64).clamp(min, max),
        None => fallback,
    }
}

pub(crate) fn loyalty_settings(raw: Option<&Value>) -> LoyaltySettings {
    let src = raw.and_then(Value::as_object).cloned().unwrap_or_default();
    LoyaltySettings {
        auto_enabled: src.get("auto_enabled") == Some(&json!(true)),
        after_orders: clamp_int(src.get("after_orders"), 2, 50, 3),
        percentage: clamp_int(src.get("percentage"), 1, 50, 10),
        valid_days: clamp_int(src.get("valid_days"), 1, 365, 60),
    }
}

pub(crate) struct Person {
    pub anchor_id: String,
    pub customer_ids: Vec<String>,
    pub email: Option<String>,
    pub registered: bool,
    pub name: Option<String>,
    pub primary: Obj,
}

/// `loadLoyaltyPerson` — všechny záznamy zákazníka se stejnou adresou, kotva = účet.
pub(crate) async fn load_person(ctx: &Ctx, customer_id: Option<&str>, email: Option<&str>) -> anyhow::Result<Option<Person>> {
    let db = &ctx.db;
    let mut email = email.map(|e| e.trim().to_lowercase());
    let mut seed: Option<Obj> = None;
    if let Some(cid) = customer_id {
        seed = sqlx::query("select * from customer where id = $1 and deleted_at is null").bind(cid).fetch_optional(db).await?.as_ref().map(row_json);
        if let Some(e) = seed.as_ref().and_then(|c| s(c, "email")).filter(|e| !e.is_empty()) {
            email = Some(e.trim().to_lowercase());
        }
    }
    let mut records: Vec<Obj> = match &email {
        Some(e) => {
            let like = e.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
            sqlx::query("select * from customer where email ilike $1 and deleted_at is null limit 50").bind(like).fetch_all(db).await?.iter().map(row_json).collect()
        }
        None => seed.iter().cloned().collect(),
    };
    if let Some(sd) = &seed {
        if !records.iter().any(|r| s(r, "id") == s(sd, "id")) {
            records.push(sd.clone());
        }
    }
    if records.is_empty() {
        return Ok(None);
    }
    let mut by_age = records.clone();
    by_age.sort_by(|a, b| if s(a, "created_at").unwrap_or("") < s(b, "created_at").unwrap_or("") { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater });
    let account = by_age.iter().find(|r| r.get("has_account") == Some(&json!(true))).cloned();
    let anchor = account.clone().unwrap_or_else(|| by_age[0].clone());
    let named = account.iter().chain(seed.iter()).chain(by_age.iter()).find(|r| s(r, "first_name").is_some_and(|x| !x.is_empty()) || s(r, "last_name").is_some_and(|x| !x.is_empty()));
    let name = named.map(|r| [s(r, "first_name"), s(r, "last_name")].into_iter().flatten().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ").trim().to_string()).filter(|x| !x.is_empty());
    Ok(Some(Person {
        anchor_id: s(&anchor, "id").unwrap_or("").to_string(),
        customer_ids: by_age.iter().filter_map(|r| s(r, "id").map(str::to_string)).collect(),
        email,
        registered: account.is_some(),
        name,
        primary: account.or(seed).unwrap_or(anchor),
    }))
}

/// `loyalty-code-auto` — kód po N. zaplacené objednávce.
pub async fn loyalty_code_auto(ctx: &Ctx, c: &Captured) -> anyhow::Result<()> {
    let settings_all = crate::provoz::settings::load(&ctx.db).await.unwrap_or_default();
    let settings = loyalty_settings(settings_all.raw.get("loyalty_code"));
    if !settings.auto_enabled {
        return Ok(());
    }
    let Some(order) = &c.order else { return Ok(()) };
    let test_mode = settings_all.test_mode_enabled;
    let Some(person) = load_person(ctx, s(order, "customer_id"), s(order, "email")).await? else { return Ok(()) };
    let has_email = person.email.as_deref().is_some_and(|e| !e.trim().is_empty());
    // Levné otázky napřed (vypnuto, zkušební režim, bez adresy, host).
    if test_mode || !has_email || !person.registered {
        return Ok(());
    }
    let paid_orders: i64 = sqlx::query_scalar(
        r#"select count(distinct o.id) from "order" o
            where o.deleted_at is null and (o.customer_id = any($1) or ($2::text is not null and o.email = $2)) and o.status::text <> 'canceled' and o.canceled_at is null
              and exists (select 1 from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id
                           where l.order_id = o.id and l.deleted_at is null and pc.deleted_at is null
                             and (pc.status::text in ('completed', 'partially_captured')
                                  or exists (select 1 from payment p where p.payment_collection_id = pc.id and p.deleted_at is null and p.captured_at is not null)))"#,
    )
    .bind(&person.customer_ids)
    .bind(&person.email)
    .fetch_one(&ctx.db)
    .await?;
    let sub: Option<(Option<String>, Option<DateTime<Utc>>, Option<DateTime<Utc>>)> =
        sqlx::query_as("select email, confirmed_at, unsubscribed_at from newsletter_subscriber where email = $1 and deleted_at is null limit 1").bind(&person.email).fetch_optional(&ctx.db).await?;
    let eligible = sub.is_some_and(|(e, confirmed, unsub)| e.is_some_and(|e| !e.trim().is_empty()) && confirmed.is_some() && unsub.is_none());
    if paid_orders < settings.after_orders {
        return Ok(());
    }
    if !eligible {
        tracing::info!("[slevový kód] {} má {paid_orders} zaplacených objednávek, ale neodebírá newsletter — automatický kód nepošlu.", person.email.as_deref().unwrap_or(""));
        return Ok(());
    }
    let identifier = format!("shop-kod-{}-po-{}", person.anchor_id, settings.after_orders);
    let issued: bool = sqlx::query_scalar("select exists(select 1 from promotion_campaign where campaign_identifier = $1 and deleted_at is null)").bind(&identifier).fetch_one(&ctx.db).await?;
    if issued {
        return Ok(());
    }
    let starts = Utc::now();
    let ends = starts + Duration::days(settings.valid_days);
    let label = person.email.clone().unwrap_or_else(|| person.anchor_id.clone());
    let mut created = None;
    for _ in 0..5 {
        let code = make_code();
        let mut ids = person.customer_ids.clone();
        ids.dedup();
        let r = super::vouchers::create_promotion(
            ctx,
            super::vouchers::NewPromotion {
                code: code.clone(),
                is_tax_inclusive: false,
                method_type: "percentage",
                value: settings.percentage as f64,
                currency_code: None,
                rules: vec![("customer.id".into(), "in".into(), ids)],
                campaign: Some(super::vouchers::NewCampaign {
                    name: format!("Kód po {}. nákupu — {label}", settings.after_orders),
                    identifier: identifier.clone(),
                    starts_at: starts,
                    ends_at: ends,
                    usage_budget: Some(1),
                }),
            },
        )
        .await;
        match r {
            Ok(_) => {
                created = Some(code);
                break;
            }
            Err(e) if regex::Regex::new(r"(?i)exists|duplicate|unique").expect("regex").is_match(&format!("{e:#}")) => {
                let issued: bool = sqlx::query_scalar("select exists(select 1 from promotion_campaign where campaign_identifier = $1 and deleted_at is null)").bind(&identifier).fetch_one(&ctx.db).await?;
                if issued {
                    return Ok(());
                }
            }
            Err(e) => return Err(e),
        }
    }
    let Some(code) = created else { anyhow::bail!("Nepodařilo se vytvořit jedinečný kód. Zkuste to prosím znovu.") };
    send_loyalty_email(ctx, &person, &code, settings.percentage, ends, &identifier, s(order, "id")).await?;
    tracing::info!("[slevový kód] Automatický kód {code} ({} %) po {paid_orders}. zaplacené objednávce → {}.", settings.percentage, person.email.as_deref().unwrap_or(""));
    Ok(())
}

/// `sendLoyaltyCodeEmail` — e-mail `loyalty-code` (jazyk zákazníka, jinak objednávky, jinak čeština);
/// klíč = kampaň (tentýž kód nedojde dvakrát).
pub(crate) async fn send_loyalty_email(ctx: &Ctx, person: &Person, code: &str, percentage: i64, ends: DateTime<Utc>, identifier: &str, order_id: Option<&str>) -> anyhow::Result<()> {
    let locale = crate::email::parse_email_locale(person.primary.get("metadata").and_then(|m| m.get("locale"))).map(|l| if l == "cs" || l == "sk" { "cs" } else { "en" });
    let locale = match locale {
        Some(l) => l,
        None => match order_id {
            Some(o) => customer_email::order_locale_source(ctx, o).await.map(|src| customer_email::email_locale_of(&src)).unwrap_or("cs"),
            None => "cs",
        },
    };
    let data = loyalty_email_data(ctx, person, code, percentage, ends);
    customer_email::send_customer_email(
        ctx,
        CustomerEmail {
            template: "loyalty-code".into(),
            to: person.email.clone(),
            key: format!("loyalty-code:{identifier}"),
            data,
            order_id: order_id.map(str::to_string),
            locale: Some(locale),
        },
    )
    .await?;
    Ok(())
}

/// `loyaltyEmailData` — data šablony `loyalty-code` (odeslání i náhled v adminu).
pub(crate) fn loyalty_email_data(ctx: &Ctx, person: &Person, code: &str, percentage: i64, ends: DateTime<Utc>) -> Obj {
    let mut data = Obj::new();
    if let Some(n) = &person.name {
        data.insert("customerName".into(), json!(n));
    }
    data.insert("code".into(), json!(code));
    data.insert("percentage".into(), json!(percentage));
    data.insert("expiresAt".into(), json!(crate::db::iso(ends)));
    data.insert("registered".into(), json!(person.registered));
    let base = customer_email::storefront_base(ctx);
    if !base.is_empty() {
        data.insert("shopLink".into(), json!(format!("{base}/store")));
    }
    if let Some(e) = &person.email {
        let backend = ctx.env.backend_public_url.trim_end_matches('/').to_string();
        if !backend.is_empty() {
            let token = super::confirmation::hmac32(ctx, &format!("newsletter-unsubscribe:{e}"));
            data.insert("unsubscribeLink".into(), json!(format!("{backend}/newsletter/unsubscribe?email={}&token={token}", crate::email::encode_uri_component(e))));
        }
    }
    if let Some(cc) = person.primary.get("metadata").and_then(|m| m.get("country_code")).and_then(Value::as_str).map(|c| c.trim().to_lowercase()).filter(|c| c.len() == 2 && c.chars().all(|x| x.is_ascii_alphabetic())) {
        data.insert("link_country".into(), json!(cc));
    }
    data
}

/// `makeLoyaltyCode` — „DIKY-“ + 6 znaků.
pub(crate) fn make_code() -> String {
    const A: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let r = crate::ids::random_bytes::<6>();
    format!("DIKY-{}", r.iter().map(|b| A[*b as usize % A.len()] as char).collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn balance_mail_rule() {
        let now = Utc::now();
        let pc = json!({"id": "pc1", "metadata": {}}).as_object().cloned();
        let req = |pc: &str, paid: DateTime<Utc>| json!({"type": "balance", "status": "paid", "payment_collection_id": pc, "paid_at": crate::db::iso(paid)}).as_object().cloned().unwrap();
        assert!(covered_by_balance_mail(pc.as_ref(), &[req("pc1", now - Duration::hours(2))], now));
        assert!(covered_by_balance_mail(pc.as_ref(), &[req("pc9", now - Duration::minutes(1))], now));
        assert!(!covered_by_balance_mail(pc.as_ref(), &[req("pc9", now - Duration::hours(1))], now));
        let offline = json!({"id": "pc1", "metadata": {"offline_method": "cash"}}).as_object().cloned();
        assert!(covered_by_balance_mail(offline.as_ref(), &[], now));
    }

    #[test]
    fn loyalty_settings_clamp() {
        let s = loyalty_settings(Some(&json!({"auto_enabled": true, "after_orders": 1, "percentage": "15", "valid_days": 999})));
        assert!(s.auto_enabled);
        assert_eq!((s.after_orders, s.percentage, s.valid_days), (2, 15, 365));
        let d = loyalty_settings(None);
        assert!(!d.auto_enabled);
        assert_eq!((d.after_orders, d.percentage, d.valid_days), (3, 10, 60));
        assert!(make_code().starts_with("DIKY-"));
    }
}
