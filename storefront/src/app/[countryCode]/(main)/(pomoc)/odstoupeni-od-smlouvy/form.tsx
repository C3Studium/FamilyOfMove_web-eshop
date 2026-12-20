"use client"

import { useState } from "react"

import styles from "./form.module.scss"

/**
 * Odstoupení online i bez účtu a bez odkazu z e-mailu (§ 1830a OZ, od 1. 1. 2027;
 * právní brief D1/D2, 29. 11. 2026). Zákon chce, aby spotřebitel mohl vyplnit
 * jméno, údaj o smlouvě a elektronický kontakt pro potvrzení — víc se neptáme.
 *
 * Dva kroky se zákonnými popisky: „Odstoupit od smlouvy" otevře formulář,
 * „Potvrdit odstoupení od smlouvy" ho odešle. Backend (`POST /store/withdrawals`)
 * každé oznámení přijme a potvrdí e-mailem s obsahem, datem a časem; odpověď je
 * pro každý výsledek stejná, takže formulář nic neprozradí o cizí objednávce.
 */

// Přes server webu (S2) — prohlížeč na backend nesahá.
const endpoint = () => "/api/obchod/store/withdrawals"

type State =
  | { kind: "closed" }
  | { kind: "open"; error?: string }
  | { kind: "sending" }
  | { kind: "sent"; at: string; email: string }

export default function PublicWithdrawalForm() {
  const [state, setState] = useState<State>({ kind: "closed" })
  const [fields, setFields] = useState({ name: "", order_number: "", email: "", note: "", website: "" })
  const set = (key: keyof typeof fields) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setFields((previous) => ({ ...previous, [key]: event.target.value }))

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setState({ kind: "sending" })
    try {
      const response = await fetch(endpoint(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY
            ? { "x-publishable-api-key": process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY }
            : {}),
        },
        body: JSON.stringify({ ...fields, note: fields.note.trim() || undefined }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) {
        setState({ kind: "open", error: body?.message || "Oznámení se nepodařilo odeslat. Zkuste to prosím znovu." })
        return
      }
      setState({ kind: "sent", at: body?.submitted_at_text ?? "", email: fields.email.trim() })
    } catch {
      setState({ kind: "open", error: "Oznámení se nepodařilo odeslat. Zkontrolujte připojení a zkuste to znovu." })
    }
  }

  if (state.kind === "sent") {
    return (
      <div className={styles.box} data-testid="public-withdrawal-sent" role="status">
        <p className={styles.eyebrow}>Oznámení přijato</p>
        <p>
          Vaše oznámení o odstoupení od smlouvy jsme přijali{state.at ? ` ${state.at}` : ""}. Potvrzení s jeho obsahem,
          datem a časem jsme poslali na <strong>{state.email}</strong>.
        </p>
      </div>
    )
  }

  if (state.kind === "closed") {
    return (
      <div className={styles.box} data-testid="public-withdrawal">
        <p className={styles.eyebrow}>Bez účtu i bez odkazu z e-mailu</p>
        <p>Nemáte účet a e-mail k objednávce nemáte po ruce? Odstoupit můžete i tady — stačí jméno, číslo objednávky a e-mail.</p>
        <button type="button" className={styles.button} onClick={() => setState({ kind: "open" })}>
          Odstoupit od smlouvy
          <span aria-hidden="true">→</span>
        </button>
      </div>
    )
  }

  const sending = state.kind === "sending"
  return (
    <form className={styles.box} onSubmit={submit} data-testid="public-withdrawal-form" noValidate={false}>
      <p className={styles.eyebrow}>Odstoupení od smlouvy</p>
      <p>Oznamuji, že tímto odstupuji od smlouvy uzavřené v e-shopu familyofmove.cz.</p>
      <label className={styles.field}>
        <span>Jméno a příjmení</span>
        <input name="name" autoComplete="name" required maxLength={200} value={fields.name} onChange={set("name")} />
      </label>
      <label className={styles.field}>
        <span>Číslo objednávky</span>
        <input name="order_number" inputMode="numeric" required maxLength={40} value={fields.order_number} onChange={set("order_number")} />
      </label>
      <label className={styles.field}>
        <span>E-mail pro potvrzení</span>
        <input name="email" type="email" autoComplete="email" required maxLength={320} value={fields.email} onChange={set("email")} />
      </label>
      <label className={styles.field}>
        <span>Poznámka (nepovinné — např. od kterých výrobků odstupujete)</span>
        <textarea name="note" rows={3} maxLength={2000} value={fields.note} onChange={set("note")} />
      </label>
      {/* Past na roboty — člověk pole nevidí. */}
      <input className={styles.trap} name="website" tabIndex={-1} autoComplete="off" value={fields.website} onChange={set("website")} aria-hidden="true" />
      {state.kind === "open" && state.error ? (
        <p className={styles.error} role="alert">
          {state.error}
        </p>
      ) : null}
      <button type="submit" className={styles.button} disabled={sending}>
        {sending ? "Odesíláme…" : "Potvrdit odstoupení od smlouvy"}
        <span aria-hidden="true">→</span>
      </button>
    </form>
  )
}
