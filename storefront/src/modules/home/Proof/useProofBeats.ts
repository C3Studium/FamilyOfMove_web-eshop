"use client"

import { type RefObject, useEffect } from "react"

import { sfx } from "@/motion/sound/engine"

import { PASTE_LEAD, pastedFor } from "../Scroll/Paste"
import { useChapter, useHomeStage } from "../Scroll/context"
import { rushOf } from "../Team/rush"

/**
 * Proof po taktech (jen režim `pin` — desktop / tablet na šířku).
 *
 * Čísla přetřela hero štětcem (Chapter `enter="paste"`): je vidět scéna
 * HomeStage. Pak se na ni postupně dostává obsah — scroll určuje, KOLIK
 * kroků už je venku, každý krok je časovaná animace (Web Animations):
 *
 *   6 %    žlutý papír se plácne
 *   14 %   „Psali o nás" se plácne, přilepí ho dvě pásky, nadpis se napíše
 *   25 %   karta recenze se plácne, její nadpis se napíše
 *   35 %   nadpis „Pohyb v číslech" se napíše řádek po řádku, podtrhne
 *          a korunka se dokreslí
 *   43 %   lístek „Přečti si" a jeho páska
 *   50 %   zdi s čísly vyrostou ze země jedna po druhé, míček s nimi
 *   50–100 %  nic nového: sekce stojí, všechno stihne dopadnout
 *
 * Kdo scrolluje dál, nečeká (klient 17. 12. 2026): za polovinou úseku se
 * všechno zrychluje až 5× (Team/rush.ts), a i dřív se zrychlí fronta, když
 * scroll odemkl víc kroků, než stihlo dopadnout.
 *
 * Když scroll odemkne víc kroků naráz, jdou po sobě (každý má svou dobu,
 * než smí další) — nikdy necukají po krocích kolečka. Zpět nahoru se
 * odlepují v opačném pořadí.
 *
 * Plácnutí: kus přiletí větší a natočený (blíž k oku), zrychlí, dopadne
 * s malým promáčknutím a zeď se krátce otřese. Psaní: text se odkrývá zleva
 * doprava tempem podle délky (fixa), tečka za nadpisem pak cvrnkne.
 *
 * Píše jen `translate` / `rotate` / `scale` / `opacity` / `clip-path` přes
 * animace (konec = hodnota z CSS), takže nic v CSS nepřepíše. Schované části
 * drží `[data-beats] [data-beat|data-write]:not([data-on])`.
 * Mimo `pin` nic.
 */

/** Kolik scrollu (podíl výšky okna) trvají takty dohromady. */
const BEATS_VH = 2.2
/** Zrychlení za každý další krok ve frontě (od druhého) a strop. */
const QUEUE_RUSH = 0.3
const QUEUE_MAX = 2.2
const GAP_OFF = 60

type Refs = {
  panel: RefObject<HTMLElement | null>
  press: RefObject<HTMLElement | null>
  reviews: RefObject<HTMLElement | null>
  wrow: RefObject<HTMLElement | null>
  head: RefObject<HTMLElement | null>
  fly: RefObject<HTMLElement | null>
}

type Kind = "slap" | "tape" | "wall" | "fade" | "write" | "sweep" | "pop"
type Piece = { el: HTMLElement; kind: Kind; rot: number; delay: number }
type Step = { at: number; pieces: Piece[]; gap: number; group?: HTMLElement | null }

/** Jak dlouho se píše text (fixa: ~45 ms na znak). */
const writeMs = (el: Element) => Math.max(380, Math.min(1100, (el.textContent?.trim().length ?? 8) * 45))

function play(p: Piece): Animation {
  const el = p.el
  const cs = getComputedStyle(el)
  const o = cs.opacity
  const sc = cs.scale
  const rt = cs.rotate
  const base = { delay: p.delay, fill: "backwards" as const }
  switch (p.kind) {
    case "fade":
      return el.animate([{ opacity: 0 }, { opacity: o }], { ...base, duration: 420 })
    case "wall":
      return el.animate(
        [
          { scale: "1 0.04", opacity: 0, easing: "cubic-bezier(0.3, 0.7, 0.4, 1)" },
          { opacity: o, offset: 0.15 },
          { scale: "1 1.05", offset: 0.68, easing: "cubic-bezier(0.4, 0, 0.4, 1)" },
          { scale: sc, opacity: o },
        ],
        { ...base, duration: 540 }
      )
    case "tape":
      return el.animate(
        [
          { scale: 1.7, opacity: 0, easing: "cubic-bezier(0.5, 0, 0.9, 0.5)" },
          { opacity: o, offset: 0.4 },
          { scale: 0.96, offset: 0.6, easing: "ease-out" },
          { scale: sc, opacity: o },
        ],
        { ...base, duration: 230 }
      )
    case "write":
      // fixa: zleva doprava, mírně nerovnoměrně (tahy písmen)
      return el.animate(
        [
          { clipPath: "inset(-30% 100% -30% -4%)", easing: "cubic-bezier(0.35, 0.1, 0.6, 0.9)" },
          { clipPath: "inset(-30% 48% -30% -4%)", offset: 0.5, easing: "cubic-bezier(0.3, 0.2, 0.5, 1)" },
          { clipPath: "inset(-30% -4% -30% -4%)" },
        ],
        { ...base, duration: writeMs(el) }
      )
    case "sweep":
      return el.animate([{ clipPath: "inset(-50% 100% -50% 0)" }, { clipPath: "inset(-50% -2% -50% 0)" }], {
        ...base,
        duration: 380,
        easing: "cubic-bezier(0.5, 0, 0.2, 1)",
      })
    case "pop":
      return el.animate(
        [
          { scale: 0, easing: "cubic-bezier(0.3, 0, 0.4, 1)" },
          { scale: 1.4, offset: 0.55 },
          { scale: sc },
        ],
        { ...base, duration: 260 }
      )
    default:
      return el.animate(
        [
          // přiblíží se k oku a zrychluje…
          { scale: 1.22, rotate: `${p.rot}deg`, opacity: 0, easing: "cubic-bezier(0.5, 0, 0.85, 0.5)" },
          { opacity: o, offset: 0.18 },
          // …plesk: promáčkne se a lehce přetočí…
          {
            scale: 0.985,
            rotate: `${(-p.rot * 0.08).toFixed(2)}deg`,
            offset: 0.56,
            easing: "cubic-bezier(0.2, 0.7, 0.3, 1)",
          },
          // …a usadí.
          { scale: sc, rotate: rt, opacity: o },
        ],
        { ...base, duration: 400 }
      )
  }
}

/** Odlepení (scroll zpět): krátce se zvedne a zmizí. */
function peel(p: Piece, done: () => void) {
  const lift = p.kind === "slap" || p.kind === "tape" || p.kind === "wall"
  const a = p.el.animate(
    [
      {},
      lift
        ? { opacity: 0, scale: p.kind === "wall" ? "1 0.6" : 1.05, rotate: `${(p.rot * 0.4).toFixed(2)}deg` }
        : { opacity: 0 },
    ],
    { duration: 160, easing: "ease-in", fill: "forwards" }
  )
  a.onfinish = () => {
    done()
    a.cancel()
  }
  return a
}

/** Otřes zdi po dopadu. */
function jolt(panel: HTMLElement, delay: number, rate: number) {
  const a = panel.animate(
    [
      { translate: "0 0" },
      { translate: "0.9px 2.6px" },
      { translate: "-0.6px -1.5px" },
      { translate: "0.3px 0.7px" },
      { translate: "0 0" },
    ],
    { duration: 280, delay, easing: "ease-out" }
  )
  a.playbackRate = rate
}

/** Strana kusu pro zvuk (−1 vlevo … 1 vpravo). */
function side(el: HTMLElement) {
  const r = el.getBoundingClientRect()
  return ((r.left + r.width / 2) / document.documentElement.clientWidth) * 2 - 1
}

/** Zvuk kusu ve chvíli dopadu (ms od začátku kroku). */
function soundOf(p: Piece, rate: number): [number, () => void] | null {
  switch (p.kind) {
    case "slap":
      return [p.delay + 220, () => sfx.slap(0.8, side(p.el))]
    case "wall":
      return [p.delay + 300, () => sfx.slap(1.3, side(p.el))]
    case "tape":
      return [p.delay + 60, () => sfx.tape("lay", side(p.el))]
    case "write":
      return [p.delay, () => sfx.write(writeMs(p.el) / rate)]
    case "pop":
      return [p.delay + 120, () => sfx.hop(0.4, side(p.el))]
    default:
      return null
  }
}

/** Konec kroku: kdy doběhne poslední kus (ms). */
const stepEnd = (pieces: Piece[]) =>
  pieces.reduce((m, p) => {
    const d = p.kind === "write" ? writeMs(p.el) : 400
    return Math.max(m, p.delay + d)
  }, 0)

export function useProofBeats(refs: Refs, enabled: boolean) {
  const chapter = useChapter()
  const stage = useHomeStage()
  const vh = stage?.vh ?? 0
  const setTrack = chapter?.setTrack
  const on = enabled && !!stage?.pin && vh > 0

  /* Délka taktů: Chapter z ní udělá úsek, kdy sekce stojí (×1,5). */
  useEffect(() => {
    if (!setTrack) return
    setTrack(on ? (vh * BEATS_VH) / 1.5 : 0)
    return () => setTrack(0)
  }, [setTrack, on, vh])

  const track = chapter?.track
  const trackOn = !!chapter?.trackOn

  useEffect(() => {
    const panel = refs.panel.current
    if (!on || !trackOn || !track || !panel) return

    const all = (sel: string) => Array.from(panel.querySelectorAll<HTMLElement>(sel))
    const pick = (name: string) => all(`[data-beat="${name}"]`)
    const slaps = (els: HTMLElement[], rot: number, delay = 0): Piece[] =>
      els.map((el) => ({ el, kind: "slap", rot, delay }))
    const piece = (el: Element | null | undefined, kind: Kind, delay = 0): Piece[] =>
      el ? [{ el: el as HTMLElement, kind, rot: 0, delay }] : []
    /** Texty k napsání uvnitř `root`, po sobě od `from` ms; tečky (`pop`) až po textu před nimi. */
    const writes = (root: Element | null | undefined, from: number): Piece[] => {
      if (!root) return []
      let t = from
      return Array.from(root.querySelectorAll<HTMLElement>("[data-write]")).map((el) => {
        const kind: Kind = el.dataset.write === "pop" ? "pop" : el.dataset.write === "sweep" ? "sweep" : "write"
        const p: Piece = { el, kind, rot: 0, delay: t }
        t += kind === "write" ? writeMs(el) * 0.92 : kind === "sweep" ? 300 : 120
        return p
      })
    }

    const tag = (el: HTMLElement | null, name: string) => {
      if (el) el.dataset.beat = name
      return el
    }
    const walls = refs.wrow.current ? (Array.from(refs.wrow.current.children) as HTMLElement[]) : []
    walls.forEach((w) => {
      w.dataset.beat = "wall"
      w.style.transformOrigin = "50% 100%"
    })
    const reviews = tag(refs.reviews.current, "reviews")
    const fly = tag(refs.fly.current, "fly")
    const loop = panel.querySelector<HTMLElement>("svg[class*='loop']")
    if (loop) loop.dataset.beat = "loop"
    const tagged = [reviews, fly, loop].filter(Boolean) as HTMLElement[]
    const head = refs.head.current
    const press = refs.press.current

    const sheets = pick("sheet")
    const raw: Omit<Step, "gap">[] = [
      { at: 0.06, pieces: slaps(pick("yellow"), 7) },
      {
        at: 0.14,
        pieces: [
          ...slaps(sheets, -5),
          ...pick("tape").map((el, i): Piece => ({ el, kind: "tape", rot: 0, delay: 260 + i * 90 })),
          ...writes(press, 560),
        ],
      },
      // Pořadí jako čte oko: střed (Psali o nás) → recenze → nahoru a dolů
      // na čísla (nadpis, lístky, zdi).
      { at: 0.25, pieces: [...piece(reviews, "slap"), ...writes(reviews, 420)].map((p) => (p.kind === "slap" ? { ...p, rot: 6 } : p)) },
      { at: 0.35, group: head, pieces: writes(head, 0) },
      {
        at: 0.43,
        pieces: [
          ...slaps(pick("note"), 10),
          ...pick("note-tape").map((el): Piece => ({ el, kind: "tape", rot: 0, delay: 250 })),
        ],
      },
      {
        at: 0.5,
        pieces: [
          ...walls.map((el, i): Piece => ({ el, kind: "wall", rot: 0, delay: i * 85 })),
          ...piece(fly, "fade", 420),
          ...piece(loop, "fade", walls.length * 85 + 200),
        ],
      },
    ]
    // Další krok nejdřív, až tenhle skoro doběhne (pozadí a psaní déle, plácnutí krátce).
    const steps: Step[] = raw.map((st) => ({ ...st, gap: Math.max(240, stepEnd(st.pieces) * 0.8) }))

    panel.dataset.beats = ""
    let shown = 0
    let target = 0
    let timer = 0
    /** Kdy má časovač zavolat `pump` — při zrychlení se zbytek zkrátí. */
    let due = 0
    const arm = (ms: number) => {
      window.clearTimeout(timer)
      due = performance.now() + ms
      timer = window.setTimeout(pump, ms)
    }
    /** Rychlost podle průchodu: jen roste, vynuluje ji návrat nad sekci. */
    let pass = 1
    let rate = 1
    const rateNow = () => Math.max(pass, Math.min(QUEUE_MAX, 1 + QUEUE_RUSH * Math.max(0, target - shown - 1)))
    // Jen vlastní animace kusu (getAnimations by vrátil i CSS animace sekce).
    const running = new Map<HTMLElement, Animation>()
    const keep = (el: HTMLElement, a: Animation) => {
      running.get(el)?.cancel()
      running.set(el, a)
    }

    // Zvuky dopadů (jen se zapnutým zvukem); při odlepení / odchodu se zruší.
    const sounds = new Set<number>()
    const hush = () => {
      sounds.forEach((t) => window.clearTimeout(t))
      sounds.clear()
    }
    const show = (i: number) => {
      const step = steps[i]
      rate = rateNow()
      if (step.group) step.group.dataset.on = ""
      if (sfx.on)
        step.pieces.forEach((p) => {
          const snd = soundOf(p, rate)
          if (!snd) return
          const t = window.setTimeout(() => {
            sounds.delete(t)
            snd[1]()
          }, snd[0] / rate)
          sounds.add(t)
        })
      step.pieces.forEach((p) => {
        running.get(p.el)?.cancel()
        p.el.dataset.on = ""
        const a = play(p)
        a.playbackRate = rate
        keep(p.el, a)
      })
      // dopad = ~56 % plácnutí (zdi: první zeď)
      const hit = step.pieces.find((p) => p.kind === "slap" || p.kind === "wall")
      if (hit) jolt(panel, hit.delay + (hit.kind === "wall" ? 300 : 220), rate)
    }
    const hide = (i: number) => {
      const step = steps[i]
      hush()
      if (sfx.on && step.pieces.some((p) => p.kind !== "fade")) sfx.tape("rip")
      if (step.group) delete step.group.dataset.on
      step.pieces.forEach((p) => {
        running.get(p.el)?.cancel()
        keep(p.el, peel(p, () => delete p.el.dataset.on))
      })
    }

    const pump = () => {
      timer = 0
      if (shown < target) {
        const t = pastedFor(panel)
        if (t < PASTE_LEAD) {
          // tahy štětcem můžou zrychlit, proto se ptá častěji
          arm(t < 0 ? 120 : Math.min(80, PASTE_LEAD - t))
          return
        }
        show(shown)
        arm(steps[shown++].gap / rate)
        return
      }
      if (shown > target) hide(--shown)
      if (shown !== target) arm(GAP_OFF)
    }
    /** Co běží a čeká, zrychlí na současnou rychlost (nikdy nezpomalí). */
    const hurry = () => {
      const next = rateNow()
      if (next <= rate || shown >= target + 1) return
      if (timer) arm(Math.max(0, due - performance.now()) * (rate / next))
      rate = next
      running.forEach((a) => {
        if (a.playState === "running" && a.playbackRate < next) a.updatePlaybackRate(next)
      })
    }
    const sync = (v: number) => {
      target = steps.filter((st) => v >= st.at).length
      pass = target ? Math.max(pass, rushOf(v)) : 1
      hurry()
      // Zpět se odlepuje hned (nečeká na dobíhající krok).
      if (target < shown && timer) {
        window.clearTimeout(timer)
        timer = 0
      }
      if (!timer) pump()
    }

    sync(track.get())
    const off = track.on("change", sync)
    return () => {
      off()
      window.clearTimeout(timer)
      hush()
      running.forEach((a) => a.cancel())
      delete panel.dataset.beats
      steps.forEach((st) => {
        if (st.group) delete st.group.dataset.on
        st.pieces.forEach((p) => delete p.el.dataset.on)
      })
      walls.forEach((w) => {
        delete w.dataset.beat
        w.style.transformOrigin = ""
      })
      tagged.forEach((el) => delete el.dataset.beat)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, trackOn, track])
}
