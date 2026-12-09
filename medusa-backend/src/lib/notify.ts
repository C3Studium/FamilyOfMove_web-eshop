/**
 * Merchant notifications — one helper for every bell entry and merchant e-mail
 * (WorkflowPlan.md §15).
 *
 * ## Why this exists
 *
 * Medusa's notification module already gives us delivery, an audit trail and
 * deduplication; what it does not give us is *policy*. Three rules apply to
 * every merchant notification and are easy to get wrong one subscriber at a
 * time:
 *
 * 1. **Dedupe key discipline.** Every send carries an `idempotency_key` from the
 *    §15 table. `createNotifications` skips a key it has already sent
 *    successfully (`@medusajs/notification/dist/services/notification-module-service.js:51-55`),
 *    so at-least-once event delivery cannot produce a second bell entry — and a
 *    previously *failed* one is retried, which is what we want.
 * 2. **Recipient routing (D7).** Technical failures go to
 *    `DEV_NOTIFICATION_EMAIL`, business events to `OWNER_NOTIFICATION_EMAIL`.
 *    An empty value means the e-mail is skipped with a logged warning — never a
 *    crash, and never a silent drop.
 * 3. **The bell's actual contract.** The dashboard queries notifications with
 *    `channel: "feed"` and `to: [user.id, user.email, ""]`, and its renderer
 *    returns `null` unless `data.title` is set. So a feed notification must use
 *    `to: ""` to be visible to whoever is logged in, and must always carry a
 *    title. Both are enforced here rather than remembered in ten places.
 *
 * The env vars are read at call time instead of through `lib/constants` on
 * purpose: that module asserts `DATABASE_URL` at import, which would drag a
 * database requirement into every unit test that touches a notification.
 */

import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { getMerchantSettings } from "./merchant-settings"
import { zaradDoFronty } from "./provozni-hlidka/fronta"

/** D7: technical failures go to the developer, business events to the owner. */
export type MerchantNotificationAudience = "owner" | "dev"

export type MerchantNotificationInput = {
  /** Dedupe key from the §15 table, e.g. `mn:new-order:{order_id}`. */
  key: string
  /** Czech, shown as the bell entry's heading and the e-mail subject. */
  title: string
  /** Czech, one or two lines of context. */
  description?: string
  audience: MerchantNotificationAudience
  /**
   * Urgent items are both a bell entry and an immediate e-mail (§15). Info
   * items are bell-only unless `email` asks otherwise — D7 does exactly that
   * for „Nová zaplacená objednávka" and „Doplatek přijat", because she works
   * from her inbox.
   */
  urgent?: boolean
  email?: boolean
  /**
   * Reply-To for the e-mail delivery — the contact form sets the customer's
   * address here so the owner's „Odpovědět" answers the person, not the shop.
   * The Resend provider reads it from `data.reply_to`.
   */
  replyTo?: string
  /**
   * Fotky (https adresy), které e-mail ukáže jako obrázky pod textem —
   * poptávka zakázky posílá fotky místa (15. 11. 2026). Zvonek je nevykresluje.
   */
  images?: string[]
  /**
   * PDF přílohy e-mailu jako odkazy (`data.__attachments`, čte je Resend
   * provider i opakované odeslání) — list pro dílnu u nové objednávky
   * (17. 11. 2026). Zvonek je nenese. Jen pro e-maily, které odcházejí hned
   * (vývojářský souhrn přílohy nepřenáší).
   */
  attachments?: Array<{ filename: string; url: string }>
  /** Links the notification to an order/review/… in the notification table. */
  resource?: { id: string; type: string }
  /**
   * Celá objednávka do e-mailu (19. 11. 2026, „Nová objednávka") — položky,
   * doprava, adresa, platba, součty (lib/merchant-order-summary). Zvonek ho
   * nenese, jen e-mail.
   */
  order?: Record<string, unknown> | null
  /**
   * Jen pro samotné souhrny (4. 11. 2026). Vývojářské e-maily (`audience:
   * "dev"`) se jinak neposílají hned, ale řadí do fronty a chodí jedním
   * souhrnem za 4 hodiny (`lib/provozni-hlidka/fronta.ts`) — jednotlivé
   * chyby 3. 11. vyčerpaly denní limit Resendu. Zvonek vzniká vždy hned.
   */
  souhrn?: boolean
}

/** The generic merchant e-mail template registered with the Resend provider. */
export const MERCHANT_NOTIFICATION_TEMPLATE = "merchant-notification"

export type MerchantNotificationOutcome = {
  feed: boolean
  email: "sent" | "queued" | "not-requested" | "no-recipient"
}

/**
 * The address for an audience, or `null` when it is not configured (D7).
 * Pure, so the routing table is testable without a container.
 */
export const resolveRecipient = (
  audience: MerchantNotificationAudience,
  addresses: { dev?: string | null; owner?: string | null }
): string | null => {
  const value = audience === "dev" ? addresses.dev : addresses.owner
  const trimmed = (value ?? "").trim()
  return trimmed.length ? trimmed : null
}

/**
 * Komu jde denní a týdenní souhrn obchodu (21. 11. 2026, vývojář: „všechny
 * e-maily pro obchod na e-mail majitelky"). Dřív chodil oběma adresám, takže
 * ho dostával i vývojář. Vývojářská adresa zůstává jen jako záloha, když
 * e-mail obchodu není nastavený — souhrn nesmí zmizet potichu.
 */
export const resolveSummaryRecipients = (addresses: {
  dev?: string | null
  owner?: string | null
}): string[] => {
  const owner = resolveRecipient("owner", addresses)
  if (owner) return [owner]
  const dev = resolveRecipient("dev", addresses)
  return dev ? [dev] : []
}

/** Both configured addresses, for the digest that goes to everyone (D7). */
export const resolveAllRecipients = (addresses: {
  dev?: string | null
  owner?: string | null
}): string[] =>
  Array.from(
    new Set(
      [addresses.dev, addresses.owner]
        .map((value) => (value ?? "").trim())
        .filter((value) => value.length)
    )
  )

/**
 * Efektivní adresy pro oznámení: nastavení z administrace (merchant-settings)
 * MÁ PŘEDNOST, prázdné spadne na env (`OWNER/DEV_NOTIFICATION_EMAIL`), aby se
 * nic nerozbilo, než klientka adresy v adminu vyplní. Nastavení se čte přes
 * container; bez něj (test, chybí DB) spadne čtení do catch a jedou jen env
 * adresy. D7 routing beze změny — jen zdroj adresy je teď nastavitelný.
 * `getMerchantSettings` nevtahuje `lib/constants` (žádný assert DATABASE_URL),
 * takže statický import je bezpečný i pro testy oznámení.
 */
export const getNotificationAddresses = async (
  container: MedusaContainer
): Promise<{ dev?: string | null; owner?: string | null }> => {
  let ownerSetting = ""
  let devSetting = ""
  try {
    const settings = await getMerchantSettings(container)
    ownerSetting = (settings.owner_notification_email ?? "").trim()
    devSetting = (settings.dev_notification_email ?? "").trim()
  } catch {
    // Bez nastavení (např. test bez DB) jedou jen env adresy.
  }
  return {
    dev: devSetting || process.env.DEV_NOTIFICATION_EMAIL,
    owner: ownerSetting || process.env.OWNER_NOTIFICATION_EMAIL,
  }
}

/**
 * Builds the feed notification exactly as the bell expects it. Exported so the
 * shape can be asserted in tests without a running notification module.
 */
export const buildFeedNotification = (input: MerchantNotificationInput) => ({
  // The bell filters on `to: [user.id, user.email, ""]` — an empty recipient is
  // how a notification addresses "whichever admin is looking".
  to: "",
  channel: "feed",
  template: "merchant-feed",
  data: {
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
  },
  trigger_type: input.key.split(":")[1] ?? input.key,
  idempotency_key: input.key,
  ...(input.resource
    ? { resource_id: input.resource.id, resource_type: input.resource.type }
    : {}),
})

export const buildEmailNotification = (
  input: MerchantNotificationInput,
  to: string
) => ({
  to,
  channel: "email",
  template: MERCHANT_NOTIFICATION_TEMPLATE,
  data: {
    subject: input.title,
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    ...(input.replyTo ? { reply_to: input.replyTo } : {}),
    ...(input.images?.length ? { images: input.images } : {}),
    ...(input.attachments?.length ? { __attachments: input.attachments } : {}),
    ...(input.order ? { order: input.order } : {}),
    urgent: Boolean(input.urgent),
  },
  trigger_type: input.key.split(":")[1] ?? input.key,
  // A separate key from the feed entry: they are two deliveries of one event,
  // and one failing must not suppress the other's retry.
  idempotency_key: `${input.key}:email`,
  ...(input.resource
    ? { resource_id: input.resource.id, resource_type: input.resource.type }
    : {}),
})

/**
 * Sends one merchant notification: always the bell, plus e-mail when the item
 * is urgent or explicitly asks for it.
 *
 * Errors are not swallowed — event delivery is at-least-once and every send is
 * keyed, so a retry is safe and a permanently broken notification should be
 * visible rather than quietly lost.
 */
export const notifyMerchant = async (
  container: MedusaContainer,
  input: MerchantNotificationInput
): Promise<MerchantNotificationOutcome> => {
  const notificationModule = container.resolve(Modules.NOTIFICATION)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  let payloads: Record<string, unknown>[] = [buildFeedNotification(input)]
  let email: MerchantNotificationOutcome["email"] = "not-requested"

  const wantsEmail = Boolean(input.urgent || input.email)

  /* Vývojářský e-mail jde do fronty a odejde souhrnem (viz `souhrn`). Když
     se zařazení nepovede, pošle se hned — ztracená chyba je horší než
     e-mail navíc. */
  if (wantsEmail && input.audience === "dev" && !input.souhrn) {
    await notificationModule.createNotifications(payloads as never)
    const queued = await zaradDoFronty(container, {
      klic: input.key,
      titulek: input.title,
      popis: input.description ?? null,
      resource: input.resource ?? null,
    })
    if (queued) return { feed: true, email: "queued" }
    /* Zvonek už vznikl; zbývá jen e-mail. */
    payloads = []
  }

  if (wantsEmail) {
    const recipient = resolveRecipient(
      input.audience,
      await getNotificationAddresses(container)
    )

    if (recipient) {
      payloads.push(buildEmailNotification(input, recipient))
      email = "sent"
    } else {
      email = "no-recipient"
      logger.warn(
        `Skipping the ${input.audience} e-mail for "${input.title}" — ` +
          `${
            input.audience === "dev"
              ? "DEV_NOTIFICATION_EMAIL"
              : "OWNER_NOTIFICATION_EMAIL"
          } is not set. The bell entry was still created.`
      )
    }
  }

  if (payloads.length) {
    await notificationModule.createNotifications(payloads as never)
  }

  return { feed: true, email }
}
