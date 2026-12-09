import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  getMerchantSettings,
  isVacationActive,
} from "../../../../lib/merchant-settings"
import { storefrontBase } from "../../../../lib/storefront-url"
import { isPriceOnRequest } from "../../../../lib/price-on-request"

/**
 * Vitrína — walks the customer's path from the backend and reports what
 * blocks a purchase (vývojář, 2026-08-06: „can a customer actually buy?").
 *
 * The admin's blind spot is the outside of the shop: she can publish, price
 * and stock all day and never learn that checkout is impassable. Each check
 * here is one leg of the real path — see it, ship it, pay it — plus the one
 * fact only an env var knew until now: **ComGate test mode**, under which
 * every „payment" succeeds and no money moves.
 *
 * Problems come back as Czech sentences with a place to click, because a
 * warning she cannot act on is just weather.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const problems: { text: string; path: string | null; severity: "warn" | "bad" }[] = []

  // ── 1. Unbuyable published products: no CZK price or no variants ──
  try {
    const { data: products } = await query.graph({
      entity: "product",
      fields: [
        "id",
        "title",
        "status",
        "metadata",
        "variants.id",
        "variants.prices.amount",
        "variants.prices.currency_code",
      ],
      filters: { status: "published" } as never,
      pagination: { take: 500, skip: 0 },
    })
    const unbuyable: { id: string; title: string }[] = []
    for (const product of products as any[]) {
      // Cena po domluvě (hlavně zakázky) cenu mít nemusí — přijde až e-mailem.
      if (isPriceOnRequest(product.metadata)) continue
      const variants = product.variants ?? []
      const priced = variants.some((variant: any) =>
        (variant.prices ?? []).some(
          (price: any) => String(price.currency_code).toLowerCase() === "czk"
        )
      )
      if (!variants.length || !priced) {
        unbuyable.push({ id: product.id, title: product.title || "Bez názvu" })
      }
    }
    // „Vyřešit" vede rovnou na ten produkt, co to nemá — ne do obecného seznamu.
    // U víc produktů se vypíše každý zvlášť (s odkazem na sebe), ať se dá
    // rozkliknout přímo; nad limit se zbytek shrne do jednoho řádku.
    const MAX_LISTED = 5
    for (const product of unbuyable.slice(0, MAX_LISTED)) {
      problems.push({
        text: `Produkt „${product.title}" nejde koupit (chybí cena v Kč nebo varianty).`,
        path: `/products/${product.id}`,
        severity: "bad",
      })
    }
    if (unbuyable.length > MAX_LISTED) {
      problems.push({
        text: `…a dalších ${unbuyable.length - MAX_LISTED} zveřejněných produktů nejde koupit.`,
        path: "/products",
        severity: "bad",
      })
    }
  } catch {
    problems.push({
      text: "Kontrolu produktů se nepodařilo provést.",
      path: null,
      severity: "warn",
    })
  }

  // ── 2. Shipping options exist; pickup has one ──
  try {
    const { data: options } = await query.graph({
      entity: "shipping_option",
      fields: ["id", "name", "provider_id"],
      pagination: { take: 100, skip: 0 },
    })
    if (!(options as any[]).length) {
      problems.push({
        text: "Neexistuje žádná možnost dopravy — objednávku nejde dokončit.",
        path: "/settings/locations",
        severity: "bad",
      })
    } else if (
      !(options as any[]).some((option: any) =>
        String(option.provider_id ?? "").includes("pickup")
      )
    ) {
      problems.push({
        text: "Osobní odběr zatím nemá možnost dopravy (zákazník ho v pokladně neuvidí).",
        path: "/settings/locations",
        severity: "warn",
      })
    }
  } catch {
    problems.push({
      text: "Kontrolu dopravy se nepodařilo provést.",
      path: null,
      severity: "warn",
    })
  }

  // ── 3. The env-var fact: ComGate test mode ──
  const comgateTest = String(process.env.COMGATE_TEST ?? "").toLowerCase()
  if (comgateTest === "true" || comgateTest === "1") {
    problems.push({
      text: "Platby ComGate běží ve ZKUŠEBNÍM režimu — objednávky projdou, ale žádné skutečné peníze nepřijdou.",
      path: null,
      severity: "bad",
    })
  }

  // ── 4. Is the storefront breathing? One ping, 4s budget. ──
  const base = storefrontBase()
  if (base) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 4000)
      /*
       * `manual`, ne `follow` — a je to rozdíl mezi pravdou a poplachem.
       *
       * Obchod na první požadavek odpoví 307 a nastaví `_medusa_cache_id`.
       * Prohlížeč si cookie uloží, pošle ji zpátky a podruhé dostane stránku.
       * `fetch` tady žádné cookies nedrží, takže se stejným požadavkem dostane
       * zase 307 na tutéž adresu — a s `follow` se točil dokola, dokud nenarazil
       * na strop přesměrování, vyhodil výjimku a spadl do `catch` níž. Odtud
       * ta hláška „Obchod se nepodařilo načíst" u obchodu, který normálně jede
       * (ověřeno: bez cookies nekonečná smyčka, s cookies stav 200 po jednom
       * skoku).
       *
       * Tahle kontrola se ptá „odpovídá server?", ne „kolik skoků a cookies
       * stojí cesta k obsahu". Přesměrování je odpověď, tedy důkaz, že obchod
       * žije. Za problém se počítá až 4xx a 5xx — a 405 ne, protože na HEAD
       * někteří hostitelé takhle odpovídají zcela v pořádku.
       */
      const response = await fetch(base, {
        method: "HEAD",
        signal: controller.signal,
        redirect: "manual",
      })
      clearTimeout(timer)
      if (response.status >= 400 && response.status !== 405) {
        problems.push({
          text: `Obchod na ${base} odpovídá chybou ${response.status}.`,
          path: null,
          severity: "bad",
        })
      }
    } catch {
      problems.push({
        text: "Obchod se nepodařilo načíst — zákazníci ho možná nevidí.",
        path: null,
        severity: "bad",
      })
    }
  }

  const settings = await getMerchantSettings(req.scope).catch(() => null)

  res.status(200).json({
    open: problems.filter((p) => p.severity === "bad").length === 0,
    vacation: isVacationActive(settings),
    vacation_until: settings?.vacation_until || null,
    problems,
    checked_at: new Date().toISOString(),
  })
}
