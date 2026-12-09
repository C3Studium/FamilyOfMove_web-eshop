//! Cron výrazy (5 polí) tak, jak je mají joby Medusy v `config.schedule`:
//! `minuta hodina den-v-měsíci měsíc den-v-týdnu`, s `*`, `*/n`, `a-b`, `a-b/n`
//! a čárkami. Den v týdnu 0–7 (0 i 7 = neděle). Když jsou omezené oba dny
//! (v měsíci i v týdnu), stačí shoda jednoho z nich — jako klasický cron.
//!
//! Čas je UTC: Medusa na Railway běží v UTC a rozvrhy jsou tak psané
//! („každou půlnoc UTC“ u opuštěných košíků).

use chrono::{DateTime, Datelike, Duration, TimeZone, Timelike, Utc};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cron {
    minutes: u64,
    hours: u32,
    days: u32,
    months: u16,
    weekdays: u8,
    dom_any: bool,
    dow_any: bool,
}

fn field(spec: &str, min: u32, max: u32, name: &str) -> Result<u64, String> {
    let mut bits = 0u64;
    for part in spec.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => (r, s.parse::<u32>().map_err(|_| format!("{name}: krok „{s}“"))?),
            None => (part, 1),
        };
        if step == 0 {
            return Err(format!("{name}: krok 0"));
        }
        let (lo, hi) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            let a = a.parse::<u32>().map_err(|_| format!("{name}: „{a}“"))?;
            let b = b.parse::<u32>().map_err(|_| format!("{name}: „{b}“"))?;
            (a, b)
        } else {
            let a = range.parse::<u32>().map_err(|_| format!("{name}: „{range}“"))?;
            // `5/15` = od 5 do konce po 15.
            if part.contains('/') { (a, max) } else { (a, a) }
        };
        if lo < min || hi > max || lo > hi {
            return Err(format!("{name}: {lo}-{hi} mimo {min}-{max}"));
        }
        let mut v = lo;
        while v <= hi {
            bits |= 1 << v;
            v += step;
        }
    }
    Ok(bits)
}

impl Cron {
    pub fn parse(expr: &str) -> Result<Self, String> {
        let parts: Vec<&str> = expr.split_whitespace().collect();
        if parts.len() != 5 {
            return Err(format!("cron „{expr}“ nemá 5 polí"));
        }
        let mut weekdays = field(parts[4], 0, 7, "den v týdnu")? as u8;
        if weekdays & 0b1000_0000 != 0 {
            weekdays = (weekdays | 1) & 0b0111_1111;
        }
        Ok(Self {
            minutes: field(parts[0], 0, 59, "minuta")?,
            hours: field(parts[1], 0, 23, "hodina")? as u32,
            days: field(parts[2], 1, 31, "den")? as u32,
            months: field(parts[3], 1, 12, "měsíc")? as u16,
            weekdays,
            dom_any: parts[2] == "*",
            dow_any: parts[4] == "*",
        })
    }

    fn day_matches(&self, t: &DateTime<Utc>) -> bool {
        let dom = self.days & (1 << t.day()) != 0;
        let dow = self.weekdays & (1 << t.weekday().num_days_from_sunday()) != 0;
        match (self.dom_any, self.dow_any) {
            (true, true) => true,
            (false, true) => dom,
            (true, false) => dow,
            (false, false) => dom || dow,
        }
    }

    /// Nejbližší termín ostře po `after` (na celou minutu).
    pub fn next_after(&self, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let start = after.with_second(0)?.with_nanosecond(0)? + Duration::minutes(1);
        let mut t = start;
        // Nejvýš ~5 let dopředu (29. 2. v neděli apod.).
        let limit = start + Duration::days(5 * 366);
        while t < limit {
            if self.months & (1 << t.month()) == 0 {
                // Na první den dalšího měsíce.
                let (y, m) = if t.month() == 12 { (t.year() + 1, 1) } else { (t.year(), t.month() + 1) };
                t = Utc.with_ymd_and_hms(y, m, 1, 0, 0, 0).single()?;
                continue;
            }
            if !self.day_matches(&t) {
                t = Utc.with_ymd_and_hms(t.year(), t.month(), t.day(), 0, 0, 0).single()? + Duration::days(1);
                continue;
            }
            if self.hours & (1 << t.hour()) == 0 {
                t = t.with_minute(0)? + Duration::hours(1);
                continue;
            }
            if self.minutes & (1 << t.minute()) == 0 {
                t += Duration::minutes(1);
                continue;
            }
            return Some(t);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn every_ten_minutes() {
        let c = Cron::parse("*/10 * * * *").unwrap();
        assert_eq!(c.next_after(at("2026-12-05T10:03:12Z")), Some(at("2026-12-05T10:10:00Z")));
        assert_eq!(c.next_after(at("2026-12-05T10:10:00Z")), Some(at("2026-12-05T10:20:00Z")));
        assert_eq!(c.next_after(at("2026-12-05T23:55:00Z")), Some(at("2026-12-06T00:00:00Z")));
    }

    #[test]
    fn lists_and_weekdays() {
        let c = Cron::parse("0 0,4,8,12,16 * * *").unwrap();
        assert_eq!(c.next_after(at("2026-12-05T16:00:00Z")), Some(at("2026-12-06T00:00:00Z")));
        // Pondělí 7:15 (týdenní souhrn). 5. 12. 2026 je sobota.
        let w = Cron::parse("15 7 * * 1").unwrap();
        assert_eq!(w.next_after(at("2026-12-05T08:00:00Z")), Some(at("2026-12-07T07:15:00Z")));
        let sun = Cron::parse("0 9 * * 7").unwrap();
        assert_eq!(sun.next_after(at("2026-12-05T08:00:00Z")), Some(at("2026-12-06T09:00:00Z")));
    }

    #[test]
    fn every_schedule_of_the_medusa_jobs_parses() {
        for s in [
            "0 0 * * *", "10 0 * * *", "33 5 * * *", "*/15 * * * *", "* * * * *", "30 7 * * *", "0 * * * *",
            "25 * * * *", "15 * * * *", "0 2 * * *", "*/10 * * * *", "30 3 * * *", "*/30 * * * *", "17 * * * *",
            "0 10 * * *", "20 * * * *", "5 7 * * *", "0 0,4,8,12,16 * * *", "0 20 * * *", "15 7 * * 1", "50 * * * *",
            "35 13 * * *", "30 * * * *", "10 7 * * *", "0 7 * * *",
        ] {
            let c = Cron::parse(s).unwrap_or_else(|e| panic!("{s}: {e}"));
            assert!(c.next_after(at("2026-12-05T10:00:00Z")).is_some(), "{s}");
        }
        assert!(Cron::parse("0 0 29 2 *").unwrap().next_after(at("2026-12-05T10:00:00Z")) == Some(at("2028-02-29T00:00:00Z")));
        assert!(Cron::parse("61 * * * *").is_err());
        assert!(Cron::parse("* * * *").is_err());
    }
}
