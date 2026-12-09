//! Modul objednávek Medusy — zápisy životního cyklu objednávky (díl „vyřízení objednávek“).
//!
//! - `change.rs` — změny objednávky (`order_change`, `order_change_action`) a jejich
//!   promítnutí do nové verze objednávky (`applyChangesToOrder`): řádky `order_item`,
//!   `order_shipping`, `order_summary`, slevy a dobropisy ve verzi, `order.version`.
//! - `fulfillment.rs` — modul expedice (`fulfillment`, položky, adresa, štítky), poskytovatelé
//!   projektu (Česká pošta bez podání, osobní odběr, Zásilkovna bez podání) a sklad
//!   (úrovně, rezervace) tak, jak to dělají workflow `createOrderFulfillmentWorkflow`,
//!   `createOrderShipmentWorkflow`, `markOrderFulfillmentAsDeliveredWorkflow`,
//!   `cancelOrderFulfillmentWorkflow` a `cancelOrderWorkflow`.
//! - `events.rs` — odběratelé projektu na `shipment.created`, `delivery.created`,
//!   `order.fulfillment_canceled`, `order.canceled` (fáze v Denní práci, e-maily, faktura
//!   iDoklad u dobírky, balné a doběrečné, deník).
//! - `edit.rs` — potvrzení úpravy objednávky (`confirmOrderEditRequestWorkflow`), platební
//!   kolekce po ní (`createOrUpdateOrderPaymentCollectionWorkflow`) a oprava plateb „při
//!   převzetí“ (`repairPaymentsAfterEdit`).
//! - `preview.rs` — náhled rozpracované změny (`previewOrderChange`) pro `/admin/orders/:id/preview`
//!   a `order_preview` vratek, reklamací a výměn.
//! - `returns.rs` — nativní vratky (`return`, akce vratek, přijetí, sklad) a společné kroky
//!   reklamací a výměn.
//! - `parcel.rs` — sledování zásilek ČP (plánovač přechodů, zápis, shipment, fáze, upozornění)
//!   pro job `watch-parcel-tracking` i widget `merchant-orders/:id/tracking`.
//!
//! Všechno ověřené proti Meduse (`tools/admin-write-check.mjs`, scénáře
//! `admin-write-scenarios-fulfil.mjs`): odpověď, celý rozdíl databáze, volání ven.

pub mod carriers;
pub mod change;
pub mod edit;
pub mod events;
pub mod fulfillment;
pub mod parcel;
pub mod preview;
pub mod returns;
pub mod swaps;
