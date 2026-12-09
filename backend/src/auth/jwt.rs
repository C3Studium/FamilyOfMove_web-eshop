//! JWT jako `jsonwebtoken` v Meduse: HS256, hlavička `{"alg":"HS256","typ":"JWT"}`,
//! nároky v pořadí obsahu, pak `iat`, `exp` (a `jti`). Tokeny jsou tak zaměnitelné:
//! co podepíše Medusa, Rust ověří, a naopak (stejné `JWT_SECRET`).

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde_json::{Map, Value};
use sha2::{Sha256, Sha384, Sha512};

#[derive(Debug, PartialEq)]
pub enum JwtError {
    Malformed,
    Signature,
    Expired,
    NotActive,
}

const HEADER: &str = r#"{"alg":"HS256","typ":"JWT"}"#;

/// Podpis v konstantním čase pro danou hashovací funkci.
macro_rules! hmac_ok {
    ($d:ty, $secret:expr, $input:expr, $sig:expr) => {
        match Hmac::<$d>::new_from_slice($secret.as_bytes()) {
            Ok(mut mac) => {
                mac.update($input.as_bytes());
                mac.verify_slice($sig).is_ok()
            }
            Err(_) => false,
        }
    };
}

fn hs256(secret: &str, data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere klíč libovolné délky");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// Podepíše hotové nároky (nic nepřidává).
pub fn sign(claims: &Map<String, Value>, secret: &str) -> String {
    let head = URL_SAFE_NO_PAD.encode(HEADER);
    let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap_or_default());
    let input = format!("{head}.{body}");
    let sig = URL_SAFE_NO_PAD.encode(hs256(secret, input.as_bytes()));
    format!("{input}.{sig}")
}

/// `jwt.sign(payload, secret, { expiresIn, jwtid })`: doplní `iat`, `exp` a případně `jti`.
pub fn issue(mut claims: Map<String, Value>, secret: &str, expires_in: &str, jti: Option<&str>) -> String {
    let now = Utc::now().timestamp();
    claims.insert("iat".into(), Value::from(now));
    claims.insert("exp".into(), Value::from(now + expires_in_secs(expires_in)));
    if let Some(j) = jti {
        claims.insert("jti".into(), Value::from(j));
    }
    sign(&claims, secret)
}

/// Ověří podpis (HS256/384/512 jako `jsonwebtoken` s tajemstvím), `exp` a `nbf`.
pub fn verify(token: &str, secret: &str) -> Result<Map<String, Value>, JwtError> {
    verify_at(token, secret, Utc::now().timestamp())
}

pub(crate) fn verify_at(token: &str, secret: &str, now: i64) -> Result<Map<String, Value>, JwtError> {
    let mut parts = token.split('.');
    let (Some(h), Some(p), Some(s), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(JwtError::Malformed);
    };
    let header: Value = URL_SAFE_NO_PAD
        .decode(h)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or(JwtError::Malformed)?;
    let sig = URL_SAFE_NO_PAD.decode(s).map_err(|_| JwtError::Signature)?;
    let input = format!("{h}.{p}");
    let ok = match header.get("alg").and_then(Value::as_str) {
        Some("HS256") => hmac_ok!(Sha256, secret, input, &sig),
        Some("HS384") => hmac_ok!(Sha384, secret, input, &sig),
        Some("HS512") => hmac_ok!(Sha512, secret, input, &sig),
        _ => false,
    };
    if !ok {
        return Err(JwtError::Signature);
    }
    let claims: Map<String, Value> = URL_SAFE_NO_PAD
        .decode(p)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or(JwtError::Malformed)?;
    if let Some(nbf) = claims.get("nbf") {
        let nbf = nbf.as_f64().ok_or(JwtError::Malformed)?;
        if nbf > now as f64 {
            return Err(JwtError::NotActive);
        }
    }
    if let Some(exp) = claims.get("exp") {
        let exp = exp.as_f64().ok_or(JwtError::Malformed)?;
        if now as f64 >= exp {
            return Err(JwtError::Expired);
        }
    }
    Ok(claims)
}

/// `expiresIn` řetězcem jako balíček `ms` (`30d`, `1h`, `15 min`…). Holé číslo
/// v řetězci jsou milisekundy — přesně jako `jsonwebtoken` s řetězcem.
pub fn expires_in_secs(v: &str) -> i64 {
    parse_ms(v).map(|ms| (ms / 1000.0).floor() as i64).unwrap_or(0)
}

fn parse_ms(v: &str) -> Option<f64> {
    let v = v.trim();
    if v.is_empty() || v.len() > 100 {
        return None;
    }
    let split = v.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-')).unwrap_or(v.len());
    let n: f64 = v[..split].parse().ok()?;
    let unit = v[split..].trim().to_ascii_lowercase();
    let s = 1000.0;
    let mult = match unit.as_str() {
        "" | "ms" | "msec" | "msecs" | "millisecond" | "milliseconds" => 1.0,
        "s" | "sec" | "secs" | "second" | "seconds" => s,
        "m" | "min" | "mins" | "minute" | "minutes" => s * 60.0,
        "h" | "hr" | "hrs" | "hour" | "hours" => s * 3600.0,
        "d" | "day" | "days" => s * 86_400.0,
        "w" | "week" | "weeks" => s * 604_800.0,
        "y" | "yr" | "yrs" | "year" | "years" => s * 86_400.0 * 365.25,
        _ => return None,
    };
    Some(n * mult)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Token podepsaný knihovnou `jsonwebtoken@9.0.2` (ta, kterou podepisuje Medusa):
    /// `jwt.sign({actor_id:"cus_1",actor_type:"customer",iat:1796430878}, "tajne", {expiresIn:"30d"})`.
    const NODE_TOKEN: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJhY3Rvcl9pZCI6ImN1c18xIiwiYWN0b3JfdHlwZSI6ImN1c3RvbWVyIiwiaWF0IjoxNzk2NDMwODc4LCJleHAiOjE3OTkwMjI4Nzh9.y4kxZaVuJqLrJI8zz9-YY8xuRVlSslg9iEPihX2Nj_4";

    #[test]
    fn verifies_jsonwebtoken_output() {
        let c = verify_at(NODE_TOKEN, "tajne", 1_796_430_900).unwrap();
        assert_eq!(c["actor_id"], "cus_1");
        assert_eq!(c["exp"], 1_799_022_878);
        assert_eq!(verify_at(NODE_TOKEN, "jine", 1_796_430_900), Err(JwtError::Signature));
        assert_eq!(verify_at(NODE_TOKEN, "tajne", 1_799_022_878), Err(JwtError::Expired));
    }

    #[test]
    fn signs_byte_identical_to_jsonwebtoken() {
        let claims = json!({"actor_id":"cus_1","actor_type":"customer","iat":1796430878,"exp":1799022878});
        assert_eq!(sign(claims.as_object().unwrap(), "tajne"), NODE_TOKEN);
    }

    #[test]
    fn issue_adds_iat_exp_jti_in_order() {
        let mut c = Map::new();
        c.insert("entity_id".into(), json!("a@b.cz"));
        let t = issue(c, "s", "15m", Some("jti-1"));
        let v = verify(&t, "s").unwrap();
        let keys: Vec<&str> = v.keys().map(String::as_str).collect();
        assert_eq!(keys, ["entity_id", "iat", "exp", "jti"]);
        assert_eq!(v["exp"].as_i64().unwrap() - v["iat"].as_i64().unwrap(), 900);
    }

    #[test]
    fn ms_like_durations() {
        assert_eq!(expires_in_secs("30d"), 2_592_000);
        assert_eq!(expires_in_secs("900s"), 900);
        assert_eq!(expires_in_secs("1.5h"), 5400);
        assert_eq!(expires_in_secs("15 min"), 900);
        assert_eq!(expires_in_secs("3600"), 3); // řetězec bez jednotky = ms (jako jsonwebtoken)
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(verify("x.y", "s"), Err(JwtError::Malformed));
        assert_eq!(verify("garbage", "s"), Err(JwtError::Malformed));
    }
}
