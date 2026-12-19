//! Texty e-mailů a protokolu modulu „Reklamace a zrušení“ v jazyce objednávky
//! (`backend/src/lib/claims/email-copy.ts`, admin strana).
//!
//! E-maily jdou jen česky a anglicky (`emailLocaleOf` → `collapseLocale`), proto je tu jen
//! angličtina. Česky každá funkce vrací PŘESNĚ to, co dosavadní česká funkce. Volný text
//! od lidí (důvod zákazníka, poznámka majitelky, pokyny z nastavení) se nepřekládá.

use serde_json::Value;

use super::admin::{kind_label, refund_line_text, refund_method_label};
use crate::{
    db::row_json,
    provoz::{
        customer_email::{self as ce, localized_line_title, to_number},
        Ctx,
    },
    store::orders::claims::rules::{damage_cause_sentence, line_items_text, money_min0, request_refunds, resolution_label, s, stored_refund_account},
};

/// `ClaimEmailContext` — jazyk objednávky a její řádky (pro překlad názvů).
pub struct EmailCtx {
    pub locale: &'static str,
    /// Řádky objednávky (`items.id/title/product_title/variant_title/thumbnail/metadata`).
    pub items: Vec<Value>,
}

impl EmailCtx {
    pub fn czech() -> Self {
        EmailCtx { locale: "cs", items: vec![] }
    }

    pub fn cs(&self) -> bool {
        self.locale != "en"
    }

    pub fn item(&self, id: Option<&str>) -> Option<&Value> {
        let id = id?;
        self.items.iter().find(|i| s(i, "id") == Some(id))
    }

    /// `titleOf(lineItemId, czech)` — překlad názvu řádku; snímek řádku je autorita,
    /// když se překlad neliší od dnešního českého názvu.
    pub fn title_of(&self, id: Option<&str>, czech: &str) -> String {
        let Some(item) = self.item(id) else { return czech.to_string() };
        if self.cs() {
            return czech.to_string();
        }
        let translated = localized_line_title(item, self.locale);
        let original = item.get("product_title").filter(|v| !v.is_null()).or_else(|| item.get("title")).and_then(Value::as_str).unwrap_or("").trim().to_string();
        if !translated.is_empty() && translated != original { translated } else { czech.to_string() }
    }
}

/// `loadClaimEmailContext(orderId)` — nikdy nevyhodí: bez objednávky česky.
pub async fn load(ctx: &Ctx, order_id: Option<&str>) -> EmailCtx {
    let Some(order_id) = order_id.filter(|o| !o.is_empty()) else { return EmailCtx::czech() };
    let Some(src) = ce::order_locale_source(ctx, order_id).await else { return EmailCtx::czech() };
    let locale = ce::email_locale_of(&src);
    let items = sqlx::query(
        r#"select li.id, li.title, li.product_title, li.variant_title, li.thumbnail, li.metadata, li.variant_id, li.product_id
             from "order" o
             join order_item oi on oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where o.id = $1"#,
    )
    .bind(order_id)
    .fetch_all(&ctx.db)
    .await
    .map(|rows| rows.iter().map(|r| Value::Object(row_json(r))).collect())
    .unwrap_or_default();
    EmailCtx { locale, items }
}

/// `money` z email-copy — `Intl` bez povinných haléřů.
fn money(amount: f64, currency: &str, locale: &str) -> String {
    money_min0(amount, currency, locale)
}

/// `claimKindText`.
pub fn claim_kind_text(kind: Option<&str>, locale: &str) -> String {
    if locale != "en" {
        return kind_label(kind).into();
    }
    match kind {
        Some("reklamace") => "Complaint",
        Some("vraceni") => "Return of goods",
        Some("odstoupeni") => "Withdrawal from the contract",
        Some("uprava") => "Refund of the difference after an order change",
        Some("zruseni_zakazky") => "Cancellation of the commission",
        _ => "Refund request",
    }
    .into()
}

/// `claimResolutionText` — neznámé → "".
pub fn claim_resolution_text(v: Option<&str>, locale: &str) -> String {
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

/// `claimDamageSentence`.
pub fn claim_damage_sentence(cause: Option<&str>, locale: &str) -> Option<String> {
    if locale != "en" {
        return damage_cause_sentence(cause).map(String::from);
    }
    match cause {
        Some("carrier") => Some("Damaged in transit — the parcel arrived damaged. The seller is responsible for the damage and deals with the carrier herself.".into()),
        Some("damaged") => Some("Damaged piece — visible damage to the goods (photos attached to the request).".into()),
        _ => None,
    }
}

/// `decisionOutcomeText(request, czech, locale)`.
pub fn decision_outcome_text(r: &Value, czech: &str, locale: &str) -> String {
    if locale != "en" {
        return czech.to_string();
    }
    match s(r, "status") {
        Some("rejected") => "Rejected".into(),
        Some("cancelled") => "Request withdrawn".into(),
        _ => match claim_resolution_text(s(r, "resolution"), locale).as_str() {
            "" => "Approved".into(),
            l => format!("Approved — {l}"),
        },
    }
}

/// `approvedDeadlineText`.
pub fn approved_deadline_text(kind: Option<&str>, resolution: &str, nothing_to_return: bool, nothing_to_refund: bool, locale: &str) -> String {
    let en = locale == "en";
    if nothing_to_return {
        return if nothing_to_refund {
            nothing_paid_text(locale)
        } else if en {
            "we will refund the money within 14 days".into()
        } else {
            "peníze vrátíme do 14 dnů".into()
        };
    }
    if kind == Some("reklamace") {
        return if en { "we will settle it within 30 days from the date the complaint was made" } else { "vyřídíme do 30 dnů od uplatnění reklamace" }.into();
    }
    if resolution == "discount" {
        if en { "we will refund part of the price within 14 days" } else { "část ceny vrátíme do 14 dnů" }.into()
    } else if en {
        "we will refund the money within 14 days of receiving the goods".into()
    } else {
        "peníze vrátíme do 14 dnů od přijetí zboží".into()
    }
}

/// `nothingPaidText`.
pub fn nothing_paid_text(locale: &str) -> String {
    if locale == "en" { "nothing was paid — there is nothing to refund" } else { "nebylo zaplaceno — není co vracet" }.into()
}

/// `returnMethodText`.
pub fn return_method_text(locale: &str) -> &'static str {
    if locale == "en" { "By post to the studio's address" } else { "Zásilka na adresu provozovny" }
}

/// `refundMethodLabelIn` (`decidedRefundMethodText`).
pub fn refund_method_label_in(method: Option<&str>, account: Option<&Value>, locale: &str) -> String {
    if locale != "en" {
        return refund_method_label(method, account);
    }
    if method == Some("comgate") {
        return "the same way you paid (via ComGate) — in your account within 3–5 working days".into();
    }
    match stored_refund_account(account) {
        Some(d) => format!("by bank transfer to your account {d}"),
        None => "by bank transfer to your account (if we don't have your account number yet, we'll get in touch)".into(),
    }
}

/// `creditNotePrefix`.
pub fn credit_note_prefix(locale: &str) -> &'static str {
    if locale == "en" { "Credit note (corrective tax document)" } else { "Opravný daňový doklad (dobropis)" }
}

/// Výchozí české provedení — v cizojazyčném řádku nic neříká.
fn default_variant(v: &str) -> bool {
    regex::Regex::new(r"(?i)^(standardní|výchozí|default(\s+variant)?)$").expect("regex").is_match(v.trim())
}

/// `claimItemsTextIn` — položky v jazyce e-mailu, jinak text zákazníka.
pub fn claim_items_text_in(r: &Value, ec: &EmailCtx) -> Option<String> {
    let formatted = if ec.cs() {
        line_items_text(r.get("line_items"))
    } else {
        let list = crate::store::orders::claims::rules::claim_line_items_of(r.get("line_items"));
        (!list.is_empty()).then(|| {
            list.iter()
                .map(|it| {
                    let mut parts = vec![ec.title_of(s(it, "line_item_id"), s(it, "title").unwrap_or(""))];
                    if let Some(vt) = s(it, "variant_title").filter(|v| !default_variant(v)) {
                        parts.push(vt.to_string());
                    }
                    parts.push(format!("{} pcs", crate::body::js_string(it.get("quantity").unwrap_or(&Value::Null))));
                    parts.push(money(to_number(it.get("total")), s(it, "currency_code").unwrap_or("czk"), "en"));
                    parts.into_iter().filter(|p| !p.trim().is_empty()).collect::<Vec<_>>().join(" · ")
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
    };
    formatted.or_else(|| s(r, "items").map(str::trim).filter(|t| !t.is_empty()).map(String::from))
}

/// `refundLineIn` (anglicky).
fn refund_line_en(line: &Value, currency: &str, ec: &EmailCtx) -> String {
    let ty = s(line, "type").unwrap_or("");
    let title = s(line, "title");
    let t = match ty {
        "custom" => format!("Refund — {}", title.unwrap_or("amount")),
        "shipping" => match title.unwrap_or("Poštovné a balné") {
            "Poštovné a balné" => "Postage and packaging".to_string(),
            "Poštovné" => "Postage".to_string(),
            raw => raw.to_string(),
        },
        "component" => format!("{} (part of a set)", title.unwrap_or("")).trim().to_string(),
        _ => ec.title_of(s(line, "line_item_id"), title.unwrap_or("")),
    };
    let q = to_number(line.get("quantity"));
    let mut parts = vec![t];
    if matches!(ty, "item" | "component") && q > 0.0 {
        parts.push(format!("{} pcs", crate::body::js_string(&crate::db::num_json(q))));
    }
    parts.push(money(to_number(line.get("amount")), currency, "en"));
    parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ")
}

/// `refundLinesTextIn`.
pub fn refund_lines_text_in(lines: &[Value], currency: &str, ec: &EmailCtx) -> Option<String> {
    if ec.cs() {
        return super::admin::refund_lines_text(lines, currency);
    }
    (!lines.is_empty()).then(|| lines.iter().map(|l| refund_line_en(l, currency, ec)).collect::<Vec<_>>().join("\n"))
}

/// `requestRefundLinesTextIn`.
pub fn request_refund_lines_text_in(r: &Value, currency: &str, ec: &EmailCtx) -> Option<String> {
    let lines: Vec<Value> = request_refunds(r).iter().flat_map(|e| e.get("lines").and_then(Value::as_array).cloned().unwrap_or_default()).collect();
    refund_lines_text_in(&lines, currency, ec)
}

/// Řádek refundace do protokolu v jazyce objednávky.
pub fn refund_line_text_in(line: &Value, currency: &str, ec: &EmailCtx) -> String {
    if ec.cs() { refund_line_text(line, currency) } else { refund_line_en(line, currency, ec) }
}

/// `approvedSubject`.
pub fn approved_subject(kind: Option<&str>, locale: &str) -> &'static str {
    match (kind == Some("reklamace"), locale == "en") {
        (true, true) => "Your complaint has been accepted",
        (true, false) => "Reklamace uznána",
        (false, true) => "Your return has been approved",
        (false, false) => "Vrácení schváleno",
    }
}

/// `rejectedSubject`.
pub fn rejected_subject(kind: Option<&str>, locale: &str) -> &'static str {
    match (kind == Some("reklamace"), locale == "en") {
        (true, true) => "We're unable to accept your complaint",
        (true, false) => "Reklamaci nemůžeme uznat",
        (false, true) => "We're unable to accept your return request",
        (false, false) => "Žádost o vrácení nemůžeme přijmout",
    }
}

/// `resolvedSubject`.
pub fn resolved_subject(kind: Option<&str>, locale: &str) -> &'static str {
    let en = locale == "en";
    match kind {
        Some("reklamace") => if en { "Your complaint has been settled — confirmation" } else { "Reklamace je vyřízená — potvrzení" },
        Some("uprava") => if en { "We've refunded the difference after your order change" } else { "Rozdíl po úpravě objednávky jsme vám vrátili" },
        _ => if en { "Your return has been completed — confirmation" } else { "Vrácení je vyřízené — potvrzení" },
    }
}

/// `formatDate(x, locale)` v e-mailu — cs „5. 12. 2026“, en „05/12/2026“ (Praha).
pub fn email_date(t: chrono::DateTime<chrono::Utc>, locale: &str) -> String {
    crate::jobs::privacy::email_date(t, locale)
}

/// `formatMoney(x, měna, locale)` v e-mailu.
pub fn email_money(amount: f64, currency: &str, locale: &str) -> String {
    ce::format_money(amount, Some(currency), locale)
}
