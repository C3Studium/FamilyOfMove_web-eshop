"use client"

/*
 * Závoj mezi stránkami — engine pro APP ROUTER.
 *
 * Port `PageVeil` z `@c3studium/valecms/motion` (veil.jsx). Knihovní engine
 * stojí na `next/router` (Pages Router): `router.push()` tam vrací slib, který
 * se splní, až je nová stránka v Reactu, a `router.events` hlásí konec cesty.
 * App Router nemá ani jedno — `useRouter` z `next/router` tu dokonce spadne
 * („NextRouter was not mounted"). Zbytek enginu je na routeru nezávislý, takže
 * se bere z knihovny beze změny: scéna, brána (`useGate`), okno (`MaskReveal`),
 * CSS držení (`veilCss`), atributy, tlumený pohyb, Lenis.
 *
 * Co je jinak — jen to, jak se pozná, že nová stránka DORAZILA:
 *
 *   1. `router.push` běží uvnitř `startTransition` z `useTransition`. React
 *      drží `isPending` na true, dokud navigace (stažení RSC payloadu a commit
 *      nové routy) neskončí — App Router sám navigaci provádí jako transition
 *      a ta naše se s ní provází.
 *   2. Navíc se musí změnit `usePathname()` z výchozí adresy. Dvě nezávislé
 *      podmínky: kdyby jedna z nich doběhla dřív (přesměrování, middleware
 *      přidá `/cz`), druhá ji podrží.
 *   3. Pak se čeká, až stránka nebude jen KOSTRA: routa s `loading.tsx` se
 *      commitne hned s kostrou (Suspense fallback) a teprve potom dotéká obsah.
 *      Kostry v tomhle obchodě nesou `aria-busy="true"` (modules/skeletons,
 *      loading.tsx); čeká se, dokud v `main` nějaká je — nejdéle `settle` ms,
 *      pak se otevře tak jako tak (kostra je pořád platná stránka).
 *   4. Dva snímky navíc, aby byla nová stránka i NAMALOVANÁ, než se nad ní
 *      otevře okno (totéž dělá knihovna po splnění `push`).
 *
 * Pojistky (jako v knihovně): nedorazí-li stránka do `giveUp` ms, načte ji
 * prohlížeč sám (`location.assign`) — závoj nesmí zůstat viset přes celou
 * obrazovku. Během běhu se další kliky polykají.
 *
 * Co se nezachytí: `target="_blank"`, modifikátor (ctrl/cmd/shift/alt), jiné
 * než levé tlačítko, `download`, odkaz ven, stejná cesta (jen jiný dotaz nebo
 * kotva — filtry, stránkování, kroky pokladny), `data-no-veil` na odkazu nebo
 * předkovi, událost, kterou už někdo zpracoval, cokoli během preloaderu
 * a na editační ploše Studia. Krok zpět/vpřed (popstate) jde bez závoje —
 * odchod se tam animovat nedá, prohlížeč už adresu změnil.
 *
 * Proč zachycení v capture fázi na `document`: `next/link` se navigace vzdá,
 * když najde `event.defaultPrevented` — a capture na dokumentu běží dřív než
 * posluchače Reactu na kořeni aplikace. `<Link>` tedy zůstává `<Link>`
 * (prefetch, přístupnost), jen navigaci po zakrytí provede závoj.
 *
 * Posun nahoru dělá `ScrollResetOnRoute` (lib/helpers) při změně cesty — tedy
 * pod zakrytou stránkou. Proto tu `resetScroll` není.
 */

import { usePathname, useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState, useTransition } from "react"
import type { ComponentType } from "react"

import {
  MaskReveal,
  PRELOAD_ATTR,
  REVEAL_ATTR,
  VEIL_ATTR,
  VEIL_EVENT,
  findLenis,
  measureWindow,
  prefersReducedMotion,
  useGate,
  veilCss,
} from "@c3studium/valecms/motion"
import type {
  RevealOptions,
  VeilPhase,
  VeilSceneProps,
  WindowRect,
} from "@c3studium/valecms/motion"

/*
 * Přechod z kódu (tlačítko, které není odkaz):
 *   if (!navigateWithVeil("/cz/store")) router.push("/cz/store")
 * Stejná událost jako v knihovně, takže knihovní `navigateWithVeil` funguje
 * i s tímhle enginem.
 */
export { navigateWithVeil } from "@c3studium/valecms/motion"

type Phase = "idle" | VeilPhase

type Job = {
  href: string
  path: string
  name: string | null
  /** Cesta, ze které se odcházelo — změna od ní je jedna ze dvou podmínek příchodu. */
  from: string
}

export type AppPageVeilProps = {
  scene: ComponentType<VeilSceneProps>
  /** ms — stará stránka ven, scéna nahoru. */
  cover?: number
  /** ms — nejkratší držení scény; konec chce i příchod stránky. */
  walk?: number
  /** ms — scéna brzdí a vybírá okno. */
  final?: number
  /** ms — nejdéle čekání na obsah místo kostry (`aria-busy`). */
  settle?: number
  /** ms — pak tvrdá navigace. */
  giveUp?: number
  reveal?: RevealOptions
  reduced?: { cover?: number; walk?: number; final?: number; reveal?: { duration?: number } }
  target?: string
  nameFor?: ((path: string) => string | null | undefined) | null
  shouldIntercept?: ((anchor: HTMLAnchorElement, event: MouseEvent) => boolean) | null
  onBegin?: ((href: string) => void) | null
  onFinish?: (() => void) | null
  className?: string
  zIndex?: number
}

const QUIET = { cover: 250, walk: 300, final: 150 }

/** Kostra stránky (Suspense fallback z loading.tsx) — dokud je vidět, obsah ještě teče. */
const SKELETON = '[aria-busy="true"]'

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path)

/*
 * Editační plocha Studia (knihovna: `isEditSurfaceFrame` v preview/frame.js).
 * Ptá se rodiče rámu: `/studio/preview` je náhled jako pro návštěvníka (závoj
 * ano), ostatní `/studio/*` rámy jsou pracovní plocha (závoj ne). Rám z cizího
 * původu hodí výjimku — pak to Studio není.
 */
const inStudioWorkbench = () => {
  try {
    if (window.self === window.top) return false
    const parent = window.parent.location.pathname
    return parent.startsWith("/studio") && !parent.startsWith("/studio/preview")
  } catch {
    return false
  }
}

export default function AppPageVeil({
  scene: Scene,
  cover = 550,
  walk = 1100,
  final = 400,
  settle = 4000,
  giveUp = 10000,
  reveal = {},
  reduced = {},
  target = "main",
  nameFor = null,
  shouldIntercept = null,
  onBegin = null,
  onFinish = null,
  className = "",
  zIndex = 1200,
}: AppPageVeilProps) {
  const router = useRouter()
  const pathname = usePathname() || "/"
  const [isPending, startTransition] = useTransition()
  const { setGate } = useGate()

  const [phase, setPhase] = useState<Phase>("idle")
  const [job, setJob] = useState<Job | null>(null)
  const [pushed, setPushed] = useState(false)
  const [walked, setWalked] = useState(false)
  const [arrived, setArrived] = useState(false)
  const [maskRect, setMaskRect] = useState<WindowRect | null>(null)
  const [isReduced, setReduced] = useState(false)

  const phaseRef = useRef<Phase>("idle")
  phaseRef.current = phase
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname
  const windowEl = useRef<Element | null>(null)
  const registerWindow = useCallback((el: Element | null) => {
    windowEl.current = el
  }, [])

  const times = isReduced
    ? {
        cover: reduced.cover ?? QUIET.cover,
        walk: reduced.walk ?? QUIET.walk,
        final: reduced.final ?? QUIET.final,
      }
    : { cover, walk, final }

  const begin = useCallback(
    (href: string) => {
      const path = href.split("#")[0].split("?")[0]
      let name: string | null = null
      if (nameFor) {
        try {
          name = nameFor(path) ?? null
        } catch {
          name = null
        }
      }
      setReduced(prefersReducedMotion())
      // RSC payload cíle stahovat hned, ne až po zatmění.
      try {
        router.prefetch(href)
      } catch {
        /* prefetch je jen zrychlení */
      }
      setPushed(false)
      setWalked(false)
      setArrived(false)
      setMaskRect(null)
      findLenis()?.stop()
      // Stará stránka odjíždí kolem toho, na co se návštěvník dívá.
      const page = document.querySelector<HTMLElement>(target)
      if (page) page.style.transformOrigin = `50% ${window.scrollY + window.innerHeight / 2}px`
      document.documentElement.setAttribute(VEIL_ATTR, "1")
      setGate("hold")
      setJob({ href, path, name, from: trimSlash(pathnameRef.current) })
      setPhase("cover")
      onBegin?.(href)
    },
    [router, nameFor, target, setGate, onBegin]
  )

  // Zachycení kliknutí a navigace z kódu.
  useEffect(() => {
    const accepts = (href: string | null | undefined): href is string => {
      if (!href || !href.startsWith("/") || href.startsWith("//")) return false
      const path = href.split("#")[0].split("?")[0]
      if (trimSlash(path) === trimSlash(window.location.pathname)) return false
      const html = document.documentElement
      if (html.hasAttribute(PRELOAD_ATTR)) return false
      if (html.hasAttribute("data-valecms-studio")) return false
      if (window.location.pathname.startsWith("/studio")) return false
      if (inStudioWorkbench()) return false
      return true
    }

    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return
      const origin = event.target as Element | null
      const a = origin?.closest?.("a[href]") as HTMLAnchorElement | null
      if (!a) return
      if ((a.target && a.target !== "_self") || a.hasAttribute("download")) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      if (a.closest("[data-no-veil]")) return
      const href = a.getAttribute("href")
      if (!accepts(href)) return
      if (shouldIntercept && shouldIntercept(a, event) === false) return
      event.preventDefault()
      // Během běhu se další klik polyká — dvě navigace naráz by se přepraly.
      if (phaseRef.current !== "idle") return
      begin(href)
    }

    const onRequest = (event: Event) => {
      const href = (event as CustomEvent<{ href?: string }>).detail?.href
      if (phaseRef.current !== "idle" || !accepts(href)) return
      event.preventDefault()
      begin(href)
    }

    document.addEventListener("click", onClick, true)
    document.addEventListener(VEIL_EVENT, onRequest)
    return () => {
      document.removeEventListener("click", onClick, true)
      document.removeEventListener(VEIL_EVENT, onRequest)
    }
  }, [begin, shouldIntercept])

  // Hodiny: cover → (push) → walk → final → reveal.
  useEffect(() => {
    if (phase === "cover" && job) {
      const timer = setTimeout(() => {
        setPushed(true)
        startTransition(() => {
          router.push(job.href)
        })
        setPhase("walk")
      }, times.cover)
      return () => clearTimeout(timer)
    }
    if (phase === "walk" && job && walked && arrived) {
      setGate("ground")
      setPhase("final")
      return undefined
    }
    if (phase === "final") {
      const timer = setTimeout(() => {
        setMaskRect(measureWindow(windowEl.current))
        setPhase("reveal")
      }, times.final)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [phase, job, walked, arrived, router, setGate, times.cover, times.final])

  // Délka „walk" a pojistka tvrdé navigace — ve vlastním efektu, aby příchod
  // stránky nerestartoval časovač.
  useEffect(() => {
    if (phase !== "walk" || !job) return undefined
    const timer = setTimeout(() => setWalked(true), times.walk)
    const bail = setTimeout(() => window.location.assign(job.href), giveUp)
    return () => {
      clearTimeout(timer)
      clearTimeout(bail)
    }
  }, [phase, job, times.walk, giveUp])

  // Příchod: transition doběhla A cesta se změnila → počkat na obsah místo
  // kostry → dva snímky → `arrived`.
  const committed = pushed && !isPending && job !== null && trimSlash(pathname) !== job.from
  useEffect(() => {
    if (phase !== "walk" || !committed || arrived) return undefined
    let cancelled = false
    let raf = 0
    const started = performance.now()
    const settled = () => {
      if (cancelled) return
      const page = document.querySelector(target)
      const skeleton = page?.querySelector(SKELETON)
      if (skeleton && performance.now() - started < settle) {
        raf = requestAnimationFrame(settled)
        return
      }
      raf = requestAnimationFrame(() => {
        raf = requestAnimationFrame(() => {
          if (!cancelled) setArrived(true)
        })
      })
    }
    settled()
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
    }
  }, [phase, committed, arrived, target, settle])

  // Odmontování uprostřed běhu (nemělo by nastat — žije v kořenovém layoutu)
  // nesmí nechat stránku schovanou.
  useEffect(
    () => () => {
      document.documentElement.removeAttribute(VEIL_ATTR)
      document.documentElement.removeAttribute(REVEAL_ATTR)
    },
    []
  )

  const finish = () => {
    const html = document.documentElement
    html.removeAttribute(VEIL_ATTR)
    html.removeAttribute(REVEAL_ATTR)
    setPhase("idle")
    setJob(null)
    setPushed(false)
    setTimeout(() => findLenis()?.start(), 350)
    onFinish?.()
  }

  const revealProps: RevealOptions = isReduced
    ? { ...reveal, duration: reduced.reveal?.duration ?? 0 }
    : reveal

  return (
    <>
      <style data-valecms-motion="veil" dangerouslySetInnerHTML={{ __html: veilCss(target) }} />
      {phase !== "idle" && job ? (
        <div
          className={className}
          data-valecms-veil={phase}
          style={{ position: "fixed", inset: 0, zIndex }}
          aria-hidden="true"
        >
          <Scene
            phase={phase}
            href={job.href}
            path={job.path}
            name={job.name}
            registerWindow={registerWindow}
            reduced={isReduced}
          />
          {phase === "reveal" && maskRect ? (
            <MaskReveal
              rect={maskRect}
              target={target}
              {...revealProps}
              onGo={() => setGate("go")}
              onDone={finish}
            />
          ) : null}
        </div>
      ) : null}
    </>
  )
}
