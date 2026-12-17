"use client"

import { motion, useSpring, useTransform } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { usePathname } from "next/navigation"
import { useEffect, useState } from "react"

import StreetScene from "@modules/street-scene"

import s from "./SiteBackdrop.module.scss"
import { SPRING } from "./tokens"

/**
 * Jedno pozadí webu — pouliční scéna (StreetScene) ve třech silách:
 *
 *   stage   úvodní stránka mezi kapitolami (HomeStage), plná síla, kamera jede
 *   banner  nahoře každé další stránky: scéna jako hlavička, se scrollem ustoupí…
 *   paper   …do „papíru": zbude ~5 % čar pod obsahem, nic se samo nehýbe
 *
 * Tady je banner → paper. Stránky s vlastní scénou (produkt, košík, pokladna,
 * účet), úvodní stránka, obchod a výpis aktualit (vlastní pozadí) ji nedostanou.
 * Síla jede na pružině (SPRING.drift) — pozadí doznívá, nikdy necuká.
 */

/** Cesty s vlastním pozadím (bez kódu země). */
const OWN = [/^\/?$/, /^\/products\//, /^\/cart/, /^\/checkout/, /^\/express-checkout/, /^\/account/, /^\/store/, /^\/categories\//, /^\/collections\//, /^\/aktuality\/?$/]

/** Banner nahoře; „papír" = PAPER × banner. */
const BANNER = { light: 0.26, dark: 0.28 }
const PAPER = 0.2

export default function SiteBackdrop() {
  const pathname = usePathname() || "/"
  const path = pathname.replace(/^\/[a-z]{2}(?=\/|$)/, "") || "/"
  const own = OWN.some((re) => re.test(path))

  /* Výška okna z clientHeight (ne innerHeight — lišta Safari). */
  const [vh, setVh] = useState(900)
  useEffect(() => {
    const sync = () => setVh(document.documentElement.clientHeight || 900)
    sync()
    window.addEventListener("resize", sync)
    return () => window.removeEventListener("resize", sync)
  }, [])

  const scrollY = usePageScrollY()
  const level = useSpring(useTransform(scrollY, [0, vh * 0.9], [1, PAPER], { clamp: true }), SPRING.drift)

  if (own) return null
  return (
    <motion.div className={s.wrap} style={{ opacity: level }} aria-hidden="true">
      {/* Podklad pod obsahem: efekty řídce (life 0,25), mezi nimi scéna nekreslí nic. */}
      <StreetScene opacity={BANNER} life={0.25} yellowDim={0.7} />
    </motion.div>
  )
}
