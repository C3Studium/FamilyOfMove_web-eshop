//! Poptávka zakázky ze stránky Výroba — `POST /store/commission-inquiries`
//! (`api/store/commission-inquiries/route.ts`, `lib/commission-inquiry.ts`, díl „feat-store“).
//!
//! Pořadí jako v Meduse:
//! 1. honeypot (`website`) na syrovém těle → tiché `200 {ok: true}`,
//! 2. schéma (`CommissionInquirySchema`, zod 4 — první hláška; anglická → obecná česká)
//!    a fotky (typ, obsah podle prvních bajtů, 6 MB / kus, 9 MB dohromady) → `400 {message}`,
//! 3. omezovač v paměti procesu (e-mail 3 / 10 min, IP 3 / 10 min, obchod 8 / h a 20 / den)
//!    → `429 {message}`; odmítnutý pokus nic nezapisuje,
//! 4. fotky do soukromého úložiště (výpadek = poptávka bez fotek, majitelka se to dozví),
//!    zvonek + e-mail majitelce (`Reply-To` zákazník; selhání = `502`), vyplněná pole k položce
//!    zvonku (stránka Poptávky v adminu), potvrzení zákazníkovi `commission-inquiry-received`.
//!
//! IP klienta: Medusa (`trust proxy = 1`) bere poslední adresu z `X-Forwarded-For`, jinak
//! adresu spojení. Rust adresu spojení nezná (`axum::serve` bez `ConnectInfo`, známé z auditu)
//! — bez `X-Forwarded-For` počítá všechny pod „unknown“.

use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};

use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Datelike, Timelike, Utc};
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::sync::Arc;

use crate::{
    provoz::{
        customer_email as ce,
        notify::{self, Audience, EmailOutcome, MerchantNotification},
        Ctx,
    },
    AppState,
};

type Obj = Map<String, Value>;

const INVALID: &str = "Zkontrolujte prosím vyplněné údaje — něco chybí, nebo je v jiném tvaru.";
const TOO_MANY: &str = "Poptávek přišlo krátce po sobě příliš mnoho. Zkuste to prosím za chvíli, nebo napište rovnou na e-mail.";
const BUSY: &str = "Poptávek teď chodí nezvykle mnoho, tak jsme příjem na chvíli přibrzdili. Napište nám prosím rovnou na e-mail.";
const SEND_FAILED: &str = "Poptávku se nepodařilo odeslat. Zkuste to prosím znovu, nebo napište rovnou na e-mail.";
/// `bodyParser: { sizeLimit: "14mb" }`.
const BODY_LIMIT: usize = 14 * 1024 * 1024;
const MAX_PHOTOS: usize = 6;
const MAX_PHOTO_BYTES: usize = 6 * 1024 * 1024;
const MAX_PHOTOS_TOTAL: usize = 9 * 1024 * 1024;
const MINUTE: i64 = 60 * 1000;

fn msg(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

// ── schéma ───────────────────────────────────────────────────────────────────────

fn trim(s: &str) -> String {
    crate::admin::write::shipping_label_form::js_trim(s).to_string()
}

fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Ověřený vstup (`parsed.data`).
#[derive(Default, Debug)]
struct Input {
    description: String,
    dimensions: Option<String>,
    motif: Option<String>,
    deadline: Option<String>,
    name: String,
    email: String,
    phone: Option<String>,
    terms_version: Option<String>,
    /// (název souboru, typ, data)
    photos: Vec<(String, String, String)>,
    photo_data_len: usize,
    product_handle: Option<String>,
    product_title: Option<String>,
    country_code: Option<String>,
}

/// První hláška zod (pořadí klíčů schématu).
#[derive(Default)]
struct First(Option<String>);

impl First {
    fn put(&mut self, m: impl Into<String>) {
        if self.0.is_none() {
            self.0 = Some(m.into());
        }
    }
}

fn received(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::String(_)) => "string",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

/// Text: `None` = chybí (u nepovinného). `min` = hláška pro prázdný.
fn text(f: &mut First, v: Option<&Value>, required: bool, min: Option<&str>, max: usize, max_msg: &str) -> Option<String> {
    match v {
        None if !required => None,
        Some(Value::String(s)) => {
            let t = trim(s);
            if let Some(m) = min {
                if len(&t) < 1 {
                    f.put(m);
                }
            }
            if len(&t) > max {
                f.put(max_msg);
            }
            Some(t)
        }
        other => {
            f.put(format!("Invalid input: expected string, received {}", received(other)));
            None
        }
    }
}

fn optional_text(f: &mut First, v: Option<&Value>, max: usize, label: &str) -> Option<String> {
    text(f, v, false, None, max, &format!("{label} je moc dlouhé — zkraťte ho prosím na {max} znaků."))
}

/// `CommissionInquirySchema.safeParse(body)` → vstup, nebo hláška (`firstIssueMessage`).
fn parse(body: &Value) -> Result<Input, String> {
    let mut f = First::default();
    let Value::Object(b) = body else { return Err(INVALID.into()) };
    let mut i = Input {
        description: text(&mut f, b.get("description"), true, Some("Napište prosím, co si představujete."), 4000, "Popis je moc dlouhý — zkraťte ho prosím na 4000 znaků.").unwrap_or_default(),
        dimensions: optional_text(&mut f, b.get("dimensions"), 300, "Pole s rozměry"),
        motif: optional_text(&mut f, b.get("motif"), 500, "Pole s motivem"),
        deadline: optional_text(&mut f, b.get("deadline"), 200, "Pole s termínem"),
        name: text(&mut f, b.get("name"), true, Some("Napište prosím své jméno."), 200, "Jméno je moc dlouhé.").unwrap_or_default(),
        ..Default::default()
    };
    i.email = match b.get("email") {
        Some(Value::String(s)) => {
            let t = trim(s);
            if len(&t) > 320 {
                f.put("E-mail je moc dlouhý.");
            }
            if !crate::admin::write::shipping_label_form::zod_email(&t) {
                f.put("Zkontrolujte prosím e-mail — na něj vám pošlu nabídku.");
            }
            t
        }
        other => {
            f.put(format!("Invalid input: expected string, received {}", received(other)));
            String::new()
        }
    };
    i.phone = match b.get("phone") {
        None => None,
        Some(Value::String(s)) => {
            let t = trim(s);
            if len(&t) > 40 {
                f.put("Telefon je moc dlouhý.");
            }
            if !t.is_empty() && t.chars().filter(char::is_ascii_digit).count() < 6 {
                f.put("Zkontrolujte prosím telefon, nebo ho nechte prázdný.");
            }
            Some(t)
        }
        other => {
            f.put(format!("Invalid input: expected string, received {}", received(other)));
            None
        }
    };
    if b.get("terms_accepted") != Some(&Value::Bool(true)) {
        f.put("Bez souhlasu s obchodními podmínkami poptávku odeslat nejde.");
    }
    i.terms_version = match b.get("terms_version") {
        None => None,
        Some(Value::String(s)) => {
            let t = trim(s);
            if !regex::Regex::new(r"^(\d{4}-\d{2}-\d{2}|unknown)$").expect("regex").is_match(&t) {
                f.put("Neplatná verze podmínek.");
            }
            Some(t)
        }
        other => {
            f.put(format!("Invalid input: expected string, received {}", received(other)));
            None
        }
    };
    match b.get("photos") {
        None => {}
        Some(Value::Array(list)) => {
            for p in list {
                let Value::Object(o) = p else {
                    f.put(format!("Invalid input: expected object, received {}", received(Some(p))));
                    continue;
                };
                let name = text(&mut f, o.get("filename"), true, Some("Too small: expected string to have >=1 characters"), 255, "Too big: expected string to have <=255 characters");
                let mime = text(&mut f, o.get("mime_type"), true, Some("Too small: expected string to have >=1 characters"), 100, "Too big: expected string to have <=100 characters");
                let data = match o.get("data") {
                    Some(Value::String(s)) => {
                        if s.is_empty() {
                            f.put("Too small: expected string to have >=1 characters");
                        }
                        Some(s.clone())
                    }
                    other => {
                        f.put(format!("Invalid input: expected string, received {}", received(other)));
                        None
                    }
                };
                if let (Some(n), Some(m), Some(d)) = (name, mime, data) {
                    i.photo_data_len += d.encode_utf16().count();
                    i.photos.push((n, m, d));
                }
            }
            if list.len() > MAX_PHOTOS {
                f.put(format!("Přiložit jde nejvýš {MAX_PHOTOS} fotek."));
            }
        }
        other => f.put(format!("Invalid input: expected array, received {}", received(other))),
    }
    i.product_handle = optional_text(&mut f, b.get("product_handle"), 200, "Odkaz na výrobek");
    i.product_title = optional_text(&mut f, b.get("product_title"), 200, "Název výrobku");
    i.country_code = text(&mut f, b.get("country_code"), false, None, 8, "Too big: expected string to have <=8 characters");
    match b.get("website") {
        None => {}
        Some(Value::String(s)) => {
            if len(s) > 400 {
                f.put("Too big: expected string to have <=400 characters");
            }
        }
        other => f.put(format!("Invalid input: expected string, received {}", received(other))),
    }
    match f.0 {
        None => Ok(i),
        Some(m) if m.to_lowercase().chars().any(|c| "áčďéěíňóřšťúůýž".contains(c)) => Err(m),
        Some(_) => Err(INVALID.into()),
    }
}

// ── fotky ────────────────────────────────────────────────────────────────────────

/// `matchesImageSignature`.
fn signature_ok(mime: &str, b: &[u8]) -> bool {
    match mime {
        "image/jpeg" => b.len() > 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff,
        "image/png" => b.len() > 8 && b[..8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        "image/webp" => b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP",
        "image/heic" => b.len() > 12 && &b[4..8] == b"ftyp",
        _ => false,
    }
}

/// `safeInquiryFileName`.
fn safe_file_name(name: &str) -> String {
    let folded = crate::store::orders::claims::rules::bez_diakritiky_keep_case(name);
    let mut out = String::new();
    for c in folded.chars() {
        let c = if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' };
        if c == '-' && out.ends_with('-') {
            continue;
        }
        out.push(c);
    }
    let out = out.trim_start_matches(['-', '.']).to_string();
    let units: Vec<u16> = out.encode_utf16().collect();
    let tail = String::from_utf16_lossy(&units[units.len().saturating_sub(100)..]);
    format!("poptavka-{}", if tail.is_empty() { "foto" } else { &tail })
}

/// `preparePhotos` → (název, typ, bajty), nebo hláška.
fn prepare_photos(photos: &[(String, String, String)]) -> Result<Vec<(String, String, Vec<u8>)>, &'static str> {
    if photos.len() > MAX_PHOTOS {
        return Err("Přiložit jde nejvýš 6 fotek.");
    }
    let mut out = vec![];
    let mut total = 0usize;
    for (name, mime, data) in photos {
        let mime = trim(mime).to_lowercase();
        if !["image/jpeg", "image/png", "image/webp", "image/heic"].contains(&mime.as_str()) {
            return Err("Přiložte prosím fotku ve formátu JPG, PNG, WEBP nebo HEIC.");
        }
        let payload = match data.find(',') {
            Some(c) if data.starts_with("data:") => &data[c + 1..],
            _ => data.as_str(),
        };
        let bytes = super::me_writes::node_base64(payload);
        if bytes.is_empty() {
            return Err("Jedna z fotek dorazila prázdná. Zkuste ji přidat znovu.");
        }
        if bytes.len() > MAX_PHOTO_BYTES {
            return Err("Fotka je příliš velká — pošlete prosím menší než 6 MB.");
        }
        if !signature_ok(&mime, &bytes) {
            return Err("Jeden ze souborů není fotka, za kterou se vydává. Přidejte ho prosím znovu.");
        }
        total += bytes.len();
        if total > MAX_PHOTOS_TOTAL {
            return Err("Fotky jsou dohromady příliš velké. Přiložte jich prosím méně, zbytek mi můžete poslat e-mailem.");
        }
        out.push((safe_file_name(name), mime, bytes));
    }
    Ok(out)
}

// ── omezovač ─────────────────────────────────────────────────────────────────────

/// `createWindowLimiter` — klouzavé okno v paměti procesu.
struct Limiter {
    name: &'static str,
    window: i64,
    limit: usize,
    max_keys: usize,
    hits: HashMap<String, (u64, Vec<i64>)>,
    seq: u64,
}

impl Limiter {
    fn new(name: &'static str, window: i64, limit: usize, max_keys: usize) -> Self {
        Limiter { name, window, limit, max_keys, hits: HashMap::new(), seq: 0 }
    }
    fn live(&self, key: &str, now: i64) -> Vec<i64> {
        self.hits.get(key).map(|(_, s)| s.iter().copied().filter(|t| now - t < self.window).collect()).unwrap_or_default()
    }
    fn allows(&self, key: &str, now: i64) -> bool {
        self.live(key, now).len() < self.limit
    }
    fn record(&mut self, key: &str, now: i64) {
        let mut stamps = self.live(key, now);
        stamps.push(now);
        self.seq += 1;
        self.hits.insert(key.to_string(), (self.seq, stamps));
        if self.hits.len() > self.max_keys {
            let window = self.window;
            self.hits.retain(|_, (_, s)| s.iter().any(|t| now - t < window));
            while self.hits.len() > self.max_keys {
                let Some(oldest) = self.hits.iter().min_by_key(|(_, (seq, _))| *seq).map(|(k, _)| k.clone()) else { break };
                self.hits.remove(&oldest);
            }
        }
    }
}

static LIMITERS: OnceLock<Mutex<[Limiter; 4]>> = OnceLock::new();

/// `consumeAll` — jméno okna, které odmítlo, nebo `None` (pak se pokus zapíše do všech).
fn consume_all(email: &str, ip: &str, now: i64) -> Option<&'static str> {
    let lock = LIMITERS.get_or_init(|| {
        Mutex::new([
            Limiter::new("email", 10 * MINUTE, 3, 5000),
            Limiter::new("ip", 10 * MINUTE, 3, 5000),
            Limiter::new("global", 60 * MINUTE, 8, 1),
            Limiter::new("global", 24 * 60 * MINUTE, 20, 1),
        ])
    });
    let mut l = lock.lock().unwrap_or_else(|e| e.into_inner());
    let keys = [email, ip, "*", "*"];
    for (lim, key) in l.iter().zip(keys) {
        if !lim.allows(key, now) {
            return Some(lim.name);
        }
    }
    for (lim, key) in l.iter_mut().zip(keys) {
        lim.record(key, now);
    }
    None
}

/// `req.ip` s `trust proxy = 1`: poslední adresa z `X-Forwarded-For`.
fn client_ip(headers: &axum::http::HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').map(str::trim).filter(|s| !s.is_empty()).last())
        .map(str::to_string)
        .unwrap_or_else(|| "unknown".into())
}

// ── texty ────────────────────────────────────────────────────────────────────────

/// `formatPragueDateTime(date, withSeconds)` — „5. 3. 2026 09:04:09“.
fn prague_date_time(t: DateTime<Utc>, seconds: bool) -> String {
    let l = crate::checkout::legal::prague_local(t);
    let time = if seconds { format!("{:02}:{:02}:{:02}", l.hour(), l.minute(), l.second()) } else { format!("{:02}:{:02}", l.hour(), l.minute()) };
    format!("{}. {}. {} {time}", l.day(), l.month(), l.year())
}

/// `termsVersionLabel` — „15. 10. 2026“ z `2026-10-15`.
fn terms_label(version: &str) -> Option<String> {
    let c = regex::Regex::new(r"^(\d{4})-(\d{2})-(\d{2})$").expect("regex").captures(version)?;
    Some(format!("{}. {}. {}", c[3].parse::<u32>().ok()?, c[2].parse::<u32>().ok()?, &c[1]))
}

/// `photoCountLabel`.
fn photo_count(n: usize) -> String {
    match n {
        1 => "1 fotka".into(),
        2..=4 => format!("{n} fotky"),
        _ => format!("{n} fotek"),
    }
}

/// `neutralizeLinks`.
fn neutralize(text: &str) -> String {
    regex::Regex::new(r"(?i)(?-u:\b)(?:https?://|www\.)\S+").expect("regex").replace_all(text, "(odkaz)").to_string()
}

/// `truncateForEcho(text, max)` (UTF-16 jednotky jako `slice`).
fn truncate(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= max {
        return text.to_string();
    }
    format!("{}…", String::from_utf16_lossy(&units[..max]).trim_end())
}

fn clean(v: &Option<String>) -> String {
    v.as_deref().map(trim).unwrap_or_default()
}

/// `inquiryDigest` — otisk poptávky pro klíče notifikací (den v Praze + obsah).
fn digest(i: &Input, at: DateTime<Utc>) -> String {
    let day = crate::checkout::legal::prague_date(at);
    let line = [
        day,
        i.email.to_lowercase(),
        i.description.clone(),
        clean(&i.dimensions),
        clean(&i.motif),
        clean(&i.deadline),
        i.photos.len().to_string(),
        i.photo_data_len.to_string(),
    ]
    .join("|");
    Sha1::digest(line.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// `buildInquiryOwnerNotification` → (klíč, titulek, popis).
fn owner_text(ctx: &Ctx, i: &Input, at: DateTime<Utc>, urls: &[String], failed: usize) -> (String, String, String) {
    let opt = |label: &str, v: &Option<String>| format!("{label}: {}", Some(clean(v)).filter(|s| !s.is_empty()).unwrap_or_else(|| "neuvedeno".into()));
    let mut lines: Vec<String> = vec![
        "Nová poptávka zakázky ze stránky Výroba. Odpovědí na tento e-mail píšete rovnou zákazníkovi.".into(),
        String::new(),
        format!("Od: {} <{}>", i.name, i.email),
        format!("Telefon: {}", Some(clean(&i.phone)).filter(|s| !s.is_empty()).unwrap_or_else(|| "neuveden".into())),
        String::new(),
    ];
    // `productLines`
    let handle = clean(&i.product_handle);
    let title = Some(clean(&i.product_title)).filter(|s| !s.is_empty()).unwrap_or_else(|| handle.clone());
    if !title.is_empty() {
        let base = ce::storefront_base(ctx);
        let link = if !base.is_empty() && !handle.is_empty() { format!("{base}/products/{handle}") } else { String::new() };
        lines.push(format!("K výrobku: {title}{}", if link.is_empty() { String::new() } else { format!(" — {link}") }));
        lines.push(String::new());
    }
    lines.push("Co si představuje:".into());
    lines.push(i.description.clone());
    lines.push(String::new());
    lines.push(opt("Rozměry", &i.dimensions));
    lines.push(opt("Motiv / text / číslo", &i.motif));
    lines.push(opt("Termín", &i.deadline));
    lines.push(String::new());
    if urls.is_empty() {
        lines.push("Fotografie místa: žádné".into());
    } else {
        lines.push(format!("Fotografie místa ({}):", urls.len()));
        lines.extend(urls.iter().cloned());
    }
    if failed > 0 {
        lines.push(format!("Pozor: {} se nepodařilo uložit — požádejte zákazníka, ať je pošle e-mailem.", photo_count(failed)));
    }
    lines.push(String::new());
    let version = Some(clean(&i.terms_version)).filter(|s| !s.is_empty()).unwrap_or_else(|| "unknown".into());
    let label = terms_label(&version);
    lines.push(format!(
        "Souhlas s obchodními podmínkami: ano — verze {}, udělen {} (čas serveru, Praha; {}).",
        match &label {
            Some(l) => format!("{version} (účinná od {l})"),
            None => "neznámá".into(),
        },
        prague_date_time(at, true),
        crate::db::iso(at)
    ));
    lines.push(String::new());
    lines.push("Další krok: nabídka s cenou, dodací lhůtou a výší zálohy a s poučením, že zakázku vyrobenou podle zadání nelze vrátit ve 14denní lhůtě (§ 1837 písm. d) OZ).".into());
    (format!("mn:commission-inquiry:{}", digest(i, at)), format!("Poptávka zakázky — {}", i.name), lines.join("\n"))
}

/// `localeForCountry` — Česko a Slovensko česky, jiná země anglicky, prázdná česky.
fn locale_for_country(cc: Option<&str>) -> &'static str {
    let code = cc.map(|c| c.trim().to_lowercase()).unwrap_or_default();
    if code.len() != 2 || !code.chars().all(|c| c.is_ascii_lowercase()) {
        return "cs";
    }
    if code == "cz" || code == "sk" { "cs" } else { "en" }
}

/// `formatEmailDate(…, "en")` — „05/03/2026“ (en-GB, Praha).
fn en_date(t: DateTime<Utc>) -> String {
    let l = crate::checkout::legal::prague_local(t);
    format!("{:02}/{:02}/{}", l.day(), l.month(), l.year())
}

/// `buildInquiryCustomerEmail` → data šablony `commission-inquiry-received`.
fn customer_data(ctx: &Ctx, i: &Input, at: DateTime<Utc>, photos: usize, reply_to: &str) -> Obj {
    let locale = locale_for_country(i.country_code.as_deref());
    let echo = |v: &Option<String>| {
        let t = clean(v);
        if t.is_empty() { Value::Null } else { json!(truncate(&neutralize(&t), 300)) }
    };
    let version = Some(clean(&i.terms_version)).filter(|s| !s.is_empty()).unwrap_or_else(|| "unknown".into());
    let base = ce::storefront_base(ctx).trim_end_matches('/').to_string();
    let version_label = match terms_label(&version) {
        Some(l) if locale == "cs" => Some(l),
        Some(_) => chrono::NaiveDate::parse_from_str(&version, "%Y-%m-%d").ok().map(|d| format!("{:02}/{:02}/{}", d.day(), d.month(), d.year())),
        None => None,
    };
    let mut d = Obj::new();
    d.insert("customerName".into(), json!(i.name));
    d.insert("description".into(), json!(truncate(&neutralize(&i.description), 1200)));
    d.insert("dimensions".into(), echo(&i.dimensions));
    d.insert("motif".into(), echo(&i.motif));
    d.insert("deadline".into(), echo(&i.deadline));
    d.insert("phone".into(), Some(clean(&i.phone)).filter(|s| !s.is_empty()).map(Value::String).unwrap_or(Value::Null));
    d.insert("photoCount".into(), json!(photos));
    d.insert("termsVersion".into(), json!(version));
    d.insert("termsVersionLabel".into(), version_label.map(Value::String).unwrap_or(Value::Null));
    d.insert("consentedAt".into(), json!(crate::db::iso(at)));
    let cs_label = prague_date_time(at, false);
    d.insert(
        "consentedAtLabel".into(),
        json!(if locale == "cs" { cs_label } else { format!("{} {}", en_date(at), cs_label.split(' ').next_back().unwrap_or("")) }),
    );
    d.insert("termsUrl".into(), if base.is_empty() { Value::Null } else { json!(format!("{base}/smluvni-podminky#vyroba-na-zakazku")) });
    d.insert("privacyUrl".into(), if base.is_empty() { Value::Null } else { json!(format!("{base}/ochrana-osobnich-udaju")) });
    if !reply_to.is_empty() {
        d.insert("reply_to".into(), json!(reply_to));
    }
    if locale != "cs" {
        d.insert("locale".into(), json!(locale));
    }
    d
}

// ── routa ────────────────────────────────────────────────────────────────────────

/// `POST /store/commission-inquiries`.
pub async fn post(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let headers = req.headers().clone();
    let body = match axum::body::to_bytes(req.into_body(), 64 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return msg(StatusCode::INTERNAL_SERVER_ERROR, "An unknown error occurred."),
    };
    if body.len() > BODY_LIMIT {
        // `bodyParser` odmítne tělo dřív, než se dostane k zapisovači deníku.
        let mut r = (StatusCode::PAYLOAD_TOO_LARGE, Json(json!({ "message": "request entity too large", "type": "unknown_error" }))).into_response();
        r.extensions_mut().insert(super::denik::Zapsano);
        return r;
    }
    let body: Value = if body.iter().all(u8::is_ascii_whitespace) { json!({}) } else { serde_json::from_slice(&body).unwrap_or(Value::Null) };
    // 1) honeypot na syrovém těle
    if body.get("website").and_then(Value::as_str).is_some_and(|w| !trim(w).is_empty()) {
        return Json(json!({ "ok": true })).into_response();
    }
    // 2) schéma a fotky
    let input = match parse(&body) {
        Ok(i) => i,
        Err(m) => return msg(StatusCode::BAD_REQUEST, &m),
    };
    let files = match prepare_photos(&input.photos) {
        Ok(f) => f,
        Err(m) => return msg(StatusCode::BAD_REQUEST, m),
    };
    // 3) omezovač
    let now = Utc::now();
    if let Some(refused) = consume_all(&input.email.to_lowercase(), &client_ip(&headers), now.timestamp_millis()) {
        tracing::warn!("[poptávka] odmítnuto omezovačem ({refused})");
        return msg(StatusCode::TOO_MANY_REQUESTS, if refused == "global" { BUSY } else { TOO_MANY });
    }
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    // 4) fotky (výpadek úložiště = poptávka bez fotek)
    let mut urls: Vec<String> = vec![];
    let mut failed = 0usize;
    if !files.is_empty() {
        for (name, mime, bytes) in &files {
            match super::upload::create_file(&state.http, name, mime, bytes.clone(), true).await {
                Ok(u) => urls.push(u),
                Err(e) => {
                    tracing::warn!("[poptávka] fotky se nepodařilo uložit: {e}");
                    urls.clear();
                    failed = files.len();
                    break;
                }
            }
        }
    }
    let (key, title, description) = owner_text(&ctx, &input, now, &urls, failed);
    let n = MerchantNotification {
        key: key.clone(),
        title,
        description: Some(description),
        audience: Some(Audience::Owner),
        email: true,
        reply_to: Some(input.email.clone()),
        images: urls.clone(),
        ..Default::default()
    };
    match notify::notify_merchant(&ctx, &n).await {
        Ok(EmailOutcome::NoRecipient) => tracing::warn!("[poptávka] e-mail majitelce neodešel — chybí adresa pro oznámení; zůstal jen zvonek."),
        Ok(_) => {}
        Err(e) => {
            tracing::error!("[poptávka] upozornění majitelce selhalo: {e}");
            return msg(StatusCode::BAD_GATEWAY, SEND_FAILED);
        }
    }
    // Vyplněná pole k položce zvonku (`attachStoredInquiry`) — první údaje zůstávají.
    let stored = json!({
        "name": input.name,
        "email": input.email,
        "phone": Some(clean(&input.phone)).filter(|s| !s.is_empty()),
        "description": input.description,
        "dimensions": Some(clean(&input.dimensions)).filter(|s| !s.is_empty()),
        "motif": Some(clean(&input.motif)).filter(|s| !s.is_empty()),
        "deadline": Some(clean(&input.deadline)).filter(|s| !s.is_empty()),
        "product_title": Some(clean(&input.product_title)).filter(|s| !s.is_empty()).or_else(|| Some(clean(&input.product_handle)).filter(|s| !s.is_empty())),
        "product_handle": Some(clean(&input.product_handle)).filter(|s| !s.is_empty()),
        "photo_urls": urls,
        "photos_failed": failed,
        "received_at": crate::db::iso(now),
    });
    let attached: anyhow::Result<()> = async {
        let row = sqlx::query("select id, data from notification where idempotency_key = $1 and channel = 'feed' and trigger_type = 'commission-inquiry' limit 1")
            .bind(&key)
            .fetch_optional(&state.db)
            .await?
            .map(|r| crate::db::row_json(&r));
        let Some(row) = row else { return Ok(()) };
        let data = row.get("data").and_then(Value::as_object).cloned().unwrap_or_default();
        let has = data.get("inquiry").and_then(Value::as_object).is_some_and(|s| {
            let ok = |k: &str| s.get(k).and_then(Value::as_str).is_some_and(|v| !trim(v).is_empty());
            ok("email") && ok("description")
        });
        if has {
            return Ok(());
        }
        let mut data = data;
        data.insert("inquiry".into(), stored);
        sqlx::query("update notification set data = $2, updated_at = now() where id = $1").bind(row.get("id").and_then(Value::as_str)).bind(Value::Object(data)).execute(&state.db).await?;
        Ok(())
    }
    .await;
    if let Err(e) = attached {
        tracing::warn!("[poptávka] údaje k poptávce se nepodařilo uložit: {e}");
    }
    // Potvrzení zákazníkovi (výpadek se jen zaloguje).
    let facts = crate::checkout::legal::live_facts(&ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
    let live = facts.get("seller.email").and_then(Value::as_str).map(trim).filter(|s| !s.is_empty());
    let reply_to = live.or_else(|| std::env::var("SELLER_EMAIL").ok().filter(|s| !s.trim().is_empty())).unwrap_or_else(|| "eshop@familyofmove.cz".into());
    let data = customer_data(&ctx, &input, now, urls.len(), trim(&reply_to).as_str());
    let sent = ce::send_customer_email(
        &ctx,
        ce::CustomerEmail { template: "commission-inquiry-received".into(), to: Some(input.email.clone()), key: format!("commission-inquiry:{}", digest(&input, now)), data, order_id: None, locale: None },
    )
    .await;
    if let Err(e) = sent {
        tracing::warn!("[poptávka] potvrzení zákazníkovi se nepodařilo založit: {e}");
    }
    Json(json!({ "ok": true, "photos": urls.len() })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_prvni_hlaska() {
        let ok = json!({ "description": " Mísa ", "name": "Jana", "email": "jana@example.test", "terms_accepted": true, "phone": "777 123 456" });
        let i = parse(&ok).expect("platné");
        assert_eq!(i.description, "Mísa");
        assert_eq!(parse(&json!({ "name": "Jana", "email": "jana@example.test", "terms_accepted": true })).unwrap_err(), INVALID);
        assert_eq!(parse(&json!({ "description": " ", "name": "Jana", "email": "x", "terms_accepted": true })).unwrap_err(), "Napište prosím, co si představujete.");
        assert_eq!(parse(&json!({ "description": "x", "name": "Jana", "email": "jana@example.test" })).unwrap_err(), "Bez souhlasu s obchodními podmínkami poptávku odeslat nejde.");
        assert_eq!(parse(&json!({ "description": "x", "name": "Jana", "email": "jana@example.test", "terms_accepted": true, "phone": "12" })).unwrap_err(), "Zkontrolujte prosím telefon, nebo ho nechte prázdný.");
    }

    #[test]
    fn texty() {
        assert_eq!(safe_file_name("Fotka zahrady č. 1.JPG"), "poptavka-Fotka-zahrady-c.-1.JPG");
        assert_eq!(safe_file_name("..."), "poptavka-foto");
        assert_eq!(neutralize("viz https://x.cz/a a www.y.cz"), "viz (odkaz) a (odkaz)");
        assert_eq!(photo_count(3), "3 fotky");
        assert_eq!(terms_label("2026-01-01").as_deref(), Some("1. 1. 2026"));
        let t = DateTime::parse_from_rfc3339("2026-03-05T08:04:09Z").unwrap().with_timezone(&Utc);
        assert_eq!(prague_date_time(t, true), "5. 3. 2026 09:04:09");
        assert_eq!(locale_for_country(Some("DE")), "en");
    }
}
