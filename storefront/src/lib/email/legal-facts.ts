import { withShopServerHeader } from "@lib/shop-server"
import type { LiveLegalFacts } from "./shared/legal"

/**
 * Živé právní údaje pro patičku e-mailů (identita prodávající, kontakt).
 *
 * Dřív si je četl Resend provider v backendu přímo z nastavení obchodu
 * (`live-legal-facts.ts`). E-maily se teď kreslí tady, a tytéž údaje web
 * už čte z veřejného `GET /store/legal/facts` (obchodní podmínky, pokladna)
 * — takže je e-mail bere odtud a backend (Medusa i Rust) je nemusí posílat.
 * Volající je poslat může (`legal_facts` v požadavku), pak se nenačítají.
 *
 * Proti `lib/data/legal-facts.ts` (web) dvě odchylky, obě kvůli e-mailu:
 * - bez cache — e-mail má ukázat to, co platí v administraci TEĎ (jako dřív),
 * - výpadek = `null`, ne záloha z kódu: patička pak vezme identitu z manifestu
 *   právních dokumentů, přesně jako provider, když nastavení nešlo přečíst
 *   (backend v té chvíli odpoví 503 a s výchozími hodnotami).
 *
 * Nikdy nevyhodí a nečeká věčně — e-mail nesmí neodejít kvůli patičce.
 */

/** Jak dlouho nejvýš čekat na backend, než e-mail odejde se zálohou. */
const LEGAL_FACTS_TIMEOUT_MS = 3000

const backendBase = (env: NodeJS.ProcessEnv) =>
  (env.MEDUSA_INTERNAL_URL || env.MEDUSA_BACKEND_URL || env.NEXT_PUBLIC_MEDUSA_BACKEND_URL || "")
    .trim()
    .replace(/\/+$/, "")

export const loadEmailLegalFacts = async (
  env: NodeJS.ProcessEnv = process.env
): Promise<LiveLegalFacts | null> => {
  const base = backendBase(env)
  if (!base) return null
  const url = `${base}/store/legal/facts`
  const pk = env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY
  try {
    const response = await fetch(
      url,
      withShopServerHeader(
        url,
        {
          headers: pk ? { "x-publishable-api-key": pk } : {},
          cache: "no-store",
          signal: AbortSignal.timeout(LEGAL_FACTS_TIMEOUT_MS),
        },
        env
      )
    )
    if (!response.ok) return null
    const body = (await response.json()) as { facts?: unknown }
    return body?.facts && typeof body.facts === "object"
      ? (body.facts as LiveLegalFacts)
      : null
  } catch {
    return null
  }
}
