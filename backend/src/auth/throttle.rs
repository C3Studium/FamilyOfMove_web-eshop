//! Strop žádostí o obnovu hesla podle adresy (`backend/src/lib/reset-password-throttle.ts`):
//! 3 za 15 minut a 10 za den, klíčem je otisk adresy (SHA-256, 32 znaků), obě okna
//! se počítají vždy. Počítadla v paměti procesu (Medusa je drží v cache modulu —
//! místně také v paměti, takže sdílená mezi backendy nejsou).

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

const SHORT: (Duration, u32) = (Duration::from_secs(15 * 60), 3);
const DAILY: (Duration, u32) = (Duration::from_secs(24 * 60 * 60), 10);

pub const TOO_MANY: &str = "Příliš mnoho žádostí o obnovu hesla. Zkuste to prosím za chvíli.";

#[derive(Default)]
pub struct Throttle {
    counters: Mutex<HashMap<String, (u32, Instant)>>,
}

pub fn fingerprint(email: &str) -> String {
    let h = Sha256::digest(email.trim().to_lowercase().as_bytes());
    h.iter().map(|b| format!("{b:02x}")).collect::<String>()[..32].to_string()
}

impl Throttle {
    /// Započítá pokus; `false` = přes strop (odpovědět 429).
    pub async fn allow(&self, email: &str) -> bool {
        let id = fingerprint(email);
        let now = Instant::now();
        let mut map = self.counters.lock().await;
        if map.len() > 10_000 {
            map.retain(|_, (_, until)| *until > now);
        }
        let mut count = |key: String, (window, limit): (Duration, u32)| {
            let e = map.entry(key).or_insert((0, now + window));
            if e.1 <= now {
                *e = (0, now + window);
            }
            e.0 += 1;
            e.0 <= limit
        };
        let short = count(format!("pwreset:15m:{id}"), SHORT);
        let daily = count(format!("pwreset:24h:{id}"), DAILY);
        short && daily
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn three_per_window() {
        let t = Throttle::default();
        for _ in 0..3 {
            assert!(t.allow("A@b.cz ").await);
        }
        assert!(!t.allow("a@b.cz").await);
        assert!(t.allow("jiny@b.cz").await);
    }
}
