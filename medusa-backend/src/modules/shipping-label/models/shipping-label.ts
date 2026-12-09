import { model } from "@medusajs/framework/utils"

/**
 * Štítek bez objednávky (stránka Štítky, 30. 11. 2026).
 *
 * Zásilka podaná České poště: `label_pdf_base64` je JEDINÁ kopie štítku (pošta
 * ho znovu nevydá) a drží se jen v databázi — na rozdíl od štítku objednávky
 * se nenahrává na veřejnou adresu, je v něm jméno a adresa. Prázdný štítek se
 * neukládá; `address` je zrušený adresní štítek (žádný v produkci nevznikl).
 *
 * Stav podání: `sending` (volání běží) → `done` / `failed` (pošta odmítla,
 * nic nevzniklo) / `unknown` (spojení spadlo — zásilka u pošty možná je;
 * opakovat smí jen člověk po kontrole v portálu).
 */
const ShippingLabel = model
  .define("shipping_label", {
    id: model.id().primaryKey(),
    kind: model.enum(["post", "address"]),
    state: model.enum(["sending", "done", "failed", "unknown"]).default("sending"),
    /** Jedno vyplnění formuláře — druhé odeslání téhož nic dalšího nepodá. */
    request_key: model.text().unique(),
    order_id: model.text().nullable(),
    /** „Jana Nováková, Opava" — do seznamu. */
    title: model.text(),
    /** Co bylo ve formuláři (`ShippingLabelInput`). */
    data: model.json(),
    parcel_codes: model.json().nullable(),
    label_pdf_base64: model.text().nullable(),
    error: model.text().nullable(),
    created_by: model.text().nullable(),
  })
  .indexes([{ on: ["order_id"] }])

export default ShippingLabel
