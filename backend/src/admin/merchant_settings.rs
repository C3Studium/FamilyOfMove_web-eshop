//! Nastavení obchodu (`store.metadata.merchant_settings`) jako `lib/merchant-settings.ts`:
//! uzavřený seznam klíčů s výchozími hodnotami; uložená hodnota platí, jen když projde
//! schématem svého klíče (zod 4), jinak výchozí. Neznámé klíče se zahodí.
//! `GET /admin/merchant-settings` → `{ settings }`. Zápis (POST) dál Medusa.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde_json::{json, Map, Value};

use crate::{error::ApiResult, AppState};

/// `LEGAL_FACT_KEYS` (`lib/legal-facts.ts`).
pub const LEGAL_FACT_KEYS: &[&str] = &[
    "seller.name",
    "seller.address",
    "seller.ico",
    "seller.register",
    "seller.email",
    "seller.phone",
    "seller.web",
    "seller.webUrl",
    "bank.account",
    "vat.status",
    "mto.deposit",
    "course.cancellation",
    "voucher.validity",
    "voucher.remainder",
    "privacy.newsletterTool",
    "privacy.hosting",
    "privacy.analyticsTransfer",
    "withdrawal.returnCostEstimate",
    "course.minAge",
    "course.pickupDeadline",
    "course.organizerCancellation",
    "course.payment",
    "course.children",
    "course.products",
    "course.photos",
    "delivery.dispatchTime",
];

/// `SHOP_TEXT_KEYS` (`lib/shop-texty.ts`) — drží se v souladu s ním.
pub const SHOP_TEXT_KEYS: &[&str] = &[
    "produkt.cekani",
    "produkt.cena_po_domluve",
    "produkt.recenze_pravidla",
    "zakazka.panel_nadpis",
    "zakazka.panel_lhuta",
    "zakazka.panel_lhuta_rozmezi",
    "zakazka.panel_zaloha",
    "zakazka.panel_zaloha_po_domluve",
    "zakazka.panel_kosik",
    "zakazka.panel_bez_vraceni",
    "zakazka.stitek",
    "zakazka.stitek_zaloha",
    "zakazka.stitek_zaloha_po_domluve",
    "zakazka.stitek_vyroba",
    "zakazka.kroky_nadpis",
    "zakazka.krok_zahajeni_nazev",
    "zakazka.krok_zahajeni",
    "zakazka.krok_dokonceni_nazev",
    "zakazka.krok_dokonceni",
    "zakazka.krok_dokonceni_bez_lhuty",
    "zakazka.krok_schvaleni_nazev",
    "zakazka.krok_schvaleni",
    "zakazka.krok_odeslani_nazev",
    "zakazka.krok_odeslani",
    "zakazka.kroky_zruseni",
    "bezpecnost.nadpis",
    "bezpecnost.kotveni",
    "bezpecnost.mraz",
    "bezpecnost.strepy",
    "bezpecnost.elektro",
    "bezpecnost.zpetny_odber",
    "kosik.cena_po_domluve",
    "kosik.poukaz_vse",
    "kosik.poukaz_nastavit",
    "slevy.jeden_kod",
    "slevy.poukaz",
    "slevy.zlevnene",
    "pokladna.cena_po_domluve_nula",
    "pokladna.doprava_krehke",
    "pokladna.doprava_zakazka",
    "pokladna.doprava_cena_po_domluve",
    "pokladna.platba_uvod",
    "pokladna.platba_zaloha_kartou",
    "pokladna.platba_na_miste",
    "objednavka.potvrzeni",
    "objednavka.poskozeny_obal",
    "kosik.prazdny",
    "kosik.prihlaseni",
    "kosik.doruceni_cz",
    "kosik.platby_cz",
    "kosik.doruceni_sk",
    "kosik.platby_sk",
    "kosik.baleni",
    "kosik.dobirka_poplatek",
    "kosik.platba_zrusena",
    "kosik.platba_zrusena_vyzva",
    "kosik.platba_ceka_brana",
    "kosik.platba_ceka_prevod",
    "kosik.platba_ceka_obnova",
    "kosik.platba_potvrzuje",
    "pokladna.adresa_vyber",
    "pokladna.firma_uvod",
    "pokladna.firma_nazev",
    "pokladna.firma_dic",
    "pokladna.doprava_poukaz",
    "pokladna.doprava_balikovna_vyber",
    "pokladna.doprava_vydejni_vyber",
    "pokladna.doprava_zmena",
    "pokladna.odber_info",
    "pokladna.platba_balikovna_karta",
    "zakazka.brief_uvod",
    "zakazka.brief_kosik",
    "zakazka.brief_vyzva",
    "zakazka.brief_poznamka",
    "zakazka.doplatek_recap",
    "zakazka.seznam_uvod",
    "objednavka.doplatek_prisel",
    "objednavka.doplatek_zrusen",
    "objednavka.doplatek_zpracovava",
    "objednavka.doplatek_odkaz_neplati",
    "objednavka.prevzeti_obal",
    "objednavka.prevzeti_stav",
    "objednavka.podrobnosti_email",
    "order.carrier_damage_2",
    "order.claim_status_8",
    "order.commission_conversation_1",
    "order.commission_conversation_2",
    "order.order_edit_1",
    "order.order_edit_2",
    "order.order_edit_3",
    "order.order_edit_4",
    "order.order_edit_5",
    "order.order_edit_6",
    "order.order_edit_7",
    "order.order_edit_8",
    "order.order_edit_9",
    "order.order_edit_10",
    "order.order_edit_11",
    "order.order_edit_12",
    "order.order_edit_13",
    "order.order_edit_14",
    "order.order_edit_15",
    "order.order_edit_22",
    "order.order_edit_23",
    "order.order_edit_24",
    "order.order_edit_25",
    "order.order_edit_26",
    "order.order_edit_27",
    "order.order_edit_28",
    "order.order_edit_29",
    "order.transfer_actions_1",
    "order.transfer_actions_2",
    "order.transfer_actions_3",
    "order.withdrawal_1",
    "order.withdrawal_2",
    "order.templates_6",
    "order.templates_7",
    "order.templates_8",
    "order.templates_9",
    "order.templates_10",
    "kurzy.accountkurzy_1",
    "kurzy.accountkurzy_2",
    "kurzy.rezervacemodal_2",
    "kurzy.rezervacemodal_3",
    "kurzy.rezervacemodal_4",
    "kurzy.rezervacemodal_5",
    "kurzy.rezervacemodal_6",
    "kurzy.rezervacemodal_7",
    "kurzy.rezervacemodal_8",
    "kurzy.rezervacemodal_9",
    "kurzy.rezervacemodal_10",
    "kurzy.rezervacemodal_11",
    "kurzy.rezervacemodal_12",
    "kurzy.rezervacemodal_13",
    "account.address_card_1",
    "account.delete_account_1",
    "account.delete_account_2",
    "account.profile_password_1",
    "account.share_button_1",
    "account.transfer_request_form_1",
    "account.templates_2",
    "account.templates_3",
    "account.templates_4",
    "account.templates_7",
    "account.templates_8",
    "account.templates_9",
    "account.templates_10",
    "account.templates_11",
    "account.templates_12",
    "account.templates_13",
    "account.templates_14",
    "account.templates_15",
    "account.templates_16",
    "account.templates_17",
    "account.templates_18",
    "account.templates_19",
    "account.templates_20",
    "account.templates_21",
    "account.templates_22",
    "account.templates_23",
    "account.templates_24",
    "account.templates_25",
    "account.templates_26",
    "products.bundle_actions_1",
    "products.bundle_actions_2",
    "products.made_to_order_notice_1",
    "products.product_reviews_1",
    "products.product_reviews_2",
    "products.product_reviews_3",
    "products.product_reviews_4",
    "products.details_2",
    "products.chapter_1",
    "products.chapter_2",
    "products.chapter_3",
    "products.chapter_4",
    "products.buy_now_1",
    "products.price_1",
    "products.price_3",
    "products.price_4",
    "products.price_5",
    "products.details_3",
    "products.sold_1",
    "products.sold_2",
    "products.sold_3",
    "checkout.address_select_1",
    "checkout.addresses_1",
    "checkout.addresses_2",
    "checkout.commission_brief_1",
    "checkout.discount_code_1",
    "checkout.order_summary_disclosure_1",
    "checkout.payment_1",
    "checkout.payment_2",
    "checkout.production_payment_mode_1",
    "checkout.shipping_1",
    "checkout.shipping_2",
    "checkout.shipping_address_1",
    "poukaz.poukazdetail_1",
    "poukaz.poukazdetail_2",
    "poukaz.poukazdetail_3",
    "poukaz.poukazdetail_4",
    "poukaz.poukazdetail_5",
    "poukaz.poukazdetail_7",
    "poukaz.poukazdetail_8",
    "poukaz.poukazdetail_9",
    "poukaz.poukazdetail_10",
    "poukaz.poukazdetail_12",
    "poukaz.poukazdetail_14",
    "poukaz.poukazdetail_15",
    "poukaz.poukazdetail_16",
    "poukaz.poukazdetail_17",
    "poukaz.poukazkarta_1",
    "store.shophero_1",
    "legal.downloads_1",
    "legal.legaldocument_1",
    "certifikaty.certifikaty_1",
    "certifikaty.certifikaty_2",
    "certifikaty.certifikaty_3",
    "certifikaty.certifikaty_4",
    "certifikaty.certifikaty_5",
    "certifikaty.certifikaty_6",
    "certifikaty.certifikaty_7",
    "cart.item_1",
];

/// `MERCHANT_SETTINGS_DEFAULTS`.
pub fn defaults() -> Map<String, Value> {
    let v = json!({
        "vacation_enabled": false,
        "vacation_until": "",
        "vacation_message": "",
        "announcement_enabled": false,
        "announcement_text": "",
        "announcement_link": "",
        "owner_notification_email": "",
        "dev_notification_email": "",
        "return_address": "Alex Novak\nUlice 1\n100 00 Praha",
        "return_instructions": "",
        "company_purchase_enabled": true,
        "courses_enabled": true,
        "test_mode_enabled": false,
        "dobirka_fee_czk": 39,
        "dobirka_enabled": true,
        "low_stock_default_threshold": 3,
        "default_parcel_weight_kg": 2.5,
        "international_parcel_weight_kg": 3,
        "international_cp_service": "Standardní balík do zahraničí - prioritní",
        "international_cp_services": [
            "Standardní balík do zahraničí - prioritní",
            "Standardní balík do zahraničí - ekonomický",
            "Obchodní balík do zahraničí",
            "EMS do zahraničí",
        ],
        "international_packaging_kg": 0,
        "review_request_days": 7,
        "production_started_email_enabled": false,
        "daily_digest_enabled": true,
        "onboarding_dismissals": {},
        "legal_facts": {},
        "legal_facts_updated_at": "",
        "shop_texts": {},
        "shop_texts_off": {},
        "shop_texts_updated_at": "",
        "email_texts": {},
        "loyalty_code": { "auto_enabled": false, "after_orders": 3, "percentage": 10, "valid_days": 60 },
    });
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// Délka řetězce jako v JS (UTF-16 jednotky) — `z.string().max(n)`.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn str_max(v: &Value, max: usize) -> bool {
    v.as_str().is_some_and(|s| js_len(s) <= max)
}

fn num_in(v: &Value, min: f64, max: f64, min_exclusive: bool) -> bool {
    v.as_f64().is_some_and(|n| n.is_finite() && (if min_exclusive { n > min } else { n >= min }) && n <= max)
}

fn int_in(v: &Value, min: f64, max: f64) -> bool {
    num_in(v, min, max, false) && v.as_f64().is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
}

/// zod 4 `z.email()`: `^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`.
fn is_email(s: &str) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$").unwrap());
    !s.starts_with('.') && !s.contains("..") && re.is_match(s)
}

fn is_url(s: &str) -> bool {
    url::Url::parse(s).is_ok()
}

fn iso_or_empty(v: &Value) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$").unwrap());
    v.as_str().is_some_and(|s| s.is_empty() || re.is_match(s))
}

/// `ocistiFakt`: u platnosti poukazu se odřízne koncovka „od nákupu".
fn clean_fact(key: &str, value: &str) -> String {
    if key != "voucher.validity" {
        return value.to_string();
    }
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?i)\s*,?\s*od\s+(?:data\s+)?(?:nákupu|zakoupení|koupě)\s*$").unwrap());
    re.replace(value, "").trim().to_string()
}

/// Hodnota klíče po čtecím schématu, `None` = neplatná (zůstane výchozí).
pub fn read_value(key: &str, v: &Value) -> Option<Value> {
    let ok = |b: bool| b.then(|| v.clone());
    match key {
        "low_stock_default_threshold" => ok(int_in(v, 0.0, 10_000.0)),
        "default_parcel_weight_kg" => ok(num_in(v, 0.0, 50.0, true)),
        "international_parcel_weight_kg" => ok(num_in(v, 0.0, 30.0, true)),
        "international_packaging_kg" => ok(num_in(v, 0.0, 10.0, false)),
        "international_cp_service" => ok(v.as_str().is_some_and(|s| (1..=80).contains(&js_len(s)))),
        "international_cp_services" => ok(v
            .as_array()
            .is_some_and(|a| a.len() <= 10 && a.iter().all(|x| x.as_str().is_some_and(|s| (1..=80).contains(&js_len(s)))))),
        "review_request_days" => ok(int_in(v, 1.0, 365.0)),
        "production_started_email_enabled" | "daily_digest_enabled" | "vacation_enabled" | "company_purchase_enabled" | "courses_enabled"
        | "test_mode_enabled" | "dobirka_enabled" | "announcement_enabled" => ok(v.is_boolean()),
        "onboarding_dismissals" => ok(v.as_object().is_some_and(|m| m.values().all(Value::is_boolean))),
        "vacation_until" => ok(v.as_str().is_some_and(|s| {
            s.is_empty() || (s.len() == 10 && s.chars().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() }))
        })),
        "vacation_message" | "announcement_text" => ok(str_max(v, 300)),
        "dobirka_fee_czk" => ok(num_in(v, 0.0, 2000.0, false)),
        "announcement_link" => ok(v.as_str().is_some_and(|s| s.is_empty() || is_url(s))),
        "owner_notification_email" | "dev_notification_email" => ok(v.as_str().is_some_and(|s| s.is_empty() || is_email(s))),
        "return_address" => ok(str_max(v, 500)),
        "return_instructions" => ok(str_max(v, 1000)),
        "legal_facts_updated_at" | "shop_texts_updated_at" => ok(iso_or_empty(v)),
        // Čtení shovívavější než zápis: jen známé klíče s textem (`pickStored…`).
        "legal_facts" => {
            let src = v.as_object()?;
            let mut out = Map::new();
            for k in LEGAL_FACT_KEYS {
                if let Some(Value::String(s)) = src.get(*k) {
                    out.insert((*k).into(), Value::String(clean_fact(k, s)));
                }
            }
            Some(Value::Object(out))
        }
        "shop_texts" | "shop_texts_off" => {
            let src = v.as_object()?;
            let want_bool = key == "shop_texts_off";
            let mut out = Map::new();
            for k in SHOP_TEXT_KEYS {
                match src.get(*k) {
                    Some(x @ Value::String(_)) if !want_bool => {
                        out.insert((*k).into(), x.clone());
                    }
                    Some(x @ Value::Bool(_)) if want_bool => {
                        out.insert((*k).into(), x.clone());
                    }
                    _ => {}
                }
            }
            Some(Value::Object(out))
        }
        "email_texts" => {
            static T: std::sync::OnceLock<(regex::Regex, regex::Regex)> = std::sync::OnceLock::new();
            let (tk, fk) = T.get_or_init(|| (regex::Regex::new(r"^[a-z0-9-]{2,60}$").unwrap(), regex::Regex::new(r"^[A-Za-z0-9_]{1,60}$").unwrap()));
            ok(v.as_object().is_some_and(|m| {
                m.iter().all(|(t, fields)| {
                    tk.is_match(t) && fields.as_object().is_some_and(|f| f.iter().all(|(k, s)| fk.is_match(k) && str_max(s, 5000)))
                })
            }))
        }
        "loyalty_code" => {
            let m = v.as_object()?;
            let keys_ok = m.keys().all(|k| matches!(k.as_str(), "auto_enabled" | "after_orders" | "percentage" | "valid_days"));
            let g = |k: &str| m.get(k).unwrap_or(&Value::Null);
            ok(keys_ok
                && g("auto_enabled").is_boolean()
                && int_in(g("after_orders"), 2.0, 50.0)
                && int_in(g("percentage"), 1.0, 50.0)
                && int_in(g("valid_days"), 1.0, 365.0))
        }
        _ => None,
    }
}

/// `parseMerchantSettings`: výchozí hodnoty + platné uložené.
pub fn parse(raw: Option<&Value>) -> Map<String, Value> {
    let mut settings = defaults();
    let Some(Value::Object(src)) = raw else { return settings };
    for (k, v) in src {
        if !settings.contains_key(k) {
            continue;
        }
        if let Some(parsed) = read_value(k, v) {
            settings.insert(k.clone(), parsed);
        }
    }
    settings
}

/// `GET /admin/merchant-settings` (`getMerchantSettings`: obchod nejstarší podle `created_at`).
pub async fn get(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let meta: Option<Option<Value>> =
        sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1").fetch_optional(&state.db).await?;
    let stored = meta.flatten();
    let settings = parse(stored.as_ref().and_then(|m| m.get("merchant_settings")));
    Ok(Json(json!({ "settings": Value::Object(settings) })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_values_fall_back_to_defaults() {
        let s = parse(Some(&json!({
            "dobirka_fee_czk": 5000, "low_stock_default_threshold": 5, "foo": 1,
            "owner_notification_email": "spatny", "dev_notification_email": "dev@example.cz",
            "legal_facts": {"seller.name": "X", "neznamy": "Y", "voucher.validity": "12 měsíců od nákupu"},
            "loyalty_code": {"auto_enabled": true, "after_orders": 3, "percentage": 10, "valid_days": 60, "x": 1}
        })));
        assert_eq!(s["dobirka_fee_czk"], json!(39));
        assert_eq!(s["low_stock_default_threshold"], json!(5));
        assert!(!s.contains_key("foo"));
        assert_eq!(s["owner_notification_email"], json!(""));
        assert_eq!(s["dev_notification_email"], json!("dev@example.cz"));
        assert_eq!(s["legal_facts"], json!({"seller.name": "X", "voucher.validity": "12 měsíců"}));
        assert_eq!(s["loyalty_code"]["auto_enabled"], json!(false));
    }
}
