//! Právní dokumenty k objednávce — `backend/src/lib/legal/index.ts` (manifest, verze,
//! adresy stránek a PDF, prodávající) a `lib/legal/order-legal.ts` (`orderLegalInfo`,
//! `markAttached`, `withCommissionConfirmations`, `checkAttachmentUrls`).
//!
//! Manifest je kopie `backend/src/lib/legal/legal-manifest.json` (generuje ho
//! `pnpm legal:build`, adresy PDF doplní `legal:upload`) v `backend-rs/assets/` —
//! po novém vydání dokumentů ho zkopírovat i sem.

use std::sync::OnceLock;
use std::time::Duration;

use chrono::{DateTime, Datelike, NaiveDate, TimeZone, Utc};
use serde_json::{json, Map, Value};

use crate::{cart::project::truthy_js, provoz::Ctx};

type Obj = Map<String, Value>;

pub fn manifest() -> &'static Value {
    static M: OnceLock<Value> = OnceLock::new();
    M.get_or_init(|| serde_json::from_str(include_str!("../../assets/legal-manifest.json")).expect("legal-manifest.json"))
}

/// Posun Prahy proti UTC (SEČ/SELČ: poslední neděle v březnu / říjnu v 1:00 UTC).
pub fn prague_offset_hours(t: DateTime<Utc>) -> i64 {
    let last_sunday = |month: u32| {
        let mut d = Utc.with_ymd_and_hms(t.year(), month + 1, 1, 1, 0, 0).single().unwrap_or(t) - chrono::Duration::days(1);
        while d.weekday() != chrono::Weekday::Sun {
            d -= chrono::Duration::days(1);
        }
        d
    };
    if t >= last_sunday(3) && t < last_sunday(10) { 2 } else { 1 }
}

pub fn prague_local(t: DateTime<Utc>) -> chrono::NaiveDateTime {
    (t + chrono::Duration::hours(prague_offset_hours(t))).naive_utc()
}

/// `pragueDate` — `YYYY-MM-DD` v Praze.
pub fn prague_date(t: DateTime<Utc>) -> String {
    prague_local(t).format("%Y-%m-%d").to_string()
}

pub fn parse_time(v: Option<&Value>) -> Option<DateTime<Utc>> {
    match v? {
        Value::String(s) => DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc)),
        Value::Number(n) => n.as_i64().and_then(|ms| Utc.timestamp_millis_opt(ms).single()),
        _ => None,
    }
}

/// `formatVersionDate` — `2026-11-03` → `3. 11. 2026`.
pub fn format_version_date(v: &str) -> String {
    let p: Vec<i64> = v.split('-').map(|x| x.parse::<i64>().unwrap_or(0)).collect();
    match p.as_slice() {
        [y, m, d] if *y != 0 && *m != 0 && *d != 0 => format!("{d}. {m}. {y}"),
        _ => v.to_string(),
    }
}

pub fn is_legal_version(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| s.len() == 10 && NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok_and(|d| d.format("%Y-%m-%d").to_string() == s))
}

fn versions(slug: &str) -> Vec<&'static Value> {
    let mut v: Vec<&Value> = manifest()["documents"][slug]["versions"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    v.sort_by(|a, b| b["version"].as_str().unwrap_or("").cmp(a["version"].as_str().unwrap_or("")));
    v
}

pub fn find_version(slug: &str, version: &str) -> Option<&'static Value> {
    versions(slug).into_iter().find(|e| e["version"].as_str() == Some(version))
}

/// `versionValidAt`.
pub fn version_valid_at(slug: &str, at: DateTime<Utc>) -> Option<String> {
    let vs = versions(slug);
    let day = prague_date(at);
    vs.iter().find(|e| e["version"].as_str().is_some_and(|v| v <= day.as_str())).or(vs.last()).and_then(|e| e["version"].as_str()).map(str::to_string)
}

/// `orderDocumentVersion`.
pub fn order_document_version(slug: &str, stored: Option<&Value>, created_at: Option<DateTime<Utc>>) -> Option<String> {
    if is_legal_version(stored) {
        return stored.and_then(Value::as_str).map(str::to_string);
    }
    version_valid_at(slug, created_at.unwrap_or_else(Utc::now))
}

/// `storefrontOrigin()`.
pub fn storefront_origin(ctx: &Ctx) -> String {
    ctx.cfg.storefront_public_url.as_deref().unwrap_or("").trim_end_matches('/').to_string()
}

const FALLBACK_PATHS: &[(&str, &str)] = &[
    ("obchodni-podminky", "/smluvni-podminky"),
    ("reklamacni-rad", "/reklamacni-rad"),
    ("reklamacni-protokol", "/reklamacni-protokol"),
    ("odstoupeni-od-smlouvy", "/odstoupeni-od-smlouvy"),
    ("ochrana-osobnich-udaju", "/ochrana-osobnich-udaju"),
    ("cookies", "/cookies"),
    ("doprava-a-platba", "/doprava-a-platba"),
];

/// `legalPageUrl`.
pub fn page_url(ctx: &Ctx, slug: &str) -> String {
    let base = crate::provoz::customer_email::storefront_base(ctx);
    if base.is_empty() {
        return String::new();
    }
    let path = manifest()["documents"][slug]["path"]
        .as_str()
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| FALLBACK_PATHS.iter().find(|(s, _)| *s == slug).map(|(_, p)| p.to_string()).unwrap_or_default());
    format!("{base}{path}")
}

pub struct LegalPdf {
    pub filename: String,
    pub url: String,
    pub draft: bool,
}

/// `legalPdfFor`.
pub fn pdf_for(ctx: &Ctx, slug: &str, version: &str) -> Option<LegalPdf> {
    let entry = find_version(slug, version)?;
    let pdf = entry.get("pdf").filter(|p| p.is_object())?;
    let raw = pdf["url"].as_str().unwrap_or("");
    let url = if raw.to_ascii_lowercase().starts_with("http://") || raw.to_ascii_lowercase().starts_with("https://") {
        raw.to_string()
    } else if raw.starts_with('/') {
        let o = storefront_origin(ctx);
        if o.is_empty() {
            return None;
        }
        format!("{o}{raw}")
    } else {
        return None;
    };
    Some(LegalPdf { filename: pdf["file"].as_str().unwrap_or("").to_string(), url, draft: truthy_js(&pdf["draft"]) })
}

/// `sellerFacts(manifest, live)` — `live` = právní údaje z nastavení (zdroj „settings“).
pub fn seller_facts(live: Option<&Value>) -> Value {
    let m = &manifest()["seller"];
    let pick = |fact: &str, key: &str| match live.and_then(|l| l.as_object()).filter(|l| l.contains_key(fact)) {
        Some(l) => l[fact].as_str().map(str::trim).filter(|s| !s.is_empty()).map(|s| json!(s)).unwrap_or(Value::Null),
        None => m.get(key).cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
    };
    json!({
        "name": pick("seller.name", "name"),
        "address": pick("seller.address", "address"),
        "ico": pick("seller.ico", "ico"),
        "email": pick("seller.email", "email"),
        "phone": pick("seller.phone", "phone"),
        "web": pick("seller.web", "web"),
        "webUrl": pick("seller.webUrl", "webUrl"),
    })
}

/// `isMadeToOrderItem` (`lib/claims/made-to-order.ts`).
pub fn is_made_to_order_item(item: &Value) -> bool {
    item.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy_js)
        || item.get("product").and_then(|p| p.get("metadata")).and_then(|m| m.get("made_to_order")).is_some_and(truthy_js)
        || item.get("product").and_then(|p| p.get("categories")).and_then(Value::as_array).is_some_and(|c| c.iter().any(|c| c.get("handle").and_then(Value::as_str) == Some("zakazkova-vyroba")))
}

fn document_for(ctx: &Ctx, slug: &str, version: Option<String>, page: String) -> Value {
    let Some(version) = version else { return Value::Null };
    let entry = find_version(slug, &version);
    let pdf = entry.and_then(|_| pdf_for(ctx, slug, &version));
    let fallback = match slug {
        "obchodni-podminky" => "Obchodní podmínky",
        "odstoupeni-od-smlouvy" => "Poučení o odstoupení od smlouvy",
        _ => slug,
    };
    let title = entry
        .and_then(|e| e["title"].as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| manifest()["documents"][slug]["title"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or(fallback);
    json!({
        "slug": slug,
        "title": title,
        "version": version,
        "version_label": format_version_date(&version),
        "page_url": page,
        "pdf_url": pdf.as_ref().filter(|p| !p.draft).map(|p| json!(p.url)).unwrap_or(Value::Null),
        "pdf_draft": pdf.as_ref().is_some_and(|p| p.draft),
        "in_manifest": entry.is_some(),
        "attached": false,
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Attachment {
    pub filename: String,
    pub url: String,
}

impl Attachment {
    pub fn json(&self) -> Value {
        json!({ "filename": self.filename, "url": self.url })
    }
}

/// `orderLegalInfo(order, manifest, live)` → (legal, přílohy OP a poučení).
pub fn order_legal_info(ctx: &Ctx, order: &Obj, live: Option<&Value>) -> (Obj, Vec<Attachment>) {
    let meta = order.get("metadata").cloned().unwrap_or(Value::Null);
    let created = parse_time(order.get("created_at"));
    let terms_v = order_document_version("obchodni-podminky", meta.get("terms_version"), created);
    let withdrawal_v = order_document_version("odstoupeni-od-smlouvy", meta.get("withdrawal_info_version"), created);
    let terms_page = match &terms_v {
        Some(v) => {
            let p = page_url(ctx, "obchodni-podminky");
            if p.is_empty() { String::new() } else { format!("{p}/{v}") }
        }
        None => String::new(),
    };
    let terms = document_for(ctx, "obchodni-podminky", terms_v, terms_page);
    let withdrawal = document_for(ctx, "odstoupeni-od-smlouvy", withdrawal_v, page_url(ctx, "odstoupeni-od-smlouvy"));
    let items: Vec<&Value> = order.get("items").and_then(Value::as_array).map(|a| a.iter().filter(|i| !i.is_null()).collect()).unwrap_or_default();
    let goods: Vec<&Value> = items.into_iter().filter(|i| !crate::provoz::customer_email::is_service_line(i)).collect();
    let mto: Vec<Value> = goods
        .iter()
        .filter(|i| is_made_to_order_item(i))
        .map(|i| {
            let t = i.get("product_title").and_then(Value::as_str).filter(|s| !s.is_empty()).or_else(|| i.get("title").and_then(Value::as_str)).unwrap_or("");
            t.trim().to_string()
        })
        .filter(|s| !s.is_empty())
        .map(Value::String)
        .collect();
    let mut attachments = Vec::new();
    for doc in [&terms, &withdrawal] {
        let Some(url) = doc.get("pdf_url").and_then(Value::as_str) else { continue };
        if !url.to_ascii_lowercase().starts_with("https://") {
            continue;
        }
        let slug = doc["slug"].as_str().unwrap_or("");
        let v = doc["version"].as_str().unwrap_or("");
        if let Some(p) = pdf_for(ctx, slug, v) {
            attachments.push(Attachment { filename: p.filename, url: url.to_string() });
        }
    }
    let mut legal = Obj::new();
    legal.insert("seller".into(), seller_facts(live));
    legal.insert("terms".into(), terms);
    legal.insert("withdrawal".into(), withdrawal);
    legal.insert("terms_url".into(), json!(page_url(ctx, "obchodni-podminky")));
    legal.insert("withdrawal_url".into(), json!(page_url(ctx, "odstoupeni-od-smlouvy")));
    legal.insert("complaints_url".into(), json!(page_url(ctx, "reklamacni-rad")));
    legal.insert("privacy_url".into(), json!(page_url(ctx, "ochrana-osobnich-udaju")));
    let all = !goods.is_empty() && mto.len() == goods.len();
    legal.insert("made_to_order_items".into(), Value::Array(mto));
    legal.insert("all_made_to_order".into(), json!(all));
    (legal, attachments)
}

/// `markAttached`.
pub fn mark_attached(legal: &mut Obj, attached: &[Attachment]) {
    for k in ["terms", "withdrawal"] {
        if let Some(Value::Object(d)) = legal.get_mut(k) {
            let on = d.get("pdf_url").and_then(Value::as_str).is_some_and(|u| attached.iter().any(|a| a.url == u));
            d.insert("attached".into(), json!(on));
        }
    }
}

/// `withCommissionConfirmations`.
pub fn with_commission_confirmations(legal: &mut Obj, list: &[Attachment], reachable: &[Attachment]) {
    let refs: Vec<Value> = list.iter().map(|a| json!({ "filename": a.filename, "url": a.url, "attached": reachable.iter().any(|r| r.url == a.url) })).collect();
    legal.insert("commission_confirmation".into(), refs.first().cloned().unwrap_or(Value::Null));
    legal.insert("commission_confirmations".into(), Value::Array(refs));
}

/// `checkAttachmentUrls` — HEAD každé přílohy (5 s): ok a ne `text/html`.
pub async fn check_attachment_urls(ctx: &Ctx, list: &[Attachment]) -> (Vec<Attachment>, Vec<(Attachment, String)>) {
    let mut results = Vec::with_capacity(list.len());
    for a in list {
        let r = ctx.http.head(super::confirmation::ext_url(&a.url)).timeout(Duration::from_secs(5)).send().await;
        let reason = match r {
            Err(e) => Some(format!("{e}")),
            Ok(res) if !res.status().is_success() => Some(format!("HTTP {}", res.status().as_u16())),
            Ok(res) => {
                let t = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
                t.contains("text/html").then(|| format!("čekal jsem PDF, přišlo {t}"))
            }
        };
        results.push((a.clone(), reason));
    }
    let mut ok = Vec::new();
    let mut failed = Vec::new();
    for (a, r) in results {
        match r {
            None => ok.push(a),
            Some(r) => failed.push((a, r)),
        }
    }
    (ok, failed)
}

/// Právní údaje z nastavení (`getLegalFacts`): `Some` = zdroj „settings“, `None` = výchozí z kódu.
pub async fn live_facts(ctx: &Ctx) -> Option<Value> {
    let s = crate::provoz::settings::load(&ctx.db).await.ok()?;
    Some(crate::provoz::legal_facts::resolve(s.raw.get("legal_facts")))
}

/// `normalize("NFD").replace(/[̀-ͯ]/g, "")` pro latinku (čeština, slovenština,
/// polština, němčina) — bez tabulek Unicode.
pub fn fold_diacritics(s: &str) -> String {
    const FROM: &str = "áàâäãåčćçďéèêëěíìîïľĺłňńñóòôöõőřŕšśťúùûüůűýÿžźżÁÀÂÄÃÅČĆÇĎÉÈÊËĚÍÌÎÏĽĹŁŇŃÑÓÒÔÖÕŐŘŔŠŚŤÚÙÛÜŮŰÝŸŽŹŻ";
    const TO: &str = "aaaaaacccdeeeeeiiiilllnnnoooooorrsstuuuuuuyyzzzAAAAAACCCDEEEEEIIIILLLNNNOOOOOORRSSTUUUUUUYYZZZ";
    s.chars()
        .map(|c| match FROM.chars().position(|f| f == c) {
            Some(i) => TO.chars().nth(i).unwrap_or(c),
            None => c,
        })
        .collect()
}

/// Všechny verze všech dokumentů: `(slug, záznam verze, platí dnes)`.
pub fn all_versions() -> Vec<(&'static str, &'static Value, bool)> {
    let Some(docs) = manifest()["documents"].as_object() else { return vec![] };
    docs.keys()
        .flat_map(|slug| {
            let now = version_valid_at(slug, Utc::now());
            versions(slug).into_iter().map(move |e| (slug.as_str(), e, e["version"].as_str() == now.as_deref()))
        })
        .collect()
}

/// Cesty stránek, na kterých dnes platí vydaná verze (PDF s veřejnou https adresou) —
/// web ji kreslí s údaji z doby vydání, změna v Právních údajích se tam neukáže.
pub fn published_paths() -> Vec<String> {
    all_versions()
        .into_iter()
        .filter(|(_, e, valid)| *valid && e["pdf"]["url"].as_str().is_some_and(|u| u.starts_with("https://")))
        .filter_map(|(slug, _, _)| manifest()["documents"][slug]["path"].as_str().map(str::to_string))
        .collect()
}
