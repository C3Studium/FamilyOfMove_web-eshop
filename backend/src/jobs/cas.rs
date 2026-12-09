//! Čas a české formáty tak, jak je dávají joby v Node (ICU, `cs-CZ`).
//!
//! - Pražský čas: SEČ/SELČ podle pravidla EU (poslední neděle v březnu a v říjnu
//!   v 1:00 UTC) — stejně jako `store::catalog::prague_day`.
//! - „Místní čas procesu“ (`new Date(y, m, d)`, `toLocaleDateString("cs-CZ")` bez
//!   `timeZone`) je na Railway UTC. Rust proto bere UTC; srovnávací běh Medusy se
//!   pouští s `TZ=UTC`.
//! - Částky: `Intl.NumberFormat("cs-CZ", {style: "currency"})` — tisíce a před
//!   měnou nezlomitelná mezera (U+00A0), desetinná čárka.

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, TimeZone, Timelike, Utc, Weekday};

fn last_sunday_1utc(y: i32, m: u32) -> DateTime<Utc> {
    let first_next = if m == 12 { NaiveDate::from_ymd_opt(y + 1, 1, 1) } else { NaiveDate::from_ymd_opt(y, m + 1, 1) };
    let mut d = first_next.unwrap_or_default() - Duration::days(1);
    while d.weekday() != Weekday::Sun {
        d -= Duration::days(1);
    }
    Utc.from_utc_datetime(&d.and_hms_opt(1, 0, 0).unwrap_or_default())
}

/// Posun Prahy proti UTC v hodinách (1 nebo 2).
pub fn prague_offset_hours(t: DateTime<Utc>) -> i64 {
    let y = t.year();
    if t >= last_sunday_1utc(y, 3) && t < last_sunday_1utc(y, 10) {
        2
    } else {
        1
    }
}

/// Pražský místní čas.
pub fn prague(t: DateTime<Utc>) -> NaiveDateTime {
    (t + Duration::hours(prague_offset_hours(t))).naive_utc()
}

/// `denPrahy`: `toLocaleDateString("sv-SE", {timeZone: "Europe/Prague"})` → `2026-12-05`.
pub fn prague_day(t: DateTime<Utc>) -> String {
    prague(t).format("%Y-%m-%d").to_string()
}

/// Pražská půlnoc dne, ve kterém je `t`, jako okamžik v UTC.
#[allow(dead_code)] // „kolik dnes“ v deníku (pocetDnes) — pro hlídku
pub fn prague_midnight(t: DateTime<Utc>) -> DateTime<Utc> {
    let day = prague(t).date();
    let naive = day.and_hms_opt(0, 0, 0).unwrap_or_default();
    // Půlnoc nikdy nepadá do přechodu (ten je v 2:00/3:00 místního času).
    let guess = Utc.from_utc_datetime(&naive) - Duration::hours(1);
    let off = prague_offset_hours(guess);
    Utc.from_utc_datetime(&naive) - Duration::hours(off)
}

/// `d. m. yyyy` (cs-CZ, numeric).
pub fn cs_date(t: NaiveDateTime) -> String {
    format!("{}. {}. {}", t.day(), t.month(), t.year())
}

/// `HH:MM` (cs-CZ, `hour: "2-digit", minute: "2-digit"`).
pub fn cs_time(t: NaiveDateTime) -> String {
    format!("{:02}:{:02}", t.hour(), t.minute())
}

/// `toLocaleString("cs-CZ", {timeZone: "Europe/Prague", day/month/year numeric, hour/minute 2-digit})`.
pub fn cs_prague_datetime(t: DateTime<Utc>) -> String {
    let p = prague(t);
    format!("{} {}", cs_date(p), cs_time(p))
}

/// Datum „místního času procesu“ (UTC) — `date.toLocaleDateString("cs-CZ")`.
pub fn cs_date_utc(t: DateTime<Utc>) -> String {
    cs_date(t.naive_utc())
}

/// `new Date(y, m, d)` z „dneška“ procesu: půlnoc UTC.
pub fn utc_midnight(t: DateTime<Utc>) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(t.year(), t.month(), t.day(), 0, 0, 0).single().unwrap_or(t)
}

/// Desetinné místo měny jako `defaultCurrencies` Medusy (jen to, co obchod potřebuje).
pub fn decimal_digits(code: &str) -> u32 {
    match code.to_ascii_uppercase().as_str() {
        "AFN" | "ALL" | "AMD" | "BIF" | "CLP" | "COP" | "CRC" | "DJF" | "GNF" | "HUF" | "IDR" | "IQD" | "IRR" | "IRT"
        | "ISK" | "JPY" | "KMF" | "KRW" | "LBP" | "MGA" | "MMK" | "MNT" | "MUR" | "PKR" | "PYG" | "RSD" | "RWF" | "SOS"
        | "SYP" | "TZS" | "UGX" | "UZS" | "VND" | "XAF" | "XOF" | "XPF" | "YER" | "ZMK" | "ZWL" => 0,
        "BHD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => 3,
        _ => 2,
    }
}

/// Symbol měny pro `cs-CZ` (`currencyDisplay: "symbol"`).
fn cs_symbol(code: &str) -> String {
    match code {
        "CZK" => "Kč".into(),
        "EUR" => "€".into(),
        "USD" => "US$".into(),
        "GBP" => "£".into(),
        "PLN" => "PLN".into(),
        other => other.into(),
    }
}

/// Seskupení tisíců mezerou U+00A0 (cs-CZ seskupuje i čtyřmístná čísla).
fn group(int: &str) -> String {
    let bytes: Vec<char> = int.chars().collect();
    let mut out = String::new();
    for (i, c) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i) % 3 == 0 {
            out.push('\u{a0}');
        }
        out.push(*c);
    }
    out
}

/// Zaokrouhlení jako ICU (half-even na desetinné číslo z f64 — u částek
/// v korunách se neliší od half-up, výsledky jsou na halíře přesné).
fn fixed(v: f64, digits: u32) -> String {
    format!("{:.*}", digits as usize, v)
}

/// Číslice měny podle CLDR (tak formátuje `Intl`): HUF 2, JPY 0 — ne tabulka Medusy.
fn intl_digits(code: &str) -> u32 {
    match code {
        "JPY" | "KRW" | "ISK" | "CLP" | "VND" | "XAF" | "XOF" | "XPF" | "UGX" | "PYG" | "RWF" | "KMF" | "GNF" | "BIF" | "DJF" | "VUV" => 0,
        "BHD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" | "IQD" => 3,
        _ => 2,
    }
}

/// `en-GB` měna (`formatEmailMoney` u anglických e-mailů): `CZK 1,234.50`, `€1,234.50`.
pub fn en_money(v: f64, currency: &str) -> String {
    let code = currency.to_ascii_uppercase();
    let s = fixed(v.abs(), intl_digits(&code));
    let (int, frac) = s.split_once('.').map(|(i, f)| (i.to_string(), Some(f.to_string()))).unwrap_or((s.clone(), None));
    let chars: Vec<char> = int.chars().collect();
    let mut grouped = String::new();
    for (i, c) in chars.iter().enumerate() {
        if i > 0 && (chars.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(*c);
    }
    let num = match frac {
        Some(f) => format!("{grouped}.{f}"),
        None => grouped,
    };
    let sign = if v < 0.0 { "-" } else { "" };
    match code.as_str() {
        "EUR" => format!("{sign}€{num}"),
        "GBP" => format!("{sign}£{num}"),
        "USD" => format!("{sign}US${num}"),
        other => format!("{sign}{other}\u{a0}{num}"),
    }
}

/// `Intl.NumberFormat("cs-CZ", {style: "currency", currency}).format(v)`.
pub fn cs_money(v: f64, currency: &str) -> String {
    let code = currency.to_ascii_uppercase();
    let digits = intl_digits(&code);
    let neg = v < 0.0;
    let s = fixed(v.abs(), digits);
    let (int, frac) = match s.split_once('.') {
        Some((i, f)) => (i.to_string(), Some(f.to_string())),
        None => (s.clone(), None),
    };
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    out.push_str(&group(&int));
    if let Some(f) = frac {
        out.push(',');
        out.push_str(&f);
    }
    out.push('\u{a0}');
    out.push_str(&cs_symbol(&code));
    out
}

/// `Intl.NumberFormat("cs-CZ", {style: "currency", currency, maximumFractionDigits: 0})`
/// (hledání v adminu: „zůstatek 1 500 Kč“).
pub fn cs_money_whole(v: f64, currency: &str) -> String {
    let code = currency.to_ascii_uppercase();
    let int = fixed(v.abs(), 0);
    let mut out = String::new();
    if v < 0.0 {
        out.push('-');
    }
    out.push_str(&group(&int));
    out.push('\u{a0}');
    out.push_str(&cs_symbol(&code));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn like_node_icu() {
        // Hodnoty z Node 22 (ICU 77): viz komentář modulu.
        assert_eq!(cs_prague_datetime(at("2026-03-05T06:05:00Z")), "5. 3. 2026 07:05");
        assert_eq!(cs_money(12345.5, "czk"), "12\u{a0}345,50\u{a0}Kč");
        assert_eq!(cs_money(1234.5, "EUR"), "1\u{a0}234,50\u{a0}€");
        assert_eq!(cs_money(0.0, "CZK"), "0,00\u{a0}Kč");
        assert_eq!(cs_money(999.0, "CZK"), "999,00\u{a0}Kč");
    }

    #[test]
    fn prague_dst() {
        assert_eq!(prague_day(at("2026-12-04T23:30:00Z")), "2026-12-05");
        assert_eq!(prague_day(at("2026-07-04T22:30:00Z")), "2026-07-05");
        assert_eq!(prague_midnight(at("2026-12-05T10:00:00Z")), at("2026-12-04T23:00:00Z"));
        assert_eq!(prague_midnight(at("2026-07-05T10:00:00Z")), at("2026-07-04T22:00:00Z"));
    }
}
