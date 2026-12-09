//! Klienti externích služeb — typované, s časovými limity a se stejným
//! (ne)opakováním jako TS v `backend/src/modules/*` a `backend/src/lib/*`.
//! Adresy jdou přepsat, testy volají jen místní mock (`mock.rs`), nikdy
//! skutečné služby.
//!
//! | modul | služba | TS originál |
//! |---|---|---|
//! | `comgate` | stav platby | `modules/comgate/{utils,service}.ts` |
//! | `cnb` | kurzovní lístek | `lib/cnb-rates.ts` |
//! | `idoklad` | OAuth, faktury, dobropisy, kurzy | `modules/idoklad/{utils,service}.ts` |
//! | `ceska_posta` | nAPI (podpis, podání), sledování | `modules/ceskaPostaFulfillment/client.ts`, `lib/parcel-tracking/*` |
//! | `packeta` | Zásilkovna createPacket/cancelPacket | `modules/zasilkovnaFulfillment/service.ts` |

// Klienti slouží i pokladně a adminu (podání ČP/Zásilkovny, faktury, webhooky),
// které v Rustu teprve přibudou — co joby zatím nevolají, nesmí hlásit varování.
#[allow(dead_code)]
pub mod ceska_posta;
#[allow(dead_code)]
pub mod cnb;
#[allow(dead_code)]
pub mod comgate;
#[allow(dead_code)]
pub mod idoklad;
#[allow(dead_code)]
pub mod packeta;
pub mod s3;

#[cfg(test)]
pub mod mock;
