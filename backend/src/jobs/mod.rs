//! Joby na pozadí — přepis `backend/src/jobs/*.ts` (Medusa `config.schedule`).
//!
//! - Rozvrh: stejné cron výrazy (UTC), `cron.rs`.
//! - Jedna instance: běh drží advisory lock Postgresu (`scheduler.rs`), a termín,
//!   ke kterému už je v deníku běh, se znovu nepustí — dva backendy (nebo restart)
//!   tentýž job nespustí dvakrát.
//! - Historie běhů: provozní deník (`activity_event`, akce `job:<název>`) — tentýž
//!   zápis jako `sUlohou` v Meduse, takže přehled v administraci ukazuje oba.
//! - Ruční běh: `backend-rs job <název>`, seznam `backend-rs jobs`.
//!
//! Zapnutí v `serve`: `JOBS=1` (+ `ENGINE_WRITE=1`). `JOBS_ONLY=a,b` pustí jen
//! vybrané — v Meduse je pak potřeba tytéž vypnout (Medusa zámek nezná).

pub mod cas;
pub mod cron;
pub mod scheduler;

pub mod abandoned_cart;
pub mod balances;
pub mod catalog;
pub mod check_restock;
pub mod courses;
pub mod currency;
pub mod digests;
pub mod discountable;
pub mod expire_customer_edits;
pub mod housekeeping;
pub mod payments;
pub mod price_drops;
pub mod production_deadlines;
pub mod privacy;
pub mod products;
pub mod provoz_hlidka;
pub mod reconcile_checkout_payments;
pub mod reconcile_gift_voucher_payments;
pub mod record_price_history;
pub mod reviews;
pub mod sales;
pub mod send_provozni_alarmy;
pub mod vyprodej;
pub mod watch_failed_emails;
pub mod watch_parcel_tracking;
pub mod watches;

#[cfg(test)]
pub mod testkit;

use std::{future::Future, pin::Pin};

use crate::provoz::Ctx;

pub type JobFuture<'a> = Pin<Box<dyn Future<Output = anyhow::Result<()>> + Send + 'a>>;
pub type JobFn = for<'a> fn(&'a Ctx) -> JobFuture<'a>;

/// Job přepsaný do Rustu.
#[derive(Clone, Copy)]
pub struct Job {
    pub name: &'static str,
    pub schedule: &'static str,
    pub run: JobFn,
    /// Zápis běhu do deníku (`sUlohou`). `log-memory` v Meduse obal nemá.
    pub logged: bool,
}

macro_rules! job {
    ($name:literal, $schedule:literal, $f:path) => {
        Job { name: $name, schedule: $schedule, run: |ctx| Box::pin($f(ctx)), logged: true }
    };
    ($name:literal, $schedule:literal, $f:path, bez_deniku) => {
        Job { name: $name, schedule: $schedule, run: |ctx| Box::pin($f(ctx)), logged: false }
    };
}

/// Joby, které Rust umí.
pub fn registry() -> Vec<Job> {
    vec![
        job!("reconcile-checkout-payments", "*/10 * * * *", reconcile_checkout_payments::run),
        job!("reconcile-gift-voucher-payments", "*/10 * * * *", reconcile_gift_voucher_payments::run),
        job!("abandoned-cart-notification", "0 0 * * *", abandoned_cart::run),
        job!("check-restock", "0 0 * * *", check_restock::run),
        job!("expire-customer-edits", "15 * * * *", expire_customer_edits::run),
        job!("finish-course-terms", "0 2 * * *", housekeeping::finish_course_terms),
        job!("log-memory", "*/10 * * * *", housekeeping::log_memory, bez_deniku),
        job!("record-price-history", "17 * * * *", record_price_history::run),
        job!("send-daily-summary", "5 7 * * *", digests::daily),
        job!("send-weekly-summary", "15 7 * * 1", digests::weekly),
        job!("send-provozni-alarmy", "0 0,4,8,12,16 * * *", send_provozni_alarmy::run),
        job!("watch-provoz", "*/15 * * * *", provoz_hlidka::watch_provoz),
        job!("send-provozni-souhrn", "0 20 * * *", provoz_hlidka::send_provozni_souhrn),
        job!("watch-failed-emails", "*/15 * * * *", watch_failed_emails::run),
        job!("watch-parcel-tracking", "*/30 * * * *", watch_parcel_tracking::run),
        job!("watch-stock-levels", "0 7 * * *", watches::stock_levels),
        job!("watch-return-deadlines", "15 7 * * *", watches::return_deadlines),
        job!("backfill-inventory-levels", "15 */2 * * *", catalog::backfill_inventory_levels),
        job!("srovnani-zarazeni", "50 * * * *", catalog::srovnani_zarazeni),
        job!("cms-heartbeat", "33 5 * * *", catalog::cms_heartbeat),
        job!("close-finished-sales", "10 0 * * *", sales::close_finished_sales),
        job!("retire-sold-out-clearance", "20 * * * *", sales::retire_sold_out_clearance),
        job!("settle-sold-clearance", "25 * * * *", sales::settle_sold_clearance),
        job!("sync-discountable", "30 * * * *", discountable::run),
        job!("sync-vyprodeje", "*/15 * * * *", vyprodej::run),
        job!("sync-currency-prices", "35 13 * * *", currency::sync_currency_prices),
        job!("course-awaiting-payment-email", "* * * * *", courses::awaiting_payment_email),
        job!("course-reminders", "30 7 * * *", courses::reminders),
        job!("course-attendance-sheet", "*/15 * * * *", courses::attendance_sheet),
        job!("expire-course-payments", "25 * * * *", courses::expire_course_payments),
        job!("reconcile-course-payments", "*/10 * * * *", courses::reconcile_course_payments),
        job!("privacy-retention", "30 3 * * *", privacy::run),
        job!("request-reviews", "0 10 * * *", reviews::run),
        job!("reconcile-balance-payments", "*/30 * * * *", balances::run),
        job!("watch-price-drops", "30 7 * * *", price_drops::run),
        job!("watch-production-deadlines", "10 7 * * *", production_deadlines::run),
        // Do deníku jen skutečný běh v 1:00 (obal `sUlohou` je uvnitř).
        job!("cp-cenik-zive", "0 * * * *", currency::cp_cenik_zive, bez_deniku),
    ]
}

/// Joby Medusy, které v Rustu zatím nejsou (název, rozvrh) — běží dál v Meduse.
///
/// Proč zůstávají:
/// - `watch-production-deadlines` — větev Z6 ruší zakázku (`cancelCommissionByCustomer`:
///   reklamační žádost, refundace ComGate, dobropis, úprava objednávky, protokol PDF).
pub const REMAINING_IN_MEDUSA: &[(&str, &str)] = &[];

pub fn find(name: &str) -> Option<Job> {
    registry().into_iter().find(|j| j.name == name)
}

/// Spustí job hned (`backend-rs job <název>`): pod zámkem, s deníkem, bez
/// kontroly termínu.
pub async fn run_now(ctx: &Ctx, name: &str) -> anyhow::Result<scheduler::Outcome> {
    let job = find(name).ok_or_else(|| {
        if REMAINING_IN_MEDUSA.iter().any(|(n, _)| *n == name) {
            anyhow::anyhow!("Job {name} v Rustu zatím není — běží v Meduse.")
        } else {
            anyhow::anyhow!("Neznámý job {name}.")
        }
    })?;
    scheduler::run_locked(ctx, &job, None).await
}
