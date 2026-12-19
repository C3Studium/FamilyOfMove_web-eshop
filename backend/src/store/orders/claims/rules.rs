//! Čistá pravidla modulu „Reklamace a zrušení“ — `backend/src/lib/claims/`:
//! `constants.ts`, `line-items.ts`, `withdrawal.ts` (lhůta od převzetí, svátky, texty),
//! `refund-account.ts` (číslo účtu, mod 11 / IBAN), `refund-rules.ts` a `money.ts`
//! (zachyceno, odesláno), `made-to-order.ts`, `context.ts` (brána odstoupení).
//!
//! Objednávka i položky jsou JSON ve tvaru `query.graph` (jako v TS), ať se funkce
//! čtou stejně jako originál.

use chrono::{DateTime, Datelike, Duration, NaiveDate, TimeZone, Utc};
use serde_json::{json, Value};

use crate::{
    jobs::cas::{cs_money, en_money, prague},
    provoz::customer_email::{line_quantity_of, to_number},
};

pub const MONEY_EPSILON: f64 = 0.005;

/// `round2` (`Math.round(x * 100) / 100` — JS zaokrouhluje .5 nahoru).
pub fn round2(v: f64) -> f64 {
    (v * 100.0 + 0.5).floor() / 100.0
}

/// JS pravdivost.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

pub fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn arr<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

// ── constants.ts ───────────────────────────────────────────────────────────────

pub fn is_claim_kind(k: Option<&str>) -> bool {
    matches!(k, Some("reklamace" | "vraceni" | "odstoupeni"))
}

pub fn is_open_status(s: Option<&str>) -> bool {
    matches!(s, Some("pending" | "approved" | "received"))
}

pub fn blocks_new_claim(r: &Value) -> bool {
    is_open_status(s(r, "status")) && s(r, "kind") != Some("uprava")
}

pub fn blocks_withdrawal(r: &Value) -> bool {
    let kind = s(r, "kind");
    is_open_status(s(r, "status")) && (matches!(kind, Some("odstoupeni" | "vraceni")) || (!is_claim_kind(kind) && kind != Some("uprava")))
}

pub fn claim_reason_for(kind: Option<&str>, reason: Option<&str>) -> String {
    let t = reason.unwrap_or("").trim();
    if !t.is_empty() {
        return t.to_string();
    }
    match kind {
        Some("reklamace") => "Reklamace",
        Some("vraceni") => "Vrácení zboží",
        Some("odstoupeni") => "Odstoupení od smlouvy",
        _ => "Žádost o vrácení",
    }
    .into()
}

pub fn resolve_by_for(kind: Option<&str>, from: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let days = match kind {
        Some("reklamace") => 30,
        Some("vraceni" | "odstoupeni") => 14,
        _ => return None,
    };
    Some(from + Duration::days(days))
}

pub fn deadline_text_for(kind: Option<&str>) -> &'static str {
    if kind == Some("reklamace") {
        "do 30 dnů od uplatnění reklamace"
    } else {
        "do 14 dnů"
    }
}

/// `resolutionLabel`.
pub fn resolution_label(v: Option<&str>) -> &'static str {
    match v {
        Some("repair") => "oprava",
        Some("replace") => "výměna za nový kus",
        Some("discount") => "přiměřená sleva z ceny",
        Some("refund") => "vrácení peněz",
        _ => "",
    }
}

pub fn is_damage_cause(v: Option<&str>) -> bool {
    matches!(v, Some("carrier" | "damaged"))
}

pub fn damage_cause_label(v: Option<&str>) -> Option<&'static str> {
    match v {
        Some("carrier") => Some("Poškozeno přepravou"),
        Some("damaged") => Some("Poškozený kus"),
        _ => None,
    }
}

pub fn damage_cause_sentence(v: Option<&str>) -> Option<&'static str> {
    match v {
        Some("carrier") => Some("Poškozeno přepravou — zásilka dorazila poškozená. Za poškození odpovídá prodávající; škodu u dopravce řeší sám."),
        Some("damaged") => Some("Poškozený kus — viditelné poškození zboží (fotky přiloženy k žádosti)."),
        _ => None,
    }
}

pub const CHANNEL_LABEL: &str = "online na webu obchodu";
pub const CP_CLAIM_INFO_URL: &str = "https://www.ceskaposta.cz/rady-a-tipy/jine/reklamace-a-stiznosti";
pub const CP_DAMAGE_REPORT_DEADLINE_TEXT: &str = "Poškození se České poště hlásí neprodleně, nejpozději do 2 pracovních dnů od dodání — jinak nárok na náhradu od pošty propadá. Zákazníkovy reklamace u vás se tato lhůta netýká.";

// ── made-to-order.ts, packaging ────────────────────────────────────────────────

pub fn is_mto_item(item: Option<&Value>) -> bool {
    let Some(item) = item else { return false };
    truthy(item.get("metadata").and_then(|m| m.get("made_to_order")))
        || truthy(item.get("product").and_then(|p| p.get("metadata")).and_then(|m| m.get("made_to_order")))
        || item
            .get("product")
            .and_then(|p| p.get("categories"))
            .and_then(Value::as_array)
            .is_some_and(|c| c.iter().any(|c| s(c, "handle") == Some("zakazkova-vyroba")))
}

/// `isServiceItem` = balné nebo doběrečné (značka a žádný výrobek za řádkem).
pub fn is_service_item(item: &Value) -> bool {
    let meta = item.get("metadata");
    let no_product = !truthy(item.get("variant_id")) && !truthy(item.get("product_id"));
    no_product && (truthy(meta.and_then(|m| m.get("packaging_fee"))) || truthy(meta.and_then(|m| m.get("dobirka_fee"))))
}

// ── line-items.ts ──────────────────────────────────────────────────────────────

pub const ITEMS_REQUIRED_FOR_CLAIM: &str = "U reklamace prosím vyberte, kterého zboží se týká — aspoň jednu položku.";
pub const ITEMS_REQUIRED_FOR_RETURN: &str = "U vrácení zboží prosím vyberte, které zboží vracíte — aspoň jednu položku.";
pub const ITEMS_NOT_IN_ORDER: &str = "Některá z vybraných položek k této objednávce nepatří. Obnovte prosím stránku a zkuste to znovu.";
pub const ITEMS_QUANTITY_TOO_HIGH: &str = "U některé položky je zadaný vyšší počet kusů, než bylo objednáno.";
pub const ITEMS_QUANTITY_INVALID: &str = "Počet kusů musí být celé číslo, aspoň 1.";
pub const ITEMS_MADE_TO_ORDER_RETURN: &str = "Zboží vyrobené na zakázku podle vašeho zadání vrátit nelze (§ 1837 písm. d) občanského zákoníku) — odškrtněte ho prosím. Má-li vadu, uplatněte reklamaci.";

pub fn photos_required_message(cause: Option<&str>) -> &'static str {
    if cause == Some("damaged") {
        "U poškozeného kusu prosím přiložte aspoň jednu fotku poškození — bez ní nemůžeme vadu posoudit."
    } else {
        "U poškození přepravou prosím přiložte aspoň jednu fotku poškozené zásilky nebo zboží — bez ní poškození nedokážeme posoudit."
    }
}

pub fn item_title_of(item: &Value) -> String {
    let t = s(item, "product_title").filter(|t| !t.is_empty()).or(s(item, "title").filter(|t| !t.is_empty())).unwrap_or("Položka");
    t.trim().to_string()
}

pub fn per_unit_of(item: &Value) -> f64 {
    let q = line_quantity_of(item);
    let has_total = match item.get("total") {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    };
    if has_total && q > 0.0 {
        return round2(to_number(item.get("total")) / q);
    }
    round2(to_number(item.get("unit_price")))
}

fn variant_title(item: &Value) -> Value {
    match s(item, "variant_title").map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => json!(t),
        None => Value::Null,
    }
}

fn thumbnail(item: &Value) -> Value {
    match s(item, "thumbnail").filter(|t| !t.is_empty()) {
        Some(t) => json!(t),
        None => Value::Null,
    }
}

fn js_num(v: f64) -> Value {
    crate::db::num_json(v)
}

/// Snímek položky žádosti (`ClaimLineItem`).
pub fn claim_line(item: &Value, quantity: f64, currency: &str) -> Value {
    let unit = per_unit_of(item);
    json!({
        "line_item_id": s(item, "id").unwrap_or_default(),
        "title": item_title_of(item),
        "variant_title": variant_title(item),
        "thumbnail": thumbnail(item),
        "quantity": js_num(quantity),
        "unit_price": js_num(unit),
        "total": js_num(round2(unit * quantity)),
        "currency_code": currency,
    })
}

pub fn currency_of(order: &Value) -> String {
    s(order, "currency_code").filter(|c| !c.is_empty()).unwrap_or("czk").to_lowercase()
}

/// `orderItemsForClaims`.
pub fn order_items_for_claims(order: &Value) -> Vec<Value> {
    arr(order, "items")
        .iter()
        .filter(|i| s(i, "id").is_some_and(|x| !x.is_empty()) && !is_service_item(i))
        .map(|i| {
            let q = line_quantity_of(i);
            let unit = per_unit_of(i);
            json!({
                "id": s(i, "id"),
                "title": item_title_of(i),
                "variant_title": variant_title(i),
                "thumbnail": thumbnail(i),
                "quantity": js_num(q),
                "unit_price": js_num(unit),
                "total": js_num(round2(unit * q)),
            })
        })
        .collect()
}

/// Výběr `{id, quantity}` z těla (už prošel schématem).
#[derive(Clone, Debug)]
pub struct Selection {
    pub id: String,
    pub quantity: f64,
}

fn merge_selection(sel: &[Selection]) -> Result<Vec<(String, f64)>, &'static str> {
    let mut merged: Vec<(String, f64)> = Vec::new();
    for e in sel {
        if e.id.is_empty() {
            return Err(ITEMS_NOT_IN_ORDER);
        }
        if e.quantity.fract() != 0.0 || e.quantity < 1.0 {
            return Err(ITEMS_QUANTITY_INVALID);
        }
        match merged.iter_mut().find(|(id, _)| *id == e.id) {
            Some((_, q)) => *q += e.quantity,
            None => merged.push((e.id.clone(), e.quantity)),
        }
    }
    Ok(merged)
}

/// `resolveClaimLineItems` → `Ok(None)` = bez výběru (celá objednávka).
pub fn resolve_claim_line_items(order: &Value, kind: Option<&str>, sel: Option<&[Selection]>) -> Result<Option<Vec<Value>>, &'static str> {
    if kind == Some("odstoupeni") {
        return Ok(None);
    }
    let Some(sel) = sel else { return Ok(None) };
    let merged = merge_selection(sel)?;
    if merged.is_empty() {
        return match kind {
            Some("reklamace") => Err(ITEMS_REQUIRED_FOR_CLAIM),
            Some("vraceni") => Err(ITEMS_REQUIRED_FOR_RETURN),
            _ => Ok(None),
        };
    }
    let currency = currency_of(order);
    let items = arr(order, "items");
    let mut out = Vec::new();
    for (id, q) in merged {
        let Some(src) = items.iter().find(|i| s(i, "id") == Some(id.as_str())) else {
            return Err(ITEMS_NOT_IN_ORDER);
        };
        let ordered = line_quantity_of(src);
        if ordered > 0.0 && q > ordered {
            return Err(ITEMS_QUANTITY_TOO_HIGH);
        }
        if kind == Some("vraceni") && is_mto_item(Some(src)) {
            return Err(ITEMS_MADE_TO_ORDER_RETURN);
        }
        out.push(claim_line(src, q, &currency));
    }
    Ok(Some(out))
}

/// `claimLineItemsOf`.
pub fn claim_line_items_of(v: Option<&Value>) -> Vec<Value> {
    let Some(Value::Array(a)) = v else { return vec![] };
    a.iter()
        .filter(|e| e.is_object())
        .map(|e| {
            let id = match e.get("line_item_id").filter(|v| !v.is_null()).or(e.get("id").filter(|v| !v.is_null())) {
                Some(v) => crate::body::js_string(v),
                None => String::new(),
            };
            let title = match e.get("title").filter(|v| !v.is_null()) {
                Some(v) => crate::body::js_string(v),
                None => "Položka".into(),
            };
            json!({
                "line_item_id": id,
                "title": title,
                "variant_title": variant_title(e),
                "thumbnail": e.get("thumbnail").filter(|t| t.is_string()).cloned().unwrap_or(Value::Null),
                "quantity": js_num(to_number(e.get("quantity")).max(0.0)),
                "unit_price": js_num(to_number(e.get("unit_price"))),
                "total": js_num(to_number(e.get("total"))),
                "currency_code": s(e, "currency_code").filter(|c| !c.is_empty()).unwrap_or("czk").to_lowercase(),
            })
        })
        .collect()
}

/// Částka bez povinných desetin (`minimumFractionDigits: 0, maximumFractionDigits: 2`).
pub fn money_min0(amount: f64, currency: &str, locale: &str) -> String {
    let code = if currency.is_empty() { "CZK".to_string() } else { currency.to_uppercase() };
    let full = if locale == "en" { en_money(amount, &code) } else { cs_money(amount, &code) };
    let sep = if locale == "en" { '.' } else { ',' };
    // Zkrátit koncové nuly desetinné části (a oddělovač, když nic nezbude).
    let Some(pos) = full.find(sep) else { return full };
    let digits_end = full[pos + 1..].find(|c: char| !c.is_ascii_digit()).map(|i| pos + 1 + i).unwrap_or(full.len());
    let frac = full[pos + 1..digits_end].trim_end_matches('0');
    if frac.is_empty() {
        format!("{}{}", &full[..pos], &full[digits_end..])
    } else {
        format!("{}{sep}{frac}{}", &full[..pos], &full[digits_end..])
    }
}

/// `lineItemLine`.
pub fn line_item_line(item: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    for p in [
        s(item, "title").map(String::from),
        s(item, "variant_title").map(String::from),
        Some(format!("{} ks", crate::body::js_string(item.get("quantity").unwrap_or(&json!(0))))),
        Some(money_min0(to_number(item.get("total")), s(item, "currency_code").unwrap_or("czk"), "cs")),
    ]
    .into_iter()
    .flatten()
    {
        if !p.trim().is_empty() {
            parts.push(p);
        }
    }
    parts.join(" · ")
}

/// `lineItemsText`.
pub fn line_items_text(v: Option<&Value>) -> Option<String> {
    let items = claim_line_items_of(v);
    if items.is_empty() {
        return None;
    }
    Some(items.iter().map(line_item_line).collect::<Vec<_>>().join("\n"))
}

// ── withdrawal.ts ──────────────────────────────────────────────────────────────

pub fn to_date(v: Option<&Value>) -> Option<DateTime<Utc>> {
    match v? {
        Value::String(s) if !s.is_empty() => DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc)),
        _ => None,
    }
}

fn is_holiday(d: NaiveDate) -> bool {
    const FIXED: [(u32, u32); 11] = [(1, 1), (5, 1), (5, 8), (7, 5), (7, 6), (9, 28), (10, 28), (11, 17), (12, 24), (12, 25), (12, 26)];
    if FIXED.contains(&(d.month(), d.day())) {
        return true;
    }
    let easter = easter_sunday(d.year());
    d == easter - Duration::days(2) || d == easter + Duration::days(1)
}

fn easter_sunday(year: i32) -> NaiveDate {
    let a = year % 19;
    let b = year / 100;
    let c = year % 100;
    let d = b / 4;
    let e = b % 4;
    let f = (b + 8) / 25;
    let g = (b - f + 1) / 3;
    let h = (19 * a + b - d - g + 15) % 30;
    let i = c / 4;
    let k = c % 4;
    let l = (32 + 2 * e + 2 * i - h - k) % 7;
    let m = (a + 11 * h + 22 * l) / 451;
    let month = (h + l - 7 * m + 114) / 31;
    let day = ((h + l - 7 * m + 114) % 31) + 1;
    NaiveDate::from_ymd_opt(year, month as u32, day as u32).unwrap_or_default()
}

fn is_working_day(d: NaiveDate) -> bool {
    let wd = d.weekday().num_days_from_sunday();
    wd != 0 && wd != 6 && !is_holiday(d)
}

/// `endOfPragueDay`: 23:59:59.999 pražského času daného dne.
fn end_of_prague_day(d: NaiveDate) -> DateTime<Utc> {
    let naive = d.and_hms_milli_opt(23, 59, 59, 999).unwrap_or_default();
    let as_utc = Utc.from_utc_datetime(&naive);
    let off = crate::jobs::cas::prague_offset_hours(as_utc - Duration::hours(2));
    as_utc - Duration::hours(off)
}

/// `withdrawalPeriodEndFor`.
pub fn withdrawal_period_end(takeover: DateTime<Utc>) -> DateTime<Utc> {
    let mut last = prague(takeover).date() + Duration::days(14);
    while !is_working_day(last) {
        last += Duration::days(1);
    }
    end_of_prague_day(last)
}

#[derive(Clone, Debug)]
pub struct Timing {
    pub basis: &'static str,
    pub takeover_at: Option<DateTime<Utc>>,
    pub shipped_at: Option<DateTime<Utc>>,
    pub deadline: Option<DateTime<Utc>>,
}

/// `isPersonalPickupOrder`.
pub fn is_pickup_order(order: &Value) -> bool {
    arr(order, "shipping_methods").iter().any(|m| {
        let data = m.get("data").cloned().unwrap_or(json!({}));
        let code = match data.get("service_code") {
            None | Some(Value::Null) => String::new(),
            Some(v) => crate::body::js_string(v),
        };
        if !code.is_empty() && code != "PICKUP" {
            return false;
        }
        if data.get("personal_pickup") == Some(&Value::Bool(true)) || code == "PICKUP" {
            return true;
        }
        let provider = m.get("shipping_option").and_then(|o| s(o, "provider_id")).unwrap_or("");
        let name = bez_diakritiky(s(m, "name").unwrap_or(""));
        provider.contains("pickup") || name.contains("osobni") || name.contains("odber")
    })
}

/// `bezDiakritiky`: malá písmena bez diakritiky.
pub fn bez_diakritiky(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| match c {
            'á' | 'ä' | 'à' | 'â' => 'a',
            'č' | 'ç' => 'c',
            'ď' => 'd',
            'é' | 'ě' | 'ë' | 'è' => 'e',
            'í' | 'ï' => 'i',
            'ľ' | 'ĺ' => 'l',
            'ň' => 'n',
            'ó' | 'ö' | 'ô' => 'o',
            'ř' | 'ŕ' => 'r',
            'š' => 's',
            'ť' => 't',
            'ú' | 'ů' | 'ü' => 'u',
            'ý' => 'y',
            'ž' => 'z',
            c => c,
        })
        .collect()
}

/// `withdrawalTimingFor`.
pub fn withdrawal_timing(order: &Value) -> Timing {
    let shipped: Vec<&Value> = arr(order, "fulfillments")
        .iter()
        .filter(|f| !f.is_null() && !truthy(f.get("canceled_at")) && to_date(f.get("shipped_at")).is_some())
        .collect();
    if shipped.is_empty() {
        let electronic = to_date(order.get("electronic_delivery_at"));
        let items: Vec<&Value> = arr(order, "items").iter().filter(|i| !i.is_null()).collect();
        if let Some(at) = electronic {
            if !items.is_empty() && items.iter().all(|i| i.get("requires_shipping") == Some(&Value::Bool(false))) {
                return Timing { basis: "electronic", takeover_at: Some(at), shipped_at: None, deadline: Some(withdrawal_period_end(at)) };
            }
        }
        return Timing { basis: "not_shipped", takeover_at: None, shipped_at: None, deadline: None };
    }
    let pickup = is_pickup_order(order);
    let tracking = order.get("parcel_tracking").filter(|t| !t.is_null());
    let tracked = tracking.and_then(|t| to_date(t.get("delivered_at")));
    let mut latest_shipped: Option<DateTime<Utc>> = None;
    let mut latest: Option<(DateTime<Utc>, &'static str)> = None;
    let mut in_transit = false;
    for f in shipped {
        let shipped_at = to_date(f.get("shipped_at")).unwrap_or_default();
        if latest_shipped.is_none_or(|l| shipped_at > l) {
            latest_shipped = Some(shipped_at);
        }
        let entry = if let Some(d) = to_date(f.get("delivered_at")) {
            Some((d, "delivered"))
        } else if pickup {
            Some((shipped_at, "pickup"))
        } else if let Some(t) = tracked {
            Some((if t > shipped_at { t } else { shipped_at }, "delivered"))
        } else if tracking.is_some_and(|t| !truthy(t.get("done"))) {
            in_transit = true;
            None
        } else {
            Some((shipped_at + Duration::days(7), "estimated"))
        };
        if let Some(e) = entry {
            if latest.is_none_or(|l| e.0 > l.0) {
                latest = Some(e);
            }
        }
    }
    match latest {
        Some((at, basis)) if !in_transit => Timing { basis, takeover_at: Some(at), shipped_at: latest_shipped, deadline: Some(withdrawal_period_end(at)) },
        _ => Timing { basis: "in_transit", takeover_at: None, shipped_at: latest_shipped, deadline: None },
    }
}

/// `formatPragueDate`.
pub fn prague_date(t: Option<DateTime<Utc>>) -> String {
    match t {
        Some(t) => {
            let p = prague(t);
            format!("{}. {}. {}", p.day(), p.month(), p.year())
        }
        None => String::new(),
    }
}

/// `formatPragueDateTime`.
pub fn prague_datetime(t: Option<DateTime<Utc>>) -> String {
    match t {
        Some(t) => {
            let p = prague(t);
            format!("{}. {}. {} v {:02}:{:02}", p.day(), p.month(), p.year(), chrono::Timelike::hour(&p), chrono::Timelike::minute(&p))
        }
        None => String::new(),
    }
}

/// `englishPragueDate` (en-GB, měsíc slovem).
pub fn english_date(t: Option<DateTime<Utc>>) -> String {
    const M: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    match t {
        Some(t) => {
            let p = prague(t);
            format!("{} {} {}", p.day(), M[p.month0() as usize], p.year())
        }
        None => String::new(),
    }
}

/// `claimDate(value, locale)` (jen cs / en — e-maily mají od 19. 11. dva jazyky).
pub fn claim_date(t: Option<DateTime<Utc>>, locale: &str) -> String {
    if locale == "en" { english_date(t) } else { prague_date(t) }
}

pub fn claim_datetime(t: Option<DateTime<Utc>>, locale: &str) -> String {
    if locale != "en" {
        return prague_datetime(t);
    }
    match t {
        Some(x) => {
            let p = prague(x);
            format!("{} at {:02}:{:02}", english_date(t), chrono::Timelike::hour(&p), chrono::Timelike::minute(&p))
        }
        None => String::new(),
    }
}

/// `takeoverTextFor` / `takeoverText(timing, locale)`.
pub fn takeover_text(t: &Timing, locale: &str) -> String {
    let en = locale == "en";
    let at = claim_date(t.takeover_at, locale);
    match t.basis {
        "delivered" => at,
        "pickup" => format!("{at} ({})", if en { "collected in person" } else { "osobní odběr" }),
        "electronic" => format!("{at} ({})", if en { "voucher delivered by e-mail" } else { "poukaz doručen e-mailem" }),
        "estimated" => {
            let shipped = claim_date(t.shipped_at, locale);
            if en {
                format!("delivery has not been confirmed — the parcel was sent on {shipped}")
            } else {
                format!("převzetí nemáme potvrzené — zásilka odešla {shipped}")
            }
        }
        "in_transit" => if en { "the parcel is on its way — the period has not started yet" } else { "zásilka je na cestě — lhůta ještě neběží" }.into(),
        _ => if en { "the goods have not been sent yet" } else { "zboží jsme ještě neodeslali" }.into(),
    }
}

pub const WITHDRAWAL_ITEM_MADE_TO_ORDER: &str = "Vyrobeno na zakázku podle vašeho zadání — od koupě nelze odstoupit (§ 1837 písm. d) občanského zákoníku). Má-li vadu, můžete ho reklamovat.";
pub const WITHDRAWAL_NOTHING_WITHDRAWABLE: &str = "Od koupě vybraného zboží nelze odstoupit — je vyrobené na zakázku podle vašeho zadání (§ 1837 písm. d) občanského zákoníku). Má-li vadu, uplatněte prosím reklamaci.";

fn goods_of(order: &Value) -> Vec<&Value> {
    arr(order, "items").iter().filter(|i| s(i, "id").is_some_and(|x| !x.is_empty()) && !is_service_item(i)).collect()
}

/// `withdrawalItemsOf`.
pub fn withdrawal_items_of(order: &Value) -> Vec<Value> {
    goods_of(order)
        .into_iter()
        .map(|i| {
            let q = line_quantity_of(i);
            let unit = per_unit_of(i);
            let mto = is_mto_item(Some(i));
            json!({
                "id": s(i, "id"),
                "title": item_title_of(i),
                "variant_title": variant_title(i),
                "thumbnail": thumbnail(i),
                "quantity": js_num(q),
                "unit_price": js_num(unit),
                "total": js_num(round2(unit * q)),
                "is_made_to_order": mto,
                "withdrawable": !mto,
                "block_reason": if mto { json!(WITHDRAWAL_ITEM_MADE_TO_ORDER) } else { Value::Null },
            })
        })
        .collect()
}

pub struct WithdrawalItems {
    pub line_items: Vec<Value>,
    pub excluded: Vec<Value>,
    pub whole: bool,
}

/// `resolveWithdrawalItems`.
pub fn resolve_withdrawal_items(order: &Value, sel: Option<&[Selection]>) -> Result<WithdrawalItems, &'static str> {
    let goods = goods_of(order);
    let currency = currency_of(order);
    let withdrawable: Vec<&Value> = goods.iter().copied().filter(|i| !is_mto_item(Some(i))).collect();
    let mto: Vec<&Value> = goods.iter().copied().filter(|i| is_mto_item(Some(i))).collect();
    let mut picked: Vec<(String, f64)> = Vec::new();
    match sel.filter(|s| !s.is_empty()) {
        None => {
            if goods.is_empty() {
                return Ok(WithdrawalItems { line_items: vec![], excluded: vec![], whole: true });
            }
            for i in &withdrawable {
                picked.push((s(i, "id").unwrap_or_default().to_string(), line_quantity_of(i).max(1.0)));
            }
        }
        Some(sel) => {
            for (id, q) in merge_selection(sel)? {
                let Some(src) = goods.iter().find(|i| s(i, "id") == Some(id.as_str())) else {
                    return Err(ITEMS_NOT_IN_ORDER);
                };
                let ordered = line_quantity_of(src);
                if ordered > 0.0 && q > ordered {
                    return Err(ITEMS_QUANTITY_TOO_HIGH);
                }
                if is_mto_item(Some(src)) {
                    continue;
                }
                picked.push((id, q));
            }
        }
    }
    if picked.is_empty() {
        return Err(WITHDRAWAL_NOTHING_WITHDRAWABLE);
    }
    let by_id = |id: &str| goods.iter().find(|i| s(i, "id") == Some(id)).copied();
    let line_items = picked.iter().filter_map(|(id, q)| by_id(id).map(|i| claim_line(i, *q, &currency))).collect();
    let excluded = mto.iter().map(|i| claim_line(i, line_quantity_of(i), &currency)).collect();
    let whole = mto.is_empty()
        && withdrawable.iter().all(|i| picked.iter().find(|(id, _)| Some(id.as_str()) == s(i, "id")).map(|(_, q)| *q).unwrap_or(0.0) >= line_quantity_of(i));
    Ok(WithdrawalItems { line_items, excluded, whole })
}

/// `maskRefundAccount`.
pub fn mask_refund_account(display: Option<&str>) -> Option<String> {
    let v = display.unwrap_or("").trim();
    if v.is_empty() {
        return None;
    }
    let compact: String = v.chars().filter(|c| !c.is_whitespace()).collect();
    let re = regex::Regex::new(r"^(?:\d{1,6}-)?(\d{2,10})/(\d{4})$").expect("regex");
    if let Some(c) = re.captures(&compact) {
        let num = &c[1];
        let tail = &num[num.len().saturating_sub(4)..];
        return Some(format!("••••{tail}/{}", &c[2]));
    }
    let chars: Vec<char> = compact.chars().collect();
    let head: String = chars.iter().take(2).collect();
    let tail: String = chars[chars.len().saturating_sub(4)..].iter().collect();
    Some(format!("{head}•• •••• {tail}"))
}

/// `refundMethodTextFor` / `intakeRefundMethodText` (cs / en).
pub fn refund_method_text(kind: &str, account: Option<&str>, locale: &str) -> String {
    let en = locale == "en";
    match kind {
        "card" => if en {
            "Using the same payment method you paid with — I will send it back the same way (via ComGate)."
        } else {
            "Stejným platebním prostředkem, jakým jste platili — vrátím je stejnou cestou (přes ComGate)."
        }
        .into(),
        "account" => match mask_refund_account(account) {
            Some(m) if en => format!("By bank transfer to the account {m} you gave me (the order was not paid online via ComGate)."),
            Some(m) => format!("Převodem na účet {m}, který jste uvedli (objednávku jste neplatili online přes ComGate)."),
            None if en => "By bank transfer — the order was not paid online via ComGate.".into(),
            None => "Převodem na účet — objednávku jste neplatili online přes ComGate.".into(),
        },
        _ => if en { "You haven't paid anything yet — there is nothing to refund." } else { "Zatím jste nic nezaplatili — není co vracet." }.into(),
    }
}

pub const WITHDRAWAL_RETURN_ADDRESS: &str = "Radek Keclík, Mírové náměstí 1396, 397 01 Písek";

/// `withdrawalReturnAddress`.
pub fn withdrawal_return_address(settings: Option<&str>) -> String {
    let lines: Vec<&str> = settings.unwrap_or("").split('\n').map(|l| l.trim_end_matches('\r').trim()).filter(|l| !l.is_empty()).collect();
    let joined = lines.join(" ");
    let legacy = ["Demo Shop Ulice 1 100 00 Praha", "Alex Novak Ulice 1 100 00 Praha"];
    if lines.is_empty() || legacy.contains(&joined.as_str()) {
        return WITHDRAWAL_RETURN_ADDRESS.into();
    }
    lines.join(", ")
}

// ── refund-account.ts ──────────────────────────────────────────────────────────

pub const REFUND_ACCOUNT_INVALID: &str = "Číslo účtu nevypadá správně — zadejte ho prosím jako 123456789/0800 (případně s předčíslím 19-123456789/0800), nebo jako IBAN.";
pub const REFUND_ACCOUNT_CHECKSUM: &str = "Číslo účtu nesedí (kontrolní součet) — zkontrolujte prosím překlep v číslicích.";
pub const REFUND_ACCOUNT_REQUIRED: &str = "Objednávku jste neplatili online přes ComGate, takže peníze vracíme převodem — vyplňte prosím číslo účtu.";

fn mod11_ok(digits: &str, weights: &[u32]) -> bool {
    let padded = format!("{digits:0>width$}", width = weights.len());
    let sum: u32 = weights.iter().zip(padded.chars()).map(|(w, c)| w * c.to_digit(10).unwrap_or(0)).sum();
    sum % 11 == 0
}

fn mod97(numeric: &str) -> u32 {
    numeric.chars().fold(0u32, |r, c| (r * 10 + c.to_digit(10).unwrap_or(0)) % 97)
}

fn iban_numeric(v: &str) -> String {
    v.chars().map(|c| if c.is_ascii_uppercase() { (c as u32 - 55).to_string() } else { c.to_string() }).collect()
}

fn czech_display(prefix: &str, number: &str, bank: &str) -> String {
    let p = prefix.trim_start_matches('0');
    let n = number.trim_start_matches('0');
    format!("{}{n}/{bank}", if p.is_empty() { String::new() } else { format!("{p}-") })
}

/// `parseRefundAccount` → `None` = prázdné; `Some(Err)` = hláška; `Some(Ok(display))`.
pub fn parse_refund_account(raw: Option<&Value>) -> Option<Result<String, &'static str>> {
    let Some(Value::String(raw)) = raw else { return None };
    let compact: String = raw.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_uppercase();
    if compact.is_empty() {
        return None;
    }
    let czech = regex::Regex::new(r"^(?:(\d{1,6})-)?(\d{2,10})/(\d{4})$").expect("regex");
    if let Some(c) = czech.captures(&compact) {
        let prefix = c.get(1).map(|m| m.as_str()).unwrap_or("");
        let number = &c[2];
        let bank = &c[3];
        if !number.chars().any(|d| d != '0') {
            return Some(Err(REFUND_ACCOUNT_INVALID));
        }
        if (!prefix.is_empty() && !mod11_ok(prefix, &[10, 5, 8, 4, 2, 1])) || !mod11_ok(number, &[6, 3, 7, 9, 10, 5, 8, 4, 2, 1]) {
            return Some(Err(REFUND_ACCOUNT_CHECKSUM));
        }
        return Some(Ok(czech_display(prefix, number, bank)));
    }
    if regex::Regex::new(r"^[A-Z]{2}\d{2}").expect("regex").is_match(&compact) {
        let valid = regex::Regex::new(r"^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$").expect("regex").is_match(&compact)
            && mod97(&iban_numeric(&format!("{}{}", &compact[4..], &compact[..4]))) == 1;
        if !valid {
            return Some(Err(REFUND_ACCOUNT_CHECKSUM));
        }
        if compact.starts_with("CZ") && compact.len() == 24 {
            return Some(Ok(czech_display(&compact[8..14], &compact[14..], &compact[4..8])));
        }
        let spaced: Vec<String> = compact.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).to_string()).collect();
        return Some(Ok(spaced.join(" ")));
    }
    Some(Err(REFUND_ACCOUNT_INVALID))
}

/// `storedRefundAccount(v)?.display`.
pub fn stored_refund_account(v: Option<&Value>) -> Option<String> {
    parse_refund_account(v).and_then(Result::ok)
}

// ── refund-rules.ts, money.ts ──────────────────────────────────────────────────

fn payments(order: &Value) -> Vec<&Value> {
    arr(order, "payment_collections").iter().flat_map(|c| arr(c, "payments").iter()).collect()
}

pub fn captured_total(order: &Value) -> f64 {
    round2(
        payments(order)
            .into_iter()
            .filter(|p| truthy(p.get("captured_at")) && !truthy(p.get("canceled_at")))
            .map(|p| to_number(p.get("amount")))
            .sum(),
    )
}

pub fn goods_shipped(order: &Value) -> bool {
    arr(order, "fulfillments").iter().any(|f| truthy(f.get("shipped_at")) && !truthy(f.get("canceled_at")))
}

/// `refundAccountNeeded`.
pub fn refund_account_needed(order: &Value) -> bool {
    let live: Vec<&Value> = payments(order).into_iter().filter(|p| !truthy(p.get("canceled_at"))).collect();
    let card = live.iter().any(|p| s(p, "provider_id") == Some("pp_comgate_comgate"));
    let other = live.iter().any(|p| s(p, "provider_id") != Some("pp_comgate_comgate"));
    if card && !other {
        return false;
    }
    captured_total(order) > MONEY_EPSILON || goods_shipped(order)
}

pub fn refund_account_required_for(kind: Option<&str>, resolution: Option<&str>) -> bool {
    matches!(kind, Some("odstoupeni" | "vraceni")) || (kind == Some("reklamace") && resolution == Some("refund"))
}

/// `refundMethodKindOf`.
pub fn refund_method_kind(order: &Value) -> &'static str {
    if refund_account_needed(order) {
        "account"
    } else if captured_total(order) > MONEY_EPSILON {
        "card"
    } else {
        "none"
    }
}

/// `requestRefunds` (tvar pro zákazníka).
pub fn request_refunds(r: &Value) -> Vec<Value> {
    if let Some(Value::Array(a)) = r.get("refunds") {
        return a
            .iter()
            .filter(|e| e.is_object())
            .map(|e| {
                let str_or_null = |k: &str| match e.get(k) {
                    Some(Value::String(x)) if !x.is_empty() => json!(x),
                    _ => Value::Null,
                };
                let items: Vec<Value> = e
                    .get("items")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter(|x| x.get("line_item_id").and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
                            .map(|x| {
                                json!({
                                    "line_item_id": x["line_item_id"],
                                    "quantity": js_num(to_number(x.get("quantity")).max(0.0)),
                                    "title": x.get("title").filter(|t| t.is_string()).cloned().unwrap_or(Value::Null),
                                    "unit_total": js_num(to_number(x.get("unit_total"))),
                                    "amount": js_num(to_number(x.get("amount"))),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let lines: Vec<Value> = e
                    .get("lines")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter(|x| matches!(x.get("type").and_then(Value::as_str), Some("item" | "component" | "shipping" | "custom")))
                            .map(|x| {
                                let opt = |k: &str| match x.get(k) {
                                    Some(Value::String(v)) if !v.is_empty() => json!(v),
                                    _ => Value::Null,
                                };
                                json!({
                                    "type": x["type"],
                                    "line_item_id": opt("line_item_id"),
                                    "product_id": opt("product_id"),
                                    "variant_id": opt("variant_id"),
                                    "quantity": js_num(to_number(x.get("quantity")).max(0.0)),
                                    "title": x.get("title").filter(|t| t.is_string()).cloned().unwrap_or(Value::Null),
                                    "unit_total": js_num(to_number(x.get("unit_total"))),
                                    "amount": js_num(to_number(x.get("amount"))),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let credit = e.get("credit_note").filter(|c| matches!(c.get("status").and_then(Value::as_str), Some("issued" | "exists" | "skipped" | "error")));
                json!({
                    "id": str_or_null("id"),
                    "amount": js_num(to_number(e.get("amount"))),
                    "method": if s(e, "method") == Some("comgate") { "comgate" } else { "manual" },
                    "at": s(e, "at").unwrap_or(""),
                    "note": e.get("note").filter(|t| t.is_string()).cloned().unwrap_or(Value::Null),
                    "scope": match s(e, "scope") { Some(x @ ("items" | "all" | "deposit")) => json!(x), _ => Value::Null },
                    "items": if items.is_empty() { Value::Null } else { json!(items) },
                    "lines": if lines.is_empty() { Value::Null } else { json!(lines) },
                    "provider": match s(e, "provider") { Some(x @ ("comgate" | "manual")) => json!(x), _ => Value::Null },
                    "provider_ref": str_or_null("provider_ref"),
                    "provider_confirmed_at": str_or_null("provider_confirmed_at"),
                    "provider_test": e.get("provider_test").filter(|b| b.is_boolean()).cloned().unwrap_or(Value::Null),
                    "provider_refunded_total": match e.get("provider_refunded_total") { None | Some(Value::Null) => Value::Null, v => js_num(to_number(v)) },
                    "provider_status": str_or_null("provider_status"),
                    "credit_note": credit.map(|c| json!({
                        "status": c["status"],
                        "number": match c.get("number") { Some(Value::String(v)) if !v.is_empty() => json!(v), _ => Value::Null },
                        "pdf_url": match c.get("pdf_url") { Some(Value::String(v)) if !v.is_empty() => json!(v), _ => Value::Null },
                        "reason": match c.get("reason") { Some(Value::String(v)) if !v.is_empty() => json!(v), _ => Value::Null },
                    })).unwrap_or(Value::Null),
                })
            })
            .collect();
    }
    let legacy = to_number(r.get("refund_amount"));
    if legacy > 0.0 {
        vec![json!({"amount": js_num(legacy), "method": "manual", "at": ""})]
    } else {
        vec![]
    }
}

pub fn request_refunded_total(r: &Value) -> f64 {
    round2(request_refunds(r).iter().map(|e| to_number(e.get("amount"))).sum())
}

// ── context.ts: brána odstoupení ───────────────────────────────────────────────

pub const WITHDRAW_BLOCK_MADE_TO_ORDER: &str = "Zboží vyrobené na míru podle vašeho zadání nelze vrátit ani od smlouvy odstoupit (§ 1837 písm. d) občanského zákoníku). Má-li vadu, uplatněte prosím reklamaci, nebo se nám ozvěte.";
pub const WITHDRAW_BLOCK_OPEN_REQUEST: &str = "K této objednávce už jedna žádost běží — jakmile ji vyřídíme, bude možné podat další.";
pub const WITHDRAW_BLOCK_OPEN_WITHDRAWAL: &str = "Odstoupení (vrácení zboží) k této objednávce už evidujeme a vyřizujeme ho. Chcete-li odstoupit i od dalšího zboží, napište nám na eshop@familyofmove.cz — e-mail platí stejně.";
pub const WITHDRAW_BLOCK_CANCELLED: &str = "Objednávka je zrušená — od smlouvy už není potřeba odstupovat.";

pub fn withdraw_block_deadline(deadline: DateTime<Utc>) -> String {
    format!(
        "14denní lhůta pro odstoupení od smlouvy uplynula {}. Má-li zboží vadu, uplatněte prosím reklamaci, nebo se nám ozvěte.",
        prague_date(Some(deadline))
    )
}

pub fn all_made_to_order(order: &Value) -> bool {
    let items: Vec<&Value> = arr(order, "items").iter().filter(|i| !is_service_item(i)).collect();
    !items.is_empty() && items.iter().all(|i| is_mto_item(Some(i)))
}

pub fn is_order_cancelled(order: &Value) -> bool {
    matches!(s(order, "status"), Some("canceled" | "cancelled"))
}

pub fn iso(t: Option<DateTime<Utc>>) -> Value {
    match t {
        Some(t) => json!(crate::db::iso(t)),
        None => Value::Null,
    }
}

/// `withdrawalGate`.
pub fn withdrawal_gate(order: &Value, requests: &[Value], now: DateTime<Utc>) -> serde_json::Map<String, Value> {
    let t = withdrawal_timing(order);
    let mut m = serde_json::Map::new();
    m.insert("withdrawal_deadline".into(), iso(t.deadline));
    m.insert("takeover_at".into(), iso(t.takeover_at));
    m.insert("takeover_basis".into(), json!(t.basis));
    let blocked = |code: &str, reason: String| (false, json!(reason), json!(code));
    let (can, reason, code) = if all_made_to_order(order) {
        blocked("made_to_order", WITHDRAW_BLOCK_MADE_TO_ORDER.into())
    } else if is_order_cancelled(order) {
        blocked("cancelled", WITHDRAW_BLOCK_CANCELLED.into())
    } else if let Some(d) = t.deadline.filter(|d| now > *d) {
        blocked("expired", withdraw_block_deadline(d))
    } else if requests.iter().any(blocks_withdrawal) {
        blocked("open_withdrawal", WITHDRAW_BLOCK_OPEN_WITHDRAWAL.into())
    } else {
        (true, Value::Null, Value::Null)
    };
    // Pořadí klíčů jako `{...base, can_withdraw, withdraw_block_reason, withdraw_block_code}`.
    m.insert("can_withdraw".into(), json!(can));
    m.insert("withdraw_block_reason".into(), reason);
    m.insert("withdraw_block_code".into(), code);
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ucet_a_iban() {
        assert_eq!(parse_refund_account(Some(&json!("19-2000145399/0800"))), Some(Ok("19-2000145399/0800".into())));
        assert_eq!(parse_refund_account(Some(&json!("124/0800"))), Some(Err(REFUND_ACCOUNT_CHECKSUM)));
        assert_eq!(parse_refund_account(Some(&json!("CZ6508000000192000145399"))), Some(Ok("19-2000145399/0800".into())));
        assert_eq!(parse_refund_account(Some(&json!("  "))), None);
        assert_eq!(mask_refund_account(Some("19-2000145399/0800")).as_deref(), Some("••••5399/0800"));
    }

    #[test]
    fn lhuta_od_prevzeti() {
        // Převzetí čt 3. 12. 2026 → +14 = čt 17. 12. → konec dne v Praze (UTC+1).
        let t = Utc.with_ymd_and_hms(2026, 12, 3, 10, 0, 0).unwrap();
        assert_eq!(crate::db::iso(withdrawal_period_end(t)), "2026-12-17T22:59:59.999Z");
        // 10. 12. → 24. 12. svátek, 25., 26. svátky, 27. neděle → 28. 12.
        let t = Utc.with_ymd_and_hms(2026, 12, 10, 10, 0, 0).unwrap();
        assert_eq!(crate::db::iso(withdrawal_period_end(t)), "2026-12-28T22:59:59.999Z");
    }

    #[test]
    fn castka_bez_nul() {
        assert_eq!(money_min0(1274.0, "czk", "cs"), cs_money(1274.0, "CZK").replace(",00", ""));
        assert!(money_min0(12.5, "czk", "cs").contains("12,5"));
    }
}

/// Diakritika pryč, velikost písmen zůstává (`normalize("NFD").replace(/[̀-ͯ]/g, "")`).
pub fn bez_diakritiky_keep_case(s: &str) -> String {
    s.chars()
        .map(|c| {
            let lower = c.to_lowercase().next().unwrap_or(c);
            let folded = bez_diakritiky(&lower.to_string()).chars().next().unwrap_or(lower);
            if folded == lower {
                c
            } else if c.is_uppercase() {
                folded.to_ascii_uppercase()
            } else {
                folded
            }
        })
        .collect()
}
