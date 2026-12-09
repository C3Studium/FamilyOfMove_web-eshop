import { MedusaContainer } from "@medusajs/framework/types"
import { sendAbandonedCartsWorkflow, SendAbandonedCartsWorkflowInput } from "../workflows/send-abandoned-carts"
import { sUlohou } from "../lib/provozni-hlidka/uloha"

/** Upomínky opuštěných košíků jsou vypnuté, dokud se výslovně nezapnou. */
export const abandonedCartEmailsEnabled = () => process.env.ABANDONED_CART_EMAILS === "1"

export async function abandonedCartJob(
  container: MedusaContainer
) {
  if (!abandonedCartEmailsEnabled()) return

  const logger = container.resolve("logger")
  const query = container.resolve("query")

  const oneDayAgo = new Date()
  oneDayAgo.setDate(oneDayAgo.getDate() - 1)
  // oneDayAgo.setMinutes(oneDayAgo.getMinutes() - 1) // For testing
  const limit = 100
  let offset = 0
  let totalCount = 0
  let abandonedCartsCount = 0
  do {
    const { 
      data: abandonedCarts, 
      metadata
    } = await query.graph({
      entity: "cart",
      fields: [
        "id",
        "email",
        // Šablona podle ní formátuje ceny. Nebyla tu, takže do e-mailu
        // nikdy nedorazila (ověřeno na uložených datech notifikací) a
        // šablona padala na svou nouzovou "CZK" — u jiné měny by ukázala
        // špatné částky.
        "currency_code",
        "items.*",
        "metadata",
        // Náhradní zdroj jména, když košík nemá přihlášeného zákazníka.
        // Krok se na ni odkazuje, ale dotaz ji nikdy nevracel.
        "shipping_address.*",
        "customer.*"
      ],
      filters: {
        updated_at: {
          $lt: oneDayAgo
        },
        email: {
          $ne: null
        },
        completed_at: null,
      },
      pagination: {
        skip: offset,
        take: limit
      }
    })
  
    totalCount = metadata?.count ?? 0
    // `metadata.preview` = ukázkový košík z administrace (Ukázky stránek) —
    // nikdy nepatří zákazníkovi, i kdyby do něj někdo v pokladně vepsal e-mail.
    const cartsWithItems = abandonedCarts.filter(
      cart =>
        cart.items?.length > 0 &&
        !cart.metadata?.abandoned_notification &&
        !cart.metadata?.preview
    )
  
    // Prázdnou stránku nemá smysl posílat do workflow — `updateCartsStep`
    // by dostal prázdné pole.
    if (cartsWithItems.length) {
      try {
        await sendAbandonedCartsWorkflow(container).run({
          input: {
            carts: cartsWithItems
          } as unknown as SendAbandonedCartsWorkflowInput
        })
        abandonedCartsCount += cartsWithItems.length

      } catch (error) {
        logger.error(
          `Failed to send abandoned cart notification: ${error.message}`
        )
      }
    }
  
    offset += limit
  } while (offset < totalCount)

  logger.info(`Sent ${abandonedCartsCount} abandoned cart notifications`)
}

/*
 * VYPNUTO, dokud se nenastaví ABANDONED_CART_EMAILS=1.
 *
 * Úloha je opravená (vlny po 8 místo stovky naráz, razítkují se jen vyřízené
 * košíky). Zapínat s rozmyslem: denní strop Resendu (free 100 zpráv) sdílí
 * upomínky s potvrzeními objednávek — první běh nad starou frontou košíků by
 * ho mohl vyčerpat a zákazníkům by ten den nechodila ani potvrzení. Před
 * zapnutím vyčistit staré a zkušební košíky.
 *
 * Dřív se vypínala rozvrhem „0 0 29 2 *“ (29. února). S Redisem to šlo, ale
 * bez něj (lokální vývoj, sandbox) plánuje Medusa přes setTimeout: termín za
 * roky se do něj nevejde, přeteče na 1 ms a úloha běžela pořád dokola.
 */
/* Běh i pád úlohy jde do provozního deníku; pád navíc do souhrnu chyb (e-mail nejvýš po 4 h). */
export default sUlohou("abandoned-cart-notification", abandonedCartJob)

export const config = {
  name: "abandoned-cart-notification",
  schedule: "0 0 * * *", // každou půlnoc UTC; bez ABANDONED_CART_EMAILS=1 hned skončí
}
