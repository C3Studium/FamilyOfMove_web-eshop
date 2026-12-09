//! Společné kusy admin rout modulu (`lib/claims/admin.ts`): regenerace protokolu, základ
//! dat e-mailů, potvrzení o vyřízení, refundace ve tvaru pro protokol a e-mail.
//!
//! Texty v jazyce objednávky (`copy.rs` = `email-copy.ts`; česky beze změny).

use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};

use super::{
    copy::{self, EmailCtx},
    request,
};
use crate::{
    provoz::{
        customer_email::{self as ce, to_number},
        Ctx,
    },
    store::orders::{
        access::sign_order_token,
        claims::{
            protocol,
            rules::{line_items_text, money_min0, request_refunded_total, request_refunds, resolution_label, round2, s, to_date},
        },
    },
};

/// Řetězec, nebo `None` pro prázdný / chybějící.
pub fn text(v: &Value, k: &str) -> Option<String> {
    s(v, k).map(str::trim).filter(|t| !t.is_empty()).map(String::from)
}

/// `kindLabel`.
pub fn kind_label(kind: Option<&str>) -> &'static str {
    match kind {
        Some("reklamace") => "Reklamace",
        Some("vraceni") => "Vrácení zboží",
        Some("odstoupeni") => "Odstoupení od smlouvy",
        Some("uprava") => "Vrácení rozdílu po úpravě objednávky",
        Some("zruseni_zakazky") => "Zrušení zakázky",
        _ => "Žádost o vrácení",
    }
}

/// `claimItemsText` — `line_items` slovy, jinak starý text zákazníka.
pub fn claim_items_text(r: &Value) -> Option<String> {
    line_items_text(r.get("line_items")).or_else(|| text(r, "items"))
}

/// `formatMoney(x, měna)` v e-mailu (2 desetinná místa).
pub fn fmt(amount: f64, currency: &str) -> String {
    ce::format_money(amount, Some(currency), "cs")
}

/// `decisionOutcome`.
pub fn decision_outcome(r: &Value) -> String {
    match s(r, "status") {
        Some("rejected") => "Zamítnuto".into(),
        Some("cancelled") => "Žádost stornována".into(),
        _ => match resolution_label(s(r, "resolution")) {
            "" => "Schváleno".into(),
            l => format!("Schváleno — {l}"),
        },
    }
}

/// `refundLineText` (česky, částka bez povinných haléřů).
pub fn refund_line_text(line: &Value, currency: &str) -> String {
    let ty = s(line, "type").unwrap_or("");
    let title = s(line, "title");
    let t = match ty {
        "custom" => format!("Vrácení — {}", title.unwrap_or("částka")),
        "shipping" => title.unwrap_or("Poštovné a balné").to_string(),
        "component" => format!("{} (komponenta balíčku)", title.unwrap_or("Komponenta")),
        _ => title.unwrap_or("Položka").to_string(),
    };
    let q = to_number(line.get("quantity"));
    let mut parts = vec![t];
    if matches!(ty, "item" | "component") && q > 0.0 {
        parts.push(format!("{} ks", crate::body::js_string(&crate::db::num_json(q))));
    }
    parts.push(money_min0(to_number(line.get("amount")), currency, "cs"));
    parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ")
}

/// `refundLinesText`.
pub fn refund_lines_text(lines: &[Value], currency: &str) -> Option<String> {
    (!lines.is_empty()).then(|| lines.iter().map(|l| refund_line_text(l, currency)).collect::<Vec<_>>().join("\n"))
}

/// `creditNoteText`.
pub fn credit_note_text(cn: &Value) -> Option<String> {
    let st = s(cn, "status");
    match (st, text(cn, "number"), text(cn, "reason")) {
        (Some("issued" | "exists"), Some(n), _) => Some(format!("č. {n}")),
        (Some("skipped"), _, Some(r)) => Some(r),
        _ => None,
    }
}

/// `protocolRefundsOf`.
pub fn protocol_refunds_of(r: &Value, currency: &str) -> Vec<protocol::Refund> {
    request_refunds(r)
        .iter()
        .map(|e| protocol::Refund {
            amount: to_number(e.get("amount")),
            currency: currency.to_string(),
            method: s(e, "method").unwrap_or("manual").to_string(),
            at: to_date(e.get("at")).unwrap_or_else(Utc::now),
            note: text(e, "note"),
            lines: e.get("lines").and_then(Value::as_array).filter(|a| !a.is_empty()).map(|a| a.iter().map(|l| refund_line_text(l, currency)).collect()),
            credit_note: e.get("credit_note").filter(|c| c.is_object()).and_then(credit_note_text),
        })
        .collect()
}

/// `refundMethodLabel` (česky).
pub fn refund_method_label(method: Option<&str>, account: Option<&Value>) -> String {
    if method == Some("comgate") {
        return "stejnou cestou, jakou jste platili (přes ComGate) — na účtu do 3–5 pracovních dnů".into();
    }
    match crate::store::orders::claims::rules::stored_refund_account(account) {
        Some(d) => format!("převodem na váš účet {d}"),
        None => "převodem na váš účet (pokud číslo účtu ještě nemáme, ozveme se vám)".into(),
    }
}

/// `refundMethodLabelIn` (`decidedRefundMethodText`) — způsob vrácení v jazyce e-mailu.
pub fn refund_method_label_in(method: Option<&str>, account: Option<&Value>, locale: &str) -> String {
    let czech = refund_method_label(method, account);
    if locale == "cs" {
        return czech;
    }
    let pick = |sk: &str, pl: &str, de: &str, en: &str| -> String {
        match locale {
            "sk" => sk,
            "pl" => pl,
            "de" => de,
            _ => en,
        }
        .to_string()
    };
    if method == Some("comgate") {
        return pick(
            "rovnakou cestou, akou ste platili (cez ComGate) — na účte do 3–5 pracovných dní",
            "tą samą drogą, którą Państwo płacili (przez ComGate) — na koncie w ciągu 3–5 dni roboczych",
            "auf demselben Weg, auf dem Sie bezahlt haben (über ComGate) – auf Ihrem Konto innerhalb von 3–5 Werktagen",
            "the same way you paid (via ComGate) — in your account within 3–5 working days",
        );
    }
    match crate::store::orders::claims::rules::stored_refund_account(account) {
        Some(d) => pick(&format!("prevodom na váš účet {d}"), &format!("przelewem na Państwa konto {d}"), &format!("per Überweisung auf Ihr Konto {d}"), &format!("by bank transfer to your account {d}")),
        None => pick(
            "prevodom na váš účet (ak číslo účtu ešte nemáme, ozveme sa vám)",
            "przelewem na Państwa konto (jeśli nie mamy jeszcze numeru konta, odezwiemy się)",
            "per Überweisung auf Ihr Konto (falls uns Ihre Kontonummer noch fehlt, melden wir uns)",
            "by bank transfer to your account (if we don't have your account number yet, we'll get in touch)",
        ),
    }
}

/// `creditNoteEmailData` — poslední refundace s výsledkem dobropisu, nebo `override`.
pub fn credit_note_email_data(refunds: &[Value], over: Option<&Value>, locale: &str) -> Map<String, Value> {
    let mut out = Map::new();
    let cn = over.cloned().or_else(|| refunds.iter().rev().find_map(|r| r.get("credit_note").filter(|c| c.is_object()).cloned()));
    let Some(cn) = cn else { return out };
    match (s(&cn, "status"), text(&cn, "number"), text(&cn, "reason")) {
        (Some("issued" | "exists"), Some(n), _) => {
            out.insert("creditNoteNumber".into(), json!(n));
            if let Some(u) = text(&cn, "pdf_url") {
                out.insert("creditNoteUrl".into(), json!(u));
            }
        }
        (Some("skipped"), _, Some(r)) => {
            out.insert("creditNoteNote".into(), json!(format!("{}: {r}", copy::credit_note_prefix(locale))));
        }
        _ => {}
    }
    out
}

/// `orderClaimsUrl`.
pub fn claims_url(ctx: &Ctx, order_id: &str) -> String {
    let base = ce::storefront_base(ctx);
    if base.is_empty() || order_id.is_empty() {
        String::new()
    } else {
        format!("{base}/order/{order_id}/claims?token={}", sign_order_token(&ctx.cfg, order_id))
    }
}

/// `claimEmailBase(request, protocolUrl, kontext)` v jazyce objednávky (`ec`).
pub fn claim_email_base(ctx: &Ctx, r: &Value, protocol_url: Option<&str>, ec: &EmailCtx) -> Map<String, Value> {
    let mut d = Map::new();
    let order_id = s(r, "order_id").unwrap_or("");
    if let Some(n) = text(r, "customer_name") {
        d.insert("customerName".into(), json!(n));
    }
    d.insert("orderNumber".into(), json!(format!("#{}", s(r, "order_display_id").unwrap_or(""))));
    d.insert("kind".into(), r.get("kind").cloned().unwrap_or(Value::Null));
    d.insert("resolution".into(), r.get("resolution").cloned().unwrap_or(Value::Null));
    let label = copy::claim_resolution_text(s(r, "resolution"), ec.locale);
    if !label.is_empty() {
        d.insert("resolutionLabel".into(), json!(label));
    }
    if let Some(i) = copy::claim_items_text_in(r, ec) {
        d.insert("items".into(), json!(i));
    }
    match s(r, "damage_cause") {
        Some("carrier") => {
            d.insert("carrierDamage".into(), json!(true));
        }
        Some("damaged") => {
            d.insert("damagedItem".into(), json!(true));
        }
        _ => {}
    }
    let link = ce::order_link(ctx, order_id);
    if !link.is_empty() {
        d.insert("orderLink".into(), json!(link));
    }
    let claims = claims_url(ctx, order_id);
    if !claims.is_empty() {
        d.insert("claimsUrl".into(), json!(claims));
    }
    if let Some(u) = protocol_url.filter(|u| !u.is_empty()) {
        d.insert("protocolUrl".into(), json!(u));
    }
    // Jazyk do `data` rovnou — opakované odeslání z /prehled/emaily jde stejně.
    if !ec.cs() {
        d.insert("locale".into(), json!(ec.locale));
    }
    d
}

pub struct Regen {
    pub outcome: String,
    pub note: Option<String>,
    pub decided_at: DateTime<Utc>,
    pub confirmation: bool,
    pub refunds: Vec<protocol::Refund>,
}

/// `regenerateProtocol` — protokol se stavem vyřízení; uloží nový odkaz na žádost.
pub async fn regenerate_protocol(ctx: &Ctx, r: &Value, o: Regen) -> Option<String> {
    let created = to_date(r.get("created_at")).unwrap_or(o.decided_at);
    let number = text(r, "protocol_number").unwrap_or_else(|| {
        let prefix = match s(r, "kind") {
            Some("odstoupeni") => "ODS",
            Some("vraceni") => "VRA",
            Some("zruseni_zakazky") => "ZAK",
            _ => "REK",
        };
        format!("{prefix}-{}-{}", chrono::Datelike::year(&created), s(r, "order_display_id").unwrap_or(""))
    });
    let kind = s(r, "kind");
    // Protokol v jazyce objednávky; v cizím jazyce se výsledek a řádky refundací skládají
    // znovu z žádosti (volající je posílá česky).
    let ec = copy::load(ctx, s(r, "order_id")).await;
    let entries = request_refunds(r);
    let refunds: Vec<protocol::Refund> = o
        .refunds
        .into_iter()
        .enumerate()
        .map(|(i, mut refund)| {
            if ec.cs() {
                return refund;
            }
            if let Some(lines) = entries.get(i).and_then(|e| e.get("lines")).and_then(Value::as_array).filter(|a| !a.is_empty()) {
                refund.lines = Some(lines.iter().map(|l| copy::refund_line_text_in(l, &refund.currency, &ec)).collect());
            }
            refund.credit_note = refund.credit_note.map(|c| match c.strip_prefix("č. ") {
                Some(rest) => format!("No. {rest}"),
                None => c,
            });
            refund
        })
        .collect();
    let outcome = copy::decision_outcome_text(r, &o.outcome, ec.locale);
    let data = protocol::Data {
        locale: ec.locale,
        number: number.clone(),
        kind: kind.map(String::from),
        order_display_id: s(r, "order_display_id").unwrap_or("").to_string(),
        customer_name: text(r, "customer_name"),
        email: s(r, "email").unwrap_or("").to_string(),
        created_at: created,
        reason: s(r, "reason").unwrap_or("").to_string(),
        items: copy::claim_items_text_in(r, &ec),
        damage_cause: copy::claim_damage_sentence(s(r, "damage_cause"), ec.locale),
        requested_resolution: if kind == Some("reklamace") { Some(copy::claim_resolution_text(s(r, "requested_resolution"), ec.locale)).filter(|l| !l.is_empty()) } else { None },
        resolution: Some((outcome, o.note, o.decided_at)),
        refunds,
        confirmation: o.confirmation,
    };
    let url = protocol::build_and_store(ctx, &data).await;
    if let Some(u) = &url {
        let mut p = Map::new();
        p.insert("protocol_url".into(), json!(u));
        p.insert("protocol_number".into(), json!(number));
        let _ = request::update(&ctx.db, s(r, "id").unwrap_or(""), p).await;
    }
    url
}

/// `sendResolvedEmail` — „Potvrzení o vyřízení“ (jazyk objednávky).
pub async fn send_resolved_email(ctx: &Ctx, r: &Value, protocol_url: Option<&str>, currency: &str, note: Option<&str>, credit_note: Option<&Value>) {
    let total = request_refunded_total(r);
    let refunds = request_refunds(r);
    let ec = copy::load(ctx, s(r, "order_id")).await;
    let locale = ec.locale;
    let mut data = Map::new();
    data.insert("subject".into(), json!(copy::resolved_subject(s(r, "kind"), locale)));
    data.extend(claim_email_base(ctx, r, protocol_url, &ec));
    data.insert("resolvedAt".into(), json!(copy::email_date(to_date(r.get("resolved_at")).unwrap_or_else(Utc::now), locale)));
    if total > 0.0 {
        data.insert("refundAmount".into(), json!(copy::email_money(total, currency, locale)));
        data.insert("refundMethod".into(), json!(copy::refund_method_label_in(s(r, "refund_method"), r.get("refund_account"), locale)));
        if let Some(l) = copy::request_refund_lines_text_in(r, currency, &ec) {
            data.insert("refundLines".into(), json!(l));
        }
        data.extend(credit_note_email_data(&refunds, credit_note, locale));
    }
    if let Some(n) = note.filter(|n| !n.is_empty()) {
        data.insert("note".into(), json!(n));
    }
    let id = s(r, "id").unwrap_or("");
    let _ = ce::send_customer_email(
        ctx,
        ce::CustomerEmail {
            template: "return-resolved".into(),
            to: s(r, "email").map(String::from),
            key: format!("return-resolved:{id}"),
            data,
            order_id: s(r, "order_id").map(String::from),
            locale: Some(locale),
        },
    )
    .await
    .map_err(|e| tracing::warn!("[emails] return-resolved {id}: {e:#}"));
}

/// Součet refundací žádosti (`round2`).
pub fn refunds_sum(refunds: &[Value]) -> f64 {
    round2(refunds.iter().map(|e| to_number(e.get("amount"))).sum())
}
