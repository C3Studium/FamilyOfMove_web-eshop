//! Provozní hlídka — `watch-provoz` (*/15 * * * *) a `send-provozni-souhrn`
//! (0 20 * * *). Přepis `backend/src/jobs/watch-provoz.ts`,
//! `send-provozni-souhrn.ts` a `lib/provozni-hlidka/` (`kontroly.ts`, `index.ts`,
//! `zprava.ts`, `denik.ts`) + `lib/resend-ucet.ts`, `lib/zarazeni-hlidka.ts`.
//!
//! Kontroly se ptají na VÝSLEDEK (zaplaceno bez faktury, autorizováno bez
//! zachycení…), ne na dostupnost služeb. Všechny jen čtou. Rozbitá kontrola =
//! alarm (`hlidka::posli_alarm`: zvonek hned, e-mail souhrnem po 4 h); večerní
//! souhrn vývojáři = co se za den stalo (deník) + verdikty všech kontrol.
//!
//! Pasti (proč je kód, jak je):
//! - **`fulfillment_status`** objednávky `query.graph` nevrací (není to sloupec,
//!   dopočítává ho až workflow) — kontrola „Odeslání zásilek“ v Meduse proto
//!   bere každou zaplacenou objednávku s dopravou jako neodeslanou, i když
//!   odešla. Rust totéž (rozhodují fáze Denní práce a zakázky).
//! - Pořadí, které Medusa neurčuje (výrobky, kategorie, měny obchodu, regiony),
//!   bere Rust ze stejného dotazu bez `ORDER BY` — fyzické pořadí řádků.
//! - Chyba `fetch` v Node má text „fetch failed“ (u časového limitu
//!   „The operation was aborted due to timeout“) — Rust píše totéž, ať je
//!   podpis alarmu (a tedy klíč notifikace) stejný.
//! - „Kontrola sama spadla“: místo zásobníku JS řetěz příčin chyby (záměrný rozdíl).

use std::time::Duration as StdDuration;

use anyhow::Result;
use chrono::{DateTime, Duration, Timelike, Utc};
use regex::Regex;
use serde_json::Value;
use sqlx::Row;

use crate::{
    jobs::cas::{cs_date, cs_time, prague, prague_day},
    provoz::{
        hlidka::{self, Podnet},
        notify::{self, Audience, MerchantNotification},
        settings, Ctx,
    },
};

/// Platba autorizovaná a nezachycená — podpis nenastavené notifikační URL.
const LHUTA_ZACHYCENI_H: i64 = 2;
/// Zaplaceno bez faktury: fakturace jede ze subscriberu.
const LHUTA_FAKTURY_MIN: i64 = 30;
/// Zaplaceno a neodeslané: dva dny unesou i víkend.
const LHUTA_ODESLANI_D: i64 = 2;
/// Denní limit účtu Resend.
const DENNI_LIMIT_EMAILU: usize = 100;
/// Nejvýš deset řádků podrobností.
const UKAZAT: usize = 10;

/// `VysledekKontroly`.
#[derive(Clone, Debug, PartialEq)]
pub struct Vysledek {
    pub klic: &'static str,
    pub nazev: &'static str,
    /// `ok` | `chyba` | `nenastaveno`
    pub stav: &'static str,
    pub zprava: String,
    pub detail: Vec<String>,
}

/// `NalezKontroly`.
#[derive(Clone, Debug, PartialEq)]
pub struct Nalez {
    pub stav: &'static str,
    pub zprava: String,
    pub detail: Vec<String>,
}

impl Nalez {
    fn ok(zprava: impl Into<String>) -> Self {
        Self { stav: "ok", zprava: zprava.into(), detail: vec![] }
    }
    fn chyba(zprava: impl Into<String>, detail: Vec<String>) -> Self {
        Self { stav: "chyba", zprava: zprava.into(), detail }
    }
    fn nenastaveno(zprava: impl Into<String>) -> Self {
        Self { stav: "nenastaveno", zprava: zprava.into(), detail: vec![] }
    }
}

// ---------------------------------------------------------------------------
// Pomůcky jako v JS

/// `String(x)` z JS nad JSON hodnotou.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.as_f64().map(js_num).unwrap_or_else(|| n.to_string()),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// Číslo jako `${n}` v JS.
pub fn js_num(v: f64) -> String {
    match crate::db::num_json(v) {
        Value::Number(n) => n.to_string(),
        _ => "NaN".into(),
    }
}

/// `text(hodnota)`: řetězec, jinak `JSON.stringify`.
fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// JS pravdivost hodnoty.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `kdy(hodnota)`: „5. 12. 09:05“ (Praha, bez roku).
fn kdy(t: DateTime<Utc>) -> String {
    use chrono::Datelike;
    let p = prague(t);
    format!("{}. {}. {}", p.day(), p.month(), cs_time(p))
}

fn podrobnosti(radky: Vec<String>) -> Vec<String> {
    if radky.len() > UKAZAT {
        let zbytek = radky.len() - UKAZAT;
        let mut out: Vec<String> = radky.into_iter().take(UKAZAT).collect();
        out.push(format!("…a dalších {zbytek}"));
        out
    } else {
        radky
    }
}

/// Částka BigNumber z `raw_*` (Medusa čte `raw_*.value`), jinak ze sloupce.
fn castka(raw: Option<Value>, num: Option<f64>) -> f64 {
    raw.as_ref()
        .and_then(|r| r.get("value"))
        .and_then(|v| match v {
            Value::String(s) => s.parse::<f64>().ok(),
            Value::Number(n) => n.as_f64(),
            _ => None,
        })
        .or(num)
        .unwrap_or(0.0)
}

/// Výsledek `fetch` z Node: text chyby, jak ho uvidí deník.
fn fetch_chyba(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "The operation was aborted due to timeout".into()
    } else {
        "fetch failed".into()
    }
}

fn env_raw(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn bez_lomitek(s: &str) -> String {
    s.trim_end_matches('/').to_string()
}

/// Adresa obchodu jako `STOREFRONT_PUBLIC_URL || MEDUSA_STOREFRONT_URL` bez koncových `/`.
fn obchod_url(ctx: &Ctx) -> String {
    bez_lomitek(ctx.cfg.storefront_public_url.as_deref().unwrap_or(""))
}

/// Text odpovědi zkrácený jako `.slice(0, n)` (UTF-16).
fn js_slice(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    if units.len() <= n {
        s.to_string()
    } else {
        String::from_utf16_lossy(&units[..n])
    }
}

fn status_text(s: reqwest::StatusCode) -> String {
    format!("HTTP {} {}", s.as_u16(), s.canonical_reason().unwrap_or(""))
}

// ---------------------------------------------------------------------------
// Objednávky (společný podklad kontrol plateb, faktur a zásilek)

#[derive(Debug, Default)]
struct Sbirka {
    status: String,
    amount: f64,
    captured: f64,
    providers: Vec<String>,
}

#[derive(Debug, Default)]
struct Objednavka {
    id: String,
    display_id: Option<i64>,
    created_at: Option<DateTime<Utc>>,
    currency_code: Option<String>,
    status: String,
    metadata: Value,
    sbirky: Vec<Sbirka>,
    /// (název, data) metod dopravy aktuální verze.
    doprava: Vec<(String, Value)>,
}

impl Objednavka {
    fn cislo(&self) -> String {
        match self.display_id {
            Some(d) if d != 0 => format!("#{d}"),
            _ => self.id.clone(),
        }
    }
    fn zachyceno(&self) -> f64 {
        self.sbirky.iter().map(|s| s.captured).sum()
    }
}

/// `query.graph({entity: "order", filters: {created_at: {$lt}}, take 200, order created_at DESC})`.
async fn objednavky_pred(ctx: &Ctx, hranice: DateTime<Utc>, doprava: bool) -> Result<Vec<Objednavka>> {
    let rows = sqlx::query(
        r#"select id, display_id, created_at, currency_code, status::text as status, metadata, version
             from "order" where deleted_at is null and created_at < $1 and coalesce(metadata->>'demo', '') <> 'true'
            order by created_at desc limit 200"#,
    )
    .bind(hranice)
    .fetch_all(&ctx.db)
    .await?;
    let mut out: Vec<(Objednavka, i32)> = rows
        .iter()
        .map(|r| {
            (
                Objednavka {
                    id: r.get("id"),
                    display_id: r.try_get::<Option<i32>, _>("display_id").ok().flatten().map(i64::from),
                    created_at: r.get("created_at"),
                    currency_code: r.get("currency_code"),
                    status: r.get::<Option<String>, _>("status").unwrap_or_default(),
                    metadata: r.get::<Option<Value>, _>("metadata").unwrap_or(Value::Null),
                    ..Default::default()
                },
                r.get::<i32, _>("version"),
            )
        })
        .collect();
    let ids: Vec<String> = out.iter().map(|(o, _)| o.id.clone()).collect();
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let sbirky = sqlx::query(
        r#"select l.order_id, pc.id, pc.status::text as status, pc.amount::float8 as amount, pc.raw_amount,
                  pc.captured_amount::float8 as captured, pc.raw_captured_amount,
                  array(select p.provider_id from payment p where p.payment_collection_id = pc.id and p.deleted_at is null) as payments,
                  array(select s.provider_id from payment_session s where s.payment_collection_id = pc.id and s.deleted_at is null) as sessions
             from order_payment_collection l
             join payment_collection pc on pc.id = l.payment_collection_id and pc.deleted_at is null
            where l.deleted_at is null and l.order_id = any($1)"#,
    )
    .bind(&ids)
    .fetch_all(&ctx.db)
    .await?;
    for r in &sbirky {
        let order_id: String = r.get("order_id");
        let mut providers: Vec<String> = r.get::<Vec<String>, _>("payments");
        providers.extend(r.get::<Vec<String>, _>("sessions"));
        let s = Sbirka {
            status: r.get::<Option<String>, _>("status").unwrap_or_default(),
            amount: castka(r.get("raw_amount"), r.get("amount")),
            captured: castka(r.get("raw_captured_amount"), r.get("captured")),
            providers,
        };
        if let Some((o, _)) = out.iter_mut().find(|(o, _)| o.id == order_id) {
            o.sbirky.push(s);
        }
    }
    if doprava {
        let metody = sqlx::query(
            r#"select os.order_id, os.version, m.name, m.data
                 from order_shipping os
                 join order_shipping_method m on m.id = os.shipping_method_id and m.deleted_at is null
                where os.deleted_at is null and os.order_id = any($1)
                order by os.created_at, os.id"#,
        )
        .bind(&ids)
        .fetch_all(&ctx.db)
        .await?;
        for r in &metody {
            let order_id: String = r.get("order_id");
            let version: i32 = r.get("version");
            if let Some((o, v)) = out.iter_mut().find(|(o, _)| o.id == order_id) {
                if *v == version {
                    o.doprava.push((r.get("name"), r.get::<Option<Value>, _>("data").unwrap_or(Value::Null)));
                }
            }
        }
    }
    Ok(out.into_iter().map(|(o, _)| o).collect())
}

fn bez_diakritiky(s: &str) -> String {
    // NFD + zahození diakritiky — jen latinka, která se v názvech objeví.
    const Z: &str = "áäàâãåčćçďéěëèêíïìîľĺňńñóöòôõřŕšśťúůüùûýÿžźżÁÄÀÂÃÅČĆÇĎÉĚËÈÊÍÏÌÎĽĹŇŃÑÓÖÒÔÕŘŔŠŚŤÚŮÜÙÛÝŸŽŹŻ";
    const NA: &str = "aaaaaacccdeeeeeiiiillnnnooooorrsstuuuuuyyzzzAAAAAACCCDEEEEEIIIILLNNNOOOOORRSSTUUUUUYYZZZ";
    s.chars()
        .map(|c| Z.chars().position(|z| z == c).and_then(|i| NA.chars().nth(i)).unwrap_or(c))
        .collect::<String>()
        .to_lowercase()
}

/// `isPersonalPickupOrder` nad metodami dopravy (bez `shipping_option` — kontrola ho nenačítá).
fn osobni_odber(doprava: &[(String, Value)]) -> bool {
    doprava.iter().any(|(name, data)| {
        let code = match data.get("service_code") {
            None | Some(Value::Null) => String::new(),
            Some(v) => js_string(v),
        };
        if !code.is_empty() && code != "PICKUP" {
            return false;
        }
        if data.get("personal_pickup") == Some(&Value::Bool(true)) || code == "PICKUP" {
            return true;
        }
        let nazev = bez_diakritiky(name);
        nazev.contains("osobni") || nazev.contains("odber")
    })
}

/// `cekaNaOdeslani` (s `fulfillment_status` vždy „not_fulfilled“ — viz past v hlavičce).
fn ceka_na_odeslani(o: &Objednavka) -> bool {
    if o.status == "canceled" {
        return false;
    }
    if o.zachyceno() < 0.005 {
        return false;
    }
    if o.doprava.is_empty() {
        return false;
    }
    !osobni_odber(&o.doprava)
}

/// `visiPlatbaComgate`.
fn visi_platba_comgate(o: &Objednavka) -> bool {
    o.status != "canceled"
        && o.sbirky.iter().any(|s| {
            s.status == "authorized" && s.captured < s.amount - 0.005 && s.providers.iter().any(|p| p.starts_with("pp_comgate"))
        })
}

fn objednavek(n: usize) -> String {
    match n {
        1 => "1 objednávka má".into(),
        2..=4 => format!("{n} objednávky mají"),
        _ => format!("{n} objednávek má"),
    }
}

// ---------------------------------------------------------------------------
// Kontroly

async fn databaze(ctx: &Ctx) -> Result<Nalez> {
    let any: Option<String> = sqlx::query_scalar(r#"select id from "order" where deleted_at is null limit 1"#).fetch_optional(&ctx.db).await?;
    Ok(Nalez::ok(if any.is_some() { "odpovídá" } else { "odpovídá (zatím bez objednávek)" }))
}

async fn emaily_zakaznikum(ctx: &Ctx) -> Result<Nalez> {
    let od = ctx.now() - Duration::days(1);
    let rows = sqlx::query(
        r#"select created_at, template, "to" from notification
            where channel = 'email' and status = 'failure' and created_at >= $1 and deleted_at is null
            order by created_at desc limit 50"#,
    )
    .bind(od)
    .fetch_all(&ctx.db)
    .await?;
    if rows.is_empty() {
        return Ok(Nalez::ok("za 24 hodin neselhal ani jeden"));
    }
    let radky = rows
        .iter()
        .map(|r| {
            let created: DateTime<Utc> = r.get("created_at");
            let template: Option<String> = r.get("template");
            let to: Option<String> = r.get("to");
            format!(
                "{} · šablona „{}\" · {}",
                kdy(created),
                template.unwrap_or_else(|| "neznámá".into()),
                to.unwrap_or_else(|| "null".into())
            )
        })
        .collect();
    Ok(Nalez::chyba(
        format!("za 24 hodin se nepodařilo odeslat {} e-mailů zákazníkům", rows.len()),
        podrobnosti(radky),
    ))
}

async fn platby(ctx: &Ctx) -> Result<Nalez> {
    let data = objednavky_pred(ctx, ctx.now() - Duration::hours(LHUTA_ZACHYCENI_H), false).await?;
    let visi: Vec<&Objednavka> = data.iter().filter(|o| visi_platba_comgate(o)).collect();
    if visi.is_empty() {
        return Ok(Nalez::ok("žádná platba kartou nezůstala bez zachycení"));
    }
    let radky = visi
        .iter()
        .map(|o| {
            let s = o.sbirky.iter().find(|s| s.status == "authorized");
            format!(
                "{} · objednáno {} · autorizováno {}, zachyceno {} {}",
                o.cislo(),
                o.created_at.map(kdy).unwrap_or_else(|| "neznámo kdy".into()),
                js_num(s.map(|s| s.amount).unwrap_or(0.0)),
                js_num(s.map(|s| s.captured).unwrap_or(0.0)),
                o.currency_code.clone().unwrap_or_default().to_uppercase()
            )
        })
        .collect();
    Ok(Nalez::chyba(
        format!(
            "{} přes dvě hodiny platbu kartou (ComGate) autorizovanou, ale nezachycenou — typicky nenastavená notifikační URL u ComGate",
            objednavek(visi.len())
        ),
        podrobnosti(radky),
    ))
}

async fn faktury(ctx: &Ctx) -> Result<Nalez> {
    let data = objednavky_pred(ctx, ctx.now() - Duration::minutes(LHUTA_FAKTURY_MIN), false).await?;
    let mut bez_dokladu = vec![];
    let mut s_chybou = vec![];
    for o in &data {
        let meta = &o.metadata;
        for klic in ["idoklad_invoice_error", "idoklad_balance_invoice_error"] {
            if let Some(ch) = meta.get(klic).filter(|v| truthy(v)) {
                s_chybou.push(format!("{} · {klic}: {}", o.cislo(), text(ch)));
            }
        }
        let zachyceno = o.zachyceno();
        if zachyceno < 0.005 {
            continue;
        }
        let ma = ["idoklad_invoice_id", "idoklad_balance_invoice_id"].iter().any(|k| meta.get(*k).is_some_and(truthy));
        if !ma {
            bez_dokladu.push(format!(
                "{} · objednáno {} · zachyceno {} · v metadatech není doklad ani chyba",
                o.cislo(),
                o.created_at.map(kdy).unwrap_or_else(|| "neznámo kdy".into()),
                js_num(zachyceno)
            ));
        }
    }
    if bez_dokladu.is_empty() && s_chybou.is_empty() {
        return Ok(Nalez::ok("každá zaplacená objednávka má doklad"));
    }
    let mut casti = vec![];
    if !bez_dokladu.is_empty() {
        casti.push(format!("{} zaplacených bez faktury", bez_dokladu.len()));
    }
    if !s_chybou.is_empty() {
        casti.push(format!("{} s chybou z iDokladu", s_chybou.len()));
    }
    let zprava = format!(
        "{}. Zkontrolujte i to, že v Nastavení není zapnutý zkušební režim — s ním se nefakturuje záměrně.",
        casti.join(", ")
    );
    let mut vse = bez_dokladu;
    vse.extend(s_chybou);
    Ok(Nalez::chyba(zprava, podrobnosti(vse)))
}

/// `nikdoNeprevzal(faze, jeZakazka)`.
fn nikdo_neprevzal(faze: Option<&str>, je_zakazka: bool) -> bool {
    if je_zakazka {
        return false;
    }
    faze.is_none_or(|f| f.is_empty() || f == "received")
}

async fn zasilky(ctx: &Ctx) -> Result<Nalez> {
    let data = objednavky_pred(ctx, ctx.now() - Duration::days(LHUTA_ODESLANI_D), true).await?;
    let neodeslane: Vec<&Objednavka> = data.iter().filter(|o| ceka_na_odeslani(o)).collect();
    let ids: Vec<String> = neodeslane.iter().map(|o| o.id.clone()).collect();
    let mut faze: Vec<(String, String)> = vec![];
    let mut zakazky: Vec<String> = vec![];
    if !ids.is_empty() {
        for r in sqlx::query("select order_id, stage from merchant_order_state where deleted_at is null and order_id = any($1)")
            .bind(&ids)
            .fetch_all(&ctx.db)
            .await?
        {
            let id: String = r.get("order_id");
            let stage: Option<String> = r.get("stage");
            faze.retain(|(o, _)| *o != id);
            faze.push((id, stage.unwrap_or_default()));
        }
        zakazky = sqlx::query_scalar("select order_id from production_order where deleted_at is null and order_id = any($1)")
            .bind(&ids)
            .fetch_all(&ctx.db)
            .await?;
    }
    let lezi: Vec<&&Objednavka> = neodeslane
        .iter()
        .filter(|o| {
            let f = faze.iter().find(|(id, _)| *id == o.id).map(|(_, s)| s.as_str());
            nikdo_neprevzal(f, zakazky.contains(&o.id))
        })
        .collect();
    let v_praci = neodeslane.len() - lezi.len();
    if lezi.is_empty() {
        return Ok(Nalez::ok(format!(
            "žádná zaplacená zásilka neleží přes dva dny bez povšimnutí{}; osobní odběr se nepočítá",
            if v_praci > 0 { format!(" ({v_praci} má majitelka v práci nebo jde o zakázku)") } else { String::new() }
        )));
    }
    let radky = lezi
        .iter()
        .map(|o| {
            format!(
                "{} · objednáno {} · {}",
                o.cislo(),
                o.created_at.map(kdy).unwrap_or_else(|| "neznámo kdy".into()),
                o.doprava.first().map(|(n, _)| n.clone()).unwrap_or_else(|| "bez způsobu dopravy".into())
            )
        })
        .collect();
    Ok(Nalez::chyba(
        format!(
            "{} zaplacených objednávek leží přes dva dny a nikdo si je nepřevzal (fáze Nové nebo žádná)",
            lezi.len()
        ),
        podrobnosti(radky),
    ))
}

async fn sklad(ctx: &Ctx) -> Result<Nalez> {
    let rows = sqlx::query(
        "select i.id, i.sku,
                exists (select 1 from inventory_level l where l.inventory_item_id = i.id and l.deleted_at is null) as ma
           from inventory_item i where i.deleted_at is null limit 1000",
    )
    .fetch_all(&ctx.db)
    .await?;
    let bez: Vec<String> = rows
        .iter()
        .filter(|r| !r.get::<bool, _>("ma"))
        .map(|r| {
            let sku: Option<String> = r.get("sku");
            format!("{} · bez skladové úrovně", sku.unwrap_or_else(|| r.get("id")))
        })
        .collect();
    if bez.is_empty() {
        return Ok(Nalez::ok(format!("všech {} skladových položek má úroveň", rows.len())));
    }
    Ok(Nalez::chyba(
        format!(
            "{} skladových položek nemá úroveň — prodej takové varianty padá na 404 při dokončení košíku",
            bez.len()
        ),
        podrobnosti(bez),
    ))
}

async fn limit_emailu(ctx: &Ctx) -> Result<Nalez> {
    let now = ctx.now();
    let zacatek = now
        .with_hour(0)
        .and_then(|t| t.with_minute(0))
        .and_then(|t| t.with_second(0))
        .and_then(|t| t.with_nanosecond(0))
        .unwrap_or(now);
    let dnes: i64 = sqlx::query_scalar(
        "select count(*) from (select 1 from notification where channel = 'email' and created_at >= $1 and deleted_at is null limit $2) x",
    )
    .bind(zacatek)
    .bind((DENNI_LIMIT_EMAILU + 50) as i64)
    .fetch_one(&ctx.db)
    .await?;
    let dnes = dnes as usize;
    if dnes >= DENNI_LIMIT_EMAILU {
        return Ok(Nalez::chyba(
            format!(
                "denní limit {DENNI_LIMIT_EMAILU} e-mailů je vyčerpaný (dnes {dnes}) — další e-maily zákazníkům neodejdou"
            ),
            vec![
                "Limit je na účtu Resend a resetuje se o půlnoci UTC.".into(),
                "Do té doby neodejde ani potvrzení objednávky.".into(),
            ],
        ));
    }
    let zbyva = DENNI_LIMIT_EMAILU - dnes;
    if dnes as f64 >= DENNI_LIMIT_EMAILU as f64 * 0.8 {
        return Ok(Nalez::chyba(
            format!("z denních {DENNI_LIMIT_EMAILU} e-mailů zbývá jen {zbyva}"),
            vec![format!("Odesláno dnes: {dnes}.")],
        ));
    }
    Ok(Nalez::ok(format!("odesláno dnes {dnes} ze {DENNI_LIMIT_EMAILU}")))
}

async fn denik(ctx: &Ctx) -> Result<Nalez> {
    let pocet: i64 = sqlx::query_scalar("select count(*) from activity_event where created_at >= $1 and deleted_at is null")
        .bind(ctx.now() - Duration::days(1))
        .fetch_one(&ctx.db)
        .await?;
    if pocet == 0 {
        return Ok(Nalez::chyba(
            "za 24 hodin se nezapsal ani jeden záznam",
            vec!["Buď se v obchodě opravdu nic nestalo, nebo přestal zapisovat sběr v api/middlewares.ts a subscriberu provoz-events.".into()],
        ));
    }
    Ok(Nalez::ok(format!("za 24 hodin {pocet} záznamů")))
}

async fn obchod(ctx: &Ctx) -> Result<Nalez> {
    let zaklad = obchod_url(ctx);
    if zaklad.is_empty() {
        return Ok(Nalez::nenastaveno("chybí STOREFRONT_PUBLIC_URL i MEDUSA_STOREFRONT_URL"));
    }
    let url = format!("{zaklad}/api/healthcheck");
    match ctx.http.get(&url).timeout(StdDuration::from_secs(20)).send().await {
        Err(e) => Ok(Nalez::chyba(format!("{url} neodpověděla"), vec![fetch_chyba(&e)])),
        Ok(r) if !r.status().is_success() => {
            let s = r.status();
            let telo = js_slice(&r.text().await.unwrap_or_default(), 400);
            Ok(Nalez::chyba(
                format!("{url} odpovídá {}", s.as_u16()),
                vec![status_text(s), if telo.is_empty() { "(prázdná odpověď)".into() } else { telo }],
            ))
        }
        Ok(_) => Ok(Nalez::ok("odpovídá")),
    }
}

const MENY_OBCHODU: [&str; 2] = ["czk", "eur"];

async fn meny(ctx: &Ctx) -> Result<Nalez> {
    let store: Option<String> = sqlx::query_scalar("select id from store where deleted_at is null limit 1").fetch_optional(&ctx.db).await?;
    let mut nabizene: Vec<(String, bool)> = vec![];
    if let Some(store) = &store {
        for r in sqlx::query("select currency_code, is_default from store_currency where store_id = $1 and deleted_at is null")
            .bind(store)
            .fetch_all(&ctx.db)
            .await?
        {
            let kod: Option<String> = r.get("currency_code");
            nabizene.push((kod.unwrap_or_default().to_lowercase(), r.get::<Option<bool>, _>("is_default").unwrap_or(false)));
        }
    }
    let mut spatne = vec![];
    for (kod, _) in &nabizene {
        if !MENY_OBCHODU.contains(&kod.trim()) {
            spatne.push(format!("obchod má zapnutou měnu {} — vypněte ji v Nastavení → Store", kod.to_uppercase()));
        }
    }
    if let Some((kod, _)) = nabizene.iter().find(|(_, v)| *v) {
        if kod != "czk" {
            spatne.push(format!(
                "výchozí měna obchodu je {}, ne CZK — kurzy ČNB se počítají od koruny, takže se cizí ceny přestanou přepočítávat",
                kod.to_uppercase()
            ));
        }
    }
    let regiony = sqlx::query(
        "select r.name, r.currency_code,
                (select count(*) from region_country c where c.region_id = r.id and c.deleted_at is null) as zeme
           from (select * from region where deleted_at is null limit 100) r",
    )
    .fetch_all(&ctx.db)
    .await?;
    for r in &regiony {
        let zeme: i64 = r.get("zeme");
        let kod = r.get::<Option<String>, _>("currency_code").unwrap_or_default().to_lowercase();
        if zeme > 0 && !MENY_OBCHODU.contains(&kod.trim()) {
            let name: Option<String> = r.get("name");
            spatne.push(format!(
                "region {} účtuje v {} ({zeme} zemí)",
                name.unwrap_or_else(|| "null".into()),
                kod.to_uppercase()
            ));
        }
    }
    if spatne.is_empty() {
        return Ok(Nalez::ok("obchod i regiony účtují jen v CZK a EUR"));
    }
    Ok(Nalez::chyba(
        "obchod počítá i s jinou měnou než CZK a EUR — ComGate ani iDoklad na ni nemají účet, takže platba i doklad skončí v cizí měně bez pokrytí",
        podrobnosti(spatne),
    ))
}

async fn obnova_katalogu(ctx: &Ctx) -> Result<Nalez> {
    let zaklad = obchod_url(ctx);
    if zaklad.is_empty() {
        return Ok(Nalez::nenastaveno("chybí STOREFRONT_PUBLIC_URL i MEDUSA_STOREFRONT_URL"));
    }
    let Some(tajemstvi) = env_raw("REVALIDATE_SECRET") else {
        return Ok(Nalez::chyba(
            "chybí REVALIDATE_SECRET — obchod se po změnách v administraci neobnoví",
            vec![
                "Tajemství musí být STEJNÉ na backendu i na obchodě.".into(),
                "Bez něj obchod ukazuje staré ceny, názvy i fotky, dokud cache sama nevyprší.".into(),
            ],
        ));
    };
    let url = format!("{zaklad}/api/revalidate");
    let r = ctx
        .http
        .post(&url)
        .header("content-type", "application/json")
        .header("x-revalidate-secret", tajemstvi)
        .body(r#"{"paths":[]}"#)
        .timeout(StdDuration::from_secs(20))
        .send()
        .await;
    match r {
        Err(e) => Ok(Nalez::chyba(format!("{url} neodpověděla"), vec![fetch_chyba(&e)])),
        Ok(r) if !r.status().is_success() => {
            let s = r.status();
            let telo = js_slice(&r.text().await.unwrap_or_default(), 300);
            let prvni = match s.as_u16() {
                401 => "Tajemství se neshoduje — backend a obchod mají každý jiné.".into(),
                404 => "Na téhle adrese obchod nestojí (404). Ukazuje STOREFRONT_PUBLIC_URL na starý web?".into(),
                _ => status_text(s),
            };
            Ok(Nalez::chyba(
                format!("{url} odpovídá {}", s.as_u16()),
                vec![prvni, if telo.is_empty() { "(prázdná odpověď)".into() } else { telo }],
            ))
        }
        Ok(_) => Ok(Nalez::ok("obchod obnovu přijímá")),
    }
}

/// `ctePrimoZBackendu(backendObchodu, verejnaAdresa, env)`.
pub fn cte_primo_z_backendu(backend_obchodu: &str, verejna: &str, railway_private: Option<&str>) -> bool {
    if backend_obchodu == verejna {
        return true;
    }
    let Ok(u) = url::Url::parse(backend_obchodu) else { return false };
    let hostitel = u.host_str().unwrap_or("").to_lowercase();
    if !hostitel.ends_with(".railway.internal") {
        return false;
    }
    match railway_private.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
        Some(s) => hostitel == s,
        None => true,
    }
}

async fn parovani(ctx: &Ctx) -> Result<Nalez> {
    let tajemstvi = env_raw("SERVICE_PAIR_SECRET").or_else(|| env_raw("REVALIDATE_SECRET")).unwrap_or_default();
    let obchod_url = obchod_url(ctx);
    let ja_url = bez_lomitek(&env_raw("BACKEND_PUBLIC_URL").unwrap_or_default());
    if tajemstvi.is_empty() {
        return Ok(Nalez::chyba(
            "chybí SERVICE_PAIR_SECRET i REVALIDATE_SECRET",
            vec![
                "Tajemství musí být STEJNÉ na backendu i na obchodě.".into(),
                "Bez něj nejde ověřit, že si služby rozumí — a obchod se po změnách v administraci neobnoví.".into(),
            ],
        ));
    }
    if obchod_url.is_empty() {
        return Ok(Nalez::nenastaveno("chybí STOREFRONT_PUBLIC_URL"));
    }
    let url = format!("{obchod_url}/api/parovani");
    let r = match ctx.http.get(&url).header("x-pair-secret", tajemstvi).timeout(StdDuration::from_secs(20)).send().await {
        Err(e) => return Ok(Nalez::chyba(format!("{url} neodpověděla"), vec![fetch_chyba(&e)])),
        Ok(r) => r,
    };
    if !r.status().is_success() {
        let s = r.status();
        let telo = js_slice(&r.text().await.unwrap_or_default(), 300);
        let prvni = match s.as_u16() {
            401 => "Tajemství se neshoduje — každá služba má jiné.".into(),
            404 => "Na téhle adrese obchod nestojí. Ukazuje STOREFRONT_PUBLIC_URL na starý web?".into(),
            _ => status_text(s),
        };
        return Ok(Nalez::chyba(
            format!("{url} odpovídá {}", s.as_u16()),
            vec![prvni, if telo.is_empty() { "(prázdná odpověď)".into() } else { telo }],
        ));
    }
    let hlaseni: Value = r.text().await.ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    if !truthy(&hlaseni) {
        return Ok(Nalez::chyba(format!("{url} nevrátila čitelnou odpověď"), vec![]));
    }
    let mut nesoulady = vec![];
    let ja = hlaseni.get("ja").cloned().unwrap_or(Value::Null);
    if truthy(&ja) && ja != Value::String(obchod_url.clone()) {
        nesoulady.push(format!("Backend klepe na {obchod_url}, ale obchod se vydává za {}.", js_string(&ja)));
    }
    let backend = hlaseni.get("backend").cloned().unwrap_or(Value::Null);
    if !ja_url.is_empty() && truthy(&backend) {
        let b = js_string(&backend);
        if !cte_primo_z_backendu(&b, &ja_url, std::env::var("RAILWAY_PRIVATE_DOMAIN").ok().as_deref()) {
            nesoulady.push(format!("Obchod čte z {b}, ale backend se vydává za {ja_url}."));
        }
    }
    if env_raw("REVALIDATE_SECRET").is_none() {
        nesoulady.push("Backend nemá REVALIDATE_SECRET — nemá čím klepnout.".into());
    }
    if hlaseni.get("revalidace") == Some(&Value::Bool(false)) {
        nesoulady.push("Obchod nemá REVALIDATE_SECRET — obnovu katalogu odmítne.".into());
    }
    if !nesoulady.is_empty() {
        return Ok(Nalez::chyba(format!("služby si nerozumí ({})", nesoulady.len()), nesoulady));
    }
    Ok(Nalez::ok("adresy i tajemství sedí"))
}

/// `najdiChybyZarazeni(nactiZarazeni())`.
async fn zarazeni(ctx: &Ctx) -> Result<Nalez> {
    let vyrobky = sqlx::query("select id, title, status::text as status, collection_id from product where deleted_at is null")
        .fetch_all(&ctx.db)
        .await?;
    let vazby = sqlx::query(
        "select x.product_id, x.product_category_id from product_category_product x
           join product_category c on c.id = x.product_category_id where c.deleted_at is null",
    )
    .fetch_all(&ctx.db)
    .await?;
    let kategorie = sqlx::query("select id, name, is_active, is_internal, metadata from product_category where deleted_at is null")
        .fetch_all(&ctx.db)
        .await?;
    let kolekce: Vec<String> = sqlx::query_scalar("select id from product_collection where deleted_at is null").fetch_all(&ctx.db).await?;
    let kanaly: Vec<String> = sqlx::query_scalar("select product_id from product_sales_channel where deleted_at is null").fetch_all(&ctx.db).await?;
    let smazane: i64 = sqlx::query_scalar(
        "select count(*) from product_category_product x join product_category c on c.id = x.product_category_id where c.deleted_at is not null",
    )
    .fetch_one(&ctx.db)
    .await?;

    struct Kat {
        id: String,
        name: String,
        aktivni: bool,
        interni: bool,
        kolekce: Option<String>,
    }
    let kat: Vec<Kat> = kategorie
        .iter()
        .map(|r| {
            let meta: Option<Value> = r.get("metadata");
            Kat {
                id: r.get("id"),
                name: r.get("name"),
                aktivni: r.get::<Option<bool>, _>("is_active").unwrap_or(false),
                interni: r.get::<Option<bool>, _>("is_internal").unwrap_or(false),
                kolekce: meta
                    .as_ref()
                    .and_then(|m| m.get("collection_id"))
                    .filter(|v| truthy(v))
                    .map(js_string),
            }
        })
        .collect();

    let mut chyby = vec![];
    let mut publikovanych = 0;
    for v in &vyrobky {
        let status: String = v.get("status");
        if status != "published" {
            continue;
        }
        publikovanych += 1;
        let id: String = v.get("id");
        let title: String = v.get("title");
        let collection_id: Option<String> = v.get("collection_id");
        let jeho: Vec<&Kat> = vazby
            .iter()
            .filter(|r| r.get::<String, _>("product_id") == id)
            .filter_map(|r| {
                let k: String = r.get("product_category_id");
                kat.iter().find(|x| x.id == k)
            })
            .collect();
        if !kanaly.contains(&id) {
            chyby.push(format!("{title} · publikovaný bez prodejního kanálu — obchod ho nevidí"));
        }
        let ma_kolekci = collection_id.as_deref().is_some_and(|c| !c.is_empty());
        if !ma_kolekci && !jeho.iter().any(|k| k.kolekce.is_some()) {
            chyby.push(format!("{title} · publikovaný, ale v žádné kolekci — v nabídce obchodu není"));
        }
        if let Some(c) = collection_id.as_deref().filter(|c| !c.is_empty()) {
            if !kolekce.iter().any(|k| k == c) {
                chyby.push(format!("{title} · hlavní kolekce je smazaná"));
            }
        }
        for k in &jeho {
            if k.kolekce.is_none() {
                chyby.push(format!("{title} · kategorie „{}\" nepatří žádné kolekci — v menu obchodu není", k.name));
            }
            if !k.aktivni || k.interni {
                chyby.push(format!("{title} · kategorie „{}\" je vypnutá — obchod v ní výrobek neukáže", k.name));
            }
        }
    }
    if smazane > 0 {
        chyby.push(format!("vazby na smazané kategorie · {smazane} (uklidí je hodinová úloha)"));
    }
    if chyby.is_empty() {
        return Ok(Nalez::ok(format!(
            "všech {publikovanych} publikovaných výrobků je v kolekci a obchod je ukáže"
        )));
    }
    Ok(Nalez::chyba(
        format!(
            "{} problémů se zařazením — výrobky, které obchod neukáže tam, kde je majitelka čeká",
            chyby.len()
        ),
        podrobnosti(chyby),
    ))
}

// --- Účet Resend (`lib/resend-ucet.ts`) -----------------------------------

/// Domény obchodu → id v produkčním účtu Resend (`PRODUKCNI_DOMENY_RESEND`, zatím prázdné).
const PRODUKCNI_DOMENY_RESEND: &[(&str, &str)] = &[];

/// `domenaOdesilatele`.
fn domena_odesilatele(from: &str) -> Option<String> {
    let adresa = Regex::new(r"<([^>]+)>")
        .expect("regex")
        .captures(from)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
        .unwrap_or_else(|| from.to_string());
    adresa.split('@').nth(1).map(|d| d.trim().to_lowercase()).filter(|d| !d.is_empty())
}

/// `posudUcetResend`.
fn posud_ucet_resend(from: &str, domeny: &[Value], ocekavane_id: Option<&str>) -> Nalez {
    let Some(domena) = domena_odesilatele(from) else {
        return Nalez::nenastaveno("není nastavený odesílatel (RESEND_FROM_EMAIL)");
    };
    let name = |d: &Value| d.get("name").and_then(Value::as_str).map(str::to_lowercase);
    let Some(v_uctu) = domeny.iter().find(|d| name(d).as_deref() == Some(domena.as_str())) else {
        let seznam = domeny
            .iter()
            .map(|d| match d.get("name") {
                None | Some(Value::Null) => String::new(),
                Some(v) => js_string(v),
            })
            .collect::<Vec<_>>()
            .join(", ");
        return Nalez::chyba(
            format!("klíč Resend patří účtu, kde doména {domena} vůbec není — e-maily neodejdou (HTTP 403)"),
            vec![
                format!("Domény v účtu: {}.", if seznam.is_empty() { "žádné".into() } else { seznam }),
                "Zkontrolujte RESEND_API_KEY a RESEND_FROM_EMAIL v Railway (Backend).".into(),
            ],
        );
    };
    let status = v_uctu.get("status").map(js_string).unwrap_or_else(|| "undefined".into());
    if status != "verified" {
        return Nalez::chyba(
            format!("doména {domena} není v účtu Resend ověřená (stav „{status}\") — e-maily neodejdou (HTTP 403)"),
            vec!["V Resendu → Domains zkontrolujte DNS záznamy a dejte Verify.".into()],
        );
    }
    let ocekavane = ocekavane_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| PRODUKCNI_DOMENY_RESEND.iter().find(|(d, _)| *d == domena).map(|(_, id)| id.to_string()));
    let id = v_uctu.get("id").map(js_string).unwrap_or_default();
    if let Some(oc) = &ocekavane {
        if id != *oc {
            return Nalez::chyba(
                format!(
                    "e-maily jdou přes JINÝ účet Resend, než je produkční (třeba testovací) — doména {domena} tam má id {}…, produkční {}…",
                    js_slice(&id, 8),
                    js_slice(oc, 8)
                ),
                vec![
                    "V produkčním účtu je pak nevidíte a podle jeho DNS se nepodepisují.".into(),
                    "Opravte RESEND_API_KEY v Railway (Backend i Storefront) a nasaďte znovu.".into(),
                    "Když jde o zamýšlený přechod účtu, dejte nové id do RESEND_DOMAIN_ID.".into(),
                ],
            );
        }
    }
    Nalez::ok(format!(
        "{domena} posílá {}, doména ověřená",
        if ocekavane.is_some() { "produkční účet" } else { "účet za klíčem" }
    ))
}

/// `zkontrolujUcetResend` — `GET {RESEND_API_URL|https://api.resend.com}/domains`. Nikdy nevyhodí.
async fn ucet_emailu(ctx: &Ctx) -> Result<Nalez> {
    let Some(klic) = std::env::var("RESEND_API_KEY").ok().map(|k| k.trim().to_string()).filter(|k| !k.is_empty()) else {
        return Ok(Nalez::nenastaveno("není nastavený klíč Resend (RESEND_API_KEY)"));
    };
    let from = env_raw("RESEND_FROM_EMAIL").or_else(|| env_raw("RESEND_FROM")).unwrap_or_default();
    if env_raw("RESEND_BASE_URL").is_some_and(|b| !b.contains("api.resend.com")) {
        return Ok(Nalez::nenastaveno("e-maily jdou do zachytávače (sandbox), účet se neověřuje"));
    }
    let base = bez_lomitek(&env_raw("RESEND_API_URL").unwrap_or_else(|| "https://api.resend.com".into()));
    let r = ctx
        .http
        .get(format!("{base}/domains"))
        .header("authorization", format!("Bearer {klic}"))
        .timeout(StdDuration::from_secs(10))
        .send()
        .await;
    let r = match r {
        Err(e) => return Ok(Nalez::ok(format!("účet teď nejde ověřit ({}), zkusí se znovu", fetch_chyba(&e)))),
        Ok(r) => r,
    };
    let ok = r.status().is_success();
    let status = r.status().as_u16();
    let telo: Value = r.text().await.ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    if !ok {
        let duvod = match telo.get("message") {
            None | Some(Value::Null) => "bez důvodu".into(),
            Some(v) => js_string(v),
        };
        return Ok(Nalez::chyba(format!("Resend odmítl klíč (HTTP {status}: {duvod}) — e-maily neodejdou"), vec![]));
    }
    let domeny = telo.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
    Ok(posud_ucet_resend(&from, &domeny, env_raw("RESEND_DOMAIN_ID").as_deref()))
}

// ---------------------------------------------------------------------------
// Běh kontrol (`index.ts`)

/// Všechny kontroly v pořadí souhrnu (`KONTROLY`).
pub async fn spust_kontroly(ctx: &Ctx) -> Vec<Vysledek> {
    let mut out = vec![];
    macro_rules! k {
        ($klic:literal, $nazev:literal, $f:ident) => {{
            let n = $f(ctx).await.unwrap_or_else(|e| Nalez {
                stav: "chyba",
                zprava: "kontrola sama spadla".into(),
                detail: std::iter::once(e.to_string())
                    .chain(Some(e.chain().skip(1).take(4).map(|c| c.to_string()).collect::<Vec<_>>().join("\n")).filter(|s| !s.is_empty()))
                    .collect(),
            });
            out.push(Vysledek { klic: $klic, nazev: $nazev, stav: n.stav, zprava: n.zprava, detail: n.detail });
        }};
    }
    k!("databaze", "Databáze a dotazy", databaze);
    k!("obchod", "Obchod (web)", obchod);
    k!("platby", "Platby", platby);
    k!("faktury", "Faktury v iDokladu", faktury);
    k!("emaily", "E-maily zákazníkům", emaily_zakaznikum);
    k!("ucet-emailu", "Účet pro e-maily (Resend)", ucet_emailu);
    k!("limit-emailu", "Denní limit e-mailů", limit_emailu);
    k!("zasilky", "Odeslání zásilek", zasilky);
    k!("sklad", "Skladové úrovně", sklad);
    k!("zarazeni", "Zařazení výrobků", zarazeni);
    k!("meny", "Měny obchodu", meny);
    k!("obnova-katalogu", "Obnova katalogu v obchodě", obnova_katalogu);
    k!("parovani", "Spárování služeb", parovani);
    k!("denik", "Provozní deník", denik);
    out
}

/// `ohlasKontroly` — alarm ke každé rozbité kontrole; vrací počet zařazených.
pub async fn ohlas_kontroly(ctx: &Ctx, vysledky: &[Vysledek]) -> usize {
    let mut poslano = 0;
    for v in vysledky.iter().filter(|v| v.stav == "chyba") {
        let mut podpis = vec![v.zprava.clone()];
        podpis.extend(v.detail.iter().cloned());
        let ok = hlidka::posli_alarm(
            ctx,
            &Podnet {
                klic: v.klic.into(),
                nazev: v.nazev.into(),
                zprava: v.zprava.clone(),
                detail: v.detail.clone(),
                podpis: Some(podpis),
                ceho_se_tyka: None,
            },
            ctx.now(),
        )
        .await;
        if ok {
            poslano += 1;
        }
    }
    poslano
}

/// `watch-provoz` (*/15 * * * *).
pub async fn watch_provoz(ctx: &Ctx) -> Result<()> {
    let vysledky = spust_kontroly(ctx).await;
    let chyby: Vec<&Vysledek> = vysledky.iter().filter(|v| v.stav == "chyba").collect();
    if chyby.is_empty() {
        tracing::info!("[provoz] {} kontrol, vše v pořádku", vysledky.len());
        return Ok(());
    }
    let poslano = ohlas_kontroly(ctx, &vysledky).await;
    tracing::warn!(
        "[provoz] nefunguje: {} — zařazeno do souhrnu: {poslano}",
        chyby.iter().map(|c| c.nazev).collect::<Vec<_>>().join(", ")
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Texty souhrnu (`zprava.ts`, `denik.ts`)

fn vec_nefunguje(n: usize) -> String {
    match n {
        1 => "1 věc nefunguje".into(),
        2..=4 => format!("{n} věci nefungují"),
        _ => format!("{n} věcí nefunguje"),
    }
}

const DO_CHATU: &str =
    "Tenhle e-mail můžete celý vložit do chatu s Claudem — jsou v něm všechna čísla, podle kterých se to dá dohledat.";

pub fn predmet_souhrnu(vysledky: &[Vysledek], kdy: DateTime<Utc>) -> String {
    let chyby = vysledky.iter().filter(|v| v.stav == "chyba").count();
    let den = cs_date(prague(kdy));
    if chyby > 0 {
        format!("Provozní souhrn {den} — {}", vec_nefunguje(chyby))
    } else {
        format!("Provozní souhrn {den} — všechno funguje")
    }
}

pub fn text_souhrnu(vysledky: &[Vysledek]) -> String {
    let chyby: Vec<&Vysledek> = vysledky.iter().filter(|v| v.stav == "chyba").collect();
    let nenastaveno: Vec<&Vysledek> = vysledky.iter().filter(|v| v.stav == "nenastaveno").collect();
    let mut radky: Vec<String> = vec![];
    if !chyby.is_empty() {
        radky.push(format!("Pozor: {}. Podrobnosti ke každé z nich přišly v souhrnu chyb.", vec_nefunguje(chyby.len())));
        radky.push(String::new());
        for c in &chyby {
            radky.push(format!("✗ {} — {}", c.nazev, c.zprava));
            for p in &c.detail {
                radky.push(format!("    · {p}"));
            }
        }
        radky.push(String::new());
    } else {
        radky.push("Dnes neselhalo nic. Co je zkontrolované:".into());
        radky.push(String::new());
    }
    for ok in vysledky.iter().filter(|v| v.stav == "ok") {
        radky.push(format!("✓ {} — {}", ok.nazev, ok.zprava));
    }
    if !nenastaveno.is_empty() {
        radky.push(String::new());
        radky.push("Nekontroluje se (chybí nastavení):".into());
        for p in &nenastaveno {
            radky.push(format!("– {} — {}", p.nazev, p.zprava));
        }
    }
    radky.push(String::new());
    radky.push(if chyby.is_empty() {
        "Kdyby něco selhalo, přijde souhrn chyb nejpozději do 4 hodin.".into()
    } else {
        DO_CHATU.into()
    });
    radky.join("\n")
}

/// Řádek deníku (`ZaznamProvozu`).
#[derive(Clone, Debug)]
pub struct Zaznam {
    pub kind: String,
    pub action: String,
    pub status: String,
    pub summary: Option<String>,
    pub detail: Value,
    pub ref_type: Option<String>,
    pub ref_id: Option<String>,
}

const PORADI: &[&str] = &[
    "platba", "faktura", "objednavka", "zakazka", "reklamace", "poukaz", "kurz", "email", "prihlaseni", "obchod", "admin", "uloha", "web",
];

fn nazev_druhu(druh: &str) -> String {
    match druh {
        "platba" => "Platby",
        "faktura" => "Faktury",
        "email" => "E-maily",
        "objednavka" => "Objednávky",
        "zakazka" => "Zakázky",
        "reklamace" => "Reklamace a vrácení",
        "poukaz" => "Dárkové poukazy",
        "kurz" => "Kurzy",
        "prihlaseni" => "Přihlášení v obchodě",
        "admin" => "Změny v administraci",
        "obchod" => "Nákupní cesta",
        "uloha" => "Úlohy na pozadí",
        "web" => "Chyby webu",
        other => other,
    }
    .to_string()
}

/// `localeCompare(…, "cs")` pro názvy druhů (přibližně: bez ohledu na velikost, malá dřív).
fn cs_compare(a: &str, b: &str) -> std::cmp::Ordering {
    bez_diakritiky(a).cmp(&bez_diakritiky(b)).then_with(|| b.cmp(a))
}

/// `soucty(zaznamy)` → (druh, název, ok, chyby).
pub(crate) fn soucty(zaznamy: &[Zaznam]) -> Vec<(String, String, usize, usize)> {
    let mut mapa: Vec<(String, usize, usize)> = vec![];
    for z in zaznamy.iter().filter(|z| z.kind != "alarm") {
        let i = match mapa.iter().position(|(k, _, _)| *k == z.kind) {
            Some(i) => i,
            None => {
                mapa.push((z.kind.clone(), 0, 0));
                mapa.len() - 1
            }
        };
        if z.status == "chyba" {
            mapa[i].2 += 1;
        } else {
            mapa[i].1 += 1;
        }
    }
    let mut out: Vec<(String, String, usize, usize)> = mapa.into_iter().map(|(k, ok, ch)| (k.clone(), nazev_druhu(&k), ok, ch)).collect();
    out.sort_by(|a, b| {
        let ia = PORADI.iter().position(|p| *p == a.0);
        let ib = PORADI.iter().position(|p| *p == b.0);
        match (ia, ib) {
            (Some(x), Some(y)) => x.cmp(&y),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => cs_compare(&a.1, &b.1),
        }
    });
    out
}

/// `nejcastejsiAkce(zaznamy, druh, 3)`.
fn nejcastejsi_akce(zaznamy: &[Zaznam], druh: &str) -> Vec<String> {
    let mut mapa: Vec<(String, usize)> = vec![];
    for z in zaznamy.iter().filter(|z| z.kind == druh) {
        match mapa.iter_mut().find(|(a, _)| *a == z.action) {
            Some(x) => x.1 += 1,
            None => mapa.push((z.action.clone(), 1)),
        }
    }
    mapa.sort_by(|a, b| b.1.cmp(&a.1));
    mapa.into_iter().take(3).map(|(a, n)| format!("{a} ({n}×)")).collect()
}

/// `selhani(zaznamy, 20)`.
fn selhani(zaznamy: &[Zaznam]) -> Vec<String> {
    let radky: Vec<String> = zaznamy
        .iter()
        .filter(|z| z.kind != "alarm" && z.status == "chyba")
        .map(|z| {
            let pick = |k: &str| z.detail.as_object().and_then(|d| d.get(k)).filter(|v| !v.is_null()).cloned();
            let duvod = pick("chyba").or_else(|| pick("stav"));
            let duvod_text = duvod.as_ref().map(js_string).unwrap_or_default();
            let popis = z.summary.as_ref().filter(|s| !s.is_empty() && duvod_text != **s);
            let mut s = format!("{} · {}", nazev_druhu(&z.kind), z.action);
            if let Some(id) = z.ref_id.as_ref().filter(|s| !s.is_empty()) {
                s.push_str(&format!(" · {} {id}", z.ref_type.clone().unwrap_or_else(|| "ref".into())));
            }
            if duvod.as_ref().is_some_and(truthy) {
                s.push_str(&format!(" · {duvod_text}"));
            }
            if let Some(p) = popis {
                s.push_str(&format!(" · {p}"));
            }
            s
        })
        .collect();
    if radky.len() > 20 {
        let zbytek = radky.len() - 20;
        let mut out: Vec<String> = radky.into_iter().take(20).collect();
        out.push(format!("…a dalších {zbytek}"));
        out
    } else {
        radky
    }
}

/// `textDeniku(zaznamy)`.
pub fn text_deniku(zaznamy: &[Zaznam]) -> String {
    if zaznamy.is_empty() {
        return "Za celý den se nezapsala ani jedna akce. Buď byl obchod opravdu bez provozu, nebo přestal zapisovat sběr — viz kontrola Provozní deník.".into();
    }
    let mut radky = vec![];
    for (druh, nazev, ok, chyby) in soucty(zaznamy) {
        let mut casti = vec![format!("{ok}× proběhlo")];
        if chyby > 0 {
            casti.push(format!("{chyby}× selhalo"));
        }
        radky.push(format!("{} {nazev} — {}", if chyby > 0 { "✗" } else { "✓" }, casti.join(", ")));
        let akce = nejcastejsi_akce(zaznamy, &druh);
        if !akce.is_empty() {
            radky.push(format!("    {}", akce.join(" · ")));
        }
    }
    let ch = selhani(zaznamy);
    if !ch.is_empty() {
        radky.push(String::new());
        radky.push("Co selhalo:".into());
        for r in ch {
            radky.push(format!("· {r}"));
        }
    }
    radky.join("\n")
}

/// `zaznamyZa(od, do)` — deník bez účetnictví fronty, nejnovější první.
async fn zaznamy_za(ctx: &Ctx, od: DateTime<Utc>, do_kdy: DateTime<Utc>) -> Vec<Zaznam> {
    let r = sqlx::query(
        "select kind, action, status, summary, detail, ref_type, ref_id from activity_event
          where created_at >= $1 and created_at <= $2 and kind <> 'alarm' and deleted_at is null
          order by created_at desc limit 5000",
    )
    .bind(od)
    .bind(do_kdy)
    .fetch_all(&ctx.db)
    .await;
    match r {
        Ok(rows) => rows
            .iter()
            .map(|r| Zaznam {
                kind: r.get("kind"),
                action: r.get("action"),
                status: r.get("status"),
                summary: r.get("summary"),
                detail: r.get::<Option<Value>, _>("detail").unwrap_or(Value::Null),
                ref_type: r.get("ref_type"),
                ref_id: r.get("ref_id"),
            })
            .collect(),
        Err(e) => {
            tracing::warn!("[provoz] deník se nepodařilo přečíst: {e}");
            vec![]
        }
    }
}

/// `send-provozni-souhrn` (0 20 * * *) — večerní souhrn vývojáři.
pub async fn send_provozni_souhrn(ctx: &Ctx) -> Result<()> {
    let (dev, owner) = settings::notification_addresses(&ctx.db, &ctx.env).await;
    if notify::resolve_recipient(Audience::Dev, &dev, &owner).is_none() {
        tracing::info!(
            "[provoz] souhrn se neodesílá: není nastavená vývojářská adresa (Nastavení → E-maily, ani env DEV_NOTIFICATION_EMAIL)."
        );
        return Ok(());
    }
    let kdy = ctx.now();
    let vysledky = spust_kontroly(ctx).await;
    let zaznamy = zaznamy_za(ctx, kdy - Duration::days(1), kdy).await;
    let (od, polozky) = hlidka::nevyrizene(ctx, kdy).await?;
    let skupiny = hlidka::seskup(&polozky);

    let mut telo: Vec<String> = vec![];
    if !skupiny.is_empty() {
        telo.push("CO SE POKAZILO OD MINULÉHO SOUHRNU".into());
        telo.push(String::new());
        telo.push(hlidka::text_fronty(&skupiny, od, kdy));
        telo.push(String::new());
    }
    telo.push("CO SE DNES STALO".into());
    telo.push(String::new());
    telo.push(text_deniku(&zaznamy));
    telo.push(String::new());
    telo.push("CO JE ZKONTROLOVANÉ".into());
    telo.push(String::new());
    telo.push(text_souhrnu(&vysledky));

    notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key: format!("mn:hlidkasouhrn:{}", prague_day(kdy)),
            title: predmet_souhrnu(&vysledky, kdy),
            description: Some(telo.join("\n")),
            audience: Some(Audience::Dev),
            email: true,
            souhrn: true,
            ..Default::default()
        },
    )
    .await?;
    hlidka::oznac_odeslano(ctx, od, kdy, skupiny.len(), polozky.len()).await?;
    uklid_deniku(ctx).await;
    Ok(())
}

/// Smaže záznamy deníku starší než 30 dní (nejvýš 5000 naráz). Selhání nic neshodí.
async fn uklid_deniku(ctx: &Ctx) {
    let r = sqlx::query(
        "delete from activity_event where id in
           (select id from activity_event where created_at < $1 and deleted_at is null limit 5000)",
    )
    .bind(ctx.now() - Duration::days(30))
    .execute(&ctx.db)
    .await;
    match r {
        Ok(r) if r.rows_affected() > 0 => tracing::info!("[provoz] úklid deníku: smazáno {} starých záznamů", r.rows_affected()),
        Ok(_) => {}
        Err(e) => tracing::warn!("[provoz] úklid deníku se nepovedl: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pickup_rules_like_personal_pickup_ts() {
        assert!(osobni_odber(&[("Osobní odběr".into(), json!({}))]));
        assert!(osobni_odber(&[("x".into(), json!({"personal_pickup": true}))]));
        // Kód služby dopravce přebíjí příznak odběru.
        assert!(!osobni_odber(&[("Osobní odběr".into(), json!({"personal_pickup": true, "service_code": "DR"}))]));
        assert!(!osobni_odber(&[("Česká pošta".into(), json!({}))]));
    }

    #[test]
    fn resend_account_verdicts() {
        let d = vec![json!({"id": "abcdefghij", "name": "obchod.test", "status": "verified"})];
        assert_eq!(posud_ucet_resend("Obchod <info@Obchod.test>", &d, None).zprava, "obchod.test posílá účet za klíčem, doména ověřená");
        assert_eq!(posud_ucet_resend("", &d, None).stav, "nenastaveno");
        let jiny = posud_ucet_resend("info@obchod.test", &d, Some("zzzzzzzzzz"));
        assert!(jiny.zprava.contains("id abcdefgh…, produkční zzzzzzzz…"), "{}", jiny.zprava);
        assert!(posud_ucet_resend("info@jiny.test", &d, None).detail[0].contains("Domény v účtu: obchod.test."));
    }

    #[test]
    fn railway_private_backend() {
        assert!(cte_primo_z_backendu("https://a.test", "https://a.test", None));
        assert!(cte_primo_z_backendu("http://backend.railway.internal:9000", "https://a.test", None));
        assert!(!cte_primo_z_backendu("http://x.railway.internal", "https://a.test", Some("backend.railway.internal")));
        assert!(!cte_primo_z_backendu("nic", "https://a.test", None));
    }

    #[test]
    fn diary_text_counts_kinds_in_order() {
        let z = |kind: &str, action: &str, status: &str, summary: Option<&str>, detail: Value| Zaznam {
            kind: kind.into(),
            action: action.into(),
            status: status.into(),
            summary: summary.map(String::from),
            detail,
            ref_type: None,
            ref_id: None,
        };
        let t = text_deniku(&[
            z("uloha", "job:a", "ok", None, Value::Null),
            z("platba", "capture", "chyba", Some("odpověď 400"), json!({"chyba": "odpověď 400"})),
            z("platba", "capture", "ok", None, Value::Null),
        ]);
        assert_eq!(
            t,
            "✗ Platby — 1× proběhlo, 1× selhalo\n    capture (2×)\n✓ Úlohy na pozadí — 1× proběhlo\n    job:a (1×)\n\nCo selhalo:\n· Platby · capture · odpověď 400"
        );
    }
}
