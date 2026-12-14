//! Admin díl 3 — zápisy (`POST`/`DELETE` pod `/admin/*`).
//!
//! Každý zápis dělá v databázi totéž co workflow Medusy (stejné tabulky, odkazy,
//! měkké / tvrdé mazání, `updated_at`), vydá stejné události (`events.rs` — subscribery
//! projektu, které na ně v Meduse poslouchají) a odpoví stejným tělem (znovu načtená
//! entita přes `graph`, jako `refetchEntity`).
//!
//! **Neplatné tělo** (neznámé pole, špatný typ) = 400 `invalid_data` s krátkou hláškou
//! (vlastní routy projektu s přesnou hláškou TS). `Raw::forward` (→ Medusa) zbývá jen
//! v dílech, které ještě nejsou přepsané celé (objednávky, zakázky, sady…).
//!
//! Společné všem zápisům (middleware `/admin/*` v `api/middlewares.ts`):
//! - **provozní deník** (`zapisovacProvozu`): po odpovědi řádek `activity_event`
//!   s přečištěným tělem (`redakce.rs`), u chyby ≥ 400 se stavem `chyba` (a alarm),
//! - **obnova obchodu** (`obnovaObchoduPoZapisu`): úspěšný zápis za 700 ms pošle obchodu
//!   jedno `{"everything": true}` (víc zápisů těsně po sobě = jedno klepnutí).
//!
//! Ověření: `tools/admin-write-check.mjs` (Medusa vs Rust nad kopií DB, odpovědi + stav
//! databáze + volání ven).

mod bundles;
pub mod manual_order;
mod customers;
mod contract_resend;
mod damaged;
mod order_delay;
mod fulfil;
mod discountable;
mod dokumenty;
pub mod events;
mod inquiries;
mod inquiry_order;
mod inventory;
mod inventory_items;
pub(crate) mod merchant_orders;
mod notifications;
pub(crate) mod payments;
mod payment_request;
mod order_misc;
pub(crate) mod pricelists;
mod prodmod;
mod products;
mod promotions;
mod redakce;
mod returns;
mod reviews;
mod swaps;
mod stock;
mod stock_batch;
mod settings;
mod taxonomy;
mod label;
mod shipping_labels;
pub(crate) mod shipping_label_form;
mod tracking;
mod uploads;
pub(crate) mod made_to_order;
mod variants;
mod vouchers;
pub(crate) mod vyprodeje;
pub(crate) mod gift_vouchers;
mod texty;
mod email_texty;
mod intl;
mod merchant_catalog;
mod batch_stage;
mod loyalty;
mod idoklad;
mod shipping_rates;
mod shipping_options;
mod courses;
mod workbench;
pub mod wdb;

use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use axum::{
    body::{Body, Bytes},
    extract::{Request, State},
    http::{HeaderMap, Method, Uri},
    middleware::Next,
    response::Response,
    Router,
};
use serde_json::{json, Map, Value};

use crate::{auth::context::AuthContext, provoz, proxy, AppState};

/// Části požadavku, které handler potřebuje, kdyby ho nakonec poslal Meduse.
pub struct Raw {
    pub method: Method,
    pub uri: Uri,
    pub headers: HeaderMap,
    pub body: Bytes,
}

impl Raw {
    /// Přepošle Meduse; s `ENGINE_NO_MEDUSA=1` 501 se jménem souboru a řádkem volajícího.
    #[track_caller]
    pub fn forward(self, state: &AppState) -> impl std::future::Future<Output = Response> + '_ {
        proxy::forward_parts(state, self.method, self.uri, self.headers, self.body)
    }

    /// Dotaz (`fields`…) pro znovunačtení entity v odpovědi.
    pub fn query(&self) -> Vec<(String, String)> {
        self.uri
            .query()
            .map(|q| url::form_urlencoded::parse(q.as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect())
            .unwrap_or_default()
    }

    /// Tělo jako JSON objekt; cokoli jiného = nepodporováno (→ Medusa).
    pub fn json(&self) -> Option<Map<String, Value>> {
        if self.body.iter().all(u8::is_ascii_whitespace) {
            return Some(Map::new());
        }
        match serde_json::from_slice::<Value>(&self.body) {
            Ok(Value::Object(m)) => Some(m),
            _ => None,
        }
    }
}

pub(crate) use products::unsupported_query;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    let r = products::routes(r);
    let r = bundles::routes(r);
    let r = inventory::routes(r);
    let r = inventory_items::routes(r);
    let r = workbench::routes(r);
    let r = settings::routes(r);
    let r = taxonomy::routes(r);
    let r = stock::routes(r);
    let r = reviews::routes(r);
    let r = customers::routes(r);
    let r = promotions::routes(r);
    let r = pricelists::routes(r);
    let r = merchant_orders::routes(r);
    let r = fulfil::routes(r);
    let r = tracking::routes(r);
    let r = label::routes(r);
    let r = shipping_labels::routes(r);
    let r = notifications::routes(r);
    let r = dokumenty::routes(r);
    let r = uploads::routes(r);
    let r = variants::routes(r);
    let r = stock_batch::routes(r);
    let r = vouchers::routes(r);
    let r = vyprodeje::routes(r);
    let r = gift_vouchers::routes(r);
    let r = texty::routes(r);
    let r = email_texty::routes(r);
    let r = intl::routes(r);
    let r = merchant_catalog::routes(r);
    let r = batch_stage::routes(r);
    let r = loyalty::routes(r);
    let r = idoklad::routes(r);
    let r = shipping_rates::routes(r);
    let r = shipping_options::routes(r);
    let r = courses::routes(r);
    let r = courses::request_routes(r);
    let r = courses::invoice_routes(r);
    let r = courses::cancel_routes(r);
    let r = courses::create_routes(r);
    let r = courses::bulk_routes(r);
    let r = courses::reservation_routes(r);
    let r = damaged::routes(r);
    let r = payment_request::routes(r);
    let r = contract_resend::routes(r);
    let r = order_delay::routes(r);
    let r = made_to_order::routes(r);
    let r = made_to_order::action_routes(r);
    let r = made_to_order::note_routes(r);
    let r = made_to_order::profile_routes(r);
    let r = payments::routes(r);
    let r = order_misc::routes(r);
    // Reklamace a zrušení — rozhodnutí žádostí a vrácení peněz (`crate::claims`).
    let r = crate::claims::routes::routes(r);
    // Nativní vratky Medusy (díl „returns“).
    let r = returns::routes(r);
    let r = swaps::routes(r);
    inquiries::routes(r)
}

// ── provozní deník + obnova obchodu ──────────────────────────────────────────────

/// Cesty, které se nezapisují ani při změně (`TICHE` v `sber.ts`).
fn tiche(path: &str) -> bool {
    path.starts_with("/admin/operations/provoz") || path.starts_with("/health") || path.starts_with("/admin/notifications")
}

/// `normalizujCestu` — id v cestě → `:id`.
pub fn normalizuj_cestu(path: &str) -> String {
    let re_id = regex_lite(r"^[a-z]{2,8}_[0-9A-Za-z]{10,}$");
    path.split('/')
        .map(|s| {
            if s.is_empty() {
                return s.to_string();
            }
            let uuid = s.len() >= 9 && s.as_bytes()[8] == b'-' && s[..8].chars().all(|c| c.is_ascii_hexdigit());
            if re_id.is_match(s) || s.chars().all(|c| c.is_ascii_digit()) || uuid || (s.len() >= 24 && !s.contains('-')) {
                ":id".to_string()
            } else {
                s.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn regex_lite(p: &str) -> regex::Regex {
    regex::Regex::new(p).expect("platný regulární výraz")
}

/// `druhZCesty` — první shoda vyhrává.
pub fn druh_z_cesty(path: &str) -> &'static str {
    const PRAVIDLA: &[(&str, &str)] = &[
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
    for (vzor, druh) in PRAVIDLA {
        if regex_lite(vzor).is_match(path) {
            return druh;
        }
    }
    "obchod"
}

/// Middleware `/admin/*` pro odpovědi Rustu: deník po odpovědi a obnova obchodu po
/// úspěšném zápisu. Odpovědi z Medusy (proxy) zapisuje Medusa sama.
pub async fn denik_a_obnova(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let start = Instant::now();
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    // Tiché cesty deník nezapisuje (obnova obchodu po zápisu běží i u nich).
    let tiche = tiche(&path);
    let kdo = req
        .extensions()
        .get::<AuthContext>()
        .map(|c| if c.actor_id().is_empty() { "nepřihlášený".to_string() } else { format!("{}:{}", if c.actor_type().is_empty() { "actor" } else { c.actor_type() }, c.actor_id()) })
        .unwrap_or_else(|| "nepřihlášený".into());
    // Tělo se přečte (zápisy jsou malé) a vrátí zpátky do požadavku.
    let (parts, body) = req.into_parts();
    let bytes = if method == Method::GET { Bytes::new() } else { axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap_or_default() };
    let req = Request::from_parts(parts, Body::from(bytes.clone()));
    let res = next.run(req).await;
    let z_meduzy = res.headers().get("x-engine").is_some_and(|v| v == "medusa");
    if z_meduzy {
        return res;
    }
    let stav = res.status().as_u16();
    let selhalo = stav >= 400;
    let zapis = matches!(method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE);
    if zapis && !selhalo {
        obnov_obchod_po_zapisu(&state);
    }
    if tiche || (method == Method::GET && stav < 500) {
        return res;
    }
    let telo = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| redakce::telo_pro_denik(&v));
    let mut detail = Map::new();
    if selhalo {
        detail.insert("stav".into(), json!(stav));
        detail.insert("chyba".into(), json!(format!("odpověď {stav}")));
    }
    detail.insert("cesta".into(), json!(path));
    detail.insert("metoda".into(), json!(method.as_str()));
    if let Some(t) = telo {
        detail.insert("telo".into(), t);
    }
    let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let z = provoz::hlidka::Zapis {
        druh: druh_z_cesty(&path),
        akce: format!("{} {}", method.as_str(), normalizuj_cestu(&path)),
        stav: if selhalo { "chyba" } else { "ok" },
        kdo: Some(kdo),
        popis: selhalo.then(|| format!("odpověď {stav}")),
        detail: Some(detail),
        trvalo_ms: Some(start.elapsed().as_millis() as i64),
        ..Default::default()
    };
    tokio::spawn(async move { provoz::hlidka::zapis_provoz(&ctx, z).await });
    res
}

/// `obnovaObchoduPoZapisu`: jedno `{"everything": true}` 700 ms po posledním zápisu.
pub fn obnov_obchod_po_zapisu(state: &Arc<AppState>) {
    static GENERACE: AtomicU64 = AtomicU64::new(0);
    let moje = GENERACE.fetch_add(1, Ordering::SeqCst) + 1;
    let state = state.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(700)).await;
        if GENERACE.load(Ordering::SeqCst) == moje {
            events::refresh_storefront(&state.http, &json!({ "everything": true })).await;
        }
    });
}

pub(crate) use made_to_order::note_json;
