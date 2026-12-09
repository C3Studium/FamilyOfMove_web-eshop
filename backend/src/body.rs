//! Tělo požadavku a jeho kontrola jako `validateAndTransformBody` v Meduse (zod, `strict`):
//! neznámý klíč → `Invalid request: Unrecognized fields: 'a, b'`, špatný typ →
//! `Expected type: 'string' for field 'x', got: '5'`, chybějící → `Field 'x' is required`.

use axum::{body::Bytes, http::StatusCode};
use serde_json::{json, Map, Value};

use crate::error::{ApiError, ApiResult};

#[derive(Clone, Copy, Debug)]
pub enum Kind {
    /// `z.string()`
    Str,
    /// `z.string().nullish()`
    NullishStr,
    /// `z.string().email().nullish()`
    NullishEmail,
    /// `z.boolean().optional()`
    OptBool,
    /// `z.record(z.string(), z.unknown()).nullish()` / `.optional()`
    NullishRecord,
}

/// JSON tělo; prázdné = `{}` (express.json bez těla). Neplatný JSON → 400 jako body-parser.
pub fn parse(bytes: &Bytes) -> ApiResult<Value> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(Value::Object(Map::new()));
    }
    serde_json::from_slice(bytes).map_err(|e| {
        ApiError::Json(StatusCode::BAD_REQUEST, json!({ "message": format!("Invalid JSON: {e}"), "type": "invalid_data" }))
    })
}

/// Hodnota tak, jak ji vypíše šablonový řetězec v JavaScriptu.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// Tvar e-mailu jako `z.string().email()` (zod 4).
pub fn is_email(s: &str) -> bool {
    use std::sync::OnceLock;
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"^[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$").expect("regex")
    });
    !s.starts_with('.') && !s.contains("..") && re.is_match(s)
}

/// Zkontroluje objekt podle schématu; vrátí jen známé klíče (i s `null`).
pub fn validate(body: &Value, spec: &[(&str, Kind)]) -> ApiResult<Map<String, Value>> {
    let Value::Object(obj) = body else {
        return Err(ApiError::Invalid(format!(
            "Invalid request: Expected type: 'object' for field '', got: '{}'",
            js_string(body)
        )));
    };
    let mut issues: Vec<String> = Vec::new();
    let expected = |field: &str, ty: &str, v: &Value| format!("Expected type: '{ty}' for field '{field}', got: '{}'", js_string(v));
    for (field, kind) in spec {
        let v = obj.get(*field);
        let issue = match (kind, v) {
            (Kind::Str, None) => Some(format!("Field '{field}' is required")),
            (Kind::Str, Some(Value::String(_))) => None,
            (Kind::Str, Some(v)) => Some(expected(field, "string", v)),
            (_, None) | (Kind::NullishStr | Kind::NullishEmail | Kind::NullishRecord, Some(Value::Null)) => None,
            (Kind::NullishStr, Some(Value::String(_))) => None,
            (Kind::NullishEmail, Some(Value::String(s))) => (!is_email(s)).then(|| "Invalid email address".to_string()),
            (Kind::NullishStr | Kind::NullishEmail, Some(v)) => Some(expected(field, "string", v)),
            (Kind::OptBool, Some(Value::Bool(_))) => None,
            (Kind::OptBool, Some(v)) => Some(expected(field, "boolean", v)),
            (Kind::NullishRecord, Some(Value::Object(_))) => None,
            (Kind::NullishRecord, Some(v)) => Some(expected(field, "record", v)),
        };
        issues.extend(issue);
    }
    let unknown: Vec<&str> = obj.keys().filter(|k| !spec.iter().any(|(f, _)| f == k)).map(String::as_str).collect();
    if !unknown.is_empty() {
        issues.push(format!("Unrecognized fields: '{}'", unknown.join(", ")));
    }
    if !issues.is_empty() {
        issues.truncate(3);
        return Err(ApiError::Invalid(format!("Invalid request: {}", issues.join("; "))));
    }
    Ok(spec.iter().filter_map(|(f, _)| obj.get(*f).map(|v| (f.to_string(), v.clone()))).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADDR: &[(&str, Kind)] = &[("first_name", Kind::NullishStr), ("is_default_shipping", Kind::OptBool)];

    #[test]
    fn messages_like_medusa() {
        let e = validate(&json!({"first_name": "A", "bogus": 1}), ADDR).unwrap_err();
        assert_eq!(e.to_string(), "Invalid request: Unrecognized fields: 'bogus'");
        let e = validate(&json!({"first_name": 5}), ADDR).unwrap_err();
        assert_eq!(e.to_string(), "Invalid request: Expected type: 'string' for field 'first_name', got: '5'");
        let e = validate(&json!({}), &[("identifier", Kind::Str)]).unwrap_err();
        assert_eq!(e.to_string(), "Invalid request: Field 'identifier' is required");
        let e = validate(&json!({"email": "bad"}), &[("email", Kind::NullishEmail)]).unwrap_err();
        assert_eq!(e.to_string(), "Invalid request: Invalid email address");
    }

    #[test]
    fn keeps_nulls_and_known_keys() {
        let m = validate(&json!({"first_name": null}), ADDR).unwrap();
        assert_eq!(m.get("first_name"), Some(&Value::Null));
        assert!(m.get("is_default_shipping").is_none());
    }

    #[test]
    fn emails() {
        assert!(is_email("rs-test+1796430878338@localhost.test"));
        assert!(!is_email("a..b@c.cz"));
        assert!(!is_email(".a@c.cz"));
        assert!(!is_email("a@c"));
    }
}
