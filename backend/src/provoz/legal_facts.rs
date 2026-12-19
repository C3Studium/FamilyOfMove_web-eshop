//! Právní údaje do patičky e-mailů — `resolveLegalFacts` z
//! `backend/src/lib/legal-facts.ts`: výchozí hodnoty z kódu, přes ně uložené
//! `merchant_settings.legal_facts` (prázdné/`null` = výslovně nevyplněno).
//! Pořadí klíčů jako `LEGAL_FACT_DEFAULTS` (tak je pošle i Node). Výchozí hodnoty
//! se tu nepíšou — jsou ve snímku z TS (`store::texty::vychozi`, `assets/pravni-udaje.json`).

use regex::Regex;
use serde_json::{Map, Value};

/// `ocistiFakt`: u platnosti poukazu utne „od nákupu“ na konci.
fn ocisti(key: &str, value: &str) -> String {
    if key == "voucher.validity" {
        let re = Regex::new(r"(?i)\s*,?\s*od\s+(?:data\s+)?(?:nákupu|zakoupení|koupě)\s*$").expect("regex");
        re.replace(value, "").trim().to_string()
    } else {
        value.to_string()
    }
}

/// `resolveLegalFacts(stored)` (po `pickStoredLegalFacts` při čtení nastavení).
pub fn resolve(stored: Option<&Value>) -> Value {
    let mut out = Map::new();
    let vychozi = crate::store::texty::vychozi();
    for (k, v) in &vychozi.legal_facts {
        out.insert(k.clone(), v.clone().map(Value::String).unwrap_or(Value::Null));
    }
    if let Some(Value::Object(src)) = stored {
        for (k, _) in &vychozi.legal_facts {
            // Čtení nastavení nechá jen textové hodnoty (pickStoredLegalFacts).
            if let Some(Value::String(s)) = src.get(k) {
                let picked = ocisti(k, s);
                let v = ocisti(k, picked.trim());
                out.insert(k.clone(), if v.is_empty() { Value::Null } else { Value::String(v) });
            }
        }
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stored_over_defaults() {
        let v = resolve(Some(&json!({"seller.name": "  Lucie  ", "bank.account": "123/0100", "seller.ico": "", "voucher.validity": "12 měsíců od nákupu", "x": "y"})));
        assert_eq!(v["seller.name"], "Lucie");
        assert_eq!(v["bank.account"], "123/0100");
        assert_eq!(v["seller.ico"], Value::Null);
        assert_eq!(v["voucher.validity"], "12 měsíců");
        assert!(v.get("x").is_none());
        assert_eq!(v.as_object().unwrap().len(), 20);
        assert_eq!(resolve(None)["seller.email"], "eshop@familyofmove.cz");
    }
}
