"use client"

import { useState } from "react"

import styles from "./style.module.scss"

/**
 * „Nahlásit recenzi" (nařízení o digitálních službách čl. 16; právní brief G1,
 * 29. 11. 2026). Krátký formulář přímo u recenze: důvod a e-mail pro odpověď.
 * Backend (`POST /store/reviews/:id/report`) uloží nahlášení, pošle ho majitelce
 * a nahlašujícímu potvrzení přijetí.
 */
// Přes server webu (S2) — prohlížeč na backend nesahá.
const endpoint = (id: string) => `/api/obchod/store/reviews/${encodeURIComponent(id)}/report`

export default function ReportReview({ reviewId }: { reviewId: string }) {
  const [state, setState] = useState<"closed" | "open" | "sending" | "sent">("closed")
  const [error, setError] = useState<string | null>(null)
  const [reason, setReason] = useState("")
  const [email, setEmail] = useState("")
  const [website, setWebsite] = useState("")

  if (state === "sent") {
    return (
      <p className={styles.reportDone} role="status">
        Děkujeme, nahlášení jsme přijali. Potvrzení jsme poslali na váš e-mail.
      </p>
    )
  }

  if (state === "closed") {
    return (
      <button type="button" className={styles.reportLink} onClick={() => setState("open")}>
        Nahlásit recenzi
      </button>
    )
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setState("sending")
    setError(null)
    try {
      const response = await fetch(endpoint(reviewId), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY
            ? { "x-publishable-api-key": process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY }
            : {}),
        },
        body: JSON.stringify({ reason, email, website }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) {
        setError(body?.message || "Nahlášení se nepodařilo odeslat.")
        setState("open")
        return
      }
      setState("sent")
    } catch {
      setError("Nahlášení se nepodařilo odeslat. Zkontrolujte připojení.")
      setState("open")
    }
  }

  return (
    <form className={styles.reportForm} onSubmit={submit} data-testid="review-report-form">
      <label>
        <span>Proč recenzi nahlašujete?</span>
        <textarea rows={3} required minLength={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <label>
        <span>Váš e-mail (pro odpověď)</span>
        <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <input className={styles.reportTrap} name="website" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} aria-hidden="true" />
      {error ? <p role="alert">{error}</p> : null}
      <div className={styles.reportActions}>
        <button type="button" onClick={() => setState("closed")}>
          Zrušit
        </button>
        <button type="submit" disabled={state === "sending"}>
          {state === "sending" ? "Odesíláme…" : "Odeslat nahlášení"}
        </button>
      </div>
    </form>
  )
}
