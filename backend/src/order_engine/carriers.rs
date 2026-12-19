//! Poskytovatelé expedice, kteří volají dopravce (díl „carriers“):
//!
//! - **Česká pošta přes nAPI** (`ceskaPostaFulfillment/service.ts` → `podejZasilku`,
//!   `parcel.ts` → `sestavPodani`, `dobirka.ts` → `rozhodniDobirku`): podání zásilky
//!   (`POST /ZSKService/v1/parcelService`, podepsané), štítek PDF rovnou v odpovědi,
//!   vícekusová zásilka (služba 70, kusy v `multipartParcelData`). Podání **nikdy nevyhodí**:
//!   každé selhání = `mode: "manual"` s `carrier_error` (A1 pak zastaví odeslání).
//! - **Zásilkovna** (`zasilkovnaFulfillment/service.ts`): `createPacket` při expedici,
//!   `cancelPacket` při zrušení expedice; chyby jako `MedusaError` (expedice nevznikne).
//!
//! Volání jdou jen na testovací host ČP nebo místní mock (`integrations::ceska_posta::call`,
//! produkce jen s `CP_ALLOW_PRODUCTION=1`), Zásilkovna na `PACKETA_API_URL`.

use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::{
    error::ApiError,
    integrations::{ceska_posta, packeta},
    provoz::customer_email::to_number,
};

pub type Obj = Map<String, Value>;

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn js(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(x) => crate::body::js_string(x),
    }
}

/// JS `String(number)` pro číslo v JSONu.
fn num(x: f64) -> Value {
    crate::db::num_json(x)
}

fn num_str(x: f64) -> String {
    crate::body::js_string(&num(x))
}

/// Objednávka, jak ji `createOrderFulfillmentWorkflow` předá poskytovateli.
#[derive(Clone, Debug, Default)]
pub struct ProviderOrder {
    pub id: String,
    pub display_id: Option<Value>,
    pub email: Option<String>,
    pub metadata: Obj,
    pub shipping_address: Obj,
    pub total: f64,
    pub currency_code: Option<String>,
}

/// Výsledek poskytovatele: `data` expedice a štítky (`fulfillment_label`).
pub struct ProviderResult {
    pub data: Value,
    pub labels: Vec<Obj>,
}

// ── Česká pošta ────────────────────────────────────────────────────────────────

const MAX_KUSU: i64 = 5;

fn je_velikost(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| ["S", "M", "L", "XL"].contains(s)).map(str::to_string)
}

/// JS `Math.trunc(Number(value))` — `None` = NaN/∞.
fn js_number(v: Option<&Value>) -> Option<f64> {
    match v {
        None => None,
        Some(Value::Null) => Some(0.0),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        _ => None,
    }
}

/// `pocetKusu(value, serviceCode)`.
pub fn pocet_kusu(v: Option<&Value>, service: &str) -> i64 {
    if service != "DR" {
        return 1;
    }
    match js_number(v) {
        Some(n) if n.trunc() >= 1.0 => (n.trunc() as i64).min(MAX_KUSU),
        _ => 1,
    }
}

/// `rozdelVahu(celkem, kusu)` — gramy rovným dílem, poslední kus dorovná.
fn rozdel_vahu(celkem: f64, kusu: i64) -> Vec<f64> {
    let n = kusu.max(1);
    let g = (celkem * 1000.0).round();
    let gramy = (if g.is_finite() { g } else { 0.0 }).max((n * 100) as f64);
    let dil = (gramy / n as f64).floor();
    (0..n).map(|i| (if i == n - 1 { gramy - dil * (n - 1) as f64 } else { dil }) / 1000.0).collect()
}

/// `rozdelAdresu`: ulice, číslo popisné a orientační.
fn rozdel_adresu(adresa: &str) -> Obj {
    let cely = adresa.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = Obj::new();
    if cely.is_empty() {
        out.insert("street".into(), json!(""));
        return out;
    }
    let re = regex::Regex::new(r"^(.*?)[\s,]+([0-9]+[a-zA-Z]?)(?:\s*/\s*([0-9]+[a-zA-Z]?))?$").expect("regex");
    let Some(m) = re.captures(&cely) else {
        out.insert("street".into(), json!(cely));
        return out;
    };
    let ulice = m.get(1).map(|x| x.as_str()).unwrap_or("").trim();
    if ulice.is_empty() {
        out.insert("street".into(), json!(cely));
        return out;
    }
    out.insert("street".into(), json!(ulice.trim_end_matches(|c: char| c == ',' || c.is_whitespace())));
    out.insert("houseNumber".into(), json!(m.get(2).map(|x| x.as_str()).unwrap_or("")));
    if let Some(d) = m.get(3) {
        out.insert("sequenceNumber".into(), json!(d.as_str()));
    }
    out
}

fn normalizuj_psc(v: &str) -> String {
    v.chars().filter(|c| !c.is_whitespace()).collect()
}

/// `normalizujTelefon`.
fn normalizuj_telefon(v: &str) -> Option<String> {
    let c: String = v.chars().filter(|c| c.is_ascii_digit() || *c == '+').collect();
    if c.is_empty() {
        return None;
    }
    if c.starts_with('+') {
        return Some(c);
    }
    if let Some(r) = c.strip_prefix("00") {
        return Some(format!("+{r}"));
    }
    if c.len() == 9 {
        return Some(format!("+420{c}"));
    }
    Some(format!("+{c}"))
}

/// `variabilniSymbol(displayId)`.
fn variabilni_symbol(display: &str) -> Result<String, String> {
    let c: String = display.chars().filter(char::is_ascii_digit).collect();
    if c.is_empty() {
        return Err(format!("Z čísla objednávky „{display}\" nelze sestavit variabilní symbol."));
    }
    let p = format!("{c:0>10}");
    Ok(p[p.len() - 10..].to_string())
}

/// `vydejnaZMetadat` (zkušební výdejna `cp_test_zip` má přednost).
fn vydejna(meta: &Obj) -> Option<(String, String)> {
    let test = js(meta.get("cp_test_zip")).trim().to_string();
    if !test.is_empty() {
        return Some((test, "Testovací výdejna (zkušební)".into()));
    }
    let zip = js(meta.get("balikovna_point_zip")).trim().to_string();
    if zip.is_empty() {
        return None;
    }
    Some((zip, js(meta.get("balikovna_point_name")).trim().to_string()))
}

/// `rozhodniDobirku` → `Ok(None)` bez dobírky, `Ok(Some(částka))`, `Err(důvod)`.
fn rozhodni_dobirku(meta: &Obj) -> Result<Option<f64>, String> {
    if meta.get("cp_dobirka_zjistena") != Some(&Value::Bool(true)) {
        return Ok(None);
    }
    let castka = to_number(meta.get("cp_dobirka_czk"));
    let je = meta.get("cp_dobirka") == Some(&Value::Bool(true));
    if castka.is_nan() || castka <= 0.0 {
        if je {
            return Err("objednávka je na dobírku, ale částka k vybrání chybí nebo je nulová (cp_dobirka_czk). \
Zásilka se NEPODALA — bez dobírky by odešla a peníze by nepřišly. \
Zkontroluj celkovou cenu objednávky a zkus odeslání znovu."
                .into());
        }
        return Ok(None);
    }
    Ok(Some(js_round(castka)))
}

/// JS `Math.round` (polovina nahoru i u záporných).
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

struct Vstup<'a> {
    kod: &'a str,
    vaha: f64,
    velikost: String,
    kusu: i64,
    prijemce: &'a Obj,
    email: Option<String>,
    vydejna: Option<(String, String)>,
    dobirka: Option<(f64, String)>,
    udana_cena: f64,
    sluzby: Vec<String>,
    /// Váha a velikost každého balíku zvlášť (stránka Štítky) — `vstup.kusy`.
    kusy: Option<Vec<(f64, String)>>,
}

/// `sestavPodani`.
fn sestav_podani(v: &Vstup) -> Result<Value, String> {
    let datum = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let jmeno = js(v.prijemce.get("first_name")).trim().to_string();
    let prijmeni = js(v.prijemce.get("last_name")).trim().to_string();
    // S `kusy` (štítek mimo obchod) počet a váhy z nich, jinak váha rovným dílem.
    let ma_kusy = v.kusy.as_ref().is_some_and(|k| !k.is_empty());
    let (kusu, vahy) = match &v.kusy {
        Some(k) if !k.is_empty() => {
            let n = pocet_kusu(Some(&json!(k.len())), v.kod);
            (n, k.iter().take(n as usize).map(|x| x.0).collect::<Vec<_>>())
        }
        _ => (v.kusu, rozdel_vahu(v.vaha, v.kusu)),
    };
    let mut params = Obj::new();
    params.insert("recordID".into(), json!("1"));
    params.insert("prefixParcelCode".into(), json!(v.kod));
    params.insert("weight".into(), json!(num_str(if kusu > 1 || ma_kusy { vahy[0] } else { v.vaha })));
    params.insert("currency".into(), json!("CZK"));
    if kusu > 1 {
        params.insert("sequenceParcel".into(), json!(1));
        params.insert("quantityParcel".into(), json!(kusu));
    }
    params.insert("insuredValue".into(), num(js_round(v.udana_cena).max(1.0)));
    if let Some((castka, vs)) = &v.dobirka {
        params.insert("amount".into(), num(js_round(*castka)));
        params.insert("vsVoucher".into(), json!(vs));
    }
    // `adresaPrijemce`
    let address = if v.kod == "NB" {
        let Some((zip, _)) = &v.vydejna else {
            return Err("Zásilka do Balíkovny nemá vybranou výdejnu (order.metadata.balikovna_point_zip chybí).".into());
        };
        json!({ "street": "Balíkovna", "zipCode": normalizuj_psc(zip) })
    } else {
        let mut a = rozdel_adresu(&js(v.prijemce.get("address_1")));
        a.insert("city".into(), json!(js(v.prijemce.get("city")).trim()));
        a.insert("zipCode".into(), json!(normalizuj_psc(&js(v.prijemce.get("postal_code")))));
        Value::Object(a)
    };
    let mut addr = Obj::new();
    addr.insert("recordID".into(), json!("1"));
    addr.insert("address".into(), address);
    let firma = js(v.prijemce.get("company")).trim().to_string();
    if !firma.is_empty() {
        addr.insert("company".into(), json!(firma));
        let osoba = [jmeno.as_str(), prijmeni.as_str()].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(" ");
        if !osoba.is_empty() {
            addr.insert("aditionAddress".into(), json!(osoba));
        }
    } else {
        if !jmeno.is_empty() {
            addr.insert("firstName".into(), json!(jmeno));
        }
        if !prijmeni.is_empty() {
            addr.insert("surname".into(), json!(prijmeni));
        }
    }
    let telefon = normalizuj_telefon(&js(v.prijemce.get("phone")));
    if let Some(t) = &telefon {
        addr.insert("mobilNumber".into(), json!(t));
    }
    let email = v.email.clone().unwrap_or_default().trim().to_string();
    if !email.is_empty() {
        addr.insert("emailAddress".into(), json!(email));
    }
    if v.kod == "NB" && telefon.is_none() && email.is_empty() {
        return Err("Zásilka do Balíkovny musí nést telefon nebo e-mail příjemce — bez toho se zákazník o zásilce nedozví.".into());
    }
    let mut sluzby: Vec<Value> = v.sluzby.iter().map(|s| json!(s)).collect();
    if kusu > 1 {
        sluzby.push(json!("70"));
    }
    let mut telo = json!({
        "parcelServiceHeader": {
            "parcelServiceHeaderCom": {
                "transmissionDate": datum,
                "customerID": env("BALIKOVNA_API_CUSTOMER_ID").unwrap_or_default(),
                "postCode": env("BALIKOVNA_API_POST_CODE").unwrap_or_default(),
                "locationNumber": env("BALIKOVNA_API_LOCATION_NUMBER").and_then(|x| x.parse::<f64>().ok()).map(num).unwrap_or(Value::Null),
            },
            "printParams": { "idForm": 101, "shiftHorizontal": 0, "shiftVertical": 0 },
            "position": 1,
        },
        "parcelServiceData": { "parcelParams": params, "parcelServices": sluzby, "parcelAddress": addr },
    });
    if kusu > 1 {
        let krehce = v.sluzby.iter().any(|s| s == "11");
        let parts: Vec<Value> = vahy
            .iter()
            .skip(1)
            .enumerate()
            .map(|(i, w)| {
                let velikost = v.kusy.as_ref().and_then(|k| k.get(i + 1)).map(|x| x.1.clone()).unwrap_or_else(|| v.velikost.clone());
                let mut s = vec![json!("70"), json!(velikost)];
                if krehce {
                    s.push(json!("11"));
                }
                json!({
                    "addParcelData": {
                        "recordID": (i + 2).to_string(),
                        "prefixParcelCode": v.kod,
                        "weight": num_str(*w),
                        "sequenceParcel": i + 2,
                        "quantityParcel": kusu,
                    },
                    "addParcelDataServices": s,
                })
            })
            .collect();
        telo["multipartParcelData"] = Value::Array(parts);
    }
    Ok(telo)
}

/// `createFulfillment` České pošty s přístupy (`podejZasilku`). Nikdy nevyhodí.
pub async fn cp_book(order: &ProviderOrder, method_data: &Value) -> ProviderResult {
    let service = match method_data.get("service_code") {
        None | Some(Value::Null) => "DR".to_string(),
        Some(v) => crate::body::js_string(v),
    };
    let meta = &order.metadata;
    // `volbaStitkuZMetadat`
    let vaha_volba = js_number(meta.get("cp_parcel_weight")).filter(|w| *w > 0.0);
    let krehke_volba = match meta.get("cp_parcel_fragile").and_then(Value::as_str) {
        Some("1") => Some(true),
        Some("0") => Some(false),
        _ => None,
    };
    // Položky expedice váhu ani třídu nenesou → výchozí 2,5 kg a velikost S.
    let vaha = vaha_volba.unwrap_or(2.5);
    let oznaceni = order.display_id.as_ref().map(crate::body::js_string).unwrap_or_else(|| order.id.clone());
    let rucne = |duvod: String| {
        tracing::error!("[ceska-posta] Objednávka {oznaceni}: {duvod}");
        ProviderResult {
            data: json!({ "mode": "manual", "service_code": service, "weight_kg": num(vaha), "recorded_at": crate::db::iso(chrono::Utc::now()), "carrier_error": duvod }),
            labels: vec![],
        }
    };
    let kod = if service == "NB" { "NB" } else { "DR" };
    let dobirka = match rozhodni_dobirku(meta) {
        Err(d) => return rucne(d),
        Ok(None) => None,
        Ok(Some(c)) => {
            let disp = order.display_id.as_ref().filter(|v| !v.is_null()).map(crate::body::js_string).unwrap_or_else(|| order.id.clone());
            match variabilni_symbol(&disp) {
                Ok(vs) => Some((c, vs)),
                Err(e) => return rucne(format!("podání u České pošty selhalo: {e}")),
            }
        }
    };
    let velikost = je_velikost(meta.get("cp_parcel_size")).unwrap_or_else(|| "S".into());
    let kusu = pocet_kusu(Some(meta.get("cp_parcel_count").unwrap_or(&json!(1))), kod);
    let mut sluzby = vec!["7".to_string()];
    let krehke = krehke_volba.unwrap_or_else(|| crate::cart::project::truthy_js(method_data.get("fragile").unwrap_or(&Value::Null)));
    if kod == "DR" {
        sluzby.push(velikost.clone());
        if krehke {
            sluzby.push("11".into());
        }
    } else {
        sluzby.push(velikost.clone());
    }
    if dobirka.is_some() {
        sluzby.push("41".into());
    }
    let email = order.email.clone().or_else(|| meta.get("cp_email").and_then(Value::as_str).map(str::to_string));
    let vstup = Vstup {
        kod,
        vaha,
        velikost: velikost.clone(),
        kusu,
        prijemce: &order.shipping_address,
        email,
        vydejna: vydejna(meta),
        dobirka: dobirka.clone(),
        udana_cena: js_round(order.total),
        sluzby,
        kusy: None,
    };
    let telo = match sestav_podani(&vstup) {
        Ok(t) => t,
        Err(e) => return rucne(format!("podání u České pošty selhalo: {e}")),
    };
    let cfg = ceska_posta::Config {
        api_url: env("BALIKOVNA_API_URL").unwrap_or_default(),
        api_token: env("BALIKOVNA_API_TOKEN").unwrap_or_default(),
        api_secret: env("BALIKOVNA_API_SECRET").unwrap_or_default(),
    };
    let odpoved = match ceska_posta::call(&cfg, "/ZSKService/v1/parcelService", reqwest::Method::POST, Some(&telo), Duration::from_secs(30)).await {
        Ok(r) => r,
        Err(e) => return rucne(format!("podání u České pošty selhalo: {}", e.0)),
    };
    if !(200..300).contains(&odpoved.status) {
        return rucne(format!("Česká pošta zásilku nepřijala — {}", ceska_posta::chyba_z_odpovedi(odpoved.status, &odpoved.body, &odpoved.raw)));
    }
    let p = ceska_posta::precti_odpoved(&odpoved.body);
    if !p.ok {
        return rucne(if p.chyby.is_empty() {
            format!(
                "Česká pošta odpověděla bez čísla zásilky. Zkontroluj podání v portálu ČP, ať nevznikne dvakrát. Odpověď: {}",
                odpoved.raw.encode_utf16().take(200).collect::<Vec<_>>().iter().map(|c| char::from_u32(*c as u32).unwrap_or('\u{fffd}')).collect::<String>()
            )
        } else {
            format!("Česká pošta zásilku nepřijala — {}", ceska_posta::popis_chyb(&p.chyby))
        });
    }
    let cislo = p.cislo_zasilky.clone().unwrap_or_default();
    tracing::info!("[ceska-posta] Objednávka {oznaceni}: podána zásilka {cislo} ({kod}, {vaha} kg, {velikost})");
    let mut data = Obj::new();
    data.insert("mode".into(), json!("api"));
    data.insert("service_code".into(), json!(service));
    data.insert("weight_kg".into(), num(vaha));
    data.insert("recorded_at".into(), json!(crate::db::iso(chrono::Utc::now())));
    data.insert("parcel_code".into(), json!(cislo));
    data.insert("size_category".into(), json!(velikost));
    data.insert("parcel_count".into(), json!(kusu));
    if kusu > 1 {
        let codes = if p.cisla_zasilek.is_empty() { vec![cislo.clone()] } else { p.cisla_zasilek.clone() };
        data.insert("parcel_codes".into(), json!(codes));
    }
    if let Some(s) = &p.stitek_base64 {
        data.insert("label_pdf_base64".into(), json!(s));
    }
    if let Some((c, vs)) = &dobirka {
        data.insert("cod_amount".into(), num(*c));
        data.insert("cod_vs".into(), json!(vs));
    }
    let mut label = Obj::new();
    label.insert("tracking_number".into(), json!(cislo));
    label.insert("tracking_url".into(), json!(format!("https://www.postaonline.cz/trackandtrace/-/zasilka/cislo?parcelNumbers={cislo}")));
    label.insert("label_url".into(), json!(""));
    ProviderResult { data: Value::Object(data), labels: vec![label] }
}

/// `podaniZeStitku(input, settings)` (`lib/shipping-label/input.ts`) — podání zásilky ze
/// stránky Štítky (bez objednávky): každý balík se svou váhou a velikostí, dobírka s VS štítku,
/// udaná cena = hodnota zásilky, jinak dobírka. Chyba = nic se neposlalo.
pub fn podani_ze_stitku(data: &Obj) -> Result<Value, String> {
    let s = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
    let r = data.get("recipient").and_then(Value::as_object).cloned().unwrap_or_default();
    let service = if data.get("service").and_then(Value::as_str) == Some("NB") { "NB" } else { "DR" };
    let kusy: Vec<(f64, String)> = data
        .get("parcels")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|p| (to_number(p.get("weight_kg")), p.get("size").and_then(Value::as_str).unwrap_or("M").to_string()))
                .collect()
        })
        .unwrap_or_default();
    let Some((vaha, velikost)) = kusy.first().cloned() else {
        return Err("Štítek nemá žádný balík.".into());
    };
    let cod = data.get("cod_amount").and_then(Value::as_f64).filter(|c| *c != 0.0);
    let dobirka = match cod {
        Some(c) => match data.get("cod_vs").filter(|v| !v.is_null()) {
            Some(vs) => Some((c, crate::body::js_string(vs))),
            None => return Err("Dobírka nemá variabilní symbol.".into()),
        },
        None => None,
    };
    let (first_name, last_name) = crate::admin::write::shipping_label_form::rozdel_jmeno(&s(r.get("name")));
    let mut prijemce = Obj::new();
    prijemce.insert("first_name".into(), json!(first_name));
    prijemce.insert("last_name".into(), json!(last_name));
    prijemce.insert("company".into(), json!(s(r.get("company"))));
    prijemce.insert("address_1".into(), json!(s(r.get("street"))));
    prijemce.insert("city".into(), json!(s(r.get("city"))));
    prijemce.insert("postal_code".into(), json!(s(r.get("postal_code"))));
    prijemce.insert("phone".into(), json!(s(r.get("phone"))));
    let point = data.get("point").and_then(Value::as_object);
    let zip = point.map(|p| s(p.get("zip"))).unwrap_or_default();
    let vydejna = (!zip.is_empty()).then(|| (zip.clone(), point.map(|p| s(p.get("name"))).unwrap_or_default()));
    let krehke = data.get("fragile") == Some(&Value::Bool(true));
    // `sluzbyProZasilku`
    let mut sluzby = vec!["7".to_string(), velikost.clone()];
    if service == "DR" && krehke {
        sluzby.push("11".into());
    }
    if dobirka.is_some() {
        sluzby.push("41".into());
    }
    let udana = data.get("declared_value").filter(|v| !v.is_null()).or(data.get("cod_amount").filter(|v| !v.is_null()));
    let vstup = Vstup {
        kod: service,
        vaha,
        velikost,
        kusu: 1,
        prijemce: &prijemce,
        email: Some(s(r.get("email"))),
        vydejna,
        dobirka,
        udana_cena: udana.map(|v| to_number(Some(v))).unwrap_or(0.0),
        sluzby,
        kusy: Some(kusy),
    };
    sestav_podani(&vstup)
}

// ── Zásilkovna ─────────────────────────────────────────────────────────────────

fn packeta_cfg() -> Option<packeta::Config> {
    env("PACKETA_API_KEY").map(|k| packeta::Config { api_password: k, base_url: env("PACKETA_API_URL").unwrap_or_else(|| packeta::API_URL.into()) })
}

fn unexpected(message: String) -> ApiError {
    ApiError::Json(axum::http::StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "unexpected_state", "message": message }))
}

/// `createFulfillment` Zásilkovny → `createPacket`. Chyba = expedice nevznikne.
pub async fn packeta_create(http: &reqwest::Client, order: &ProviderOrder, method_data: &Value) -> Result<ProviderResult, ApiError> {
    let Some(cfg) = packeta_cfg() else {
        return Err(ApiError::NotAllowed("Zásilkovna není nakonfigurovaná (chybí PACKETA_API_KEY) — zásilku nelze podat.".into()));
    };
    let addr_meta = order.shipping_address.get("metadata").cloned().unwrap_or(Value::Null);
    let address_id = js_number(addr_meta.get("packeta_pickup_point")).filter(|n| *n != 0.0);
    let Some(address_id) = address_id else {
        return Err(ApiError::Invalid("Objednávka nemá vybrané výdejní místo Zásilkovny — zásilku nelze podat.".into()));
    };
    let text = |k: &str| order.shipping_address.get(k).filter(|v| !v.is_null()).map(crate::body::js_string);
    let a = packeta::PacketAttributes {
        number: order.display_id.as_ref().filter(|v| !v.is_null()).map(crate::body::js_string).unwrap_or_else(|| order.id.clone()),
        name: text("first_name"),
        surname: text("last_name"),
        company: "Family of Move".into(),
        email: order.email.clone().or_else(|| addr_meta.get("email").filter(|v| !v.is_null()).map(crate::body::js_string)),
        phone: text("phone"),
        address_id: address_id as i64,
        cod: 0.0,
        value: if order.total.is_finite() { order.total } else { 0.0 },
        weight: env("PACKETA_DEFAULT_WEIGHT_KG").and_then(|w| w.parse::<f64>().ok()).filter(|w| *w != 0.0 && w.is_finite()).unwrap_or(1.0),
        currency: order.currency_code.clone().filter(|c| !c.is_empty()).map(|c| c.to_uppercase()).unwrap_or_else(|| "CZK".into()),
        eshop: "familyofmove.cz".into(),
    };
    let p = packeta::create_packet(http, &cfg, &a).await.map_err(|e| {
        if e.0.starts_with("Zásilkovna podání odmítla") {
            unexpected(e.0)
        } else {
            ApiError::Other(anyhow::anyhow!(e.0))
        }
    })?;
    let mut data = method_data.as_object().cloned().unwrap_or_default();
    data.insert("packeta_packet_id".into(), p.id.map(Value::String).unwrap_or(Value::Null));
    data.insert("packeta_barcode".into(), p.barcode.map(Value::String).unwrap_or(Value::Null));
    Ok(ProviderResult { data: Value::Object(data), labels: vec![] })
}

/// `cancelFulfillment` Zásilkovny → `cancelPacket` (bez klíče nebo čísla zásilky nic).
pub async fn packeta_cancel(http: &reqwest::Client, data: &Value) -> Result<(), ApiError> {
    let id = data.get("packeta_packet_id").filter(|v| crate::cart::project::truthy_js(v)).map(crate::body::js_string);
    let (Some(cfg), Some(id)) = (packeta_cfg(), id) else { return Ok(()) };
    packeta::cancel_packet(http, &cfg, &id).await.map_err(|e| {
        if e.0.starts_with("Zásilkovnu se nepodařilo stornovat") {
            unexpected(e.0)
        } else {
            ApiError::Other(anyhow::anyhow!(e.0))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adresy_a_cisla() {
        let a = rozdel_adresu("Hasičská 551/52");
        assert_eq!(Value::Object(a), json!({"street":"Hasičská","houseNumber":"551","sequenceNumber":"52"}));
        assert_eq!(Value::Object(rozdel_adresu("V olšinách 123")), json!({"street":"V olšinách","houseNumber":"123"}));
        assert_eq!(Value::Object(rozdel_adresu("Nábřeží 12a")), json!({"street":"Nábřeží","houseNumber":"12a"}));
        assert_eq!(Value::Object(rozdel_adresu("Balíkovna")), json!({"street":"Balíkovna"}));
        assert_eq!(normalizuj_telefon("603 123 456").as_deref(), Some("+420603123456"));
        assert_eq!(normalizuj_telefon("00420603123456").as_deref(), Some("+420603123456"));
        assert_eq!(variabilni_symbol("42").unwrap(), "0000000042");
        assert_eq!(rozdel_vahu(2.5, 3), vec![0.833, 0.833, 0.834]);
        assert_eq!(rozdel_vahu(0.0, 2), vec![0.1, 0.1]);
        assert_eq!(pocet_kusu(Some(&json!(9)), "DR"), 5);
        assert_eq!(pocet_kusu(Some(&json!(4)), "NB"), 1);
        assert_eq!(pocet_kusu(Some(&json!("x")), "DR"), 1);
    }
}
