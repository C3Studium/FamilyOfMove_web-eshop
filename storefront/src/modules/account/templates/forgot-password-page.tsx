"use client"

import { requestPasswordReset } from "@lib/data/customer"
import { Toaster, toast } from "@medusajs/ui"
import { useState } from "react"

import AuthPortal from "../components/auth-portal"
import { ToBody } from "../FomAccount/ui"
import { EditableText, useText } from "@c3studium/valecms/texts"
import {
  SupportButton,
  SupportField,
  SupportForm,
  SupportHeader,
  SupportLink,
  SupportLinks,
  SupportPanel,
} from "../components/auth-support"

export default function RequestResetPassword() {
  /* Věty z administrace (Právní věci a texty → Texty obchodu). */
  const texty = {
    "account.templates_2": useText("account.templates_2"),
    "account.templates_3": useText("account.templates_3"),
  }
  const [loading, setLoading] = useState(false)
  const [email, setEmail] = useState("")
  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!email.trim()) {
      toast.error("Vyplňte prosím e-mail.")
      return
    }
    /* Tvar se kontroluje i na serveru; tahle kontrola je kvůli odezvě, aby
       se za zjevný překlep nechodilo přes síť. O tom, kdo u nás účet má,
       neprozrazuje nic — je to informace o napsaném textu. */
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) {
      toast.error(texty["account.templates_2"])
      return
    }
    setLoading(true)

    /* Přes serverovou akci, ne `sdk.auth` z prohlížeče: auth endpointy
       Medusy nemají povolený CORS pro origin obchodu, takže volání odsud
       skončilo na „Failed to fetch". Ze serveru žádné CORS není. */
    const chyba = await requestPasswordReset(email)
    setLoading(false)

    if (chyba) {
      toast.error(chyba)
      return
    }

    toast.success(
      texty["account.templates_3"]
    )
  }

  return (
    <AuthPortal mode="recovery">
      <SupportPanel>
        <SupportHeader
          eyebrow="Obnova přístupu"
          title={
            <>
              Kam máme <em>poslat odkaz?</em>
            </>
          }
          description={
            <EditableText id="account.templates_4" />
          }
        />

        <SupportForm onSubmit={handleSubmit}>
          <SupportField label="E-mail" htmlFor="recovery-email">
            <input
              id="recovery-email"
              placeholder="vas@email.cz"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              required
            />
          </SupportField>
          <SupportButton type="submit" disabled={loading}>
            {loading ? "Odesíláme…" : "Poslat odkaz"}
          </SupportButton>
        </SupportForm>

        <SupportLinks>
          <SupportLink href="/account" label="Mám účet">
            Přihlásit se
          </SupportLink>
          <SupportLink href="/account?v=registrace" label="Jsem tu poprvé">
            Vytvořit účet
          </SupportLink>
        </SupportLinks>
      </SupportPanel>
      <ToBody>
        <Toaster />
      </ToBody>
    </AuthPortal>
  )
}
