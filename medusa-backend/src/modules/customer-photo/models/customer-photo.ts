import { model } from "@medusajs/framework/utils"

/**
 * Profilová fotka zákazníka. Jeden zákazník = nejvýš jeden řádek.
 *
 * Vlastní tabulka, ne `customer.metadata`: metadata si zákazník umí přepsat
 * sám přes `POST /store/customers/me`, a tudy by šlo do účtu podstrčit cizí
 * adresu nebo cizí soubor ke smazání. Sem zapisuje jen `lib/customer-photo.ts`.
 *
 * `file_id` je klíč souboru v úložišti (kvůli smazání), `url` jeho adresa.
 */
const CustomerPhoto = model
  .define("customer_photo", {
    id: model.id({ prefix: "cphoto" }).primaryKey(),
    customer_id: model.text(),
    file_id: model.text(),
    url: model.text(),
  })
  .indexes([
    {
      on: ["customer_id"],
      unique: true,
    },
  ])

export default CustomerPhoto
