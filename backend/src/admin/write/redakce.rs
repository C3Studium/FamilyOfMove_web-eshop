//! Přečištění těla požadavku pro provozní deník — `lib/provozni-hlidka/redakce.ts`.
//!
//! Tajemství se nahradí `[skryto]` podle názvu pole i podle tvaru hodnoty (JWT, klíče,
//! čísla karet); dlouhé texty, hluboké zanoření, dlouhá pole a objekty s mnoha klíči se
//! zkrátí. Délky jako v JS (`String#length` = UTF-16 jednotky).

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

const SKRYTO: &str = "[skryto]";
const STROP_TEXTU: usize = 500;
const STROP_TELA: usize = 4000;
const STROP_HLOUBKY: usize = 6;
const STROP_POLE: usize = 20;
const STROP_KLICU: usize = 50;

fn citlivy_nazev() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"(?i)(pass|pwd|heslo|token|secret|tajemstvi|authorization|auth|api[-_]?key|apikey|cvv|cvc|card|pan|iban|signature|podpis|jwt|cookie|session|otp|verifier|credential|private)").unwrap()
    })
}

fn citlive_tvary() -> &'static [Regex; 3] {
    static R: OnceLock<[Regex; 3]> = OnceLock::new();
    R.get_or_init(|| {
        [
            Regex::new(r"^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$").unwrap(),
            Regex::new(r"(?i)^(sk|pk|rk|re|whsec|Bearer)[-_ ]").unwrap(),
            Regex::new(r"^(?:\d[ -]?){13,19}$").unwrap(),
        ]
    })
}

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS `trim()` — bílé znaky na obou koncích.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn je_citliva(h: &str) -> bool {
    let t = js_trim(h);
    citlive_tvary().iter().any(|r| r.is_match(t))
}

fn zkrat(h: &str) -> String {
    let n = js_len(h);
    if n <= STROP_TEXTU {
        return h.to_string();
    }
    let units: Vec<u16> = h.encode_utf16().take(STROP_TEXTU).collect();
    format!("{}… ({n} znaků)", String::from_utf16_lossy(&units))
}

/// `bezCitlivych`.
pub fn bez_citlivych(v: &Value, hloubka: usize) -> Value {
    match v {
        Value::Null => Value::Null,
        Value::String(s) => Value::String(if je_citliva(s) { SKRYTO.into() } else { zkrat(s) }),
        Value::Number(_) | Value::Bool(_) => v.clone(),
        _ if hloubka >= STROP_HLOUBKY => Value::String("[hlouběji se nerozbaluje]".into()),
        Value::Array(a) => {
            let mut out: Vec<Value> = a.iter().take(STROP_POLE).map(|x| bez_citlivych(x, hloubka + 1)).collect();
            if a.len() > STROP_POLE {
                out.push(Value::String(format!("…a dalších {}", a.len() - STROP_POLE)));
            }
            Value::Array(out)
        }
        Value::Object(m) => {
            let mut out = Map::new();
            for (k, x) in m.iter().take(STROP_KLICU) {
                out.insert(k.clone(), if citlivy_nazev().is_match(k) { Value::String(SKRYTO.into()) } else { bez_citlivych(x, hloubka + 1) });
            }
            if m.len() > STROP_KLICU {
                out.insert("…".into(), Value::String(format!("a dalších {} polí", m.len() - STROP_KLICU)));
            }
            Value::Object(out)
        }
    }
}

/// `teloProDenik` — `None` = žádné tělo (prázdný objekt nebo nic).
pub fn telo_pro_denik(v: &Value) -> Option<Value> {
    match v {
        Value::Null => return None,
        Value::Object(m) if m.is_empty() => return None,
        // `Object.keys([]).length` = 0 — prázdné pole je v Meduse taky „bez těla“.
        Value::Array(a) if a.is_empty() => return None,
        _ => {}
    }
    let c = bez_citlivych(v, 0);
    let jako = c.to_string();
    let n = js_len(&jako);
    if n > STROP_TELA {
        return Some(Value::String(format!("[tělo je dlouhé {n} znaků, neukládá se]")));
    }
    Some(c)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn skryje_podle_nazvu_i_tvaru() {
        let v = json!({ "password": "x", "title": "Hrnek", "x": "sk_live_123", "card_no": "1", "id": "pcat_01" });
        let r = telo_pro_denik(&v).unwrap();
        assert_eq!(r["password"], "[skryto]");
        assert_eq!(r["title"], "Hrnek");
        assert_eq!(r["x"], "[skryto]");
        assert_eq!(r["card_no"], "[skryto]");
        assert_eq!(r["id"], "pcat_01");
        assert_eq!(telo_pro_denik(&json!({})), None);
        assert_eq!(telo_pro_denik(&json!([])), None);
        assert_eq!(telo_pro_denik(&json!(["a"])), Some(json!(["a"])));
    }
}
