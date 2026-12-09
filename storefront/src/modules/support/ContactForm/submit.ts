import { SHOP_COUNTRY } from "@lib/util/shop-path"
/**
 * Odeslání kontaktního formuláře — tatáž smlouva jako kontaktní okno
 * (`@modules/layout/ContactDialog/panel.tsx`): `POST /store/contact` přes
 * server webu (`/api/obchod`), s publishable key, `name`, `email`, `message`,
 * honeypot `website` a `country_code` pro jazyk potvrzení. Téma, číslo
 * objednávky a výrobek jedou v textu zprávy — dohodnutý tvar zůstává.
 */

export type ContactPayload = {
  name: string
  email: string
  message: string
  website: string
}

export type ContactResult = { ok: true } | { ok: false; status: number }

const ENDPOINT = "/api/obchod/store/contact"

export async function sendContact(payload: ContactPayload): Promise<ContactResult> {
  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Namespace /store bez publishable key odmítne.
        ...(process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY
          ? { "x-publishable-api-key": process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY }
          : {}),
      },
      body: JSON.stringify({
        ...payload,
        country_code: SHOP_COUNTRY,
      }),
    })
    return response.ok ? { ok: true } : { ok: false, status: response.status }
  } catch {
    return { ok: false, status: 0 }
  }
}

/** Hláška po neúspěchu; za ní stránka připíše adresu pro dotazy. */
export function failureMessage(status: number): string {
  if (status === 400) {
    return "Zkontroluj prosím vyplněné údaje — něco chybí, nebo je v jiném tvaru. Nebo napiš rovnou na"
  }
  if (status === 429) {
    return "Přišlo moc zpráv krátce po sobě. Zkus to prosím za chvíli, nebo napiš rovnou na"
  }
  return "Zprávu se nepovedlo odeslat. Zkus to prosím znovu, nebo napiš rovnou na"
}

/** Text zprávy: hlavička s tématem a údaji, prázdný řádek, vlastní zpráva. */
export function composeMessage({
  topic,
  subject,
  order,
  message,
}: {
  topic: string
  subject?: string
  order?: string
  message: string
}): string {
  const head = [
    `Téma: ${topic}`,
    subject ? `Předmět: ${subject}` : "",
    order ? `Objednávka: ${order}` : "",
  ].filter(Boolean)
  return `${head.join("\n")}\n\n${message}`
}
