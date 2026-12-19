//! Kurzy — joby kolem rezervací (`backend/src/jobs/course-*.ts`,
//! `expire-course-payments.ts`, `reconcile-course-payments.ts`; logika
//! `lib/course-emails.ts`, `lib/course-payment-reconcile.ts`, `lib/course-money.ts`,
//! `lib/course-waitlist.ts`, `modules/course/lifecycle.ts`):
//!
//! - `course-awaiting-payment-email` (* * * * *) — online rezervace nezaplacená
//!   2–15 min po založení: zeptat se brány; zaplaceno → zaúčtovat, zrušeno →
//!   „Platba neprošla“, jinak „čeká na platbu“ (jednou, klíč na rezervaci).
//! - `course-reminders` (30 7 * * *) — připomínka 1–3 dny před kurzem, bez
//!   e-mailu → majitelce seznam k obvolání.
//! - `expire-course-payments` (25 * * * *) — online rezervace bez platby 24 h
//!   se uvolní (atomický podmíněný UPDATE), e-mail, přepočet plateb, čekatelé.
//! - `reconcile-course-payments` (*/10 * * * *) — doptá se ComGate na otevřené
//!   platby a doplatky.
//!
//! **Zaúčtování** zaplacené platby = `processPaymentWorkflow` (pokladna, díl 6)
//! (`payments::capture_via_verified_notification` → `checkout::webhook::capture_verified`).
//! Zbytek (zaplaceno, faktura, pozvánka, e-maily) dělá odběratel `payment.captured`
//! v Rustu (`checkout::courses`); doplatek po změně počtu osob zaúčtuje Medusa.

use std::collections::HashSet;

use anyhow::Result;
use chrono::{DateTime, Datelike, Duration, Utc};
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use sqlx::Row;

use super::{cas, payments};
use crate::provoz::{
    customer_email::{self, format_money, CustomerEmail},
    notify::{self, Audience, MerchantNotification},
    settings, Ctx,
};

// ---------------------------------------------------------------------------
// Formáty a odkazy

const DNY: [&str; 7] = ["pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota", "neděle"];

/// `formatCourseDate` — „sobota 12. 12. 2026 10:00“ (Praha).
pub fn format_course_date(t: Option<DateTime<Utc>>) -> String {
    let Some(t) = t else { return "—".into() };
    let p = cas::prague(t);
    format!("{} {} {}", DNY[p.weekday().num_days_from_monday() as usize], cas::cs_date(p), cas::cs_time(p))
}

/// `formatDuration(minutes)`.
pub fn format_duration(minutes: Option<i32>) -> String {
    let v = minutes.unwrap_or(0);
    if v <= 0 {
        return String::new();
    }
    let (hours, rest) = (v / 60, v % 60);
    if hours == 0 {
        return format!("{rest} minut");
    }
    let label = if hours == 1 { "hodina" } else if hours < 5 { "hodiny" } else { "hodin" };
    if rest > 0 { format!("{hours} {label} {rest} min") } else { format!("{hours} {label}") }
}

/// `signCourseReservationToken` — HMAC-SHA256(`course-reservation:{id}`), 32 znaků hexu.
pub fn reservation_token(ctx: &Ctx, id: &str) -> String {
    let secret = if ctx.cfg.jwt_secret.is_empty() { ctx.cfg.cookie_secret.clone() } else { ctx.cfg.jwt_secret.clone() };
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac");
    mac.update(format!("course-reservation:{id}").as_bytes());
    mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect::<String>()[..32].to_string()
}

pub(crate) fn reservation_link(ctx: &Ctx, id: &str) -> String {
    let base = customer_email::storefront_base(ctx);
    if base.is_empty() { String::new() } else { format!("{base}/kurzy/rezervace/{id}?token={}", reservation_token(ctx, id)) }
}

fn payment_link(ctx: &Ctx, id: &str) -> String {
    let base = ctx.env.backend_public_url.trim_end_matches('/');
    if base.is_empty() { String::new() } else { format!("{base}/kurzy/rezervace/{id}/zaplatit?token={}", reservation_token(ctx, id)) }
}

fn money(v: f64) -> String {
    format_money(v, Some("czk"), "cs")
}

// ---------------------------------------------------------------------------
// Právní dokumenty k rezervaci (`courseTermsInfo`, `lib/legal`)

fn manifest() -> &'static Value {
    static M: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    // Tentýž manifest jako backend Medusy (`pnpm legal:build`), přeložený do binárky.
    M.get_or_init(|| serde_json::from_str(include_str!("../../assets/legal-manifest.json")).unwrap_or(Value::Null))
}

fn versions(slug: &str) -> Vec<Value> {
    let mut v: Vec<Value> = manifest().pointer(&format!("/documents/{slug}/versions")).and_then(Value::as_array).cloned().unwrap_or_default();
    v.sort_by(|a, b| b["version"].as_str().unwrap_or("").cmp(a["version"].as_str().unwrap_or("")));
    v
}

fn is_legal_version(v: Option<&Value>) -> bool {
    let Some(s) = v.and_then(Value::as_str) else { return false };
    regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("regex").is_match(s) && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

struct TermsInfo {
    version: Option<String>,
    label: String,
    page_url: String,
    pdf_url: Option<String>,
    attachment: Option<Value>,
}

fn terms_info(ctx: &Ctx, consents: Option<&Value>, created_at: DateTime<Utc>) -> TermsInfo {
    let slug = "obchodni-podminky";
    let stored = consents.and_then(|c| c.get("terms_version"));
    let version = if is_legal_version(stored) {
        stored.and_then(Value::as_str).map(String::from)
    } else {
        // `versionValidAt(slug, accepted_at ?? created_at)` — den v Praze.
        let at = consents
            .and_then(|c| c.get("accepted_at"))
            .and_then(Value::as_str)
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc)))
            .unwrap_or(created_at);
        let day = cas::prague_day(at);
        let vs = versions(slug);
        vs.iter()
            .find(|e| e["version"].as_str().is_some_and(|v| v <= day.as_str()))
            .or(vs.last())
            .and_then(|e| e["version"].as_str())
            .map(String::from)
    };
    let entry = version.as_ref().and_then(|v| versions(slug).into_iter().find(|e| e["version"].as_str() == Some(v.as_str())));
    let pdf = entry.as_ref().and_then(|e| e.get("pdf")).filter(|p| p.is_object()).and_then(|p| {
        let url = p["url"].as_str()?;
        let abs = if url.starts_with("http://") || url.starts_with("https://") {
            Some(url.to_string())
        } else if url.starts_with('/') {
            ctx.cfg.storefront_public_url.as_ref().map(|o| format!("{}{url}", o.trim_end_matches('/')))
        } else {
            None
        }?;
        Some((abs, p["file"].as_str().unwrap_or("").to_string(), p.get("draft").and_then(Value::as_bool).unwrap_or(false)))
    });
    let published = pdf.as_ref().filter(|(u, _, draft)| !draft && u.to_lowercase().starts_with("https://"));
    let base = customer_email::storefront_base(ctx);
    let path = manifest().pointer(&format!("/documents/{slug}/path")).and_then(Value::as_str).filter(|p| !p.is_empty()).unwrap_or("/smluvni-podminky");
    TermsInfo {
        label: version
            .as_ref()
            .map(|v| {
                let p: Vec<i64> = v.split('-').map(|x| x.parse().unwrap_or(0)).collect();
                if p.len() == 3 && p.iter().all(|x| *x != 0) { format!("{}. {}. {}", p[2], p[1], p[0]) } else { v.clone() }
            })
            .unwrap_or_default(),
        page_url: match &version {
            Some(v) if !base.is_empty() => format!("{base}{path}/{v}"),
            _ => String::new(),
        },
        pdf_url: published.map(|p| p.0.clone()),
        attachment: published.map(|p| json!({"filename": p.1, "url": p.0})),
        version,
    }
}

/// `checkAttachmentUrls` — HEAD s 5 s, přijde-li HTML nebo chyba, příloha nejde.
pub async fn reachable_attachments(ctx: &Ctx, list: Vec<Value>) -> Vec<Value> {
    let mut out = vec![];
    for a in list {
        let url = a["url"].as_str().unwrap_or("").to_string();
        let ok = match ctx.http.head(crate::checkout::confirmation::ext_url(&url)).timeout(std::time::Duration::from_secs(5)).send().await {
            Ok(r) => {
                let html = r.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|t| t.to_lowercase().contains("text/html"));
                r.status().is_success() && !html
            }
            Err(_) => false,
        };
        if ok {
            out.push(a);
        } else {
            tracing::warn!("[kurzy] PDF {} ({url}) není ke stažení — e-mail půjde s odkazem místo přílohy.", a["filename"].as_str().unwrap_or(""));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Data

#[derive(Clone, Debug)]
pub struct Term {
    pub id: String,
    pub title: String,
    pub location: Option<String>,
    pub starts_at: Option<DateTime<Utc>>,
    pub duration_minutes: Option<i32>,
    pub status: String,
    pub note: Option<String>,
    pub capacity: i64,
}

#[derive(Clone, Debug)]
pub struct Reservation {
    pub id: String,
    pub term_id: String,
    pub name: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub party_size: i64,
    pub total_price: f64,
    pub paid_amount: f64,
    pub amount_due: f64,
    pub payment_method: String,
    pub payment_status: String,
    pub paid_at: Option<DateTime<Utc>>,
    pub status: String,
    pub payment_session_id: Option<String>,
    pub payment_collection_id: Option<String>,
    pub payment_choice_pending: bool,
    pub consents: Option<Value>,
    pub note: Option<String>,
    pub created_at: DateTime<Utc>,
}

fn num(r: &sqlx::postgres::PgRow, c: &str) -> f64 {
    r.get::<Option<rust_decimal::Decimal>, _>(c).map(|d| d.to_string().parse().unwrap_or(0.0)).unwrap_or(0.0)
}

const RESERVATION_COLS: &str = "id, term_id, name, email, phone, party_size, total_price, paid_amount, amount_due, payment_method, payment_status,
    paid_at, status, payment_session_id, payment_collection_id, payment_choice_pending, consents, note, created_at";

fn reservation(r: &sqlx::postgres::PgRow) -> Reservation {
    Reservation {
        id: r.get("id"),
        term_id: r.get("term_id"),
        name: r.get::<Option<String>, _>("name").unwrap_or_default(),
        email: r.get("email"),
        phone: r.get("phone"),
        party_size: r.get::<Option<i32>, _>("party_size").unwrap_or(0) as i64,
        total_price: num(r, "total_price"),
        paid_amount: num(r, "paid_amount"),
        amount_due: num(r, "amount_due"),
        payment_method: r.get("payment_method"),
        payment_status: r.get("payment_status"),
        paid_at: r.get("paid_at"),
        status: r.get("status"),
        payment_session_id: r.get::<Option<String>, _>("payment_session_id").filter(|s| !s.is_empty()),
        payment_collection_id: r.get::<Option<String>, _>("payment_collection_id").filter(|s| !s.is_empty()),
        payment_choice_pending: r.get::<Option<bool>, _>("payment_choice_pending").unwrap_or(false),
        consents: r.get("consents"),
        note: r.get("note"),
        created_at: r.get("created_at"),
    }
}

pub async fn reservations_where(ctx: &Ctx, cond: &str, binds: &[&dyn ToBind]) -> Result<Vec<Reservation>> {
    let sql = format!("select {RESERVATION_COLS} from course_reservation where deleted_at is null and ({cond}) order by created_at, id");
    let mut q = sqlx::query(&sql);
    for b in binds {
        q = b.bind_to(q);
    }
    Ok(q.fetch_all(&ctx.db).await?.iter().map(reservation).collect())
}

/// Pomůcka na vázání různých typů do `reservations_where`.
pub trait ToBind: Sync {
    fn bind_to<'q>(&'q self, q: sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>) -> sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>;
}
impl ToBind for DateTime<Utc> {
    fn bind_to<'q>(&'q self, q: sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>) -> sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments> {
        q.bind(self)
    }
}
impl ToBind for String {
    fn bind_to<'q>(&'q self, q: sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>) -> sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments> {
        q.bind(self)
    }
}
impl ToBind for Vec<String> {
    fn bind_to<'q>(&'q self, q: sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>) -> sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments> {
        q.bind(self)
    }
}

fn term(r: &sqlx::postgres::PgRow) -> Term {
    Term {
        id: r.get("id"),
        title: r.get::<Option<String>, _>("title").unwrap_or_default(),
        location: r.get("location"),
        starts_at: r.get("starts_at"),
        duration_minutes: r.get("duration_minutes"),
        status: r.get("status"),
        note: r.get("note"),
        capacity: r.get::<Option<i32>, _>("capacity").unwrap_or(0) as i64,
    }
}

const TERM_COLS: &str = "id, title, location, starts_at, duration_minutes, status, note, capacity";

pub async fn term_by_id(ctx: &Ctx, id: &str) -> Result<Option<Term>> {
    Ok(sqlx::query(&format!("select {TERM_COLS} from course_term where id = $1 and deleted_at is null"))
        .bind(id)
        .fetch_optional(&ctx.db)
        .await?
        .as_ref()
        .map(term))
}

// ---------------------------------------------------------------------------
// E-maily (`lib/course-emails.ts`)

pub fn base_data(ctx: &Ctx, r: &Reservation, t: &Term) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("customerName".into(), json!(if r.name.is_empty() { "Vážený zákazníku" } else { r.name.as_str() }));
    m.insert("courseTitle".into(), json!(t.title));
    m.insert("courseDate".into(), json!(format_course_date(t.starts_at)));
    m.insert("courseLocation".into(), json!(t.location));
    m.insert("courseDuration".into(), json!(format_duration(t.duration_minutes)));
    m.insert("partySize".into(), json!(if r.party_size != 0 { r.party_size } else { 1 }));
    m.insert("totalAmount".into(), json!(money(r.total_price)));
    m.insert("reservationLink".into(), json!(reservation_link(ctx, &r.id)));
    m
}

pub async fn send(ctx: &Ctx, template: &str, to: Option<String>, key: String, data: Map<String, Value>) -> Result<bool> {
    customer_email::send_customer_email(
        ctx,
        CustomerEmail { template: template.into(), to, key, data, order_id: None, locale: None },
    )
    .await
}

#[derive(Clone, Copy, PartialEq)]
pub enum Variant {
    AwaitingPayment,
    PaymentFailed,
    /// Zaplaceno předem — s pozvánkou (PDF) a fakturou z iDokladu.
    Paid,
    /// Platba na místě — potvrzení s pozvánkou (PDF, „zaplatíte na místě“).
    OnSite,
}

/// `sendCourseReservationConfirmedEmail` pro `awaiting_payment` a `payment_failed`.
pub async fn send_confirmed(ctx: &Ctx, r: &Reservation, t: &Term, variant: Variant) -> Result<bool> {
    send_confirmed_with(ctx, r, t, variant, None, None).await
}

/// `storeCourseInvitation` — pozvánku kreslí storefront (`document: "course-invitation"`,
/// kopie `course-invitation.ts`), klíč `courses/<rezervace>/pozvanka-<sha8>.pdf` nese otisk
/// obsahu; existující soubor se nenahrává znovu.
async fn store_invitation(ctx: &Ctx, input: &Value) -> Result<Value> {
    let bytes = crate::checkout::documents::render_pdf(ctx, "course-invitation", input, None, None).await?;
    let safe: String = input["reservationId"].as_str().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    let key = format!("courses/{safe}/pozvanka-{}.pdf", &crate::checkout::documents::sha256_hex(&bytes)[..8]);
    let url = if crate::store::private_files::private_exists(&ctx.http, &key).await.map_err(|e| anyhow::anyhow!(e))? {
        crate::store::private_files::private_file_url(&key)
    } else {
        crate::store::private_files::private_put(&ctx.http, &key, bytes, "application/pdf").await.map_err(|e| anyhow::anyhow!(e))?
    };
    Ok(json!({ "filename": "pozvanka-na-kurz.pdf", "url": url }))
}

/// Úprava počtu osob u zaplacené rezervace (`change` potvrzení): `supplement` (doplatit),
/// `refund` (vráceno), `refund_manual` (vrátit ručně) a částka.
#[derive(Clone, Copy, Debug)]
pub struct Change {
    pub kind: &'static str,
    pub amount: f64,
}

/// `sendCourseReservationConfirmedEmail(reservation, term, { variant, invoicePdfUrl, keyOverride })`.
pub async fn send_confirmed_with(ctx: &Ctx, r: &Reservation, t: &Term, variant: Variant, invoice_pdf_url: Option<&str>, key_override: Option<String>) -> Result<bool> {
    send_confirmed_change(ctx, r, t, variant, invoice_pdf_url, key_override, None).await
}

/// Totéž i se změnou počtu osob (`options.change`).
pub async fn send_confirmed_change(ctx: &Ctx, r: &Reservation, t: &Term, variant: Variant, invoice_pdf_url: Option<&str>, key_override: Option<String>, change: Option<Change>) -> Result<bool> {
    let supplement = change.is_some_and(|c| c.kind == "supplement");
    let terms = terms_info(ctx, r.consents.as_ref(), r.created_at);
    if let Some(v) = &terms.version {
        if !versions("obchodni-podminky").iter().any(|e| e["version"].as_str() == Some(v)) {
            tracing::warn!(
                "[kurzy] Obchodní podmínky verze {v} (souhlas u rezervace {}) v manifestu backendu nejsou — potvrzení je uvede bez PDF, jen s odkazem na web.",
                r.id
            );
        }
    }
    let facts = settings::load(&ctx.db)
        .await
        .map(|s| crate::provoz::legal_facts::resolve(s.raw.get("legal_facts")))
        .unwrap_or_else(|_| crate::provoz::legal_facts::resolve(None));
    let cancellation = facts
        .get("course.cancellation")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty() && !t.contains("[[DOPLNIT"))
        .map(|t| t.trim().to_string())
        .unwrap_or_default();
    let mut candidates: Vec<Value> = terms.attachment.iter().cloned().collect();
    // Pozvánka jen k potvrzené rezervaci (zaplacené), ne k „čeká na platbu“.
    let mut invitation: Option<Value> = None;
    if (variant == Variant::Paid || variant == Variant::OnSite) && !supplement {
        let base = base_data(ctx, r, t);
        let fact = |k: &str| facts.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let input = json!({
            "reservationId": r.id,
            "customerName": base["customerName"],
            "courseTitle": base["courseTitle"],
            "courseDate": base["courseDate"],
            "courseLocation": t.location.clone().unwrap_or_default(),
            "courseDuration": base["courseDuration"],
            "partySize": base["partySize"],
            "totalAmount": base["totalAmount"],
            "paid": variant == Variant::Paid,
            "sellerName": fact("seller.name"),
            "sellerPhone": fact("seller.phone"),
            "sellerEmail": fact("seller.email"),
            "sellerWeb": fact("seller.web"),
            "cancellationTerms": cancellation,
        });
        match store_invitation(ctx, &input).await {
            Ok(a) => {
                candidates.push(a.clone());
                invitation = Some(a);
            }
            Err(e) => tracing::warn!("[kurzy] Pozvánku k rezervaci {} se nepodařilo vytvořit: {e}", r.id),
        }
    }
    let invoice = invoice_pdf_url.filter(|u| !u.is_empty() && variant == Variant::Paid).map(|u| json!({ "filename": "faktura.pdf", "url": u }));
    candidates.extend(invoice.clone());
    let attachments = if candidates.is_empty() { vec![] } else { reachable_attachments(ctx, candidates).await };
    let attached = |a: &Option<Value>| a.as_ref().is_some_and(|a| attachments.iter().any(|x| x["url"] == a["url"]));
    let terms_attached = terms.pdf_url.as_ref().is_some_and(|u| attachments.iter().any(|a| a["url"].as_str() == Some(u)));
    let (subject, variant_name, key) = match variant {
        Variant::AwaitingPayment => (
            format!("Rezervaci kurzu {} mám — zbývá platba", t.title),
            "awaiting_payment",
            format!("course-confirm:awaiting_payment:{}", r.id),
        ),
        Variant::PaymentFailed => (
            format!("Platba za kurz {} neprošla — zkuste to prosím znovu", t.title),
            "payment_failed",
            format!("course-payfail:{}", r.payment_session_id.clone().unwrap_or_else(|| r.id.clone())),
        ),
        Variant::Paid => (format!("Platba přijata — rezervace kurzu {} je potvrzená", t.title), "paid", format!("course-confirm:paid:{}", r.id)),
        Variant::OnSite => (format!("Rezervace kurzu {} je potvrzená", t.title), "on_site", format!("course-confirm:on_site:{}", r.id)),
    };
    // Zaplacený doplatek / změna počtu osob mají vlastní předmět.
    let subject = if key_override.as_deref().is_some_and(|k| k.starts_with("course-supplement-paid:")) {
        format!("Doplatek přijat — rezervace kurzu {} je aktualizovaná", t.title)
    } else {
        match change {
            Some(c) if c.kind == "supplement" => format!("Změna rezervace kurzu {} — zbývá doplatit {}", t.title, money(c.amount)),
            Some(_) => format!("Rezervace kurzu {} je upravená — rozdíl vám vracíme", t.title),
            None => subject,
        }
    };
    let key = key_override.unwrap_or(key);
    let mut data = base_data(ctx, r, t);
    data.insert("subject".into(), json!(subject));
    data.insert("variant".into(), json!(variant_name));
    data.insert("paymentLink".into(), json!(if matches!(variant, Variant::Paid | Variant::OnSite) && !supplement { String::new() } else { payment_link(ctx, &r.id) }));
    data.insert("changeKind".into(), json!(change.map(|c| c.kind).unwrap_or("")));
    data.insert("changeAmount".into(), json!(change.map(|c| money(c.amount)).unwrap_or_default()));
    data.insert("paidAmount".into(), json!(money(r.paid_amount)));
    data.insert("amountDue".into(), json!(money(r.amount_due)));
    data.insert("invoicePdfUrl".into(), json!(invoice_pdf_url.unwrap_or("")));
    data.insert("invoiceAttached".into(), json!(attached(&invoice)));
    data.insert("invitationUrl".into(), json!(invitation.as_ref().and_then(|a| a["url"].as_str()).unwrap_or("")));
    data.insert("invitationAttached".into(), json!(attached(&invitation)));
    data.insert(
        "noWithdrawalNotice".into(),
        json!("Kurz se koná v pevném termínu, a proto od rezervace nelze odstoupit do 14 dnů (§ 1837 písm. j) občanského zákoníku). Zrušit ji můžete podle storno podmínek."),
    );
    data.insert("cancellationTerms".into(), json!(cancellation));
    let base = customer_email::storefront_base(ctx);
    data.insert("termsLink".into(), json!(if base.is_empty() { String::new() } else { format!("{base}/smluvni-podminky#kurzy") }));
    data.insert("termsVersionLabel".into(), json!(terms.label));
    data.insert("termsVersionUrl".into(), json!(terms.page_url));
    data.insert("termsPdfUrl".into(), json!(terms.pdf_url.clone().unwrap_or_default()));
    data.insert("termsAttached".into(), json!(terms_attached));
    if !attachments.is_empty() {
        data.insert("__attachments".into(), json!(attachments));
    }
    send(ctx, "course-reservation-confirmed", r.email.clone(), key, data).await
}

// ---------------------------------------------------------------------------
// Platby (`lib/course-payment-reconcile.ts`)

/// `hasOpenOnlinePayment`.
pub fn has_open_online_payment(r: &Reservation) -> bool {
    r.payment_method == "online" && r.payment_status != "paid" && r.status != "cancelled" && r.payment_session_id.is_some()
}

/// `courseGatewayStatus` pro relaci.
async fn gateway_status(ctx: &Ctx, session_id: Option<&str>) -> Result<Option<(String, Value)>> {
    let Some(sid) = session_id else { return Ok(None) };
    let s: Option<(String, Option<Value>)> =
        sqlx::query_as("select provider_id, data from payment_session where id = $1 and deleted_at is null")
            .bind(sid)
            .fetch_optional(&ctx.db)
            .await?;
    let Some((provider, data)) = s else { return Ok(None) };
    let data = data.unwrap_or(Value::Null);
    let (status, _) = payments::comgate_status(ctx, &provider, &data).await?;
    let status = status.to_lowercase();
    Ok(if status.is_empty() { None } else { Some((status, data)) })
}

/// `checkCourseReservationPayment` → (zaúčtováno, stav brány).
pub async fn check_reservation_payment(ctx: &Ctx, r: &Reservation, t: Option<&Term>) -> Result<(bool, Option<String>)> {
    if !has_open_online_payment(r) {
        return Ok((false, None));
    }
    let Some((status, data)) = gateway_status(ctx, r.payment_session_id.as_deref()).await? else { return Ok((false, None)) };
    if status == "canceled" {
        // `notifyPaymentFailed` — chyba e-mailu kontrolu neshodí.
        //
        // Chyba Medusy (zachovaná, nahlášená): rezervace načtená BEZ relace
        // `term` (reconcile-course-payments) nese `term: {id}` z MikroORM, takže
        // `reservation.term` je pravdivé, termín se nedočte a `term.status` je
        // `undefined` → e-mail „Platba neprošla“ z dohledu nikdy neodejde. Posílá
        // ho jen `course-awaiting-payment-email`, který termín načítá.
        let Some(term) = t.cloned() else { return Ok((false, Some(status))) };
        if term.status == "published" && term.starts_at.is_some_and(|s| s > ctx.now()) {
            let _ = send_confirmed(ctx, r, &term, Variant::PaymentFailed).await;
        }
        return Ok((false, Some(status)));
    }
    if status != "captured" && status != "authorized" {
        return Ok((false, Some(status)));
    }
    payments::capture_via_verified_notification(ctx, &data).await?;
    Ok((true, Some(status)))
}

// ---------------------------------------------------------------------------
// course-awaiting-payment-email

pub async fn awaiting_payment_email(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let candidates = reservations_where(
        ctx,
        "payment_method = 'online' and payment_status = 'pending' and status = 'active' and created_at <= $1 and created_at >= $2",
        &[&(now - Duration::minutes(2)), &(now - Duration::minutes(15))],
    )
    .await?;
    for r in &candidates {
        let res: Result<()> = async {
            let Some(t) = term_by_id(ctx, &r.term_id).await? else { return Ok(()) };
            if r.payment_choice_pending {
                return Ok(());
            }
            let checked = check_reservation_payment(ctx, r, Some(&t)).await.ok();
            if let Some((captured, status)) = &checked {
                if *captured || status.as_deref() == Some("canceled") {
                    return Ok(());
                }
            }
            send_confirmed(ctx, r, &t, Variant::AwaitingPayment).await?;
            Ok(())
        }
        .await;
        if let Err(e) = res {
            tracing::warn!("[kurzy] E-mail „čeká na platbu\" k rezervaci {} se nepodařilo poslat: {e}", r.id);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// course-reminders

pub async fn reminders(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let terms = sqlx::query(&format!(
        "select {TERM_COLS} from course_term where deleted_at is null and status = 'published' and starts_at >= $1 and starts_at <= $2 order by starts_at, id"
    ))
    .bind(now + Duration::days(1))
    .bind(now + Duration::days(3))
    .fetch_all(&ctx.db)
    .await?;
    let mut sent = 0;
    for t in terms.iter().map(term) {
        let active: Vec<Reservation> =
            reservations_where(ctx, "term_id = $1 and status <> 'cancelled'", &[&t.id]).await?;
        let mut without = vec![];
        for r in &active {
            if r.email.as_deref().unwrap_or("").is_empty() {
                without.push(r);
                continue;
            }
            let mut data = base_data(ctx, r, &t);
            data.insert("courseNote".into(), json!(t.note.clone().unwrap_or_default()));
            data.insert("payOnSiteAmount".into(), json!(if r.payment_method == "on_site" { money(r.total_price) } else { String::new() }));
            match send(ctx, "course-reminder", r.email.clone(), format!("course-reminder:{}", r.id), data).await {
                Ok(true) => sent += 1,
                Ok(false) => {}
                Err(e) => tracing::error!("[kurzy] Připomínku rezervace {} se nepodařilo odeslat: {e}", r.id),
            }
        }
        if !without.is_empty() {
            let mut lines = vec![
                format!("{} · {} · {}", t.title, format_course_date(t.starts_at), t.location.clone().unwrap_or_else(|| "null".into())),
                "Tihle lidé nedostali připomínku, protože u nich není e-mail — prosím zavolejte jim:".to_string(),
            ];
            for r in &without {
                lines.push(format!(
                    "· {} — {} os.{}",
                    r.name,
                    r.party_size,
                    r.phone.as_ref().filter(|p| !p.is_empty()).map(|p| format!(", tel. {p}")).unwrap_or_default()
                ));
            }
            let input = MerchantNotification {
                key: format!("course-reminder-calllist:{}", t.id),
                title: format!("Kurzy: zavolejte účastníkům bez e-mailu — {}", t.title),
                description: Some(lines.join("\n")),
                audience: Some(Audience::Owner),
                email: true,
                ..Default::default()
            };
            if let Err(e) = notify::notify_merchant(ctx, &input).await {
                tracing::error!("[kurzy] Seznam k obvolání pro termín {} se nepodařilo poslat: {e}", t.id);
            }
        }
    }
    if sent > 0 {
        tracing::info!("[kurzy] Odesláno {sent} připomínek kurzu.");
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Peníze rezervace (`lib/course-money.ts`)

fn round2(v: f64) -> f64 {
    (v * 100.0 + 0.5).floor() / 100.0
}

/// `netCapturedFor(collectionIds)`.
pub async fn net_captured(ctx: &Ctx, collections: &[String]) -> Result<f64> {
    let ids: Vec<String> = collections.iter().filter(|c| !c.is_empty()).cloned().collect::<HashSet<_>>().into_iter().collect();
    if ids.is_empty() {
        return Ok(0.0);
    }
    let rows = sqlx::query(
        "select p.id, p.amount, p.captured_at,
                (select coalesce(sum(c.amount), 0) from capture c where c.payment_id = p.id and c.deleted_at is null) as captures,
                (select coalesce(sum(r.amount), 0) from refund r where r.payment_id = p.id and r.deleted_at is null) as refunds
           from payment p join payment_collection pc on pc.id = p.payment_collection_id and pc.deleted_at is null
          where p.payment_collection_id = any($1) and p.deleted_at is null",
    )
    .bind(&ids)
    .fetch_all(&ctx.db)
    .await?;
    let mut sum = 0.0;
    for r in &rows {
        let captures = num(r, "captures");
        let captured_at: Option<DateTime<Utc>> = r.get("captured_at");
        let captured = if captures > 0.0 { captures } else if captured_at.is_some() { num(r, "amount") } else { 0.0 };
        sum += captured - num(r, "refunds");
    }
    Ok(round2(sum.max(0.0)))
}

/// `syncCourseMoney(reservationId)` — chyba se jen zaloguje.
pub async fn sync_course_money(ctx: &Ctx, id: &str) {
    let r: Result<()> = async {
        let Some(r) = reservations_where(ctx, "id = $1", &[&id.to_string()]).await?.into_iter().next() else { return Ok(()) };
        let supplements: Vec<Option<String>> = sqlx::query_scalar(
            "select payment_collection_id from course_payment_request where reservation_id = $1 and type = 'supplement' and deleted_at is null",
        )
        .bind(id)
        .fetch_all(&ctx.db)
        .await?;
        let total = r.total_price;
        let paid = if r.payment_method == "on_site" {
            if r.payment_status == "paid" { total } else { 0.0 }
        } else {
            let mut cols: Vec<String> = r.payment_collection_id.iter().cloned().collect();
            cols.extend(supplements.into_iter().flatten());
            net_captured(ctx, &cols).await?
        };
        let paid_amount = round2(paid);
        let amount_due = if r.status == "cancelled" { 0.0 } else { round2((total - paid).max(0.0)) };
        if r.paid_amount != paid_amount || r.amount_due != amount_due {
            let raw = |v: f64| json!({"value": crate::db::num_json(v).to_string(), "precision": 20});
            sqlx::query(
                "update course_reservation set paid_amount = $2, raw_paid_amount = $3, amount_due = $4, raw_amount_due = $5, updated_at = now() where id = $1",
            )
            .bind(id)
            .bind(rust_decimal::Decimal::try_from(paid_amount).unwrap_or_default())
            .bind(raw(paid_amount))
            .bind(rust_decimal::Decimal::try_from(amount_due).unwrap_or_default())
            .bind(raw(amount_due))
            .execute(&ctx.db)
            .await?;
        }
        Ok(())
    }
    .await;
    if let Err(e) = r {
        tracing::warn!("[kurzy] Evidenci plateb rezervace {id} se nepodařilo přepočítat: {e}");
    }
}

// ---------------------------------------------------------------------------
// Čekatelé (`lib/course-waitlist.ts`)

pub async fn notify_waitlist(ctx: &Ctx, term_id: &str) -> Result<usize> {
    let Some(t) = term_by_id(ctx, term_id).await? else { return Ok(0) };
    if t.status != "published" || t.starts_at.is_none_or(|s| s <= ctx.now()) {
        return Ok(0);
    }
    let taken: i64 = reservations_where(ctx, "term_id = $1", &[&t.id.clone()])
        .await?
        .iter()
        .filter(|r| r.status != "cancelled")
        .map(|r| r.party_size.max(0))
        .sum();
    let free = (t.capacity - taken).max(0);
    if free <= 0 {
        return Ok(0);
    }
    let entries = sqlx::query(
        "select id, name, email, party_size from course_waitlist
          where term_id = $1 and notified_at is null and status = 'waiting' and deleted_at is null order by created_at, id",
    )
    .bind(term_id)
    .fetch_all(&ctx.db)
    .await?;
    let mut notified = 0;
    for e in &entries {
        let size = e.get::<Option<i32>, _>("party_size").unwrap_or(0) as i64;
        if size < 1 || size > free {
            continue;
        }
        let id: String = e.get("id");
        let name: Option<String> = e.get("name");
        let mut data = Map::new();
        data.insert("customerName".into(), json!(name.filter(|n| !n.is_empty()).unwrap_or_else(|| "Vážený zákazníku".into())));
        data.insert("courseTitle".into(), json!(t.title));
        data.insert("courseDate".into(), json!(format_course_date(t.starts_at)));
        data.insert("courseLocation".into(), json!(t.location));
        data.insert("partySize".into(), json!(if size != 0 { size } else { 1 }));
        let r: Result<bool> = async {
            let sent = send(ctx, "course-waitlist-spot", e.get("email"), format!("course-waitlist:{id}"), data).await?;
            sqlx::query("update course_waitlist set notified_at = $2, updated_at = now() where id = $1").bind(&id).bind(ctx.now()).execute(&ctx.db).await?;
            Ok(sent)
        }
        .await;
        match r {
            Ok(true) => notified += 1,
            Ok(false) => {}
            Err(err) => tracing::error!("[kurzy] Čekateli {:?} se nepodařilo poslat zprávu o uvolněném místě: {err}", e.get::<Option<String>, _>("email")),
        }
    }
    if notified > 0 {
        tracing::info!("[kurzy] Termín {}: {notified}× posláno „uvolnilo se místo\" čekajícím.", t.title);
    }
    Ok(notified)
}

// ---------------------------------------------------------------------------
// expire-course-payments

pub async fn expire_course_payments(ctx: &Ctx) -> Result<()> {
    let cutoff = ctx.now() - Duration::hours(24);
    let candidates = reservations_where(
        ctx,
        "payment_method = 'online' and payment_status = 'pending' and status = 'active' and created_at <= $1",
        &[&cutoff],
    )
    .await?;
    if candidates.is_empty() {
        return Ok(());
    }
    let mut expired = 0;
    let mut wake: Vec<String> = vec![];
    for c in &candidates {
        let r: Result<()> = async {
            // `shouldAutoExpire` — levná kontrola…
            if c.payment_status == "paid" || c.paid_at.is_some() || c.created_at > ctx.now() - Duration::hours(24) {
                return Ok(());
            }
            // …a atomické zrušení (`expireUnpaidReservation`).
            let done = sqlx::query(
                r#"update "course_reservation" set "status" = 'cancelled', "cancelled_at" = now(), "cancel_reason" = 'auto_expired', "updated_at" = now()
                    where "id" = $1 and "deleted_at" is null and "status" = 'active' and "payment_method" = 'online'
                      and "payment_status" = 'pending' and "paid_at" is null and "created_at" <= $2 returning "id""#,
            )
            .bind(&c.id)
            .bind(ctx.now() - Duration::hours(24))
            .fetch_optional(&ctx.db)
            .await?;
            if done.is_none() {
                return Ok(());
            }
            expired += 1;
            sync_course_money(ctx, &c.id).await;
            if let Some(t) = term_by_id(ctx, &c.term_id).await? {
                if !wake.contains(&t.id) {
                    wake.push(t.id.clone());
                }
                if let Err(e) = send(ctx, "course-payment-expired", c.email.clone(), format!("course-expired:{}", c.id), base_data(ctx, c, &t)).await {
                    tracing::error!("[kurzy] E-mail o vypršelé platbě rezervace {} se nepodařilo odeslat: {e}", c.id);
                }
            }
            tracing::info!("[kurzy] Rezervace {} ({}) po 24 h bez platby uvolněna.", c.id, c.name);
            Ok(())
        }
        .await;
        if let Err(e) = r {
            tracing::error!("[kurzy] Expiraci rezervace {} se nepodařilo dokončit: {e}", c.id);
        }
    }
    // Čekatelé, kterým zpráva o uvolněném místě neodešla (výpadek e-mailu).
    match sqlx::query_scalar::<_, String>("select term_id from course_waitlist where notified_at is null and deleted_at is null limit 500")
        .fetch_all(&ctx.db)
        .await
    {
        Ok(list) => {
            for t in list {
                if !wake.contains(&t) {
                    wake.push(t);
                }
            }
        }
        Err(e) => tracing::error!("[kurzy] Kontrolu nedoručených zpráv čekatelům se nepodařilo načíst: {e}"),
    }
    for t in &wake {
        if let Err(e) = notify_waitlist(ctx, t).await {
            tracing::error!("[kurzy] Upozornění čekatelů termínu {t} po expiraci selhalo: {e}");
        }
    }
    if expired > 0 {
        tracing::info!("[kurzy] Uvolněno {expired} nezaplacených rezervací.");
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// reconcile-course-payments

/// `checkCourseSupplementPayments(reservationId)`.
pub async fn check_supplements(ctx: &Ctx, reservation_id: &str) -> Result<bool> {
    let pending = sqlx::query(
        "select id, payment_session_id from course_payment_request
          where reservation_id = $1 and type = 'supplement' and status = 'pending' and deleted_at is null
            and payment_session_id is not null and payment_session_id <> '' order by created_at, id",
    )
    .bind(reservation_id)
    .fetch_all(&ctx.db)
    .await?;
    let mut captured = false;
    for p in &pending {
        let id: String = p.get("id");
        let sid: Option<String> = p.get("payment_session_id");
        let Some((status, data)) = gateway_status(ctx, sid.as_deref()).await? else { continue };
        if status == "canceled" {
            sqlx::query("update course_payment_request set status = 'cancelled', note = 'Zrušeno na platební bráně.', updated_at = now() where id = $1")
                .bind(&id)
                .execute(&ctx.db)
                .await?;
            continue;
        }
        if status != "captured" && status != "authorized" {
            continue;
        }
        payments::capture_via_verified_notification(ctx, &data).await?;
        captured = true;
    }
    Ok(captured)
}

pub async fn reconcile_course_payments(ctx: &Ctx) -> Result<()> {
    let all = reservations_where(ctx, "true", &[]).await?;
    let open: Vec<&Reservation> = all.iter().filter(|r| has_open_online_payment(r)).collect();
    let pending_ids: HashSet<String> = sqlx::query_scalar(
        "select reservation_id from course_payment_request where type = 'supplement' and status = 'pending' and deleted_at is null",
    )
    .fetch_all(&ctx.db)
    .await?
    .into_iter()
    .collect();
    for r in all.iter().filter(|r| {
        (r.payment_method == "online" && r.payment_status == "paid" && r.status != "cancelled" && r.amount_due > 0.0) || pending_ids.contains(&r.id)
    }) {
        if let Err(e) = check_supplements(ctx, &r.id).await {
            tracing::warn!("[kurzy] Doplatek rezervace {} se nepodařilo ověřit: {e}", r.id);
        }
    }
    if open.is_empty() {
        return Ok(());
    }
    let mut srovnano = 0;
    for r in &open {
        match check_reservation_payment(ctx, r, None).await {
            Ok((true, _)) => {
                srovnano += 1;
                tracing::info!("[kurzy] Dohled srovnal platbu rezervace {} ({}) — ComGate hlásí zaplaceno.", r.id, r.name);
            }
            Ok(_) => {}
            Err(e) => tracing::warn!("[kurzy] Platbu rezervace {} se nepodařilo ověřit: {e}", r.id),
        }
    }
    if srovnano > 0 {
        tracing::info!("[kurzy] Dohled nad platbami: srovnáno {srovnano} z {} otevřených.", open.len());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn formats_like_node() {
        assert_eq!(format_course_date(Some(at("2026-12-12T09:00:00Z"))), "sobota 12. 12. 2026 10:00");
        assert_eq!(format_course_date(Some(at("2026-07-06T07:05:00Z"))), "pondělí 6. 7. 2026 09:05");
        assert_eq!(format_course_date(Some(at("2026-12-07T23:30:00Z"))), "úterý 8. 12. 2026 00:30");
        assert_eq!(format_course_date(None), "—");
        assert_eq!(format_duration(Some(150)), "2 hodiny 30 min");
        assert_eq!(format_duration(Some(45)), "45 minut");
        assert_eq!(format_duration(Some(300)), "5 hodin");
        assert_eq!(format_duration(Some(60)), "1 hodina");
        assert_eq!(format_duration(None), "");
    }
}

// ---------------------------------------------------------------------------
// Prezenční listina (`jobs/course-attendance-sheet.ts`, `lib/course-attendance.ts`,
// `lib/course-attendance-pdf.ts`)

/// Řádek listiny (`AttendanceRow`).
#[derive(Clone, Debug)]
pub struct AttendanceRow {
    pub id: String,
    pub name: String,
    pub phone: String,
    pub email: String,
    pub party_size: i64,
    pub paid: f64,
    pub due: f64,
    pub payment_note: &'static str,
    pub note: String,
}

fn round2_js(v: f64) -> f64 {
    (v * 100.0 + 0.5).floor() / 100.0
}

/// `attendanceRows` — aktivní rezervace seřazené podle jména (cs).
pub fn attendance_rows(list: &[Reservation]) -> Vec<AttendanceRow> {
    let mut rows: Vec<AttendanceRow> = list
        .iter()
        .filter(|r| r.status != "cancelled")
        .map(|r| {
            let total = r.total_price;
            let paid = if r.paid_amount > 0.0 { r.paid_amount } else if r.payment_status == "paid" { total } else { 0.0 };
            let (paid, due) = (round2_js(paid), round2_js((total - paid).max(0.0)));
            let payment_note = if r.payment_choice_pending && r.payment_status != "paid" {
                "ještě nevybral(a) platbu"
            } else if r.payment_status == "paid" {
                if due > 0.0 {
                    "doplatit rozdíl"
                } else if r.payment_method == "online" {
                    "zaplaceno kartou"
                } else {
                    "zaplaceno na místě"
                }
            } else if r.payment_method == "online" {
                "čeká na platbu kartou"
            } else {
                "platí na místě"
            };
            let text = |v: &Option<String>| v.as_deref().map(str::trim).unwrap_or("").to_string();
            let name = r.name.trim().to_string();
            AttendanceRow {
                id: r.id.clone(),
                name: if name.is_empty() { "—".into() } else { name },
                phone: text(&r.phone),
                email: text(&r.email),
                party_size: r.party_size.max(1),
                paid,
                due,
                payment_note,
                note: text(&r.note),
            }
        })
        .collect();
    // `localeCompare(…, "cs")`: interpunkce (pomlčka u řádku bez jména) před písmeny.
    let punct = |v: &str| v.chars().next().is_some_and(|c| !c.is_alphanumeric());
    rows.sort_by(|a, b| punct(&b.name).cmp(&punct(&a.name)).then_with(|| super::watches::cs_compare(&a.name, &b.name)));
    rows
}

/// `formatKc` — `Intl.NumberFormat("cs-CZ", {maximumFractionDigits: 2})` + „ Kč“, mezery obyčejné.
pub fn format_kc(v: f64) -> String {
    let r = round2_js(v);
    let s = format!("{:.2}", r.abs());
    let (int, frac) = s.split_once('.').unwrap_or((&s, ""));
    let frac = frac.trim_end_matches('0');
    let chars: Vec<char> = int.chars().collect();
    let mut out = String::new();
    if r < 0.0 {
        out.push('-');
    }
    for (i, c) in chars.iter().enumerate() {
        // Node (ICU) seskupuje v cs-CZ i čtyřmístná čísla.
        if i > 0 && (chars.len() - i) % 3 == 0 {
            out.push(' ');
        }
        out.push(*c);
    }
    if !frac.is_empty() {
        out.push(',');
        out.push_str(frac);
    }
    format!("{out} Kč")
}

/// `persons(count)`.
pub fn persons(n: i64) -> String {
    match n {
        1 => "1 osoba".into(),
        2..=4 => format!("{n} osoby"),
        _ => format!("{n} osob"),
    }
}

fn reservations_word(n: usize) -> &'static str {
    if n == 1 || n < 5 { "rezervace" } else { "rezervací" }
}

/// `attendanceSheetKey(term)`.
pub fn attendance_sheet_key(t: &Term) -> String {
    let stamp = t.starts_at.map(crate::db::iso).unwrap_or_else(|| "x".into());
    format!("mn:course-attendance:{}:{stamp}", t.id)
}

/// `storeAttendanceSheet` — PDF vykreslí obchod (stejný kód jako dřív Medusa), uloží se
/// do soukromého úložiště pod klíčem s otiskem obsahu; bez soukromého bucketu obyčejný
/// soukromý upload. Vrací adresu souboru.
async fn store_attendance_sheet(ctx: &Ctx, t: &Term, course_date: &str, rows: &[AttendanceRow]) -> Result<String> {
    let input = json!({
        "termId": t.id,
        "courseTitle": t.title,
        "courseDate": course_date,
        "courseLocation": t.location.clone().unwrap_or_default(),
        "courseDuration": format_duration(t.duration_minutes),
        "rows": rows.iter().map(|r| json!({
            "id": r.id, "name": r.name, "phone": r.phone, "email": r.email, "party_size": r.party_size,
            "paid": crate::db::num_json(r.paid), "due": crate::db::num_json(r.due), "payment_note": r.payment_note, "note": r.note,
        })).collect::<Vec<_>>(),
    });
    let bytes = crate::checkout::documents::render_pdf(ctx, "attendance-sheet", &input, None, None).await?;
    let safe: String = t.id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    if crate::store::private_files::private_exists(&ctx.http, "x").await.is_err() {
        let (_, url) = crate::store::orders::upload::create_file_with_key(&ctx.http, &format!("prezencni-listina-{safe}.pdf"), "application/pdf", bytes, true).await?;
        return Ok(url);
    }
    let sha = crate::checkout::documents::sha256_hex(&bytes);
    let key = format!("courses/terms/{safe}/prezencni-listina-{}.pdf", &sha[..16]);
    if crate::store::private_files::private_exists(&ctx.http, &key).await.map_err(|e| anyhow::anyhow!(e))? {
        return Ok(crate::store::private_files::private_file_url(&key));
    }
    crate::store::private_files::private_put(&ctx.http, &key, bytes, "application/pdf").await.map_err(|e| anyhow::anyhow!(e))
}

/// `course-attendance-sheet` (*/15) — 12 h před začátkem termínu pošle majitelce
/// prezenční listinu: zvoneček vždy, e-mail s PDF v příloze (jen https adresa, která
/// jde stáhnout). Jednou na termín a čas začátku (klíč zvonečku).
pub async fn attendance_sheet(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let to = now + Duration::hours(12);
    let terms: Vec<Term> = sqlx::query(&format!(
        "select {TERM_COLS} from course_term where deleted_at is null and status in ('published', 'draft') and starts_at > $1 and starts_at <= $2 order by id"
    ))
    .bind(now)
    .bind(to)
    .fetch_all(&ctx.db)
    .await?
    .iter()
    .map(term)
    .collect();
    if terms.is_empty() {
        return Ok(());
    }
    let keys: Vec<String> = terms.iter().map(attendance_sheet_key).collect();
    let sent: HashSet<String> = sqlx::query_scalar::<_, Option<String>>("select idempotency_key from notification where idempotency_key = any($1)")
        .bind(&keys)
        .fetch_all(&ctx.db)
        .await?
        .into_iter()
        .flatten()
        .collect();
    let (dev, owner) = settings::notification_addresses(&ctx.db, &ctx.env).await;
    let recipient = notify::resolve_recipient(Audience::Owner, &dev, &owner);
    for t in &terms {
        let Some(starts) = t.starts_at else { continue };
        if t.status == "cancelled" || t.status == "finished" || starts <= now || starts > to || sent.contains(&attendance_sheet_key(t)) {
            continue;
        }
        let reservations = reservations_where(ctx, "term_id = $1", &[&t.id]).await?;
        if !reservations.iter().any(|r| r.status != "cancelled") {
            continue;
        }
        let rows = attendance_rows(&reservations);
        let people: i64 = rows.iter().map(|r| r.party_size).sum();
        let due_total = round2_js(rows.iter().fold(0.0, |a, r| a + r.due));
        let course_date = format_course_date(t.starts_at);
        let stored = match store_attendance_sheet(ctx, t, &course_date, &rows).await {
            Ok(url) => Some(url),
            Err(e) => {
                tracing::warn!("[kurzy] Prezenční listinu (PDF) termínu {} se nepodařilo vytvořit: {e} — e-mail odejde se seznamem v textu.", t.id);
                None
            }
        };
        let attachment = match stored {
            Some(url) if url.to_ascii_lowercase().starts_with("https://") => {
                reachable_attachments(ctx, vec![json!({ "filename": "prezencni-listina.pdf", "url": url })]).await.into_iter().next()
            }
            _ => None,
        };
        let mut lines = vec![
            format!("{} · {course_date} · {}", t.title, t.location.clone().unwrap_or_else(|| "null".into())),
            format!(
                "Přijde {} ({} {}). Vybrat na místě celkem: {}.",
                persons(people),
                rows.len(),
                reservations_word(rows.len()),
                if due_total > 0.0 { format_kc(due_total) } else { "nic".into() }
            ),
            String::new(),
        ];
        for r in &rows {
            lines.push(format!(
                "· {} — {}{} — {}{}",
                r.name,
                persons(r.party_size),
                if r.phone.is_empty() { String::new() } else { format!(", tel. {}", r.phone) },
                if r.due > 0.0 { format!("vybrat {}", format_kc(r.due)) } else { r.payment_note.to_string() },
                if r.note.is_empty() { String::new() } else { format!(" ({})", r.note) }
            ));
        }
        lines.push(String::new());
        lines.push(if attachment.is_some() {
            "Listinu k vytištění (s místem na podpis) najdete v příloze.".into()
        } else {
            "Listinu k vytištění najdete v administraci u termínu (tlačítko „Prezenční listina“).".into()
        });
        let input = MerchantNotification {
            key: attendance_sheet_key(t),
            title: format!("Prezenční listina — {}, {course_date}", t.title),
            description: Some(lines.join("\n")),
            audience: Some(Audience::Owner),
            email: true,
            resource: Some((t.id.clone(), "course_term".into())),
            attachments: attachment.into_iter().collect(),
            ..Default::default()
        };
        let mut payloads = vec![notify::feed_notification(&input)];
        match &recipient {
            Some(to) => payloads.push(notify::email_notification(&input, to)),
            None => tracing::warn!(
                "[kurzy] Prezenční listina „{}\" jen do zvonečku — adresa majitelky (OWNER_NOTIFICATION_EMAIL / nastavení) chybí.",
                t.title
            ),
        }
        match notify::create_notifications(ctx, payloads).await {
            Ok(_) => tracing::info!("[kurzy] Prezenční listina termínu {} odeslána majitelce.", t.id),
            Err(e) => tracing::error!("[kurzy] Prezenční listinu termínu {} se nepodařilo poslat: {e}", t.id),
        }
    }
    Ok(())
}

#[cfg(test)]
mod attendance_tests {
    use super::*;

    #[test]
    fn castky_a_osoby() {
        assert_eq!(format_kc(900.0), "900 Kč");
        assert_eq!(format_kc(1234.5), "1 234,5 Kč");
        assert_eq!(format_kc(12345.678), "12 345,68 Kč");
        assert_eq!(persons(1), "1 osoba");
        assert_eq!(persons(3), "3 osoby");
        assert_eq!(persons(5), "5 osob");
    }
}
