import type { ReactNode } from "react"

import { Hl, PageHead } from "./ui"
import k from "./skeleton.module.scss"

/**
 * Kostra sekce účtu, dokud se nenačte stránka (`loading.tsx` ve slotu
 * `@dashboard`): levá lišta zůstává, tady je SKUTEČNÝ nadpis sekce a pod ním
 * rozvržení té sekce z tichých pruhů. Výšku pak plynule převezme hotová
 * stránka (AnimatedLayout) — nic neposkočí.
 */
export type SkeletonKind = "prehled" | "deti" | "treninky" | "platby" | "pojistovny" | "objednavky" | "nastaveni"

const L = ({ w = "full" }: { w?: "short" | "mid" | "full" }) => <span className={`${k.line} ${k[w]}`} />
const SH = () => (
  <div className={k.sh}>
    <i />
    <span />
  </div>
)

const HEAD: Record<Exclude<SkeletonKind, "prehled">, [string, ReactNode]> = {
  deti: ["DĚTI", <>každé má <Hl>svoje</Hl></>],
  treninky: ["TRÉNINKY", <>kdo, kdy a <Hl>kde</Hl></>],
  platby: ["PLATBY", <>co je zaplacené a <Hl>do kdy</Hl></>],
  pojistovny: ["POJIŠŤOVNY", <>peníze zpátky <Hl>za kroužek</Hl></>],
  objednavky: ["OBJEDNÁVKY", <>merch, tábory, <Hl>akce</Hl></>],
  nastaveni: ["NASTAVENÍ", <>tvoje údaje, <Hl>tvoje pravidla</Hl></>],
}

function Body({ kind }: { kind: SkeletonKind }) {
  switch (kind) {
    case "prehled":
      return (
        <>
          <div className={k.tiles}>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className={i === 0 ? k.acid : undefined}>
                <L w="short" />
                <span className={k.title} style={{ width: "80%" }} />
                <L w="mid" />
              </div>
            ))}
          </div>
          <SH />
          <div className={k.grid2}>
            {[0, 1].map((i) => (
              <div key={i} className={k.kid}>
                <span className={k.face} />
                <span className={k.title} />
                <L w="mid" />
                <L w="short" />
              </div>
            ))}
          </div>
        </>
      )
    case "deti":
      return (
        <div className={k.grid2}>
          {[0, 1].map((i) => (
            <div key={i} className={k.kid}>
              <span className={k.face} />
              <span className={k.title} />
              <L w="mid" />
              <L />
              <span className={k.pill} />
            </div>
          ))}
          <div className={`${k.card} ${k.dash}`} />
        </div>
      )
    case "treninky":
      return (
        <>
          <SH />
          <div className={k.rows}>
            {[0, 1, 2, 3].map((i) => (
              <div key={i}>
                <span className={k.title} style={{ width: "70%" }} />
                <L w="mid" />
                <span className={k.pill} />
              </div>
            ))}
          </div>
        </>
      )
    case "platby":
      return (
        <>
          <div className={k.bar}>
            <span className={k.title} style={{ width: 120 }} />
            <L w="mid" />
            <span className={k.pill} style={{ width: 140, height: 36 }} />
          </div>
          <SH />
          {[0, 1].map((i) => (
            <div key={i} className={k.tl}>
              <L />
              <span />
              <L />
            </div>
          ))}
          <SH />
          <div className={k.rows}>
            {[0, 1, 2].map((i) => (
              <div key={i}>
                <L w="mid" />
                <L w="short" />
                <span className={k.pill} />
              </div>
            ))}
          </div>
        </>
      )
    case "pojistovny":
      return (
        <div className={k.grid3}>
          {[0, 1, 2].map((i) => (
            <div key={i} className={k.card}>
              <L w="short" />
              <span className={k.title} style={{ width: "70%" }} />
              <L />
              <L w="mid" />
              <span className={k.pill} style={{ width: 110, height: 34 }} />
            </div>
          ))}
        </div>
      )
    case "objednavky":
      return (
        <>
          <div className={k.tabs}>
            <span />
            <span />
          </div>
          {[0, 1].map((i) => (
            <div key={i} className={k.card}>
              <span className={k.title} style={{ width: "34%" }} />
              <L w="short" />
              <div className={k.rows}>
                {[0, 1, 2].map((j) => (
                  <div key={j}>
                    <L w="mid" />
                    <L w="short" />
                    <L w="short" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </>
      )
    case "nastaveni":
      return (
        <div className={k.split}>
          <div className={k.sk}>
            <SH />
            <div className={k.fields}>
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className={i === 2 || i === 3 ? k.wide : undefined}>
                  <L w="short" />
                  <span />
                </div>
              ))}
            </div>
          </div>
          <div className={k.sk}>
            <SH />
            <div className={k.dots}>
              <span />
              <span />
              <span />
              <span />
            </div>
            <SH />
            {[0, 1, 2].map((i) => (
              <div key={i} className={k.tog}>
                <L w="mid" />
                <span />
              </div>
            ))}
          </div>
        </div>
      )
  }
}

export default function AccountSkeleton({ kind }: { kind: SkeletonKind }) {
  return (
    <div className={k.sk} aria-busy="true" aria-live="polite">
      <span className={k.sr}>Načítáme…</span>
      {kind === "prehled" ? (
        <header aria-hidden="true">
          <span className={k.heroTitle} />
        </header>
      ) : (
        <PageHead title={HEAD[kind][0]} marker={HEAD[kind][1]} />
      )}
      <div className={k.sk} aria-hidden="true">
        <Body kind={kind} />
      </div>
    </div>
  )
}
