"use client"

import { tick as clock } from "@/motion/ticker"
import { useScroll } from "framer-motion"
import { useEffect, useRef, useState } from "react"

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
  const { scrollY: pageY } = useScroll()

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const list = Array.from(root.querySelectorAll<HTMLElement>(":scope > [data-nav]")).map((el) => ({
      el,
      name: el.dataset.nav ?? "",
    }))
    itemsRef.current = list
    setItems(list)
    /* Hit-test (elementsFromPoint) nejvýš 4× za vteřinu a jednou po dojetí scrollu. */
    const HIT_MS = 250
    let lastHit = -Infinity
    let trailing = 0
    let vw = document.documentElement.clientWidth
    let vh = document.documentElement.clientHeight
    const update = (force = false) => {
      const de = document.documentElement
      const now = performance.now()
      if (!force && now - lastHit < HIT_MS) {
        window.clearTimeout(trailing)
        trailing = window.setTimeout(() => update(true), HIT_MS)
        return
      }
      lastHit = now
      let found = -1
      for (const el of document.elementsFromPoint(vw / 2, vh / 2)) {
        const c = el.closest<HTMLElement>("[data-nav]")
        if (c && root.contains(c) && c.firstElementChild?.contains(el)) {
          found = itemsRef.current.findIndex((it) => it.el === c)
          break
        }
        if (el === document.body) break
      }
      // pod poslední kapitolou (patička) — žádná
      const end = root.getBoundingClientRect().bottom < vh * 0.5
      setCur(end ? -1 : found)
      const tone = found >= 0 ? itemsRef.current[found]?.el.dataset.tone : undefined
      setLook(tone === "dark" || (tone === "auto" && de.dataset.theme === "dark") ? "dark" : "light")
    }
    /* Hit-test kapitoly uprostřed okna (elementsFromPoint = přepočet rozvržení)
       stačí na pruhu „glitch" společných hodin (24 / 12 fps), ne v každém snímku scrollu. */
    const loop = clock(() => {
      update()
      return false
    }, { lane: "glitch", awake: false })
    const onScroll = () => loop.wake()
    const onResize = () => {
      vw = document.documentElement.clientWidth
      vh = document.documentElement.clientHeight
      loop.wake()
    }
    update(true)
    // scroll z framer-motion (jeden sdílený posluchač)
    const off = pageY.on("change", onScroll)
    window.addEventListener("resize", onResize)
    return () => {
      loop.stop()
      off()
      window.clearTimeout(trailing)
      window.removeEventListener("resize", onResize)
    }
  }, [rootRef, pageY])

  const jump = (i: number) => {
    const el = itemsRef.current[i]?.el
    if (!el) return
    // Cíl = chvíle, kdy sekce dojela a zastavila: rozpěrka (poslední potomek
    // obalu) dosáhne spodní hrany zastavené sekce (`--top` + výška obsahu) —
    // stejný bod, odkud Chapter počítá vlastní úsek (`track`). Aktivity tam
    // mají doletěné karty a první vybranou. Čísla se lepí přes hero během
    // jeho úseku a hotová jsou na začátku vlastní rozpěrky.
    const spacer = (el.lastElementChild as HTMLElement | null) ?? el
    const spTop = spacer.getBoundingClientRect().top + window.scrollY
    const edge = (parseFloat(el.style.getPropertyValue("--top")) || 0) + ((el.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0)
    const at = el.hasAttribute("data-paste-in") ? spTop : spTop - edge
    const y = i === 0 ? 0 : Math.max(0, Math.round(at) + 2)
    const lenis = (window as unknown as { lenisInstance?: { scrollTo: (y: number, o?: object) => void } }).lenisInstance
    if (lenis) lenis.scrollTo(y, { duration: 1.4, force: true })
    else window.scrollTo({ top: y, behavior: "smooth" })
  }

  if (items.length < 2) return null
  return (
    <nav className={s.rail} data-on={cur >= 0 || undefined} data-look={look} aria-label="Kapitoly stránky">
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
