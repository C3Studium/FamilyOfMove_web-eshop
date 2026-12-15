/*
 * Bez React a stylů — čte ji i stránka /verify-email.
 */
import type { ActivityKey } from "./activities"

/* ── rozepsaná přihláška ────────────────────────────────────────────── */

/*
 * Rozepsaná přihláška v localStorage: kdo se v průvodci zaregistruje, dostane
 * e-mail s odkazem; po ověření (/verify-email) ho stránka vrátí do průvodce
 * a ten si údaje vezme zpátky. Zdravotní údaje se neukládají nikdy.
 * Smaže se odesláním přihlášky, jinak po dvou dnech přestane platit.
 */
const DRAFT = "fom-prihlaska"
const DRAFT_TTL = 2 * 24 * 3600 * 1000
const NOT_SAVED = new Set(["allergies", "medication", "restrictions", "diet", "healthNote", "health_processing", "website"])

export type Draft = { which: ActivityKey; at: number; step: number; extra: Record<string, unknown>; form: Record<string, string | boolean> }

export function saveDraft(which: ActivityKey, step: number, extra: Record<string, unknown>, f: { v: Record<string, string | boolean> }) {
  try {
    const form = Object.fromEntries(Object.entries(f.v).filter(([key]) => !NOT_SAVED.has(key)))
    localStorage.setItem(DRAFT, JSON.stringify({ which, at: Date.now(), step, extra, form } satisfies Draft))
  } catch {
    /* soukromé okno / plné úložiště — přihláška jen nepřežije zavření */
  }
}

export function readDraft(which?: ActivityKey): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT) ?? "null") as Draft | null
    if (!d || Date.now() - d.at > DRAFT_TTL) return null
    return !which || d.which === which ? d : null
  } catch {
    return null
  }
}

export function clearDraft() {
  try {
    localStorage.removeItem(DRAFT)
  } catch {
    /* nic */
  }
}
