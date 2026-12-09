/*
 * Ilustrace výrobků bez fotky — port `ICON` z prototypu 04-eshop (kšiltovka,
 * batoh, náramek, samolepky, poukaz) + znak FoM jako obecná záloha.
 * Barvy z palety FoM (`palette.generated`), ne natvrdo.
 */
import { alpha, palette } from "@/styles/palette.generated"
import type { CSSProperties } from "react"
import type { FomIcon } from "../catalogue"

const INK = palette.fomInk
const ACID = palette.fomAcid
const BALL = palette.fomBall
const PAPER = palette.fomPaper
const DEEP = palette.fomDarkCard
const SEAM = alpha("fomPaper", 0.18)

/** Znak FoM (symbol `#fom` z prototypu) jako vnořené SVG. */
function Mark({ x, y, size, color, stroke = 16 }: { x: number; y: number; size: number; color: string; stroke?: number }) {
  return (
    <svg x={x} y={y} width={size} height={size} viewBox="22 22 212 212" overflow="visible">
      <g fill="none" stroke={color} strokeWidth={stroke} strokeLinejoin="round" strokeLinecap="round">
        <path d="M34,128 L128,34 L128,128 L222,128 L128,222 Z" />
        <path d="M65.33,159.33 L93.53,131.13" />
        <path d="M96.67,190.67 L128,159.33 L159.33,190.67" />
      </g>
    </svg>
  )
}

const display = { fontFamily: "var(--fom-font-display)" } as const
const body = { fontFamily: "var(--fom-font-body)" } as const
const brush = { fontFamily: "var(--fom-font-brush)" } as const

/* Šířka (`--w`) a odsazení ode dna (`--b`) z prototypu. */
const FIT: Record<FomIcon, { w: string; b: string }> = {
  cap: { w: "70%", b: "20%" },
  bag: { w: "54%", b: "10%" },
  band: { w: "66%", b: "24%" },
  stick: { w: "66%", b: "14%" },
  voucher: { w: "76%", b: "22%" },
  mark: { w: "52%", b: "22%" },
}

export function ProductIcon({ icon, className }: { icon: FomIcon; className?: string }) {
  const style = { "--w": FIT[icon].w, "--b": FIT[icon].b } as CSSProperties
  const common = { className, style, "aria-hidden": true as const }

  switch (icon) {
    case "cap":
      return (
        <svg viewBox="0 0 200 130" {...common}>
          <path d="M30 92 C 28 40, 62 14, 100 14 C 138 14, 170 40, 168 92 Z" fill={INK} stroke={INK} strokeWidth="3" />
          <path d="M100 14 V 92 M60 24 C 70 50, 70 70, 66 92 M140 24 C 130 50, 130 70, 134 92" stroke={SEAM} strokeWidth="2" fill="none" />
          <path d="M24 92 H 176 C 186 92, 196 100, 194 108 C 160 118, 40 118, 6 108 C 4 100, 14 92, 24 92Z" fill={INK} stroke={INK} strokeWidth="3" />
          <circle cx="100" cy="14" r="5" fill={DEEP} />
          <Mark x={76} y={38} size={48} color={ACID} />
        </svg>
      )
    case "bag":
      return (
        <svg viewBox="0 0 160 200" {...common}>
          <path d="M52 34 C 52 10, 108 10, 108 34" fill="none" stroke={INK} strokeWidth="7" />
          <rect x="24" y="30" width="112" height="160" rx="26" fill={DEEP} stroke={INK} strokeWidth="3" />
          <rect x="40" y="110" width="80" height="62" rx="12" fill={DEEP} stroke={INK} strokeWidth="3" />
          <path d="M40 128 H 120" stroke={BALL} strokeWidth="3" />
          <Mark x={58} y={48} size={44} color={PAPER} />
          <path d="M24 70 C 10 90, 10 140, 22 168" fill="none" stroke={INK} strokeWidth="6" />
        </svg>
      )
    case "band":
      return (
        <svg viewBox="0 0 200 120" {...common}>
          <ellipse cx="100" cy="64" rx="86" ry="40" fill="none" stroke={INK} strokeWidth="14" />
          <ellipse cx="100" cy="64" rx="86" ry="40" fill="none" stroke={BALL} strokeWidth="6" strokeDasharray="10 9" />
          <rect x="78" y="88" width="44" height="28" rx="5" fill={INK} />
          <text x="100" y="108" textAnchor="middle" fontSize="17" fill={ACID} style={display}>
            FoM
          </text>
        </svg>
      )
    case "stick":
      return (
        <svg viewBox="0 0 200 170" {...common}>
          <g transform="rotate(-10 60 70)">
            <rect x="18" y="28" width="92" height="92" rx="14" fill={INK} />
            <Mark x={34} y={44} size={60} color={ACID} />
          </g>
          <g transform="rotate(8 140 70)">
            <circle cx="140" cy="66" r="44" fill={ACID} stroke={INK} strokeWidth="3" />
            <text x="140" y="76" textAnchor="middle" fontSize="28" fill={INK} style={display}>
              FoM
            </text>
          </g>
          <g transform="rotate(-4 104 140)">
            <rect x="50" y="118" width="110" height="38" rx="6" fill={PAPER} stroke={INK} strokeWidth="3" />
            <text x="105" y="144" textAnchor="middle" fontSize="19" fill={INK} style={brush}>
              keep moving
            </text>
          </g>
        </svg>
      )
    case "voucher":
      return (
        <svg viewBox="0 0 220 130" {...common}>
          <path d="M10 14 H 210 V 50 a 14 14 0 0 0 0 30 V 116 H 10 V 80 a 14 14 0 0 0 0 -30 Z" fill={INK} stroke={INK} strokeWidth="2" />
          <path d="M150 20 V 110" stroke={PAPER} strokeWidth="2" strokeDasharray="5 6" />
          <text x="22" y="50" fontWeight="700" fontSize="11" letterSpacing="3" fill={palette.fomDarkMute} style={body}>
            DÁRKOVÝ POUKAZ
          </text>
          <text x="22" y="98" fontSize="42" fill={ACID} style={display}>
            FoM
          </text>
          <Mark x={160} y={40} size={44} color={PAPER} />
        </svg>
      )
    default:
      return (
        <svg viewBox="0 0 120 120" {...common}>
          <Mark x={10} y={10} size={100} color={INK} stroke={14} />
        </svg>
      )
  }
}
