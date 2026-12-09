//! Identifikátory jako Medusa: `generateEntityId(prefix)` = `<prefix>_<ULID>`
//! (např. `cus_01M91SZP0B6N6QD2WG0R1WGV1P`), `provider_identity` má holý ULID.
//! Náhoda z operačního systému (`getrandom`).

use chrono::Utc;

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Náhodné bajty z OS. Bez nich nejde bezpečně dál — panika je tu správně.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::getrandom(&mut b).expect("OS nevydal náhodná čísla");
    b
}

/// ULID: 48 bitů času v ms + 80 bitů náhody, Crockford base32 (26 znaků).
pub fn ulid() -> String {
    ulid_at(Utc::now().timestamp_millis() as u64, random_bytes::<10>())
}

fn ulid_at(ms: u64, rnd: [u8; 10]) -> String {
    let mut v: u128 = (ms as u128 & 0xFFFF_FFFF_FFFF) << 80;
    for (i, b) in rnd.iter().enumerate() {
        v |= (*b as u128) << (8 * (9 - i));
    }
    (0..26).map(|i| CROCKFORD[((v >> (5 * (25 - i))) & 0x1F) as usize] as char).collect()
}

/// `cus_…`, `cuaddr_…`, `authid_…`, `authprt_…`.
pub fn entity_id(prefix: &str) -> String {
    format!("{prefix}_{}", ulid())
}

/// UUID v4 (malými písmeny) — ověřovací token e-mailu jako `uuid.v4()` ve storefrontu.
pub fn uuid_v4() -> String {
    let mut b = random_bytes::<16>();
    b[6] = (b[6] & 0x0F) | 0x40;
    b[8] = (b[8] & 0x3F) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ulid_time_prefix_matches_medusa_rows() {
        // authid_01M91SZNPTPTZC4VMEKR3EBM8K vznikl 2026-12-05T00:34:38.426Z
        let ms = chrono::DateTime::parse_from_rfc3339("2026-12-05T00:34:38.426Z").unwrap().timestamp_millis() as u64;
        assert_eq!(&ulid_at(ms, [0; 10])[..10], "01M91SZNPT");
        assert_eq!(ulid().len(), 26);
        assert!(entity_id("cus").starts_with("cus_"));
    }

    #[test]
    fn uuid_shape() {
        let u = uuid_v4();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
    }
}
