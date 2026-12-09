import { timingSafeEqual } from "node:crypto"

import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

/**
 * Obchodní API jen pro server webu (S2).
 *
 * Prohlížeč s backendem nemluví — všechno jde přes server webu (Next), který
 * ke každému požadavku přidá hlavičku `x-shop-server` se společným tajemstvím
 * (`SERVICE_PAIR_SECRET`, jinak `REVALIDATE_SECRET` — stejně jako párování
 * obchodu). Kdo přijde zvenčí bez ní, dostane 403: přímý přístup k /store
 * a přihlašování zákazníků z internetu tím končí.
 *
 * Zapíná se `STORE_API_PRIVATE=1` (backend). Bez toho se nic nemění — nasadit
 * jde dřív, než má web novou verzi, a zapnout až potom.
 */
export const SHOP_SERVER_HEADER = "x-shop-server"

const same = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export const onlyFromShopServer =
  (env: NodeJS.ProcessEnv = process.env) =>
  (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
    if (env.STORE_API_PRIVATE !== "1") return next()

    const secret = (env.SERVICE_PAIR_SECRET || env.REVALIDATE_SECRET || "").trim()
    if (!secret) {
      // Zavřít, ne otevřít: zapnutá ochrana bez tajemství je chyba nastavení.
      res.status(503).json({
        message: "STORE_API_PRIVATE=1, ale chybí SERVICE_PAIR_SECRET i REVALIDATE_SECRET.",
      })
      return
    }

    const raw = req.headers?.[SHOP_SERVER_HEADER]
    const presented = (Array.isArray(raw) ? raw[0] : raw ?? "").trim()
    if (!presented || !same(presented, secret)) {
      res.status(403).json({ message: "Obchodní API je dostupné jen přes web obchodu." })
      return
    }
    next()
  }
