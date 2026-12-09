//! Provozní deník a alarmy — `backend/src/lib/provozni-hlidka/` (uloz, zapis,
//! alarm, fronta, souhrn-chyb, sluzba).
//!
//! - Deník = tabulka `activity_event` (modul `activity-log`, id `ae_…`).
//!   Zápis nikdy nevyhodí: deník je pozorovatel a nesmí shodit, co zapisuje.
//! - Řádek se stavem `chyba` sám spustí alarm (kromě `bez_alarmu`).
//! - Alarm = zvonek hned + řádek fronty `alarm:ve-fronte`; e-mail vývojáři
//!   chodí souhrnem po 4 hodinách (job `send-provozni-alarmy`).

use std::time::Instant;

use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use sqlx::Row;

use super::{
    notify::{self, Audience, MerchantNotification},
    Ctx,
};
use crate::{
    ids,
    jobs::cas::{cs_date, cs_prague_datetime, cs_time, prague, prague_day},
};

/// Jeden řádek deníku (`ZapisProvozu`).
#[derive(Clone, Debug, Default)]
pub struct Zapis {
    pub druh: &'static str,
    pub akce: String,
    /// `ok` | `chyba`
    pub stav: &'static str,
    pub kdo: Option<String>,
    pub ceho_se_tyka: Option<(String, String)>,
    pub popis: Option<String>,
    pub detail: Option<Map<String, Value>>,
    pub trvalo_ms: Option<i64>,
    pub bez_alarmu: bool,
}

/// `ulozZaznam` — nikdy nevyhodí.
pub async fn uloz(
    ctx: &Ctx,
    kind: &str,
    action: &str,
    status: &str,
    actor: Option<&str>,
    reference: Option<&(String, String)>,
    summary: Option<&str>,
    detail: Option<Value>,
    duration_ms: Option<i64>,
) {
    // Zastavený čas jobu (`JOBS_NOW`, jen srovnání s Medusou): Medusa v `medusa exec` se
    // zastaveným `Date` zapisuje i čas řádku tímto „teď“ — souhrn dne pak běhy jobů započte.
    let r = sqlx::query(
        "insert into activity_event (id, kind, action, status, actor, ref_type, ref_id, summary, detail, duration_ms, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11, now()), coalesce($11, now()))",
    )
    .bind(ids::entity_id("ae"))
    .bind(kind)
    .bind(action)
    .bind(status)
    .bind(actor)
    .bind(reference.map(|r| r.0.clone()))
    .bind(reference.map(|r| r.1.clone()))
    .bind(summary)
    .bind(detail)
    .bind(duration_ms.map(|d| d as i32))
    .bind(ctx.clock.filter(|_| std::env::var_os("JOBS_NOW").is_some()))
    .execute(&ctx.db)
    .await;
    if let Err(e) = r {
        tracing::warn!("[provoz] zápis „{kind}/{action}\" se nepovedl: {e}");
    }
}

fn nazev_druhu(druh: &str) -> &'static str {
    match druh {
        "platba" => "Platba",
        "faktura" => "Faktura",
        "email" => "E-mail",
        "objednavka" => "Objednávka",
        "zakazka" => "Zakázka",
        "reklamace" => "Reklamace",
        "poukaz" => "Dárkový poukaz",
        "kurz" => "Kurz",
        "prihlaseni" => "Přihlášení",
        "admin" => "Změna v administraci",
        "obchod" => "Nákupní cesta",
        "uloha" => "Úloha na pozadí",
        "web" => "Web",
        _ => "Alarm",
    }
}

fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// `zapisProvoz` — zapíše a u chyby (bez `bez_alarmu`) spustí alarm.
pub async fn zapis_provoz(ctx: &Ctx, z: Zapis) {
    uloz(
        ctx,
        z.druh,
        &z.akce,
        z.stav,
        z.kdo.as_deref(),
        z.ceho_se_tyka.as_ref(),
        z.popis.as_deref(),
        z.detail.clone().map(Value::Object),
        z.trvalo_ms,
    )
    .await;
    if z.stav != "chyba" || z.bez_alarmu {
        return;
    }
    let detail = z.detail.clone().unwrap_or_default();
    let duvod = detail
        .get("chyba")
        .map(value_text)
        .or_else(|| z.popis.clone())
        .unwrap_or_else(|| "bez bližšího určení".into());
    let klic: String = format!("{}-{}", z.druh, z.akce)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect();
    let mut radky = vec![format!("Akce: {}", z.akce)];
    if let Some(k) = &z.kdo {
        radky.push(format!("Kdo: {k}"));
    }
    for (k, v) in &detail {
        radky.push(format!("{k}: {}", value_text(v)));
    }
    posli_alarm(
        ctx,
        &Podnet {
            klic,
            nazev: format!("{} · {}", nazev_druhu(z.druh), z.akce),
            zprava: duvod.clone(),
            detail: radky,
            podpis: Some(vec![z.akce.clone(), duvod]),
            ceho_se_tyka: z.ceho_se_tyka.clone(),
        },
        ctx.now(),
    )
    .await;
}

/// Podnět alarmu (`PodnetAlarmu`).
#[derive(Clone, Debug, Default)]
pub struct Podnet {
    pub klic: String,
    pub nazev: String,
    pub zprava: String,
    pub detail: Vec<String>,
    pub podpis: Option<Vec<String>>,
    pub ceho_se_tyka: Option<(String, String)>,
}

/// `podpisChyby`: sha1 z normalizovaného textu, prvních 10 znaků hexu.
pub fn podpis_chyby(casti: &[&str]) -> String {
    let text = casti.iter().filter(|c| !c.is_empty()).cloned().collect::<Vec<_>>().join("|").to_lowercase();
    let text = Regex::new(r"[0-9]{4,}").expect("regex").replace_all(&text, "#").to_string();
    let text = Regex::new(r"\s+").expect("regex").replace_all(&text, " ").trim().to_string();
    let digest = Sha1::digest(text.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..10].to_string()
}

/// `ciziSluzba(...)`: která cizí služba to nejspíš je.
pub fn cizi_sluzba(voditka: &[&str]) -> Option<&'static str> {
    let text = voditka.iter().filter(|v| !v.is_empty()).cloned().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return None;
    }
    let vzory: [(&str, &str); 6] = [
        (r"(?i)comgate|pp_comgate|cg_?merchant", "ComGate"),
        (r"(?i)cesk[A-Za-z0-9_]*[-_ ]*po[šs]t|bal[íi]kovn|\bnapi\b|cp[-_]napi|parcel-?tracking", "Česká pošta"),
        (r"(?i)idoklad", "iDoklad"),
        (r"(?i)zasilkovna|z[áa]silkovna|packeta", "Zásilkovna"),
        (r"(?i)resend", "Resend"),
        (r"(?i)supabase|valecms|vale-?cms|\bcms\b|studio", "Studio"),
    ];
    vzory.iter().find(|(v, _)| Regex::new(v).expect("regex").is_match(&text)).map(|(_, s)| *s)
}

fn nazev_se_sluzbou(nazev: &str, sluzba: Option<&str>) -> String {
    match sluzba {
        Some(s) => format!("{nazev} — {s}"),
        None => nazev.to_string(),
    }
}

/// `textAlarmuChyby`.
pub fn text_alarmu(p: &Podnet, sluzba: Option<&str>, kdy: DateTime<Utc>) -> String {
    let mut radky = vec![format!("Co selhalo: {}", p.nazev)];
    if let Some(s) = sluzba {
        radky.push(format!("Cizí služba: {s}"));
    }
    if let Some((typ, id)) = &p.ceho_se_tyka {
        radky.push(format!("Týká se: {typ} {id}"));
    }
    radky.push(format!("Kdy: {}", cs_prague_datetime(kdy)));
    radky.push(String::new());
    radky.push("Co je špatně:".into());
    radky.push(p.zprava.clone());
    if !p.detail.is_empty() {
        radky.push(String::new());
        radky.push("Podrobnosti:".into());
        for d in &p.detail {
            radky.push(format!("· {d}"));
        }
    }
    radky.join("\n")
}

/// `posliAlarm` — zvonek hned, e-mail do fronty souhrnu. Nikdy nevyhodí.
pub async fn posli_alarm(ctx: &Ctx, p: &Podnet, kdy: DateTime<Utc>) -> bool {
    let mut voditka: Vec<&str> = vec![&p.klic, &p.nazev, &p.zprava];
    voditka.extend(p.detail.iter().map(String::as_str));
    let sluzba = cizi_sluzba(&voditka);
    let mut casti: Vec<&str> = vec![&p.klic];
    match &p.podpis {
        Some(list) => casti.extend(list.iter().map(String::as_str)),
        None => casti.push(&p.zprava),
    }
    if let Some((_, id)) = &p.ceho_se_tyka {
        casti.push(id);
    }
    let podpis = podpis_chyby(&casti);
    let klic_bez: String = p.klic.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let input = MerchantNotification {
        key: format!("mn:hlidka{klic_bez}-{podpis}:{}", prague_day(kdy)),
        title: format!("Nefunguje: {}", nazev_se_sluzbou(&p.nazev, sluzba)),
        description: Some(text_alarmu(p, sluzba, kdy)),
        audience: Some(Audience::Dev),
        urgent: true,
        resource: p.ceho_se_tyka.as_ref().map(|(typ, id)| (id.clone(), typ.clone())),
        ..Default::default()
    };
    notify::notify_merchant(ctx, &input).await.is_ok()
}

// ---------------------------------------------------------------------------
// Fronta vývojářských e-mailů (`fronta.ts`)

pub const AKCE_VE_FRONTE: &str = "alarm:ve-fronte";
pub const AKCE_SOUHRN_ODESLAN: &str = "alarm:souhrn-odeslan";

/// `zaradDoFronty` — `false`, když se zápis nepovede (pak se e-mail pošle hned).
pub async fn zarad_do_fronty(
    ctx: &Ctx,
    klic: &str,
    titulek: &str,
    popis: Option<&str>,
    resource: Option<&(String, String)>,
) -> bool {
    sqlx::query(
        "insert into activity_event (id, kind, action, status, actor, ref_type, ref_id, summary, detail, duration_ms)
         values ($1, 'alarm', $2, 'chyba', 'systém', $3, $4, $5, $6, null)",
    )
    .bind(ids::entity_id("ae"))
    .bind(AKCE_VE_FRONTE)
    .bind(resource.map(|r| r.1.clone()))
    .bind(resource.map(|r| r.0.clone()))
    .bind(titulek)
    .bind(json!({"klic": klic, "titulek": titulek, "popis": popis}))
    .execute(&ctx.db)
    .await
    .is_ok()
}

#[derive(Clone, Debug, PartialEq)]
pub struct Polozka {
    pub klic: String,
    pub titulek: String,
    pub popis: Option<String>,
    pub kdy: DateTime<Utc>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Skupina {
    pub klic: String,
    pub titulek: String,
    pub popis: Option<String>,
    pub pocet: usize,
    pub prvni: DateTime<Utc>,
    pub posledni: DateTime<Utc>,
}

/// `nevyrizene(container, doKdy)`.
pub async fn nevyrizene(ctx: &Ctx, do_kdy: DateTime<Utc>) -> anyhow::Result<(DateTime<Utc>, Vec<Polozka>)> {
    let posledni = sqlx::query(
        "select detail, created_at from activity_event where action = $1 and deleted_at is null order by created_at desc limit 1",
    )
    .bind(AKCE_SOUHRN_ODESLAN)
    .fetch_optional(&ctx.db)
    .await?;
    let ze_znacky = posledni.and_then(|r| {
        let detail: Option<Value> = r.get("detail");
        let created: DateTime<Utc> = r.get("created_at");
        match detail.as_ref().and_then(|d| d.get("do")) {
            Some(Value::String(s)) => DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc)),
            Some(_) => None,
            None => Some(created),
        }
    });
    let nejdal = do_kdy - Duration::days(7);
    let mut od = ze_znacky.unwrap_or(do_kdy - Duration::hours(4));
    if od < nejdal {
        od = nejdal;
    }
    let radky = sqlx::query(
        "select id, summary, detail, created_at from activity_event
          where action = $1 and created_at > $2 and created_at <= $3 and deleted_at is null
          order by created_at asc limit 2000",
    )
    .bind(AKCE_VE_FRONTE)
    .bind(od)
    .bind(do_kdy)
    .fetch_all(&ctx.db)
    .await?;
    let polozky = radky
        .iter()
        .map(|r| {
            let id: String = r.get("id");
            let summary: Option<String> = r.get("summary");
            let detail: Value = r.get::<Option<Value>, _>("detail").unwrap_or(Value::Null);
            let s = |k: &str| detail.get(k).filter(|v| !v.is_null()).map(value_text);
            Polozka {
                klic: s("klic").or_else(|| summary.clone()).unwrap_or(id),
                titulek: s("titulek").or_else(|| summary.clone()).unwrap_or_else(|| "Bez názvu".into()),
                popis: detail.get("popis").and_then(Value::as_str).map(String::from),
                kdy: r.get("created_at"),
            }
        })
        .collect();
    Ok((od, polozky))
}

/// `seskup` — jedna věc jednou, s počtem; seřazené podle prvního výskytu.
pub fn seskup(polozky: &[Polozka]) -> Vec<Skupina> {
    let mut out: Vec<Skupina> = Vec::new();
    for p in polozky {
        match out.iter_mut().find(|s| s.klic == p.klic) {
            None => out.push(Skupina {
                klic: p.klic.clone(),
                titulek: p.titulek.clone(),
                popis: p.popis.clone(),
                pocet: 1,
                prvni: p.kdy,
                posledni: p.kdy,
            }),
            Some(s) => {
                s.pocet += 1;
                if p.kdy < s.prvni {
                    s.prvni = p.kdy;
                }
                if p.kdy >= s.posledni {
                    s.posledni = p.kdy;
                    if p.popis.as_deref().is_some_and(|x| !x.is_empty()) {
                        s.popis = p.popis.clone();
                    }
                }
            }
        }
    }
    out.sort_by_key(|s| s.prvni);
    out
}

pub fn pocet_veci(n: usize) -> String {
    match n {
        1 => "1 věc".into(),
        2..=4 => format!("{n} věci"),
        _ => format!("{n} věcí"),
    }
}

fn cas(t: DateTime<Utc>) -> String {
    cs_time(prague(t))
}
fn den(t: DateTime<Utc>) -> String {
    cs_date(prague(t))
}
fn okno(od: DateTime<Utc>, do_kdy: DateTime<Utc>) -> String {
    if den(od) == den(do_kdy) {
        format!("{} {}–{}", den(do_kdy), cas(od), cas(do_kdy))
    } else {
        format!("{} {} – {} {}", den(od), cas(od), den(do_kdy), cas(do_kdy))
    }
}

pub fn predmet_fronty(skupiny: &[Skupina], od: DateTime<Utc>, do_kdy: DateTime<Utc>) -> String {
    format!("Provoz: {} k řešení ({})", pocet_veci(skupiny.len()), okno(od, do_kdy))
}

fn odsad(text: &str) -> String {
    text.split('\n').map(|r| if r.is_empty() { r.to_string() } else { format!("   {r}") }).collect::<Vec<_>>().join("\n")
}

/// Délka a řez jako JS (UTF-16 jednotky).
fn js_slice(s: &str, n: usize) -> (String, bool) {
    let units: Vec<u16> = s.encode_utf16().collect();
    if units.len() <= n {
        (s.to_string(), false)
    } else {
        (String::from_utf16_lossy(&units[..n]), true)
    }
}

pub fn text_fronty(skupiny: &[Skupina], od: DateTime<Utc>, do_kdy: DateTime<Utc>) -> String {
    let hlaseni: usize = skupiny.iter().map(|s| s.pocet).sum();
    let mut radky = vec![
        format!(
            "V době {} se pokazilo: {}{}",
            okno(od, do_kdy),
            pocet_veci(skupiny.len()),
            if hlaseni > skupiny.len() { format!(" (celkem {hlaseni} hlášení).") } else { ".".into() }
        ),
        "Každá věc je tu jednou; „×3“ znamená, že se za tu dobu opakovala.".into(),
    ];
    for (i, s) in skupiny.iter().take(25).enumerate() {
        radky.push(String::new());
        radky.push(format!("{}. {}{}", i + 1, s.titulek, if s.pocet > 1 { format!("  ×{}", s.pocet) } else { String::new() }));
        radky.push(if s.pocet > 1 {
            format!("   poprvé {}, naposledy {}", cas(s.prvni), cas(s.posledni))
        } else {
            format!("   {}", cas(s.prvni))
        });
        if let Some(p) = s.popis.as_ref().filter(|p| !p.is_empty()) {
            let (cut, zkraceno) = js_slice(p, 2500);
            let popis = if zkraceno { format!("{cut}\n…(zkráceno)") } else { cut };
            radky.push(String::new());
            radky.push(odsad(&popis));
        }
    }
    let zbytek: Vec<&Skupina> = skupiny.iter().skip(25).collect();
    if !zbytek.is_empty() {
        radky.push(String::new());
        radky.push(format!("A dalších {} (podrobnosti v Přehled → Provoz):", pocet_veci(zbytek.len())));
        for s in zbytek {
            radky.push(format!("· {}{}", s.titulek, if s.pocet > 1 { format!(" ×{}", s.pocet) } else { String::new() }));
        }
    }
    radky.push(String::new());
    radky.push(
        "Vývojářské e-maily chodí nejvýš jednou za 4 hodiny a jen tehdy, když se něco pokazilo — aby nezabraly denní limit e-mailů pro zákazníky. Okamžitě je všechno vidět ve zvonečku a v Přehled → Provoz."
            .into(),
    );
    radky.push(
        "Tenhle e-mail můžete celý vložit do chatu s Claudem — jsou v něm všechna čísla, podle kterých se to dá dohledat."
            .into(),
    );
    radky.join("\n")
}

/// `oznacOdeslano` — značka konce okna souhrnu.
pub async fn oznac_odeslano(ctx: &Ctx, od: DateTime<Utc>, do_kdy: DateTime<Utc>, pocet: usize, hlaseni: usize) -> anyhow::Result<()> {
    sqlx::query(
        "insert into activity_event (id, kind, action, status, actor, ref_type, ref_id, summary, detail, duration_ms)
         values ($1, 'alarm', $2, 'ok', 'systém', null, null, $3, $4, null)",
    )
    .bind(ids::entity_id("ae"))
    .bind(AKCE_SOUHRN_ODESLAN)
    .bind(format!("souhrn chyb: {pocet} věcí, {hlaseni} hlášení"))
    .bind(json!({"od": crate::db::iso(od), "do": crate::db::iso(do_kdy), "pocet": pocet, "hlaseni": hlaseni}))
    .execute(&ctx.db)
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Obal úlohy (`uloha.ts`)

/// `sUlohou(nazev, prace)`: zapíše běh do deníku; při pádu zapíše chybu
/// (bez dvojího alarmu), pošle alarm s názvem úlohy a chybu vrátí dál.
pub async fn s_ulohou<F, Fut>(ctx: &Ctx, nazev: &str, prace: F) -> anyhow::Result<()>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    let start = Instant::now();
    match prace().await {
        Ok(()) => {
            zapis_provoz(
                ctx,
                Zapis {
                    druh: "uloha",
                    akce: format!("job:{nazev}"),
                    stav: "ok",
                    kdo: Some("systém".into()),
                    trvalo_ms: Some(start.elapsed().as_millis() as i64),
                    ..Default::default()
                },
            )
            .await;
            Ok(())
        }
        Err(e) => {
            let zprava = e.to_string();
            // Stopa: řetěz příčin místo JS stacku (prvních 5).
            let stopa: Vec<String> = e.chain().skip(1).take(5).map(|c| c.to_string()).collect();
            let mut detail = Map::new();
            detail.insert("chyba".into(), json!(zprava));
            detail.insert("stopa".into(), json!(stopa.join("\n")));
            zapis_provoz(
                ctx,
                Zapis {
                    druh: "uloha",
                    akce: format!("job:{nazev}"),
                    stav: "chyba",
                    kdo: Some("systém".into()),
                    popis: Some(zprava.clone()),
                    detail: Some(detail),
                    trvalo_ms: Some(start.elapsed().as_millis() as i64),
                    bez_alarmu: true,
                    ..Default::default()
                },
            )
            .await;
            let mut radky = vec![format!("Úloha: {nazev}"), format!("Výjimka: {zprava}")];
            radky.extend(stopa);
            let ok = posli_alarm(
                ctx,
                &Podnet {
                    klic: format!("uloha-{nazev}"),
                    nazev: format!("Úloha {nazev}"),
                    zprava: format!("spadla: {zprava}"),
                    detail: radky,
                    podpis: Some(vec![zprava.clone()]),
                    ceho_se_tyka: None,
                },
                ctx.now(),
            )
            .await;
            if !ok {
                tracing::warn!("[provoz] alarm k spadlé úloze {nazev} se nepodařilo odeslat");
            }
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_like_node() {
        // node -e 'crypto.createHash("sha1").update("uloha-x|spadla: timeout po # ms").digest("hex").slice(0,10)'
        assert_eq!(podpis_chyby(&["uloha-x", "Spadla:  timeout po 15000 ms"]), podpis_chyby(&["uloha-x", "spadla: timeout po 30000 ms"]));
        assert_ne!(podpis_chyby(&["a", "HTTP 500"]), podpis_chyby(&["a", "HTTP 401"]));
    }

    #[test]
    fn foreign_service() {
        assert_eq!(cizi_sluzba(&["uloha-reconcile", "pp_comgate_comgate"]), Some("ComGate"));
        // Jako v JS: „Č“ není „c“ ani s /i — česky psaná služba se nepozná.
        assert_eq!(cizi_sluzba(&["Česká pošta neodpověděla"]), None);
        assert_eq!(cizi_sluzba(&["Balíkovna: chyba"]), Some("Česká pošta"));
        assert_eq!(cizi_sluzba(&["ceska-posta"]), Some("Česká pošta"));
        assert_eq!(cizi_sluzba(&["nic"]), None);
    }

    #[test]
    fn grouping_and_text() {
        let t = |m: i64| DateTime::parse_from_rfc3339("2026-12-05T08:00:00Z").unwrap().with_timezone(&Utc) + Duration::minutes(m);
        let p = |k: &str, m: i64, popis: Option<&str>| Polozka { klic: k.into(), titulek: format!("T {k}"), popis: popis.map(String::from), kdy: t(m) };
        let s = seskup(&[p("a", 0, Some("x")), p("b", 5, None), p("a", 10, Some("y"))]);
        assert_eq!(s.len(), 2);
        assert_eq!((s[0].pocet, s[0].popis.as_deref()), (2, Some("y")));
        assert_eq!(predmet_fronty(&s, t(-240), t(0)), "Provoz: 2 věci k řešení (5. 12. 2026 05:00–09:00)");
        let text = text_fronty(&s, t(-240), t(0));
        assert!(text.starts_with("V době 5. 12. 2026 05:00–09:00 se pokazilo: 2 věci (celkem 3 hlášení)."), "{text}");
        assert!(text.contains("\n1. T a  ×2\n   poprvé 09:00, naposledy 09:10\n\n   y\n"), "{text}");
    }
}
