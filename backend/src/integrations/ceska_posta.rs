//! Česká pošta — nAPI (B2B, `/restservices/ZSKService/v1/…`) a veřejné sledování.
//! Přepis `backend/src/modules/ceskaPostaFulfillment/client.ts`, `parcel.ts`
//! (čtení odpovědi podání) a `backend/src/lib/parcel-tracking/{client,napi}.ts`.
//!
//! Pasti z provozu (komentáře v TS):
//! - podpis HMAC bere tajný klíč jako **UTF-8 řetězec**, ne base64,
//! - hash těla v hexu, i u prázdného těla (GET) — hash prázdného řetězce,
//! - podepisuje se `hash;čas;nonce` v tomhle pořadí,
//! - `Content-Type: application/json;charset=UTF-8` (bez charsetu rozbitá diakritika),
//! - ČP odpovídá `200` i na odmítnuté podání — rozhoduje `responseCode` v těle,
//! - testovací host `b2b-test.postaonline.cz` má neplatný certifikát (ověření
//!   vypnuté jen pro něj); produkce PostSignum Root QCA 4 (přidaný kořen).
//!
//! **Pojistka**: klient volá jen testovací host nebo místní adresu (mock).
//! Produkční host jen s `CP_ALLOW_PRODUCTION=1` — v tomhle kole nikdy.

use std::time::Duration;

use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const TEST_HOST: &str = "b2b-test.postaonline.cz";
/// Veřejné sledování (bez přihlášení), záloha když nAPI není nastavené.
pub const TRACKING_API: &str = "https://b2c.cpost.cz/services/ParcelHistory/getDataAsJson";
pub const USER_AGENT: &str = "Eshop/1.0";
pub const TRACKING_TIMEOUT: Duration = Duration::from_secs(10);

const POSTSIGNUM_ROOT_QCA4: &str = include_str!("certs/postsignum-root-qca4.pem");

#[derive(Clone, Debug)]
pub struct Config {
    pub api_url: String,
    pub api_token: String,
    pub api_secret: String,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct CpError(pub String);

/// `korenRestservices`: utne `/ZSKService/v1` nebo `/CISService/v1` z konce.
pub fn koren_restservices(api_url: &str) -> Result<url::Url, CpError> {
    let mut u = url::Url::parse(api_url).map_err(|_| CpError(format!("neplatná adresa nAPI: {api_url}")))?;
    let re = regex::Regex::new(r"/(?:ZSKService|CISService)/v[0-9]+/*$").expect("regex");
    let path = re.replace(u.path(), "").trim_end_matches('/').to_string();
    u.set_path(&path);
    Ok(u)
}

/// `jeTestovaciProstredi`.
pub fn je_testovaci(api_url: &str) -> bool {
    url::Url::parse(api_url).ok().and_then(|u| u.host_str().map(|h| h == TEST_HOST)).unwrap_or(false)
}

fn je_mistni(u: &url::Url) -> bool {
    matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "::1"))
}

/// Hlavičky podpisu (`buildAuthHeaders`).
pub fn auth_headers(body: &str, secret: &str, token: &str, nonce: &str, timestamp: &str) -> Vec<(&'static str, String)> {
    let content_hash: String = Sha256::digest(body.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere libovolný klíč");
    mac.update(format!("{content_hash};{timestamp};{nonce}").as_bytes());
    let signature = base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes());
    vec![
        ("Authorization", format!("CP-HMAC-SHA256 nonce=\"{nonce}\" signature=\"{signature}\"")),
        ("Api-Token", token.to_string()),
        ("Authorization-Content-SHA256", content_hash),
        ("Authorization-Timestamp", timestamp.to_string()),
        ("Content-Type", "application/json;charset=UTF-8".to_string()),
    ]
}

#[derive(Debug, Clone)]
pub struct Response {
    pub status: u16,
    pub body: Value,
    pub raw: String,
}

/// `callCeskaPosta(creds, path, method, body)`. Bez opakování: podání je
/// nevratné a druhý pokus by mohl zásilku založit dvakrát.
pub async fn call(cfg: &Config, path: &str, method: reqwest::Method, body: Option<&Value>, timeout: Duration) -> Result<Response, CpError> {
    let telo = body.map(|b| b.to_string()).unwrap_or_default();
    let base = koren_restservices(&cfg.api_url)?;
    let host = base.host_str().unwrap_or("").to_string();
    if host != TEST_HOST && !je_mistni(&base) && std::env::var("CP_ALLOW_PRODUCTION").ok().as_deref() != Some("1") {
        return Err(CpError(format!(
            "nAPI České pošty: host {host} není testovací — produkce je v Rustu zatím zakázaná (CP_ALLOW_PRODUCTION=1)."
        )));
    }
    let cesta = format!("{}{}", base.path(), if path.starts_with('/') { path.to_string() } else { format!("/{path}") });
    let mut url = base.clone();
    url.set_path(&cesta);

    let nonce = crate::ids::uuid_v4();
    let timestamp = chrono::Utc::now().timestamp().to_string();
    let mut builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(10));
    if host == TEST_HOST {
        builder = builder.danger_accept_invalid_certs(true);
    } else if let Ok(ca) = reqwest::Certificate::from_pem(POSTSIGNUM_ROOT_QCA4.as_bytes()) {
        builder = builder.add_root_certificate(ca);
    }
    let client = builder.build().map_err(|e| CpError(e.to_string()))?;
    let mut req = client.request(method, url).timeout(timeout);
    for (k, v) in auth_headers(&telo, &cfg.api_secret, &cfg.api_token, &nonce, &timestamp) {
        req = req.header(k, v);
    }
    if !telo.is_empty() {
        req = req.body(telo);
    }
    let res = req.send().await.map_err(|e| {
        if e.is_timeout() {
            CpError(format!("Česká pošta neodpověděla do {} ms", timeout.as_millis()))
        } else {
            CpError(e.to_string())
        }
    })?;
    let status = res.status().as_u16();
    let raw = res.text().await.unwrap_or_default();
    let body = serde_json::from_str(&raw).unwrap_or(Value::Null);
    Ok(Response { status, body, raw })
}

/// Výsledek podání (`prectiOdpoved`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Podani {
    pub ok: bool,
    pub cislo_zasilky: Option<String>,
    pub cisla_zasilek: Vec<String>,
    pub stitek_base64: Option<String>,
    pub chyby: Vec<String>,
}

fn txt(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "undefined".into(),
        other => other.to_string(),
    }
}

/// `prectiOdpoved(telo)` — 200 neznamená přijetí; rozhoduje `responseCode`.
pub fn precti_odpoved(telo: &Value) -> Podani {
    let get = |v: &Value, k: &str| v.get(k).cloned().filter(|x| !x.is_null());
    let hlavicka = get(telo, "responseHeader").or_else(|| get(telo, "parcelServiceHeaderResult")).unwrap_or_else(|| telo.clone());
    let zasilky = get(&hlavicka, "resultParcelData").or_else(|| get(telo, "resultParcelData"));
    let kusy: Vec<Value> = zasilky.and_then(|z| z.as_array().cloned()).unwrap_or_default();
    let code_of = |v: Option<&Value>| v.map(|c| match c {
        Value::String(s) => s.trim().to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    });
    let cislo = code_of(kusy.first().and_then(|k| k.get("parcelCode")).filter(|v| !v.is_null()).or(telo.get("parcelCode")))
        .unwrap_or_default();
    let cisla: Vec<String> =
        kusy.iter().filter_map(|k| code_of(k.get("parcelCode").filter(|v| !v.is_null()))).filter(|s| !s.is_empty()).collect();
    let stitek = telo
        .pointer("/responsePrintParams/file")
        .or_else(|| hlavicka.pointer("/responsePrintParams/file"))
        .filter(|v| !v.is_null())
        .map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        });
    let mut chyby: Vec<String> = kusy
        .iter()
        .flat_map(|k| k.get("parcelStateResponse").and_then(Value::as_array).cloned().unwrap_or_default())
        .filter(|s| {
            let text = s.get("responseText").map(txt).unwrap_or_default();
            !text.starts_with("INFO_") && s.get("responseCode").and_then(Value::as_f64) != Some(1.0)
        })
        .map(|s| format!("{} {}", s.get("responseCode").map(txt).unwrap_or("undefined".into()), s.get("responseText").map(txt).unwrap_or("undefined".into())))
        .collect();
    if let Some(kod) = hlavicka.pointer("/resultHeader/responseCode") {
        if kod.as_f64() != Some(1.0) && chyby.is_empty() {
            let text = hlavicka
                .pointer("/resultHeader/responseText")
                .filter(|v| !v.is_null())
                .map(txt)
                .unwrap_or_else(|| "neznámý důvod".into());
            chyby.push(format!("{} {text}", txt(kod)));
        }
    }
    Podani {
        ok: !cislo.is_empty() && chyby.is_empty(),
        cislo_zasilky: (!cislo.is_empty()).then_some(cislo),
        cisla_zasilek: cisla,
        stitek_base64: stitek,
        chyby,
    }
}

/// `VYSVETLENI_KODU` + `popisChyb`.
pub fn popis_chyb(chyby: &[String]) -> String {
    let vysvetleni = |kod: &str| -> Option<&'static str> {
        Some(match kod {
            "247" => "Česká pošta nezná tuhle výdejnu Balíkovny. V testovacím prostředí to je běžné — zná jen vlastní zkušební výdejny, ne skutečné.",
            "309" => "Adresa příjemce není platná pro zvolenou službu.",
            "261" => "Chybí velikostní kategorie zásilky (S/M/L/XL).",
            "336" => "Chybí udaná cena zásilky.",
            "105" => "Udaná cena je neplatná.",
            "36" => "Částka dobírky nesmí obsahovat půlhaléře.",
            "11" => "U dobírky chybí variabilní symbol.",
            "17" => "Variabilní symbol musí být číselný a desetimístný.",
            "18" => "Variabilní symbol už byl použit u jiné zásilky.",
            "101" => "Tohle číslo zásilky už Česká pošta zná — použít se dá až po 13 měsících.",
            _ => return None,
        })
    };
    chyby
        .iter()
        .map(|c| match vysvetleni(c.split(' ').next().unwrap_or("")) {
            Some(v) => format!("{c} — {v}"),
            None => c.clone(),
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// `chybaZOdpovedi(status, telo, raw)`.
pub fn chyba_z_odpovedi(status: u16, telo: &Value, raw: &str) -> String {
    let polozky = if telo.is_array() {
        telo.clone()
    } else {
        telo.get("errors").or_else(|| telo.get("error")).cloned().unwrap_or(Value::Array(vec![]))
    };
    let list = match polozky {
        Value::Array(a) => a,
        other => vec![other],
    };
    let zpravy: Vec<String> = list
        .iter()
        .filter_map(|p| p.get("message").filter(|m| !m.is_null()).or_else(|| p.get("errorMessage")).filter(|m| !m.is_null()))
        .map(txt)
        .filter(|s| !s.is_empty())
        .collect();
    if !zpravy.is_empty() {
        return format!("HTTP {status}: {}", zpravy.join("; "));
    }
    format!("HTTP {status}: {}", raw.chars().take(300).collect::<String>())
}

/// Podání zásilky (`POST /ZSKService/v1/parcelService`). Tělo sestavuje
/// fulfillment (`sestavPodani` v `parcel.ts`); tady jen odeslání a čtení.
pub async fn podej_zasilku(cfg: &Config, telo: &Value) -> Result<Podani, CpError> {
    let r = call(cfg, "/ZSKService/v1/parcelService", reqwest::Method::POST, Some(telo), Duration::from_secs(30)).await?;
    if !(200..300).contains(&r.status) {
        return Err(CpError(format!("Česká pošta zásilku nepřijala — {}", chyba_z_odpovedi(r.status, &r.body, &r.raw))));
    }
    let p = precti_odpoved(&r.body);
    if !p.ok {
        return Err(CpError(if p.chyby.is_empty() {
            format!(
                "Česká pošta odpověděla bez čísla zásilky. Zkontroluj podání v portálu ČP, ať nevznikne dvakrát. Odpověď: {}",
                r.raw.chars().take(200).collect::<String>()
            )
        } else {
            format!("Česká pošta zásilku nepřijala — {}", popis_chyb(&p.chyby))
        }));
    }
    Ok(p)
}

// ---------------------------------------------------------------------------
// Sledování zásilek

/// Jedna událost zásilky (`ParcelEventInput`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ParcelEvent {
    pub id: String,
    pub text: String,
    pub date: String,
    pub postoffice: Option<String>,
    pub postcode: Option<String>,
}

fn s(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn js_slice10(s: &str) -> String {
    let u: Vec<u16> = s.encode_utf16().take(10).collect();
    String::from_utf16_lossy(&u)
}

fn as_array(v: &Value) -> Vec<Value> {
    match v {
        Value::Array(a) => a.clone(),
        Value::Null => vec![],
        other => vec![other.clone()],
    }
}

/// `parseParcelHistory` — veřejné JSON (pole zásilek se `states.state`).
pub fn parse_parcel_history(payload: &Value) -> Vec<ParcelEvent> {
    let mut out = vec![];
    for parcel in as_array(payload) {
        let states = parcel.get("states").cloned().unwrap_or(Value::Null);
        let list = match states.get("state") {
            Some(st) if !st.is_null() => as_array(st),
            _ => as_array(&states),
        };
        for raw in list {
            if !raw.is_object() {
                continue;
            }
            let id = s(raw.get("id")).trim().to_string();
            let text = s(raw.get("text")).trim().to_string();
            if id.is_empty() && text.is_empty() {
                continue;
            }
            let po = s(raw.get("postoffice"));
            let pc = s(raw.get("postcode"));
            out.push(ParcelEvent {
                id,
                text,
                date: js_slice10(&s(raw.get("date"))),
                postoffice: (!po.is_empty()).then_some(po),
                postcode: (!pc.is_empty()).then_some(pc),
            });
        }
    }
    out
}

fn not_found() -> ParcelEvent {
    ParcelEvent { id: "-3".into(), text: "Zásilka tohoto podacího čísla není v evidenci.".into(), date: String::new(), postoffice: None, postcode: None }
}

/// `parseNapiCurrentStatus`.
pub fn parse_napi_status(payload: &Value) -> Vec<ParcelEvent> {
    let Some(st) = payload.get("parcelStatus").filter(|v| v.is_object()) else { return vec![not_found()] };
    let status_id = s(st.get("statusID")).trim().to_string();
    let reason = s(st.get("reasonID")).trim().to_string();
    let reason = if reason.is_empty() { "00".to_string() } else { reason };
    let name = s(st.get("statusDescription")).trim().to_string();
    if status_id.is_empty() && name.is_empty() {
        return vec![not_found()];
    }
    let date = {
        let d = js_slice10(&s(st.get("date")));
        if d.is_empty() { js_slice10(&s(st.get("datetime"))) } else { d }
    };
    let postcode = s(st.get("postOffice")).trim().to_string();
    let office = [postcode.clone(), s(st.get("postOfficeName")).trim().to_string()]
        .into_iter()
        .filter(|x| !x.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    vec![ParcelEvent {
        id: format!("cis:{status_id}/{reason}"),
        text: if name.is_empty() { format!("Stav {status_id}/{reason}") } else { name },
        date,
        postoffice: (!office.is_empty()).then_some(office),
        postcode: (!postcode.is_empty()).then_some(postcode),
    }]
}

/// `fetchParcelHistory` — veřejné sledování ČP.
pub async fn fetch_parcel_history(http: &reqwest::Client, tracking_url: &str, code: &str) -> Result<Vec<ParcelEvent>, CpError> {
    let code = code.trim();
    if code.is_empty() {
        return Err(CpError("Chybí číslo zásilky.".into()));
    }
    let res = http
        .get(format!("{tracking_url}?idParcel={}", crate::email::encode_uri_component(code)))
        .header("Accept", "application/json")
        .header("User-Agent", USER_AGENT)
        .timeout(TRACKING_TIMEOUT)
        .send()
        .await
        .map_err(|e| {
            CpError(if e.is_timeout() { "ČP sledování neodpovědělo do 10 s.".into() } else { format!("ČP sledování: {e}") })
        })?;
    if !res.status().is_success() {
        return Err(CpError(format!("ČP sledování odpovědělo HTTP {}.", res.status().as_u16())));
    }
    let payload: Value = res.json().await.map_err(|_| CpError("ČP sledování nevrátilo platný JSON.".into()))?;
    Ok(parse_parcel_history(&payload))
}

/// `fetchParcelStatusNapi` — aktuální stav z nAPI.
pub async fn fetch_parcel_status_napi(cfg: &Config, code: &str) -> Result<Vec<ParcelEvent>, CpError> {
    let code = code.trim();
    if code.is_empty() {
        return Err(CpError("Chybí číslo zásilky.".into()));
    }
    let r = call(
        cfg,
        &format!("/ZSKService/v1/parcelStatuses/current/idParcel/{}", crate::email::encode_uri_component(code)),
        reqwest::Method::GET,
        None,
        TRACKING_TIMEOUT,
    )
    .await
    .map_err(|e| CpError(format!("ČP nAPI: {e}")))?;
    if r.status == 404 {
        return Ok(vec![not_found()]);
    }
    if !(200..300).contains(&r.status) {
        return Err(CpError(format!("ČP nAPI odpovědělo HTTP {}: {}", r.status, r.raw.chars().take(160).collect::<String>())));
    }
    Ok(parse_napi_status(&r.body))
}

/// `fetchParcelEvents`: nAPI, když je nastavené, jinak veřejné JSON.
pub async fn fetch_parcel_events(http: &reqwest::Client, napi: Option<&Config>, tracking_url: &str, code: &str) -> Result<Vec<ParcelEvent>, CpError> {
    match napi {
        Some(c) => fetch_parcel_status_napi(c, code).await,
        None => fetch_parcel_history(http, tracking_url, code).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::mock::{MockServer, Reply};
    use serde_json::json;

    const SECRET: &str = "dGVzdC1zZWNyZXQtMTIzNA==";
    const TOKEN: &str = "00000000-0000-4000-8000-0000000000aa";
    const NONCE: &str = "00000000-0000-4000-8000-000000000000";
    const TS: &str = "1758578400";

    #[test]
    fn signature_matches_values_accepted_by_cp() {
        // Hodnoty z backend/src/modules/ceskaPostaFulfillment/__tests__/client.unit.spec.ts.
        let h = auth_headers(r#"{"a":1}"#, SECRET, TOKEN, NONCE, TS);
        assert_eq!(h[0].1, format!("CP-HMAC-SHA256 nonce=\"{NONCE}\" signature=\"WGecQYfbkQOsK+PmN9IiIruc23rARmswO9YJx7Amm8Y=\""));
        assert_eq!(h[2].1, "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862");
        assert_eq!(auth_headers("", SECRET, TOKEN, NONCE, TS)[2].1, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_ne!(auth_headers(r#"{"a":1}"#, SECRET, TOKEN, TS, NONCE)[0].1, h[0].1);
        assert_eq!(h[4].1, "application/json;charset=UTF-8");
    }

    #[test]
    fn root_and_test_host() {
        assert_eq!(koren_restservices("https://b2b-test.postaonline.cz:444/restservices/ZSKService/v1/").unwrap().path(), "/restservices");
        assert_eq!(koren_restservices("https://b2b-test.postaonline.cz:444/restservices/").unwrap().path(), "/restservices");
        let u = koren_restservices("https://b2b-test.postaonline.cz:444/restservices/CISService/v1").unwrap();
        assert_eq!((u.host_str(), u.port()), (Some("b2b-test.postaonline.cz"), Some(444)));
        assert!(je_testovaci("https://b2b-test.postaonline.cz:444/restservices"));
        assert!(!je_testovaci("https://b2b.postaonline.cz:444/restservices"));
        assert!(!je_testovaci("tohle není url"));
    }

    #[tokio::test]
    async fn production_host_is_refused() {
        let cfg = Config { api_url: "https://b2b.postaonline.cz:444/restservices".into(), api_token: "t".into(), api_secret: "s".into() };
        let e = call(&cfg, "/ZSKService/v1/parcelService", reqwest::Method::POST, Some(&json!({})), Duration::from_secs(1)).await.unwrap_err();
        assert!(e.0.contains("produkce je v Rustu zatím zakázaná"), "{e}");
    }

    #[test]
    fn reading_submission_answers() {
        // Odmítnutí s 200 (z komentáře parcel.ts).
        let odmitnuti = json!({"responseHeader":{"resultHeader":{"responseCode":19,"responseText":"BATCH_INVALID"},
            "resultParcelData":[{"parcelCode":"","parcelStateResponse":[{"responseCode":261,"responseText":"MISSING_SIZE_CATEGORY"}]}]}});
        let p = precti_odpoved(&odmitnuti);
        assert!(!p.ok);
        assert_eq!(p.chyby, vec!["261 MISSING_SIZE_CATEGORY"]);
        assert_eq!(popis_chyb(&p.chyby), "261 MISSING_SIZE_CATEGORY — Chybí velikostní kategorie zásilky (S/M/L/XL).");
        let prijato = json!({"responseHeader":{"resultHeader":{"responseCode":1,"responseText":"OK"},
            "resultParcelData":[{"parcelCode":"DR1234567890E","parcelStateResponse":[{"responseCode":1,"responseText":"OK"},{"responseCode":407,"responseText":"INFO_ADDRESS_WAS_MODIFIED"}]},
                                {"parcelCode":"DR1234567891E","parcelStateResponse":[{"responseCode":1,"responseText":"OK"}]}]},
            "responsePrintParams":{"file":"JVBERi0x"}});
        let p = precti_odpoved(&prijato);
        assert!(p.ok);
        assert_eq!(p.cislo_zasilky.as_deref(), Some("DR1234567890E"));
        assert_eq!(p.cisla_zasilek.len(), 2);
        assert_eq!(p.stitek_base64.as_deref(), Some("JVBERi0x"));
        let bez = precti_odpoved(&json!({"responseHeader":{"resultHeader":{"responseCode":19}}}));
        assert_eq!(bez.chyby, vec!["19 neznámý důvod"]);
        assert_eq!(chyba_z_odpovedi(401, &json!({"errors":[{"message":"Invalid token"}]}), ""), "HTTP 401: Invalid token");
        assert_eq!(chyba_z_odpovedi(500, &Value::Null, "boom"), "HTTP 500: boom");
    }

    #[tokio::test]
    async fn signed_submission_against_mock() {
        let mock = MockServer::start(vec![Reply::json(
            "POST /restservices/ZSKService/v1/parcelService",
            200,
            json!({"responseHeader":{"resultHeader":{"responseCode":1,"responseText":"OK"},
                   "resultParcelData":[{"parcelCode":"DR0000000001E","parcelStateResponse":[{"responseCode":1,"responseText":"OK"}]}]}}),
        )])
        .await;
        let cfg = Config { api_url: format!("{}/restservices/ZSKService/v1/", mock.url), api_token: TOKEN.into(), api_secret: SECRET.into() };
        let telo = json!({"parcelServiceHeader": {"parcelServiceHeaderCom": {"customerID": "M01"}}, "parcelServiceData": {"jméno": "Žluťoučký kůň"}});
        let p = podej_zasilku(&cfg, &telo).await.unwrap();
        assert_eq!(p.cislo_zasilky.as_deref(), Some("DR0000000001E"));
        let c = &mock.calls()[0];
        // Podpis sedí na skutečně odeslané bajty (UTF-8).
        let ts = c.header("authorization-timestamp").unwrap();
        let nonce = c.header("authorization").unwrap().split('"').nth(1).unwrap().to_string();
        let expected = auth_headers(&c.text(), SECRET, TOKEN, &nonce, &ts);
        assert_eq!(c.header("authorization").unwrap(), expected[0].1);
        assert_eq!(c.header("api-token").as_deref(), Some(TOKEN));
        assert_eq!(c.header("content-type").as_deref(), Some("application/json;charset=UTF-8"));
        assert_eq!(c.json(), telo);
    }

    #[tokio::test]
    async fn tracking_napi_and_public() {
        let mock = MockServer::start(vec![
            Reply::json(
                "GET /restservices/ZSKService/v1/parcelStatuses/current/idParcel/DR1E",
                200,
                json!({"parcelStatus":{"statusID":"91","reasonID":"","statusDescription":"Dodání zásilky.","date":"2026-12-04T10:11:12","postOffice":"11000","postOfficeName":"Praha 1"}}),
            ),
            Reply::json("GET /restservices/ZSKService/v1/parcelStatuses/current/idParcel/NIC", 404, json!({})),
            Reply::json(
                "GET /public",
                200,
                json!([{"id":"DR1E","states":{"state":[{"id":"21","date":"2026-12-03T08:00:00","text":"Podání zásilky.","postcode":"53002","postoffice":"Pardubice 2"},{"id":"","text":""}]}}]),
            ),
        ])
        .await;
        let cfg = Config { api_url: format!("{}/restservices", mock.url), api_token: TOKEN.into(), api_secret: SECRET.into() };
        let e = fetch_parcel_status_napi(&cfg, "DR1E").await.unwrap();
        assert_eq!(e[0].id, "cis:91/00");
        assert_eq!(e[0].postoffice.as_deref(), Some("11000 Praha 1"));
        assert_eq!(e[0].date, "2026-12-04");
        assert_eq!(fetch_parcel_status_napi(&cfg, "NIC").await.unwrap()[0].id, "-3");
        let http = reqwest::Client::new();
        let p = fetch_parcel_history(&http, &format!("{}/public", mock.url), " DR1E ").await.unwrap();
        assert_eq!(p.len(), 1);
        assert_eq!((p[0].id.as_str(), p[0].date.as_str(), p[0].postcode.as_deref()), ("21", "2026-12-03", Some("53002")));
        let public = mock.calls_to("GET /public");
        assert_eq!(public[0].query, "idParcel=DR1E");
        assert_eq!(public[0].header("user-agent").as_deref(), Some(USER_AGENT));
    }
}
