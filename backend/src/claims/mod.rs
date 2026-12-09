//! Modul „Reklamace a zrušení“ — strana administrace a peníze (`backend/src/lib/claims/*`,
//! `api/admin/return-requests/**`): stav peněz objednávky, vrácení peněz k žádosti
//! s dobropisem iDokladu a protokolem, rozhodnutí žádostí, zrušení objednávky.
//!
//! Zákaznická strana (založení žádosti, kontext stránky) je v `store::orders::claims`.

pub mod admin;
pub mod bundle;
pub mod cancel_production;
pub mod copy;
pub mod detail;
pub mod list;
pub mod money;
pub mod production;
pub mod refund;
pub mod request;
pub mod routes;
pub mod vouchers;
