//! Nastavení externích služeb a jobů z prostředí — stejná jména jako v Meduse
//! (`backend/src/lib/constants.ts`, `medusa-config.ts`). Adresy služeb jdou
//! přepsat (`*_API_URL`), aby testy mířily na místní mock server.

use std::time::Duration;

use crate::integrations::{ceska_posta, cnb, comgate, idoklad, packeta};

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

#[derive(Clone, Debug, Default)]
#[allow(dead_code)] // klienti pro joby/pokladnu, které teprve přibudou
pub struct Env {
    /// `OWNER_NOTIFICATION_EMAIL` / `DEV_NOTIFICATION_EMAIL` — záloha, když je
    /// adresa v nastavení obchodu prázdná.
    pub owner_email: Option<String>,
    pub dev_email: Option<String>,
    /// `RESEND_FROM_EMAIL` — odesílatel; bez něj ho doplní storefront.
    pub email_from: Option<String>,
    /// `RESEND_DAILY_QUOTA` (výchozí 100; 0 = bez hlídání).
    pub email_daily_quota: f64,
    /// `BACKEND_PUBLIC_URL` / `MEDUSA_BACKEND_URL` — odkaz do administrace v souhrnech.
    pub backend_public_url: String,
    /// `ABANDONED_CART_EMAILS=1` — upomínky opuštěných košíků.
    pub abandoned_cart_emails: bool,
    pub comgate: Option<comgate::Config>,
    pub cnb: cnb::Config,
    /// nAPI České pošty (`BALIKOVNA_API_*`); bez něj sledování přes veřejné JSON.
    pub ceska_posta: Option<ceska_posta::Config>,
    /// Veřejné sledování zásilek ČP (`CP_TRACKING_API_URL`, jinak b2c.cpost.cz).
    pub cp_tracking_url: String,
    pub idoklad: Option<idoklad::Config>,
    pub packeta: Option<packeta::Config>,
    /// Medusa — dokud pokladna není v Rustu, dokončení zaplacené platby jde
    /// přes její ověřené oznámení ComGate (viz `jobs::reconcile_checkout_payments`).
    pub medusa_url: Option<String>,
    /// `CMS_CRON_SECRET` — srdeční tep Studia (`cms-heartbeat`).
    pub cms_cron_secret: Option<String>,
}

impl Env {
    pub fn from_env() -> Self {
        Self {
            owner_email: var("OWNER_NOTIFICATION_EMAIL"),
            dev_email: var("DEV_NOTIFICATION_EMAIL"),
            email_from: var("RESEND_FROM_EMAIL"),
            email_daily_quota: var("RESEND_DAILY_QUOTA").and_then(|v| v.parse().ok()).unwrap_or(100.0),
            backend_public_url: var("BACKEND_PUBLIC_URL").or_else(|| var("MEDUSA_BACKEND_URL")).unwrap_or_default(),
            abandoned_cart_emails: var("ABANDONED_CART_EMAILS").as_deref() == Some("1"),
            comgate: match (var("COMGATE_MERCHANT"), var("COMGATE_SECRET")) {
                (Some(merchant), Some(secret)) => Some(comgate::Config {
                    merchant,
                    secret,
                    base_url: var("COMGATE_API_URL").unwrap_or_else(|| comgate::API_URL.into()),
                    timeout: Duration::from_millis(
                        var("COMGATE_REQUEST_TIMEOUT_MS").and_then(|v| v.parse().ok()).unwrap_or(15_000),
                    ),
                }),
                _ => None,
            },
            cnb: cnb::Config { url: var("CNB_RATES_URL").unwrap_or_else(|| cnb::RATES_URL.into()) },
            ceska_posta: match (var("BALIKOVNA_API_URL"), var("BALIKOVNA_API_TOKEN"), var("BALIKOVNA_API_SECRET")) {
                (Some(api_url), Some(api_token), Some(api_secret)) => {
                    Some(ceska_posta::Config { api_url, api_token, api_secret })
                }
                _ => None,
            },
            cp_tracking_url: var("CP_TRACKING_API_URL").unwrap_or_else(|| ceska_posta::TRACKING_API.into()),
            idoklad: idoklad::Config::from_env(),
            packeta: var("PACKETA_API_KEY").map(|key| packeta::Config {
                api_password: key,
                base_url: var("PACKETA_API_URL").unwrap_or_else(|| packeta::API_URL.into()),
            }),
            medusa_url: var("MEDUSA_URL").map(|u| u.trim_end_matches('/').to_string()),
            cms_cron_secret: var("CMS_CRON_SECRET"),
        }
    }
}
