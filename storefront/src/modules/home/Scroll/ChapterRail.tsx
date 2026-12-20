"use client"

import { tick as clock } from "@/motion/ticker"
import { usePageScrollY } from "@/motion/page-scroll"
import { useEffect, useRef, useState } from "react"

import { askCenterChapter } from "./centerChapter"
import { chapterStopY } from "./chapterStop"
import s from "./tape.module.scss"

type Item = { el: HTMLElement; name: string }

/**
 * „Kde jsem" na hlavní stránce (4. 12. 2026, testeři: „ve velkých sekcích se
 * ztrácím"): svislá řada kapitol u pravého kraje — aktuální svítí žlutě
 * s názvem, ostatní jsou čárky, které název ukážou při najetí. Klik = skok
 * na začátek kapitoly (Lenis, jinak nativně). Názvy z `data-nav` na `<Chapter>`.
 * Aktuální kapitola = ta uprostřed okna (stejně jako TapeFrame). Jen v režimu
 * `pin` (desktop) — na telefonu jde stránka normálně za sebou.
 */
export default function ChapterRail({
  rootRef,
}: {
  rootRef: React.RefObject<HTMLDivElement | null>
}) {
  const [items, setItems] = useState<Item[]>([])
  const [cur, setCur] = useState(-1)
  const [look, setLook] = useState<"light" | "dark">("light")
  const itemsRef = useRef<Item[]>([])
  const pageY = usePageScrollY()

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const list = Array.from(root.querySelectorAll<HTMLElement>(":scope > [data-nav]")).map((el) => ({
      el,
      name: el.dataset.nav ?? "",
    }))
    itemsRef.current = list
    setItems(list)
    /* Hit-test nejvýš 4× za vteřinu a jednou po dojetí scrollu, společný
       s rámečkem kazety (centerChapter). */
    const HIT_MS = 250
    let lastHit = -Infinity
    let trailing = 0
    let cancelAsk: (() => void) | null = null
    const update = (force = false) => {
      const now = performance.now()
      if (!force && now - lastHit < HIT_MS) {
        window.clearTimeout(trailing)
        trailing = window.setTimeout(() => update(true), HIT_MS)
        return
      }
      lastHit = now
      cancelAsk?.()
      cancelAsk = askCenterChapter(root, show)
    }
    const show = (ch: HTMLElement | null) => {
      // pod poslední kapitolou (patička) není žádná — hit-test vrátí null
      const de = document.documentElement
      // ani když patička vyjíždí zespodu — řada by ležela přes její odkazy
      const footer = root.getBoundingClientRect().bottom < de.clientHeight
      const found = ch && !footer ? itemsRef.current.findIndex((it) => it.el === ch) : -1
      setCur(found)
      const tone = found >= 0 ? itemsRef.current[found]?.el.dataset.tone : undefined
      setLook(tone === "dark" || (tone === "auto" && de.dataset.theme === "dark") ? "dark" : "light")
    }
    const loop = clock(() => {
      update()
      return false
    }, { lane: "glitch", awake: false })
    const onScroll = () => loop.wake()
    const onResize = () => loop.wake()
    update(true)
    // scroll z framer-motion (jeden sdílený posluchač)
    const off = pageY.on("change", onScroll)
    window.addEventListener("resize", onResize)
    return () => {
      loop.stop()
      off()
      cancelAsk?.()
      window.clearTimeout(trailing)
      window.removeEventListener("resize", onResize)
    }
  }, [rootRef, pageY])

  const jump = (i: number) => {
    const el = itemsRef.current[i]?.el
    if (!el) return
    // Cíl = chvíle, kdy sekce dojela, zastavila a má dohraný nástup.
    const y = i === 0 ? 0 : chapterStopY(el)
    const lenis = (window as unknown as { lenisInstance?: { scrollTo: (y: number, o?: object) => void } }).lenisInstance
    if (lenis) lenis.scrollTo(y, { duration: 1.4, force: true })
    else window.scrollTo({ top: y, behavior: "smooth" })
  }

  if (items.length < 2) return null
  // V úvodu se neukazuje: dole tam běží vlastní černý pás a řada by ležela přes něj.
  const on = cur > 0
  return (
    <nav className={s.rail} data-on={on || undefined} inert={!on} data-look={look} aria-label="Kapitoly stránky">
      <ol>
        {items.map((it, i) => (
          <li key={it.name + i}>
            <button type="button" aria-current={i === cur ? "step" : undefined} onClick={() => jump(i)}>
              <span className={s.railNo}>{String(i + 1).padStart(2, "0")}</span>
              <span className={s.railName}>{it.name}</span>
              <i aria-hidden="true" />
            </button>
          </li>
        ))}
      </ol>
    </nav>
  )
}
