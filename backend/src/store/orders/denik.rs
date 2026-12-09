//! Provozní deník z HTTP — `backend/src/lib/provozni-hlidka/sber.ts` (`zapisovacProvozu`)
//! a `redakce.ts` (`teloProDenik`).
//!
//! Medusa ho má na `/store/*` jako první middleware: po odeslání odpovědi zapíše každý
//! zápis (POST/DELETE…) a každé čtení, které skončilo 5xx, do `activity_event` — s cestou
//! (id nahrazená `:id`), kdo (`customer:<id>` jen u rout s přihlášením) a tělem bez citlivých
//! polí. Rust totéž dělá na zápisových routách objednávek (díl „zápisy objednávek“).

use std::{sync::Arc, time::Instant};

use axum::{
    body::Body,
    extract::{Request, State},
    middleware::Next,
    response::Response,
};
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::{
    auth::context::{self, CUSTOMER},
    provoz::hlidka::{self, Zapis},
    AppState,
};

/// Strop těla, které middleware přečte (největší routa — poptávka s fotkami — má 14 MB).
const MAX_BODY: usize = 16 * 1024 * 1024;

fn re(p: &str) -> Regex {
    Regex::new(p).expect("regex")
}

/// `normalizujCestu`: id v cestě → `:id`.
pub fn normalizuj_cestu(cesta: &str) -> String {
    let prefixed = re(r"^[a-z]{2,8}_[0-9A-Za-z]{10,}$");
    let digits = re(r"^\d+$");
    let uuid = re(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-");
    cesta
        .split('/')
        .map(|s| {
            if s.is_empty() {
                return s.to_string();
            }
            if prefixed.is_match(s) || digits.is_match(s) || uuid.is_match(s) || (s.encode_utf16().count() >= 24 && !s.contains('-')) {
                return ":id".to_string();
            }
            s.to_string()
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// `druhZCesty`.
pub fn druh_z_cesty(cesta: &str) -> &'static str {
    let pravidla: [(&str, &'static str); 14] = [
        (r"/hooks/idoklad", "faktura"),
        (r"/hooks/payment", "platba"),
        (r"/hooks/newsletter", "email"),
        (r"(claims|return-request|reklamace|refund)", "reklamace"),
        (r"(gift-vouchers?|poukaz)", "poukaz"),
        (r"(made-to-order|production|zakazk)", "zakazka"),
        (r"(courses?|kurz)", "kurz"),
        (r"(payment|platba|comgate)", "platba"),
        (r"(newsletter|emails?)", "email"),
        (r"/(auth|session)", "prihlaseni"),
        (r"/store/customers/me", "prihlaseni"),
        (r"/store/(carts|orders)", "obchod"),
        (r"^/admin/", "admin"),
        (r"^/store/", "obchod"),
    ];
    pravidla.iter().find(|(v, _)| re(v).is_match(cesta)).map(|(_, d)| *d).unwrap_or("obchod")
}

const SKRYTO: &str = "[skryto]";

fn citlivy_nazev(k: &str) -> bool {
    re(r"(?i)(pass|pwd|heslo|token|secret|tajemstvi|authorization|auth|api[-_]?key|apikey|cvv|cvc|card|pan|iban|signature|podpis|jwt|cookie|session|otp|verifier|credential|private)").is_match(k)
}

fn citliva_hodnota(v: &str) -> bool {
    let t = v.trim();
    re(r"^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$").is_match(t)
        || re(r"(?i)^(sk|pk|rk|re|whsec|Bearer)[-_ ]").is_match(t)
        || re(r"^(?:\d[ -]?){13,19}$").is_match(t)
}

/// Řez řetězce po UTF-16 jednotkách (`String.prototype.slice`).
pub fn js_slice(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

fn zkrat(v: &str) -> String {
    let len = v.encode_utf16().count();
    if len > 500 {
        format!("{}… ({len} znaků)", js_slice(v, 500))
    } else {
        v.to_string()
    }
}

/// `bezCitlivych`.
pub fn bez_citlivych(v: &Value, hloubka: usize) -> Value {
    match v {
        Value::Null | Value::Bool(_) | Value::Number(_) => v.clone(),
        Value::String(s) => Value::String(if citliva_hodnota(s) { SKRYTO.into() } else { zkrat(s) }),
        _ if hloubka >= 6 => json!("[hlouběji se nerozbaluje]"),
        Value::Array(a) => {
            let mut out: Vec<Value> = a.iter().take(20).map(|x| bez_citlivych(x, hloubka + 1)).collect();
            if a.len() > 20 {
                out.push(json!(format!("…a dalších {}", a.len() - 20)));
            }
            Value::Array(out)
        }
        Value::Object(o) => {
            let mut out = Map::new();
            for (k, x) in o.iter().take(50) {
                out.insert(k.clone(), if citlivy_nazev(k) { json!(SKRYTO) } else { bez_citlivych(x, hloubka + 1) });
            }
            if o.len() > 50 {
                out.insert("…".into(), json!(format!("a dalších {} polí", o.len() - 50)));
            }
            Value::Object(out)
        }
    }
}

/// `teloProDenik`.
pub fn telo_pro_denik(telo: Option<&Value>) -> Option<Value> {
    let telo = telo?;
    match telo {
        Value::Null => return None,
        Value::Object(o) if o.is_empty() => return None,
        Value::Array(a) if a.is_empty() => return None,
        _ => {}
    }
    let cistene = bez_citlivych(telo, 0);
    let jako = serde_json::to_string(&cistene).unwrap_or_default();
    let len = jako.encode_utf16().count();
    if len > 4000 {
        return Some(json!(format!("[tělo je dlouhé {len} znaků, neukládá se]")));
    }
    Some(cistene)
}

/// Stav middleware: `true` = routa má (volitelné) přihlášení zákazníka, takže deník
/// zapíše `customer:<id>`; bez něj Medusa `auth_context` nemá → „nepřihlášený“.
pub async fn zapisovac(State((state, s_prihlasenim)): State<(Arc<AppState>, bool)>, req: Request, next: Next) -> Response {
    let start = Instant::now();
    let url = req.uri().path().to_string();
    let metoda = req.method().as_str().to_uppercase();
    let kdo = if s_prihlasenim || ma_prihlaseni(&metoda, &url) {
        context::resolve(&state, req.headers(), &CUSTOMER)
            .await
            .ctx
            .filter(|c| !c.actor_id().is_empty())
            .map(|c| format!("{}:{}", if c.actor_type().is_empty() { "actor" } else { c.actor_type() }, c.actor_id()))
    } else {
        None
    }
    .unwrap_or_else(|| "nepřihlášený".into());

    // Tělo si přečteme (a vrátíme zpátky) jen u zápisu — GET tělo nemá.
    let (req, telo) = if metoda == "GET" {
        (req, None)
    } else {
        let (parts, body) = req.into_parts();
        let bytes = axum::body::to_bytes(body, MAX_BODY).await.unwrap_or_default();
        // Oznámení brány chodí i jako formulář (Express ho rozparsuje na objekt řetězců).
        let parsed: Option<Value> = serde_json::from_slice(&bytes).ok().or_else(|| {
            (url.starts_with("/hooks/") && !bytes.is_empty())
                .then(|| Value::Object(url::form_urlencoded::parse(&bytes).map(|(k, v)| (k.into_owned(), Value::String(v.into_owned()))).collect()))
        });
        (Request::from_parts(parts, Body::from(bytes)), parsed)
    };

    let mut res = next.run(req).await;
    // Celoobchodní zapisovač (`zapisovac_obchod`) už tenhle požadavek nezapíše podruhé.
    res.extensions_mut().insert(Zapsano);
    // Požadavek, který Rust předal Meduse, zapíše do deníku Medusa sama.
    if res.headers().get("x-engine").is_some_and(|v| v == "medusa") {
        return res;
    }
    let kod = res.status().as_u16();
    let selhalo = kod >= 400;
    if metoda == "GET" && kod < 500 {
        return res;
    }
    let telo = telo_pro_denik(telo.as_ref());
    let mut detail = Map::new();
    if selhalo {
        detail.insert("stav".into(), json!(kod));
        detail.insert("chyba".into(), json!(format!("odpověď {kod}")));
    }
    detail.insert("cesta".into(), json!(url));
    detail.insert("metoda".into(), json!(metoda));
    if let Some(t) = telo {
        detail.insert("telo".into(), t);
    }
    let zapis = Zapis {
        druh: druh_z_cesty(&url),
        akce: format!("{metoda} {}", normalizuj_cestu(&url)),
        stav: if selhalo { "chyba" } else { "ok" },
        kdo: Some(kdo),
        ceho_se_tyka: None,
        popis: selhalo.then(|| format!("odpověď {kod}")),
        detail: Some(detail),
        trvalo_ms: Some(start.elapsed().as_millis() as i64),
        bez_alarmu: false,
    };
    let ctx = crate::checkout::ctx(&state.db);
    tokio::spawn(async move { hlidka::zapis_provoz(&ctx, zapis).await });
    res
}

/// Značka v odpovědi: požadavek už zapsal zapisovač konkrétní routy.
#[derive(Clone, Copy)]
pub struct Zapsano;

/// Má požadavek (volitelné) přihlášení zákazníka? Medusa 2.18 dává celému `/store`
/// `authenticate("customer", ["bearer", "session"], { allowUnauthenticated: true })`
/// (`framework/http/router.js`, `applyAuthMiddleware`), pokud se routa neodhlásí
/// (`AUTHENTICATE = false` — v obchodu žádná). Deník proto u každé routy obchodu zná
/// `customer:<id>`, když požadavek nese token / relaci zákazníka (i u košíku a plateb).
pub fn ma_prihlaseni(_metoda: &str, cesta: &str) -> bool {
    cesta == "/store" || cesta.starts_with("/store/")
}

/// `req.body` po parserech Medusy (`express.json`, `express.text`; `urlencoded` jen
/// přibližně): `None` = parser by požadavek odmítl (strict JSON, poškozený JSON),
/// `Some(None)` = prázdné tělo (`{}`), jinak hodnota. Text (`text/plain`) zůstane řetězcem.
fn telo_jako_medusa(headers: &axum::http::HeaderMap, bytes: &[u8]) -> Option<Option<Value>> {
    let typ = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|t| t.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
        .unwrap_or_default();
    match typ.as_str() {
        "application/json" => {
            if bytes.is_empty() {
                return Some(None);
            }
            let prvni = bytes.iter().find(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r'));
            if !matches!(prvni, Some(b'{' | b'[')) {
                return None;
            }
            serde_json::from_slice(bytes).ok().map(Some)
        }
        "text/plain" => Some(Some(Value::String(String::from_utf8_lossy(bytes).into_owned()))),
        "application/x-www-form-urlencoded" => Some(serde_json::from_slice(bytes).ok()),
        _ => Some(None),
    }
}

/// `zapisovacProvozu` na celém `/store/*` a `/hooks/*` (v Meduse první middleware obchodu
/// i oznámení plateb): zápisy košíku, pokladny, zákazníků, oznámení ComGate… a čtení,
/// které skončilo 5xx. Routy s vlastním zapisovačem (`zapisovac` výš) a odpovědi Medusy přeskočí.
pub async fn zapisovac_obchod(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let url = req.uri().path().to_string();
    if !url.starts_with("/store/") && !url.starts_with("/hooks/") {
        return next.run(req).await;
    }
    let start = Instant::now();
    let metoda = req.method().as_str().to_uppercase();
    let hlavicky = req.headers().clone();
    let (req, telo) = if metoda == "GET" {
        (req, Some(None))
    } else {
        let (parts, body) = req.into_parts();
        let bytes = axum::body::to_bytes(body, MAX_BODY).await.unwrap_or_default();
        let parsed = telo_jako_medusa(&parts.headers, &bytes);
        (Request::from_parts(parts, Body::from(bytes)), parsed)
    };
    let res = next.run(req).await;
    if res.extensions().get::<Zapsano>().is_some() || res.headers().get("x-engine").is_some_and(|v| v == "medusa") {
        return res;
    }
    // Tělo, na kterém by v Meduse selhal parser (`express.json`), skončí chybou dřív, než
    // na řadu přijde zapisovač — deník ho nevidí.
    let Some(telo) = telo else { return res };
    let kod = res.status().as_u16();
    let selhalo = kod >= 400;
    if metoda == "GET" && kod < 500 {
        return res;
    }
    // Kdo: přihlášení dané routy (session/bearer zákazníka); token z registrace bez
    // zákazníka (`actor_id` prázdné) = „nepřihlášený“ jako v `sber.ts`.
    let kdo = if ma_prihlaseni(&metoda, &url) {
        let opts = if metoda == "POST" && url == "/store/customers" { context::CUSTOMER_UNREGISTERED } else { CUSTOMER };
        context::resolve(&state, &hlavicky, &opts)
            .await
            .ctx
            .filter(|c| !c.actor_id().is_empty())
            .map(|c| format!("{}:{}", if c.actor_type().is_empty() { "actor" } else { c.actor_type() }, c.actor_id()))
    } else {
        None
    }
    .unwrap_or_else(|| "nepřihlášený".into());
    let telo = telo_pro_denik(telo.as_ref());
    let mut detail = Map::new();
    if selhalo {
        detail.insert("stav".into(), json!(kod));
        detail.insert("chyba".into(), json!(format!("odpověď {kod}")));
    }
    detail.insert("cesta".into(), json!(url));
    detail.insert("metoda".into(), json!(metoda));
    if let Some(t) = telo {
        detail.insert("telo".into(), t);
    }
    let zapis = Zapis {
        druh: druh_z_cesty(&url),
        akce: format!("{metoda} {}", normalizuj_cestu(&url)),
        stav: if selhalo { "chyba" } else { "ok" },
        kdo: Some(kdo),
        ceho_se_tyka: None,
        popis: selhalo.then(|| format!("odpověď {kod}")),
        detail: Some(detail),
        trvalo_ms: Some(start.elapsed().as_millis() as i64),
        bez_alarmu: false,
    };
    let ctx = crate::checkout::ctx(&state.db);
    tokio::spawn(async move { hlidka::zapis_provoz(&ctx, zapis).await });
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prihlaseni_podle_routy() {
        assert!(ma_prihlaseni("POST", "/store/customers"));
        assert!(ma_prihlaseni("POST", "/store/customers/me/addresses"));
        assert!(ma_prihlaseni("POST", "/store/carts/cart_1/customer"));
        assert!(ma_prihlaseni("POST", "/store/carts/cart_1"));
        assert!(ma_prihlaseni("POST", "/store/carts/cart_1/line-items"));
        assert!(ma_prihlaseni("POST", "/store/payment-collections"));
        assert!(!ma_prihlaseni("POST", "/hooks/payment/pp_comgate_comgate"));
    }

    #[test]
    fn cesta_a_druh_jako_sber_ts() {
        assert_eq!(normalizuj_cestu("/store/orders/order_01M92PJDSPG8YGTKGEP17HTHZ7/claims"), "/store/orders/:id/claims");
        assert_eq!(normalizuj_cestu("/store/made-to-order/order_01ABCDEFGHJK/notes"), "/store/made-to-order/:id/notes");
        assert_eq!(normalizuj_cestu("/store/orders/order_x/claims/01M92PJHN7063CQZJGV2QMHT6C/tracking"), "/store/orders/order_x/claims/:id/tracking");
        assert_eq!(druh_z_cesty("/store/orders/x/claims"), "reklamace");
        assert_eq!(druh_z_cesty("/store/made-to-order/x/notes"), "zakazka");
        assert_eq!(druh_z_cesty("/store/orders/x/request-tweak"), "obchod");
        assert_eq!(druh_z_cesty("/store/courses/reservations"), "kurz");
    }

    #[test]
    fn telo_bez_tokenu() {
        let t = telo_pro_denik(Some(&json!({"token": "abc", "tracking": "DR123", "card_no": "x"}))).unwrap();
        assert_eq!(t, json!({"token": "[skryto]", "tracking": "DR123", "card_no": "[skryto]"}));
        assert_eq!(telo_pro_denik(Some(&json!({}))), None);
    }
}
