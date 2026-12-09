//! Hesla ve formátu `scrypt-kdf` (balíček, který používá emailpass provider Medusy):
//! base64 z 96 bajtů
//!
//! ```text
//!  0..6   "scrypt"            16..48  sůl (32 B)
//!  6      verze 0             48..64  SHA-256(bajty 0..48)[..16]
//!  7      logN                64..96  HMAC-SHA256(klíč = scrypt(heslo, sůl, 64 B)[32..64], bajty 0..64)
//!  8..16  r, p (u32 BE)
//! ```
//!
//! Medusa hashuje s `{ logN: 15, r: 8, p: 1 }`; hash z Rustu ověří Medusa a naopak.

use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::ids::random_bytes;

pub const LOG_N: u8 = 15;
pub const R: u32 = 8;
pub const P: u32 = 1;

fn derive(password: &str, salt: &[u8], log_n: u8, r: u32, p: u32) -> Option<[u8; 64]> {
    let params = scrypt::Params::new(log_n, r, p, 64).ok()?;
    let mut out = [0u8; 64];
    scrypt::scrypt(password.as_bytes(), salt, &params, &mut out).ok()?;
    Some(out)
}

fn hmac_of(key: &[u8], data: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC bere klíč libovolné délky");
    mac.update(data);
    mac
}

/// `scrypt.kdf(password, {logN, r, p}).toString("base64")`.
pub fn hash_with(password: &str, log_n: u8, r: u32, p: u32) -> String {
    let mut buf = [0u8; 96];
    buf[0..6].copy_from_slice(b"scrypt");
    buf[7] = log_n;
    buf[8..12].copy_from_slice(&r.to_be_bytes());
    buf[12..16].copy_from_slice(&p.to_be_bytes());
    buf[16..48].copy_from_slice(&random_bytes::<32>());
    let checksum = Sha256::digest(&buf[0..48]);
    buf[48..64].copy_from_slice(&checksum[..16]);
    let key = derive(password, &buf[16..48], log_n, r, p).expect("platné parametry scrypt");
    let tag = hmac_of(&key[32..], &buf[0..64]).finalize().into_bytes();
    buf[64..96].copy_from_slice(&tag);
    STANDARD.encode(buf)
}

/// Hash s parametry Medusy. Trvá desítky až stovky ms — volat přes `spawn_blocking`.
pub fn hash(password: &str) -> String {
    hash_with(password, LOG_N, R, P)
}

/// `scrypt.verify(Buffer.from(hash, "base64"), password)`.
pub fn verify(stored_b64: &str, password: &str) -> bool {
    let Ok(buf) = STANDARD.decode(stored_b64.trim()) else { return false };
    if buf.len() != 96 || &buf[0..6] != b"scrypt" {
        return false;
    }
    let checksum = Sha256::digest(&buf[0..48]);
    if checksum[..16] != buf[48..64] {
        return false;
    }
    let log_n = buf[7];
    let r = u32::from_be_bytes(buf[8..12].try_into().unwrap_or_default());
    let p = u32::from_be_bytes(buf[12..16].try_into().unwrap_or_default());
    if !(1..=30).contains(&log_n) || r == 0 || p == 0 {
        return false;
    }
    let Some(key) = derive(password, &buf[16..48], log_n, r, p) else { return false };
    hmac_of(&key[32..], &buf[0..64]).verify_slice(&buf[64..96]).is_ok()
}

/// Ověření mimo běhové vlákno (scrypt je záměrně drahý).
pub async fn verify_async(stored_b64: String, password: String) -> bool {
    tokio::task::spawn_blocking(move || verify(&stored_b64, &password)).await.unwrap_or(false)
}

pub async fn hash_async(password: String) -> String {
    tokio::task::spawn_blocking(move || hash(&password))
        .await
        .expect("hashování hesla spadlo")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Skutečný hash z místní databáze — vytvořila ho Medusa (`provider_identity`
    /// místního správce `admin@localhost.test`, heslo `local-admin-123`).
    const MEDUSA_HASH: &str = "c2NyeXB0AA8AAAAIAAAAAX324IHz7epyfaGqn5FlR1lUSlMzse491PfA7DKxvjTHH6AH8WPgyrXlUQb6VI4pN44/We9zTV5Wzs9dGkAgKKkDUyWwlPnWeQWOcsVFcBtO";

    #[test]
    fn verifies_hash_made_by_medusa() {
        assert!(verify(MEDUSA_HASH, "local-admin-123"));
        assert!(!verify(MEDUSA_HASH, "local-admin-124"));
        assert!(!verify("nesmysl", "local-admin-123"));
    }

    #[test]
    fn roundtrip_and_header() {
        // Malé logN, ať test netrvá; formát je stejný.
        let h = hash_with("heslo", 4, 8, 1);
        let raw = STANDARD.decode(&h).unwrap();
        assert_eq!(raw.len(), 96);
        assert_eq!(&raw[0..8], b"scrypt\x00\x04");
        assert!(verify(&h, "heslo"));
        assert!(!verify(&h, "Heslo"));
    }
}
