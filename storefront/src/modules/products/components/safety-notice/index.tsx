"use client"

import { useEffect, useState } from "react"

import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { EditableText, useText } from "@c3studium/valecms/texts"
import { useLegalFacts } from "@lib/legal/facts-context"
import type { ShopTexty } from "@lib/constants/texty"

import {
  isElectricalEquipment,
  manufacturerFor,
  productCodesOf,
  safetySentencesFor as safetySentencesPure,
} from "./safety"
import styles from "./style.module.scss"

/**
 * Bezpečnost a identifikace u výrobku (LEGAL_AUDIT.md § 0b, N2; právní brief
 * C1/C2/C6, 29. 11. 2026 — nařízení (EU) 2023/988 o obecné bezpečnosti
 * výrobků): věty podle kategorie, ne u každého kusu zvlášť. Kotvení u věcí na
 * fasádu, mráz u nádob na vodu, napětí u zvonkových tlačítek, střepy u všeho
 * — výrobky jsou křehké vždy. U elektrozařízení symbol přeškrtnuté popelnice
 * se zpětným odběrem (zákon č. 542/2020 Sb.). Pod tím blok „Výrobce" se
 * jménem, poštovní a e-mailovou adresou a kódem výrobku (GPSR čl. 19).
 *
 * Rozhodování je v `./safety.ts` (testy `./safety.test.mjs`).
 *
 * Tvrzení o nezávadnosti glazur (N1) odkazuje na protokol, který majitelka
 * nahrává ve Studiu (`/api/certifikaty`): tvrzení bez dokladu by bylo
 * klamavé (§ 5 ZOS) — dokud protokol publikovaný není, věta to říká pravdivě.
 * Totéž pravidlo (`FOOD_CLAIM`) zrcadlí backend `lib/glaze-protocols.ts`,
 * který protokol přikládá k potvrzení objednávky.
 */

type GlazeProtocolLink = { glaze: string; url: string }

/** Protokoly glazur ze Studia; `null` dokud se nenačtou. */
const useGlazeProtocols = (enabled: boolean): GlazeProtocolLink[] | null => {
  const [protocols, setProtocols] = useState<GlazeProtocolLink[] | null>(null)
  useEffect(() => {
    if (!enabled) return
    let alive = true
    fetch("/api/certifikaty")
      .then((response) => (response.ok ? response.json() : { glazes: [] }))
      .then((body: { glazes?: GlazeProtocolLink[] }) => {
        if (alive) setProtocols((body.glazes ?? []).filter((row) => row?.url))
      })
      .catch(() => alive && setProtocols([]))
    return () => {
      alive = false
    }
  }, [enabled])
  return protocols
}

export const safetySentencesFor = (
  categoryHandles: readonly string[],
  description: string | null | undefined,
  texty: Pick<ShopTexty, "bezpecnost.kotveni" | "bezpecnost.mraz" | "bezpecnost.strepy" | "bezpecnost.elektro">,
  fragile = false
) => safetySentencesPure(categoryHandles, description, texty, fragile)

/** Symbol přeškrtnuté popelnice (směrnice 2012/19/EU, příloha IX). */
const CrossedBin = () => (
  <svg className={styles.bin} viewBox="0 0 24 28" aria-hidden="true" focusable="false">
    <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 7h12M9.5 7V5.5h5V7M7.5 7l1 13h7l1-13" />
      <circle cx="9" cy="22" r="1.2" />
      <path d="M3 3l18 21M21 3L3 24" />
    </g>
    <rect x="4" y="25.5" width="16" height="1.8" fill="currentColor" />
  </svg>
)

export default function SafetyNotice({
  categoryHandles,
  description,
  metadata,
  variants,
}: {
  categoryHandles: readonly string[]
  description: string | null | undefined
  metadata?: Record<string, unknown> | null
  variants?: Array<{ sku?: string | null } | null> | null
}) {
  const texty = {
    "bezpecnost.zpetny_odber": useText("bezpecnost.zpetny_odber"),
    "bezpecnost.nadpis": useText("bezpecnost.nadpis"),
    "bezpecnost.kotveni": useText("bezpecnost.kotveni"),
    "bezpecnost.mraz": useText("bezpecnost.mraz"),
    "bezpecnost.strepy": useText("bezpecnost.strepy"),
    "bezpecnost.elektro": useText("bezpecnost.elektro"),
  }
  const facts = useLegalFacts() as unknown as Record<string, string | null | undefined>
  const { sentences, foodClaim } = safetySentencesFor(categoryHandles, description, texty, Boolean(metadata?.fragile))
  const protocols = useGlazeProtocols(foodClaim)
  const takeBack = isElectricalEquipment(categoryHandles, metadata) ? texty["bezpecnost.zpetny_odber"] : ""
  const maker = manufacturerFor(metadata, facts)
  const codes = productCodesOf(variants)

  return (
    <>
      {(sentences.length > 0 || foodClaim || takeBack) && (
        <aside className={styles.notice} aria-label="Bezpečnostní upozornění" data-testid="safety-notice">
          {texty["bezpecnost.nadpis"] ? (
            <p className={styles.title}><EditableText id="bezpecnost.nadpis" /></p>
          ) : null}
          <ul className={styles.list}>
            {sentences.map((sentence) => (
              <li key={sentence}>{sentence}</li>
            ))}
            {foodClaim && protocols && protocols.length > 0 && (
              <li data-testid="glaze-protocol">
                Zdravotní nezávadnost dokládá protokol —{" "}
                {protocols.map((protocol, index) => (
                  <span key={protocol.url}>
                    {index ? ", " : ""}
                    <a href={protocol.url} target="_blank" rel="noopener">
                      {protocols.length > 1 ? protocol.glaze : "protokol (PDF)"}
                    </a>
                  </span>
                ))}
                ; přikládáme ho i k potvrzení objednávky. Všechny doklady jsou na stránce{" "}
                <LocalizedClientLink href="/certifikaty">certifikáty a protokoly</LocalizedClientLink>.
              </li>
            )}
            {foodClaim && protocols && protocols.length === 0 && (
              <li data-testid="glaze-protocol-pending">
                Protokol o zdravotní nezávadnosti zveřejníme na stránce{" "}
                <LocalizedClientLink href="/certifikaty">certifikáty a protokoly</LocalizedClientLink>.
              </li>
            )}
          </ul>
          {takeBack && (
            <p className={styles.takeBack} data-testid="weee-notice">
              <CrossedBin />
              <span>{takeBack}</span>
            </p>
          )}
        </aside>
      )}

      {/* Identifikace výrobku a výrobce (GPSR čl. 19) — u každého výrobku. */}
      {(maker.name || codes.length > 0) && (
        <aside className={styles.maker} aria-label="Výrobce" data-testid="product-manufacturer">
          <p className={styles.title}>Výrobce</p>
          {maker.name && (
            <p className={styles.makerLine}>
              <strong>{maker.name}</strong>
              {maker.address ? <>, {maker.address}</> : null}
              {maker.email ? (
                <>
                  {" · "}
                  <a href={`mailto:${maker.email}`}>{maker.email}</a>
                </>
              ) : null}
            </p>
          )}
          {codes.length > 0 && (
            <p className={styles.makerLine} data-testid="product-code">
              {codes.length > 1 ? "Kódy výrobku" : "Kód výrobku"}: {codes.join(", ")}
            </p>
          )}
        </aside>
      )}
    </>
  )
}
