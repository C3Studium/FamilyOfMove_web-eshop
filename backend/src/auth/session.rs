//! Session cookie `connect.sid` ve formátu express-session: hodnota
//! `s:<sid>.<podpis>` (podpis = base64 HMAC-SHA256 s `COOKIE_SECRET`, bez `=`),
//! v cookie zakódovaná jako `encodeURIComponent`.
//!
//! ## Proč vlastní úložiště
//!
//! Medusa drží session v Redisu, když má `REDIS_URL`, jinak v paměti svého procesu
//! (MemoryStore). Tenhle projekt `REDIS_URL` místně nemá, takže session Medusy
//! z Rustu vidět nejsou a naopak — podpis cookie sedí (stejné tajemství), ale
//! obsah leží v paměti druhého procesu. Rust proto drží vlastní session v paměti
//! se stejným tvarem cookie a stejnou životností (10 h). Cookie, kterou Rust nezná,
//! se v autentizaci nepovažuje za chybu: požadavek se přepošle Meduse (`context.rs`),
//! takže přihlášení přes session vydané Medusou funguje dál.
//! Storefront session nepoužívá — chodí s Bearer tokenem, a ten je zaměnitelný.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use base64::{
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
    Engine,
};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde_json::{Map, Value};
use sha2::Sha256;
use tokio::sync::RwLock;

use crate::ids::random_bytes;

pub const COOKIE_NAME: &str = "connect.sid";
/// `sessionOptions.ttl` Medusy — výchozí 10 hodin.
pub const TTL: Duration = Duration::from_secs(10 * 60 * 60);

/// `cookie-signature.sign`: `val + "." + base64(HMAC-SHA256(secret, val))` bez `=`.
pub fn sign(val: &str, secret: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere klíč libovolné délky");
    mac.update(val.as_bytes());
    format!("{val}.{}", STANDARD_NO_PAD.encode(mac.finalize().into_bytes()))
}

/// `cookie-signature.unsign`: vrátí původní hodnotu, když podpis sedí.
pub fn unsign(signed: &str, secret: &str) -> Option<String> {
    let dot = signed.rfind('.')?;
    let val = &signed[..dot];
    let expected = sign(val, secret);
    // Porovnání bez předčasného konce (podpisy mají stejnou délku jen když sedí formát).
    let (a, b) = (expected.as_bytes(), signed.as_bytes());
    if a.len() != b.len() {
        return None;
    }
    let diff = a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y));
    (diff == 0).then(|| val.to_string())
}

/// Hodnota cookie pro `Set-Cookie` (`s%3A<sid>.<podpis>`).
pub fn cookie_value(sid: &str, secret: &str) -> String {
    crate::email::encode_uri_component(&format!("s:{}", sign(sid, secret)))
}

/// Z hlavičky `Cookie` vytáhne `connect.sid` a ověří podpis → sid.
/// `Err(())` = cookie je, ale podpis nesedí (jiné tajemství / poškozená).
pub fn sid_from_cookie_header(header: &str, secret: &str) -> Option<Result<String, ()>> {
    let raw = header
        .split(';')
        .filter_map(|p| p.trim().split_once('='))
        .find(|(k, _)| *k == COOKIE_NAME)
        .map(|(_, v)| v.trim().trim_matches('"'))?;
    let decoded = percent_decode(raw);
    let Some(signed) = decoded.strip_prefix("s:") else { return Some(Err(())) };
    Some(unsign(signed, secret).ok_or(()))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Datum v hlavičce cookie (`Sat, 05 Dec 2026 10:34:38 GMT`).
pub fn http_date(t: DateTime<Utc>) -> String {
    t.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

/// `Set-Cookie` nové session — jako express-session s výchozím nastavením Medusy.
pub fn set_cookie(sid: &str, secret: &str, production: bool) -> String {
    let expires = Utc::now() + chrono::Duration::from_std(TTL).unwrap_or_default();
    let mut c = format!("{COOKIE_NAME}={}; Path=/; Expires={}; HttpOnly", cookie_value(sid, secret), http_date(expires));
    if production {
        c.push_str("; Secure; SameSite=Lax");
    }
    c
}

/// `res.clearCookie("connect.sid")`.
pub fn clear_cookie() -> String {
    format!("{COOKIE_NAME}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
}

/// `uid-safe(24)` — 32 znaků base64url.
pub fn new_sid() -> String {
    URL_SAFE_NO_PAD.encode(random_bytes::<24>())
}

struct Entry {
    auth_context: Map<String, Value>,
    /// Jako MemoryStore s `resave`: každé použití posune konec o TTL.
    expires: Instant,
}

/// Session v paměti procesu (sid → `auth_context`).
#[derive(Default)]
pub struct SessionStore {
    inner: RwLock<HashMap<String, Entry>>,
    /// Odhlášené session (do konce jejich životnosti) — ať se nepovažují za cizí (Medusy).
    ended: RwLock<HashMap<String, Instant>>,
}

/// Co Rust o session ví.
#[derive(Debug, PartialEq)]
pub enum Lookup {
    Active(Map<String, Value>),
    /// Rust ji vydal a už skončila (odhlášení / vypršení).
    Ended,
    /// Rust ji nikdy neviděl — nejspíš session Medusy.
    Unknown,
}

impl SessionStore {
    pub async fn create(&self, auth_context: Map<String, Value>) -> String {
        let sid = new_sid();
        let mut map = self.inner.write().await;
        let now = Instant::now();
        map.retain(|_, e| e.expires > now);
        map.insert(sid.clone(), Entry { auth_context, expires: now + TTL });
        sid
    }

    /// `auth_context` platné session (a prodloužení její životnosti).
    pub async fn lookup(&self, sid: &str) -> Lookup {
        let mut map = self.inner.write().await;
        let now = Instant::now();
        match map.get_mut(sid) {
            Some(e) if e.expires > now => {
                e.expires = now + TTL;
                Lookup::Active(e.auth_context.clone())
            }
            Some(_) => {
                map.remove(sid);
                self.end(sid).await;
                Lookup::Ended
            }
            None if self.ended.read().await.get(sid).is_some_and(|t| *t > now) => Lookup::Ended,
            None => Lookup::Unknown,
        }
    }

    async fn end(&self, sid: &str) {
        let now = Instant::now();
        let mut ended = self.ended.write().await;
        ended.retain(|_, t| *t > now);
        ended.insert(sid.to_string(), now + TTL);
    }

    pub async fn destroy(&self, sid: &str) {
        self.inner.write().await.remove(sid);
        self.end(sid).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Cookie z Medusy (express-session + cookie-signature) se stejným tajemstvím:
    /// `require("cookie-signature").sign("lAWyWuN4fNjLkUWS0L9LkWks0mtg1Q3m", "tajne")`.
    const NODE_SIGNED: &str = "lAWyWuN4fNjLkUWS0L9LkWks0mtg1Q3m.j02SyU5aDvrHlwYy5ydkq7CucqGTufxY5hZSBVPlHjM";

    #[test]
    fn signature_matches_cookie_signature() {
        assert_eq!(sign("lAWyWuN4fNjLkUWS0L9LkWks0mtg1Q3m", "tajne"), NODE_SIGNED);
        assert_eq!(unsign(NODE_SIGNED, "tajne").as_deref(), Some("lAWyWuN4fNjLkUWS0L9LkWks0mtg1Q3m"));
        assert_eq!(unsign(NODE_SIGNED, "jine"), None);
    }

    #[test]
    fn cookie_header_roundtrip() {
        let v = cookie_value("abc", "tajne");
        assert!(v.starts_with("s%3Aabc."));
        let header = format!("foo=1; {COOKIE_NAME}={v}; bar=2");
        assert_eq!(sid_from_cookie_header(&header, "tajne"), Some(Ok("abc".to_string())));
        assert_eq!(sid_from_cookie_header(&header, "jine"), Some(Err(())));
        assert_eq!(sid_from_cookie_header("foo=1", "tajne"), None);
    }

    #[tokio::test]
    async fn store_lifecycle() {
        let s = SessionStore::default();
        let mut ctx = Map::new();
        ctx.insert("actor_id".into(), Value::from("cus_1"));
        let sid = s.create(ctx).await;
        let Lookup::Active(ctx) = s.lookup(&sid).await else { panic!("session chybí") };
        assert_eq!(ctx["actor_id"], "cus_1");
        s.destroy(&sid).await;
        assert_eq!(s.lookup(&sid).await, Lookup::Ended);
        assert_eq!(s.lookup("cizi").await, Lookup::Unknown);
    }
}
