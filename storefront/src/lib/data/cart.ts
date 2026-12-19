"use server"

import { sdk } from "@lib/config"
import medusaError from "@lib/util/medusa-error"
import { HttpTypes } from "@medusajs/types"
import { revalidateTag } from "next/cache"
import { RedirectType, redirect } from "next/navigation"
import {
  getAuthHeaders,
  getCacheOptions,
  getCacheTag,
  getCartId,
  removeCartId,
  setCartId,
  setRegionChoice,
} from "./cookies"
import { retrieveCustomer } from "./customer"
import { getRegion } from "./regions"
import { toCzechErrorMessage } from "@lib/util/error-messages"
import {
  isMadeToOrderLine,
  productionLeadTimeLabel,
  productionTermsFor,
  type ProductionLeadTime,
} from "@lib/util/commission"
import { getProductionProfile } from "./made-to-order"
import {
  latestAckAt,
  readCommissionBrief,
  type ProductionProfile,
} from "@lib/util/made-to-order"
import {
  consentMetadataPatch,
  validAckIso,
} from "@modules/checkout/components/legal-consent/consent-metadata"
import { getPublishedLegalRegistry } from "./legal-registry"
import {
  normalizujDic,
  normalizujIco,
  zkontrolujFirmu,
} from "@lib/util/firma"
import { looksLikeVoucherCode } from "@lib/util/gift-voucher-code"
import { localeForCountry } from "@lib/util/email-locale"
import { getContactEmails } from "./site-copy"

/**
 * Retrieves a cart by its ID. If no ID is provided, it will use the cart ID from the cookies.
 * @param cartId - optional - The ID of the cart to retrieve.
 * @returns The cart object if found, or null if not found.
 */
export async function retrieveCart(cartId?: string) {
  const id = cartId || (await getCartId())

  if (!id) {
    return null
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const next = {
    ...(await getCacheOptions("carts")),
  }

  return await sdk.client
    .fetch<HttpTypes.StoreCartResponse>(`/store/carts/${id}`, {
      method: "GET",
      query: {
        /* `items.product.categories.handle`: checkout has to know whether a line is
           zakázková výroba, and the handle is the readable, admin-stable way to ask. The
           relation already comes back — only the ids, which say nothing on their own.

           `items.is_discountable` a `items.compare_at_unit_price`: podle nich se
           pozná kus, na který slevový kód neplatí (`lib/util/sleva.ts`). Jsou
           vyjmenované, ne ponechané na `*items` — je to jediné místo, kde se
           dá poznat, že se na ně někdo spoléhá. */
        fields:
          "*items, *region, *items.product, *items.variant, *items.thumbnail, *items.metadata, +items.total, +items.is_discountable, +items.compare_at_unit_price, *promotions, +shipping_methods.name, +items.product.categories.handle, +items.product.metadata",
      },
      headers,
      next,
      cache: "force-cache",
    })
    /*
     * Dokončený košík je pro obchod tentýž případ jako žádný košík.
     *
     * Objednávku teď zakládá server z ověřeného oznámení o platbě, ne prohlížeč
     * — a ten se k „dokončeno" nemusí vůbec dostat: zákazník zavře záložku na
     * bráně, nebo se z ní vrátí až po chvíli. Cookie ale pořád ukazuje na ten
     * košík, a ten je od té chvíle dokončený a nezměnitelný. Bez téhle podmínky
     * by mu odznak u ikony dál ukazoval už koupené kusy, otevřel je na stránce
     * košíku a přidání dalšího kusu by skončilo chybou od Medusy.
     *
     * Vrací se `null`, ne smazaná cookie: čte se to i při vykreslování, kde
     * Next zápis do cookies zakazuje. Nový košík si založí `getOrSetCart` při
     * nejbližším přidání do košíku a cookie přepíše.
     */
    .then(({ cart }) => (cart?.completed_at ? null : cart))
    .catch(() => null)
}

export async function getOrSetCart(countryCode: string) {
  const region = await getRegion(countryCode)

  if (!region) {
    throw new Error(`Region not found for country code: ${countryCode}`)
  }

  let cart = await retrieveCart()

  const headers = {
    ...(await getAuthHeaders()),
  }

  if (!cart) {
    const cartResp = await sdk.store.cart.create(
      // Jazyk e-mailů podle zvolené země (lib/util/email-locale) — Medusa
      // metadata košíku zkopíruje do objednávky a backend podle nich píše
      // zákazníkovi. Země zvlášť, protože region „Europe" jich má víc.
      {
        region_id: region.id,
        metadata: { locale: localeForCountry(countryCode), country_code: countryCode.toLowerCase() },
      },
      {},
      headers
    )
    cart = cartResp.cart

    await setCartId(cart.id)

  const cartCacheTag = await getCacheTag("carts")
  if (cartCacheTag) revalidateTag(cartCacheTag)
  }

  if (cart && cart?.region_id !== region.id) {
  await sdk.store.cart.update(cart.id, { region_id: region.id }, {}, headers)
  const cartCacheTag = await getCacheTag("carts")
  if (cartCacheTag) revalidateTag(cartCacheTag)
  }

  // Země se v rámci regionu změnit dá i bez změny regionu (sk → de v „Europe").
  if (cart) {
    await stampCartLocale(countryCode, cart)
  }

  return cart
}

/**
 * Zapíše na košík jazyk e-mailů a zemi obchodu, když se liší od zvolené
 * země. Nikdy nevyhodí — jazyk e-mailu nesmí zastavit nákup; backend má
 * záložní odvození z doručovací adresy.
 */
async function stampCartLocale(
  countryCode: string | null | undefined,
  cart?: HttpTypes.StoreCart | null
): Promise<void> {
  const country = (countryCode ?? "").trim().toLowerCase()
  if (!country) return
  const locale = localeForCountry(country)
  const meta = (cart?.metadata ?? {}) as Record<string, unknown>
  if (cart && meta.locale === locale && meta.country_code === country) return
  try {
    // Sloučení proti čerstvému košíku — update metadata nahrazuje celé.
    await mergeCartMetadata({ locale, country_code: country }, cart?.id)
  } catch {
    // Bez košíku nebo při chybě nic — viz komentář nahoře.
  }
}

export async function updateCart(
  data: HttpTypes.StoreUpdateCart,
  explicitCartId?: string
) {
  const cartId = explicitCartId || (await getCartId())

  if (!cartId) {
    throw new Error("No existing cart found, please create one before updating")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.cart
    .update(cartId, data, {}, headers)
    .then(async ({ cart }) => {
      const cartCacheTag = await getCacheTag("carts")
      if (cartCacheTag) revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      if (fulfillmentCacheTag) revalidateTag(fulfillmentCacheTag)

      return cart
    })
    .catch(medusaError)
}

export async function addToCart({
  variantId,
  quantity,
  countryCode,
  metadata = {},
  cartId,
}: {
  variantId: string
  quantity: number
  countryCode: string
  metadata?: Record<string, any>
  cartId?: string
}): Promise<{ success: boolean; message?: string }> {
  try {
    if (!variantId) {
      return { success: false, message: "Missing variant ID when adding to cart" }
    }

    const cart = cartId
      ? await retrieveCart(cartId)
      : await getOrSetCart(countryCode)

    if (!cart) {
      return { success: false, message: "Error retrieving or creating cart" }
    }

    const headers = {
      ...(await getAuthHeaders()),
    }

    await sdk.client.fetch<{
      cart: HttpTypes.StoreCart
    }>(`/store/carts/${cart.id}/line-items-custom`, {
      method: "POST",
      body: {
        variant_id: variantId,
        quantity,
        metadata,
      },
      headers,
    })

    const cartCacheTag = await getCacheTag("carts")
    if (cartCacheTag) revalidateTag(cartCacheTag)

    const fulfillmentCacheTag = await getCacheTag("fulfillment")
    if (fulfillmentCacheTag) revalidateTag(fulfillmentCacheTag)

    return { success: true }
  } catch (e: any) {
    // Normalize Medusa error messages — a do logu i tu původní, viz
    // `initiatePaymentSession` níž. Přeložená věta se k nám nedostane.
    console.error(`[košík] přidání do košíku selhalo: ${e?.message ?? e}`)
    const message = toCzechErrorMessage(e?.message)
    return { success: false, message }
  }
}

/**
 * Nastavení dárkového poukazu, který už leží v košíku (30. 10. 2026).
 *
 * Hodnota, podoba a obdarovaný se vyplňují až tady — na stránce produktu je
 * jen „Přidat do košíku". Cenu řádku, metadata i potřebu dopravy srovná
 * backend (`/store/carts/:id/line-items/:line_id/gift-voucher`); tady se jen
 * zahodí mezipaměť a — když v košíku zbyl jen elektronický poukaz — smaže
 * doprava zvolená dřív, aby se neplatilo poštovné za e-mail.
 */
export async function setGiftVoucherLine(input: {
  lineId: string
  kind: "electronic" | "physical"
  /** Jen u poukazu s vlastní částkou. */
  amount?: string | number | null
  recipientName?: string | null
  recipientEmail?: string | null
  dedication?: string | null
}): Promise<{ success: boolean; message?: string }> {
  const cartId = await getCartId()
  if (!cartId) {
    return { success: false, message: "Košík už není k dispozici." }
  }

  const headers = { ...(await getAuthHeaders()) }

  try {
    await sdk.client.fetch(`/store/carts/${cartId}/line-items/${input.lineId}/gift-voucher`, {
      method: "POST",
      body: {
        kind: input.kind,
        amount: input.amount ?? null,
        recipient_name: input.recipientName ?? "",
        recipient_email: input.recipientEmail ?? "",
        dedication: input.dedication ?? "",
      },
      headers,
    })
  } catch (error: any) {
    console.error(`[poukaz] nastavení poukazu selhalo: ${error?.message ?? error}`)
    return { success: false, message: toCzechErrorMessage(error?.message) }
  }

  const cartCacheTag = await getCacheTag("carts")
  if (cartCacheTag) revalidateTag(cartCacheTag)
  const fulfillmentCacheTag = await getCacheTag("fulfillment")
  if (fulfillmentCacheTag) revalidateTag(fulfillmentCacheTag)

  // Elektronický poukaz dopravu nepotřebuje — zvolenou odjinud je nutné zrušit.
  await dropShippingIfNotNeeded(cartId).catch(() => false)

  return { success: true }
}

/**
 * Košík už byl dokončen do objednávky. Objednávku teď zakládá server z ověřené
 * platby, takže prohlížeč `removeCartId` nemusí nikdy spustit — cookie dál
 * ukazuje na dokončený (neměnitelný) košík. Operace na něj (smazat/změnit
 * položku) pak Medusa odmítne „already completed". Není to chyba uživatele a
 * nesmí to shodit UI 500.
 */
const isCompletedCartError = (error: any): boolean =>
  typeof error?.message === "string" &&
  (error.message.includes("already completed") ||
    error.message.includes("is completed"))

/** Zapomene zapomenutou cookie dokončeného košíku a obnoví lištu/odznak. */
const forgetCompletedCart = async () => {
  await removeCartId()
  const cartCacheTag = await getCacheTag("carts")
  if (cartCacheTag) revalidateTag(cartCacheTag)
}

/**
 * „Smazat košík" — vysype celý košík naráz (všechny položky i uložené věci,
 * třeba brief u zakázky). Maže JEDNOTLIVÉ položky (ne jen cookie), takže košík
 * zůstane prázdný a nespustí „opuštěný košík" e-mail. Dokončený/neexistující
 * košík jen zapomene. Best-effort po položkách, ať jedna selhaná nezastaví zbytek.
 */
export async function clearCart(): Promise<void> {
  const cart = await retrieveCart()
  if (!cart?.id) {
    await forgetCompletedCart()
    return
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  for (const item of cart.items ?? []) {
    await sdk.store.cart
      .deleteLineItem(cart.id, item.id, {}, headers)
      .catch(() => undefined)
  }

  const cartCacheTag = await getCacheTag("carts")
  if (cartCacheTag) revalidateTag(cartCacheTag)
  const fulfillmentCacheTag = await getCacheTag("fulfillment")
  if (fulfillmentCacheTag) revalidateTag(fulfillmentCacheTag)
}

export async function updateLineItem({
  lineId,
  quantity,
}: {
  lineId: string
  quantity: number
}) {
  if (!lineId) {
    throw new Error("Missing lineItem ID when updating line item")
  }

  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("Missing cart ID when updating line item")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.store.cart
    .updateLineItem(cartId, lineId, { quantity }, {}, headers)
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      if (cartCacheTag) revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      if (fulfillmentCacheTag) revalidateTag(fulfillmentCacheTag)
    })
    .catch(async (error) => {
      if (isCompletedCartError(error)) {
        await forgetCompletedCart()
        return
      }
      medusaError(error)
    })
}

export async function deleteLineItem(lineId: string) {
  if (!lineId) {
    throw new Error("Missing lineItem ID when deleting line item")
  }

  const cartId = await getCartId()

  // Bez košíku není co mazat (cookie vypršela, objednávka se dokončila a košík
  // se smazal, …). Tiše skonči — házet 500 na akci z lišty/dropdownu je k ničemu.
  if (!cartId) {
    return
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.store.cart
    .deleteLineItem(cartId, lineId, {}, headers)
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      if (cartCacheTag) revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)
    })
    .catch(async (error) => {
      if (isCompletedCartError(error)) {
        await forgetCompletedCart()
        return
      }
      medusaError(error)
    })
}

export async function setShippingMethod({
  cartId,
  shippingMethodId,
}: {
  cartId: string
  shippingMethodId: string
}): Promise<{ success: boolean; message?: string }> {
  try {
    const headers = {
      ...(await getAuthHeaders()),
    }

    await sdk.store.cart.addShippingMethod(
      cartId,
      { option_id: shippingMethodId },
      {},
      headers
    )

    const cartCacheTag = await getCacheTag("carts")
    if (cartCacheTag) revalidateTag(cartCacheTag)

    return { success: true }
  } catch (e: any) {
    /*
     * Krok dopravy uměl selhat úplně tiše — a přitom je to nejkřehčí místo
     * pokladny: změna dopravy mění celkovou částku a Medusa při tom maže
     * platební relace. Když se některá smazat nedá, spadne celý krok
     * hláškou, kterou zákazník nikdy neuvidí a my bez tohohle řádku taky ne.
     */
    console.error(`[doprava] způsob dopravy se nepodařilo nastavit: ${e?.message ?? e}`)
    const message = toCzechErrorMessage(e?.message)
    return { success: false, message }
  }
}

export async function initiatePaymentSession(
  cart: HttpTypes.StoreCart,
  data: HttpTypes.StoreInitializePaymentSession
): Promise<{ success: boolean; data?: any; message?: string }> {
  try {
    const headers = {
      ...(await getAuthHeaders()),
    }

    /*
     * Zakázka = jen ZÁLOHA teď, zbytek později. Standardní založení platební
     * relace vytvoří payment collection na PLNOU částku košíku, takže by brána
     * naúčtovala celek. `/made-to-order-payment` spočítá správnou částku k
     * úhradě (plná cena běžných položek + záloha u zakázek — i v míchaném košíku)
     * a nastaví ji na collection. Relaci pak zakládáme PŘÍMO na téhle collection,
     * ať se neudělá nová na plnou částku. U běžného košíku se nic nemění.
     */
    let activeCart = cart
    if (((cart?.items ?? []) as any[]).some(isMadeToOrderLine)) {
      const prep = await sdk.client.fetch<{
        payment?: { payment_collection_id?: string }
      }>(`/store/carts/${cart.id}/made-to-order-payment`, {
        method: "POST",
        headers,
      })
      const pcId = prep?.payment?.payment_collection_id
      if (pcId) {
        activeCart = {
          ...cart,
          payment_collection: {
            ...((cart as any)?.payment_collection ?? {}),
            id: pcId,
          },
        } as any
      }
    }

    const resp = await sdk.store.payment.initiatePaymentSession(
      activeCart,
      data,
      {},
      headers
    )
    const cartCacheTag = await getCacheTag("carts")
    if (cartCacheTag) revalidateTag(cartCacheTag)
    return { success: true, data: resp }
  } catch (e: any) {
    /*
     * Bez tohohle řádku byla pokladna slepá.
     *
     * Chyba se přeložila do češtiny, vrátila jako `message` a tím to
     * skončilo: zákazník viděl obecné „Něco se nepovedlo" a nikde — ani
     * v logu — nezůstalo, co se stalo. Na rozdíl od ostatních volání tady
     * chybu nezpracovává `medusaError`, který původní hlášku vypisuje.
     * Metoda je v logu schválně: liší se právě mezi metodami, co brána
     * přijme, a bez ní se nedá poznat, která z nich zlobí.
     */
    console.error(
      `[platba] relaci se nepodařilo založit (${data?.provider_id ?? "?"}` +
        `${(data as any)?.data?.method ? ` / ${(data as any).data.method}` : ""}` +
        `): ${e?.response?.status ?? ""} ${e?.message ?? e}`
    )

    const message = toCzechErrorMessage(e?.message)
    return { success: false, message }
  }
}

/**
 * Zobrazovací synchronizace doběrečného před rekapitulací.
 *
 * Přechod na platbu kartou zakládá relaci až z posledního tlačítka (souhlas
 * musí existovat dřív než platba), takže po přepnutí z dobírky by v
 * rekapitulaci strašilo doběrečné, které už neplatí. Tohle řekne backendu,
 * kam zákazník míří; položka poplatku a součet se srovnají hned. Vynucení
 * zůstává na serveru (platební relace + kontrola při dokončení) — selhání
 * téhle synchronizace proto smí být tiché: brána i dokončení počítají správně.
 */
export async function syncPaymentChoice(providerId: string): Promise<void> {
  const cartId = await getCartId()
  if (!cartId || !providerId) return
  try {
    const headers = {
      ...(await getAuthHeaders()),
    }
    await sdk.client.fetch(`/store/carts/${cartId}/payment-choice`, {
      method: "POST",
      headers,
      body: { provider_id: providerId },
    })
    const cartCacheTag = await getCacheTag("carts")
    if (cartCacheTag) revalidateTag(cartCacheTag)
  } catch (e: any) {
    console.error(
      `[platba] doběrečné se nepodařilo srovnat s výběrem platby: ${e?.message ?? e}`
    )
  }
}

/**
 * Košík bez zboží k odeslání (jen elektronický poukaz) nesmí nést dopravu
 * zvolenou dřív — backend ji smaže, jen když opravdu nic dopravu nepotřebuje.
 */
export async function dropShippingIfNotNeeded(cartId: string): Promise<boolean> {
  try {
    const headers = {
      ...(await getAuthHeaders()),
    }
    const { dropped } = await sdk.client.fetch<{ dropped: number }>(
      `/store/carts/${cartId}/drop-shipping`,
      { method: "POST", headers }
    )
    if (dropped) {
      const cartCacheTag = await getCacheTag("carts")
      if (cartCacheTag) revalidateTag(cartCacheTag)
    }
    return dropped > 0
  } catch (e: any) {
    console.error(`[doprava] zbytečnou dopravu se nepodařilo odebrat: ${e?.message ?? e}`)
    return false
  }
}

/**
 * Attempts to capture a payment on the backend. Expects a store API route to handle capture.
 * If the route is not available, this will fail gracefully and the caller can fallback to placeOrder.
 */
export async function capturePayment({
  cartId,
  paymentSessionId,
  providerId,
  payload = {},
}: {
  cartId: string
  paymentSessionId?: string
  providerId?: string
  payload?: Record<string, any>
}): Promise<{ success: boolean; data?: any; message?: string }> {
  try {
    const headers = {
      ...(await getAuthHeaders()),
    }
    const res = await sdk.client
      .fetch<{
        ok: boolean
        data?: any
        message?: string
      }>(`/store/payment/capture`, {
        method: "POST",
        headers,
        body: {
          cart_id: cartId,
          payment_session_id: paymentSessionId,
          provider_id: providerId,
          payload,
        },
      })

    return { success: !!res.ok, data: res.data, message: res.message }
  } catch (e: any) {
    const message = toCzechErrorMessage(e?.message)
    return { success: false, message }
  }
}

export async function initComgateMetadata({
  cartId,
  email,
  firstName,
  lastName,
}: {
  cartId: string
  email?: string | null
  firstName?: string | null
  lastName?: string | null
}): Promise<{ success: boolean; message?: string }> {
  try {
    const headers = {
      ...(await getAuthHeaders()),
    }
    await sdk.store.cart.update(
      cartId,
      {
        metadata: {
          comgate_order_ref: cartId,
          comgate_email: email ?? null,
          comgate_first_name: firstName ?? null,
          comgate_last_name: lastName ?? null,
        },
      },
      {},
      headers
    )
    const cartCacheTag = await getCacheTag("carts")
    if (cartCacheTag) revalidateTag(cartCacheTag)
    return { success: true }
  } catch (e: any) {
    return { success: false, message: toCzechErrorMessage(e?.message) }
  }
}

export async function applyPromotions(codes: string[]) {
  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("No existing cart found")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.cart
    .update(cartId, { promo_codes: codes }, {}, headers)
    .then(async ({ cart }) => {
      const cartCacheTag = await getCacheTag("carts")
      if (cartCacheTag) revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      if (fulfillmentCacheTag) revalidateTag(fulfillmentCacheTag)

      // return the updated cart so callers can inspect applied promotions
      return cart
    })
    .catch(medusaError)
}

export async function applyGiftCard(code: string) {
  //   const cartId = getCartId()
  //   if (!cartId) return "No cartId cookie found"
  //   try {
  //     await updateCart(cartId, { gift_cards: [{ code }] }).then(() => {
  //       revalidateTag("cart")
  //     })
  //   } catch (error: any) {
  //     throw error
  //   }
}

export async function removeDiscount(code: string) {
  // const cartId = getCartId()
  // if (!cartId) return "No cartId cookie found"
  // try {
  //   await deleteDiscount(cartId, code)
  //   revalidateTag("cart")
  // } catch (error: any) {
  //   throw error
  // }
}

export async function removeGiftCard(
  codeToRemove: string,
  giftCards: any[]
  // giftCards: GiftCard[]
) {
  //   const cartId = getCartId()
  //   if (!cartId) return "No cartId cookie found"
  //   try {
  //     await updateCart(cartId, {
  //       gift_cards: [...giftCards]
  //         .filter((gc) => gc.code !== codeToRemove)
  //         .map((gc) => ({ code: gc.code })),
  //     }).then(() => {
  //       revalidateTag("cart")
  //     })
  //   } catch (error: any) {
  //     throw error
  //   }
}

/**
 * Merges a metadata patch into the cart WITHOUT trusting the caller's copy.
 *
 * Cart updates replace `metadata` wholesale, and client components hold stale
 * carts — spreading `cart.metadata` from a prop could resurrect an old
 * `production_payment_amount` seconds before the customer is charged by it.
 * So the merge base is always a fresh server-side read.
 */
export async function mergeCartMetadata(
  patch: Record<string, unknown>,
  cartId?: string
) {
  const id = cartId || (await getCartId())
  if (!id) {
    throw new Error("Košík se nepodařilo najít.")
  }
  const fresh = await retrieveCart(id)
  return updateCart(
    { metadata: { ...((fresh?.metadata as Record<string, unknown>) ?? {}), ...patch } },
    id
  )
}

/**
 * Zapíše souhlas s obchodními podmínkami (a u zakázky poučení o vyloučení
 * odstoupení) na košík — těsně před odesláním objednávky / založením platby,
 * na každé platební cestě (ComGate, dobírka, odběr, testovací, express).
 *
 * Verze dokumentů se berou z registru TADY, na serveru — viz
 * `consent-metadata.ts`. Jestli košík zakázku obsahuje, rozhoduje taky server
 * z čerstvého košíku, ne prohlížeč: zakázka bez potvrzeného poučení se
 * nezapíše jako souhlas a objednávka se neodešle.
 */
export async function recordCheckoutConsent(input: {
  cartId?: string
  /** Kdy zákazník zaškrtl souhlas (ISO z prohlížeče). */
  clientAcceptedAt?: string
  /** Zaškrtl zákazník poučení u zakázkové výroby? (Všechna zaškrtnutí.) */
  madeToOrderAck: boolean
  /**
   * Z-A „zakázka = položka": čas zaškrtnutí poučení Z10 PRO KAŽDÝ zakázkový
   * řádek (id řádku → ISO z prohlížeče). Zapíše se k řádku jako
   * `metadata.made_to_order.ack_at` — Medusa řádek zkopíruje do objednávky,
   * takže důkaz zůstane u výrobku, kterého se týká. Klíč `cart` = jedno
   * zaškrtnutí za celý košík (zakázka jen z režimu platby, bez řádku).
   */
  madeToOrderAcks?: Record<string, string | undefined>
  /**
   * Země obchodu, ve které zákazník objednává — poslední slovo o jazyku
   * e-mailů (`metadata.locale`). Express checkout zakládá vlastní košík
   * mimo `getOrSetCart`, proto se jazyk zapisuje i tady, těsně před
   * objednávkou, na každé platební cestě.
   */
  countryCode?: string
}): Promise<void> {
  const id = input.cartId || (await getCartId())
  if (!id) {
    throw new Error("Košík se nepodařilo najít.")
  }
  const fresh = await retrieveCart(id)
  if (!fresh) {
    throw new Error("Košík se nepodařilo najít.")
  }

  const madeToOrderLines = ((fresh.items ?? []) as any[]).filter(isMadeToOrderLine)
  const hasMadeToOrderLine = madeToOrderLines.length > 0
  if (hasMadeToOrderLine && !input.madeToOrderAck) {
    throw new Error(
      "U zboží vyrobeného na zakázku prosím potvrďte, že ho nelze vrátit ve 14denní lhůtě."
    )
  }

  /* Per položka: server soudí z ČERSTVÉHO košíku, které řádky jsou zakázka.
     Řádek bez vlastního času (prohlížeč zná jen jedno zaškrtnutí — starší
     klient, nebo jedna zakázka) dostane čas společný. */
  const acks = input.madeToOrderAcks ?? {}
  const sharedAckAt = latestAckAt(acks) ?? input.clientAcceptedAt ?? null
  if (hasMadeToOrderLine && input.madeToOrderAck) {
    const headers = { ...(await getAuthHeaders()) }
    await Promise.all(
      madeToOrderLines.map(async (line: any) => {
        const ackAt = validAckIso(acks[line.id] ?? acks.cart ?? sharedAckAt)
        if (!ackAt) return
        const brief = readCommissionBrief(line)
        if (brief.ack_at === ackAt) return
        /*
         * Jen čas zaškrtnutí, přes vlastní cestu briefu.
         *
         * Dvě pasti najednou (30. 10. 2026): nativní úprava položky ověřuje
         * cenu varianty, a výrobek s cenou po domluvě žádnou nemá — souhlas
         * by u něj spadl a objednávka nevznikla. A skládat `made_to_order`
         * znovu ze `specification` by u řádku s víc kusy smazalo zadání
         * všech kusů. Backend si zápis poskládá sám a kusů se nedotkne.
         */
        await sdk.client.fetch(
          `/store/carts/${id}/line-items/${line.id}/brief`,
          { method: "POST", body: { ack_at: ackAt }, headers }
        )
      })
    )
  }

  const patch = consentMetadataPatch({
    // Verze z publikovaného sloučeného registru (repo + Studio, bez konceptů).
    registry: await getPublishedLegalRegistry(),
    now: new Date(),
    clientAcceptedAt: input.clientAcceptedAt,
    // I potvrzení, které prohlížeč poslal navíc (zakázku poznal z profilu
    // výroby), je důkaz poučení — neškodí ho uložit.
    madeToOrder: hasMadeToOrderLine || input.madeToOrderAck,
    // Čas posledního zaškrtnutí (u víc zakázek nejpozdější z nich).
    madeToOrderAckAt: sharedAckAt,
  })

  const country = (input.countryCode ?? "").trim().toLowerCase()

  await updateCart(
    {
      metadata: {
        ...((fresh.metadata as Record<string, unknown>) ?? {}),
        ...patch,
        ...(country ? { locale: localeForCountry(country), country_code: country } : {}),
      },
    },
    id
  )
}

/**
 * Výrobní lhůta zakázkových položek pro předsmluvní souhrn („hotovo zhruba za
 * 14–42 dní"). Čte veřejný profil výroby produktu (týž, co ukazuje stránka
 * produktu) — přepis lhůty u varianty má přednost. `label: null` = profil
 * lhůtu nemá (nebo produkt profil nemá, zakázka je jen kategorií).
 */
export async function listProductionLeadTimes(
  lines: { id: string; product_id?: string | null; variant_id?: string | null; title?: string | null }[]
): Promise<ProductionLeadTime[]> {
  const productIds = Array.from(
    new Set(lines.map((line) => line.product_id).filter((id): id is string => Boolean(id)))
  ).slice(0, 20)

  const profiles = new Map<string, ProductionProfile | null>()
  await Promise.all(
    productIds.map(async (productId) => {
      profiles.set(productId, await getProductionProfile(productId).catch(() => null))
    })
  )

  return lines.map((line) => {
    const profile = line.product_id ? profiles.get(line.product_id) ?? null : null
    return {
      line_id: line.id,
      title: line.title ?? "",
      label: productionLeadTimeLabel(profile, line.variant_id),
      // Záloha % a lhůta od zahájení pro předsmluvní informace (audit § 0, Z10).
      ...productionTermsFor(profile, line.variant_id),
    }
  })
}

/**
 * Proč se stav kódu zjišťuje zvlášť.
 *
 * `POST /store/carts/:id` s `promo_codes` neplatný kód TIŠE ZAHODÍ — vrátí
 * košík bez něj a nic neřekne. Z té odpovědi se tedy pozná jen „neuplatnilo
 * se", což je pro člověka u pokladny bezcenné: překlep a kód, kterému došla
 * platnost, chtějí každý jinou reakci. Důvod proto říká vlastní routa
 * `/store/promotions/:code` (backend).
 *
 * Když ta routa není k dispozici — starší backend, výpadek —, vrátí se
 * obecná hláška. Nasazení storefrontu tím nezávisí na nasazení backendu.
 */
type StavKodu =
  | { exists: false }
  | { exists: true; valid: true }
  | {
      exists: true
      valid: false
      reason: "inactive" | "not-started" | "expired"
    }

async function zjistiStavKodu(code: string): Promise<StavKodu | null> {
  return sdk.client
    .fetch<StavKodu>(`/store/promotions/${encodeURIComponent(code)}`, {
      method: "GET",
      cache: "no-store",
    })
    .catch(() => null)
}

/** Proč se kód neuplatnil, česky a konkrétně. */
async function procNeprosel(code: string): Promise<string> {
  const stav = await zjistiStavKodu(code)

  if (!stav) {
    return "Kód se nepodařilo uplatnit. Zkuste to prosím ještě jednou."
  }

  if (!stav.exists) {
    return "Takový kód neznáme. Zkontrolujte prosím, jestli sedí."
  }

  if (stav.valid) {
    /* Kód platí, ale košíku nevyhověl — třeba nedosáhl minimální částky nebo
       je vázaný na jiné zboží. Podmínky se schválně nevypisují: routa je
       veřejná a nemá je komu prozrazovat. */
    return "Tenhle kód na váš košík nesedí — platí pro jiné zboží nebo objednávku."
  }

  if (stav.reason === "expired") {
    return "Platnost tohohle kódu už vypršela."
  }

  if (stav.reason === "not-started") {
    return "Tenhle kód začne platit až později."
  }

  return "Tenhle kód už neplatí."
}

/**
 * Vrátit košíku seznam kódů, který měl, než se na něj sáhlo.
 *
 * Vlastní `try`: tohle je úklid po neúspěchu a nesmí ten neúspěch přebít
 * jinou chybou. Když selže i návrat, zůstane košík bez kódu — nepříjemné,
 * ale pořád lepší než místo „kód neplatí" ukázat něco o síti.
 */
async function vratKody(kody: string[]) {
  try {
    await applyPromotions(kody)
  } catch {
    /* Vědomě spolknuto — viz výš. */
  }
}

/**
 * Co se po zadání kódu napíše pod pole.
 *
 * Druh je součástí odpovědi, ne odhad na straně komponenty. „Váš kód s větší
 * slevou jsme nechali" je dobrá zpráva a v červeném rámečku s vykřičníkem
 * vypadá jako selhání — a naopak. Rozhodnout to umí jen ten, kdo ví, co se
 * stalo.
 */
export type VysledekKodu = {
  text: string
  druh: "chyba" | "info"
}

const chyba = (text: string): VysledekKodu => ({ text, druh: "chyba" })
const info = (text: string): VysledekKodu => ({ text, druh: "info" })

/** Míří akce na dopravu, ne na zboží? */
const miriNaDopravu = (akce: any): boolean =>
  akce?.application_method?.target_type === "shipping_methods"

/** Úvodní věta obou zpráv o nahrazení — pravidlo se říká pokaždé stejně. */
const JEDEN_KOD = "Můžete mít jen jeden slevový kód na objednávku."

/**
 * Dárkový poukaz v poli slevového kódu.
 *
 * Každý zaplacený poukaz je v Meduse slevová akce s tímtéž kódem (pevná
 * částka = zůstatek, `backend/src/lib/gift-voucher-promotion.ts`). Uplatňuje
 * se tedy stejně jako slevový kód, ale podle jiných pravidel: do „jednoho
 * slevového kódu na objednávku" se nepočítá, nenahrazuje ho a poukazů může
 * být v košíku víc. Jestli zadaný kód je poukaz a v jakém je stavu, řekne
 * backend (`/store/gift-voucher-codes/:code`) — z odpovědi na zápis do košíku
 * se to poznat nedá (neplatný kód Medusa tiše zahodí, viz `StavKodu`).
 */
type StavPoukazu =
  | { is_voucher: false }
  | {
      is_voucher: true
      /** Normalizovaný tvar — ten se posílá do košíku. */
      code: string
      state: "active" | "pending_payment" | "used" | "expired" | "cancelled" | "refunded"
      balance: number
      valid_until_label: string
    }

async function zjistiPoukaz(code: string): Promise<StavPoukazu | null> {
  return sdk.client
    .fetch<StavPoukazu>(
      `/store/gift-voucher-codes/${encodeURIComponent(code)}`,
      { method: "GET", cache: "no-store" }
    )
    .catch(() => null)
}

/** Kódy poukazů v košíku se poznají podle tvaru (`lib/util/gift-voucher-code.ts`). */
const jePoukaz = (promotion: any): boolean =>
  !promotion?.is_automatic && looksLikeVoucherCode(promotion?.code)

/** „1 250 Kč" — poukazy jsou v celých korunách. */
const kc = (castka: number): string =>
  `${new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 0 }).format(
    Math.round(castka)
  )} Kč`

/* Poukaz v košíku je věc objednávky → e-mail pro objednávky a zakázky ze
   Studia (`global.kontakty`). Funkce, ne konstanta: adresa se čte za běhu. */
const poukazNeprosel = (email: string) =>
  `Poukaz se nepodařilo uplatnit. Zkuste to prosím ještě jednou, nebo mi napište na ${email}.`

/** Proč poukaz nejde uplatnit — nebo jeho uplatnění a kolik se odečetlo. */
async function uplatniPoukaz(
  poukaz: Extract<StavPoukazu, { is_voucher: true }>,
  currentCart: HttpTypes.StoreCart | null
): Promise<VysledekKodu | null> {
  const { objednavky: email } = await getContactEmails()
  switch (poukaz.state) {
    case "pending_payment":
      return chyba("Tenhle poukaz ještě není zaplacený.")
    case "used":
      return chyba("Poukaz je už celý vyčerpaný.")
    case "expired":
      return chyba(`Platnost poukazu skončila ${poukaz.valid_until_label}.`)
    case "cancelled":
      return chyba("Tenhle poukaz je zrušený.")
    case "refunded":
      return chyba("Za tenhle poukaz se vrátily peníze, takže už neplatí.")
  }

  if (!currentCart) {
    return chyba("Košík se nepodařilo načíst. Obnovte prosím stránku.")
  }

  /* Poukaz je v korunách a jeho akce má měnu CZK — na košík v eurech by
     prošel naprázdno. */
  if (String(currentCart.currency_code ?? "").toLowerCase() !== "czk") {
    return chyba(
      `Poukaz jde uplatnit jen na objednávku v korunách. Napište mi na ${email}, domluvíme se.`
    )
  }

  /* Všechno, co v košíku je — automatické akce, slevový kód i jiné poukazy.
     `applyPromotions` seznam přepisuje celý, takže nic z toho nesmí vypadnout. */
  const stavajici = (currentCart.promotions ?? [])
    .map((promotion: any) => promotion?.code)
    .filter((kod: unknown): kod is string => typeof kod === "string")

  if (stavajici.includes(poukaz.code)) {
    return chyba("Tenhle poukaz už v košíku máte.")
  }

  /* Kolik se odečetlo = rozdíl `discount_total` před a po. Ostatní akce jsou
     v obou měřeních stejné. */
  const pred = Number(currentCart.discount_total ?? 0)

  try {
    const cart = await applyPromotions([...stavajici, poukaz.code])
    const uplatnen = (cart?.promotions ?? []).some(
      (promotion: any) => promotion.code === poukaz.code
    )
    const odecteno = Number(cart?.discount_total ?? 0) - pred

    if (!uplatnen || !(odecteno > 0)) {
      await vratKody(stavajici)
      /* Akce poukazu dopadá jen na položky s `is_discountable` — když se
         neodečetlo nic, je celý košík ze zboží ve slevě (nebo bez slevových
         kódů). majitelka ho pak odečte ručně. */
      return chyba(
        uplatnen
          ? `Poukaz jde uplatnit jen na zboží, které není ve slevě. Napište nám na ${email}, odečteme ho ručně.`
          : poukazNeprosel(email)
      )
    }

    return info(
      `Poukaz uplatněn — odečteno ${kc(odecteno)}, na poukazu zbude ${kc(
        Math.max(0, poukaz.balance - odecteno)
      )}.`
    )
  } catch {
    await vratKody(stavajici)
    return chyba(poukazNeprosel(email))
  }
}

export async function submitPromotionForm(
  currentState: VysledekKodu | null,
  formData: FormData
): Promise<VysledekKodu | null> {
  /* Prázdné pole se na backend vůbec neposílá — je to jediný případ, který se
     dá rozhodnout tady, a odpověď na něj je jednoznačná. */
  const code = String(formData.get("code") ?? "").trim()

  if (!code) {
    return chyba("Nezadali jste žádný kód.")
  }

  /* Mimo `try`, aby se to dalo vrátit i z `catch`: než se pozná, že zápis
     selhal, může už být starý kód z košíku pryč. */
  let puvodniKody: string[] = []

  try {
    const currentCart = await retrieveCart()

    /*
     * Dárkový poukaz má vlastní pravidla (`uplatniPoukaz`). Když se backendu
     * nedá zeptat a kód má tvar poukazu, radši se nic nemění: běžná cesta by
     * ho vzala jako slevový kód a mohla by kvůli němu sundat ten stávající.
     */
    const poukaz = await zjistiPoukaz(code)
    if (poukaz?.is_voucher) {
      return await uplatniPoukaz(poukaz, currentCart)
    }
    if (!poukaz && looksLikeVoucherCode(code)) {
      return chyba("Kód se teď nepodařilo ověřit. Zkuste to prosím za chvíli znovu.")
    }

    /*
     * Automatické akce si obchod nasazuje sám a zákazník je nezadával — do
     * počtu „kolik kódů jsem uplatnil" se proto nepočítají a v seznamu, který
     * se posílá zpátky, musí zůstat.
     */
    const kodyPromoakci = (currentCart?.promotions ?? []).filter(
      (promotion: any) => typeof promotion?.code === "string"
    )
    const automaticke = kodyPromoakci
      .filter((promotion: any) => promotion.is_automatic)
      .map((promotion: any) => promotion.code as string)
    /* Poukazy v košíku nejsou „slevový kód" — do pravidla jednoho kódu se
       nepočítají a při přepisu seznamu musí vždycky zůstat. */
    const poukazy = kodyPromoakci
      .filter(jePoukaz)
      .map((promotion: any) => promotion.code as string)
    const rucniAkce = kodyPromoakci.filter(
      (promotion: any) => !promotion.is_automatic && !jePoukaz(promotion)
    )
    const rucni = rucniAkce.map((promotion: any) => promotion.code as string)

    /*
     * Jeden kód na objednávku — a vyhrává ten výhodnější.
     *
     * Nejdřív to druhý kód odmítalo s tím, ať se ten první odebere. Pravidlo
     * to drželo, ale stálo to zákazníka cestu navíc přes koš, a to u pokladny,
     * kde je každý krok navíc důvod odejít.
     *
     * Nahradit ho naslepo je ale druhá krajnost: zákazník má v ruce dva kódy,
     * netuší, který je lepší, a tím, že vyzkouší ten druhý, může o výhodnější
     * slevu přijít, aniž se to kde dozví. Rozhodne se to tedy za něj a nahlas
     * — nový kód se uplatní, změřená úspora se porovná a v košíku zůstane ta
     * větší.
     *
     * Zopakovaný týž kód je jediná výjimka: tam se nemá co porovnávat a tiché
     * „hotovo" by vypadalo, jako by se nic nestalo.
     */
    const jeToTentyz =
      rucni.includes(code) || rucni.includes(code.toUpperCase())

    if (rucni.length > 0 && jeToTentyz) {
      return chyba("Tenhle kód už v košíku máte.")
    }

    /* Co v košíku bylo, než se sáhlo na kódy. Když nový neprojde, musí se to
       vrátit — `applyPromotions` seznam přepisuje celý, takže by jinak pokus
       o neplatný kód smazal ten funkční, který tam zákazník už měl. */
    puvodniKody = [...automaticke, ...poukazy, ...rucni]

    /*
     * Kolik košík ušetřil PŘED novým kódem — proti tomu se bude porovnávat.
     *
     * `discount_total` obsahuje i automatické akce, jenže ty jsou v obou
     * měřeních stejné, takže se rozdíl rovná přesně rozdílu mezi starým
     * a novým kódem.
     */
    const usporaPred = Number(currentCart?.discount_total ?? 0)

    /*
     * Kdy se porovnávat nedá.
     *
     * Sleva na dopravu se v součtu objeví, teprve když je doprava vybraná.
     * V košíku bez zvoleného doručení by tedy kód „doprava zdarma" naměřil
     * nulu a prohrál by s čímkoli — a zákazník by přišel přesně o to, co si
     * právě vyžádal. Když se do porovnání plete doprava a vybraná není,
     * porovnání se vynechá a platí prosté nahrazení.
     */
    const maVybranouDopravu =
      ((currentCart as any)?.shipping_methods?.length ?? 0) > 0
    const staraNaDopravu = rucniAkce.some(miriNaDopravu)

    /*
     * Je v košíku vůbec něco, na co může sleva na zboží dopadnout?
     *
     * `is_discountable` na položce je přesně to, čím se řídí Medusa
     * (`backend/src/lib/discountable.ts`) — když je všude `false`, projde kód
     * naprázdno a bude v souhrnu viset jako uplatněný, aniž by cokoli strhl.
     *
     * Prázdný košík se schválně nepočítá: `every` by na něm vyšlo pravdivě
     * a odmítalo by kódy z důvodu, který nenastal.
     */
    const polozky = currentCart?.items ?? []
    const nicNeslevi =
      polozky.length > 0 &&
      polozky.every((polozka: any) => polozka?.is_discountable === false)

    /*
     * `applyPromotions` REPLACES the cart's promotion list wholesale — sending
     * just the new code silently dropped every code already applied. Automatic
     * ones therefore go do seznamu spolu s novým kódem.
     */
    const cart = await applyPromotions([...automaticke, ...poukazy, code])

    // If the backend accepted the update but did not apply a promotion for the
    // provided code, surface a user-friendly message so the UI can show it.
    if (cart) {
      const uplatnena = (cart.promotions || []).find(
        (p: any) => p.code === code
      )

      if (!uplatnena) {
        await vratKody(puvodniKody)
        return chyba(await procNeprosel(code))
      }

      /*
       * Kód se uchytil, ale v tomhle košíku nemá na co sáhnout.
       *
       * Nastane to, když je celý košík ze zlevněných kusů: Medusa je z výpočtu
       * akce vynechává, takže kód projde a nestrhne nic. Viset tam pak jako
       * uplatněný by tvrdilo něco, co není — sundá se a řekne se proč.
       *
       * Ptá se to na cíl akce, ne na to, o kolik se změnil součet — z důvodu
       * popsaného výš u `maVybranouDopravu`.
       */
      const novaNaDopravu = miriNaDopravu(uplatnena)

      if (!novaNaDopravu && nicNeslevi) {
        await vratKody(puvodniKody)
        return chyba(
          "Kód se na tenhle košík neprojeví — na zlevněné kusy slevové kódy neplatí."
        )
      }

      /* Bez předchozího kódu není co porovnávat — jen se uplatnil nový. */
      if (!rucni.length) {
        return null
      }

      /* Kód se jmenuje jen tehdy, když je jeden — košíky založené před tímhle
         pravidlem jich můžou nést víc a vyjmenovat je uprostřed věty se nedá
         česky napsat. */
      const stary = rucni.length === 1 ? `Kód ${rucni[0]}` : "Předchozí kód"
      const novy = (uplatnena as any).code ?? code

      if (!maVybranouDopravu && (novaNaDopravu || staraNaDopravu)) {
        return info(`${JEDEN_KOD} ${stary} jsme nahradili kódem ${novy}.`)
      }

      const usporaPo = Number(cart.discount_total ?? 0)

      if (usporaPo > usporaPred) {
        return info(
          `${JEDEN_KOD} ${stary} slevil míň, takže jsme ho nahradili kódem ${novy}.`
        )
      }

      /* Nový kód není lepší — vrací se ten původní. Zákazník o výhodnější
         slevu nepřijde jen proto, že zkusil druhý kód. */
      await vratKody(puvodniKody)

      return info(
        usporaPo < usporaPred
          ? `${JEDEN_KOD} ${stary} slevil víc, takže jsme ho nechali a ${novy} neuplatnili.`
          : `${JEDEN_KOD} Oba kódy slevily stejně, takže zůstává ten původní.`
      )
    }
  } catch {
    /* I výjimka jde přes tentýž rozbor: hlášku z SDK („Něco se nepovedlo…")
       člověk u pokladny použít neumí, kdežto „platnost vypršela" ano.

       Návrat kódů i tady: výjimka mohla přijít až po zápisu, takže starý kód
       už v košíku být nemusí. Prázdný seznam znamená, že se to nestihlo ani
       přečíst — pak není co vracet. */
    if (puvodniKody.length) {
      await vratKody(puvodniKody)
    }
    return chyba(await procNeprosel(code))
  }

  return null
}

/**
 * Fills the cart's addresses from the logged-in customer's saved address —
 * the checkout's address step collapses into a summary instead of opening as
 * a form the account could already answer.
 *
 * Deliberately narrow: only fires when the cart has NO shipping address yet
 * (never overwrites anything the customer typed), only uses an address inside
 * the cart's region, and prefers the default shipping address. Idempotent, so
 * a re-render firing it twice changes nothing.
 */
export async function applySavedAddressToCart(): Promise<{
  success: boolean
  message?: string
}> {
  try {
    const cartId = await getCartId()
    if (!cartId) {
      return { success: false, message: "Košík se nepodařilo najít." }
    }

    const cart = await retrieveCart(cartId)
    if (!cart) {
      return { success: false, message: "Košík se nepodařilo najít." }
    }
    if (cart.shipping_address) {
      // Someone (or a parallel tab) already answered — nothing to do.
      return { success: true }
    }

    const customer = await retrieveCustomer()
    if (!customer) {
      return { success: false, message: "Nejste přihlášeni." }
    }

    const regionCountries = new Set(
      (cart.region?.countries ?? [])
        .map((country) => country.iso_2?.toLowerCase())
        .filter(Boolean)
    )
    const usable = (customer.addresses ?? []).filter(
      (address) =>
        !!address.country_code &&
        regionCountries.has(address.country_code.toLowerCase())
    )
    const saved =
      usable.find((address) => address.is_default_shipping) ?? usable[0]

    if (
      !saved ||
      !saved.first_name ||
      !saved.last_name ||
      !saved.address_1 ||
      !saved.postal_code ||
      !saved.city
    ) {
      return { success: false, message: "Uložená adresa není kompletní." }
    }

    const email = cart.email || customer.email
    if (!email) {
      return { success: false, message: "Chybí e-mail." }
    }

    const address = {
      first_name: saved.first_name,
      last_name: saved.last_name,
      address_1: saved.address_1,
      address_2: saved.address_2 || "",
      company: saved.company || "",
      postal_code: saved.postal_code,
      city: saved.city,
      country_code: saved.country_code!,
      province: saved.province || "",
      phone: saved.phone || customer.phone || "",
    }

    await updateCart(
      { shipping_address: address, billing_address: address, email },
      cartId
    )

    return { success: true }
  } catch (e: any) {
    return { success: false, message: toCzechErrorMessage(e?.message) }
  }
}

// TODO: Pass a POJO instead of a form entity here
export async function setAddresses(currentState: unknown, formData: FormData) {
  try {
    if (!formData) {
      throw new Error("No form data found when setting addresses")
    }
    // Unawaited, this was a Promise — always truthy, so the guard never fired and a missing
    // cart surfaced later as an opaque failure instead of this sentence.
    const cartId = await getCartId()
    if (!cartId) {
      throw new Error("No existing cart found when setting addresses")
    }

    /*
     * Firemní nákup.
     *
     * Kontrola je tady, ne jen ve formuláři: klientskou validaci obejde
     * každý, kdo otevře nástroje pro vývojáře, a chybné IČO se pak pozná
     * až na faktuře u účetní. Pravidla jsou sdílená (lib/util/firma),
     * takže se obě strany nemůžou rozejít.
     *
     * IČO a DIČ jdou do metadat KOŠÍKU, ne adresy.
     *
     * Adresa by byla přirozenější místo, jenže `StoreAddAddress` v Meduse
     * má `company` a `phone`, a `metadata` ne — poslaná metadata adresy
     * se tiše zahodí. Naměřeno: název firmy se do košíku propsal, IČO ne.
     * Metadata košíku podporovaná jsou a přenesou se do objednávky, odkud
     * je čte fakturace.
     */
    const naFirmu = formData.get("nakup_na_firmu") === "on"
    const nazevFirmy = (
      (formData.get("shipping_address.company") as string) || ""
    ).trim()
    const ico = normalizujIco(
      (formData.get("shipping_address.ico") as string) || ""
    )
    const dic = normalizujDic(
      (formData.get("shipping_address.dic") as string) || ""
    )
    const firmaUlice = (
      (formData.get("shipping_address.firma_ulice") as string) || ""
    ).trim()
    const firmaPsc = (
      (formData.get("shipping_address.firma_psc") as string) || ""
    ).trim()
    const firmaMesto = (
      (formData.get("shipping_address.firma_mesto") as string) || ""
    ).trim()

    if (naFirmu) {
      const chyba = zkontrolujFirmu({
        nazev: nazevFirmy,
        ico,
        dic,
        zeme: (formData.get("shipping_address.country_code") as string) || null,
      })
      if (chyba) {
        return chyba
      }

      /* Sídlo se kontroluje tady, ne v `zkontrolujFirmu`: ta funkce ověřuje
         čísla (kontrolní číslice IČO, tvar DIČ), tohle je jen „vyplněno".
         Prohlížeč to sice hlídá přes `required`, jenže formulář se dá odeslat
         i mimo něj a doklad bez sídla je neplatný doklad. */
      if (!firmaUlice || !firmaPsc || !firmaMesto) {
        return "Vyplňte prosím sídlo firmy — ulici, PSČ i město."
      }
    }

    /* Nezaškrtnuto = není to firemní nákup, takže se případná dřívější
       hodnota v košíku vyprázdní. Nechat ji tam by znamenalo vystavit
       doklad na firmu, kterou zákazník právě odklikl. */
    const firemniUdaje = naFirmu ? { company: nazevFirmy } : { company: "" }

    const data = {
      shipping_address: {
        first_name: formData.get("shipping_address.first_name"),
        last_name: formData.get("shipping_address.last_name"),
        address_1: formData.get("shipping_address.address_1"),
        address_2: "",
        ...firemniUdaje,
        postal_code: formData.get("shipping_address.postal_code"),
        city: formData.get("shipping_address.city"),
        country_code: formData.get("shipping_address.country_code"),
        /* Kraj se v české verzi neptáme (určuje ho PSČ), takže pole ve formuláři
           chybí a `get` vrací null. Prázdný řetězec je totéž, co soubor posílá
           za `address_2` — nesbíraný údaj, ne chybějící. */
        province: formData.get("shipping_address.province") ?? "",
        phone: formData.get("shipping_address.phone"),
      },
      email: formData.get("email"),
    } as any

    const sameAsBilling = formData.get("same_as_billing")
    if (sameAsBilling === "on") data.billing_address = data.shipping_address

    if (sameAsBilling !== "on")
      data.billing_address = {
        first_name: formData.get("billing_address.first_name"),
        last_name: formData.get("billing_address.last_name"),
        address_1: formData.get("billing_address.address_1"),
        address_2: "",
        /* Firma je odběratel bez ohledu na to, kam se zboží veze, a doklad
           se vystavuje na fakturační adresu — takže IČO patří i sem, když
           si zákazník zvolil jinou fakturační adresu. */
        ...firemniUdaje,
        postal_code: formData.get("billing_address.postal_code"),
        city: formData.get("billing_address.city"),
        country_code: formData.get("billing_address.country_code"),
        province: formData.get("billing_address.province") ?? "",
        phone: formData.get("billing_address.phone"),
      }
    await updateCart(data)

    /* Firemní čísla zvlášť, a sloučením — `updateCart` metadata NAHRAZUJE
       celá, takže zapsat je přímo by smazalo, co si do košíku ukládá režim
       platby a balíčky. `mergeCartMetadata` čte čerstvý stav a přepíše jen
       tyhle dva klíče; prázdné hodnoty je vyčistí, když člověk firmu
       odklikne. */
    await mergeCartMetadata({
      firma_ico: naFirmu ? ico : "",
      firma_dic: naFirmu ? dic : "",
      /* Sídlo odběratele. Na doklad patří sídlo nebo místo podnikání, a to
         se s adresou, kam se zboží veze, běžně neshoduje — proto vlastní
         pole, ne opsaná dodací adresa. */
      firma_ulice: naFirmu ? firmaUlice : "",
      firma_psc: naFirmu ? firmaPsc : "",
      firma_mesto: naFirmu ? firmaMesto : "",
    })
  } catch (e: any) {
    return e.message
  }

  redirect(
    `/${formData.get("shipping_address.country_code")}/checkout?step=delivery`
  )
}

/**
 * Places an order for a cart. If no cart ID is provided, it will use the cart ID from the cookies.
 * @param cartId - optional - The ID of the cart to place an order for.
 * @returns The cart object if the order was successful, or null if not.
 */

// ...existing code...
export async function createOrderFromCart(cartId: string) {
  if (!cartId) {
    throw new Error("Missing cartId when creating order")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  try {
    const res = await sdk.client.fetch<{ order?: HttpTypes.StoreOrder }>(`/store/orders`, {
      method: "POST",
      headers,
      body: { cart_id: cartId },
    })

    // pokud API vrátí order, vrať ho
    if (res && (res as any).order) {
      const order = (res as any).order as HttpTypes.StoreOrder
      const orderCacheTag = await getCacheTag("orders")
      if (orderCacheTag) revalidateTag(orderCacheTag)
      // odstraníme cartId cookie, protože cart byl proměněn v order
      await removeCartId()
      return order
    }

    return null
  } catch (e: any) {
    // nepřepisujeme původní placeOrder chování, necháme chybu zpracovat volající
    throw e
  }
}
// ...existing code...

/**
 * Co je s platbou v okamžiku, kdy se objednávku nepodařilo dokončit.
 *
 * Bez tohohle výpisu se v logu objeví jen přeložená hláška od Medusy
 * („Payment authorization failed" a podobně), ze které se nedá poznat, jestli
 * brána ještě neví o zaplacení, jestli relace patří k jiné částce, nebo jestli
 * kolekce vůbec vznikla. Tady je to všechno na jednom řádku.
 *
 * Nesmí to nikdy shodit dokončení objednávky — je to jen diagnostika, takže
 * všechno uvnitř je v `try`.
 */
async function logStavPlatby(cartId: string, headers: Record<string, string>) {
  try {
    const { cart } = await sdk.client.fetch<HttpTypes.StoreCartResponse>(
      `/store/carts/${cartId}`,
      {
        method: "GET",
        query: {
          fields:
            "*payment_collection,*payment_collection.payment_sessions,*shipping_methods",
        },
        headers,
        cache: "no-store",
      }
    )

    const kolekce = (cart as any)?.payment_collection
    const relace = (kolekce?.payment_sessions ?? [])
      .map(
        (s: any) =>
          `${s.id} status=${s.status} provider=${s.provider_id} amount=${s.amount}` +
          ` transId=${s.data?.transId ?? "-"} branaHlasi=${s.data?.providerStatus ?? "-"}`
      )
      .join(" ;; ")

    console.error(
      `[objednávka] ${cartId} nedokončen | celkem=${cart?.total} ${cart?.currency_code}` +
        ` | doprava=${(cart?.shipping_methods ?? []).map((m: any) => `${m.name}:${m.amount}`).join(",") || "-"}` +
        ` | kolekce=${kolekce?.status ?? "ŽÁDNÁ"} amount=${kolekce?.amount ?? "-"}` +
        ` authorized=${kolekce?.authorized_amount ?? "-"} captured=${kolekce?.captured_amount ?? "-"}` +
        ` | relace: ${relace || "ŽÁDNÉ"}`
    )
  } catch (chyba) {
    console.error(`[objednávka] ${cartId}: stav platby se nepodařilo přečíst`, chyba)
  }
}

export async function placeOrder(cartId?: string) {
  const id = cartId || (await getCartId())

  if (!id) {
    throw new Error("No existing cart found when placing an order")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const vysledek = await sdk.store.cart
    .complete(id, {}, headers)
    .then(async (cartRes) => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
      return cartRes
    })
    .catch(async (chyba: any) => {
      // Nejdřív stav platby, teprve pak překlad — `medusaError` totiž vyhodí
      // výjimku a za ním už se nic nevypíše.
      await logStavPlatby(id, headers as Record<string, string>)
      /*
       * VRACÍME, neházíme.
       *
       * Next.js v produkci maskuje chyby vyhozené ze server action: na
       * tlačítku se pak místo „Tenhle výrobek teď nejde objednat" objevilo
       * „An error occurred in the Server Components render. The specific
       * message is omitted in production builds…" (změřeno 31. 10. 2026 na
       * objednávce s cenou po domluvě). Zákazník tedy neví, co se stalo, a
       * my taky ne, dokud nekoukneme do logu. Hláška přeložená do češtiny
       * (`toCzechErrorMessage`) proto jde zpátky jako NÁVRATOVÁ HODNOTA —
       * tu Next nemaskuje. Logování zůstává přes `medusaError`.
       */
      try {
        medusaError(chyba)
      } catch (prelozena: any) {
        return {
          ok: false as const,
          message:
            (prelozena instanceof Error && prelozena.message) ||
            "Objednávku se nepodařilo dokončit.",
        }
      }
      return { ok: false as const, message: "Objednávku se nepodařilo dokončit." }
    })

  if (vysledek && "ok" in vysledek && vysledek.ok === false) {
    return vysledek
  }
  const cartRes = vysledek as HttpTypes.StoreCompleteCartResponse

  if (cartRes?.type === "order") {
    console.info(`[objednávka] ${id} → ${cartRes.order.id} hotovo`)
    const countryCode =
      cartRes.order.shipping_address?.country_code?.toLowerCase()

    const orderCacheTag = await getCacheTag("orders")
    if (orderCacheTag) revalidateTag(orderCacheTag)

    /*
     * Clear the cart cookie only when the cart just completed IS the one the
     * cookie points to. Express checkout completes its own separate cart —
     * unconditionally deleting here threw away the customer's main basket as
     * a side effect of an express purchase.
     */
    const cookieCartId = await getCartId()
    if (!cookieCartId || cookieCartId === id) {
      // Awaited — `redirect()` throws on the next line, and an un-awaited
      // cookie write may never make it into the response.
      await removeCartId()
    }
    /*
     * `replace`, ne výchozí `push`: objednávka je hotová, takže stránka,
     * ze které sem zákazník přišel — přehled pokladny nebo návratová adresa
     * od brány — už nikam nevede. S `push` po ní zůstane záznam v historii,
     * takže se z potvrzení objednávky vrací tlačítkem zpět na stránku, která
     * se pokusí objednávku založit znovu.
     */
    redirect(
      `/${countryCode}/order/${cartRes?.order.id}/confirmed`,
      RedirectType.replace
    )
  }

  return cartRes.cart
}

/**
 * Updates the countrycode param and revalidates the regions cache
 * @param regionId
 * @param countryCode
 */
export async function updateRegion(countryCode: string, currentPath: string) {
  const cartId = await getCartId()
  const region = await getRegion(countryCode)

  if (!region) {
    throw new Error(`Region not found for country code: ${countryCode}`)
  }

  if (cartId) {
    /*
     * A cart cannot always follow the shop across a currency — an item with no price in the
     * new region makes Medusa refuse the update, and `updateCart` rethrows. That used to take
     * the redirect below down with it: the customer picked a country, nothing happened, and
     * because the caller fired this off unawaited there was not even an error to see. A cart
     * that will not move is a reason to leave the cart where it is, not to refuse the country.
     * `getOrSetCart` re-points it on the next add anyway.
     */
    try {
      await updateCart({ region_id: region.id })
      const cartCacheTag = await getCacheTag("carts")
      if (cartCacheTag) revalidateTag(cartCacheTag)
    } catch {
      // Deliberately swallowed: the country change below must still happen.
    }
    // Jazyk e-mailů jde se zemí, i když košík region změnit nešel.
    await stampCartLocale(countryCode, await retrieveCart(cartId))
  }

  const regionCacheTag = await getCacheTag("regions")
  if (regionCacheTag) revalidateTag(regionCacheTag)

  const productsCacheTag = await getCacheTag("products")
  if (productsCacheTag) revalidateTag(productsCacheTag)

  // Zákazník si zemi vybral sám → příště ho adresa bez země pošle rovnou sem (lib/util/region-choice).
  await setRegionChoice(countryCode)

  redirect(`/${countryCode}${currentPath}`)
}

export async function listCartOptions() {
  const cartId = await getCartId()
  const headers = {
    ...(await getAuthHeaders()),
  }
  const next = {
    ...(await getCacheOptions("shippingOptions")),
  }

  return await sdk.client.fetch<{
    shipping_options: HttpTypes.StoreCartShippingOption[]
  }>("/store/shipping-options", {
    query: { cart_id: cartId },
    next,
    headers,
    cache: "force-cache",
  })
}

export async function addBundleToCart({
  bundleId,
  quantity,
  countryCode,
  items,
  cartId,
}: {
  bundleId: string
  quantity: number
  countryCode: string
  items: {
    item_id: string
    variant_id: string
  }[]
  cartId?: string
}) {
  if (!bundleId) {
    throw new Error("Missing bundle ID when adding to cart")
  }

  const cart = cartId
    ? await retrieveCart(cartId)
    : await getOrSetCart(countryCode)

  if (!cart) {
    throw new Error("Error retrieving or creating cart")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.client.fetch<HttpTypes.StoreCartResponse>(
    `/store/carts/${cart.id}/line-item-bundles`,
  {
    method: "POST",
    body: {
      bundle_id: bundleId,
      quantity,
      items,
    },
    headers,
  })
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)
    })
    .catch(medusaError)
}

export async function removeBundleFromCart(bundleId: string) {
  const cartId = await getCartId()
  const headers = {
    ...(await getAuthHeaders()),
  }
 
  await sdk.client.fetch<HttpTypes.StoreCartResponse>(
    `/store/carts/${cartId}/line-item-bundles/${bundleId}`, 
    {
      method: "DELETE",
      headers,
    }
  )
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)
    })
    .catch(medusaError)
}

/**
 * Stav platby košíku po návratu z brány — backend se zeptá ComGate a zaplacený
 * košík rovnou dokončí (`GET /store/carts/:id/payment-status`). Čte to
 * `CartPaymentWatcher` na stránkách „čekáme na banku" a „nezaplaceno".
 */
export async function getCartPaymentState(
  cartId: string
): Promise<{ state: "paid" | "pending" | "canceled" | "unknown"; order_id?: string }> {
  return sdk.client
    .fetch<{ state: "paid" | "pending" | "canceled" | "unknown"; order_id?: string }>(
      `/store/carts/${encodeURIComponent(cartId)}/payment-status`,
      { cache: "no-store" }
    )
    .catch(() => ({ state: "unknown" as const }))
}
