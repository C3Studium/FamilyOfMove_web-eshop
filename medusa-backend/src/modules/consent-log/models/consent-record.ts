import { model } from "@medusajs/framework/utils"

/**
 * Jedna volba v liště cookies (právní brief E5): kdy, ve které verzi lišty a co
 * návštěvník povolil. Doložení souhlasu, čl. 7 odst. 1 GDPR.
 *
 * Bez IP adresy a bez otisku prohlížeče — `consent_id` je náhodný identifikátor,
 * který leží i v cookie `shop-cookie-consent` u návštěvníka. Kdo souhlas zpochybní,
 * ukáže ho z prohlížeče a záznam se dohledá; jinak se z řádku na člověka usoudit nedá.
 */
const ConsentRecord = model
  .define("consent_record", {
    id: model.id().primaryKey(),
    consent_id: model.text(),
    version: model.number(),
    preferences: model.boolean(),
    analytics: model.boolean(),
    marketing: model.boolean(),
    decided_at: model.dateTime(),
  })
  .indexes([{ on: ["consent_id"] }, { on: ["decided_at"] }])

export default ConsentRecord
