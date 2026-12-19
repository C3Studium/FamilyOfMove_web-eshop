//! Zaplacená rezervace kurzu — subscriber `course-payment` na `payment.captured`
//! (`backend/src/subscribers/course-payment.ts`, `lib/course-invoice.ts`).
//!
//! Platbu pozná podle relace uložené na rezervaci; cizí platby skončí jedním dotazem.
//! Zaplaceno (jednou), přepočet plateb, faktura v iDokladu (zaplacená, PDF do úložiště),
//! potvrzení zákazníkovi s pozvánkou a fakturou, zpráva majitelce. Platba ke zrušené
//! rezervaci (nebo zrušenému termínu) se zapíše a majitelka dostane urgentní zprávu —
//! peníze se vrací ručně. Platba přes nahrazený odkaz (změna počtu osob) = urgentní zpráva.
//!
//! Doplatek po změně počtu osob (`course_payment_request_id` v metadatech kolekce):
//! žádost zaplacena, `applyPaidCourseChange` (`store::orders::course_money`), faktura na
//! doplatek, potvrzení „Doplatek přijat“, zpráva majitelce.

use chrono::{DateTime, Utc};
use serde_json::{json, Value};

use super::captured::Captured;
use crate::{
    integrations::idoklad::Client,
    jobs::courses::{self as jc, Reservation, Term},
    provoz::{
        notify::{self, Audience, MerchantNotification},
        Ctx,
    },
};

fn party_line(r: &Reservation) -> String {
    format!(
        "{} os. · {}{}{}",
        r.party_size,
        r.name,
        r.email.as_deref().filter(|e| !e.is_empty()).map(|e| format!(" <{e}>")).unwrap_or_default(),
        r.phone.as_deref().filter(|p| !p.is_empty()).map(|p| format!(", tel. {p}")).unwrap_or_default()
    )
}

/// `photoConsentLine(consents)`.
fn photo_consent_line(consents: Option<&Value>) -> &'static str {
    match consents.and_then(|c| c.get("photo_consent")) {
        Some(Value::Bool(true)) => "Fotky z kurzu: souhlasí se zveřejněním.",
        Some(Value::Bool(false)) => "Fotky z kurzu: BEZ souhlasu — nefotit / nezveřejňovat.",
        _ => "Fotky z kurzu: souhlas nezaznamenán.",
    }
}

async fn paid_cancelled(ctx: &Ctx, r: &Reservation, t: &Term) {
    tracing::warn!("[kurzy] Platba dorazila ke zrušené rezervaci {} ({}) — peníze je nutné vrátit ručně.", r.id, r.name);
    let _ = notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key: format!("course-res-paid-cancelled:{}", r.id),
            title: format!("Kurzy: platba u zrušené rezervace — {}", r.name),
            description: Some(
                [
                    format!("{} · {}", t.title, jc::format_course_date(t.starts_at)),
                    party_line(r),
                    "Rezervace byla mezitím zrušena, ale platba kartou dorazila — peníze prosím vraťte ručně.".into(),
                ]
                .join("\n"),
            ),
            audience: Some(Audience::Owner),
            urgent: true,
            ..Default::default()
        },
    )
    .await;
}

async fn reservation(ctx: &Ctx, cond: &str, bind: &str) -> anyhow::Result<Option<Reservation>> {
    Ok(jc::reservations_where(ctx, cond, &[&bind.to_string()]).await?.into_iter().next())
}

/// `course-payment` → `coursePaymentCapturedHandler`.
pub async fn on_payment_captured(ctx: &Ctx, c: &Captured) -> anyhow::Result<()> {
    let Some(session) = c.session_id() else { return Ok(()) };
    let Some(r) = reservation(ctx, "payment_session_id = $1", session).await? else {
        let meta = c.collection.as_ref().and_then(|pc| pc.get("metadata")).cloned().unwrap_or(Value::Null);
        // Doplatek po úpravě počtu osob — vlastní platba.
        if let Some(rq) = meta.get("course_payment_request_id").filter(|v| crate::cart::project::truthy_js(v)).map(crate::body::js_string) {
            return on_supplement_captured(ctx, &rq, c.captured_at()).await;
        }
        // Platba přes starý (nahrazený) odkaz rezervace — částka nemusí odpovídat.
        if let Some(stale_id) = meta.get("course_reservation_id").and_then(Value::as_str).filter(|_| meta.get("course_payment_request_id").is_none()) {
            let stale = reservation(ctx, "id = $1", stale_id).await?;
            tracing::warn!("[kurzy] Platba dorazila přes starý (nahrazený) odkaz rezervace {stale_id} — částka nemusí odpovídat, vyřešte ručně.");
            let who = match &stale {
                Some(s) => format!("{} os. · {}{}", s.party_size, s.name, s.email.as_deref().filter(|e| !e.is_empty()).map(|e| format!(" <{e}>")).unwrap_or_default()),
                None => format!("Rezervace {stale_id}"),
            };
            let _ = notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("course-res-stale-payment:{stale_id}:{session}"),
                    title: format!("Kurzy: platba přes starý odkaz — {}", stale.as_ref().map(|s| s.name.clone()).unwrap_or_else(|| stale_id.to_string())),
                    description: Some(format!("{who}\nZákazník zaplatil přes platební odkaz, který mezitím nahradila změna počtu osob — zaplacená částka nemusí odpovídat aktuální ceně rezervace. Zkontrolujte prosím platbu v ComGate a srovnejte ručně (doplatek / vrácení).")),
                    audience: Some(Audience::Owner),
                    urgent: true,
                    ..Default::default()
                },
            )
            .await;
        }
        return Ok(());
    };
    let Some(t) = jc::term_by_id(ctx, &r.term_id).await? else {
        tracing::error!("[kurzy] Rezervace {} nemá termín — platbu nelze spárovat.", r.id);
        return Ok(());
    };
    let paid_at: DateTime<Utc> = c.captured_at().unwrap_or_else(Utc::now);
    let mark_paid = || async {
        sqlx::query("update course_reservation set payment_status = 'paid', paid_at = $2, updated_at = now() where id = $1").bind(&r.id).bind(paid_at).execute(&ctx.db).await?;
        anyhow::Ok(())
    };
    if r.status == "cancelled" || t.status == "cancelled" {
        if r.payment_status != "paid" {
            mark_paid().await?;
        }
        paid_cancelled(ctx, &r, &t).await;
        return Ok(());
    }
    let first = r.payment_status != "paid";
    if first {
        mark_paid().await?;
        jc::sync_course_money(ctx, &r.id).await;
        tracing::info!("[kurzy] Rezervace {} ({}) je zaplacená.", r.id, r.name);
        // Hodinový úklid mohl rezervaci zrušit mezi čtením a zápisem platby.
        if reservation(ctx, "id = $1", &r.id).await?.is_some_and(|x| x.status == "cancelled") {
            paid_cancelled(ctx, &r, &t).await;
            return Ok(());
        }
    }
    let Some(r) = reservation(ctx, "id = $1", &r.id).await? else { return Ok(()) };
    // Faktura napřed (odkaz do potvrzení); její chyba potvrzení nezastaví.
    let invoice = ensure_invoice(ctx, &r, &t).await;
    let stored_pdf: Option<String> = sqlx::query_scalar("select idoklad_pdf_url from course_reservation where id = $1").bind(&r.id).fetch_optional(&ctx.db).await?.flatten();
    let pdf = invoice.pdf_url.clone().or(stored_pdf);
    if let Err(e) = jc::send_confirmed_with(ctx, &r, &t, jc::Variant::Paid, pdf.as_deref(), None).await {
        tracing::error!("[kurzy] Potvrzení rezervace {} se nepodařilo odeslat: {e}", r.id);
    }
    if first {
        let _ = notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("course-res-paid:{}", r.id),
                title: format!("Kurzy: zaplacená rezervace — {}", r.name),
                description: Some(
                    [format!("{} · {}", t.title, jc::format_course_date(t.starts_at)), party_line(&r), "Zaplaceno předem kartou.".into(), photo_consent_line(r.consents.as_ref()).into()].join("\n"),
                ),
                audience: Some(Audience::Owner),
                email: true,
                ..Default::default()
            },
        )
        .await;
    }
    Ok(())
}

#[derive(Default)]
pub struct InvoiceResult {
    /// `created` | `exists` | `skipped` | `failed` (`CourseInvoiceResult.status`).
    pub status: &'static str,
    pub invoice_number: Option<String>,
    pub pdf_url: Option<String>,
    pub reason: Option<String>,
}

/// `ensureInvoiceForCourseReservation` — faktura za rezervaci (zaplacená), PDF do úložiště.
pub async fn ensure_invoice(ctx: &Ctx, r: &Reservation, t: &Term) -> InvoiceResult {
    let Some(cfg) = ctx.env.idoklad.as_ref() else {
        tracing::info!("[idoklad] Přeskakuji fakturu k rezervaci kurzu {} — IDOKLAD_CLIENT_ID/SECRET nejsou nastavené.", r.id);
        return InvoiceResult { status: "skipped", reason: Some("iDoklad není nakonfigurován.".into()), ..Default::default() };
    };
    let existing: Option<(Option<i64>, Option<String>, Option<String>)> =
        sqlx::query_as("select idoklad_invoice_id::int8, idoklad_invoice_number, idoklad_pdf_url from course_reservation where id = $1").bind(&r.id).fetch_optional(&ctx.db).await.ok().flatten();
    if let Some((Some(_), number, pdf)) = existing {
        return InvoiceResult { status: "exists", invoice_number: number, pdf_url: pdf, reason: None };
    }
    let c = Client { http: &ctx.http, cfg };
    let issued = async {
        let email = r.email.clone().unwrap_or_default().trim().to_string();
        let mut contact = if email.is_empty() { None } else { c.find_contact_by_email(&email).await? };
        if contact.is_none() {
            let country = c.find_country_id("cz").await.ok().flatten();
            let mut p = serde_json::Map::new();
            p.insert("CompanyName".into(), json!(if r.name.is_empty() { "Zákazník kurzu".to_string() } else { r.name.chars().take(200).collect::<String>() }));
            if !email.is_empty() {
                p.insert("Email".into(), json!(email.chars().take(254).collect::<String>()));
            }
            if let Some(ph) = r.phone.as_deref().filter(|p| !p.is_empty()) {
                p.insert("Mobile".into(), json!(ph.chars().take(20).collect::<String>()));
            }
            if let Some(cid) = country {
                p.insert("CountryId".into(), json!(cid));
            }
            contact = Some(c.create_contact(&Value::Object(p)).await?);
        }
        let defaults = c.invoice_default().await?;
        let options = c.payment_options().await.unwrap_or_default();
        let payment_option = super::invoice::payment_option_id(&options, false, defaults.get("PaymentOptionId"));
        let name: String = format!("{} — {}, {} os.", t.title, voucher_like_date(t.starts_at), r.party_size).chars().take(200).collect();
        let item = json!({
            "Name": name,
            "Amount": 1,
            "UnitPrice": crate::store::orders::custom::js(r.total_price),
            "PriceType": 0,
            "VatRateType": if cfg.vat_payer { 1 } else { 2 },
            "IsTaxMovement": false,
            "DiscountPercentage": 0,
            "ItemType": 0,
        });
        let today = super::legal::prague_date(Utc::now());
        let mut body = json!({
            "CurrencyId": defaults.get("CurrencyId").cloned().unwrap_or(Value::Null),
            "DateOfIssue": today,
            "DateOfTaxing": today,
            "DateOfMaturity": defaults.get("DateOfMaturity").and_then(Value::as_str).filter(|d| !d.is_empty()).map(str::to_string).unwrap_or_else(|| today.clone()),
            "Description": format!("Rezervace kurzu — {}", t.title),
            "DocumentSerialNumber": defaults.get("DocumentSerialNumber").cloned().unwrap_or(Value::Null),
            "IsEet": false,
            "IsIncomeTax": defaults.get("IsIncomeTax").filter(|v| !v.is_null()).cloned().unwrap_or(json!(true)),
            "Items": [item],
            "NumericSequenceId": cfg.numeric_sequence_id.map(|n| json!(n)).or_else(|| defaults.get("NumericSequenceId").cloned()).unwrap_or(Value::Null),
            "PartnerId": contact.and_then(|c| c.get("Id").cloned()).unwrap_or(Value::Null),
            "PaymentOptionId": payment_option.or_else(|| defaults.get("PaymentOptionId").cloned()).unwrap_or(Value::Null),
            "Note": "Vystaveno automaticky e-shopem Family of Move.",
        });
        if let Some(m) = body.as_object_mut() {
            m.retain(|_, v| !v.is_null());
        }
        c.create_invoice(&body).await
    }
    .await;
    let invoice = match issued {
        Ok(i) => i,
        Err(e) => {
            tracing::error!("[idoklad] Fakturu k rezervaci kurzu {} se nepodařilo vystavit: {}", r.id, e.message);
            let _ = notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("idoklad-course:{}", r.id),
                    title: "iDoklad: fakturu k rezervaci kurzu se nepodařilo vystavit".into(),
                    description: Some(format!("{} — {}: {}", r.name, t.title, e.message)),
                    audience: Some(Audience::Dev),
                    email: true,
                    ..Default::default()
                },
            )
            .await;
            return InvoiceResult { status: "failed", reason: Some(e.message.clone()), ..Default::default() };
        }
    };
    let iid = invoice.get("Id").and_then(Value::as_i64).unwrap_or(0);
    let number = invoice.get("DocumentNumber").and_then(Value::as_str).map(str::to_string);
    let _ = sqlx::query("update course_reservation set idoklad_invoice_id = $2, idoklad_invoice_number = $3, updated_at = now() where id = $1")
        .bind(&r.id)
        .bind(iid as i32)
        .bind(&number)
        .execute(&ctx.db)
        .await;
    tracing::info!("[idoklad] Faktura {} ({iid}) vystavena k rezervaci kurzu {}.", number.as_deref().unwrap_or(""), r.id);
    let paid_day = super::legal::prague_date(r.paid_at.unwrap_or_else(Utc::now));
    if let Err(e) = c.fully_pay_invoice(iid, &paid_day).await {
        tracing::warn!("[idoklad] Úhradu faktury {} k rezervaci {} se nepodařilo zapsat: {}", number.as_deref().unwrap_or(""), r.id, e.message);
    }
    let pdf = super::invoice::store_pdf(ctx, &c, iid, number.as_deref().unwrap_or(""), 1).await;
    if let Some(u) = &pdf {
        let _ = sqlx::query("update course_reservation set idoklad_pdf_url = $2, updated_at = now() where id = $1").bind(&r.id).bind(u).execute(&ctx.db).await;
    }
    InvoiceResult { status: "created", invoice_number: number, pdf_url: pdf, reason: None }
}

/// `formatPragueDate` — „28. 10. 2026“.
fn voucher_like_date(t: Option<DateTime<Utc>>) -> String {
    t.map(|t| super::vouchers::voucher_date(Some(&json!(crate::db::iso(t))), "cs")).unwrap_or_default()
}

// ── doplatek po změně počtu osob ───────────────────────────────────────────────

/// `onSupplementCaptured` — doplatek zaplacen: žádost `paid`, změna počtu osob platí
/// (`applyPaidCourseChange`), faktura na doplatek, potvrzení zákazníkovi, zpráva majitelce.
async fn on_supplement_captured(ctx: &Ctx, request_id: &str, captured_at: Option<DateTime<Utc>>) -> anyhow::Result<()> {
    let Some(request) = sqlx::query("select * from course_payment_request where id = $1 and deleted_at is null").bind(request_id).fetch_optional(&ctx.db).await?.as_ref().map(crate::db::row_json) else {
        return Ok(());
    };
    let first = request.get("status").and_then(Value::as_str) != Some("paid");
    if first {
        sqlx::query("update course_payment_request set status = 'paid', paid_at = $2, updated_at = now() where id = $1").bind(request_id).bind(captured_at.unwrap_or_else(Utc::now)).execute(&ctx.db).await?;
    }
    let applied = if first { crate::store::orders::course_money::apply_paid_change(ctx, &request).await } else { "noop" };
    let rid = request.get("reservation_id").and_then(Value::as_str).unwrap_or("").to_string();
    let money = crate::store::orders::course_money::sync_money(ctx, &rid).await;
    let Some(r) = reservation(ctx, "id = $1", &rid).await? else { return Ok(()) };
    let Some(t) = jc::term_by_id(ctx, &r.term_id).await? else { return Ok(()) };
    if !first || applied == "refunded" {
        return Ok(());
    }
    let amount = crate::provoz::customer_email::to_number(request.get("amount"));
    let js = |v: f64| crate::body::js_string(&crate::db::num_json(v));
    tracing::info!("[kurzy] Rezervace {}: doplatek {} Kč zaplacen.", r.id, js(amount));
    let overpaid = money.map(|(paid, _)| ((paid - r.total_price) * 100.0 + 0.5).floor() / 100.0).unwrap_or(0.0);
    let paid_request = sqlx::query("select * from course_payment_request where id = $1").bind(request_id).fetch_optional(&ctx.db).await?.as_ref().map(crate::db::row_json).unwrap_or(request.clone());
    let invoice = ensure_supplement_invoice(ctx, &paid_request, &r, &t).await;
    let mut fresh = r.clone();
    if let Some((paid, due)) = money {
        fresh.paid_amount = paid;
        fresh.amount_due = due;
    }
    let _ = jc::send_confirmed_change(ctx, &fresh, &t, jc::Variant::Paid, invoice.1.as_deref(), Some(format!("course-supplement-paid:{request_id}")), None).await;
    let invoice_line = match invoice.0 {
        "created" | "exists" => format!("Faktura na doplatek vystavena{}.", invoice.2.as_deref().map(|n| format!(" ({n})")).unwrap_or_default()),
        "skipped" => "iDoklad není nastavený — fakturu na doplatek vystavte ručně.".into(),
        _ => "Fakturu na doplatek se nepodařilo vystavit — vystavte ji prosím ručně.".into(),
    };
    let mut lines = vec![format!("{} · {}", t.title, jc::format_course_date(t.starts_at)), format!("{} os. · doplatek {} Kč kartou.", r.party_size, js(amount)), invoice_line];
    if overpaid > 0.0 {
        lines.push(format!("POZOR: zákazník má přeplaceno {} Kč (zaplatil nahrazený doplatek) — vraťte prosím rozdíl.", js(overpaid)));
    }
    let _ = notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key: format!("course-supplement-paid:{request_id}"),
            title: format!("Kurzy: doplatek zaplacen — {}", r.name),
            description: Some(lines.join("\n")),
            audience: Some(Audience::Owner),
            urgent: overpaid > 0.0,
            ..Default::default()
        },
    )
    .await;
    Ok(())
}

/// `ensureInvoiceForCourseSupplement` → (stav, PDF, číslo faktury).
async fn ensure_supplement_invoice(ctx: &Ctx, request: &serde_json::Map<String, Value>, r: &Reservation, t: &Term) -> (&'static str, Option<String>, Option<String>) {
    let Some(cfg) = ctx.env.idoklad.as_ref() else { return ("skipped", None, None) };
    let rq = request.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    if request.get("idoklad_invoice_id").is_some_and(|v| !v.is_null()) {
        return ("exists", request.get("idoklad_pdf_url").and_then(Value::as_str).map(str::to_string), request.get("idoklad_invoice_number").and_then(Value::as_str).map(str::to_string));
    }
    let amount = crate::provoz::customer_email::to_number(request.get("amount"));
    let party = crate::provoz::customer_email::to_number(request.get("party_size")).trunc() as i64;
    let original: Option<String> = sqlx::query_scalar("select idoklad_invoice_number from course_reservation where id = $1").bind(&r.id).fetch_optional(&ctx.db).await.ok().flatten().flatten();
    let c = Client { http: &ctx.http, cfg };
    let issued = async {
        let email = r.email.clone().unwrap_or_default().trim().to_string();
        let mut contact = if email.is_empty() { None } else { c.find_contact_by_email(&email).await? };
        if contact.is_none() {
            let country = c.find_country_id("cz").await.ok().flatten();
            let mut p = serde_json::Map::new();
            p.insert("CompanyName".into(), json!(if r.name.is_empty() { "Zákazník kurzu".to_string() } else { r.name.chars().take(200).collect::<String>() }));
            if !email.is_empty() {
                p.insert("Email".into(), json!(email.chars().take(254).collect::<String>()));
            }
            if let Some(ph) = r.phone.as_deref().filter(|p| !p.is_empty()) {
                p.insert("Mobile".into(), json!(ph.chars().take(20).collect::<String>()));
            }
            if let Some(cid) = country {
                p.insert("CountryId".into(), json!(cid));
            }
            contact = Some(c.create_contact(&Value::Object(p)).await?);
        }
        let defaults = c.invoice_default().await?;
        let options = c.payment_options().await.unwrap_or_default();
        let payment_option = super::invoice::payment_option_id(&options, false, defaults.get("PaymentOptionId"));
        let name: String = format!("Doplatek — {}, {}: navýšení na {party} os.", t.title, voucher_like_date(t.starts_at)).chars().take(200).collect();
        let item = json!({
            "Name": name,
            "Amount": 1,
            "UnitPrice": crate::store::orders::custom::js(amount),
            "PriceType": 0,
            "VatRateType": if cfg.vat_payer { 1 } else { 2 },
            "IsTaxMovement": false,
            "DiscountPercentage": 0,
            "ItemType": 0,
        });
        let today = super::legal::prague_date(Utc::now());
        let mut body = json!({
            "CurrencyId": defaults.get("CurrencyId").cloned().unwrap_or(Value::Null),
            "DateOfIssue": today,
            "DateOfTaxing": today,
            "DateOfMaturity": defaults.get("DateOfMaturity").and_then(Value::as_str).filter(|d| !d.is_empty()).map(str::to_string).unwrap_or_else(|| today.clone()),
            "Description": format!("Doplatek kurzu {}", t.title).chars().take(200).collect::<String>(),
            "DocumentSerialNumber": defaults.get("DocumentSerialNumber").cloned().unwrap_or(Value::Null),
            "IsEet": false,
            "IsIncomeTax": defaults.get("IsIncomeTax").filter(|v| !v.is_null()).cloned().unwrap_or(json!(true)),
            "Items": [item],
            "NumericSequenceId": cfg.numeric_sequence_id.map(|n| json!(n)).or_else(|| defaults.get("NumericSequenceId").cloned()).unwrap_or(Value::Null),
            "PartnerId": contact.and_then(|c| c.get("Id").cloned()).unwrap_or(Value::Null),
            "PaymentOptionId": payment_option.or_else(|| defaults.get("PaymentOptionId").cloned()).unwrap_or(Value::Null),
            "Note": format!("Doplatek k rezervaci kurzu. Původní faktura: {}. Vystaveno automaticky e-shopem Family of Move.", original.as_deref().unwrap_or("—")),
        });
        if let Some(m) = body.as_object_mut() {
            m.retain(|_, v| !v.is_null());
        }
        c.create_invoice(&body).await
    }
    .await;
    let invoice = match issued {
        Ok(i) => i,
        Err(e) => {
            tracing::error!("[idoklad] Fakturu k doplatku rezervace {} se nepodařilo vystavit: {}", r.id, e.message);
            let _ = notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("idoklad-course-supplement:{rq}"),
                    title: "iDoklad: fakturu k doplatku kurzu se nepodařilo vystavit".into(),
                    description: Some(format!("{} — {}, doplatek {} Kč: {}", r.name, t.title, crate::body::js_string(&crate::db::num_json(amount)), e.message)),
                    audience: Some(Audience::Dev),
                    email: true,
                    ..Default::default()
                },
            )
            .await;
            return ("failed", None, None);
        }
    };
    let iid = invoice.get("Id").and_then(Value::as_i64).unwrap_or(0);
    let number = invoice.get("DocumentNumber").and_then(Value::as_str).map(str::to_string);
    let _ = sqlx::query("update course_payment_request set idoklad_invoice_id = $2, idoklad_invoice_number = $3, updated_at = now() where id = $1")
        .bind(&rq)
        .bind(iid as i32)
        .bind(&number)
        .execute(&ctx.db)
        .await;
    tracing::info!("[idoklad] Faktura {} vystavena k doplatku rezervace kurzu {}.", number.as_deref().unwrap_or(""), r.id);
    let paid_at = request.get("paid_at").and_then(Value::as_str).and_then(|v| DateTime::parse_from_rfc3339(v).ok()).map(|d| d.with_timezone(&Utc)).unwrap_or_else(Utc::now);
    if let Err(e) = c.fully_pay_invoice(iid, &super::legal::prague_date(paid_at)).await {
        tracing::warn!("[idoklad] Úhradu faktury {} (doplatek) se nepodařilo zapsat: {}", number.as_deref().unwrap_or(""), e.message);
    }
    let pdf = super::invoice::store_pdf(ctx, &c, iid, number.as_deref().unwrap_or(""), 1).await;
    if let Some(u) = &pdf {
        let _ = sqlx::query("update course_payment_request set idoklad_pdf_url = $2, updated_at = now() where id = $1").bind(&rq).bind(u).execute(&ctx.db).await;
    }
    ("created", pdf, number)
}
