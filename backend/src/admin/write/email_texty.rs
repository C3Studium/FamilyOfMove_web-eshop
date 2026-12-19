//! Administrace → Emaily (`api/admin/email-texty`, `lib/email-texts.ts`):
//!
//! - `GET /admin/email-texty` — všechny e-maily s výchozím zněním (katalog šablon ze služby
//!   obchodu, `GET /api/internal/email/templates`) a s tím, co majitelka přepsala
//!   (`email_texts` v nastavení obchodu), i podoby „Nové objednávky“ (jen náhled),
//! - `POST /admin/email-texty` `{template, values}` — uloží znění jedné šablony (jen známá
//!   pole, neprázdné texty, nejvýš 5000 znaků) přes `setMerchantSettings`.
//!
//! - `POST /admin/email-texty/nahled` `{template, values}` — náhled se vzorovými daty šablony
//!   a právě psaným zněním (kreslí služba obchodu, `POST /api/internal/email/render`); podoby
//!   „Nové objednávky“ a „Ostatní upozornění“ (vzorová objednávka v kódu) → Medusa.
//!
//! Služba obchodu neodpovídá → 503 s hláškou jako Medusa. Katalog si Medusa drží minutu
//! v paměti (`CATALOG_TTL_MS`) — Rust stejně.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{products::raw, Raw};
use crate::{admin::merchant_settings::parse, error::ApiError, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/email-texty", get(read).post(save)).route("/admin/email-texty/nahled", axum::routing::post(preview))
}

/// `EMAIL_TEMPLATE_IDS` (`modules/resend/templates.ts`) — v pořadí výčtu.
const TEMPLATE_IDS: &[&str] = &[
    "order-placed", "user-invited", "password-reset", "email-verification", "variant-restock", "abandoned-cart", "merchant-notification",
    "merchant-daily-summary", "merchant-weekly-summary", "payment-received", "payment-failed", "payment-pending", "payment-refunded",
    "order-shipment", "order-cancelled", "order-processing", "order-preparing", "order-ready", "order-edited", "commission-completed",
    "commission-confirmed", "production-started", "commission-cancelled", "order-refunded", "order-review", "order-ready-pickup",
    "order-delivered", "order-delayed", "welcome", "account-deleted", "return-approved", "newsletter-signup", "newsletter-unsubscribe",
    "newsletter-welcome", "promotional", "bundle-published", "refund-request", "return-rejected", "return-received", "return-resolved",
    "price-drop", "invoice-issued", "contract-resent", "surcharge-notice", "surcharge-confirmed", "commission-message",
    "course-reservation-confirmed", "course-term-cancelled", "course-payment-expired", "course-reminder", "course-waitlist-spot",
    "course-reservation-cancelled", "course-request", "course-message", "commission-inquiry-received", "contact-received",
    "withdrawal-received", "account-inactive", "review-hidden", "parcel-registered", "gift-voucher", "gift-voucher-payment",
    "commission-price-agreed", "loyalty-code",
];

const PRO_MAJITELKU: &[&str] = &["merchant-notification", "merchant-daily-summary", "merchant-weekly-summary", "user-invited"];
const PREDMET_Z_KODU: &[&str] = &["merchant-notification", "merchant-daily-summary", "merchant-weekly-summary"];

/// `EMAIL_CATEGORIES` (klíč, popisek, publikum).
const CATEGORIES: &[(&str, &str, &str)] = &[
    ("objednavka", "Objednávka", "customer"),
    ("doprava", "Doprava a vyzvednutí", "customer"),
    ("platby", "Platby", "customer"),
    ("vraceni", "Vrácení a reklamace", "customer"),
    ("zakazky", "Zakázky", "customer"),
    ("kurzy", "Kurzy", "customer"),
    ("poukazy", "Poukazy a slevy", "customer"),
    ("ucet", "Účet a kontakt", "customer"),
    ("novinky", "Novinky a nabídky", "customer"),
    ("ostatni", "Ostatní", "customer"),
    ("admin-objednavky", "Nové objednávky", "owner"),
    ("admin-zakazky", "Zakázky", "owner"),
    ("admin-souhrny", "Souhrny", "owner"),
    ("admin-ostatni", "Ostatní", "owner"),
];

const KATEGORIE: &[(&str, &str)] = &[
    ("order-placed", "objednavka"), ("order-edited", "objednavka"), ("order-preparing", "objednavka"), ("order-ready", "objednavka"),
    ("order-delayed", "objednavka"), ("order-cancelled", "objednavka"), ("order-review", "objednavka"), ("invoice-issued", "objednavka"),
    ("contract-resent", "objednavka"), ("abandoned-cart", "objednavka"), ("order-shipment", "doprava"), ("order-ready-pickup", "doprava"),
    ("order-delivered", "doprava"), ("parcel-registered", "doprava"), ("payment-received", "platby"), ("payment-failed", "platby"),
    ("payment-pending", "platby"), ("payment-refunded", "vraceni"), ("order-refunded", "vraceni"), ("refund-request", "vraceni"),
    ("withdrawal-received", "vraceni"), ("return-approved", "vraceni"), ("return-rejected", "vraceni"), ("return-received", "vraceni"),
    ("return-resolved", "vraceni"), ("commission-inquiry-received", "zakazky"), ("commission-confirmed", "zakazky"),
    ("commission-price-agreed", "zakazky"), ("order-processing", "zakazky"), ("production-started", "zakazky"),
    ("commission-message", "zakazky"), ("commission-completed", "zakazky"), ("commission-cancelled", "zakazky"),
    ("surcharge-notice", "zakazky"), ("surcharge-confirmed", "zakazky"), ("gift-voucher", "poukazy"), ("gift-voucher-payment", "poukazy"),
    ("loyalty-code", "poukazy"), ("welcome", "ucet"), ("email-verification", "ucet"), ("password-reset", "ucet"),
    ("account-deleted", "ucet"), ("account-inactive", "ucet"), ("review-hidden", "ucet"), ("contact-received", "ucet"),
    ("newsletter-signup", "novinky"), ("newsletter-unsubscribe", "novinky"), ("newsletter-welcome", "novinky"), ("promotional", "novinky"),
    ("bundle-published", "novinky"), ("price-drop", "novinky"), ("variant-restock", "novinky"), ("merchant-daily-summary", "admin-souhrny"),
    ("merchant-weekly-summary", "admin-souhrny"), ("merchant-notification", "admin-ostatni"), ("user-invited", "admin-ostatni"),
];

const KDY: &[(&str, &str)] = &[
    ("merchant-daily-summary", "Každé ráno v 7:05 — včerejší tržby, počet zaplacených objednávek a nedokončené nákupy."),
    ("merchant-weekly-summary", "Každé pondělí ráno — uplynulý týden v číslech a srovnání s týdnem předtím."),
    ("merchant-notification", "Všechna ostatní upozornění — doplatek přijat, štítek připravený, nová žádost o reklamaci, rezervace kurzu, zpráva z kontaktního formuláře a další. Vzhled je stejný, mění se nadpis a text."),
    ("user-invited", "Když někoho pozvete do administrace. Chodí pozvanému, ne vám."),
];

/// `ADMIN_VARIANTS` — (id, název, skupina, kdy, předmět = `props.title`).
const ADMIN_VARIANTS: &[(&str, &str, &str, &str, &str)] = &[
    ("merchant-notification#zaplacena", "Nová zaplacená objednávka", "admin-objednavky",
     "Online platba přes ComGate (karta, Apple Pay, Google Pay, bankovní tlačítko). Objednávka vznikne až ve chvíli, kdy ComGate sám potvrdí, že je zaplaceno — peníze tedy dorazily. Stejně přijde i objednávka za 0 Kč (celá zaplacená poukazem).",
     "Nová zaplacená objednávka #1042"),
    ("merchant-notification#dobirka", "Nová objednávka — platba při převzetí (dobírka)", "admin-objednavky",
     "Zákazník platí dobírkou. Zatím nic nezaplatil — peníze vybere Česká pošta při doručení a pošle je dál.",
     "Nová objednávka #1043 — platba při převzetí"),
    ("merchant-notification#odber", "Nová objednávka — platba při převzetí (osobní odběr)", "admin-objednavky",
     "Zákazník si objednávku vyzvedne v provozovně a zaplatí na místě. Zatím nic nezaplatil — po zaplacení klikněte u objednávky na „Objednávka zaplacena“, tím se vystaví faktura.",
     "Nová objednávka #1044 — platba při převzetí"),
    ("merchant-notification#z-poptavky", "Objednávka z poptávky — založená", "admin-objednavky",
     "Objednávku jste sama založila z poptávky zakázky. Zadání znáte, proto jen tenhle jeden e-mail.",
     "Objednávka #1048 z poptávky — založená"),
    ("merchant-notification#zakazka-cela", "Nová zakázka — zaplacená celá", "admin-zakazky",
     "Zakázka je zaplacená celá přes ComGate. Spolu s ní přijde i „přečtěte si zadání“.",
     "Nová zakázka #1045 — zaplacená celá"),
    ("merchant-notification#zakazka-zaloha", "Nová zakázka — zaplacená záloha", "admin-zakazky",
     "Zákazník zaplatil přes ComGate zálohu, zbytek doplatí později (výzvu k doplacení pošlete z objednávky). Spolu s ní přijde i „přečtěte si zadání“.",
     "Nová zakázka #1046 — zaplacená záloha 1 125 Kč"),
    ("merchant-notification#zakazka-cena-po-domluve", "Nová zakázka — cena po domluvě", "admin-zakazky",
     "Zakázka s cenou po domluvě — nic se zatím neplatilo. Cenu nastavíte u objednávky a zákazníkovi pošlete e-mail k zaplacení.",
     "Nová zakázka #1047 — cena po domluvě"),
    ("merchant-notification#zakazka-zadani", "Nová zakázka — přečtěte si zadání", "admin-zakazky",
     "Ke každé nové zakázce (vedle e-mailu o platbě) — zadání a fotky od zákazníka najdete v Zakázkách.",
     "Nová zakázka #1046 — přečtěte si zadání"),
];

const POPISKY: &[(&str, &str)] = &[
    ("preview", "Text v náhledu schránky (pod předmětem)"), ("eyebrow", "Malý nadpis nahoře"), ("title", "Nadpis"),
    ("accent", "Nadpis — zvýrazněný konec"), ("intro", "Úvodní odstavec"), ("lead", "Úvodní odstavec"), ("body", "Text"), ("text", "Text"),
    ("next", "Nadpis „Co bude dál“"), ("more", "Doplňující věta"), ("closing", "Rozloučení před podpisem"), ("cta", "Text tlačítka"),
    ("button", "Text tlačítka"), ("note", "Poznámka"), ("help", "Nápověda"),
];

fn lookup<'a>(table: &'a [(&str, &str)], k: &str) -> Option<&'a str> {
    table.iter().find(|(a, _)| *a == k).map(|(_, b)| *b)
}

/// `categoryOf(template)`.
fn category_of(t: &str) -> &'static str {
    if let Some(c) = KATEGORIE.iter().find(|(a, _)| *a == t).map(|(_, b)| *b) {
        return c;
    }
    if t.starts_with("course-") {
        "kurzy"
    } else if PRO_MAJITELKU.contains(&t) {
        "admin-ostatni"
    } else {
        "ostatni"
    }
}

fn categories_json() -> Value {
    Value::Array(CATEGORIES.iter().map(|(k, l, a)| json!({ "key": k, "label": l, "audience": a })).collect())
}

// ── katalog šablon ze služby obchodu ───────────────────────────────────────────────

/// Katalog: (id, předmět, pole v pořadí klíčů JSON).
type Catalog = Vec<Value>;

fn cache() -> &'static Mutex<Option<(Instant, Catalog)>> {
    static C: std::sync::OnceLock<Mutex<Option<(Instant, Catalog)>>> = std::sync::OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

/// `fetchEmailTemplateCatalog` — `GET {storefront}/api/internal/email/templates`, minuta v paměti.
async fn load_catalog(state: &AppState) -> Result<Catalog, String> {
    if let Some((at, c)) = cache().lock().ok().and_then(|g| g.clone()) {
        if at.elapsed() < Duration::from_secs(60) {
            return Ok(c);
        }
    }
    let var = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let (Some(base), Some(secret)) = (var("STOREFRONT_INTERNAL_URL").or_else(|| var("STOREFRONT_PUBLIC_URL")), var("SERVICE_PAIR_SECRET").or_else(|| var("REVALIDATE_SECRET"))) else {
        return Err("E-mailová služba storefrontu není nastavená — chybí STOREFRONT_INTERNAL_URL/STOREFRONT_PUBLIC_URL nebo SERVICE_PAIR_SECRET/REVALIDATE_SECRET.".into());
    };
    let url = format!("{}/api/internal/email/templates", base.trim_end_matches('/'));
    let res = state.http.get(&url).bearer_auth(&secret).timeout(Duration::from_secs(30)).send().await.map_err(|e| format!("E-mailová služba storefrontu neodpovídá ({url}): TypeError: fetch failed{}", if e.is_timeout() { " (timeout)" } else { "" }))?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    let parsed: Option<Value> = if text.is_empty() { None } else { serde_json::from_str(&text).ok() };
    if !status.is_success() {
        let msg = parsed.as_ref().and_then(|p| p.get("message")).and_then(Value::as_str).filter(|m| !m.is_empty()).map(str::to_string);
        return Err(msg.unwrap_or_else(|| {
            let snippet: String = String::from_utf16_lossy(&text.encode_utf16().take(200).collect::<Vec<u16>>());
            format!("HTTP {}{}", status.as_u16(), if text.is_empty() { String::new() } else { format!(": {snippet}") })
        }));
    }
    let Some(body) = parsed else { return Err(format!("E-mailová služba vrátila neplatnou odpověď ({url}).")) };
    let templates = body.get("templates").and_then(Value::as_array).cloned().unwrap_or_default();
    if let Ok(mut g) = cache().lock() {
        *g = Some((Instant::now(), templates.clone()));
    }
    Ok(templates)
}

fn info_of<'a>(catalog: &'a Catalog, t: &str) -> Option<&'a Value> {
    catalog.iter().find(|i| i.get("id").and_then(Value::as_str) == Some(t))
}

fn unavailable(detail: &str) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({ "message": format!("Seznam e-mailů teď nejde načíst — e-mailová služba obchodu (storefront) neodpovídá. {detail}") })),
    )
        .into_response()
}

/// `emailTextCatalog(stored, catalog)`.
fn email_text_catalog(stored: Option<&Value>, catalog: &Catalog) -> Vec<Value> {
    let mut list: Vec<(usize, usize, String, Value)> = Vec::new();
    let cat_rank = |k: &str| CATEGORIES.iter().position(|(c, _, _)| *c == k).unwrap_or(CATEGORIES.len());
    for t in TEMPLATE_IDS {
        let saved = stored.and_then(|s| s.get(*t)).and_then(Value::as_object).cloned().unwrap_or_default();
        let info = info_of(catalog, t);
        let fields: Vec<Value> = info
            .and_then(|i| i.get("fields"))
            .and_then(Value::as_object)
            .map(|f| {
                f.iter()
                    .filter_map(|(k, v)| {
                        let d = v.as_str()?;
                        Some(json!({ "key": k, "label": lookup(POPISKY, k).unwrap_or(k), "default": d, "value": saved.get(k).cloned().unwrap_or(json!("")) }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let subject_default = info.and_then(|i| i.get("subject")).and_then(Value::as_str).unwrap_or("").to_string();
        let for_owner = PRO_MAJITELKU.contains(t);
        let editable_subject = !PREDMET_Z_KODU.contains(t);
        let title = if *t == "merchant-notification" {
            "Ostatní upozornění".to_string()
        } else if subject_default.is_empty() {
            t.to_string()
        } else {
            subject_default.clone()
        };
        let category = category_of(t);
        let v = json!({
            "id": t,
            "template": t,
            "title": title,
            "audience": if for_owner { "owner" } else { "customer" },
            "forOwner": for_owner,
            "category": category,
            "when": lookup(KDY, t),
            "readOnly": !editable_subject && fields.is_empty(),
            "editableSubject": editable_subject,
            "editableBody": !fields.is_empty(),
            "subject": { "default": subject_default, "value": saved.get("subject").cloned().unwrap_or(json!("")) },
            "fields": fields,
        });
        list.push((cat_rank(category), usize::MAX, title, v));
    }
    for (i, (id, title, category, when, subject)) in ADMIN_VARIANTS.iter().enumerate() {
        let v = json!({
            "id": id, "template": "merchant-notification", "title": title, "audience": "owner", "forOwner": true,
            "category": category, "when": when, "readOnly": true, "editableSubject": false, "editableBody": false,
            "subject": { "default": subject, "value": "" }, "fields": [],
        });
        list.push((cat_rank(category), i, title.to_string(), v));
    }
    // Stabilní řazení jako `Array.prototype.sort` (V8 TimSort je stabilní).
    list.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then_with(|| crate::jobs::watches::cs_compare(&a.2, &b.2)));
    list.into_iter().map(|x| x.3).collect()
}

async fn settings(state: &AppState) -> Result<Map<String, Value>, ApiError> {
    let meta: Option<Option<Value>> = sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1").fetch_optional(&state.db).await?;
    let Some(meta) = meta else { return Err(ApiError::NotFound("No store found — merchant settings are stored on the store record.".into())) };
    Ok(parse(meta.as_ref().and_then(|m| m.get("merchant_settings"))))
}

async fn read(State(state): State<Arc<AppState>>) -> Response {
    let catalog = match load_catalog(&state).await {
        Ok(c) => c,
        Err(e) => return unavailable(&e),
    };
    match settings(&state).await {
        Ok(s) => Json(json!({ "emaily": email_text_catalog(s.get("email_texts"), &catalog), "kategorie": categories_json() })).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `cleanEmailTexts(template, values, catalog)`.
fn clean(template: &str, values: &Map<String, Value>, catalog: &Catalog) -> Map<String, Value> {
    let mut allowed = vec!["subject".to_string()];
    if let Some(f) = info_of(catalog, template).and_then(|i| i.get("fields")).and_then(Value::as_object) {
        allowed.extend(f.iter().filter(|(_, v)| v.is_string()).map(|(k, _)| k.clone()));
    }
    values
        .iter()
        .filter_map(|(k, v)| {
            let s = v.as_str()?;
            if !allowed.contains(k) {
                return None;
            }
            // `String(value).slice(0, 5000)` — UTF-16 jednotky.
            let cut = String::from_utf16_lossy(&s.encode_utf16().take(5000).collect::<Vec<u16>>());
            (!cut.trim().is_empty()).then(|| (k.clone(), Value::String(cut)))
        })
        .collect()
}

async fn save(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let b = raw.json().unwrap_or_default();
    let template = b.get("template").and_then(Value::as_str).unwrap_or("").to_string();
    if !TEMPLATE_IDS.contains(&template.as_str()) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "Takový e-mail neznáme." }))).into_response();
    }
    let catalog = match load_catalog(&state).await {
        Ok(c) => c,
        Err(e) => return unavailable(&e),
    };
    // `typeof values === "object"` — i pole (klíče indexy) a `null` (→ `{}`).
    let values: Map<String, Value> = match b.get("values") {
        Some(Value::Object(m)) => m.clone(),
        Some(Value::Array(a)) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        _ => Map::new(),
    };
    let cleaned = clean(&template, &values, &catalog);
    let mut texts = Map::new();
    texts.insert(template, Value::Object(cleaned));
    let mut patch = Map::new();
    patch.insert("email_texts".into(), Value::Object(texts));
    match super::settings::apply_patch(&state, &patch).await {
        Ok(s) => Json(json!({ "emaily": email_text_catalog(s.get("email_texts"), &catalog), "kategorie": categories_json() })).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `renderEmailPreview` pro běžnou šablonu: `{template, preview: true, texts, legal_facts}`.
async fn preview(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let b = raw.json().unwrap_or_default();
    let template = b.get("template").and_then(Value::as_str).unwrap_or("").to_string();
    // Podoby majitelky (díl 7): šablona `merchant-notification` se vzorovou objednávkou
    // (`ADMIN_VARIANTS[].props` z `lib/email-texts.ts`, `email_variants.json`).
    let variant: Option<Value> = if template == "merchant-notification" {
        Some(json!({ "title": "Ostatní upozornění", "props": { "title": "Doplatek přijat", "description": "3 375 Kč · zakázka #1046 · Jana Nováková
Zakázka je zaplacená a připravená k odeslání." } }))
    } else {
        serde_json::from_str::<Vec<Value>>(include_str!("email_variants.json")).ok().and_then(|l| l.into_iter().find(|v| v.get("id").and_then(Value::as_str) == Some(template.as_str())))
    };
    if !TEMPLATE_IDS.contains(&template.as_str()) && variant.is_none() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "Takový e-mail neznáme." }))).into_response();
    }
    let fail = |detail: &str| (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "message": format!("Náhled teď nejde vykreslit — e-mailová služba obchodu (storefront) neodpovídá. {detail}") }))).into_response();
    let catalog = match load_catalog(&state).await {
        Ok(c) => c,
        Err(e) => return fail(&e),
    };
    let values: Map<String, Value> = match b.get("values") {
        Some(Value::Object(m)) => m.clone(),
        Some(Value::Array(a)) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        _ => Map::new(),
    };
    let cleaned = if variant.is_some() { Map::new() } else { clean(&template, &values, &catalog) };
    let legal = match settings(&state).await {
        Ok(s) => crate::provoz::legal_facts::resolve(s.get("legal_facts")),
        Err(_) => Value::Null,
    };
    let body = match &variant {
        Some(v) => json!({ "template": "merchant-notification", "data": v.get("props").cloned().unwrap_or(json!({})), "legal_facts": legal }),
        None => json!({ "template": template, "preview": true, "mark_copy": true, "texts": cleaned, "legal_facts": legal }),
    };
    let var = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let (Some(base), Some(secret)) = (var("STOREFRONT_INTERNAL_URL").or_else(|| var("STOREFRONT_PUBLIC_URL")), var("SERVICE_PAIR_SECRET").or_else(|| var("REVALIDATE_SECRET"))) else {
        return fail("E-mailová služba storefrontu není nastavená — chybí STOREFRONT_INTERNAL_URL/STOREFRONT_PUBLIC_URL nebo SERVICE_PAIR_SECRET/REVALIDATE_SECRET.");
    };
    let url = format!("{}/api/internal/email/render", base.trim_end_matches('/'));
    let res = match state.http.post(&url).bearer_auth(&secret).json(&body).timeout(Duration::from_secs(30)).send().await {
        Ok(r) => r,
        Err(_) => return fail(&format!("E-mailová služba storefrontu neodpovídá ({url}): TypeError: fetch failed")),
    };
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    let parsed: Option<Value> = if text.is_empty() { None } else { serde_json::from_str(&text).ok() };
    if !status.is_success() {
        let msg = parsed.as_ref().and_then(|p| p.get("message")).and_then(Value::as_str).filter(|m| !m.is_empty()).map(str::to_string);
        let snippet = String::from_utf16_lossy(&text.encode_utf16().take(200).collect::<Vec<u16>>());
        return fail(&msg.unwrap_or_else(|| format!("HTTP {}{}", status.as_u16(), if text.is_empty() { String::new() } else { format!(": {snippet}") })));
    }
    let Some(r) = parsed else { return fail(&format!("E-mailová služba vrátila neplatnou odpověď ({url}).")) };
    if let Some(v) = &variant {
        let subject = v.pointer("/props/title").filter(|t| !t.is_null()).or(v.get("title")).cloned().unwrap_or(Value::Null);
        return Json(json!({ "html": r.get("html").cloned().unwrap_or(Value::Null), "subject": subject })).into_response();
    }
    let own = cleaned.get("subject").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let fallback = info_of(&catalog, &template).and_then(|i| i.get("subject")).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let subject = own.or(fallback).map(Value::String).unwrap_or_else(|| r.get("subject").cloned().unwrap_or(Value::Null));
    Json(json!({ "html": r.get("html").cloned().unwrap_or(Value::Null), "subject": subject })).into_response()
}
