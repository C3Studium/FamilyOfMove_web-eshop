//! Stránka Štítky — zásilky mimo obchod (`backend/src/api/admin/shipping-labels/**`,
//! `lib/shipping-label/view.ts`, `sender.ts`, `submit.ts`).
//!
//! - `GET /admin/shipping-labels` (posledních 50 štítků bez PDF, přístupy k ČP, zkušební
//!   prostředí, odesílatel z Právních údajů, podací pošta), `GET /admin/shipping-labels/:id`
//!   (štítek s PDF a PDF po balících) — díl „ftgaps“.
//! - `POST /admin/shipping-labels` — podání u České pošty (díl „feat-store“): formulář
//!   (`shipping_label_form`), druhé odeslání téhož `request_key` nic nepodá (vrátí uložený
//!   štítek, rozpracovaný = 409), řádek `sending` vzniká PŘED voláním pošty, jedno volání nAPI
//!   bez opakování (`order_engine::carriers::podani_ze_stitku` → `integrations::ceska_posta::call`,
//!   produkce jen s `CP_ALLOW_PRODUCTION=1`), výsledek `done` / `failed` / `unknown`, e-mail
//!   příjemci `parcel-registered` až po uložení.
//! - `POST /admin/shipping-labels/blank` — prázdný štítek (nic se neukládá ani neposílá): PDF
//!   kreslí služba obchodu (`document: "label-blank"`, kopie `generateBlankLabelPdf`).
//! - `GET /admin/shipping-labels/points?q=` — hledání výdejny Balíkovny (`lib/balikovna-points.ts`):
//!   celý seznam od pošty (12 h v paměti, při výpadku poslední stažený), hledání tady.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};

use super::shipping_label_form as form;
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    provoz::Ctx,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/shipping-labels", get(list).post(create))
        .route("/admin/shipping-labels/blank", post(blank))
        .route("/admin/shipping-labels/points", get(points))
        .route("/admin/shipping-labels/{id}", get(detail))
}

fn env(k: &str) -> String {
    std::env::var(k).unwrap_or_default().trim().to_string()
}

/// `cpSettings()` — všech šest přístupů (číslo podacího místa jako `Number(...)` ≠ 0), jinak nic.
fn credentials_ready() -> bool {
    let location = env("BALIKOVNA_API_LOCATION_NUMBER");
    let location_ok = if location.is_empty() { false } else { location.parse::<f64>().is_ok_and(|n| n != 0.0 && !n.is_nan()) };
    ["BALIKOVNA_API_URL", "BALIKOVNA_API_TOKEN", "BALIKOVNA_API_SECRET", "BALIKOVNA_API_CUSTOMER_ID", "BALIKOVNA_API_POST_CODE"].iter().all(|k| !env(k).is_empty()) && location_ok
}

/// Adresa nAPI bez místního mocku srovnávacích testů: `EXTERNAL_MOCK_URL/ext/<host>/…` je
/// v testu náhradou za `https://<host>/…` (Medusa má tutéž službu na skutečném hostiteli
/// a mock jí podstrčí `guard.cjs`) — zkušební prostředí se pozná podle hostitele.
fn skutecna_adresa(url: &str) -> String {
    let mock = std::env::var("EXTERNAL_MOCK_URL").unwrap_or_default();
    let mock = mock.trim().trim_end_matches('/');
    match url.strip_prefix(&format!("{mock}/ext/")) {
        Some(rest) if !mock.is_empty() => format!("https://{rest}"),
        _ => url.to_string(),
    }
}

/// `nazevSouboru(input, oznaceni)`.
fn nazev_souboru(data: &Value, oznaceni: &str) -> String {
    let r = data.get("recipient");
    let pick = |k: &str| r.and_then(|r| r.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let base = pick("company").or_else(|| pick("name")).unwrap_or_else(|| "prijemce".into());
    let slug: String = crate::admin::write::events::ascii_handle(&base).chars().take(60).collect();
    format!("Stitek-{}-{oznaceni}.pdf", if slug.is_empty() { "prijemce" } else { &slug })
}

fn codes_of(label: &Value) -> Vec<String> {
    label.get("parcel_codes").and_then(Value::as_array).map(|a| a.iter().map(crate::body::js_string).collect()).unwrap_or_default()
}

/// `labelRow` — řádek seznamu bez PDF.
fn label_row(label: &Value) -> Value {
    let data = label.get("data").cloned().unwrap_or(Value::Null);
    let codes = codes_of(label);
    let id = label.get("id").and_then(Value::as_str).unwrap_or("");
    let tail: String = {
        let chars: Vec<char> = id.chars().collect();
        chars[chars.len().saturating_sub(6)..].iter().collect()
    };
    let nn = |v: Option<&Value>| v.filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    json!({
        "id": id,
        "state": label.get("state").cloned().unwrap_or(Value::Null),
        "title": label.get("title").cloned().unwrap_or(Value::Null),
        "parcel_codes": codes,
        "cod_amount": nn(data.get("cod_amount")),
        "cod_vs": nn(data.get("cod_vs")),
        "error": nn(label.get("error")),
        "created_at": label.get("created_at").cloned().unwrap_or(Value::Null),
        "filename": nazev_souboru(&data, codes.first().map(String::as_str).unwrap_or(&tail)),
    })
}

/// `GET /admin/shipping-labels`.
async fn list(State(state): State<Arc<AppState>>) -> Response {
    let r: ApiResult<Value> = async {
        let rows = sqlx::query(
            "select id, state::text as state, title, data, parcel_codes, error, created_at from shipping_label where deleted_at is null order by created_at desc limit 50",
        )
        .fetch_all(&state.db)
        .await?;
        let labels: Vec<Value> = rows.iter().map(|r| label_row(&Value::Object(row_json(r)))).collect();
        let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
        let facts = crate::checkout::legal::live_facts(&ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
        let fact = |k: &str| facts.get(k).filter(|v| !v.is_null()).cloned().unwrap_or(json!(""));
        Ok(json!({
            "labels": labels,
            "credentials_ready": credentials_ready(),
            "test_environment": crate::integrations::ceska_posta::je_testovaci(&skutecna_adresa(&env("BALIKOVNA_API_URL"))),
            "sender": { "name": fact("seller.name"), "address": fact("seller.address") },
            "post_code": env("BALIKOVNA_API_POST_CODE"),
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `GET /admin/shipping-labels/:id` — `retrieveShippingLabel` + `labelDetail`.
async fn detail(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<Value> = async {
        let row = sqlx::query("select *, state::text as state, kind::text as kind from shipping_label where id = $1 and deleted_at is null")
            .bind(&id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| ApiError::NotFound(format!("ShippingLabel with id: {id} was not found")))?;
        let label = Value::Object(row_json(&row));
        let mut out = label_row(&label);
        let pdf = label.get("label_pdf_base64").and_then(Value::as_str).map(str::to_string);
        let codes = codes_of(&label);
        let parts = match &pdf {
            Some(p) if codes.len() > 1 => crate::admin::write::label::label_per_parcel(&state, p, &codes).await,
            _ => vec![],
        };
        if let Some(o) = out.as_object_mut() {
            o.insert("pdf_base64".into(), pdf.map(Value::String).unwrap_or(Value::Null));
            o.insert("parts".into(), Value::Array(parts));
        }
        Ok(json!({ "label": out }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── podání (díl „feat-store“) ───────────────────────────────────────────────────

type Obj = Map<String, Value>;

const NEJISTE: &str = "Není jisté, jestli u České pošty zásilka vznikla. Než štítek vytvoříte znovu, podívejte se do portálu pošty, ať nevznikne dvakrát.";

/// `labelDetail(label)` — řádek seznamu, PDF a PDF po balících.
async fn label_detail(state: &AppState, label: &Value) -> Value {
    let mut out = label_row(label);
    let pdf = label.get("label_pdf_base64").and_then(Value::as_str).map(str::to_string);
    let codes = codes_of(label);
    let parts = match &pdf {
        Some(p) if codes.len() > 1 => crate::admin::write::label::label_per_parcel(state, p, &codes).await,
        _ => vec![],
    };
    if let Some(o) = out.as_object_mut() {
        o.insert("pdf_base64".into(), pdf.map(Value::String).unwrap_or(Value::Null));
        o.insert("parts".into(), Value::Array(parts));
    }
    out
}

async fn by_request_key(state: &AppState, key: &str) -> ApiResult<Option<Value>> {
    Ok(sqlx::query("select *, state::text as state, kind::text as kind from shipping_label where request_key = $1 and deleted_at is null limit 1")
        .bind(key)
        .fetch_optional(&state.db)
        .await?
        .map(|r| Value::Object(row_json(&r))))
}

/// `MedusaError.Types.CONFLICT` — error handler Medusy hlášku přepíše.
fn conflict() -> Response {
    (
        StatusCode::CONFLICT,
        Json(json!({ "code": "invalid_state_error", "type": "conflict", "message": "The request conflicted with another request. You may retry the request with the provided Idempotency-Key." })),
    )
        .into_response()
}

/// `variabilniSymbolStitku()`: `9` + vteřiny (mod 10⁹) na devět míst.
fn vs_stitku() -> String {
    format!("9{:09}", chrono::Utc::now().timestamp().rem_euclid(1_000_000_000))
}

/// Výsledek `submitShippingLabel`: stav, chyba, čísla zásilek a PDF.
struct Submitted {
    state: &'static str,
    error: Option<String>,
    codes: Vec<String>,
    pdf: Option<String>,
}

fn failed(state: &'static str, error: String) -> Submitted {
    Submitted { state, error: Some(error), codes: vec![], pdf: None }
}

/// `submitShippingLabel(input, settings)` — jedno volání, NIKDY opakované.
async fn submit(data: &Obj) -> Submitted {
    use crate::integrations::ceska_posta as cp;
    let telo = match crate::order_engine::carriers::podani_ze_stitku(data) {
        Ok(t) => t,
        Err(e) => return failed("failed", e),
    };
    let cfg = cp::Config { api_url: env("BALIKOVNA_API_URL"), api_token: env("BALIKOVNA_API_TOKEN"), api_secret: env("BALIKOVNA_API_SECRET") };
    let odpoved = match cp::call(&cfg, "/ZSKService/v1/parcelService", reqwest::Method::POST, Some(&telo), std::time::Duration::from_secs(30)).await {
        Ok(r) => r,
        Err(e) => return failed("unknown", format!("{}. {NEJISTE}", e.0)),
    };
    if odpoved.status >= 500 {
        return failed("unknown", format!("Česká pošta odpověděla chybou {}. {NEJISTE}", odpoved.status));
    }
    if !(200..300).contains(&odpoved.status) {
        return failed("failed", format!("Česká pošta zásilku nepřijala — {}", cp::chyba_z_odpovedi(odpoved.status, &odpoved.body, &odpoved.raw)));
    }
    let p = cp::precti_odpoved(&odpoved.body);
    if !p.chyby.is_empty() {
        return failed("failed", format!("Česká pošta zásilku nepřijala — {}", cp::popis_chyb(&p.chyby)));
    }
    if !p.ok || p.cisla_zasilek.is_empty() {
        return failed("unknown", format!("Česká pošta odpověděla bez čísla zásilky. {NEJISTE}"));
    }
    let Some(pdf) = p.stitek_base64.filter(|s| !s.is_empty()) else {
        return failed(
            "unknown",
            format!("Zásilka {} u České pošty vznikla, ale štítek v odpovědi chyběl. Vytiskněte ho v portálu pošty.", p.cisla_zasilek.join(", ")),
        );
    };
    Submitted { state: "done", error: None, codes: p.cisla_zasilek, pdf: Some(pdf) }
}

/// `sendParcelNotice` — e-mail příjemci s číslem zásilky. Nikdy nevyhodí.
async fn parcel_notice(state: &AppState, id: &str, codes: &[String], data: &Obj) -> bool {
    use crate::provoz::customer_email as ce;
    let r = |k: &str| data.get("recipient").and_then(|r| r.get(k)).and_then(Value::as_str).unwrap_or("").to_string();
    let to = form::js_trim(&r("email")).to_string();
    if to.is_empty() {
        return false;
    }
    let mut d = Obj::new();
    d.insert("customerName".into(), if r("name").is_empty() { Value::Null } else { json!(r("name")) });
    d.insert("parcelCodes".into(), json!(codes));
    d.insert("deliveryTo".into(), json!(form::popis_doruceni(data)));
    let cod = data.get("cod_amount").and_then(Value::as_f64).filter(|c| *c != 0.0);
    d.insert("codAmount".into(), cod.map(|c| json!(format!("{} Kč", form::castka_na_stitku(c)))).unwrap_or(Value::Null));
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    match ce::send_customer_email(&ctx, ce::CustomerEmail { template: "parcel-registered".into(), to: Some(to), key: format!("shipping-label:{id}"), data: d, order_id: None, locale: Some("cs") }).await {
        Ok(sent) => sent,
        Err(e) => {
            tracing::warn!("[štítky] {id}: e-mail příjemci neodešel — {e}");
            false
        }
    }
}

/// `POST /admin/shipping-labels` — podání zásilky mimo obchod.
async fn create(State(state): State<Arc<AppState>>, auth: Option<Extension<crate::auth::context::AuthContext>>, req: Request) -> Response {
    let raw = super::products::raw(req).await;
    // Nečitelné tělo = 400.
    let Some(body) = form::body_json(&raw.body) else { return ApiError::Invalid("Tělo požadavku není platný JSON objekt.".into()).into_response() };
    let mut data = match form::shipping_label(&body) {
        Ok(d) => d,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    let cod_truthy = data.get("cod_amount").and_then(Value::as_f64).is_some_and(|c| c != 0.0);
    data.insert("cod_vs".into(), if cod_truthy { json!(vs_stitku()) } else { Value::Null });
    if !credentials_ready() {
        return ApiError::NotAllowed("Štítek České pošty teď nejde vytvořit — chybí přístupy k České poště. Prázdný štítek jde vytisknout i tak.".into()).into_response();
    }
    let request_key = data.get("request_key").and_then(Value::as_str).unwrap_or("").to_string();
    let r: ApiResult<Response> = async {
        let answer_existing = |existing: Value| {
            let state = state.clone();
            async move {
                if existing.get("state").and_then(Value::as_str) == Some("sending") {
                    return conflict();
                }
                Json(json!({ "label": label_detail(&state, &existing).await })).into_response()
            }
        };
        if let Some(existing) = by_request_key(&state, &request_key).await? {
            return Ok(answer_existing(existing).await);
        }
        // Řádek vzniká PŘED voláním pošty: jedinečný klíč zastaví souběžné druhé podání.
        let id = crate::ids::ulid();
        let by = auth.as_ref().map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty());
        let inserted = sqlx::query(
            "insert into shipping_label (id, kind, state, request_key, title, data, created_by, created_at, updated_at)
             values ($1, 'post', 'sending', $2, $3, $4, $5, now(), now())",
        )
        .bind(&id)
        .bind(&request_key)
        .bind(form::popis_prijemce(&data))
        .bind(Value::Object(data.clone()))
        .bind(&by)
        .execute(&state.db)
        .await;
        if let Err(e) = inserted {
            if let Some(raced) = by_request_key(&state, &request_key).await? {
                return Ok(answer_existing(raced).await);
            }
            return Err(e.into());
        }
        let result = submit(&data).await;
        if result.state == "done" {
            let cod = data.get("cod_amount").and_then(Value::as_f64).filter(|c| *c != 0.0);
            tracing::info!(
                "[štítky] podána zásilka {} ({}, bez objednávky{})",
                result.codes.join(", "),
                data.get("service").and_then(serde_json::Value::as_str).unwrap_or(""),
                cod.map(|c| format!(", dobírka {} Kč / VS {}", crate::body::js_string(&crate::db::num_json(c)), data.get("cod_vs").and_then(serde_json::Value::as_str).unwrap_or(""))).unwrap_or_default()
            );
            sqlx::query("update shipping_label set state = 'done', error = null, parcel_codes = $2, label_pdf_base64 = $3, updated_at = now() where id = $1")
                .bind(&id)
                .bind(json!(result.codes))
                .bind(&result.pdf)
                .execute(&state.db)
                .await?;
        } else {
            tracing::error!("[štítky] {id}: {}", result.error.clone().unwrap_or_default());
            sqlx::query("update shipping_label set state = $2, error = $3, updated_at = now() where id = $1")
                .bind(&id)
                .bind(result.state)
                .bind(&result.error)
                .execute(&state.db)
                .await?;
        }
        let row = sqlx::query("select *, state::text as state, kind::text as kind from shipping_label where id = $1").bind(&id).fetch_one(&state.db).await?;
        let label = Value::Object(row_json(&row));
        // E-mail příjemci až po uložení: i kdyby neodešel, štítek je v bezpečí.
        let email_sent = if result.state == "done" { parcel_notice(&state, &id, &result.codes, &data).await } else { false };
        Ok(Json(json!({ "label": label_detail(&state, &label).await, "email_sent": email_sent })).into_response())
    }
    .await;
    r.unwrap_or_else(IntoResponse::into_response)
}

/// `POST /admin/shipping-labels/blank` — prázdný štítek (PDF, nic se neukládá ani neposílá).
async fn blank(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = super::products::raw(req).await;
    // Nečitelné tělo = 400.
    let Some(body) = form::body_json(&raw.body) else { return ApiError::Invalid("Tělo požadavku není platný JSON objekt.".into()).into_response() };
    let data = match form::blank_label(&body) {
        Ok(d) => d,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let facts = crate::checkout::legal::live_facts(&ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
    let fact = |k: &str| facts.get(k).filter(|v| !v.is_null()).cloned().unwrap_or(json!(""));
    let parcels: Vec<Value> = data
        .get("parcels")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(|p| json!({ "size": p.get("size").cloned().unwrap_or(Value::Null), "weight_kg": p.get("weight_kg").cloned().unwrap_or(Value::Null) })).collect())
        .unwrap_or_default();
    let input = json!({
        "service": data.get("service").cloned().unwrap_or(json!("DR")),
        "sender": { "name": fact("seller.name"), "address": fact("seller.address") },
        "recipient": null,
        "postCode": env("BALIKOVNA_API_POST_CODE"),
        "parcels": parcels,
        "fragile": data.get("fragile").cloned().unwrap_or(json!(false)),
    });
    match crate::checkout::documents::render_pdf(&ctx, "label-blank", &input, None, None).await {
        Ok(bytes) => {
            use base64::Engine;
            Json(json!({ "filename": form::nazev_prazdneho(&data), "pdf_base64": base64::engine::general_purpose::STANDARD.encode(bytes) })).into_response()
        }
        Err(e) => ApiError::Other(e).into_response(),
    }
}

// ── výdejny Balíkovny (`lib/balikovna-points.ts`) ───────────────────────────────

const POINTS_URL: &str = "https://b2c.cpost.cz/locations/api/points?type=BALIKOVNY";
const FRESH: std::time::Duration = std::time::Duration::from_secs(12 * 60 * 60);

#[derive(Clone)]
struct Place {
    zip: String,
    name: String,
    address: String,
    kind: &'static str,
    town: String,
    folded_name: String,
    haystack: String,
}

/// Poslední stažený seznam; zámek drží jedno stažení pro souběžné dotazy (`pending`).
static POINTS: std::sync::OnceLock<tokio::sync::Mutex<Option<(std::time::Instant, Vec<Place>)>>> = std::sync::OnceLock::new();

/// `foldText`.
fn fold_text(v: &str) -> String {
    form::js_trim(&crate::store::orders::claims::rules::bez_diakritiky(v)).to_string()
}

fn js_str(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(o) => crate::body::js_string(o),
    }
}

/// `indexPoints(raw)`.
fn index_points(raw: &Value) -> Vec<Place> {
    let psc = regex::Regex::new(r"(?-u:\b)(\d{3})(\d{2})(?-u:\b)").expect("regex");
    let comma = regex::Regex::new(r"\s+,").expect("regex");
    raw.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let zip: String = js_str(p.get("zip")).chars().filter(|c| !c.is_whitespace()).collect();
                    let name = form::js_trim(&js_str(p.get("name"))).to_string();
                    if !(zip.len() == 5 && zip.chars().all(|c| c.is_ascii_digit())) || name.is_empty() {
                        return None;
                    }
                    let raw_address = js_str(p.get("address"));
                    let address = form::js_trim(&psc.replace_all(&comma.replace_all(&raw_address, ","), "$1 $2")).to_string();
                    let kind = match js_str(p.get("subtype")).to_uppercase().as_str() {
                        "POSTA" => "posta",
                        "DEPO" => "depo",
                        "BOX" | "BBOX" => "box",
                        _ => "vydejna",
                    };
                    Some(Place {
                        town: fold_text(&js_str(p.get("municipality_name"))),
                        folded_name: fold_text(&name),
                        haystack: fold_text(&format!("{zip} {name} {raw_address}")),
                        zip,
                        name,
                        address,
                        kind,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `searchPoints(places, query, 30)`.
fn search_points(places: &[Place], query: &str) -> Vec<Value> {
    let q = regex::Regex::new(r"(?-u:\b)(\d{3})\s+(\d{2})(?-u:\b)").expect("regex").replace_all(&fold_text(query), "$1$2").to_string();
    let words: Vec<&str> = q.split(|c: char| c.is_whitespace() || c == ',').filter(|w| !w.is_empty()).collect();
    if q.encode_utf16().count() < 2 {
        return vec![];
    }
    let kind_order = |k: &str| match k {
        "posta" => 0,
        "vydejna" => 1,
        "depo" => 2,
        _ => 3,
    };
    let score = |p: &Place| (if p.zip == q { 0 } else if p.town == q { 1 } else if p.folded_name.starts_with(&q) { 2 } else { 3 }) * 10 + kind_order(p.kind);
    let mut hits: Vec<(&Place, i32)> = places.iter().filter(|p| words.iter().all(|w| p.haystack.contains(w))).map(|p| (p, score(p))).collect();
    // `Array.prototype.sort` je stabilní (V8 TimSort) — `sort_by` taky.
    hits.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| crate::jobs::watches::cs_compare(&a.0.name, &b.0.name)));
    hits.into_iter().take(30).map(|(p, _)| json!({ "zip": p.zip, "name": p.name, "address": p.address, "kind": p.kind })).collect()
}

/// `loadPoints()` — celý seznam (12 h v paměti); bez seznamu chyba, s ním poslední stažený.
async fn load_points(state: &AppState) -> Result<Vec<Place>, String> {
    let lock = POINTS.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut cache = lock.lock().await;
    if let Some((at, places)) = cache.as_ref() {
        if at.elapsed() < FRESH {
            return Ok(places.clone());
        }
    }
    let fetched: Result<Vec<Place>, String> = async {
        let url = crate::checkout::confirmation::ext_url(POINTS_URL);
        let res = state.http.get(&url).timeout(std::time::Duration::from_secs(15)).send().await.map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("Seznam Balíkoven: HTTP {}", res.status().as_u16()));
        }
        let raw: Value = res.json().await.map_err(|e| e.to_string())?;
        let places = index_points(&raw);
        if places.is_empty() {
            return Err("Seznam Balíkoven je prázdný".into());
        }
        Ok(places)
    }
    .await;
    match fetched {
        Ok(places) => {
            *cache = Some((std::time::Instant::now(), places.clone()));
            Ok(places)
        }
        Err(e) => cache.as_ref().map(|(_, p)| p.clone()).ok_or(e),
    }
}

/// `GET /admin/shipping-labels/points?q=` — `{ points, unavailable }`.
async fn points(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let q = crate::store::catalog::query_pairs(&req).into_iter().find(|(k, _)| k == "q").map(|(_, v)| v).unwrap_or_default();
    // `String(q).slice(0, 80)` (UTF-16 jednotky).
    let units: Vec<u16> = q.encode_utf16().take(80).collect();
    let q = String::from_utf16_lossy(&units);
    match load_points(&state).await {
        Ok(places) => Json(json!({ "points": search_points(&places, &q), "unavailable": false })).into_response(),
        Err(e) => {
            tracing::warn!("[štítky] seznam Balíkoven: {e}");
            Json(json!({ "points": [], "unavailable": true })).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hledani_vydejen() {
        let raw = json!([
            { "zip": "39701", "name": "Písek 1", "address": "Žižkova třída 270/2 , Budějovické Předměstí, 39701, Písek", "subtype": "POSTA", "municipality_name": "Písek" },
            { "zip": "39701", "name": "Písek - Albert", "address": "Nádražní 1, 39701, Písek", "subtype": "BALIKOVNA", "municipality_name": "Písek" },
            { "zip": "3970", "name": "Špatné PSČ" },
            { "zip": 39702, "name": "Písek box", "address": "", "subtype": "BOX", "municipality_name": "Písek" },
        ]);
        let places = index_points(&raw);
        assert_eq!(places.len(), 3);
        assert_eq!(places[0].address, "Žižkova třída 270/2, Budějovické Předměstí, 397 01, Písek");
        let hits = search_points(&places, "pisek");
        assert_eq!(hits.iter().map(|h| h["name"].as_str().unwrap()).collect::<Vec<_>>(), vec!["Písek 1", "Písek - Albert", "Písek box"]);
        assert_eq!(search_points(&places, "397 02")[0]["kind"], "box");
        assert!(search_points(&places, "p").is_empty());
    }
}
