//! Akce zakázky s penězi a se zahájením výroby (admin díl 7):
//!
//! - `start_production` — `assertDepositPaidForAgreedPrice` + `startProduction`: fáze „ve výrobě“
//!   a **synchronní** e-mail `production-started` (Z3); když se notifikace nezapíše nebo
//!   poskytovatel e-mail odmítne, fáze se vrátí a akce skončí chybou,
//! - `request_balance` — výzva k doplatku: poštovné / balné vlastní zásilky, dluh
//!   (`outstandingFor`), znovu použitý odkaz na stejnou částku, jinak kolekce doplatku
//!   (`ensureBalanceCollection`), žádost o platbu a relace ComGate; e-mail `payment-pending`,
//! - `settle_balance_offline` — „Zaplaceno na místě“ (`lib/balance-settlement.ts`): kolekce
//!   doplatku zaplacená systémovým poskytovatelem (`markPaymentCollectionAsPaid`), žádost
//!   zaplacená, `made-to-order.balance-paid` (e-mail, doplatková faktura, zvonek majitelce),
//! - `send_agreed_price` — cena po domluvě (`sendAgreedPrice`); výměnu dopravy
//!   (`shipping_option_id`) udělá napřed `super::shipping`. Poptávka → objednávka volá
//!   `send_agreed_price_mail` (vrací, jestli e-mail odešel).
//! - `ensure_balance_payment_link` — odkaz „Doplatit“ z e-mailu (`ensureBalancePaymentLink`).

use serde_json::{json, Value};

use super::{big, round_money, tn, wdb, Obj, Out};
use crate::{
    checkout::{captured, payment, providers},
    error::{ApiError, ApiResult},
    provoz::{customer_email as ce, Ctx},
};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const COMGATE: &str = "pp_comgate_comgate";
const PRODUCTION_START_EMAIL_FAILED: &str = "E-mail o zahájení výroby se nepodařilo odeslat — výroba není zahájena. Zkuste to znovu.";

fn s<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str).filter(|x| !x.is_empty())
}

fn now_iso() -> String {
    crate::db::iso(chrono::Utc::now())
}

async fn requests_of(ctx: &Ctx, po_id: &str) -> ApiResult<Vec<Obj>> {
    Ok(sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null order by id")
        .bind(po_id)
        .fetch_all(&ctx.db)
        .await?
        .iter()
        .map(crate::db::row_json)
        .collect())
}

async fn save_po(ctx: &Ctx, po: &Obj, ch: Obj) -> ApiResult<Obj> {
    let mut tx = ctx.db.begin().await?;
    wdb::update(&mut tx, "production_order", po, &ch).await?;
    tx.commit().await?;
    let id = s(po, "id").unwrap_or("");
    Ok(crate::db::row_json(&sqlx::query("select * from production_order where id = $1").bind(id).fetch_one(&ctx.db).await?))
}

async fn save_request(ctx: &Ctx, id: &str, ch: Obj) -> ApiResult<Obj> {
    let mut tx = ctx.db.begin().await?;
    if let Some(cur) = wdb::get(&mut tx, "production_payment_request", id).await? {
        wdb::update(&mut tx, "production_payment_request", &cur, &ch).await?;
    }
    tx.commit().await?;
    Ok(crate::db::row_json(&sqlx::query("select * from production_payment_request where id = $1").bind(id).fetch_one(&ctx.db).await?))
}

fn is_agreed_price(po: &Obj) -> bool {
    if po.get("line_total").is_some_and(|v| !v.is_null()) {
        tn(po.get("line_total")) <= 0.005
    } else {
        tn(po.get("original_total")) <= 0.005
    }
}

/// `contractDepositAmountOf`.
fn contract_deposit(po: &Obj) -> f64 {
    if po.get("deposit_amount").is_some_and(|v| !v.is_null()) {
        return round_money(tn(po.get("deposit_amount"))).max(0.0);
    }
    let total = tn(po.get("original_total").filter(|v| !v.is_null()).or(po.get("agreed_total")));
    let pct = clamp_pct(po.get("deposit_percentage"));
    round_money(total * pct / 100.0).max(0.0)
}

/// `clampContractPercentage` (výchozí 30 %, 1–50).
fn clamp_pct(v: Option<&Value>) -> f64 {
    let n = tn(v);
    (if n > 0.0 { n } else { 30.0 }).clamp(1.0, 50.0)
}

// ── zahájení výroby ─────────────────────────────────────────────────────────────

pub(super) async fn start_production(ctx: &Ctx, order_id: &str, po: &Obj, by: Option<&str>) -> ApiResult<Out> {
    let not_allowed = |m: &str| Ok(Out::Err(ApiError::NotAllowed(m.into())));
    let po_id = s(po, "id").unwrap_or("").to_string();
    let stage = s(po, "stage").unwrap_or("").to_string();
    // `assertDepositPaidForAgreedPrice`.
    if is_agreed_price(po) {
        if !(tn(po.get("agreed_total")) > 0.0) {
            return not_allowed("U výrobku s cenou po domluvě nejdřív pošlete zákazníkovi domluvenou cenu.");
        }
        let paid: f64 = requests_of(ctx, &po_id).await?.iter().filter(|r| s(r, "status") == Some("paid")).map(|r| tn(r.get("amount"))).sum();
        let deposit = tn(po.get("deposit_amount"));
        if paid + 0.005 < deposit {
            let money = ce::format_money(deposit, Some(s(po, "currency_code").unwrap_or("czk")), "cs");
            return not_allowed(&format!("Zákazník ještě nezaplatil zálohu ({money}) — výroba může začít až po ní."));
        }
    }
    let notified = po.get("production_start_notified_at").is_some_and(|v| !v.is_null());
    if !notified && stage != "confirmed" {
        return not_allowed("Tato akce není v aktuálním stavu zakázky dostupná.");
    }
    let updated = if notified {
        // Už oznámená (opakované kliknutí): jen fáze, e-mail podruhé ne.
        if stage == "in_production" {
            po.clone()
        } else {
            let mut ch = Obj::new();
            ch.insert("stage".into(), json!("in_production"));
            ch.insert("production_started_at".into(), po.get("production_started_at").filter(|v| !v.is_null()).or(po.get("production_start_notified_at")).cloned().unwrap_or(Value::Null));
            save_po(ctx, po, ch).await?
        }
    } else {
        let Some((o, items, locale)) = captured::email_order(ctx, order_id).await.map_err(ApiError::Other)? else {
            return Ok(Out::Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())));
        };
        let now = chrono::Utc::now();
        let prev_started = po.get("production_started_at").filter(|v| !v.is_null()).cloned();
        let started_at = prev_started.as_ref().and_then(Value::as_str).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|d| d.with_timezone(&chrono::Utc)).unwrap_or(now);
        let mut ch = Obj::new();
        ch.insert("stage".into(), json!("in_production"));
        ch.insert("production_started_at".into(), json!(crate::db::iso(started_at)));
        let started = save_po(ctx, po, ch).await?;
        let key = format!("mto-start:{po_id}");
        let sent = start_email(ctx, order_id, &o, &items, locale, po, started_at, now, &key).await;
        let row: Option<(String, Option<String>)> = if sent.unwrap_or(false) {
            sqlx::query_as("select id, status::text from notification where idempotency_key = $1 order by created_at desc limit 1").bind(&key).fetch_optional(&ctx.db).await?
        } else {
            None
        };
        let email_id = match row {
            Some((id, st)) if st.as_deref().map(str::to_lowercase).as_deref() != Some("failure") => id,
            _ => {
                // Vrátit fázi; výroba nezačala.
                let mut back = Obj::new();
                back.insert("stage".into(), json!(stage));
                back.insert("production_started_at".into(), prev_started.unwrap_or(Value::Null));
                let _ = save_po(ctx, &started, back).await;
                tracing::warn!("[zakázka] E-mail o zahájení výroby u {order_id} neodešel — výroba zůstává nezahájená.");
                return not_allowed(PRODUCTION_START_EMAIL_FAILED);
            }
        };
        let mut ch = Obj::new();
        ch.insert("production_start_notified_at".into(), json!(crate::db::iso(now)));
        ch.insert("production_start_email_id".into(), json!(email_id));
        save_po(ctx, &started, ch).await?
    };
    crate::admin::write::merchant_orders::reconcile_stage_by(ctx, order_id, "working", by).await.map_err(ApiError::Other)?;
    Ok(Out::Ok(Value::Object(updated)))
}

/// `startedAtTextFor`.
pub(crate) fn started_at_text(t: chrono::DateTime<chrono::Utc>, locale: &str) -> String {
    if locale == "cs" {
        return crate::store::orders::claims::rules::prague_datetime(Some(t));
    }
    let date = crate::jobs::privacy::email_date(t, locale);
    let p = crate::jobs::cas::prague(t);
    format!("{date} at {}", p.format("%H:%M"))
}

/// `productionMaxDaysOf(order, po)` — výrobní lhůta řádku zakázky ze snímku pokladny.
async fn production_max_days(ctx: &Ctx, order_id: &str, items: &[Value], po: &Obj) -> Option<i64> {
    let metas: Vec<Option<Value>> = sqlx::query_scalar(
        "select pc.metadata from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
          where opc.order_id = $1 and opc.deleted_at is null order by opc.ctid",
    )
    .bind(order_id)
    .fetch_all(&ctx.db)
    .await
    .ok()?;
    let truthy = |v: Option<&Value>| crate::admin::merchant_orders::truthy(v);
    let meta = metas.into_iter().flatten().find(|m| truthy(m.get("made_to_order")))?;
    let lines = meta.get("production_lines").and_then(Value::as_array).filter(|l| !l.is_empty())?;
    let order = json!({ "items": items });
    let item = if s(po, "line_item_id").is_some() { crate::checkout::documents::commission_line_of(order.as_object()?, &Value::Object(po.clone())) } else { None };
    let own = item.and_then(|i| i.get("variant_id").and_then(Value::as_str)).and_then(|vid| lines.iter().find(|l| l.get("variant_id").and_then(Value::as_str) == Some(vid)));
    let days = crate::admin::merchant_orders::js_number(own.unwrap_or(&lines[0]).get("production_time_max_days"));
    (days.is_finite() && days > 0.0).then(|| days.round() as i64)
}

#[allow(clippy::too_many_arguments)]
async fn start_email(ctx: &Ctx, order_id: &str, o: &Obj, items: &[Value], locale: &'static str, po: &Obj, started_at: chrono::DateTime<chrono::Utc>, now: chrono::DateTime<chrono::Utc>, key: &str) -> anyhow::Result<bool> {
    let currency = s(o, "currency_code").or(s(po, "currency_code")).unwrap_or("czk").to_string();
    let (title, image) = captured::commission_title_and_image(items, po, locale);
    let pct = crate::admin::merchant_orders::js_number(po.get("deposit_percentage"));
    let date = |t: chrono::DateTime<chrono::Utc>| crate::jobs::privacy::email_date(t, locale);
    let estimated = match po.get("estimated_completion_at").and_then(Value::as_str).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()) {
        Some(t) => Some(date(t.with_timezone(&chrono::Utc))),
        None => production_max_days(ctx, order_id, items, po).await.map(|d| {
            let deadline = date(started_at + chrono::Duration::milliseconds(d * DAY_MS));
            if locale == "en" {
                format!("within {d} days of the start of production (by {deadline} at the latest)")
            } else {
                format!("do {d} dnů od zahájení výroby (nejpozději {deadline})")
            }
        }),
    };
    let mut data = captured::common(ctx, o);
    data.insert("productTitle".into(), json!(title));
    data.insert("productImageUrl".into(), image);
    data.insert("startedAtText".into(), json!(started_at_text(now, locale)));
    data.insert("depositAmount".into(), json!(ce::format_money(contract_deposit(po), Some(&currency), locale)));
    data.insert("depositPercentage".into(), if pct.is_finite() && pct != 0.0 { json!(crate::body::js_string(&crate::db::num_json(pct))) } else { Value::Null });
    data.insert("estimatedCompletion".into(), json!(estimated));
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "production-started".into(), to: s(o, "email").map(str::to_string), key: key.into(), data, order_id: Some(order_id.into()), locale: Some(locale) }).await
}

// ── výzva k doplatku ────────────────────────────────────────────────────────────

/// `extra(value, label)` — poštovné / balné vlastní zásilky; `Err` = záporné (400).
fn extra(v: Option<&Value>, label: &str) -> Result<Option<f64>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(x)) if x.is_empty() => Ok(None),
        Some(x) => {
            let n = round_money(crate::admin::merchant_orders::js_number(Some(x)));
            if !n.is_finite() || n < 0.0 {
                return Err(ApiError::Invalid(format!("{label} nemůže být záporné.")));
            }
            Ok(Some(n))
        }
    }
}

fn order_confirmed_path(ctx: &Ctx, order_id: &str, platba: &str) -> String {
    format!("/{}/order/{order_id}/confirmed?platba={}", ctx.cfg.storefront_country, crate::email::encode_uri_component(platba))
}

const ORDER_FIELDS: &[&str] = &["id", "display_id", "email", "customer_id", "currency_code", "total", "metadata", "shipping_address.country_code", "billing_address.country_code", "payment_collections.id", "payment_collections.amount", "payment_collections.status", "payment_collections.metadata", "payment_collections.captured_amount"];

pub(super) async fn request_balance(ctx: &Ctx, order_id: &str, po: &Obj, b: &Obj, by: Option<&str>) -> ApiResult<Out> {
    let stage = s(po, "stage").unwrap_or("");
    if !["specification_pending", "confirmed", "in_production", "awaiting_balance"].contains(&stage) {
        return Ok(Out::Err(ApiError::NotAllowed("Tato akce není v aktuálním stavu zakázky dostupná.".into())));
    }
    let Some(order) = crate::checkout::graph::order(&ctx.db, order_id, ORDER_FIELDS).await.map_err(ApiError::Other)? else {
        return Ok(Out::Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())));
    };
    let ship = match extra(b.get("shipping_total"), "Poštovné") {
        Ok(v) => v,
        Err(e) => return Ok(Out::Err(e)),
    };
    let pack = match extra(b.get("packaging_total"), "Balné") {
        Ok(v) => v,
        Err(e) => return Ok(Out::Err(e)),
    };
    let mut po = po.clone();
    if ship.is_some() || pack.is_some() {
        let mut ch = Obj::new();
        if let Some(x) = ship {
            big(&mut ch, "shipping_total", x);
        }
        if let Some(x) = pack {
            big(&mut ch, "packaging_total", x);
        }
        po = save_po(ctx, &po, ch).await?;
    }
    let po_id = s(&po, "id").unwrap_or("").to_string();
    let payments = requests_of(ctx, &po_id).await?;
    let pv: Vec<Value> = payments.iter().cloned().map(Value::Object).collect();
    let outstanding = crate::admin::wb::outstanding_for(&Value::Object(po.clone()), &pv);
    let now = now_iso();
    if outstanding <= 0.005 {
        if s(&po, "stage") == Some("awaiting_balance") {
            let mut ch = Obj::new();
            ch.insert("stage".into(), json!("ready_to_ship"));
            ch.insert("ready_to_ship_at".into(), json!(now));
            po = save_po(ctx, &po, ch).await?;
        }
        return Ok(Out::Ok(Value::Object(po)));
    }
    let reusable = payments.iter().find(|p| {
        s(p, "type") == Some("balance") && matches!(s(p, "status"), Some("pending" | "sent")) && s(p, "payment_url").is_some() && (tn(p.get("amount")) - outstanding).abs() <= 0.01
    });
    if let Some(r) = reusable {
        let (c2, oid, req) = (ctx.clone(), order_id.to_string(), r.clone());
        tokio::spawn(async move {
            if let Err(e) = super::balance_requested_email(&c2, &oid, &req, None).await {
                tracing::warn!("[emails] výzva k doplatku {oid}: {e}");
            }
        });
        let mut ch = Obj::new();
        ch.insert("status".into(), json!("sent"));
        ch.insert("sent_at".into(), json!(now));
        save_request(ctx, s(r, "id").unwrap_or(""), ch).await?;
        return Ok(Out::Ok(Value::Object(po)));
    }
    let collection = crate::checkout::commission::ensure_balance_collection(ctx, order_id, &order, outstanding, Some(&po_id)).await.map_err(ApiError::Other)?;
    let key = format!("balance:{po_id}:{}", crate::body::js_string(&crate::db::num_json(outstanding)));
    let currency = s(&order, "currency_code").unwrap_or("czk").to_lowercase();
    let request = match payments.iter().find(|p| s(p, "idempotency_key") == Some(key.as_str())) {
        Some(prev) => {
            let mut ch = Obj::new();
            ch.insert("status".into(), json!("pending"));
            ch.insert("create_state".into(), json!("creating"));
            ch.insert("payment_collection_id".into(), json!(collection));
            ch.insert("provider_error_reason".into(), Value::Null);
            save_request(ctx, s(prev, "id").unwrap_or(""), ch).await?
        }
        None => {
            let id = crate::ids::ulid();
            let mut row = Obj::new();
            row.insert("id".into(), json!(id));
            row.insert("type".into(), json!("balance"));
            row.insert("status".into(), json!("pending"));
            big(&mut row, "amount", outstanding);
            row.insert("currency_code".into(), json!(currency));
            row.insert("payment_collection_id".into(), json!(collection));
            row.insert("idempotency_key".into(), json!(key));
            row.insert("create_state".into(), json!("creating"));
            row.insert("production_order_id".into(), json!(po_id));
            let mut tx = ctx.db.begin().await?;
            wdb::insert(&mut tx, "production_payment_request", &row).await?;
            tx.commit().await?;
            crate::db::row_json(&sqlx::query("select * from production_payment_request where id = $1").bind(&id).fetch_one(&ctx.db).await?)
        }
    };
    let rid = s(&request, "id").unwrap_or("").to_string();
    let display = order.get("display_id").filter(|d| crate::admin::merchant_orders::truthy(Some(d))).map(crate::body::js_string);
    let locale = match ce::order_locale_source(ctx, order_id).await {
        Some(src) => ce::email_locale_of(&src),
        None => "cs",
    };
    let label: String = String::from_utf16_lossy(&format!("Obj. {}", display.clone().unwrap_or_else(|| "doplatek".into())).encode_utf16().take(16).collect::<Vec<u16>>());
    let method = b.get("method").and_then(Value::as_str).filter(|m| !m.is_empty()).unwrap_or("ALL").to_string();
    let data = json!({
        "method": method,
        "email": order.get("email"),
        "country_code": "CZ",
        "label": label,
        "name": format!("Doplatek objednávky {}", display.clone().unwrap_or_else(|| order_id.to_string())),
        "lang": locale,
        "production_payment_request_id": rid,
        "url_paid": order_confirmed_path(ctx, order_id, "paid"),
        "url_cancelled": order_confirmed_path(ctx, order_id, "zruseno"),
        "url_pending": order_confirmed_path(ctx, order_id, "ceka"),
    });
    let customer = s(&order, "customer_id").map(str::to_string);
    let result: Result<Obj, String> = async {
        let session = payment::create_session(ctx, &collection, COMGATE, Some(&data), customer.as_deref()).await.map_err(|e| e.to_string())?;
        let d = session.get("data").cloned().unwrap_or(Value::Null);
        let url = ["redirectUrl", "redirect", "payment_url"]
            .iter()
            .find_map(|k| d.get(*k).and_then(Value::as_str).filter(|u| u.starts_with("https://")).map(str::to_string))
            .ok_or_else(|| "ComGate nevrátil platební odkaz.".to_string())?;
        let nn = |k: &str| d.get(k).filter(|v| crate::admin::merchant_orders::truthy(Some(v))).cloned();
        let mut ch = Obj::new();
        ch.insert("status".into(), json!("sent"));
        ch.insert("create_state".into(), json!("created"));
        ch.insert("payment_session_id".into(), session.get("id").cloned().unwrap_or(Value::Null));
        ch.insert("provider_transaction_id".into(), nn("transId").or_else(|| nn("id")).unwrap_or(Value::Null));
        ch.insert("payment_url".into(), json!(url));
        ch.insert("selected_method".into(), nn("method").unwrap_or(json!(method)));
        ch.insert("provider_status".into(), nn("providerStatus").unwrap_or(json!("PENDING")));
        ch.insert("sent_at".into(), json!(now));
        ch.insert("last_checked_at".into(), json!(now));
        save_request(ctx, &rid, ch).await.map_err(|e| e.to_string())
    }
    .await;
    match result {
        Ok(saved) => {
            let (c2, oid) = (ctx.clone(), order_id.to_string());
            tokio::spawn(async move {
                if let Err(e) = super::balance_requested_email(&c2, &oid, &saved, None).await {
                    tracing::warn!("[emails] výzva k doplatku {oid}: {e}");
                }
            });
            let mut ch = Obj::new();
            ch.insert("balance_requested_at".into(), json!(now));
            Ok(Out::Ok(Value::Object(save_po(ctx, &po, ch).await?)))
        }
        Err(msg) => {
            let mut ch = Obj::new();
            ch.insert("status".into(), json!("failed"));
            ch.insert("create_state".into(), json!("unknown"));
            ch.insert("provider_error_reason".into(), json!(msg));
            ch.insert("last_checked_at".into(), json!(now));
            save_request(ctx, &rid, ch).await?;
            crate::admin::write::merchant_orders::reconcile_stage_by(ctx, order_id, "payment_problem", by).await.map_err(ApiError::Other)?;
            Ok(Out::Err(ApiError::Other(anyhow::anyhow!(msg))))
        }
    }
}

// ── zaplaceno na místě ──────────────────────────────────────────────────────────

const OFFLINE: &[(&str, &str)] = &[("cash", "hotově"), ("card_on_site", "kartou v provozovně"), ("bank_transfer", "převodem na účet")];

/// `formatMoney` z `lib/ship-gate` (`Intl` cs-CZ, měna).
fn ship_gate_money(amount: f64, currency: &str) -> String {
    ce::format_money(amount, Some(currency), "cs")
}

/// `toLocaleString("cs-CZ")` čísla (bez měny, nejvýš 3 desetinná místa).
fn cs_number(x: f64) -> String {
    let neg = x < 0.0;
    let r = (x.abs() * 1000.0).round() / 1000.0;
    let int = r.trunc() as i64;
    let mut frac = format!("{:.3}", r - r.trunc());
    frac = frac.trim_start_matches('0').trim_end_matches('0').trim_end_matches('.').to_string();
    let digits = int.to_string();
    let mut g = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            g.push('\u{a0}');
        }
        g.push(c);
    }
    let frac = frac.trim_start_matches('.');
    format!("{}{g}{}", if neg { "-" } else { "" }, if frac.is_empty() { String::new() } else { format!(",{frac}") })
}

pub(super) async fn settle_offline(ctx: &Ctx, order_id: &str, po: &Obj, b: &Obj, by: Option<&str>) -> ApiResult<Out> {
    let method = b.get("method").and_then(Value::as_str).unwrap_or("");
    let Some(&(_, label)) = OFFLINE.iter().find(|(m, _)| *m == method) else {
        return Ok(Out::Err(ApiError::Invalid("Způsob platby musí být hotově, kartou v provozovně nebo převodem na účet.".into())));
    };
    let fields = &["id", "display_id", "status", "currency_code", "total", "items.*", "payment_collections.id", "payment_collections.status", "payment_collections.amount", "payment_collections.captured_amount", "payment_collections.refunded_amount", "payment_collections.metadata", "payment_collections.payments.id", "payment_collections.payments.captured_at", "payment_collections.payments.canceled_at"];
    let Some(order) = crate::checkout::graph::order(&ctx.db, order_id, fields).await.map_err(ApiError::Other)? else {
        return Ok(Out::Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())));
    };
    if s(po, "stage") == Some("cancelled") {
        return Ok(Out::Err(ApiError::NotAllowed("Zrušená zakázka nemá co doplácet.".into())));
    }
    let po_id = s(po, "id").unwrap_or("").to_string();
    let requests = requests_of(ctx, &po_id).await?;
    let rv: Vec<Value> = requests.iter().cloned().map(Value::Object).collect();
    let outstanding = crate::admin::wb::outstanding_for(&Value::Object(po.clone()), &rv);
    if outstanding <= 0.005 {
        return Ok(Out::Raw(json!({ "settled": false, "reason": "nic nezbývá", "outstanding": 0, "message": "Zakázka je zaplacená — není co zaznamenat." })));
    }
    // `resolveSettlementAmount` — jen celý doplatek.
    let owed = round_money(outstanding);
    if let Some(req) = b.get("amount").filter(|v| !v.is_null()) {
        let wanted = crate::admin::merchant_orders::js_number(Some(req));
        if !wanted.is_finite() || wanted <= 0.0 {
            return Ok(Out::Err(ApiError::Invalid("Částka doplatku musí být kladné číslo.".into())));
        }
        if ((wanted - owed).abs() * 100.0).round() > 1.0 {
            return Ok(Out::Err(ApiError::Invalid(format!("Zaznamenat jde jen celý doplatek ({}). Částečné platby zatím nejdou — zbytek domluvte se zákazníkem zvlášť.", cs_number(owed)))));
        }
    }
    let amount = owed;
    let currency = s(&order, "currency_code").or(s(po, "currency_code")).unwrap_or("czk").to_lowercase();
    let note = b.get("note").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    let cols: Vec<Obj> = order.get("payment_collections").and_then(Value::as_array).map(|a| a.iter().filter_map(|c| c.as_object().cloned()).collect()).unwrap_or_default();
    // `pickOpenBalanceCollection`.
    let open: Vec<&Obj> = cols
        .iter()
        .filter(|c| s(c, "status").unwrap_or("").to_lowercase() == "not_paid" && tn(c.get("captured_amount")) <= 0.005)
        .filter(|c| !c.get("payments").and_then(Value::as_array).is_some_and(|ps| ps.iter().any(|p| crate::admin::merchant_orders::truthy(p.get("captured_at")) && !crate::admin::merchant_orders::truthy(p.get("canceled_at")))))
        .collect();
    let pick = open.iter().find(|c| (tn(c.get("amount")) - amount).abs() <= 0.01).or(open.first()).copied().cloned();
    let captured: f64 = cols.iter().map(|c| tn(c.get("captured_amount"))).sum();
    let refunded: f64 = cols.iter().map(|c| tn(c.get("refunded_amount"))).sum();
    let shortfall = round_money(tn(order.get("total")) - (captured - refunded));
    let epsilon = crate::admin::merchant_orders::epsilon_for(Some(&currency));
    let pc_id: Option<String>;
    if shortfall > epsilon {
        let collection = match &pick {
            Some(c) => c.clone(),
            None => {
                let id = crate::order_engine::edit::create_order_collection(ctx, order_id, &crate::cart::bn::Bn::from_f64(amount)).await?;
                crate::checkout::payment::collection(&ctx.db, &id).await?.unwrap_or_default()
            }
        };
        let cid = s(&collection, "id").unwrap_or("").to_string();
        pc_id = Some(cid.clone());
        let mut meta = collection.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
        meta.insert("offline_method".into(), json!(method));
        meta.insert("offline_note".into(), json!(note));
        meta.insert("recorded_by".into(), json!(by));
        meta.insert("recorded_at".into(), json!(now_iso()));
        meta.insert("made_to_order_balance".into(), json!(true));
        let mut ch = Obj::new();
        if pick.is_some() && (tn(collection.get("amount")) - amount).abs() > 0.01 {
            crate::checkout::dbx::money(&mut ch, "amount", &crate::cart::bn::Bn::from_f64(amount));
        }
        ch.insert("metadata".into(), Value::Object(meta));
        crate::checkout::dbx::update(&ctx.db, "payment_collection", &cid, &ch).await?;
        if let Err(e) = mark_collection_paid(ctx, &cid, by).await {
            let message = e.to_string();
            if regex::Regex::new(r"is (PAID|AUTHORIZED)").expect("regex").is_match(&message) {
                return Ok(Out::Err(ApiError::NotAllowed("Brána hlásí, že zákazník doplatek už zaplatil online. Nic nezaznamenávejte — stav se dorovná sám (nejpozději do 30 minut).".into())));
            }
            return Ok(Out::Err(ApiError::Json(axum::http::StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "unexpected_state", "message": format!("Platbu se nepodařilo zapsat k objednávce: {message}") }))));
        }
    } else {
        tracing::info!("[balance] #{}: nativně už nic nechybí — doplatek na místě dotahuje jen stranu zakázky.", order.get("display_id").map(crate::body::js_string).unwrap_or_default());
        pc_id = pick.as_ref().and_then(|c| s(c, "id")).map(str::to_string);
    }
    let open_balances: Vec<&Obj> = requests.iter().filter(|r| s(r, "type") == Some("balance") && matches!(s(r, "status"), Some("pending" | "sent"))).collect();
    let now = now_iso();
    let request = match open_balances.iter().find(|r| (tn(r.get("amount")) - amount).abs() <= 0.01).or(open_balances.first()) {
        Some(r) => (*r).clone(),
        None => {
            let id = crate::ids::ulid();
            let mut row = Obj::new();
            row.insert("id".into(), json!(id));
            row.insert("type".into(), json!("balance"));
            row.insert("status".into(), json!("paid"));
            big(&mut row, "amount", amount);
            row.insert("currency_code".into(), json!(currency));
            row.insert("payment_collection_id".into(), json!(pc_id));
            row.insert("idempotency_key".into(), json!(format!("balance-offline:{po_id}:{}", chrono::Utc::now().timestamp_millis())));
            row.insert("create_state".into(), json!("created"));
            row.insert("provider_status".into(), json!("PAID_OFFLINE"));
            row.insert("selected_method".into(), json!(method));
            row.insert("paid_at".into(), json!(now));
            row.insert("production_order_id".into(), json!(po_id));
            let mut tx = ctx.db.begin().await?;
            wdb::insert(&mut tx, "production_payment_request", &row).await?;
            tx.commit().await?;
            crate::db::row_json(&sqlx::query("select * from production_payment_request where id = $1").bind(&id).fetch_one(&ctx.db).await?)
        }
    };
    let rid = s(&request, "id").unwrap_or("").to_string();
    // `markBalanceRequestPaid` (offline).
    let mut ch = Obj::new();
    ch.insert("status".into(), json!("paid"));
    ch.insert("provider_status".into(), json!("PAID_OFFLINE"));
    ch.insert("selected_method".into(), json!(method));
    ch.insert("create_state".into(), json!("created"));
    ch.insert("provider_error_reason".into(), Value::Null);
    ch.insert("payment_collection_id".into(), pc_id.clone().map(Value::String).or_else(|| request.get("payment_collection_id").cloned()).unwrap_or(Value::Null));
    big(&mut ch, "amount", amount);
    ch.insert("paid_at".into(), request.get("paid_at").filter(|v| !v.is_null()).cloned().unwrap_or(json!(now)));
    ch.insert("last_checked_at".into(), json!(now));
    save_request(ctx, &rid, ch).await?;
    if s(po, "stage") == Some("awaiting_balance") {
        let mut c = Obj::new();
        c.insert("stage".into(), json!("ready_to_ship"));
        c.insert("ready_to_ship_at".into(), po.get("ready_to_ship_at").filter(|v| !v.is_null()).cloned().unwrap_or(json!(now)));
        save_po(ctx, po, c).await?;
    }
    let ev = captured::BalancePaid {
        order_id: order_id.to_string(),
        production_order_id: Some(po_id.clone()),
        payment_request_id: rid.clone(),
        amount: crate::db::num_json(amount),
        currency_code: s(&request, "currency_code").map(str::to_string),
    };
    for stale in open_balances.iter().filter(|r| s(r, "id") != Some(rid.as_str())) {
        let mut c = Obj::new();
        c.insert("status".into(), json!("cancelled"));
        c.insert("provider_error_reason".into(), json!("Doplatek zaplacen na místě."));
        c.insert("last_checked_at".into(), json!(now_iso()));
        let _ = save_request(ctx, s(stale, "id").unwrap_or(""), c).await;
    }
    let c2 = ctx.clone();
    tokio::spawn(async move { on_balance_paid_all(&c2, &ev).await });
    let display = order.get("display_id").cloned().unwrap_or(Value::Null);
    Ok(Out::Raw(json!({
        "settled": true,
        "amount": crate::db::num_json(amount),
        "currency_code": currency,
        "method": method,
        "request_id": rid,
        "payment_collection_id": pc_id,
        "display_id": display,
        "message": format!("Doplatek {} zaznamenán ({label}). Faktura a potvrzení odešly zákazníkovi.", ship_gate_money(amount, &currency)),
    })))
}

/// `markPaymentCollectionAsPaid`: relace systémového poskytovatele na celou kolekci,
/// autorizace a zachycení (`capturePaymentWorkflow`, `payment.captured` po odpovědi).
async fn mark_collection_paid(ctx: &Ctx, pc_id: &str, by: Option<&str>) -> ApiResult<()> {
    let pc = payment::collection(&ctx.db, pc_id).await?.ok_or_else(|| ApiError::NotFound(format!("PaymentCollection with id: {pc_id} was not found")))?;
    if s(&pc, "status") != Some("not_paid") {
        return Err(ApiError::NotAllowed("Payment collection has to be in not_paid state".into()));
    }
    let session = payment::create_session(ctx, pc_id, providers::SYSTEM, Some(&json!({})), None).await?;
    let sid = s(&session, "id").unwrap_or("").to_string();
    let pay = match payment::authorize_session(ctx, &sid).await {
        Ok(payment::Authorized::Payment(p)) => p,
        Ok(payment::Authorized::Deferred) => return Err(ApiError::NotAllowed("Session is not authorized".into())),
        Err(e) => return Err(ApiError::NotAllowed(e.message.clone())),
    };
    let pid = s(&pay, "id").unwrap_or("").to_string();
    crate::admin::write::payments::capture_workflow(ctx, &pid, Some(payment::bn(&pc, "amount")), by).await
}

/// `made-to-order.balance-paid` se všemi odběrateli: e-mail „Doplatek přijat“ + doplatková
/// faktura (`customer-emails`), zvonek a e-mail majitelce (`merchant-notifications`),
/// provozní deník (`provoz-events`).
pub(crate) async fn on_balance_paid_all(ctx: &Ctx, ev: &captured::BalancePaid) {
    let ctx2 = ctx.clone();
    let deník = async move {
        crate::provoz::hlidka::zapis_provoz(
            &ctx2,
            crate::provoz::hlidka::Zapis { druh: "zakazka", akce: "made-to-order.balance-paid".into(), stav: "ok", kdo: Some("systém".into()), popis: Some("doplatek zaplacen".into()), ..Default::default() },
        )
        .await
    };
    deník.await;
    captured::on_balance_paid(ctx, ev).await;
    let display: Option<Value> = sqlx::query_scalar(r#"select to_jsonb(display_id) from "order" where id = $1 and deleted_at is null"#).bind(&ev.order_id).fetch_optional(&ctx.db).await.ok().flatten();
    let amount = tn(Some(&ev.amount));
    let n = crate::provoz::notify::MerchantNotification {
        key: format!("mn:balpaid:{}", ev.payment_request_id),
        title: match &display {
            Some(d) => format!("Doplatek u zakázky #{} přijat", crate::body::js_string(d)),
            None => "Doplatek přijat".into(),
        },
        description: Some(format!("{} dorazilo. Zakázku můžete odeslat.", ship_gate_money(amount, ev.currency_code.as_deref().unwrap_or("CZK")))),
        audience: Some(crate::provoz::notify::Audience::Owner),
        email: true,
        resource: display.map(|_| (ev.order_id.clone(), "order".to_string())),
        ..Default::default()
    };
    if let Err(e) = crate::provoz::notify::notify_merchant(ctx, &n).await {
        tracing::warn!("[notify] doplatek {}: {e}", ev.order_id);
    }
}

// ── cena po domluvě ─────────────────────────────────────────────────────────────

/// `round2(Number(x))` z těla (`undefined`/text → `NaN`, `null`/`""` → 0 jako JS).
fn js_num(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(x) => crate::admin::merchant_orders::js_number(Some(x)),
    }
}

/// `sendAgreedPrice` (bez výměny dopravy): domluvená cena, záloha (částka vyhrává nad
/// procentem, nejvýš polovina ceny výrobku), poštovné a balné k ceně, kolekce doplatku
/// a e-mail `commission-price-agreed` s Potvrzením zakázky v příloze.
pub(super) async fn send_agreed_price(ctx: &Ctx, order_id: &str, po: &Obj, b: &Obj) -> ApiResult<Out> {
    send_agreed_price_inner(ctx, order_id, po, b).await.map(|(out, _)| out)
}

/// Poptávka → objednávka (`createOrderFromInquiry`, krok 5): `Ok(emailed)`, nebo chyba ceny.
pub(crate) async fn send_agreed_price_mail(ctx: &Ctx, order_id: &str, po: &Obj, b: &Obj) -> Result<bool, ApiError> {
    match send_agreed_price_inner(ctx, order_id, po, b).await {
        Ok((Out::Ok(_) | Out::Raw(_), emailed)) => Ok(emailed),
        Ok((Out::Err(e), _)) | Err(e) => Err(e),
    }
}

async fn send_agreed_price_inner(ctx: &Ctx, order_id: &str, po: &Obj, b: &Obj) -> ApiResult<(Out, bool)> {
    let invalid = |m: String| Ok((Out::Err(ApiError::Invalid(m)), false));
    if !matches!(s(po, "stage"), Some("specification_pending" | "confirmed")) {
        return Ok((Out::Err(ApiError::NotAllowed("Domluvenou cenu jde poslat jen před zahájením výroby.".into())), false));
    }
    let agreed = round_money(js_num(b.get("agreed_total")));
    if !agreed.is_finite() || agreed <= 0.0 {
        return invalid("Domluvená cena musí být kladná částka.".into());
    }
    let extra0 = |v: Option<&Value>, label: &str| -> Result<f64, String> {
        match v {
            None | Some(Value::Null) => Ok(0.0),
            Some(Value::String(x)) if x.is_empty() => Ok(0.0),
            Some(x) => {
                let n = round_money(crate::admin::merchant_orders::js_number(Some(x)));
                if !n.is_finite() || n < 0.0 { Err(format!("{label} nemůže být záporné.")) } else { Ok(n) }
            }
        }
    };
    let shipping = match extra0(b.get("shipping_total"), "Poštovné") {
        Ok(v) => v,
        Err(m) => return invalid(m),
    };
    let packaging = match extra0(b.get("packaging_total"), "Balné") {
        Ok(v) => v,
        Err(m) => return invalid(m),
    };
    // `resolveAgreedDeposit`.
    let (deposit, pct) = match b.get("deposit_amount").filter(|v| !v.is_null()) {
        Some(x) => {
            let amount = round_money(crate::admin::merchant_orders::js_number(Some(x)));
            if !amount.is_finite() || amount <= 0.0 {
                return invalid("Záloha musí být kladná částka.".into());
            }
            let cap = round_money(agreed / 2.0);
            if amount > cap + 0.005 {
                return invalid(format!("Záloha může být nejvýš polovina ceny výrobku, tedy {}.", ce::format_money(cap, Some("czk"), "cs")));
            }
            (amount, clamp_pct(Some(&json!((amount / agreed * 100.0).round()))))
        }
        None => {
            let pct = clamp_pct(b.get("deposit_percentage").filter(|v| !v.is_null()).or(po.get("deposit_percentage")));
            (round_money(agreed * pct / 100.0), pct)
        }
    };
    // `agreedTotalFor` = cena + to, co zákazník už nesl z pokladny (`checkoutExtrasTotal`).
    let extras = if s(po, "line_item_id").is_none() || po.get("line_total").is_none_or(Value::is_null) {
        0.0
    } else {
        round_money(tn(po.get("original_total")) - tn(po.get("line_total"))).max(0.0)
    };
    let mut ch = Obj::new();
    big(&mut ch, "agreed_total", round_money(agreed + extras));
    ch.insert("deposit_percentage".into(), crate::db::num_json(pct));
    big(&mut ch, "deposit_amount", deposit);
    big(&mut ch, "shipping_total", shipping);
    big(&mut ch, "packaging_total", packaging);
    ch.insert("final_total_confirmed_at".into(), json!(now_iso()));
    let updated = save_po(ctx, po, ch).await?;
    let Some(order) = crate::checkout::graph::order(&ctx.db, order_id, ORDER_FIELDS).await.map_err(ApiError::Other)? else {
        return Ok((Out::Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())), false));
    };
    let po_id = s(&updated, "id").unwrap_or("").to_string();
    let reqs: Vec<Value> = requests_of(ctx, &po_id).await?.into_iter().map(Value::Object).collect();
    let owed = crate::admin::wb::outstanding_for(&Value::Object(updated.clone()), &reqs);
    if owed > 0.005 {
        if let Err(e) = crate::checkout::commission::ensure_balance_collection(ctx, order_id, &order, owed, Some(&po_id)).await {
            tracing::warn!("[zakázka] Kolekci doplatku u {order_id} se po domluvené ceně nepodařilo srovnat: {e}");
        }
    }
    let (c2, oid, upd) = (ctx.clone(), order_id.to_string(), updated.clone());
    let key = format!(
        "agreed-price:{po_id}:{}:{}:{}:{}",
        crate::body::js_string(&crate::db::num_json(agreed)),
        crate::body::js_string(&crate::db::num_json(shipping)),
        crate::body::js_string(&crate::db::num_json(packaging)),
        crate::body::js_string(&crate::db::num_json(deposit))
    );
    // E-mail jde v Meduse před odpovědí (await) — tady také, ať je zápis notifikace hotový.
    let emailed = match agreed_price_email(&c2, &oid, &upd, agreed, shipping, packaging, deposit, pct, owed, &key).await {
        Ok(sent) => sent,
        Err(e) => {
            tracing::warn!("[zakázka] e-mail s domluvenou cenou {oid}: {e}");
            false
        }
    };
    Ok((Out::Ok(Value::Object(updated)), emailed))
}

#[allow(clippy::too_many_arguments)]
async fn agreed_price_email(ctx: &Ctx, order_id: &str, po: &Obj, agreed: f64, shipping: f64, packaging: f64, deposit: f64, pct: f64, total: f64, key: &str) -> anyhow::Result<bool> {
    let Some((o, items, locale)) = captured::email_order(ctx, order_id).await? else { return Ok(false) };
    let currency = s(&o, "currency_code").unwrap_or("czk").to_string();
    let money = |x: f64| ce::format_money(x, Some(&currency), locale);
    let po_id = s(po, "id").unwrap_or("");
    let attachment = match crate::checkout::documents::build_commission_confirmation(ctx, order_id, po_id).await {
        Ok(b) => Some(b.attachment.json()),
        Err(e) => {
            tracing::warn!("[zakázka] Potvrzení zakázky k domluvené ceně u {order_id} se nepodařilo vyrobit: {e} — e-mail jde bez něj.");
            None
        }
    };
    let (title, _) = captured::commission_title_and_image(&items, po, locale);
    let mut data = captured::common(ctx, &o);
    data.insert("contractAttached".into(), json!(attachment.is_some()));
    if let Some(t) = title {
        data.insert("productTitle".into(), json!(t));
    }
    data.insert("agreedPrice".into(), json!(money(agreed)));
    data.insert("depositAmount".into(), json!(money(deposit)));
    data.insert("depositPercentage".into(), json!(format!("{} %", crate::body::js_string(&crate::db::num_json(pct)))));
    data.insert("shippingAmount".into(), if shipping > 0.005 { json!(money(shipping)) } else { Value::Null });
    data.insert("packagingAmount".into(), if packaging > 0.005 { json!(money(packaging)) } else { Value::Null });
    data.insert("totalAmount".into(), json!(money(total)));
    data.insert("balanceAmount".into(), if total - deposit > 0.005 { json!(money(round_money(total - deposit))) } else { Value::Null });
    data.insert("payDepositUrl".into(), json!(crate::checkout::confirmation::balance_payment_url(ctx, order_id, Some(po_id), true)));
    data.insert("payFullUrl".into(), json!(crate::checkout::confirmation::balance_payment_url(ctx, order_id, Some(po_id), false)));
    if let Some(a) = attachment {
        data.insert("__attachments".into(), json!([a]));
    }
    let sent = ce::send_customer_email(ctx, ce::CustomerEmail { template: "commission-price-agreed".into(), to: s(&o, "email").map(str::to_string), key: key.into(), data, order_id: Some(order_id.into()), locale: Some(locale) }).await?;
    Ok(sent)
}

// ── odkaz „Doplatit“ z e-mailu ──────────────────────────────────────────────────

/// `ensureBalancePaymentLink` (`lib/balance-payment.ts`) — tlačítko „Doplatit“ v e-mailu
/// (`/made-to-order/:id/pay-balance`): dluh zakázky (`outstandingFor`), u ceny po domluvě
/// s `deposit` jen zbytek zálohy; živý odkaz na stejnou částku se vrátí znovu, jinak kolekce
/// doplatku (`ensureBalanceCollection`), žádost o platbu (klíč podle částky) a relace ComGate.
/// `None` = není co platit.
pub(crate) async fn ensure_balance_payment_link(ctx: &Ctx, order_id: &str, po: &Obj, deposit_part: bool) -> ApiResult<Option<String>> {
    let po_id = s(po, "id").unwrap_or("").to_string();
    let requests = requests_of(ctx, &po_id).await?;
    let rv: Vec<Value> = requests.iter().cloned().map(Value::Object).collect();
    let full = crate::admin::wb::outstanding_for(&Value::Object(po.clone()), &rv);
    if full <= 0.005 {
        return Ok(None);
    }
    let paid: f64 = requests.iter().filter(|r| s(r, "status") == Some("paid")).map(|r| tn(r.get("amount"))).sum();
    let deposit_left = round_money((tn(po.get("deposit_amount")) - paid).max(0.0));
    let deposit_only = deposit_part && deposit_left > 0.005 && deposit_left < full;
    let outstanding = if deposit_only { deposit_left } else { full };
    if let Some(r) = requests.iter().find(|r| {
        s(r, "type") == Some("balance") && matches!(s(r, "status"), Some("pending" | "sent")) && s(r, "payment_url").is_some() && (tn(r.get("amount")) - outstanding).abs() <= 0.01
    }) {
        return Ok(s(r, "payment_url").map(str::to_string));
    }
    let Some(order) = crate::checkout::graph::order(&ctx.db, order_id, ORDER_FIELDS).await.map_err(ApiError::Other)? else {
        return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
    };
    let collection = crate::checkout::commission::ensure_balance_collection(ctx, order_id, &order, outstanding, Some(&po_id)).await.map_err(ApiError::Other)?;
    let key = format!("{}:{po_id}:{}", if deposit_only { "deposit" } else { "balance" }, crate::body::js_string(&crate::db::num_json(outstanding)));
    let request = match requests.iter().find(|r| s(r, "idempotency_key") == Some(key.as_str())) {
        Some(prev) => {
            let mut ch = Obj::new();
            ch.insert("status".into(), json!("pending"));
            ch.insert("create_state".into(), json!("creating"));
            ch.insert("payment_collection_id".into(), json!(collection));
            ch.insert("provider_error_reason".into(), Value::Null);
            save_request(ctx, s(prev, "id").unwrap_or(""), ch).await?
        }
        None => {
            let id = crate::ids::ulid();
            let mut row = Obj::new();
            row.insert("id".into(), json!(id));
            row.insert("type".into(), json!("balance"));
            row.insert("status".into(), json!("pending"));
            big(&mut row, "amount", outstanding);
            row.insert("currency_code".into(), json!(s(&order, "currency_code").unwrap_or("czk").to_lowercase()));
            row.insert("payment_collection_id".into(), json!(collection));
            row.insert("idempotency_key".into(), json!(key));
            row.insert("create_state".into(), json!("creating"));
            row.insert("production_order_id".into(), json!(po_id));
            let mut tx = ctx.db.begin().await?;
            wdb::insert(&mut tx, "production_payment_request", &row).await?;
            tx.commit().await?;
            crate::db::row_json(&sqlx::query("select * from production_payment_request where id = $1").bind(&id).fetch_one(&ctx.db).await?)
        }
    };
    let rid = s(&request, "id").unwrap_or("").to_string();
    let display = order.get("display_id").filter(|d| crate::admin::merchant_orders::truthy(Some(d))).map(crate::body::js_string);
    let locale = match ce::order_locale_source(ctx, order_id).await {
        Some(src) => ce::email_locale_of(&src),
        None => "cs",
    };
    let label: String = String::from_utf16_lossy(&format!("Obj. {}", display.clone().unwrap_or_else(|| "doplatek".into())).encode_utf16().take(16).collect::<Vec<u16>>());
    let data = json!({
        "method": "ALL",
        "email": order.get("email"),
        "country_code": "CZ",
        "label": label,
        "name": format!("{} objednávky {}", if deposit_only { "Záloha" } else { "Doplatek" }, display.unwrap_or_else(|| order_id.to_string())),
        "lang": locale,
        "production_payment_request_id": rid,
        "url_paid": order_confirmed_path(ctx, order_id, "paid"),
        "url_cancelled": order_confirmed_path(ctx, order_id, "zruseno"),
        "url_pending": order_confirmed_path(ctx, order_id, "ceka"),
    });
    let customer = s(&order, "customer_id").map(str::to_string);
    let result: Result<String, String> = async {
        let session = payment::create_session(ctx, &collection, COMGATE, Some(&data), customer.as_deref()).await.map_err(|e| e.to_string())?;
        let d = session.get("data").cloned().unwrap_or(Value::Null);
        let url = ["redirectUrl", "redirect", "payment_url"]
            .iter()
            .find_map(|k| d.get(*k).and_then(Value::as_str).filter(|u| u.starts_with("https://")).map(str::to_string))
            .ok_or_else(|| "ComGate nevrátil platební odkaz.".to_string())?;
        let mut ch = Obj::new();
        ch.insert("payment_session_id".into(), session.get("id").cloned().unwrap_or(Value::Null));
        ch.insert("payment_url".into(), json!(url));
        ch.insert("provider_transaction_id".into(), d.get("transId").filter(|v| !v.is_null()).or_else(|| d.get("id").filter(|v| !v.is_null())).cloned().unwrap_or(Value::Null));
        ch.insert("create_state".into(), json!("created"));
        ch.insert("status".into(), json!("pending"));
        save_request(ctx, &rid, ch).await.map_err(|e| e.to_string())?;
        Ok(url)
    }
    .await;
    match result {
        Ok(url) => Ok(Some(url)),
        Err(msg) => {
            let mut ch = Obj::new();
            ch.insert("create_state".into(), json!("failed"));
            ch.insert("provider_error_reason".into(), json!(msg));
            let _ = save_request(ctx, &rid, ch).await;
            Err(ApiError::Other(anyhow::anyhow!("Platební odkaz se nepodařilo vytvořit: {msg}")))
        }
    }
}
