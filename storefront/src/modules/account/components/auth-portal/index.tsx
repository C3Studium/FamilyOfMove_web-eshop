"use client"

/*
 * Obal podpůrných obrazovek účtu (zapomenuté heslo, nové heslo, ověření
 * e-mailu). Vzhled je společný s přihlášením v `FomAccount/auth`: velký
 * nadpis vlevo, karta s formulářem vpravo.
 */
import type { ReactNode } from "react"

import LocalizedClientLink from "@modules/common/components/localized-client-link"
import NavodTip from "@modules/common/components/navod-tip"
import type { CopyBlock } from "@lib/util/site-copy"

import auth from "../../FomAccount/auth/auth.module.scss"
import shell from "../../FomAccount/shell.module.scss"
import { EDGES, Hl, cx, ui } from "../../FomAccount/ui"
import s from "./style.module.scss"

type Mode = "login" | "register" | "recovery" | "verification"

const COPY: Record<Mode, { title: [string, string]; marker: [string, string]; note: string }> = {
  login: {
    title: ["VÍTEJ", "ZPÁTKY"],
    marker: ["přihlas se do", "klanu"],
    note: "Objednávky, oblíbené kousky a adresy máš na jednom místě.",
  },
  register: {
    title: ["PŘIDEJ", "SE K NÁM"],
    marker: ["jeden účet pro", "celou rodinu"],
    note: "Adresu vyplníš jednou a příště už jen potvrdíš objednávku.",
  },
  recovery: {
    title: ["NOVÉ", "HESLO"],
    marker: ["to se stává i", "nejlepším"],
    note: "Jeden krok a můžeš pokračovat tam, kde jsi skončil(a).",
  },
  verification: {
    title: ["JEŠTĚ", "KROK"],
    marker: ["a jsi v", "klanu"],
    note: "Ověřený e-mail chrání tvoje objednávky i uložené údaje.",
  },
}

export default function AuthPortal({ mode, children }: { mode: Mode; children: ReactNode; block?: CopyBlock }) {
  const { title, marker, note } = COPY[mode]

  return (
    <div className={shell.wrap} style={EDGES} data-fom-page="ucet" data-auth-mode={mode}>
      <div className={cx(shell.view, auth.auth)}>
        <div className={auth.side}>
          <h1 className={auth.big}>
            {title.map((radek) => (
              <span key={radek}>
                <span>{radek}</span>
              </span>
            ))}
          </h1>
          <p className={cx(ui.mkr, auth.lede)}>
            {marker[0]} <Hl>{marker[1]}</Hl>
          </p>
          <p className={s.note}>{note}</p>
        </div>
        <div className={auth.card}>
          {children}
          <p className={cx(auth.foot, s.help)}>
            <LocalizedClientLink href="/dotazy">Potřebuješ pomoc?</LocalizedClientLink>
            <NavodTip tema={mode === "recovery" ? "obchod.heslo" : "obchod.ucet"} />
          </p>
        </div>
      </div>
    </div>
  )
}
