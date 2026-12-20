"use client"

import Sketch from "@modules/common/Sketch"

import faq from "../Faq/style.module.scss"
import legal from "../LegalView/style.module.scss"
import hub from "../Podpora/style.module.scss"
import type { HelpTab } from "../tabs"
import PageHead from "./PageHead"
import k from "./skeleton.module.scss"

/**
 * Kostra záložky nápovědy, dokud její stránka nedorazí (HelpFrame). Nadpis
 * a ručně psaný řádek jsou skutečné, rozložení drží stejné třídy jako hotová
 * stránka (`.lg`, `.hub`, `.contact`, `.wrap`), takže se sloupce po načtení
 * nepohnou. Místo textu tiché pruhy.
 *
 * Není to `loading.tsx`: ten by stránky streamoval a neznámé znění podmínek
 * by místo 404 vrátilo 200.
 */

/** [nadpis, začátek řádku, zvýrazněný konec] — výchozí texty hotových stránek. */
const HEAD: Record<Exclude<HelpTab, "podpora">, [string, string, string]> = {
  "obchodni-podminky": ["Obchodní podmínky", "Bez drobného", "písma."],
  gdpr: ["Ochrana osobních údajů", "Vaše údaje zůstávají", "vaše."],
  cookies: ["Používání cookies", "Krátce a", "jasně."],
  reklamace: ["Reklamační řád", "Co platí, když je", "vada."],
  doprava: ["Doprava a platba", "Zabalíme a", "pošleme."],
  faq: ["Časté otázky", "rychlé odpovědi,", "žádné kecy"],
}

const bars = (n: number) => Array.from({ length: n }, (_, i) => i)
const WIDTHS = ["96%", "88%", "93%", "61%"]

function Legal() {
  return (
    <div className={legal.lg}>
      <div className={k.toc}>
        <span className={k.line} style={{ width: "40%" }} />
        {bars(8).map((i) => (
          <span key={i} className={k.line} style={{ width: WIDTHS[i % 4] }} />
        ))}
      </div>
      <div className={legal.body}>
        {bars(3).map((i) => (
          <div key={i} className={k.chapter}>
            <div>
              <span className={k.no} />
              <span className={k.title} style={{ width: ["46%", "38%", "54%"][i] }} />
            </div>
            {WIDTHS.map((width) => (
              <span key={width} className={k.line} style={{ width }} />
            ))}
          </div>
        ))}
      </div>
      <div className={legal.aside}>
        {bars(2).map((i) => (
          <div key={i} className={k.box}>
            <span className={k.line} style={{ width: "34%" }} />
            <span className={k.line} style={{ width: "82%" }} />
            <span className={k.line} style={{ width: "70%" }} />
          </div>
        ))}
      </div>
    </div>
  )
}

function Faq() {
  return (
    <div className={faq.wrap}>
      <div className={k.cats}>
        {bars(6).map((i) => (
          <span key={i} className={k.chip} />
        ))}
      </div>
      <div className={k.stack}>
        <span className={k.field} />
        {bars(7).map((i) => (
          <div key={i} className={k.question}>
            <span className={k.line} style={{ width: 90 }} />
            <span className={k.title} style={{ width: ["58%", "72%", "49%"][i % 3] }} />
          </div>
        ))}
      </div>
    </div>
  )
}

function Podpora() {
  return (
    <>
      <div className={hub.hub}>
        <div className={hub.hubTitle}>
          <h1 className={hub.h1}>
            <span className={hub.line}>Podpora</span>
          </h1>
          <p className={hub.marker}>
            jak ti můžeme <b className={hub.hl}>pomoct?</b>
          </p>
          <Sketch name="podpora" still className={hub.sketch} />
        </div>
        <div className={hub.search} aria-hidden="true">
          <span className={k.line} style={{ width: "44%", marginBottom: 10 }} />
          <span className={k.field} />
          <div className={hub.chips}>
            {[78, 144, 118, 94, 70].map((width) => (
              <span key={width} className={k.tag} style={{ width }} />
            ))}
          </div>
        </div>
      </div>
      <div className={hub.sh}>
        <i aria-hidden="true">01</i>
        <h2>Napiš nám</h2>
        <small>odpovídáme do druhého pracovního dne</small>
      </div>
      <div className={hub.contact} aria-hidden="true">
        <div className={k.stack}>
          {bars(4).map((i) => (
            <div key={i} className={k.question}>
              <span className={k.line} style={{ width: 70 }} />
              <span className={k.title} style={{ width: ["62%", "48%", "40%", "70%"][i] }} />
            </div>
          ))}
        </div>
        <div className={k.box}>
          {bars(3).map((i) => (
            <span key={i} className={k.field} />
          ))}
          <span className={k.area} />
          <span className={k.field} style={{ width: "46%" }} />
        </div>
      </div>
    </>
  )
}

export default function HelpSkeleton({ tab }: { tab: HelpTab }) {
  const head = tab === "podpora" ? null : HEAD[tab]
  return (
    <div aria-busy="true">
      <span className={k.sr} role="status">
        Načítáme…
      </span>
      {head ? (
        <>
          <PageHead
            tab={tab}
            still
            title={head[0]}
            marker={[head[1], head[2]]}
            meta={tab === "faq" ? [] : [<span key="m" className={k.line} style={{ width: 260 }} />]}
          >
            {tab === "faq" ? null : <span className={k.lead} />}
          </PageHead>
          <div aria-hidden="true">{tab === "faq" ? <Faq /> : <Legal />}</div>
        </>
      ) : (
        <Podpora />
      )}
    </div>
  )
}
