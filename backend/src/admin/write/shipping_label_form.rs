//! Formuláře stránky Štítky — `ShippingLabelSchema` (`lib/shipping-label/input.ts`) a
//! `BlankLabelSchema` (`blank-pdf.ts`) jako zod 4.2:
//!
//! - chyba typu (`invalid_type`, neplatná volba výčtu, `.int()`) zastaví celé ověření —
//!   `superRefine` se pak nespustí,
//! - chyba rozsahu (`min` / `max` / `positive`) ověření jen „ušpiní“ a `superRefine` doběhne,
//! - pořadí hlášek = pořadí klíčů ve schématu (prvky pole po řadě, pak délka pole — ta i po chybě prvku),
//! - route hlášky odduplikuje (`new Set`) a spojí mezerou.
//!
//! Výstup = `parsed.data` (neznámé klíče pryč, texty oříznuté, `?? ""` / `?? null`), jak ho
//! Medusa ukládá do `shipping_label.data`.

use serde_json::{json, Map, Value};

type Obj = Map<String, Value>;

const VAHA: &str = "Váha balíku musí být mezi 0 a 50 kg.";
const CENA: &str = "Hodnota zásilky musí být kladné číslo v Kč.";
const DOBIRKA: &str = "Dobírka musí být v celých korunách, nejvýš 100 000 Kč.";
pub const MAX_KUSU: usize = 5;
pub const MAX_PRAZDNYCH: usize = 20;

#[derive(Default)]
struct Z {
    issues: Vec<String>,
    aborted: bool,
}

impl Z {
    fn fatal(&mut self, m: impl Into<String>) {
        self.issues.push(m.into());
        self.aborted = true;
    }
    fn dirty(&mut self, m: impl Into<String>) {
        self.issues.push(m.into());
    }
}

/// Název typu v hlášce zod 4 („received …“).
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

fn expected(z: &mut Z, what: &str, v: Option<&Value>) {
    z.fatal(format!("Invalid input: expected {what}, received {}", received(v)));
}

/// JS `String.prototype.trim` (i BOM a zalomení řádků).
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `z.string().trim().max(max).optional().nullable().transform(v => v ?? "")`.
fn text(z: &mut Z, v: Option<&Value>, max: usize) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => {
            let t = js_trim(s).to_string();
            if js_len(&t) > max {
                z.dirty(format!("Too big: expected string to have <={max} characters"));
            }
            t
        }
        other => {
            expected(z, "string", other);
            String::new()
        }
    }
}

/// `z.coerce.number()` + kontroly; `None` = chybí / `null` (optional / nullable → `null`).
/// `int` = `.int({ message })` (zod 4: chyba typu, ověření končí).
fn coerce_number(z: &mut Z, v: Option<&Value>, int_msg: Option<&str>, pos_msg: &str, max: f64, max_msg: &str) -> Option<f64> {
    let v = v.filter(|x| !x.is_null())?;
    let n = crate::admin::merchant_orders::js_number(Some(v));
    if n.is_nan() {
        z.fatal("Invalid input: expected number, received NaN");
        return Some(n);
    }
    if !n.is_finite() {
        z.fatal(format!("Invalid input: expected number, received number"));
        return Some(n);
    }
    if let Some(m) = int_msg {
        if n.fract() != 0.0 {
            z.fatal(m);
            return Some(n);
        }
    }
    if n <= 0.0 {
        z.dirty(pos_msg);
    }
    if n > max {
        z.dirty(max_msg);
    }
    Some(n)
}

/// `z.enum([...]).default(d)` (`null` neprojde).
fn enum_default(z: &mut Z, v: Option<&Value>, options: &[&str], default: &str) -> String {
    match v {
        None => default.to_string(),
        Some(Value::String(s)) if options.contains(&s.as_str()) => s.clone(),
        _ => {
            let list = options.iter().map(|o| format!("\"{o}\"")).collect::<Vec<_>>().join("|");
            z.fatal(format!("Invalid option: expected one of {list}"));
            default.to_string()
        }
    }
}

/// `z.enum(["S","M","L","XL"]).optional().nullable().transform(v => v ?? null)`.
fn size_of(z: &mut Z, v: Option<&Value>) -> Value {
    match v {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(s)) if ["S", "M", "L", "XL"].contains(&s.as_str()) => json!(s),
        _ => {
            z.fatal("Invalid option: expected one of \"S\"|\"M\"|\"L\"|\"XL\"");
            Value::Null
        }
    }
}

/// `z.boolean().default(false)`.
fn boolean(z: &mut Z, v: Option<&Value>) -> bool {
    match v {
        None => false,
        Some(Value::Bool(b)) => *b,
        other => {
            expected(z, "boolean", other);
            false
        }
    }
}

fn num_json(n: f64) -> Value {
    crate::db::num_json(n)
}

/// Balíky (`ParcelSchema` / prvek `BlankLabelSchema.parcels`): velikost a váha (pořadí klíčů schématu).
fn parcels(z: &mut Z, v: Option<&Value>, weight_first: bool, max: usize, max_msg: &str) -> Vec<Value> {
    let Some(Value::Array(list)) = v else {
        expected(z, "array", v);
        return vec![];
    };
    let mut out = vec![];
    for p in list {
        let Value::Object(o) = p else {
            expected(z, "object", Some(p));
            continue;
        };
        let (size, weight) = if weight_first {
            let w = coerce_number(z, o.get("weight_kg"), None, VAHA, 50.0, VAHA);
            (size_of(z, o.get("size")), w)
        } else {
            let s = size_of(z, o.get("size"));
            (s, coerce_number(z, o.get("weight_kg"), None, VAHA, 50.0, VAHA))
        };
        let mut m = Obj::new();
        m.insert("size".into(), size);
        m.insert("weight_kg".into(), weight.map(num_json).unwrap_or(Value::Null));
        out.push(Value::Object(m));
    }
    // Délka pole se kontroluje i po chybě prvku (zod 4).
    if list.is_empty() {
        z.dirty("Too small: expected array to have >=1 items");
    }
    if list.len() > max {
        z.dirty(max_msg);
    }
    out
}

/// Výsledek ověření: data (`parsed.data`), nebo hláška pro 400.
pub type Parsed = Result<Obj, String>;

fn finish(z: Z, data: Obj) -> Parsed {
    if z.issues.is_empty() {
        return Ok(data);
    }
    let mut seen: Vec<String> = vec![];
    for m in z.issues {
        if !seen.contains(&m) {
            seen.push(m);
        }
    }
    Err(seen.join(" "))
}

/// `z.string().email()` (zod 4): `^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`.
pub fn zod_email(s: &str) -> bool {
    if s.starts_with('.') || s.contains("..") {
        return false;
    }
    let re = regex::Regex::new(r"^[A-Za-z0-9_'+\-\.]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$").expect("regex");
    re.is_match(s)
}

/// `ShippingLabelSchema.safeParse(body)`.
pub fn shipping_label(body: &Value) -> Parsed {
    let mut z = Z::default();
    let Value::Object(b) = body else {
        expected(&mut z, "object", Some(body));
        return finish(z, Obj::new());
    };
    let mut data = Obj::new();
    // request_key: z.string().trim().min(8).max(64)
    match b.get("request_key") {
        Some(Value::String(s)) => {
            let t = js_trim(s).to_string();
            if js_len(&t) < 8 {
                z.dirty("Too small: expected string to have >=8 characters");
            }
            if js_len(&t) > 64 {
                z.dirty("Too big: expected string to have <=64 characters");
            }
            data.insert("request_key".into(), json!(t));
        }
        other => expected(&mut z, "string", other),
    }
    // recipient
    let mut recipient = Obj::new();
    match b.get("recipient") {
        Some(Value::Object(r)) => {
            for (k, max) in [("name", 120), ("company", 120), ("street", 120), ("city", 80), ("postal_code", 12), ("phone", 30), ("email", 160)] {
                let t = text(&mut z, r.get(k), max);
                recipient.insert(k.into(), json!(t));
            }
            data.insert("recipient".into(), Value::Object(recipient.clone()));
        }
        other => expected(&mut z, "object", other),
    }
    let service = enum_default(&mut z, b.get("service"), &["DR", "NB"], "DR");
    data.insert("service".into(), json!(service));
    // point: optional nullable object
    match b.get("point") {
        None => {}
        Some(Value::Null) => {
            data.insert("point".into(), Value::Null);
        }
        Some(Value::Object(p)) => {
            let mut po = Obj::new();
            for (k, max) in [("zip", 12), ("name", 160), ("address", 240)] {
                let t = text(&mut z, p.get(k), max);
                po.insert(k.into(), json!(t));
            }
            data.insert("point".into(), Value::Object(po));
        }
        other => expected(&mut z, "object", other),
    }
    let fragile = boolean(&mut z, b.get("fragile"));
    data.insert("fragile".into(), json!(fragile));
    let declared = coerce_number(&mut z, b.get("declared_value"), None, CENA, 500_000.0, CENA);
    data.insert("declared_value".into(), declared.map(num_json).unwrap_or(Value::Null));
    let cod = coerce_number(&mut z, b.get("cod_amount"), Some(DOBIRKA), DOBIRKA, 100_000.0, DOBIRKA);
    data.insert("cod_amount".into(), cod.map(num_json).unwrap_or(Value::Null));
    let list = parcels(&mut z, b.get("parcels"), false, MAX_KUSU, &format!("Na jednu adresu jde nejvýš {MAX_KUSU} balíků."));
    data.insert("parcels".into(), Value::Array(list.clone()));

    if !z.aborted {
        // superRefine
        let r = |k: &str| recipient.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        if r("name").is_empty() && r("company").is_empty() {
            z.dirty("Vyplňte jméno příjemce nebo firmu.");
        }
        let cod_truthy = cod.is_some_and(|c| c != 0.0 && !c.is_nan());
        if service == "NB" {
            let zip = data.get("point").and_then(|p| p.get("zip")).and_then(Value::as_str).unwrap_or("");
            if zip.is_empty() {
                z.dirty("Vyberte výdejní místo Balíkovny.");
            }
            if list.len() > 1 {
                z.dirty("Do Balíkovny jde jen jeden balík — víc kusů pošta zahodí.");
            }
            if fragile {
                z.dirty("Křehké jde jen na adresu, do Balíkovny ho pošta nevezme.");
            }
            if cod_truthy {
                z.dirty("Dobírka jde jen při doručení na adresu.");
            }
        } else {
            if r("street").is_empty() || r("city").is_empty() {
                z.dirty("Vyplňte ulici a město příjemce.");
            }
            let psc: String = r("postal_code").chars().filter(|c| !c.is_whitespace()).collect();
            if !(psc.len() == 5 && psc.chars().all(|c| c.is_ascii_digit())) {
                z.dirty("PSČ musí mít pět číslic.");
            }
            if !r("street").is_empty() && !r("street").chars().any(|c| c.is_ascii_digit()) {
                z.dirty("V ulici chybí číslo domu — bez něj pošta zásilku nepřijme.");
            }
        }
        if service == "NB" && r("email").is_empty() {
            z.dirty("Balíkovna chce e-mail příjemce — pošle mu na něj avízo.");
        }
        if r("email").is_empty() && r("phone").is_empty() {
            z.dirty("Vyplňte telefon nebo e-mail příjemce — pošta mu pošle avízo.");
        }
        if !r("email").is_empty() && !zod_email(&r("email")) {
            z.dirty("Zkontrolujte prosím e-mail příjemce.");
        }
        let n = list.len();
        for (i, p) in list.iter().enumerate() {
            let kus = if n > 1 { format!("Balík {}: ", i + 1) } else { String::new() };
            let w = p.get("weight_kg").and_then(Value::as_f64).unwrap_or(0.0);
            if w == 0.0 || w.is_nan() {
                z.dirty(format!("{kus}doplňte váhu v kg."));
            }
            if p.get("size").is_none_or(Value::is_null) {
                z.dirty(format!("{kus}vyberte velikost."));
            }
        }
    }
    finish(z, data)
}

/// `BlankLabelSchema.safeParse(body)` (balík: nejdřív váha, pak velikost).
pub fn blank_label(body: &Value) -> Parsed {
    let mut z = Z::default();
    let Value::Object(b) = body else {
        expected(&mut z, "object", Some(body));
        return finish(z, Obj::new());
    };
    let mut data = Obj::new();
    let service = enum_default(&mut z, b.get("service"), &["DR", "NB"], "DR");
    data.insert("service".into(), json!(service));
    let list = parcels(&mut z, b.get("parcels"), true, MAX_PRAZDNYCH, &format!("Najednou jde vytvořit nejvýš {MAX_PRAZDNYCH} štítků."));
    data.insert("parcels".into(), Value::Array(list));
    let fragile = boolean(&mut z, b.get("fragile"));
    data.insert("fragile".into(), json!(fragile));
    finish(z, data)
}

/// `nazevPrazdneho(input)`.
pub fn nazev_prazdneho(data: &Obj) -> String {
    let n = data.get("parcels").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    let mut parts = vec!["Prazdny-stitek".to_string(), if data.get("service").and_then(Value::as_str) == Some("NB") { "Balikovna".into() } else { "Na-adresu".into() }];
    if n > 1 {
        parts.push(format!("{n}-ks"));
    }
    format!("{}.pdf", parts.join("-"))
}

/// `popisPrijemce(input)` — do seznamu.
pub fn popis_prijemce(data: &Obj) -> String {
    let r = |k: &str| data.get("recipient").and_then(|r| r.get(k)).and_then(Value::as_str).unwrap_or("").to_string();
    let kdo = [r("company"), r("name")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ");
    let kam = if data.get("service").and_then(Value::as_str) == Some("NB") {
        let name = data.get("point").and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or("");
        js_trim(&format!("Balíkovna {name}")).to_string()
    } else {
        r("city")
    };
    [kdo, kam].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
}

/// `pscSMezerou`.
pub fn psc_s_mezerou(psc: &str) -> String {
    let c: String = psc.chars().filter(|c| !c.is_whitespace()).collect();
    if c.len() == 5 && c.chars().all(|x| x.is_ascii_digit()) {
        format!("{} {}", &c[..3], &c[3..])
    } else {
        js_trim(psc).to_string()
    }
}

/// `castkaNaStitku`: `String(Math.round(x))` s mezerami po tisících.
pub fn castka_na_stitku(x: f64) -> String {
    let n = (x + 0.5).floor();
    let s = crate::body::js_string(&crate::db::num_json(n));
    let (sign, digits) = s.strip_prefix('-').map(|d| ("-", d)).unwrap_or(("", s.as_str()));
    if !digits.chars().all(|c| c.is_ascii_digit()) {
        return s.clone();
    }
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(' ');
        }
        out.push(c);
    }
    format!("{sign}{out}")
}

/// `popisDoruceni(input)` — kam zásilka jde, do e-mailu.
pub fn popis_doruceni(data: &Obj) -> String {
    if data.get("service").and_then(Value::as_str) == Some("NB") {
        let p = |k: &str| data.get("point").and_then(|p| p.get(k)).and_then(Value::as_str).unwrap_or("").to_string();
        return [js_trim(&format!("Balíkovna {}", p("name"))).to_string(), p("address")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ");
    }
    let r = |k: &str| data.get("recipient").and_then(|r| r.get(k)).and_then(Value::as_str).unwrap_or("").to_string();
    let mesto = [psc_s_mezerou(&r("postal_code")), r("city")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    [r("street"), mesto].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
}

/// `rozdelJmeno(cele)` — pošta chce jméno a příjmení zvlášť.
pub fn rozdel_jmeno(cele: &str) -> (String, String) {
    let slova: Vec<&str> = cele.split_whitespace().collect();
    if slova.len() < 2 {
        return (String::new(), slova.first().map(|s| s.to_string()).unwrap_or_default());
    }
    (slova[..slova.len() - 1].join(" "), slova[slova.len() - 1].to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok_body() -> Value {
        json!({ "request_key": "abcdefgh12", "recipient": { "name": "Jana Nová", "street": "Lipová 12", "city": "Opava", "postal_code": "746 01", "phone": "777123456" }, "parcels": [{ "size": "M", "weight_kg": "2.5" }] })
    }

    #[test]
    fn stitek_projde_a_uklidi() {
        let d = shipping_label(&ok_body()).expect("platné");
        assert_eq!(d["service"], "DR");
        assert_eq!(d["parcels"][0]["weight_kg"], json!(2.5));
        assert_eq!(d["recipient"]["company"], "");
        assert_eq!(d["cod_amount"], Value::Null);
        assert!(d.get("point").is_none());
    }

    #[test]
    fn chyby_v_poradi_zod() {
        let mut b = ok_body();
        b["parcels"] = json!([{ "size": null, "weight_kg": 0 }, { "size": "S", "weight_kg": 60 }]);
        b["recipient"]["postal_code"] = json!("12");
        let e = shipping_label(&b).unwrap_err();
        assert_eq!(e, "Váha balíku musí být mezi 0 a 50 kg. PSČ musí mít pět číslic. Balík 1: doplňte váhu v kg. Balík 1: vyberte velikost.");
        b["cod_amount"] = json!(12.5);
        assert_eq!(shipping_label(&b).unwrap_err(), "Dobírka musí být v celých korunách, nejvýš 100 000 Kč. Váha balíku musí být mezi 0 a 50 kg.");
    }

    #[test]
    fn email_a_castka() {
        assert!(zod_email("a+b@c.co.uk"));
        assert!(!zod_email("a..b@c.cz"));
        assert!(!zod_email("a@b"));
        assert_eq!(castka_na_stitku(1500.0), "1 500");
        assert_eq!(castka_na_stitku(100000.0), "100 000");
        assert_eq!(psc_s_mezerou("74601"), "746 01");
        assert_eq!(rozdel_jmeno("Jana  Marie Nová"), ("Jana Marie".to_string(), "Nová".to_string()));
    }
}

/// Tělo jako `express.json({ strict: true })`: prázdné = `{}`, objekt i pole projdou, cokoli
/// jiného (nečitelné JSON, holé číslo / text / `null`) odmítne parser těla Medusy — `None`.
pub fn body_json(bytes: &[u8]) -> Option<Value> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Some(json!({}));
    }
    match serde_json::from_slice::<Value>(bytes) {
        Ok(v @ (Value::Object(_) | Value::Array(_))) => Some(v),
        _ => None,
    }
}
