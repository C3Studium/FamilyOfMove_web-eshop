"use client"

import { editable } from "@c3studium/valecms/edit"
import { cancelFrame, frame } from "framer-motion"
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react"

import { subscribeToNewsletter } from "@lib/data/newsletter"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { openCookiePreferences } from "@lib/util/cookie-consent"
import { SHOP_COUNTRY } from "@lib/util/shop-path"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { formatPdfSize } from "@modules/layout/Footer/legal-downloads"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { sfx } from "@/motion/sound/engine"
import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"

import PaymentLogos from "@modules/common/components/payment-logos"

import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { FOOTER } from "./copy"

import f from "./footer.module.scss"

type Label = keyof typeof FOOTER

const ESHOP = [
  { label: "eshop.mikiny", to: "/store?k=mikiny" },
  { label: "eshop.tricka", to: "/store?k=tricka" },
  { label: "eshop.doplnky", to: "/store?k=doplnky" },
  { label: "eshop.vse", to: "/store" },
] as const

const POMOC = [
  { label: "pomoc.doprava", to: "/doprava-a-platba" },
  { label: "pomoc.vraceni", to: "/odstoupeni-od-smlouvy" },
  { label: "pomoc.reklamace", to: "/reklamacni-rad" },
  { label: "pomoc.faq", to: "/dotazy" },
  { label: "pomoc.kontakt", to: "/podpora" },
] as const

const FOM = [
  { label: "fom.tabory", to: "#aktivita-tabory" },
  { label: "fom.krouzky", to: "#aktivita-krouzky" },
  { label: "fom.o-nas", to: "/#tym" },
  { label: "fom.aktuality", to: "/aktuality" },
] as const

const LEGAL = [
  { label: "pravni.podminky", to: "/smluvni-podminky" },
  { label: "pravni.gdpr", to: "/ochrana-osobnich-udaju" },
  { label: "pravni.cookies", to: "/cookies" },
] as const

const SOCIALS_FALLBACK = [
  { label: "Instagram", url: "https://www.instagram.com/" },
  { label: "Facebook", url: "https://www.facebook.com/" },
  { label: "YouTube", url: "https://www.youtube.com/" },
]

const year = new Date().getFullYear()

/** Odhalovaná patička (stojí pod stránkou, stránka z ní odjede) — jen desktop / tablet na šířku. */
const REVEAL_Q = "(min-width: 900px) and (orientation: landscape) and (min-height: 521px)"

/**
 * Obří nápis je vždy „FAMILY OF MOVE". Za ním přes celou patičku tenký obrys
 * dalšího slova rodiny pohybu — ten se při každém glitchi „MOVE" vymění.
 */
const ECHO = ["FLOW", "JUMP", "CLIMB", "VAULT", "BALANCE", "LANDING", "RUN", "FLIP"]

/**
 * Patička na konci každé stránky (prototyp `footer.foot`, e-shop a články):
 * tmavý pás s natrženou horní hranou, obrys „FAMILY OF MOVE" v pozadí.
 * Vlevo jméno se sloganem, popis a sítě; tři sloupce odkazů; lístek
 * s newsletterem. Dole © a právní odkazy, „Nastavení cookies", údaje
 * prodávající a PDF ke stažení (povinné pro e-shop — proto zůstávají).
 */
export default function Footer() {
  useEditRerender()
  const { data } = useChrome()
  const block = data.blocks.footer
  const t = (label: Label) => itemText(block, label, FOOTER[label])
  const legal = data.downloads?.legal ?? []
  const files = data.downloads?.files ?? []
  const merchant = data.merchant
  const identity = [
    merchant.name,
    merchant.registrationNumber ? `IČO ${merchant.registrationNumber}` : "",
    merchant.address,
  ].filter(Boolean)

  const socialsBlock = data.blocks.socials
  const socialRows = (socialsBlock?.items ?? []).filter((row) => row.label?.trim() && row.value?.trim())

  /* ── odhalení: obal má výšku patičky a ořez, patička uvnitř stojí přilepená
        ke spodku okna — stránka nad ní odjede jako opona ── */
  const footRef = useRef<HTMLElement>(null)
  const [reveal, setReveal] = useState(false)
  const [fh, setFh] = useState(0)
  const [near, setNear] = useState(false)
  const [sceneOn, setSceneOn] = useState(false)
  useEffect(() => {
    if (near) setSceneOn(true)
  }, [near])
  /** Patička je vidět (z velké části): lišta dotazů odjede dolů, jméno vyskočí. */
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const foot = footRef.current
    if (!foot) return
    const root = document.documentElement
    const io = new IntersectionObserver(([e]) => {
      const on = !!e?.isIntersecting
      setShown(on)
      if (on) root.dataset.footIn = ""
      else delete root.dataset.footIn
    }, { threshold: 0.18 })
    io.observe(foot.parentElement?.parentElement ?? foot)
    return () => {
      io.disconnect()
      delete root.dataset.footIn
    }
  }, [])
  useEffect(() => {
    const foot = footRef.current
    if (!foot) return
    const mq = window.matchMedia(REVEAL_Q)
    const sync = () => {
      const h = foot.offsetHeight
      setFh(h)
      // Vyšší patička než okno by se odhalit nedala celá — pak obyčejně v toku.
      setReveal(mq.matches && h > 0 && h <= document.documentElement.clientHeight)
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(foot)
    mq.addEventListener("change", sync)
    window.addEventListener("resize", sync)
    // Glitch slova v patičce běží, jen když je patička blízko (šetří stroj).
    const io = new IntersectionObserver(([e]) => setNear(!!e?.isIntersecting), { rootMargin: "200px 0px" })
    io.observe(foot.parentElement?.parentElement ?? foot)
    return () => {
      ro.disconnect()
      io.disconnect()
      mq.removeEventListener("change", sync)
      window.removeEventListener("resize", sync)
    }
  }, [])

  return (
    <div className={f.reveal} data-reveal={reveal || undefined} style={{ "--fh": `${fh}px` } as CSSProperties}>
      <div className={f.slide}>
    <footer ref={footRef} className={f.foot}>
      {/* Vlastní scéna přes celou patičku (100 % šířky i výšky). Podklad pod ní
          je plný, takže scéna stránky neprosvítá — pořád jen jedna scéna
          (klient 4. 12. 2026: „proč jsou v patičce dvě scény?"). Spustí se,
          až se patička přiblíží, a pak už zůstane. */}
      <i className={f.dim} aria-hidden="true" />
      {sceneOn && (
        <StreetScene
          className={f.scene}
          words={SCENE_WORDS.domov}
          opacity={{ light: 0.34, dark: 0.3 }}
          life={0.3}
          yellowDim={0.55}
        />
      )}
      <div className={f.top}>
        <div className={f.lead}>
          <h2>
            Family of Move
            <em {...editableItem(block, "slogan")}>{t("slogan")}</em>
          </h2>
          <p {...editableItem(block, "popis")}>{t("popis")}</p>
          <div className={f.soc}>
            {socialRows.length
              ? socialRows.map((row) => (
                  <a
                    key={row.label}
                    href={row.value.trim()}
                    target="_blank"
                    rel="noopener noreferrer"
                    {...editable(socialsBlock, `items.${socialsBlock?.items.indexOf(row)}.value`)}
                  >
                    {row.label.trim()}
                  </a>
                ))
              : SOCIALS_FALLBACK.map((row) => (
                  <a key={row.label} href={row.url} target="_blank" rel="noopener noreferrer">
                    {row.label}
                  </a>
                ))}
          </div>
        </div>

        <Column title="skupina.eshop" links={ESHOP} t={t} block={block} />
        <Column title="skupina.pomoc" links={POMOC} t={t} block={block} />
        <Column title="skupina.fom" links={FOM} t={t} block={block} />

        <Newsletter t={t} block={block} />
      </div>

      {legal.length + files.length > 0 && (
        <div className={f.dl}>
          <small {...editableItem(block, "skupina.stazeni")}>{t("skupina.stazeni")}</small>
          {/* Soubory leží mimo web (R2, knihovna médií) — obyčejné `<a>`. */}
          {legal.map((download) => (
            <a key={download.slug} href={download.url} target="_blank" rel="noopener noreferrer">
              {download.label}
              <span>PDF · {formatPdfSize(download.bytes)}</span>
            </a>
          ))}
          {files.map((file, index) => (
            <a
              key={`${file.url}-${index}`}
              href={file.url}
              target="_blank"
              rel="noopener noreferrer"
              title={file.description || undefined}
            >
              {file.label}
              <span>
                {file.mime === "application/pdf" ? "PDF" : file.mime.startsWith("image/") ? "Obrázek" : "Soubor"}
                {file.bytes ? ` · ${formatPdfSize(file.bytes)}` : ""}
              </span>
            </a>
          ))}
        </div>
      )}

      {/* Obrys jména — v toku stránky nad spodním řádkem, takže nic nepřekryje.
          „MOVE" zůstává, glitchem se mění tenké slovo za ním. */}
      <FamilyWord on={near} shown={shown} />

      <div className={f.bot}>
        <span>
          © {year} <span {...editableItem(block, "copyright")}>{t("copyright")}</span>
        </span>
        <nav aria-label="Právní informace">
          {LEGAL.map((link) => (
            <ChromeLink key={link.label} to={link.to} {...editableItem(block, link.label)}>
              {t(link.label)}
            </ChromeLink>
          ))}
          <button type="button" onClick={() => openCookiePreferences()} {...editableItem(block, "pravni.nastaveni")}>
            {t("pravni.nastaveni")}
          </button>
        </nav>
      </div>
      {/* Údaje provozovatele a autor webu vlevo, loga plateb vpravo (jako patička Keramické zahrady). */}
      <div className={f.fine}>
        <p className={f.identity}>
          {identity.length > 1 && <span>{identity.join(" · ")}</span>}
          <span>
            Web vytvořil{" "}
            <a href="https://matejforejt.com" target="_blank" rel="noopener">
              Matěj Forejt
            </a>
          </span>
        </p>
        <PaymentLogos className={f.pay} tone="dark" />
      </div>
    </footer>
      </div>
    </div>
  )
}

/** „FAMILY OF MOVE" s glitchem na „MOVE"; za ním tenký obrys FLOW → JUMP → … (jen když je patička vidět). */
function FamilyWord({ on, shown }: { on: boolean; shown: boolean }) {
  const reduced = useSiteReducedMotion()
  const [i, setI] = useState(0)
  const [glitch, setGlitch] = useState(false)
  useEffect(() => {
    if (!on || reduced) return
    let swap = 0
    let end = 0
    const tick = window.setInterval(() => {
      if (document.hidden) return
      setGlitch(true)
      sfx.glitch("dust")
      swap = window.setTimeout(() => setI((n) => (n + 1) % ECHO.length), 160)
      end = window.setTimeout(() => setGlitch(false), 420)
    }, 4800) // dřív 2,6 s — rušilo čtení odkazů
    return () => {
      window.clearInterval(tick)
      window.clearTimeout(swap)
      window.clearTimeout(end)
    }
  }, [on, reduced])
  /* Umělá hloubka: nápis se nakloní za myší (--fx/--fy −1…1), „MOVE" stojí
     blíž než „FAMILY OF", stín pod písmeny (vytažení) jde proti směru. */
  const bigRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = bigRef.current
    if (!el || !shown || reduced || !matchMedia("(pointer: fine)").matches) return
    // snímek framer-motion: čtení (rozměr) a zápis (proměnné) v jeho fázích,
    // jednou za snímek, bez vlastního requestAnimationFrame
    let queued = false
    let mx = 0
    let my = 0
    let fx = 0
    let fy = 0
    const measure = () => {
      const r = el.getBoundingClientRect()
      fx = Math.max(-1, Math.min(1, ((mx - r.left) / Math.max(1, r.width)) * 2 - 1))
      fy = Math.max(-1, Math.min(1, ((my - r.top) / Math.max(1, r.height)) * 2 - 1))
    }
    const paint = () => {
      queued = false
      el.style.setProperty("--fx", fx.toFixed(3))
      el.style.setProperty("--fy", fy.toFixed(3))
    }
    const onMove = (e: PointerEvent) => {
      mx = e.clientX
      my = e.clientY
      if (queued) return
      queued = true
      frame.read(measure)
      frame.render(paint)
    }
    window.addEventListener("pointermove", onMove, { passive: true })
    return () => {
      cancelFrame(measure)
      cancelFrame(paint)
      window.removeEventListener("pointermove", onMove)
      el.style.removeProperty("--fx")
      el.style.removeProperty("--fy")
    }
  }, [shown, reduced])
  const echo = ECHO[i]
  const line = `${echo} `.repeat(6)
  return (
    <>
      {/* Druhotný text jako v okně „O nás" (TeamModal .bigname): tři řady
          slova přes celou patičku, jen tenký obrys, každá pomalu pluje jinou
          rychlostí. Glitch „MOVE" slovo vymění — key: řady naskočí znovu. */}
      <div className={f.echoes} data-in={shown || undefined} data-on={on || undefined} aria-hidden="true">
        {ECHO_ROWS.map(([dl, dx, sp, ox]) => (
          <div key={`${echo}${dl}`} style={{ "--dl": dl, "--ox": ox } as CSSProperties}>
            <span style={{ "--dx": dx, "--sp": sp } as CSSProperties}>{line}</span>
          </div>
        ))}
      </div>
      <div ref={bigRef} className={f.big} data-in={shown || undefined} aria-hidden="true">
        <span>FAMILY OF </span>
        <span className={f.word} data-text="MOVE" data-g={glitch || undefined}>
          MOVE
        </span>
      </div>
    </>
  )
}

/** Řady druhotného slova: zpoždění, rozsah plutí, rychlost, posun řady. */
const ECHO_ROWS = [
  [".1s", "4%", "7s", "-12%"],
  [".22s", "7%", "5.2s", "-34%"],
  [".34s", "2.5%", "9s", "-21%"],
] as const

type Block = ReturnType<typeof useChrome>["data"]["blocks"]["footer"]

function Column({
  title,
  links,
  t,
  block,
}: {
  title: Label
  links: readonly { label: Label; to: string }[]
  t: (label: Label) => string
  block: Block
}) {
  return (
    <nav className={f.col} aria-label={t(title)}>
      <h4 {...editableItem(block, title)}>{t(title)}</h4>
      <ul>
        {links.map((link) => (
          <li key={link.label}>
            <ChromeLink to={link.to} {...editableItem(block, link.label)}>
              {t(link.label)}
            </ChromeLink>
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** Lístek s newsletterem — přihlášení přes `/store/newsletter` (backend odpoví vždy stejně). */
function Newsletter({ t, block }: { t: (label: Label) => string; block: Block }) {
  const [email, setEmail] = useState("")
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">("idle")

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = email.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setState("error")
      return
    }
    setState("sending")
    const result = await subscribeToNewsletter({ email: value, countryCode: SHOP_COUNTRY })
    setState(result.ok ? "done" : "error")
  }

  return (
    <div className={f.nl}>
      <h4 {...editableItem(block, "newsletter.stitek")}>{t("newsletter.stitek")}</h4>
      <p {...editableItem(block, "newsletter.nadpis")}>{t("newsletter.nadpis")}</p>
      {state === "done" ? (
        <p className={f.ok} role="status" {...editableItem(block, "newsletter.diky")}>
          {t("newsletter.diky")}
        </p>
      ) : (
        <form onSubmit={submit} noValidate>
          <label className={f.sr} htmlFor="fom-nl-mail">
            E-mail
          </label>
          <input
            id="fom-nl-mail"
            type="email"
            inputMode="email"
            autoComplete="email"
            placeholder="tvuj@email.cz"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value)
              if (state === "error") setState("idle")
            }}
            aria-invalid={state === "error" || undefined}
            required
          />
          <button type="submit" disabled={state === "sending"} {...editableItem(block, "newsletter.tlacitko")}>
            {t("newsletter.tlacitko")}
          </button>
        </form>
      )}
      {state === "error" && (
        <p className={f.err} role="alert">
          {t("newsletter.chyba")}
        </p>
      )}
      <small {...editableItem(block, "newsletter.pozn")}>{t("newsletter.pozn")}</small>
    </div>
  )
}
