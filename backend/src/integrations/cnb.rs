//! Kurzovní lístek ČNB — přepis `backend/src/lib/cnb-rates.ts`.
//!
//! Formát (`denni_kurz.txt`):
//! ```text
//! 04.12.2026 #235
//! země|měna|množství|kód|kurz
//! EMU|euro|1|EUR|24,285
//! Maďarsko|forint|100|HUF|6,123
//! ```
//! Bez opakování (jako TS); job kurzů běží jednou denně a zkusí to zítra.

use std::{collections::BTreeMap, time::Duration};

use crate::jobs::cas::decimal_digits;

pub const RATES_URL: &str =
    "https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt";

#[derive(Clone, Debug)]
pub struct Config {
    pub url: String,
}

impl Default for Config {
    fn default() -> Self {
        Self { url: RATES_URL.into() }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rate {
    pub code: String,
    pub amount: f64,
    pub rate: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Sheet {
    pub date: String,
    pub rates: BTreeMap<String, Rate>,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct CnbError(pub String);

/// `Number(...)` z JS pro čísla z lístku (prázdné = 0, nesmysl = NaN).
fn js_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        0.0
    } else {
        t.parse::<f64>().unwrap_or(f64::NAN)
    }
}

pub fn parse(raw: &str) -> Result<Sheet, CnbError> {
    let lines: Vec<&str> = raw.split('\n').map(|l| l.trim_end_matches('\r').trim()).filter(|l| !l.is_empty()).collect();
    if lines.len() < 3 {
        return Err(CnbError("ČNB: kurzovní lístek má nečekaný formát.".into()));
    }
    let date = lines[0].split('#').next().unwrap_or("").trim().to_string();
    let mut rates = BTreeMap::new();
    for line in &lines[2..] {
        let cols: Vec<&str> = line.split('|').collect();
        if cols.len() != 5 {
            continue;
        }
        let amount = js_number(cols[2]);
        let code = cols[3].trim().to_uppercase();
        let rate = js_number(&cols[4].replacen(',', ".", 1));
        if code.is_empty() || !amount.is_finite() || amount <= 0.0 || !rate.is_finite() || rate <= 0.0 {
            continue;
        }
        rates.insert(code.clone(), Rate { code, amount, rate });
    }
    if rates.is_empty() {
        return Err(CnbError("ČNB: kurzovní lístek neobsahuje žádné kurzy.".into()));
    }
    Ok(Sheet { date, rates })
}

pub async fn fetch(http: &reqwest::Client, cfg: &Config, timeout: Duration) -> Result<Sheet, CnbError> {
    let res = http
        .get(&cfg.url)
        .header("Accept", "text/plain")
        .timeout(timeout)
        .send()
        .await
        .map_err(|_| CnbError("ČNB: kurzovní lístek se nepodařilo stáhnout.".into()))?;
    if !res.status().is_success() {
        return Err(CnbError(format!("ČNB: kurzovní lístek se nepodařilo stáhnout (HTTP {}).", res.status().as_u16())));
    }
    let text = res.text().await.map_err(|_| CnbError("ČNB: kurzovní lístek se nepodařilo stáhnout.".into()))?;
    parse(&text)
}

/// `Math.round` z JS (polovina nahoru i u záporných).
fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

/// `convertFromCzk(amountCzk, rate, {markupPercent, decimalDigits})`.
pub fn convert_from_czk(amount_czk: f64, rate: &Rate, markup_percent: f64, digits: Option<u32>) -> f64 {
    let markup = 1.0 + markup_percent / 100.0;
    let digits = digits.unwrap_or_else(|| decimal_digits(&rate.code));
    let raw = (amount_czk / (rate.rate / rate.amount)) * markup;
    let factor = 10f64.powi(digits as i32);
    js_round(raw * factor) / factor
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::mock::{MockServer, Reply};

    const SHEET: &str = "04.12.2026 #235\nzemě|měna|množství|kód|kurz\r\nEMU|euro|1|EUR|24,285\nMaďarsko|forint|100|HUF|6,123\nrozbitý|řádek\nPolsko|zlotý|1|PLN|5,712\n";

    #[test]
    fn parses_sheet() {
        let s = parse(SHEET).unwrap();
        assert_eq!(s.date, "04.12.2026");
        assert_eq!(s.rates["EUR"], Rate { code: "EUR".into(), amount: 1.0, rate: 24.285 });
        assert_eq!(s.rates["HUF"].amount, 100.0);
        assert_eq!(s.rates.len(), 3);
        assert!(parse("a\nb").is_err());
        assert_eq!(parse("x\ny\nnic|tu|neni|kurz|x\n").unwrap_err().0, "ČNB: kurzovní lístek neobsahuje žádné kurzy.");
    }

    #[test]
    fn converts_like_ts() {
        let s = parse(SHEET).unwrap();
        // 1290 Kč / 24.285 = 53.119…; s 2 % přirážkou 54.18
        assert_eq!(convert_from_czk(1290.0, &s.rates["EUR"], 0.0, None), 53.12);
        assert_eq!(convert_from_czk(1290.0, &s.rates["EUR"], 2.0, None), 54.18);
        assert_eq!(convert_from_czk(1290.0, &s.rates["HUF"], 0.0, None), 21068.0);
    }

    #[tokio::test]
    async fn fetch_from_mock() {
        let mock = MockServer::start(vec![Reply::text("GET /denni_kurz.txt", 200, SHEET)]).await;
        let http = reqwest::Client::new();
        let cfg = Config { url: format!("{}/denni_kurz.txt", mock.url) };
        let s = fetch(&http, &cfg, Duration::from_secs(2)).await.unwrap();
        assert_eq!(s.rates["PLN"].rate, 5.712);
        assert_eq!(mock.calls()[0].header("accept").as_deref(), Some("text/plain"));
        let bad = Config { url: format!("{}/jinde", mock.url) };
        assert_eq!(fetch(&http, &bad, Duration::from_secs(2)).await.unwrap_err().0, "ČNB: kurzovní lístek se nepodařilo stáhnout (HTTP 404).");
    }
}
