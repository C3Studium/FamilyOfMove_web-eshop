//! Čísla jako `BigNumber` / `MathBN` v Meduse (bignumber.js s výchozím nastavením):
//! sčítání, odčítání a násobení přesně, dělení na 20 desetinných míst (ROUND_HALF_UP),
//! `raw` = `toPrecision(20)` bez koncových nul, JSON = `toNumber()` s nulou pod 0,0001.
//!
//! Mantisa je `i128` s desetinným řádem. Přesnost 38 číslic stačí: částky v košíku
//! mají nejvýš ~27 číslic (dělení dává 20 desetin). Kdyby násobení přeteklo, operandy
//! se zaokrouhlí na méně desetin — výsledek se pak liší až za 30. číslicí, tedy daleko
//! za tím, co Medusa ukáže (`toPrecision(20)` a `f64`).

use std::cmp::Ordering;

use serde_json::{json, Value};

#[derive(Clone, Copy, Debug)]
pub struct Bn {
    /// Hodnota = `m / 10^s`.
    m: i128,
    s: u32,
}

const DIV_DP: u32 = 20;
const SIG: usize = 20;

fn pow10(n: u32) -> i128 {
    10i128.pow(n)
}

impl Default for Bn {
    fn default() -> Self {
        Bn::ZERO
    }
}

impl PartialEq for Bn {
    fn eq(&self, o: &Self) -> bool {
        self.cmp(o) == Ordering::Equal
    }
}

impl Bn {
    pub const ZERO: Bn = Bn { m: 0, s: 0 };

    pub fn int(v: i64) -> Bn {
        Bn { m: v as i128, s: 0 }
    }

    /// Desetinný zápis (`"12.5"`, `"-3"`, `"1e-7"`, `"1.5e+3"`). Nesmysl = `None`.
    pub fn parse(t: &str) -> Option<Bn> {
        let t = t.trim();
        if t.is_empty() {
            return None;
        }
        let (mant, exp) = match t.find(['e', 'E']) {
            Some(i) => (&t[..i], t[i + 1..].parse::<i32>().ok()?),
            None => (t, 0),
        };
        let (neg, mant) = match mant.strip_prefix('-') {
            Some(r) => (true, r),
            None => (false, mant.strip_prefix('+').unwrap_or(mant)),
        };
        let (int, frac) = mant.split_once('.').unwrap_or((mant, ""));
        if int.is_empty() && frac.is_empty() {
            return None;
        }
        if !int.chars().chain(frac.chars()).all(|c| c.is_ascii_digit()) {
            return None;
        }
        let digits = format!("{int}{frac}");
        let digits = digits.trim_start_matches('0');
        let mut scale = frac.len() as i32 - exp;
        let mut ds: String = if digits.is_empty() { "0".into() } else { digits.into() };
        if scale < 0 {
            ds.extend(std::iter::repeat('0').take((-scale) as usize));
            scale = 0;
        }
        // Příliš dlouhé zápisy useknout (dělení si zaokrouhlí samo).
        while ds.len() > 37 && scale > 0 {
            ds.pop();
            scale -= 1;
        }
        let m: i128 = ds.parse().ok()?;
        Some(Bn { m: if neg { -m } else { m }, s: scale as u32 }.norm())
    }

    /// `new BigNumberJS(number)` — číslo z JS přes jeho nejkratší zápis.
    pub fn from_f64(v: f64) -> Bn {
        if !v.is_finite() {
            return Bn::ZERO;
        }
        Bn::parse(&format!("{v}")).unwrap_or(Bn::ZERO)
    }

    /// `MathBN.convert(x)` z JSONu: číslo, řetězec, `{ value }` (raw), jinak 0.
    pub fn from_json(v: &Value) -> Bn {
        match v {
            Value::Number(n) => match n.as_i64() {
                Some(i) => Bn::int(i),
                None => Bn::from_f64(n.as_f64().unwrap_or(0.0)),
            },
            Value::String(s) => Bn::parse(s).unwrap_or(Bn::ZERO),
            Value::Object(o) => o.get("value").map(Bn::from_json).unwrap_or(Bn::ZERO),
            _ => Bn::ZERO,
        }
    }

    fn norm(mut self) -> Bn {
        while self.s > 0 && self.m % 10 == 0 {
            self.m /= 10;
            self.s -= 1;
        }
        if self.m == 0 {
            self.s = 0;
        }
        self
    }

    /// Na stejný řád (větší z obou); `None` při přetečení.
    fn align(a: Bn, b: Bn) -> Option<(i128, i128, u32)> {
        let s = a.s.max(b.s);
        let am = a.m.checked_mul(pow10(s - a.s))?;
        let bm = b.m.checked_mul(pow10(s - b.s))?;
        Some((am, bm, s))
    }

    /// Useknutí na `dp` desetin.
    pub fn trunc_dp(self, dp: u32) -> Bn {
        if self.s <= dp {
            return self;
        }
        Bn { m: self.m / pow10(self.s - dp), s: dp }.norm()
    }

    /// Zaokrouhlení na `dp` desetin (ROUND_HALF_UP = od nuly při půlce).
    pub fn round_dp(self, dp: u32) -> Bn {
        if self.s <= dp {
            return self;
        }
        let k = pow10(self.s - dp);
        let q = self.m / k;
        let r = (self.m % k).abs();
        let up = r * 2 >= k;
        let q = if up { q + self.m.signum() } else { q };
        Bn { m: q, s: dp }.norm()
    }

    pub fn add(self, o: Bn) -> Bn {
        match Bn::align(self, o) {
            Some((a, b, s)) => match a.checked_add(b) {
                Some(m) => Bn { m, s }.norm(),
                None => Bn::from_f64(self.to_f64() + o.to_f64()),
            },
            None => Bn::from_f64(self.to_f64() + o.to_f64()),
        }
    }

    pub fn sub(self, o: Bn) -> Bn {
        self.add(o.neg())
    }

    pub fn neg(self) -> Bn {
        Bn { m: -self.m, s: self.s }
    }

    pub fn mul(self, o: Bn) -> Bn {
        let (mut a, mut b) = (self, o);
        loop {
            if let Some(m) = a.m.checked_mul(b.m) {
                return Bn { m, s: a.s + b.s }.norm();
            }
            // Přetečení: ubrat desetinu tomu, kdo jich má víc.
            if a.s == 0 && b.s == 0 {
                return Bn::from_f64(self.to_f64() * o.to_f64());
            }
            if a.s >= b.s {
                a = a.round_dp(a.s - 1);
            } else {
                b = b.round_dp(b.s - 1);
            }
        }
    }

    /// `a.dividedBy(b)` — 20 desetinných míst, ROUND_HALF_UP. Dělení nulou = 0
    /// (bignumber.js dá NaN/Infinity; v Meduse k tomu u košíku nedochází).
    pub fn div(self, o: Bn) -> Bn {
        if o.m == 0 {
            return Bn::ZERO;
        }
        // |a|/|b| = (A/B) · 10^(bs − as). Dlouhým dělením A/B vyrobit tolik desetin,
        // aby po posunu bylo 21 desetin výsledku; 21. rozhodne o zaokrouhlení
        // (ROUND_HALF_UP: číslice ≥ 5 → nahoru, zbytek za ní nehraje roli).
        let (a, b) = (self.m.unsigned_abs(), o.m.unsigned_abs());
        let shift = o.s as i64 - self.s as i64;
        let frac_len = (DIV_DP as i64 + 1 + shift).max(0) as usize;
        let q = a / b;
        let mut r = a % b;
        let mut frac = String::with_capacity(frac_len);
        for _ in 0..frac_len {
            r *= 10;
            frac.push(char::from(b'0' + (r / b) as u8));
            r %= b;
        }
        let neg = (self.m < 0) != (o.m < 0);
        let text = format!("{}{q}.{frac}e{shift}", if neg { "-" } else { "" });
        let exact = Bn::parse(&text).unwrap_or(Bn::ZERO);
        exact.trunc_dp(DIV_DP + 1).round_dp(DIV_DP)
    }

    pub fn is_zero(&self) -> bool {
        self.m == 0
    }

    pub fn cmp(&self, o: &Bn) -> Ordering {
        match Bn::align(*self, *o) {
            Some((a, b, _)) => a.cmp(&b),
            None => self.to_f64().partial_cmp(&o.to_f64()).unwrap_or(Ordering::Equal),
        }
    }
    pub fn lt(&self, o: &Bn) -> bool {
        self.cmp(o) == Ordering::Less
    }
    pub fn lte(&self, o: &Bn) -> bool {
        self.cmp(o) != Ordering::Greater
    }
    pub fn gt(&self, o: &Bn) -> bool {
        self.cmp(o) == Ordering::Greater
    }
    pub fn gte(&self, o: &Bn) -> bool {
        self.cmp(o) != Ordering::Less
    }
    pub fn min(self, o: Bn) -> Bn {
        if o.lt(&self) {
            o
        } else {
            self
        }
    }

    /// Přesný desetinný zápis (bez exponentu).
    pub fn to_plain(&self) -> String {
        let neg = self.m < 0;
        let digits = self.m.unsigned_abs().to_string();
        let s = self.s as usize;
        let body = if s == 0 {
            digits
        } else if digits.len() > s {
            format!("{}.{}", &digits[..digits.len() - s], &digits[digits.len() - s..])
        } else {
            format!("0.{}{}", "0".repeat(s - digits.len()), digits)
        };
        if neg {
            format!("-{body}")
        } else {
            body
        }
    }

    /// `toNumber()` — JS `Number(string)`.
    pub fn to_f64(&self) -> f64 {
        self.to_plain().parse::<f64>().unwrap_or(0.0)
    }

    /// `toPrecision(20)` jako bignumber.js (ROUND_HALF_UP; exponent při e <= -7 nebo e >= 20).
    pub fn to_precision(&self) -> String {
        if self.m == 0 {
            return format!("0.{}", "0".repeat(SIG - 1));
        }
        let neg = self.m < 0;
        let mut digits = self.m.unsigned_abs().to_string();
        // Exponent nejvyšší číslice: hodnota = 0.d1d2… × 10^(len - s).
        let mut e = digits.len() as i64 - self.s as i64 - 1;
        if digits.len() > SIG {
            let cut = digits.len() - SIG;
            let rest = &digits[SIG..];
            let round_up = rest.as_bytes()[0] >= b'5';
            let mut head: Vec<u8> = digits.as_bytes()[..SIG].to_vec();
            if round_up {
                let mut i = SIG;
                loop {
                    if i == 0 {
                        head.insert(0, b'1');
                        head.pop();
                        e += 1;
                        break;
                    }
                    i -= 1;
                    if head[i] == b'9' {
                        head[i] = b'0';
                    } else {
                        head[i] += 1;
                        break;
                    }
                }
            }
            let _ = cut;
            digits = String::from_utf8(head).unwrap_or_default();
        } else {
            digits.push_str(&"0".repeat(SIG - digits.len()));
        }
        let sign = if neg { "-" } else { "" };
        if e <= -7 || e >= SIG as i64 {
            let exp = if e < 0 { format!("e-{}", -e) } else { format!("e+{e}") };
            return format!("{sign}{}.{}{exp}", &digits[..1], &digits[1..]);
        }
        if e < 0 {
            let lead = "0".repeat((-e - 1) as usize);
            // Při e < 0 má zápis `0.` + nuly + všech 20 číslic.
            return format!("{sign}0.{lead}{digits}");
        }
        let int_len = (e + 1) as usize;
        if int_len >= SIG {
            return format!("{sign}{digits}");
        }
        format!("{sign}{}.{}", &digits[..int_len], &digits[int_len..])
    }

    /// `{ value, precision: 20 }` — `raw_*` jako `createRawPropertiesFromBigNumber`.
    pub fn raw(&self) -> Value {
        json!({ "value": trim_zeros(&self.to_precision()), "precision": 20 })
    }

    /// `BigNumber#toJSON` — číslo; |x| ≤ 0,0001 → 0.
    pub fn json(&self) -> Value {
        let v = self.to_f64();
        if v.abs() <= 0.0001 {
            return json!(0);
        }
        crate::db::num_json(v)
    }
}

/// `trimZeros` z `@medusajs/utils`.
pub fn trim_zeros(value: &str) -> String {
    let (whole, fraction) = match value.split_once('.') {
        Some((w, f)) => (w, f),
        None => return value.to_string(),
    };
    let (dec, exp) = match fraction.split_once('e') {
        Some((d, e)) => (d, format!("e{e}")),
        None => (fraction, String::new()),
    };
    let dec = dec.trim_end_matches('0');
    if dec.is_empty() {
        format!("{whole}{exp}")
    } else {
        format!("{whole}.{dec}{exp}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(s: &str) -> Bn {
        Bn::parse(s).unwrap()
    }

    #[test]
    fn exact_ops() {
        assert_eq!(b("0.1").add(b("0.2")).to_plain(), "0.3");
        assert_eq!(b("890").mul(Bn::int(2)).to_plain(), "1780");
        assert_eq!(b("12.5").sub(b("20")).to_plain(), "-7.5");
    }

    #[test]
    fn division_twenty_places_half_up() {
        assert_eq!(b("100").div(b("3")).to_plain(), "33.33333333333333333333");
        assert_eq!(b("200").div(b("3")).to_plain(), "66.66666666666666666667");
        assert_eq!(b("1").div(b("8")).to_plain(), "0.125");
    }

    #[test]
    fn raw_like_medusa() {
        assert_eq!(b("1780").raw(), json!({"value": "1780", "precision": 20}));
        assert_eq!(b("100").div(b("3")).raw()["value"], "33.333333333333333333");
        assert_eq!(b("899.99999999999999999999").raw()["value"], "900");
        assert_eq!(b("0.00000000000000000001").raw()["value"], "1e-20");
        assert_eq!(Bn::ZERO.raw()["value"], "0");
        assert_eq!(b("-0.5").raw()["value"], "-0.5");
    }

    #[test]
    fn json_epsilon() {
        assert_eq!(b("0.00001").json(), json!(0));
        assert_eq!(b("12.5").json(), json!(12.5));
        assert_eq!(b("1878").json(), json!(1878));
    }
}
