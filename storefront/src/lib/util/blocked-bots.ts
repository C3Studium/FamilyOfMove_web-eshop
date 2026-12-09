/**
 * Roboti Mety pro AI (rozhodnutí vývojáře 30. 11. 2026).
 *
 * - `meta-externalagent` sbírá obsah na TRÉNOVÁNÍ modelů → nedostane nic.
 *   Za noc 30. 11. udělal 8 150 požadavků a většinu přepočtů fotek, zákazníky
 *   nevodí.
 * - `meta-webindexer` plní vyhledávání Meta AI → stránky číst smí (jinak by
 *   obchod v Meta AI nebyl k nalezení), jen nedostane zmenšené fotky
 *   (`/_next/image`) — ty byly ten drahý kus.
 *
 * Ostatní roboti AI (GPTBot, ClaudeBot, Perplexity…) a analytika se neblokují.
 * NIKDY sem nepřidávat `facebookexternalhit` (náhledy odkazů), Googlebot,
 * SeznamBot ani Bingbot.
 *
 * Bez importů — čte to middleware (Edge), robots.txt i `node --test`.
 */

/** Nedostanou vůbec nic. */
export const BLOCKED_BOTS = ["meta-externalagent"] as const

/** Stránky ano, zmenšené fotky ne. */
export const NO_PHOTO_BOTS = ["meta-webindexer"] as const

const BLOCKED = new RegExp(BLOCKED_BOTS.join("|"), "i")
const NO_PHOTO = new RegExp([...BLOCKED_BOTS, ...NO_PHOTO_BOTS].join("|"), "i")

export const isBlockedBot = (userAgent: string | null | undefined): boolean =>
  Boolean(userAgent) && BLOCKED.test(String(userAgent))

export const isPhotoBlockedBot = (userAgent: string | null | undefined): boolean =>
  Boolean(userAgent) && NO_PHOTO.test(String(userAgent))
