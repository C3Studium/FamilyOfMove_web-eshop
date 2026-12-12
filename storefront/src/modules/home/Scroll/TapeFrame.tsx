"use client"

import { tick as clock } from "@/motion/ticker"
import { useScroll } from "framer-motion"
import { useEffect, useRef } from "react"

import { jolt } from "@/motion/glitch"

import s from "./tape.module.scss"

/**
 * Rámeček videokazety přes celou hlavní stránku (desktop, režim `pin`).
 *
 * Hero má vlastní filmové popisky (REEL / SHOT / timecode); od čísel dál je
 * přebírá tenhle pevný rámeček: rohové značky, blikající REC, „REEL 01 ·
 * SHOT 0N · název kapitoly", stav pásku podle scrollu (▶ PLAY dolů,
 * ◀◀ REW nahoru, ❚❚ PAUSE v klidu) a timecode z polohy scrollu.
 *
 * Záběr = kapitola uprostřed okna, název z `data-shot` na `<Chapter>`.
 * Kapitoly bez názvu (hero, e-shop — mají vlastní REC / REEL popisky)
 * a patička rámeček nemají. Při změně záběru proběhne přes okno pruh
 * „trackingu" a popisek cukne (glitch echo). Bez Reactu za scrollu — jen DOM.
 */
export default function TapeFrame({
  rootRef,
}: {
  rootRef: React.RefObject<HTMLDivElement | null>
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const shotRef = useRef<HTMLSpanElement>(null)
  const nameRef = useRef<HTMLSpanElement>(null)
  const modeRef = useRef<HTMLSpanElement>(null)
  const tcRef = useRef<HTMLSpanElement>(null)
  const bandRef = useRef<HTMLDivElement>(null)
  const { scrollY: pageY } = useScroll()

  useEffect(() => {
    const root = rootRef.current
    const frame = frameRef.current
    const shotEl = shotRef.current
    const nameEl = nameRef.current
    const modeEl = modeRef.current
    const tcEl = tcRef.current
    const band = bandRef.current
    if (!root || !frame || !shotEl || !nameEl || !modeEl || !tcEl || !band)
      return
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches
    let idle = 0
    let lastY = window.scrollY
    let cur: HTMLElement | null = null
    let mode = ""

    const setMode = (m: "play" | "rew" | "pause") => {
      if (m === mode) return
      mode = m
      modeEl.dataset.m = m
      modeEl.textContent =
        m === "play" ? "▶ PLAY" : m === "rew" ? "◀◀ REW" : "❚❚ PAUSE"
    }

    const pad = (n: number) => String(n).padStart(2, "0")
    /* Hit-test záběru (elementsFromPoint = přepočet rozvržení a hit-test celé
       stránky) nejvýš 4× za vteřinu a jednou po dojetí scrollu; timecode a stav
       pásku dál na každém kroku pruhu. */
    const HIT_MS = 250
    let lastHit = -Infinity
    let trailing = 0
    let vw = document.documentElement.clientWidth
    let vh = document.documentElement.clientHeight

    const update = (force = false) => {
      const y = window.scrollY
      const dy = y - lastY
      lastY = y
      if (Math.abs(dy) > 0.5) {
        setMode(dy > 0 ? "play" : "rew")
        window.clearTimeout(idle)
        idle = window.setTimeout(() => setMode("pause"), 480)
      }

      // timecode: 1 snímek = 3 px scrollu, 25 snímků/s
      const fr = Math.max(0, Math.round(y / 3))
      const sec = Math.floor(fr / 25)
      tcEl.textContent = `${pad(Math.floor(sec / 3600))}:${pad(
        Math.floor(sec / 60) % 60
      )}:${pad(sec % 60)}:${pad(fr % 25)}`

      const now = performance.now()
      if (!force && now - lastHit < HIT_MS) {
        window.clearTimeout(trailing)
        trailing = window.setTimeout(() => update(true), HIT_MS)
        return
      }
      lastHit = now
      // záběr = kapitola uprostřed okna
      // (jen obsah kapitoly — prázdná předsádka / rozpěrka další kapitoly
      // leží nad ní, ale nic neukazuje)
      const shots = Array.from(
        root.querySelectorAll<HTMLElement>(":scope > [data-tone]")
      )
      let ch: HTMLElement | null = null
      for (const el of document.elementsFromPoint(vw / 2, vh / 2)) {
        const c = el.closest<HTMLElement>("[data-tone]")
        if (c && root.contains(c) && c.firstElementChild?.contains(el)) {
          ch = c
          break
        }
        if (el === document.body) break
      }
      const idx = ch ? shots.indexOf(ch) : -1
      // kapitoly bez názvu záběru mají vlastní filmové popisky (hero, e-shop)
      const on = idx >= 0 && !!ch?.dataset.shot
      if (on !== (frame.dataset.on !== undefined)) {
        if (on) frame.dataset.on = ""
        else delete frame.dataset.on
      }
      if (ch && on && ch !== cur) {
        const first = !cur
        cur = ch
        shotEl.textContent = `0${idx + 1}`
        nameEl.textContent = ch.dataset.shot ?? ""
        const tone = ch.dataset.tone ?? "light"
        frame.dataset.look =
          tone === "auto"
            ? document.documentElement.dataset.theme === "dark"
              ? "dark"
              : "light"
            : tone
        if (!first && !reduced) {
          band.getAnimations().forEach((a) => a.cancel())
          band.animate(
            [
              { translate: "0 -12vh", opacity: 0 },
              { opacity: 1, offset: 0.15 },
              { opacity: 0.8, offset: 0.8 },
              { translate: "0 108vh", opacity: 0 },
            ],
            { duration: 520, easing: "cubic-bezier(0.4, 0, 0.6, 1)" }
          )
          jolt(nameEl.parentElement ?? nameEl, "echo")
        }
      } else if (!on) cur = null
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
    setMode("pause")
    update(true)
    // scroll z framer-motion (jeden sdílený posluchač)
    const off = pageY.on("change", onScroll)
    window.addEventListener("resize", onResize)
    return () => {
      loop.stop()
      window.clearTimeout(idle)
      window.clearTimeout(trailing)
      off()
      window.removeEventListener("resize", onResize)
    }
  }, [rootRef, pageY])

  return (
    <>
      <div ref={frameRef} className={s.frame} aria-hidden="true">
        <i className={s.c} data-c="tl" />
        <i className={s.c} data-c="tr" />
        <i className={s.c} data-c="bl" />
        <i className={s.c} data-c="br" />
        <p className={s.tl}>
          <b className={s.rec} />
          <span>REC</span>
          <span className={s.sep}>·</span>
          <span>
            Reel 01 · Shot <span ref={shotRef}>02</span> ·{" "}
            <span ref={nameRef} className={s.name} />
          </span>
        </p>
        <p className={s.tr}>
          <span>SP</span>
          <span ref={modeRef} className={s.mode} />
        </p>
        <p className={s.br}>
          <span ref={tcRef}>00:00:00:00</span>
        </p>
      </div>
      <div ref={bandRef} className={s.band} aria-hidden="true" />
    </>
  )
}
