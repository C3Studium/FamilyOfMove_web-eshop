//! Dárkové poukazy kolem objednávky a platby (`lib/gift-voucher-orders.ts`,
//! `lib/gift-voucher-promotion.ts`, `lib/gift-voucher-emails.ts`, `lib/gift-voucher-pdf.ts`,
//! subscriber `gift-voucher-payment`).
//!
//! - **Koupě poukazu v košíku** (`syncPurchasedVouchers`): za každý kus výrobku-poukazu
//!   vznikne řádek v Poukazech s vlastním kódem (`order_line_item_id = <řádek>#<n>`);
//!   zaplacená objednávka → poukaz zaplacený, slevový kód = zůstatek, elektronický
//!   odejde e-mailem s PDF (shrnutí + list k tisku).
//! - **Poukaz jako slevový kód** (`syncVoucherPromotion`): akce s kódem poukazu, pevná
//!   částka = zůstatek, kampaň `gift-voucher-<kód>` do konce platnosti.
//! - **Platba za poukaz** (`gift-voucher-payment` na `payment.captured`): relace na
//!   poukazu → zaplaceno, kód, e-mail, zpráva majitelce; jinak poukazy zaplacené objednávky.
//!
//! PDF kreslí storefront (`document: "gift-voucher" | "gift-voucher-print"`, kopie
//! `gift-voucher-pdf.ts`) — stejný vstup dá stejné bajty, otisk je v klíči úložiště
//! (`gift-vouchers/<id>/poukaz-<sha8>.pdf`), takže tentýž poukaz má stálou adresu.

use chrono::{DateTime, Datelike, Duration, TimeZone, Utc};
use serde_json::{json, Map, Value};

use super::legal::{self, Attachment};
use crate::{
    db::row_json,
    provoz::{
        customer_email::{self, CustomerEmail},
        notify::{self, Audience, MerchantNotification},
        Ctx,
    },
    store::private_files,
};

type Obj = Map<String, Value>;

const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRTUVWXYZ2346789";
pub const CAMPAIGN_PREFIX: &str = "gift-voucher-";

// ── formáty ─────────────────────────────────────────────────────────────────────

/// `generateVoucherCode` — 8 znaků bez zaměnitelných (rovnoměrně, bez zkreslení modulo).
pub fn generate_code() -> String {
    let limit = 256 - (256 % ALPHABET.len());
    let mut out = String::new();
    while out.len() < 8 {
        for b in crate::ids::random_bytes::<16>() {
            if (b as usize) < limit && out.len() < 8 {
                out.push(ALPHABET[b as usize % ALPHABET.len()] as char);
            }
        }
    }
    out
}

/// `formatVoucherCode` — „7HQ4 M2XP“.
pub fn format_code(code: &str) -> String {
    if code.chars().count() == 8 { format!("{} {}", &code[..4], &code[4..]) } else { code.to_string() }
}

/// `formatVoucherCzk(amount, locale)` — česky „1 500 Kč“, jinak `Intl` s kódem měny (en-GB).
pub fn czk(amount: f64, locale: &str) -> String {
    let n = if amount.is_finite() { amount.round() as i64 } else { 0 };
    let digits = n.abs().to_string();
    let sep = if locale == "cs" { '\u{a0}' } else { ',' };
    let mut grouped = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push(sep);
        }
        grouped.push(c);
    }
    let sign = if n < 0 { "-" } else { "" };
    if locale == "cs" { format!("{sign}{grouped} Kč") } else { format!("{sign}CZK\u{a0}{grouped}") }
}

/// Posun Prahy proti UTC v minutách (SEČ / SELČ podle EU pravidla).
pub fn prague_offset_min(t: DateTime<Utc>) -> i64 {
    let last_sunday = |month: u32| {
        let first_next = if month == 12 { Utc.with_ymd_and_hms(t.year() + 1, 1, 1, 1, 0, 0) } else { Utc.with_ymd_and_hms(t.year(), month + 1, 1, 1, 0, 0) };
        let mut d = first_next.single().unwrap_or(t) - Duration::days(1);
        while d.weekday() != chrono::Weekday::Sun {
            d -= Duration::days(1);
        }
        d
    };
    if t >= last_sunday(3) && t < last_sunday(10) { 120 } else { 60 }
}

fn prague_date(t: DateTime<Utc>) -> (i32, u32, u32) {
    let l = t + Duration::minutes(prague_offset_min(t));
    (l.year(), l.month(), l.day())
}

/// `formatVoucherDate(value, locale)` — `cs-CZ` „31. 10. 2027“, `en-GB` „31/10/2027“.
pub fn voucher_date(v: Option<&Value>, locale: &str) -> String {
    let Some(t) = v.and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()) else { return String::new() };
    let (y, m, d) = prague_date(t.with_timezone(&Utc));
    if locale == "cs" { format!("{d}. {m}. {y}") } else { format!("{d:02}/{m:02}/{y}") }
}

/// `pragueEndOfDay(y-m-d)` — 23:59:59 pražského času.
fn prague_end_of_day(y: i32, m: u32, d: u32) -> DateTime<Utc> {
    let guess = Utc.with_ymd_and_hms(y, m, d, 23, 59, 59).single().unwrap_or_else(Utc::now);
    guess - Duration::minutes(prague_offset_min(guess))
}

/// `defaultValidUntil(from, months)` — `Date.UTC(y, m-1+months, d)` přetéká jako v JS.
pub fn default_valid_until(from: DateTime<Utc>, months: i64) -> DateTime<Utc> {
    let (y, m, d) = prague_date(from);
    let total = (y as i64) * 12 + (m as i64 - 1) + months;
    let (ty, tm) = (total.div_euclid(12) as i32, (total.rem_euclid(12) + 1) as u32);
    let first = Utc.with_ymd_and_hms(ty, tm, 1, 0, 0, 0).single().unwrap_or(from);
    let target = first + Duration::days(d as i64 - 1);
    prague_end_of_day(target.year(), target.month(), target.day())
}

/// `monthsFromValidityText` — „1 rok“ → 12, „6 měsíců“ → 6, jinak 12.
pub fn months_from_validity_text(text: Option<&str>) -> i64 {
    let t = text.unwrap_or("").to_lowercase();
    let n: i64 = regex::Regex::new(r"\d+").expect("regex").find(&t).and_then(|m| m.as_str().parse().ok()).filter(|n| *n != 0).unwrap_or(1);
    if t.contains("rok") || t.contains("let") {
        n * 12
    } else if t.contains("měs") || t.contains("mes") {
        n
    } else {
        12
    }
}

fn s<'a>(v: &'a Obj, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn n(v: &Obj, k: &str) -> f64 {
    customer_email::to_number(v.get(k))
}

fn time(v: &Obj, k: &str) -> Option<DateTime<Utc>> {
    s(v, k).and_then(|t| DateTime::parse_from_rfc3339(t).ok()).map(|t| t.with_timezone(&Utc))
}

/// `voucherState`.
pub fn voucher_state(v: &Obj, now: DateTime<Utc>) -> &'static str {
    if !v.get("refunded_at").is_none_or(Value::is_null) {
        return "refunded";
    }
    if s(v, "status") == Some("cancelled") {
        return "cancelled";
    }
    if s(v, "payment_status") != Some("paid") {
        return "pending_payment";
    }
    if n(v, "balance") <= 0.0 {
        return "used";
    }
    if time(v, "valid_until").is_none_or(|t| t < now) {
        return "expired";
    }
    "active"
}

pub fn voucher_link(ctx: &Ctx, id: &str) -> String {
    let base = customer_email::storefront_base(ctx);
    if base.is_empty() { String::new() } else { format!("{base}/poukaz/{id}?token={}", super::confirmation::hmac32(ctx, &format!("gift-voucher:{id}"))) }
}

pub async fn load(ctx: &Ctx, id: &str) -> anyhow::Result<Option<Obj>> {
    Ok(sqlx::query("select * from gift_voucher where id = $1 and deleted_at is null").bind(id).fetch_optional(&ctx.db).await?.as_ref().map(row_json))
}

// ── slevový kód poukazu ─────────────────────────────────────────────────────────

/// `syncVoucherPromotion` — akce s kódem poukazu = zůstatek; nepoužitelný poukaz ji vypne.
pub async fn sync_voucher_promotion(ctx: &Ctx, vid: &str) -> anyhow::Result<()> {
    let db = &ctx.db;
    let Some(v) = load(ctx, vid).await? else { return Ok(()) };
    let usable = voucher_state(&v, Utc::now()) == "active";
    let balance = n(&v, "balance").round().max(0.0) as i64;
    let find = |sql: &'static str, key: String| async move {
        anyhow::Ok(sqlx::query(sql).bind(key).fetch_optional(db).await?.as_ref().map(row_json))
    };
    const BY_ID: &str = "select p.*, m.id as method_id, m.value::float8 as method_value, c.id as camp_id, c.ends_at as camp_ends from promotion p left join promotion_application_method m on m.promotion_id = p.id and m.deleted_at is null left join promotion_campaign c on c.id = p.campaign_id and c.deleted_at is null where p.id = $1 and p.deleted_at is null";
    const BY_CODE: &str = "select p.*, m.id as method_id, m.value::float8 as method_value, c.id as camp_id, c.ends_at as camp_ends from promotion p left join promotion_application_method m on m.promotion_id = p.id and m.deleted_at is null left join promotion_campaign c on c.id = p.campaign_id and c.deleted_at is null where p.code = $1 and p.deleted_at is null";
    let mut promotion = match s(&v, "promotion_id") {
        Some(p) => find(BY_ID, p.to_string()).await?,
        None => None,
    };
    if promotion.is_none() {
        promotion = find(BY_CODE, s(&v, "code").unwrap_or("").to_string()).await?;
    }
    let set_link = |pid: String| async move {
        sqlx::query("update gift_voucher set promotion_id = $2, updated_at = now() where id = $1").bind(vid).bind(pid).execute(db).await?;
        anyhow::Ok(())
    };
    if !usable {
        if let Some(p) = &promotion {
            if s(p, "status") == Some("active") {
                sqlx::query("update promotion set status = 'inactive', updated_at = now() where id = $1").bind(s(p, "id")).execute(db).await?;
            }
            if s(&v, "promotion_id") != s(p, "id") {
                set_link(s(p, "id").unwrap_or("").to_string()).await?;
            }
        }
        return Ok(());
    }
    let ends_at = time(&v, "valid_until").unwrap_or_else(Utc::now);
    let Some(p) = promotion else {
        let code = s(&v, "code").unwrap_or("").to_string();
        let starts = time(&v, "paid_at").or_else(|| time(&v, "created_at")).unwrap_or_else(Utc::now);
        let pid = create_promotion(
            ctx,
            NewPromotion {
                code: code.clone(),
                is_tax_inclusive: true,
                method_type: "fixed",
                value: balance as f64,
                currency_code: Some(s(&v, "currency_code").filter(|c| !c.is_empty()).unwrap_or("czk").to_string()),
                rules: vec![],
                campaign: Some(NewCampaign {
                    name: format!("Dárkový poukaz {}", format_code(&code)),
                    identifier: format!("{CAMPAIGN_PREFIX}{code}"),
                    starts_at: starts,
                    ends_at,
                    usage_budget: None,
                }),
            },
        )
        .await?;
        set_link(pid).await?;
        tracing::info!("[poukazy] Poukaz {code} je teď slevový kód na {balance} Kč.");
        return Ok(());
    };
    let pid = s(&p, "id").unwrap_or("").to_string();
    let current = p.get("method_value").and_then(Value::as_f64);
    // `updatePromotions([{status, application_method: {value}}])` — MikroORM zapíše jen
    // to, co se opravdu změnilo (stav akce, nebo částku metody).
    if s(&p, "status") != Some("active") {
        sqlx::query("update promotion set status = 'active', updated_at = now() where id = $1").bind(&pid).execute(db).await?;
    }
    if current != Some(balance as f64) {
        sqlx::query("update promotion_application_method set value = $2, raw_value = jsonb_build_object('value', $2::text, 'precision', 20), updated_at = now() where promotion_id = $1 and deleted_at is null")
            .bind(&pid)
            .bind(rust_decimal::Decimal::from(balance))
            .execute(db)
            .await?;
    }
    if let Some(cid) = s(&p, "camp_id") {
        let end = time(&p, "camp_ends").map(|t| t.timestamp_millis());
        if end != Some(ends_at.timestamp_millis()) {
            sqlx::query("update promotion_campaign set ends_at = $2, updated_at = now() where id = $1").bind(cid).bind(ends_at).execute(db).await?;
        }
    }
    if s(&v, "promotion_id") != Some(pid.as_str()) {
        set_link(pid).await?;
    }
    Ok(())
}

pub async fn sync_voucher_promotion_safe(ctx: &Ctx, vid: &str) {
    if let Err(e) = sync_voucher_promotion(ctx, vid).await {
        tracing::error!("[poukazy] Slevový kód poukazu {vid} se nepodařilo srovnat: {e}");
    }
}

pub struct NewCampaign {
    pub name: String,
    pub identifier: String,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    /// `budget: { type: "usage", limit }`.
    pub usage_budget: Option<i64>,
}

pub struct NewPromotion {
    pub code: String,
    pub is_tax_inclusive: bool,
    pub method_type: &'static str,
    pub value: f64,
    pub currency_code: Option<String>,
    /// (atribut, operátor, hodnoty)
    pub rules: Vec<(String, String, Vec<String>)>,
    pub campaign: Option<NewCampaign>,
}

/// `promotionModule.createPromotions([…])` pro akci „na celou objednávku“ (pevná částka
/// nebo procento) s kampaní, rozpočtem a pravidly — jedna transakce. Duplicitní kód
/// nebo identifikátor kampaně skončí chybou unikátního indexu (jako v Meduse).
pub async fn create_promotion(ctx: &Ctx, p: NewPromotion) -> anyhow::Result<String> {
    let mut tx = ctx.db.begin().await?;
    let raw = |v: f64| json!({ "value": crate::body::js_string(&crate::db::num_json(v)), "precision": 20 });
    let campaign_id = match &p.campaign {
        Some(c) => {
            let cid = crate::ids::entity_id("procamp");
            let mut row = Obj::new();
            row.insert("id".into(), json!(cid));
            row.insert("name".into(), json!(c.name));
            row.insert("description".into(), Value::Null);
            row.insert("campaign_identifier".into(), json!(c.identifier));
            row.insert("starts_at".into(), json!(crate::db::iso(c.starts_at)));
            row.insert("ends_at".into(), json!(crate::db::iso(c.ends_at)));
            super::dbx::insert(&mut *tx, "promotion_campaign", &row).await?;
            if let Some(limit) = c.usage_budget {
                let mut b = Obj::new();
                b.insert("id".into(), json!(crate::ids::entity_id("probudg")));
                b.insert("type".into(), json!("usage"));
                b.insert("campaign_id".into(), json!(cid));
                b.insert("limit".into(), json!(limit));
                b.insert("raw_limit".into(), raw(limit as f64));
                b.insert("used".into(), json!(0));
                b.insert("raw_used".into(), raw(0.0));
                b.insert("currency_code".into(), Value::Null);
                b.insert("attribute".into(), Value::Null);
                super::dbx::insert(&mut *tx, "promotion_campaign_budget", &b).await?;
            }
            Some(cid)
        }
        None => None,
    };
    let pid = crate::ids::entity_id("promo");
    let mut row = Obj::new();
    row.insert("id".into(), json!(pid));
    row.insert("code".into(), json!(p.code));
    row.insert("campaign_id".into(), json!(campaign_id));
    row.insert("is_automatic".into(), json!(false));
    row.insert("is_tax_inclusive".into(), json!(p.is_tax_inclusive));
    row.insert("type".into(), json!("standard"));
    row.insert("status".into(), json!("active"));
    row.insert("limit".into(), Value::Null);
    row.insert("used".into(), json!(0));
    row.insert("metadata".into(), Value::Null);
    super::dbx::insert(&mut *tx, "promotion", &row).await?;
    let mut m = Obj::new();
    m.insert("id".into(), json!(crate::ids::entity_id("proappmet")));
    m.insert("value".into(), crate::db::num_json(p.value));
    m.insert("raw_value".into(), raw(p.value));
    m.insert("currency_code".into(), json!(p.currency_code));
    m.insert("max_quantity".into(), Value::Null);
    m.insert("apply_to_quantity".into(), Value::Null);
    m.insert("buy_rules_min_quantity".into(), Value::Null);
    m.insert("type".into(), json!(p.method_type));
    m.insert("target_type".into(), json!("order"));
    m.insert("allocation".into(), json!("across"));
    m.insert("promotion_id".into(), json!(pid));
    super::dbx::insert(&mut *tx, "promotion_application_method", &m).await?;
    for (attribute, operator, values) in &p.rules {
        let rid = crate::ids::entity_id("prorul");
        let mut r = Obj::new();
        r.insert("id".into(), json!(rid));
        r.insert("description".into(), Value::Null);
        r.insert("attribute".into(), json!(attribute));
        r.insert("operator".into(), json!(operator));
        super::dbx::insert(&mut *tx, "promotion_rule", &r).await?;
        sqlx::query("insert into promotion_promotion_rule (promotion_id, promotion_rule_id) values ($1, $2)").bind(&pid).bind(&rid).execute(&mut *tx).await?;
        for v in values {
            let mut rv = Obj::new();
            rv.insert("id".into(), json!(crate::ids::entity_id("prorulval")));
            rv.insert("promotion_rule_id".into(), json!(rid));
            rv.insert("value".into(), json!(v));
            super::dbx::insert(&mut *tx, "promotion_rule_value", &rv).await?;
        }
    }
    tx.commit().await?;
    Ok(pid)
}

// ── PDF a e-mail poukazu ────────────────────────────────────────────────────────

/// `giftVoucherLocale` — jazyk objednávky, ze které poukaz vznikl; z administrace česky.
pub async fn voucher_locale(ctx: &Ctx, v: &Obj) -> &'static str {
    match s(v, "order_id") {
        Some(o) => customer_email::order_locale_source(ctx, o).await.map(|src| customer_email::email_locale_of(&src)).unwrap_or("cs"),
        None => "cs",
    }
}

/// `giftVoucherPdfInputFor`.
async fn pdf_input(ctx: &Ctx, v: &Obj, locale: &str) -> Value {
    let facts = legal::live_facts(ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
    let fact = |k: &str| match facts.get(k) {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Null) | None => String::new(),
        Some(x) => crate::body::js_string(x),
    };
    let value = n(v, "initial_value");
    let balance = n(v, "balance");
    let id = s(v, "id").unwrap_or("");
    let link = voucher_link(ctx, id);
    let remainder = fact("voucher.remainder");
    json!({
        "locale": locale,
        "voucherId": id,
        "code": format_code(s(v, "code").unwrap_or("")),
        "value": czk(value, locale),
        "balance": if balance < value { json!(czk(balance, locale)) } else { Value::Null },
        "validUntil": voucher_date(v.get("valid_until"), locale),
        "issuedAt": time(v, "created_at").map(crate::db::iso),
        "recipientName": v.get("recipient_name").cloned().unwrap_or(Value::Null),
        "buyerName": v.get("buyer_name").cloned().unwrap_or(Value::Null),
        "dedication": v.get("dedication").cloned().unwrap_or(Value::Null),
        "voucherUrl": if link.is_empty() { Value::Null } else { json!(link) },
        "sellerName": fact("seller.name"),
        "sellerAddress": fact("seller.address"),
        "sellerPhone": fact("seller.phone"),
        "sellerEmail": fact("seller.email"),
        "sellerWeb": fact("seller.web"),
        "remainderNote": if remainder.is_empty() { Value::Null } else { json!(remainder) },
    })
}

/// PDF poukazu pro zákazníka (`GET /store/gift-vouchers/:id/pdf`):
/// `storeGiftVoucherPdf(giftVoucherPdfInputFor(voucher), print ? "print" : "summary")`.
pub async fn customer_pdf(ctx: &Ctx, v: &Obj, print: bool) -> anyhow::Result<Attachment> {
    let locale = voucher_locale(ctx, v).await;
    let input = pdf_input(ctx, v, locale).await;
    store_pdf(ctx, &input, print).await
}

/// `storeGiftVoucherPdf` — pevný klíč s otiskem obsahu; existující soubor se nenahrává znovu.
async fn store_pdf(ctx: &Ctx, input: &Value, print: bool) -> anyhow::Result<Attachment> {
    let code: String = input["code"].as_str().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let filename = if print { format!("darkovy-poukaz-{code}-k-tisku.pdf") } else { format!("darkovy-poukaz-{code}.pdf") };
    let bytes = super::documents::render_pdf(ctx, if print { "gift-voucher-print" } else { "gift-voucher" }, input, None, None).await?;
    let safe: String = input["voucherId"].as_str().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    let stem = if print { "poukaz-k-tisku" } else { "poukaz" };
    let key = format!("gift-vouchers/{safe}/{stem}-{}.pdf", &super::documents::sha256_hex(&bytes)[..8]);
    let url = if private_files::private_exists(&ctx.http, &key).await.map_err(|e| anyhow::anyhow!(e))? {
        private_files::private_file_url(&key)
    } else {
        private_files::private_put(&ctx.http, &key, bytes, "application/pdf").await.map_err(|e| anyhow::anyhow!(e))?
    };
    Ok(Attachment { filename, url })
}

/// PDF poukazu pro administraci (`GET /admin/gift-vouchers/:id/pdf`): vždy načerstvo z dnešních
/// údajů, v jazyce objednávky. Vrací (název souboru, bajty, adresa v úložišti). Uložení je jen
/// vedlejší — když selže, zaloguje se a adresa je `None`; chyba vykreslení je `Err`.
pub async fn admin_pdf(ctx: &Ctx, v: &Obj, print: bool) -> anyhow::Result<(String, Vec<u8>, Option<String>)> {
    let locale = voucher_locale(ctx, v).await;
    let input = pdf_input(ctx, v, locale).await;
    let bytes = super::documents::render_pdf(ctx, if print { "gift-voucher-print" } else { "gift-voucher" }, &input, None, None).await?;
    let code: String = input["code"].as_str().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let filename = if print { format!("darkovy-poukaz-{code}-k-tisku.pdf") } else { format!("darkovy-poukaz-{code}.pdf") };
    let url = match store_pdf(ctx, &input, print).await {
        Ok(a) => Some(a.url),
        Err(e) => {
            tracing::warn!("[poukazy] PDF poukazu {} se nepodařilo uložit: {e}", s(v, "code").unwrap_or(""));
            None
        }
    };
    Ok((filename, bytes, url))
}

/// `giftVoucherAttachments` — obě podoby; co se nevystaví nebo nejde stáhnout, chybí.
async fn attachments(ctx: &Ctx, v: &Obj, locale: &str) -> (Option<Attachment>, Option<Attachment>) {
    let code = s(v, "code").unwrap_or("");
    let input = pdf_input(ctx, v, locale).await;
    let summary = match store_pdf(ctx, &input, false).await {
        Ok(a) => a,
        Err(e) => {
            tracing::warn!("[poukazy] PDF poukazu {code} se nepodařilo vystavit: {e}");
            return (None, None);
        }
    };
    let print = match store_pdf(ctx, &input, true).await {
        Ok(a) => Some(a),
        Err(e) => {
            tracing::warn!("[poukazy] Poukaz {code} k tisku se nepodařilo vystavit: {e}");
            None
        }
    };
    let candidates: Vec<Attachment> = std::iter::once(summary.clone()).chain(print.clone()).collect();
    let (ok, failed) = legal::check_attachment_urls(ctx, &candidates).await;
    for (a, why) in failed {
        tracing::warn!("[poukazy] PDF poukazu {code} ({}) nejde stáhnout ({why}) — e-mail půjde bez něj.", a.url);
    }
    let has = |a: &Attachment| ok.iter().any(|r| r.url == a.url);
    (Some(summary).filter(has), print.filter(has))
}

pub fn recipient_email(v: &Obj) -> Option<String> {
    let r = s(v, "recipient_email").filter(|x| !x.is_empty()).or_else(|| s(v, "buyer_email")).unwrap_or("").trim().to_string();
    (!r.is_empty()).then_some(r)
}

/// `sendGiftVoucherEmail(voucher, { reason: "paid" })` → (odešlo, komu).
pub async fn send_paid_email(ctx: &Ctx, v: &Obj) -> anyhow::Result<(bool, Option<String>)> {
    send_email(ctx, v, None, false).await
}

/// `pragueEndOfDay("RRRR-MM-DD")` — konec dne v Praze (den přetéká jako `Date.UTC`).
pub fn prague_end_of_day_str(date: &str) -> Option<DateTime<Utc>> {
    let p: Vec<i64> = date.split('-').map(|x| x.parse::<i64>()).collect::<Result<_, _>>().ok()?;
    let [y, m, d] = p.as_slice() else { return None };
    let total = y * 12 + (m - 1);
    let first = Utc.with_ymd_and_hms(total.div_euclid(12) as i32, (total.rem_euclid(12) + 1) as u32, 1, 0, 0, 0).single()?;
    let day = first + Duration::days(d - 1);
    Some(prague_end_of_day(day.year(), day.month(), day.day()))
}

/// `sendGiftVoucherEmail(voucher, { to, reason })` — `manual` = ruční odeslání z adminu
/// (klíč s časem, ať jde poslat znovu), jinak „zaplaceno“ (jednou).
pub async fn send_email(ctx: &Ctx, v: &Obj, to_override: Option<&str>, manual: bool) -> anyhow::Result<(bool, Option<String>)> {
    let to = to_override.map(str::trim).filter(|t| !t.is_empty()).map(str::to_string).or_else(|| recipient_email(v));
    let Some(to) = to else { return Ok((false, None)) };
    let id = s(v, "id").unwrap_or("").to_string();
    let to_recipient = s(v, "recipient_email").is_some_and(|r| !r.is_empty() && r == to);
    let locale = voucher_locale(ctx, v).await;
    let (summary, print) = attachments(ctx, v, locale).await;
    let list: Vec<Value> = summary.iter().chain(print.iter()).map(Attachment::json).collect();
    let value = n(v, "initial_value");
    let balance = n(v, "balance");
    let opt = |k: &str| s(v, k).filter(|x| !x.is_empty()).map(|x| json!(x)).unwrap_or(Value::Null);
    let mut data = Obj::new();
    data.insert("pdfUrl".into(), summary.as_ref().map(|a| json!(a.url)).unwrap_or(Value::Null));
    data.insert("printPdfUrl".into(), print.as_ref().map(|a| json!(a.url)).unwrap_or(Value::Null));
    data.insert("code".into(), json!(format_code(s(v, "code").unwrap_or(""))));
    data.insert("value".into(), json!(czk(value, locale)));
    data.insert("balance".into(), json!(czk(balance, locale)));
    data.insert("partlyUsed".into(), json!(balance < value));
    data.insert("validUntil".into(), json!(voucher_date(v.get("valid_until"), locale)));
    data.insert("recipientName".into(), opt("recipient_name"));
    data.insert("buyerName".into(), opt("buyer_name"));
    data.insert("dedication".into(), opt("dedication"));
    data.insert("toRecipient".into(), json!(to_recipient));
    data.insert("voucherUrl".into(), json!(voucher_link(ctx, &id)));
    if !list.is_empty() {
        data.insert("__attachments".into(), Value::Array(list));
    }
    let sent = customer_email::send_customer_email(
        ctx,
        CustomerEmail { template: "gift-voucher".into(), to: Some(to.clone()), key: if manual { format!("gift-voucher:manual:{id}:{to}:{}", Utc::now().timestamp_millis()) } else { format!("gift-voucher:paid:{id}") }, data, order_id: None, locale: Some(locale) },
    )
    .await?;
    if sent {
        sqlx::query("update gift_voucher set sent_at = now(), sent_to = $2, updated_at = now() where id = $1").bind(&id).bind(&to).execute(&ctx.db).await?;
    }
    Ok((sent, Some(to)))
}

// ── poukazy koupené v objednávce ────────────────────────────────────────────────

/// `orderIsPaid` — aspoň jedna kolekce zachycená celá (dobírka až po převzetí).
pub fn order_is_paid(collections: &[Obj]) -> bool {
    collections.iter().any(|c| {
        let amount = n(c, "amount");
        s(c, "status") == Some("completed") || (amount > 0.0 && n(c, "captured_amount") >= amount)
    })
}

fn clip(v: Option<&Value>, max: usize) -> Option<String> {
    let t = v.and_then(Value::as_str).map(str::trim).unwrap_or("");
    (!t.is_empty()).then(|| t.chars().take(max).collect())
}

fn valid_email(v: Option<&Value>) -> Option<String> {
    let t = clip(v, 320)?;
    regex::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").expect("regex").is_match(&t).then_some(t)
}

/// `syncPurchasedVouchers(orderId)` — založit chybějící, zaplacené vydat a rozeslat.
pub async fn sync_purchased_vouchers(ctx: &Ctx, order_id: &str) -> anyhow::Result<()> {
    let db = &ctx.db;
    let Some(o) = sqlx::query(r#"select o.id, o.display_id, o.email, o.status::text as status, ba.first_name b_first, ba.last_name b_last, sa.first_name s_first, sa.last_name s_last
                                    from "order" o left join order_address ba on ba.id = o.billing_address_id left join order_address sa on sa.id = o.shipping_address_id
                                   where o.id = $1 and o.deleted_at is null"#)
        .bind(order_id)
        .fetch_optional(db)
        .await?
        .as_ref()
        .map(row_json)
    else {
        return Ok(());
    };
    if s(&o, "status") == Some("canceled") {
        return Ok(());
    }
    let items: Vec<Obj> = sqlx::query(
        r#"select li.id, li.title, li.product_id, li.unit_price, li.metadata, oi.quantity, oi.raw_quantity, p.metadata as product_metadata
             from order_item oi join order_line_item li on li.id = oi.item_id join "order" o on o.id = oi.order_id and oi.version = o.version
             left join product p on p.id = li.product_id
            where oi.order_id = $1 and oi.deleted_at is null order by li.ctid"#,
    )
    .bind(order_id)
    .fetch_all(db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let lines: Vec<&Obj> = items.iter().filter(|i| s(i, "product_id").is_some() && crate::cart::project::is_gift_voucher_product(i.get("product_metadata"))).collect();
    if lines.is_empty() {
        return Ok(());
    }
    let collections: Vec<Obj> = sqlx::query(
        "select pc.status::text as status, pc.amount, pc.captured_amount from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id where l.order_id = $1 and l.deleted_at is null and pc.deleted_at is null",
    )
    .bind(order_id)
    .fetch_all(db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let paid = order_is_paid(&collections);
    let name = |a: &str, b: &str| [s(&o, a), s(&o, b)].into_iter().flatten().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ");
    let buyer = Some(name("b_first", "b_last"))
        .filter(|x| !x.is_empty())
        .or_else(|| Some(name("s_first", "s_last")).filter(|x| !x.is_empty()))
        .or_else(|| s(&o, "email").filter(|x| !x.is_empty()).map(str::to_string))
        .unwrap_or_else(|| "Zákazník obchodu".into());
    let disp = o.get("display_id").map(crate::body::js_string).unwrap_or_default();
    let existing: Vec<String> = sqlx::query_scalar("select order_line_item_id from gift_voucher where order_id = $1 and deleted_at is null and order_line_item_id is not null").bind(order_id).fetch_all(db).await?;
    let facts = legal::live_facts(ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
    let valid_until = default_valid_until(Utc::now(), months_from_validity_text(facts.get("voucher.validity").and_then(Value::as_str)));
    let mut created: Vec<Obj> = vec![];
    for line in lines {
        let meta = line.get("metadata").cloned().unwrap_or(Value::Null);
        let recipient_email = valid_email(meta.get("gift_voucher_recipient_email"));
        let kind_raw = meta.get("gift_voucher_kind");
        let kind_set = kind_raw.is_some_and(crate::cart::project::truthy_js);
        let kind = if kind_raw.and_then(Value::as_str) == Some("electronic") || (!kind_set && recipient_email.is_some()) { "electronic" } else { "physical" };
        let value = n(line, "unit_price").round();
        if value <= 0.0 {
            continue;
        }
        let qty = customer_email::line_quantity_of(&Value::Object(line.clone())).round().max(1.0) as i64;
        let lid = s(line, "id").unwrap_or("");
        for i in 1..=qty {
            let key = format!("{lid}#{i}");
            if existing.contains(&key) {
                continue;
            }
            let mut row = Obj::new();
            row.insert("kind".into(), json!(kind));
            row.insert("initial_value".into(), json!(value as i64));
            row.insert("balance".into(), json!(value as i64));
            row.insert("valid_until".into(), json!(crate::db::iso(valid_until)));
            row.insert("recipient_name".into(), json!(clip(meta.get("gift_voucher_recipient_name"), 200)));
            row.insert("recipient_email".into(), json!(recipient_email));
            row.insert("dedication".into(), json!(clip(meta.get("gift_voucher_dedication"), 500)));
            row.insert("buyer_name".into(), json!(buyer));
            row.insert("buyer_email".into(), json!(s(&o, "email").filter(|x| !x.is_empty())));
            row.insert("buyer_phone".into(), Value::Null);
            row.insert("note".into(), json!(format!("Koupeno v obchodě, objednávka #{disp}")));
            row.insert("payment_method".into(), json!("order"));
            row.insert("order_id".into(), json!(order_id));
            row.insert("order_line_item_id".into(), json!(key));
            match issue_voucher(ctx, row, paid).await {
                Ok(v) => created.push(v),
                Err(e) => tracing::warn!("[poukazy] Poukaz {key} z objednávky #{disp} nevznikl: {e}"),
            }
        }
    }
    if !created.is_empty() {
        let title = if created.len() == 1 { format!("Objednávka #{disp}: dárkový poukaz") } else { format!("Objednávka #{disp}: {} dárkové poukazy", created.len()) };
        let description = created
            .iter()
            .map(|v| {
                let how = if s(v, "kind") == Some("electronic") {
                    format!("elektronický → {}", s(v, "recipient_email").filter(|x| !x.is_empty()).or_else(|| s(v, "buyer_email")).unwrap_or(""))
                } else {
                    "vytištěný — stáhněte si ho jako PDF u objednávky (nebo v Poukazech), vytiskněte a přibalte".into()
                };
                format!("{} · {} · {how}", s(v, "code").unwrap_or(""), czk(n(v, "initial_value"), "cs"))
            })
            .collect::<Vec<_>>()
            .join("\n");
        let _ = notify::notify_merchant(
            ctx,
            &MerchantNotification { key: format!("mn:gift-voucher-order:{order_id}"), title, description: Some(description), audience: Some(Audience::Owner), email: true, ..Default::default() },
        )
        .await;
    }
    if !paid {
        return Ok(());
    }
    let all: Vec<Obj> = sqlx::query("select * from gift_voucher where order_id = $1 and deleted_at is null and order_line_item_id is not null order by created_at, id")
        .bind(order_id)
        .fetch_all(db)
        .await?
        .iter()
        .map(row_json)
        .collect();
    for mut v in all {
        let vid = s(&v, "id").unwrap_or("").to_string();
        if s(&v, "payment_status") != Some("paid") {
            sqlx::query("update gift_voucher set payment_status = 'paid', paid_at = now(), updated_at = now() where id = $1").bind(&vid).execute(db).await?;
            if let Some(fresh) = load(ctx, &vid).await? {
                v = fresh;
            }
        }
        sync_voucher_promotion_safe(ctx, &vid).await;
        if s(&v, "kind") == Some("electronic") && s(&v, "status") == Some("active") {
            if let Err(e) = send_paid_email(ctx, &v).await {
                tracing::error!("[poukazy] Poukaz {} se nepodařilo poslat: {e}", s(&v, "code").unwrap_or(""));
            }
        }
    }
    Ok(())
}

/// `service.issueVoucher` — jedinečný kód (5 pokusů), zůstatek = hodnota.
async fn issue_voucher(ctx: &Ctx, mut row: Obj, paid: bool) -> anyhow::Result<Obj> {
    for _ in 0..5 {
        let code = generate_code();
        let taken: bool = sqlx::query_scalar("select exists(select 1 from gift_voucher where code = $1 and deleted_at is null)").bind(&code).fetch_one(&ctx.db).await?;
        if taken {
            continue;
        }
        let id = crate::ids::entity_id("gv");
        row.insert("id".into(), json!(id));
        row.insert("code".into(), json!(code));
        row.insert("payment_status".into(), json!(if paid { "paid" } else { "pending" }));
        row.insert("paid_at".into(), if paid { json!(crate::db::iso(Utc::now())) } else { Value::Null });
        row.insert("status".into(), json!("active"));
        row.insert("currency_code".into(), json!("czk"));
        super::dbx::insert(&ctx.db, "gift_voucher", &row).await?;
        return load(ctx, &id).await?.ok_or_else(|| anyhow::anyhow!("poukaz {id} se po založení nenašel"));
    }
    anyhow::bail!("Nepodařilo se vygenerovat jedinečný kód poukazu.")
}

// ── platba za poukaz (`gift-voucher-payment`) ───────────────────────────────────

/// `payment.captured` → poukaz zaplacený vlastní relací, jinak poukazy zaplacené objednávky.
pub async fn on_payment_captured(ctx: &Ctx, session_id: Option<&str>, collection_id: Option<&str>, captured_at: Option<DateTime<Utc>>) -> anyhow::Result<()> {
    let Some(session_id) = session_id else { return Ok(()) };
    let db = &ctx.db;
    let voucher = sqlx::query("select * from gift_voucher where payment_session_id = $1 and deleted_at is null order by created_at limit 1").bind(session_id).fetch_optional(db).await?.as_ref().map(row_json);
    let Some(mut v) = voucher else {
        // Platba objednávky — mohly v ní být poukazy, které čekaly na zaplacení.
        if let Some(pc) = collection_id {
            let order: Option<String> = sqlx::query_scalar("select order_id from order_payment_collection where payment_collection_id = $1 and deleted_at is null limit 1").bind(pc).fetch_optional(db).await?;
            if let Some(o) = order {
                if let Err(e) = sync_purchased_vouchers(ctx, &o).await {
                    tracing::warn!("[poukazy] Platba {pc}: poukazy objednávky se nepodařilo srovnat: {e}");
                }
            }
        }
        return Ok(());
    };
    let vid = s(&v, "id").unwrap_or("").to_string();
    let code = s(&v, "code").unwrap_or("").to_string();
    if s(&v, "payment_status") != Some("paid") {
        sqlx::query("update gift_voucher set payment_status = 'paid', paid_at = $2, updated_at = now() where id = $1").bind(&vid).bind(captured_at.unwrap_or_else(Utc::now)).execute(db).await?;
        if let Some(fresh) = load(ctx, &vid).await? {
            v = fresh;
        }
    }
    sync_voucher_promotion_safe(ctx, &vid).await;
    let value = czk(n(&v, "initial_value"), "cs");
    if s(&v, "status") == Some("cancelled") {
        tracing::warn!("[poukazy] Platba dorazila ke zrušenému poukazu {code} — vrátit ručně.");
        let _ = notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("mn:gift-voucher-paid-cancelled:{vid}"),
                title: format!("Poukazy: platba ke zrušenému poukazu {code}"),
                description: Some(format!(
                    "Platba {value} od {} dorazila k poukazu, který je mezitím zrušený. Peníze je potřeba vrátit v ComGate.",
                    s(&v, "buyer_name").unwrap_or("")
                )),
                audience: Some(Audience::Owner),
                urgent: true,
                ..Default::default()
            },
        )
        .await;
        return Ok(());
    }
    let mail_line = if s(&v, "kind") == Some("electronic") {
        let (sent, to) = match send_paid_email(ctx, &v).await {
            Ok(r) => r,
            Err(e) => {
                tracing::error!("[poukazy] Poukaz {code} se nepodařilo poslat: {e}");
                (false, recipient_email(&v))
            }
        };
        if sent {
            format!("Elektronický poukaz odešel na {}.", to.unwrap_or_default())
        } else {
            "Elektronický poukaz se NEPODAŘILO poslat — pošlete ho ze stránky Poukazy.".into()
        }
    } else {
        "Je to vytištěný poukaz — stáhněte si ho jako PDF na stránce Poukazy, vytiskněte a předejte.".into()
    };
    let buyer = format!(
        "Kupující: {}{}",
        s(&v, "buyer_name").unwrap_or(""),
        s(&v, "buyer_email").filter(|x| !x.is_empty()).map(|e| format!(" <{e}>")).unwrap_or_default()
    );
    let description = [Some(buyer), s(&v, "recipient_name").filter(|x| !x.is_empty()).map(|r| format!("Pro: {r}")), Some(mail_line)].into_iter().flatten().collect::<Vec<_>>().join("\n");
    let _ = notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key: format!("mn:gift-voucher-paid:{vid}"),
            title: format!("Poukaz zaplacen — {code} ({value})"),
            description: Some(description),
            audience: Some(Audience::Owner),
            email: true,
            ..Default::default()
        },
    )
    .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_until_and_formats() {
        // 5. 12. 2026 13:00 UTC → za 12 měsíců 5. 12. 2027 23:59:59 SEČ
        let from = Utc.with_ymd_and_hms(2026, 12, 5, 13, 0, 0).unwrap();
        assert_eq!(crate::db::iso(default_valid_until(from, 12)), "2027-12-05T22:59:59.000Z");
        // léto: SELČ, a přetečení dne jako v JS (31. 1. + 1 měsíc = 3. 3.)
        let jan = Utc.with_ymd_and_hms(2027, 1, 31, 10, 0, 0).unwrap();
        assert_eq!(crate::db::iso(default_valid_until(jan, 1)), "2027-03-03T22:59:59.000Z");
        assert_eq!(crate::db::iso(default_valid_until(Utc.with_ymd_and_hms(2026, 6, 1, 10, 0, 0).unwrap(), 3)), "2026-09-01T21:59:59.000Z");
        assert_eq!(months_from_validity_text(Some("1 rok od zakoupení")), 12);
        assert_eq!(months_from_validity_text(Some("6 měsíců")), 6);
        assert_eq!(months_from_validity_text(Some("2 let")), 24);
        assert_eq!(months_from_validity_text(None), 12);
        assert_eq!(czk(1500.0, "cs"), "1\u{a0}500 Kč");
        assert_eq!(czk(150.0, "cs"), "150 Kč");
        assert_eq!(czk(1500.0, "en"), "CZK\u{a0}1,500");
        assert_eq!(voucher_date(Some(&json!("2027-10-30T22:00:00.000Z")), "cs"), "31. 10. 2027");
        assert_eq!(voucher_date(Some(&json!("2027-10-30T22:00:00.000Z")), "en"), "31/10/2027");
        assert_eq!(format_code("7HQ4M2XP"), "7HQ4 M2XP");
        let c = generate_code();
        assert!(c.len() == 8 && c.bytes().all(|b| ALPHABET.contains(&b)));
    }
}
