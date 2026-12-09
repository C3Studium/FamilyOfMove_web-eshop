"use client"

import { useEffect, useRef, useState } from "react"

import { type SoundState, sfx } from "@/motion/sound/engine"
import { tick as clock } from "@/motion/ticker"

import s from "./sound.module.scss"

/**
 * Přepínač zvuků v hlavičce (vedle vzhledu). Výchozí stav: zapnuto — kdo
 * nechce, vypne tady (volba v localStorage `fom-sound`). Prohlížeč pustí zvuk
 * až po prvním kliknutí / klávese; do té doby čárky pomalu pulzují ("wait").
 *
 * Když je zvuk zapnutý, každé kliknutí na odkaz / tlačítko cvakne (jedno
 * místo pro celý web, delegace na dokumentu).
 *
 * Čárky (4. 12. 2026, „ukazuje zapnuto, ale nic neslyším"): v klidu jen
 * nízké tečky; poskočí, jen když z reproduktorů opravdu něco jde — výška
 * každé čárky = skutečná hlasitost jednoho pásma (`sfx.levels`, měřák za
 * kompresorem). Když zvuk „hraje", ale čárky stojí, kontext neběží.
 */
export default function SoundSwitch() {
  const [on, setOn] = useState(false)
  const [st, setSt] = useState<SoundState>("off")
  const barsRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const off = sfx.subscribe(setOn)
    const offSt = sfx.onState(setSt)
    sfx.restore()
    return () => {
      off()
      offSt()
    }
  }, [])
  // zapnuto, ale prohlížeč čeká na první klik (po obnovení stránky)
  const wait = on && st === "wait"

  useEffect(() => {
    if (!on) return
    const down = (e: PointerEvent) => {
      const t = (e.target as Element | null)?.closest?.("a, button, [role=button], summary, label")
      if (!t || t.closest("[data-sfx-skip]")) return
      // klik v okně přes celou obrazovku zní, i když okno ztlumilo stránku
      if (t.closest('[aria-modal="true"]')) sfx.modal(() => sfx.click())
      else sfx.click()
    }
    document.addEventListener("pointerdown", down, { capture: true, passive: true })
    return () => document.removeEventListener("pointerdown", down, { capture: true })
  }, [on])

  // Měřák: po každém naplánovaném zvuku čte výstup, dokud není ticho.
  useEffect(() => {
    if (!on) return
    const bars = barsRef.current
    const el = bars?.closest("button")
    if (!bars || !el) return
    const lv = [0, 0, 0, 0]
    const items = Array.from(bars.children) as HTMLElement[]
    let running = false
    let quietSince = 0
    let started = 0
    const reset = () => {
      running = false
      delete el.dataset.live
      items.forEach((i) => i.style.removeProperty("--lv"))
    }
    // měřák na společných hodinách (motion/ticker), pruh „film" = 24 fps —
    // čtyři čárky víc nepotřebují; mezi zvuky spí
    const meter = clock(
      (now) => {
        const peak = sfx.levels(lv)
        items.forEach((i, k) => i.style.setProperty("--lv", Math.min(1, lv[k] * 1.25).toFixed(3)))
        if (peak > 0.06) {
          quietSince = 0
          el.dataset.live = ""
        } else if (!quietSince) quietSince = now
        // ticho 250 ms (nebo nic nepřišlo do 600 ms) → zpět na tečky
        if ((quietSince && now - quietSince > 250) || (!el.dataset.live && now - started > 600)) {
          reset()
          return false
        }
      },
      { lane: "film", awake: false }
    )
    const offPlay = sfx.onPlay(() => {
      if (running) return
      running = true
      started = performance.now()
      quietSince = 0
      meter.wake()
    })
    return () => {
      offPlay()
      meter.stop()
      reset()
    }
  }, [on])

  return (
    <button
      type="button"
      className={s.btn}
      data-on={on || undefined}
      data-wait={wait || undefined}
      data-sfx-skip=""
      aria-pressed={on}
      aria-label={on ? "Vypnout zvuky" : "Zapnout zvuky"}
      title={wait ? "Zvuky: klikni kamkoli pro spuštění" : on ? "Zvuky: zapnuto" : "Zvuky: vypnuto"}
      onClick={() => sfx.set(!on)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" />
      </svg>
      <span ref={barsRef} className={s.bars} aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
    </button>
  )
}
