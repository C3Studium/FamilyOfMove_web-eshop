"use client"

/*
 * Klientská komponenta (13. 11. 2026): bere znění z Texty obchodu přes kontext.
 * Bez téhle direktivy ji serverová stránka potvrzení (order/[id]/confirmed) i návrat
 * ze zrušené platby (payment/[sessionId]/canceled) volaly na serveru a obě od 9. 11.
 * padaly na „Application error": zákazník po zaplacení viděl chybu místo potvrzení.
 */
import { EditableText } from "@c3studium/valecms/texts"
import type { ShopTextKey } from "@lib/constants/texty"

import styles from "./style.module.scss"

/**
 * Výsledky, se kterými se zákazník vrací z platby zakázky přes e-mail —
 * doplatek (§4.6) i záloha nebo celá částka po „Domluvené ceně" (cena po
 * domluvě). Texty jsou proto neutrální: neříkají, o jakou platbu šlo.
 *
 * `paid` / `zruseno` / `ceka` posílá ComGate na stránku objednávky po platbě;
 * `chyba` / `neplatny-odkaz` posílá backendová pay-balance route při chybě.
 */
/* Chybová hláška zůstává v kódu schválně: má popisovat příčinu, ne tón obchodu. */
const ZPRAVY: Record<string, { tone: "ok" | "warn"; id?: ShopTextKey; text?: string }> = {
  paid: {
    tone: "ok",
    id: "objednavka.doplatek_prisel",
  },
  zruseno: {
    tone: "warn",
    id: "objednavka.doplatek_zrusen",
  },
  ceka: {
    tone: "warn",
    id: "objednavka.doplatek_zpracovava",
  },
  chyba: {
    tone: "warn",
    text: "Platbu se nepovedlo otevřít. Napište nám prosím, ať to spolu vyřešíme.",
  },
  "neplatny-odkaz": {
    tone: "warn",
    id: "objednavka.doplatek_odkaz_neplati",
  },
}

export default function BalancePaymentNotice({
  outcome,
  inline = false,
}: {
  outcome?: string
  /** Inside OrderStateShell the page already provides the margins. */
  inline?: boolean
}) {
  const message = outcome ? ZPRAVY[outcome] : undefined

  if (!message) {
    return null
  }

  return (
    <p
      className={`${styles.notice} ${inline ? styles.inline : ""} ${
        message.tone === "ok" ? styles.ok : styles.warn
      }`}
      role="status"
    >
      {message.id ? <EditableText id={message.id} /> : message.text}
    </p>
  )
}
