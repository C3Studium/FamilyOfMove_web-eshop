//! Založení žádosti — `lib/claims/intake.ts` (`checkClaimRules`, `createClaim`) a routy
//! `POST /store/orders/:id/claims` (token) a `POST /store/return-requests` (číslo + e-mail).
//!
//! Pořadí jako v TS: fotky do úložiště → řádek `return_request` → protokol (PDF do
//! soukromého bucketu, číslo `REK|VRA|ODS-<rok>-<obj>[-n]`) → potvrzení zákazníkovi
//! (`refund-request`, klíč `refund-request:<id>`) → zvonek + e-mail majitelce
//! (`mn:return-req:<id>`), u poškození přepravou ještě urgentní `mn:carrier-damage:<id>`.
//!
//! Auto-zrušení (§ 13.1) Rust nedělá — `should_forward_auto_cancel` ho pozná dřív, než
//! cokoli založí, a celý požadavek předá Meduse (`cancelOrderWorkflow` + subscribery).

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Datelike, Utc};
use serde_json::{json, Map, Value};

use super::{order, protocol, rules::*, BAD_LINK};
use crate::{
    error::{ApiError, ApiResult},
    provoz::{
        customer_email::{customer_name, order_link, send_customer_email, CustomerEmail},
        notify::{notify_merchant, Audience, MerchantNotification},
    },
    store::orders::{access::verify_order_token, claims::order_customer_name},
    AppState,
};

/// Vstup žádosti (`ClaimIntakeInput`).
#[derive(Clone, Debug, Default)]
pub struct Input {
    pub kind: Option<String>,
    pub reason: Option<String>,
    pub requested_resolution: Option<String>,
    /// Volný text (jen záložní routa).
    pub items: Option<String>,
    /// `None` = volající výběr položek nemá (záložní routa).
    pub line_items: Option<Vec<Selection>>,
    pub damage_cause: Option<String>,
    pub photos: Vec<Photo>,
    /// `None` = pole chybí (nehlídá se); `Some(Value::Null|String)` = formulář ho má.
    pub refund_account: Option<Value>,
    pub customer_name: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Photo {
    pub filename: String,
    pub mime_type: String,
    pub data: String,
}

/// `checkClaimRules`.
pub fn check_rules(order: &Value, existing: &[Value], input: &Input, now: DateTime<Utc>) -> Result<(), String> {
    let kind = input.kind.as_deref();
    if matches!(kind, Some("odstoupeni" | "vraceni")) {
        if all_made_to_order(order) {
            return Err(WITHDRAW_BLOCK_MADE_TO_ORDER.into());
        }
        if is_order_cancelled(order) {
            return Err(WITHDRAW_BLOCK_CANCELLED.into());
        }
        if let Some(d) = withdrawal_timing(order).deadline.filter(|d| now > *d) {
            return Err(withdraw_block_deadline(d));
        }
    }
    if kind == Some("reklamace") {
        if input.reason.as_deref().unwrap_or("").trim().is_empty() {
            return Err("U reklamace prosím popište vadu — co je špatně a kdy jste si toho všimli.".into());
        }
        if !matches!(input.requested_resolution.as_deref(), Some("replace" | "refund")) {
            return Err("U reklamace prosím uveďte, co požadujete — výměnu, nebo vrácení peněz (§ 19 zákona o ochraně spotřebitele).".into());
        }
    }
    if kind == Some("odstoupeni") {
        resolve_withdrawal_items(order, input.line_items.as_deref()).map_err(String::from)?;
    } else {
        resolve_claim_line_items(order, kind, input.line_items.as_deref()).map_err(String::from)?;
    }
    if let Some(raw) = &input.refund_account {
        match parse_refund_account(Some(raw)) {
            Some(Err(m)) => return Err(m.into()),
            None if refund_account_needed(order) && refund_account_required_for(kind, input.requested_resolution.as_deref()) => {
                return Err(REFUND_ACCOUNT_REQUIRED.into());
            }
            _ => {}
        }
    }
    if input.damage_cause.as_deref() == Some("damaged") && input.photos.is_empty() {
        return Err(photos_required_message(input.damage_cause.as_deref()).into());
    }
    if kind == Some("odstoupeni") {
        if existing.iter().any(blocks_withdrawal) {
            return Err(WITHDRAW_BLOCK_OPEN_WITHDRAWAL.into());
        }
    } else if existing.iter().any(blocks_new_claim) {
        return Err(WITHDRAW_BLOCK_OPEN_REQUEST.into());
    }
    Ok(())
}

/// Zruší by žádost objednávku rovnou (`shouldAutoCancel`)? Pak ji vyřídí Medusa.
pub async fn auto_cancels(db: &sqlx::PgPool, order: &Value, kind: Option<&str>) -> ApiResult<bool> {
    if !matches!(kind, Some("odstoupeni" | "vraceni")) {
        return Ok(false);
    }
    let order_id = s(order, "id").unwrap_or_default();
    let production: bool = sqlx::query_scalar("select exists(select 1 from production_order where order_id = $1 and deleted_at is null)")
        .bind(order_id)
        .fetch_one(db)
        .await?;
    let commission = production || order.get("items").and_then(Value::as_array).is_some_and(|a| a.iter().any(|i| is_mto_item(Some(i))));
    Ok(captured_total(order) <= MONEY_EPSILON && !goods_shipped(order) && !commission)
}

/// `customerName(order)` (oslovení, když jméno chybí).
fn salutation(order: &Value) -> String {
    let pair = |k: &str| {
        let src = order.get(k);
        (
            src.and_then(|s| s.get("first_name")).and_then(Value::as_str).map(String::from),
            src.and_then(|s| s.get("last_name")).and_then(Value::as_str).map(String::from),
        )
    };
    customer_name(&[pair("customer"), pair("shipping_address"), pair("billing_address")])
}

fn display_of(order: &Value) -> String {
    match order.get("display_id") {
        None | Some(Value::Null) => String::new(),
        Some(v) => crate::body::js_string(v),
    }
}

/// `nextProtocolSequence` + `protocolNumberFor` (rok procesu = UTC).
pub fn protocol_number(kind: Option<&str>, display: &str, now: DateTime<Utc>, existing: &[Value]) -> String {
    let year = now.year();
    let same_year = existing.iter().filter(|r| to_date(r.get("created_at")).is_some_and(|c| c.year() == year)).count();
    let seq = same_year + 1;
    let prefix = match kind {
        Some("odstoupeni") => "ODS",
        Some("vraceni") => "VRA",
        Some("zruseni_zakazky") => "ZAK",
        _ => "REK",
    };
    let suffix = if seq > 1 { format!("-{seq}") } else { String::new() };
    format!("{prefix}-{year}-{display}{suffix}")
}

const MAX_PHOTO_BYTES: usize = 6 * 1024 * 1024;

/// `uploadReturnPhotos` — chybné fotky přeskočí, chyba úložiště = žádné fotky.
pub async fn upload_photos(http: &reqwest::Client, photos: &[Photo]) -> Vec<String> {
    use base64::Engine;
    let mut prepared = Vec::new();
    for p in photos.iter().take(6) {
        if !matches!(p.mime_type.to_lowercase().as_str(), "image/jpeg" | "image/png" | "image/webp" | "image/heic") {
            continue;
        }
        let payload = match (p.data.starts_with("data:"), p.data.find(',')) {
            (true, Some(i)) => &p.data[i + 1..],
            _ => p.data.as_str(),
        };
        let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(cleaned.trim_end_matches('='))
            .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned.trim_end_matches('=')))
            .unwrap_or_default();
        if bytes.is_empty() || bytes.len() > MAX_PHOTO_BYTES {
            continue;
        }
        prepared.push((crate::store::orders::upload::safe_name(&p.filename, "reklamace-foto"), p.mime_type.clone(), bytes));
    }
    let mut urls = Vec::new();
    for (name, mime, bytes) in prepared {
        match crate::store::orders::upload::create_file(http, &name, &mime, bytes, true).await {
            Ok(u) => urls.push(u),
            Err(_) => return vec![],
        }
    }
    urls
}

pub struct Created {
    pub id: String,
    pub submitted_at: DateTime<Utc>,
    pub confirmation: Value,
}

/// Jazyk e-mailu objednávky + překlad názvů (`loadClaimEmailContext`).
async fn email_locale(ctx: &crate::provoz::Ctx, order_id: &str) -> &'static str {
    match crate::provoz::customer_email::order_locale_source(ctx, order_id).await {
        Some(src) => crate::provoz::customer_email::email_locale_of(&src),
        None => "cs",
    }
}

/// `claimLinesText(items, locale)` — česky `lineItemsText`, anglicky s přeloženými názvy.
fn claim_lines_text(items: &[Value], locale: &str, order: &Value) -> Option<String> {
    let v = json!(items);
    if locale != "en" {
        return line_items_text(Some(&v));
    }
    let list = claim_line_items_of(Some(&v));
    if list.is_empty() {
        return None;
    }
    let src = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let re = regex::Regex::new(r"(?i)^(standardní|výchozí|default(\s+variant)?)$").expect("regex");
    Some(
        list.iter()
            .map(|it| {
                let czech = s(it, "title").unwrap_or_default().to_string();
                let title = src
                    .iter()
                    .find(|i| i.get("id") == it.get("line_item_id"))
                    .map(|i| {
                        let t = crate::provoz::customer_email::localized_line_title(i, "en");
                        let original = i.get("product_title").or(i.get("title")).and_then(Value::as_str).unwrap_or("").trim().to_string();
                        if !t.is_empty() && t != original { t } else { czech.clone() }
                    })
                    .unwrap_or(czech);
                let mut parts = vec![title];
                if let Some(vt) = s(it, "variant_title").filter(|v| !re.is_match(v.trim())) {
                    parts.push(vt.to_string());
                }
                parts.push(format!("{} pcs", crate::body::js_string(&it["quantity"])));
                parts.push(money_min0(crate::provoz::customer_email::to_number(it.get("total")), s(it, "currency_code").unwrap_or("czk"), "en"));
                parts.into_iter().filter(|p| !p.trim().is_empty()).collect::<Vec<_>>().join(" · ")
            })
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

fn resolution_text(v: Option<&str>, locale: &str) -> String {
    if locale != "en" {
        return resolution_label(v).into();
    }
    match v {
        Some("repair") => "repair",
        Some("replace") => "replacement with a new piece",
        Some("discount") => "a reasonable price reduction",
        Some("refund") => "refund of the purchase price",
        _ => "",
    }
    .into()
}

fn intake_subject(kind: Option<&str>, locale: &str) -> String {
    let en = locale == "en";
    match kind {
        Some("reklamace") => if en { "We've received your complaint" } else { "Reklamaci jsme přijali" },
        Some("vraceni") => if en { "We've received your request to return goods" } else { "Žádost o vrácení zboží jsme přijali" },
        Some("odstoupeni") => if en { "I confirm receipt of your withdrawal from the contract" } else { "Potvrzuji přijetí vašeho odstoupení od smlouvy" },
        _ => if en { "We've received your request" } else { "Vaši žádost jsme přijali" },
    }
    .into()
}

fn intake_deadline_text(kind: Option<&str>, resolve_by: Option<DateTime<Utc>>, locale: &str) -> String {
    let en = locale == "en";
    let withdrawal = matches!(kind, Some("odstoupeni" | "vraceni"));
    if let Some(r) = resolve_by {
        let date = claim_date(Some(r), locale);
        if kind == Some("reklamace") {
            return if en {
                format!("by {date} at the latest (30 days from the date the complaint was made)")
            } else {
                format!("nejpozději do {date} (30 dnů od uplatnění reklamace)")
            };
        }
        if withdrawal {
            return if en { format!("by {date} at the latest (14 days from your withdrawal)") } else { format!("nejpozději do {date} (14 dnů od odstoupení)") };
        }
    }
    if !en {
        return deadline_text_for(kind).into();
    }
    if kind == Some("reklamace") { "within 30 days from the date the complaint was made" } else { "within 14 days" }.into()
}

/// `carrierDamageDescription`.
fn carrier_damage_description(parcel: Option<&str>, items_text: Option<&str>, photos: &[String], reason: &str) -> String {
    let mut lines: Vec<String> = vec![
        match parcel {
            Some(p) => format!("Číslo zásilky: {p}"),
            None => "Číslo zásilky se nepodařilo dohledat (objednávka nemá podací číslo ČP) — najděte ho prosím v podacím archu.".into(),
        },
        "Reklamaci poškozené zásilky podává u České pošty PŘÍJEMCE — náhradu pošta vyplácí adresátovi, takže ji za zákazníka uplatnit nemůžete. V e-mailu má pokyn nahlásit poškozený obal na kterékoli poště; ověřte prosím, že to udělal, a pomozte mu s podacím číslem.".into(),
        CP_DAMAGE_REPORT_DEADLINE_TEXT.into(),
        "Na reklamaci u nás to nic nemění: za vadu při převzetí odpovídáte vy (§ 2161 OZ) a reklamační řád, čl. 5 to potvrzuje — odmítnout ji kvůli zmeškané lhůtě pošty nejde.".into(),
        format!("Postup ČP: {CP_CLAIM_INFO_URL}"),
        "Formulář ke stažení pošta pro tyhle zásilky nevydává — reklamace se podává u přepážky nebo elektronicky (PDF na webu ČP platí jen pro zásilky nad 30 kg).".into(),
        format!("Zákazník popisuje: {reason}"),
    ];
    if let Some(t) = items_text {
        lines.push(format!("Poškozené zboží:\n{t}"));
    }
    lines.push(if photos.is_empty() {
        "Zákazník fotky nepřiložil (nebo se je nepodařilo uložit) — pro ČP si je případně vyžádejte e-mailem.".into()
    } else {
        format!("Fotky od zákazníka ({}):\n{}", photos.len(), photos.join("\n"))
    });
    lines.push("Pro zákazníka jde dál o běžnou reklamaci — schválit, vyměnit nebo vrátit cenu položek.".into());
    lines.join("\n")
}

/// `parcelCodeOf`.
fn parcel_code_of(order: &Value) -> Option<String> {
    let st = |v: Option<&Value>| v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    if let Some(m) = st(order.get("metadata").and_then(|m| m.get("cp_label_tracking"))) {
        return Some(m);
    }
    for f in order.get("fulfillments").and_then(Value::as_array).into_iter().flatten() {
        if truthy(f.get("canceled_at")) {
            continue;
        }
        if let Some(c) = st(f.get("data").and_then(|d| d.get("parcel_code"))) {
            return Some(c);
        }
        for l in f.get("labels").and_then(Value::as_array).into_iter().flatten() {
            if let Some(t) = st(l.get("tracking_number")) {
                return Some(t);
            }
        }
    }
    None
}

/// `createClaim` (bez auto-zrušení — to předá volající Meduse).
pub async fn create(state: &AppState, order: &Value, input: &Input, existing: &[Value]) -> ApiResult<Created> {
    let ctx = crate::checkout::ctx(&state.db);
    let kind = input.kind.as_deref().filter(|k| is_claim_kind(Some(k)));
    let withdrawal_kind = matches!(kind, Some("odstoupeni" | "vraceni"));
    let now = Utc::now();
    let order_id = s(order, "id").unwrap_or_default().to_string();
    let display = display_of(order);
    let currency = currency_of(order);
    let _ = &currency;

    let photo_urls = if input.photos.is_empty() { vec![] } else { upload_photos(&ctx.http, &input.photos).await };
    let legacy_items = input.items.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(String::from);

    let withdrawal = if kind == Some("odstoupeni") { resolve_withdrawal_items(order, input.line_items.as_deref()).ok() } else { None };
    let withdrawn: Vec<Value> = withdrawal.as_ref().map(|w| w.line_items.clone()).unwrap_or_default();
    let excluded: Vec<Value> = withdrawal.as_ref().map(|w| w.excluded.clone()).unwrap_or_default();
    let whole = withdrawal.as_ref().is_some_and(|w| w.whole);
    let line_items: Option<Vec<Value>> = if kind == Some("odstoupeni") {
        (!withdrawn.is_empty() && !whole).then(|| withdrawn.clone())
    } else {
        resolve_claim_line_items(order, kind, input.line_items.as_deref()).ok().flatten().filter(|l| !l.is_empty())
    };
    let damage = input.damage_cause.as_deref().filter(|d| is_damage_cause(Some(d)));
    let items_text = (if kind == Some("odstoupeni") { line_items_text(Some(&json!(withdrawn))) } else { line_items_text(line_items.as_ref().map(|l| json!(l)).as_ref()) })
        .or_else(|| legacy_items.clone());
    let excluded_text = line_items_text(Some(&json!(excluded)));
    let refund_account = stored_refund_account(input.refund_account.as_ref());
    let customer_reason = input.reason.as_deref().map(str::trim).filter(|r| !r.is_empty()).map(String::from);
    let form_name: Option<String> = input
        .customer_name
        .as_deref()
        .map(|n| n.trim().chars().take(200).collect::<String>())
        .filter(|n| !n.is_empty());
    let real_name = order_customer_name(order).filter(|n| n != "Vážený zákazníku");
    let real_name = {
        // `realCustomerName` = `customerName` bez oslovení.
        let n = salutation(order);
        if n == "Vážený zákazníku" { None } else { Some(n) }
    }
    .or(real_name);

    let timing = if withdrawal_kind { Some(withdrawal_timing(order)) } else { None };
    let takeover_at = match &timing {
        Some(t) => t.takeover_at,
        None if is_claim_kind(kind) => withdrawal_timing(order).takeover_at,
        None => None,
    };
    let resolve_by = resolve_by_for(kind, now);
    let reason = claim_reason_for(kind, input.reason.as_deref());
    let requested = if kind == Some("reklamace") { input.requested_resolution.clone() } else { None };

    let id = crate::ids::ulid();
    sqlx::query(
        r#"insert into return_request (id, order_id, order_display_id, email, customer_name, kind, resolve_by, submitted_at, channel,
                reason, requested_resolution, withdrawal_deadline, takeover_at, items, line_items, damage_cause, refund_account, photos, status)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 'online', $9, $10, $11, $12, $13, $14, $15, $16, $17, 'pending')"#,
    )
    .bind(&id)
    .bind(&order_id)
    .bind(&display)
    .bind(s(order, "email").unwrap_or(""))
    .bind(form_name.clone().or(real_name.clone()))
    .bind(kind)
    .bind(resolve_by)
    .bind(now)
    .bind(&reason)
    .bind(&requested)
    .bind(timing.as_ref().and_then(|t| t.deadline))
    .bind(takeover_at)
    .bind(legacy_items.as_ref().map(|t| json!(t)))
    .bind(line_items.as_ref().map(|l| json!(l)))
    .bind(damage)
    .bind(&refund_account)
    .bind((!photo_urls.is_empty()).then(|| json!(photo_urls)))
    .execute(&state.db)
    .await?;

    let number = protocol_number(kind, &display, now, existing);
    let locale = email_locale(&ctx, &order_id).await;
    let protocol_items = if locale == "cs" {
        items_text.clone()
    } else {
        (if kind == Some("odstoupeni") { claim_lines_text(&withdrawn, locale, order) } else { claim_lines_text(line_items.as_deref().unwrap_or(&[]), locale, order) })
            .or_else(|| items_text.clone())
    };
    let protocol_url = protocol::build_and_store(
        &ctx,
        &protocol::Data {
            locale,
            number: number.clone(),
            kind: kind.map(String::from),
            order_display_id: display.clone(),
            customer_name: form_name.clone().or(real_name.clone()),
            email: s(order, "email").unwrap_or("").to_string(),
            created_at: now,
            reason: reason.clone(),
            items: protocol_items,
            damage_cause: claim_damage_sentence(damage, locale),
            requested_resolution: if kind == Some("reklamace") { Some(resolution_text(input.requested_resolution.as_deref(), locale)) } else { None },
            resolution: None,
            refunds: vec![],
            confirmation: false,
        },
    )
    .await;
    let _ = sqlx::query("update return_request set protocol_url = $2, protocol_number = $3, updated_at = now() where id = $1")
        .bind(&id)
        .bind(&protocol_url)
        .bind(&number)
        .execute(&state.db)
        .await;

    let (addr, _) = if withdrawal_kind { super::return_settings(&state.db).await } else { (None, None) };
    let return_address = withdrawal_kind.then(|| withdrawal_return_address(addr.as_deref()));
    let shipped = goods_shipped(order);
    let submitted_text = prague_datetime(Some(now));
    let refund_kind = refund_method_kind(order);
    let refund_text = (withdrawal_kind || (kind == Some("reklamace") && input.requested_resolution.as_deref() == Some("refund")))
        .then(|| refund_method_text(refund_kind, refund_account.as_deref(), "cs"));
    let takeover_cs = timing.as_ref().map(|t| takeover_text(t, "cs"));
    let deadline_cs = match resolve_by {
        Some(r) if kind == Some("reklamace") => format!("nejpozději do {} (30 dnů od uplatnění reklamace)", prague_date(Some(r))),
        Some(r) if withdrawal_kind => format!("nejpozději do {} (14 dnů od odstoupení)", prague_date(Some(r))),
        _ => deadline_text_for(kind).into(),
    };
    let claims_url = {
        let base = crate::provoz::customer_email::storefront_base(&ctx);
        (!base.is_empty()).then(|| format!("{base}/order/{order_id}/claims?token={}", crate::store::orders::access::sign_order_token(&state.cfg, &order_id)))
    };

    let czech = locale == "cs";
    let email_items = if czech {
        items_text.clone()
    } else {
        (if kind == Some("odstoupeni") { claim_lines_text(&withdrawn, locale, order) } else { claim_lines_text(line_items.as_deref().unwrap_or(&[]), locale, order) })
            .or_else(|| legacy_items.clone())
    };
    let email_excluded = if czech { excluded_text.clone() } else { claim_lines_text(&excluded, locale, order) };
    let email_refund = refund_text.as_ref().map(|_| refund_method_text(refund_kind, refund_account.as_deref(), locale));
    let email_takeover = timing.as_ref().map(|t| takeover_text(t, locale));

    let mut data = Map::new();
    data.insert("subject".into(), json!(intake_subject(kind, locale)));
    if !czech {
        data.insert("locale".into(), json!(locale));
    }
    data.insert("customerName".into(), json!(salutation(order)));
    data.insert("orderNumber".into(), json!(format!("#{display}").trim().to_string()));
    data.insert("orderLink".into(), json!(order_link(&ctx, &order_id)));
    data.insert("kind".into(), kind.map(Value::from).unwrap_or(Value::Null));
    data.insert("submittedAt".into(), json!(if czech { submitted_text.clone() } else { claim_datetime(Some(now), locale) }));
    data.insert("submittedChannel".into(), json!(if czech { CHANNEL_LABEL } else { "online via the shop's website" }));
    if kind == Some("reklamace") {
        data.insert("refundReason".into(), json!(reason));
    } else if let Some(r) = &customer_reason {
        data.insert("refundReason".into(), json!(r));
    } else if kind.is_none() {
        data.insert("refundReason".into(), json!(reason));
    }
    if kind == Some("reklamace") {
        if let Some(r) = input.requested_resolution.as_deref() {
            data.insert("requestedResolution".into(), json!(resolution_text(Some(r), locale)));
        }
    }
    if let Some(t) = &email_items {
        data.insert("items".into(), json!(t));
    }
    if let Some(t) = &email_excluded {
        data.insert("excludedItems".into(), json!(t));
    }
    if kind == Some("odstoupeni") {
        data.insert("wholeOrder".into(), json!(whole));
    }
    if withdrawal_kind {
        data.insert("orderDate".into(), json!(claim_date(to_date(order.get("created_at")), locale)));
        data.insert("goodsShipped".into(), json!(shipped));
        data.insert("nothingToRefund".into(), json!(refund_kind == "none"));
        if let Some(t) = &email_takeover {
            data.insert("takeoverText".into(), json!(t));
        }
        if let Some(a) = &return_address {
            data.insert("returnAddress".into(), json!(a));
        }
    }
    if let Some(t) = &email_refund {
        data.insert("refundMethodText".into(), json!(t));
    }
    match damage {
        Some("carrier") => {
            data.insert("carrierDamage".into(), json!(true));
        }
        Some("damaged") => {
            data.insert("damagedItem".into(), json!(true));
        }
        _ => {}
    }
    data.insert("deadlineText".into(), json!(if czech { deadline_cs.clone() } else { intake_deadline_text(kind, resolve_by, locale) }));
    if let Some(u) = &claims_url {
        data.insert("claimsUrl".into(), json!(u));
    }
    if let Some(u) = &protocol_url {
        data.insert("protocolUrl".into(), json!(u));
    }

    let confirmation = json!({
        "id": id,
        "kind": kind,
        "submitted_at": crate::db::iso(now),
        "submitted_at_text": submitted_text,
        "channel": "online",
        "channel_text": CHANNEL_LABEL,
        "order_display_id": display,
        "order_date_text": prague_date(to_date(order.get("created_at"))),
        "customer_name": form_name.clone().or(real_name.clone()),
        "email": order.get("email").cloned().unwrap_or(Value::Null),
        "takeover_text": takeover_cs,
        "items": if kind == Some("odstoupeni") { json!(withdrawn) } else { json!(line_items.clone().unwrap_or_default()) },
        "excluded_items": excluded,
        "whole_order": whole,
        "reason": customer_reason,
        "refund_method_text": refund_text,
        "return_address": return_address,
        "goods_shipped": shipped,
        "nothing_to_refund": refund_kind == "none",
        "auto_cancelled": false,
    });

    send_customer_email(
        &ctx,
        CustomerEmail {
            template: "refund-request".into(),
            to: s(order, "email").map(String::from),
            key: format!("refund-request:{id}"),
            data,
            order_id: Some(order_id.clone()),
            locale: Some(locale),
        },
    )
    .await
    .map_err(ApiError::Other)?;

    let photos_line = (!photo_urls.is_empty()).then(|| format!("{} {} vady", photo_urls.len(), if photo_urls.len() == 1 { "fotka" } else { "fotky" }));
    let mut first: Vec<String> = vec![format!("Odesláno {submitted_text} ({CHANNEL_LABEL})"), format!("Důvod: {reason}")];
    if kind == Some("reklamace") {
        if let Some(r) = input.requested_resolution.as_deref() {
            first.push(format!("Požaduje: {}", resolution_label(Some(r))));
        }
    }
    if kind == Some("odstoupeni") {
        first.push(if whole { "Od celé smlouvy" } else { "Jen od vybraného zboží" }.into());
    }
    if let Some(l) = damage_cause_label(damage) {
        first.push(l.into());
    }
    if let Some(p) = &photos_line {
        first.push(p.clone());
    }
    if let Some(a) = &refund_account {
        first.push(format!("Účet pro vrácení: {a}"));
    }
    let mut desc = vec![first.join(" · ")];
    if let Some(t) = &items_text {
        let head = match kind {
            Some("vraceni") => "Vracené zboží",
            Some("odstoupeni") => "Odstupuje od",
            _ => "Zboží",
        };
        desc.push(format!("{head}:\n{t}"));
    }
    if let Some(t) = &excluded_text {
        desc.push(format!("Vyjmuto z odstoupení (zakázka, § 1837 písm. d):\n{t}"));
    }
    notify_merchant(
        &ctx,
        &MerchantNotification {
            key: format!("mn:return-req:{id}"),
            title: format!("{} k objednávce #{display}", crate::store::orders::writes::kind_label(kind)),
            description: Some(desc.join("\n")),
            audience: Some(Audience::Owner),
            urgent: false,
            email: true,
            resource: Some((order_id.clone(), "order".into())),
            ..Default::default()
        },
    )
    .await
    .map_err(ApiError::Other)?;

    if damage == Some("carrier") {
        let _ = notify_merchant(
            &ctx,
            &MerchantNotification {
                key: format!("mn:carrier-damage:{id}"),
                title: format!("Zásilka #{display} dorazila poškozená — uplatněte škodu u České pošty"),
                description: Some(carrier_damage_description(parcel_code_of(order).as_deref(), items_text.as_deref(), &photo_urls, &reason)),
                audience: Some(Audience::Owner),
                urgent: true,
                email: true,
                resource: Some((order_id.clone(), "order".into())),
                ..Default::default()
            },
        )
        .await;
    }
    Ok(Created { id, submitted_at: now, confirmation })
}

/// `claimDamageSentence(cause, locale)`.
fn claim_damage_sentence(cause: Option<&str>, locale: &str) -> Option<String> {
    if locale != "en" {
        return damage_cause_sentence(cause).map(String::from);
    }
    match cause {
        Some("carrier") => Some("Damaged in transit — the parcel arrived damaged. The seller is responsible for the damage and deals with the carrier herself.".into()),
        Some("damaged") => Some("Damaged piece — visible damage to the goods (photos attached to the request).".into()),
        _ => None,
    }
}

// ── POST /store/orders/:id/claims ──────────────────────────────────────────────

const SCHEMA_MESSAGE: &str = "Vyplňte prosím druh žádosti. U reklamace i popis vady a to, co požadujete.";

fn str_field<'a>(o: &'a Map<String, Value>, k: &str) -> Result<Option<&'a str>, ()> {
    match o.get(k) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        _ => Err(()),
    }
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Fotky ze schématu (`filename` 1–255, `mime_type` a `data` neprázdné, nejvýš 6).
pub fn parse_photos(v: Option<&Value>) -> Result<Vec<Photo>, ()> {
    match v {
        None => Ok(vec![]),
        Some(Value::Array(a)) if a.len() <= 6 => a
            .iter()
            .map(|p| {
                let f = p.get("filename").and_then(Value::as_str).ok_or(())?;
                let m = p.get("mime_type").and_then(Value::as_str).ok_or(())?;
                let d = p.get("data").and_then(Value::as_str).ok_or(())?;
                if f.is_empty() || utf16_len(f) > 255 || m.is_empty() || d.is_empty() {
                    return Err(());
                }
                Ok(Photo { filename: f.into(), mime_type: m.into(), data: d.into() })
            })
            .collect(),
        _ => Err(()),
    }
}

/// `PostSchema` tokenové routy.
fn parse_claim_body(body: &Value) -> Result<(String, Input), ()> {
    let o = body.as_object().ok_or(())?;
    let token = str_field(o, "token")?.filter(|t| !t.is_empty()).ok_or(())?.to_string();
    let kind = str_field(o, "kind")?.ok_or(())?;
    if !is_claim_kind(Some(kind)) {
        return Err(());
    }
    let reason = str_field(o, "reason")?.map(|r| r.trim().to_string());
    if reason.as_ref().is_some_and(|r| utf16_len(r) > 2000) {
        return Err(());
    }
    let requested = str_field(o, "requested_resolution")?;
    if requested.is_some_and(|r| !matches!(r, "repair" | "replace" | "refund")) {
        return Err(());
    }
    let items = match o.get("items") {
        None => None,
        Some(Value::Array(a)) if a.len() <= 200 => Some(
            a.iter()
                .map(|e| {
                    let id = e.get("id").and_then(Value::as_str).filter(|i| !i.is_empty() && utf16_len(i) <= 120).ok_or(())?;
                    let q = e.get("quantity").and_then(super::coerce_number).ok_or(())?;
                    if q.fract() != 0.0 || !(1.0..=10_000.0).contains(&q) {
                        return Err(());
                    }
                    Ok(Selection { id: id.into(), quantity: q })
                })
                .collect::<Result<Vec<_>, ()>>()?,
        ),
        _ => return Err(()),
    };
    let damage = match o.get("damage_cause") {
        None | Some(Value::Null) => None,
        Some(Value::String(d)) if is_damage_cause(Some(d)) => Some(d.clone()),
        _ => return Err(()),
    };
    let photos = parse_photos(o.get("photos"))?;
    let refund_account = match o.get("refund_account") {
        None => None,
        Some(Value::Null) => Some(Value::Null),
        Some(Value::String(a)) if utf16_len(a) <= 80 => Some(json!(a)),
        _ => return Err(()),
    };
    let customer_name = str_field(o, "customer_name")?.map(|n| n.trim().to_string());
    if customer_name.as_ref().is_some_and(|n| utf16_len(n) > 200) {
        return Err(());
    }
    Ok((
        token,
        Input {
            kind: Some(kind.into()),
            reason: Some(reason.unwrap_or_default()),
            requested_resolution: requested.map(String::from),
            items: None,
            line_items: Some(items.unwrap_or_default()),
            damage_cause: damage,
            photos,
            refund_account: Some(refund_account.unwrap_or(Value::Null)).filter(|_| o.contains_key("refund_account")),
            customer_name,
        },
    ))
}

pub async fn post_claim(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> ApiResult<Response> {
    let (parts, body) = req.into_parts();
    let bytes: Bytes = axum::body::to_bytes(body, 16 * 1024 * 1024).await.unwrap_or_default();
    let json_body = crate::body::parse(&bytes)?;
    let (token, input) = parse_claim_body(&json_body).map_err(|_| ApiError::Invalid(SCHEMA_MESSAGE.into()))?;
    if !verify_order_token(&state.cfg, &order_id, Some(&token)) {
        return Err(ApiError::Unauthorized(BAD_LINK.into()));
    }
    let order = order::load(&state.db, &order_id).await?.ok_or_else(|| ApiError::NotFound("Objednávka nebyla nalezena.".into()))?;
    let existing = order::list_claims(&state.db, &order_id).await?;
    check_rules(&order, &existing, &input, Utc::now()).map_err(ApiError::NotAllowed)?;
    if auto_cancels(&state.db, &order, input.kind.as_deref()).await? {
        return Ok(crate::proxy::forward_parts(&state, parts.method, parts.uri, parts.headers, bytes).await);
    }
    let created = create(&state, &order, &input, &existing).await?;
    Ok(Json(json!({
        "received": true,
        "id": created.id,
        "submitted_at": crate::db::iso(created.submitted_at),
        "confirmation": created.confirmation,
    }))
    .into_response())
}

// ── POST /store/return-requests ────────────────────────────────────────────────

pub async fn return_request(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Response> {
    let (parts, body) = req.into_parts();
    let bytes: Bytes = axum::body::to_bytes(body, 16 * 1024 * 1024).await.unwrap_or_default();
    let body = crate::body::parse(&bytes)?;
    let generic = || Json(json!({ "received": true })).into_response();
    let invalid = || ApiError::Invalid("Vyplňte prosím číslo objednávky, e-mail a důvod vrácení.".into());
    let o = body.as_object().ok_or_else(invalid)?;
    let display = str_field(o, "order_display_id").map_err(|_| invalid())?.map(str::trim).filter(|d| !d.is_empty()).ok_or_else(invalid)?.to_string();
    let email = str_field(o, "email").map_err(|_| invalid())?.map(str::trim).filter(|e| crate::body::is_email(e)).ok_or_else(invalid)?.to_string();
    let kind = str_field(o, "kind").map_err(|_| invalid())?;
    if kind.is_some_and(|k| !is_claim_kind(Some(k))) {
        return Err(invalid());
    }
    let requested = str_field(o, "requested_resolution").map_err(|_| invalid())?;
    if requested.is_some_and(|r| !matches!(r, "replace" | "refund")) {
        return Err(invalid());
    }
    let reason = str_field(o, "reason").map_err(|_| invalid())?.map(str::trim).unwrap_or("").to_string();
    if reason.is_empty() || utf16_len(&reason) > 2000 {
        return Err(invalid());
    }
    let items = str_field(o, "items").map_err(|_| invalid())?.map(|i| i.trim().to_string());
    if items.as_ref().is_some_and(|i| utf16_len(i) > 2000) {
        return Err(invalid());
    }
    let photos = parse_photos(o.get("photos")).map_err(|_| invalid())?;

    let digits = display.trim_start_matches('#').trim();
    let Ok(n) = digits.parse::<i64>() else { return Ok(generic()) };
    if n <= 0 || digits.contains(['.', 'e', 'E', '+', '-']) {
        return Ok(generic());
    }
    let id: Option<String> = sqlx::query_scalar(r#"select id from "order" where display_id = $1 and deleted_at is null and is_draft_order = false limit 1"#)
        .bind(n as i32)
        .fetch_optional(&state.db)
        .await?;
    let Some(id) = id else { return Ok(generic()) };
    let Some(order) = order::load(&state.db, &id).await? else { return Ok(generic()) };
    if !s(&order, "email").is_some_and(|e| e.trim().to_lowercase() == email.to_lowercase()) {
        return Ok(generic());
    }
    let existing = order::list_claims(&state.db, &id).await?;
    let input = Input {
        kind: kind.map(String::from),
        reason: Some(reason),
        requested_resolution: requested.map(String::from),
        items,
        line_items: None,
        damage_cause: None,
        photos,
        refund_account: None,
        customer_name: None,
    };
    if check_rules(&order, &existing, &input, Utc::now()).is_err() {
        return Ok(generic());
    }
    if auto_cancels(&state.db, &order, input.kind.as_deref()).await? {
        return Ok(crate::proxy::forward_parts(&state, parts.method, parts.uri, parts.headers, bytes).await);
    }
    create(&state, &order, &input, &existing).await?;
    Ok(generic())
}
