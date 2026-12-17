/**
 * FomChrome — chrome webu Family of Move pro všechny stránky skupiny `(main)`
 * (prototyp 01-hlavni-stranka, „SITE CHROME" + hlavička `header.nav`).
 *
 * Hlavička (logo, svislý štítek, odkazy, hledání / účet / košík), menu přes
 * celou obrazovku, hledání, účet, šuplík košíku (skutečný košík z Medusy),
 * okno „O nás" s kartami týmu ve 3D (`@modules/about`, načítá se až při otevření),
 * rychlý vstup (plovoucí tlačítko + spodní list), lišta a šuplík FAQ
 * s patičkou uvnitř, spodní lišta pod palcem na telefonu, oznámení (toast).
 *
 * Serverová komponenta: z košíku, zákazníka a dopravy spočítá jen to, co
 * chrome kreslí (počet kusů, řádky, doprava zdarma), načte FAQ ze Studia
 * a předá vše klientskému `ChromeProvider` — ten obalí stránku (`children`).
 *
 * Bloky Studia (stránka `global`, položky klíčované popiskem — výchozí texty
 * a seznam popisků v `./copy.ts`):
 * - `global.navigace` — `accent` = svislý štítek u loga; `odkaz.aktivity|
 *   o-nas|aktuality|e-shop|kontakt` (staré `odkaz.galerie|faq` se už
 *   nekreslí), `hledat.vzor`, `ucet`, `kosik`, `zkusebni`, `menu.nadpis`,
 *   `menu.aktivity|o-nas|aktuality|e-shop|kontakt` (staré `menu.krouzky|tabory|
 *   faq|galerie` se nekreslí), `poznamka.stitek`,
 *   `poznamka`, `poznamka.odkaz`, `menu.ucet`, `ucet.prihlasit|registrace|muj|
 *   objednavky|profil|poznamka`, `dok.menu|hledat|vstup|kosik|ucet`
 * - `global.rychly-vstup` — `title`, `accent.0`, položky `krouzky|tabory|o-nas|
 *   novinky|e-shop` (`value` název, `note` podtitul), `gallery[0..4]` fotky
 * - `global.faq-lista` — `lista`, `lista.tlacitko`, `nadpis`, `vse`
 * - `global.paticka-fom` — `slogan`, `skupina.klan|pomoc|stazeni`,
 *   `pomoc.kontakt|doprava|vraceni|faq`, `pravni.podminky|gdpr|cookies|
 *   nastaveni|reklamace`, `copyright` (věta za „© rok")
 * - `global.kosik` — `panel.nadpis`, `panel.prazdny`, `panel.celkem`,
 *   `panel.pokladna`, `panel.pokracovat`, `panel.odebrat`, `doprava.radek`,
 *   `doprava.radek-splneno`, `toast.pridano`
 * - `global.hledani` — `nadpis`, `vzor`, `nic.veta`, `vysledky.e-shop`,
 *   `accent` = návrhy pod polem
 * - `global.socialni-site` — sítě v patě menu (`label`, `value` = adresa)
 * FAQ v šuplíku: prvních šest otázek z `getFaq()` (typ `faqOtazka`), jinak
 * otázky z prototypu.
 */
import type { HttpTypes, StoreCartShippingOption } from "@medusajs/types"

import { getFaq } from "@lib/data/site-copy"
import type { MerchantIdentity } from "@lib/data/merchant"
import { maxPurchasableQuantity } from "@lib/util/availability"
import { isDobirkaFeeLine } from "@lib/util/dobirka"
import { isPackagingLine } from "@lib/util/packaging"
import type { CopyBlocks } from "@lib/util/site-copy"
import type { FooterDownloads } from "@modules/layout/Footer/legal-downloads"
import { getDemoMode } from "@modules/account/FomAccount/demo-session"
import { DEMO_PEOPLE } from "@modules/account/FomAccount/demoData"

import ChromeProvider from "./ChromeProvider"
import { FAQ_FALLBACK } from "./copy"
import type { ChromeCart, ChromeData, ChromeFaq } from "./types"

type Props = {
  cart: HttpTypes.StoreCart | null
  customer: HttpTypes.StoreCustomer | null
  shippingOptions: StoreCartShippingOption[]
  /** Bloky stránky `global` (`getPageCopy("global")`). */
  copy: CopyBlocks
  merchant: MerchantIdentity
  downloads?: FooterDownloads
  children: React.ReactNode
}

export default async function FomChrome({
  cart,
  customer,
  shippingOptions,
  copy,
  merchant,
  downloads,
  children,
}: Props) {
  const faqData = await getFaq().catch(() => ({ questions: [] }))
  const faq: ChromeFaq[] = faqData.questions.length
    ? faqData.questions.slice(0, 6).map((row) => ({
        q: row.question,
        a: row.answer,
        tag: row.kategorie,
        docId: row.docId,
        docType: row.docType,
      }))
    : FAQ_FALLBACK.map(([q, tag, a]) => ({ q, a, tag, docId: null, docType: null }))

  const name = customer
    ? [customer.first_name, customer.last_name].filter(Boolean).join(" ").trim() ||
      customer.email ||
      ""
    : ""

  // Ukázka bez backendu: přihlášení předvádí cookie `fom_demo_ucet` (viz demo-session).
  const demo = customer ? null : await getDemoMode()

  const data: ChromeData = {
    cart: chromeCart(cart, shippingOptions),
    customer: customer
      ? { name }
      : demo
        ? { name: `${DEMO_PEOPLE[demo].first} ${DEMO_PEOPLE[demo].last}` }
        : null,
    faq,
    merchant: {
      name: merchant.name,
      address: merchant.address,
      registrationNumber: merchant.registrationNumber,
    },
    downloads,
    blocks: {
      nav: copy["global.navigace"],
      quick: copy["global.rychly-vstup"],
      faq: copy["global.faq-lista"],
      footer: copy["global.paticka-fom"],
      cart: copy["global.kosik"],
      search: copy["global.hledani"],
      socials: copy["global.socialni-site"],
    },
  }

  return <ChromeProvider data={data}>{children}</ChromeProvider>
}

/** Košík zúžený na to, co kreslí šuplík — do prohlížeče nejde celý objekt Medusy. */
function chromeCart(
  cart: HttpTypes.StoreCart | null,
  shippingOptions: StoreCartShippingOption[]
): ChromeCart | null {
  if (!cart) return null
  const items = [...(cart.items ?? [])]
  const fee = (item: HttpTypes.StoreCartLineItem) =>
    isPackagingLine(item) || isDobirkaFeeLine(item)

  const products = items
    .filter((item) => !fee(item))
    .sort((a, b) => ((a.created_at ?? "") > (b.created_at ?? "") ? -1 : 1))

  const lines = [...products, ...items.filter(fee)].map((item) => {
    const options = (item.variant?.options ?? [])
      .map((option) => option?.value)
      .filter(Boolean)
      .join(" · ")
    const variantTitle = item.variant_title || item.variant?.title || ""
    return {
      id: item.id,
      kind: fee(item) ? ("fee" as const) : ("product" as const),
      title: item.product_title || item.title || "",
      handle: item.product_handle ?? null,
      thumbnail: item.thumbnail || item.variant?.product?.images?.[0]?.url || null,
      variant: options || (/^default/i.test(variantTitle) ? "" : variantTitle),
      quantity: item.quantity,
      total: Number(item.total ?? item.subtotal ?? 0),
      max: Math.min(maxPurchasableQuantity(item.variant, 10), 10),
      bundleId: (item.metadata?.bundle_id as string | undefined) ?? null,
    }
  })

  return {
    currencyCode: cart.currency_code,
    count: products.reduce((sum, item) => sum + item.quantity, 0),
    total: Number(cart.total ?? 0),
    lines,
    freeShipping: freeShippingOf(cart, shippingOptions),
  }
}

/**
 * Doprava zdarma — stejné pravidlo jako `FreeShippingPriceNudge`: cena
 * dopravy 0 s pravidlem `item_total` v měně košíku.
 */
function freeShippingOf(cart: HttpTypes.StoreCart, options: StoreCartShippingOption[]) {
  for (const option of options ?? []) {
    for (const price of option.prices ?? []) {
      if (price.currency_code !== cart.currency_code || price.amount !== 0) continue
      const rule = (price.price_rules ?? []).find((r) => r.attribute === "item_total")
      if (!rule) continue
      const current = Number(cart.item_total ?? 0)
      const target = Number(rule.value)
      const op = rule.operator
      const reached =
        op === "gt"
          ? current > target
          : op === "gte"
            ? current >= target
            : op === "lt"
              ? current < target
              : op === "lte"
                ? current <= target
                : current === target
      const remaining =
        reached || op === "lt" || op === "lte"
          ? 0
          : Math.max(0, target + (op === "gt" ? 1 : 0) - current)
      return {
        reached,
        remaining,
        percentage: Math.max(0, Math.min(100, target > 0 ? (current / target) * 100 : 100)),
      }
    }
  }
  return null
}
