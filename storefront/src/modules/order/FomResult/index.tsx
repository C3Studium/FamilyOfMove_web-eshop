/*
 * Stránky výsledku objednávky v podobě FoM — prototyp 06-kosik-a-pokladna
 * (#potvrzeno, #ceka, #zamitnuto, #zruseno) nad dosavadní logikou.
 *
 *   /cart/[id]/confirmed        → CartConfirmed   (placeOrder s opakováním → přesměrování)
 *   /cart/[id]/pending          → CartPending     (obnova, bez objednávky = „nezaplaceno")
 *   /cart/[id]/canceled         → CartCanceled    (+ CartPaymentWatcher na stránce)
 *   /order/[id]/confirmed       → OrderConfirmed  (celé potvrzení) / Ack (bez detailu)
 *   /payment/[sessionId]/…      → SessionReturn   (relace → objednávka, jinak Ack)
 *
 * Studio — bloky stránky `kosik` (getPageContentFull("kosik")):
 *   objednavka.potvrzeno  title „Díky, {jmeno}!"; items: title.bez-jmena, mk, mk.hl, stitek,
 *                         krok.1 (+ krok.1.text „Právě letí na {email}."), krok.2, krok.2.text,
 *                         krok.2-zakazka(.text), krok.3 (+ krok.3.text „Zásilka půjde {kam}…"),
 *                         krok.3-odber(.text), tlacitko, odkaz
 *   objednavka.ceka       title „Skoro hotovo", body (výchozí Texty › kosik.platba_ceka_prevod);
 *                         items: mk, mk.hl, stitek, krok.1–3 (+ .text), tlacitko, odkaz
 *   objednavka.zruseno    title „Platba zrušena", body (výzva; výchozí Texty ›
 *                         kosik.platba_zrusena_vyzva); items: title.nedokoncena, mk, mk.hl,
 *                         stitek, stitek.text, stitek.nedokoncena, tipy.uvod, tip.1–3 (+ .text),
 *                         tlacitko, kosik, obchod, pomoc, pomoc.odkaz, pomoc.konec
 *   objednavka.overujeme  title „Platbu máme", body (výchozí Texty › kosik.platba_potvrzuje);
 *                         items: mk, mk.hl, stitek
 *   objednavka.pomoc      title „Potřebuješ s něčím pomoct?", headline „Ozvi se."
 * Výchozí znění: copy.ts.
 */
export { CartCanceled, CartConfirmed, CartPending } from "./CartStates"
export { default as OrderConfirmed } from "./OrderConfirmed"
export { default as Ack } from "./Ack"
export { default as SessionReturn } from "./SessionReturn"
