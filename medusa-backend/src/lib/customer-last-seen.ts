import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"

/**
 * Poslední návštěva účtu (`customer.metadata.last_seen_at`) — podle ní job
 * `privacy-retention` pozná, že účet někdo používá (Zásady: „účet nepoužívaný
 * 3 roky můžeme po upozornění zrušit"; právní brief F2).
 *
 * Zapisuje se po úspěšném `GET /store/customers/me` (načte ho každá stránka
 * účtu i přihlášení), nejvýš jednou denně, a až po odeslání odpovědi —
 * zákazníka to nezdrží a chyba zápisu mu nic nerozbije.
 */
const DAY = 24 * 60 * 60 * 1000
const recent = new Map<string, number>()

export const stampCustomerLastSeen = () => {
  return (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
    res.on("finish", () => {
      const id = (req as any).auth_context?.actor_id as string | undefined
      if (!id || res.statusCode !== 200) return
      const now = Date.now()
      if (now - (recent.get(id) ?? 0) < DAY) return
      recent.set(id, now)
      void (async () => {
        try {
          const customers = req.scope.resolve(Modules.CUSTOMER)
          const customer = await customers.retrieveCustomer(id, { select: ["id", "metadata"] })
          const last = Date.parse(String(customer?.metadata?.last_seen_at ?? ""))
          if (last && now - last < DAY) return
          await customers.updateCustomers(id, {
            metadata: { ...(customer?.metadata ?? {}), last_seen_at: new Date(now).toISOString() },
          })
        } catch {
          // Jen evidence používání účtu — nepovedený zápis se zkusí zítra.
        }
      })()
    })
    next()
  }
}
