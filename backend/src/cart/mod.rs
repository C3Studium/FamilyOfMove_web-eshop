//! Košík obchodu (`/store/carts/**`, `/store/shipping-options`) jako Medusa 2.18
//! včetně vlastních rout a chování projektu (balné, poukazy, zakázky, rezervace
//! kusů z výprodeje). Platby a dokončení košíku zůstávají Meduse (proxy).
//!
//! - `bn` — čísla jako `BigNumber`/`MathBN`,
//! - `model` — košík z databáze, `view` — odpověď podle `fields`, `totals` — součty,
//! - `flows` — workflow košíku (založení, úpravy, položky, doprava, zákazník, přepočet),
//! - `promo` — akce a slevové kódy (`computeActions`), `tax` — daně, `shipping` — doprava,
//! - `project` — vlastní chování projektu (balné, poukaz, zakázka, rezervace…),
//! - `routes` — HTTP.

pub mod bn;
pub mod bundles;
pub mod calc_route;
pub mod calc_shipping;
pub mod flows;
pub mod model;
pub mod pricing;
pub mod project;
pub mod promo;
pub mod routes;
pub mod shipping;
pub mod tax;
pub mod totals;
pub mod view;

pub use routes::router;
