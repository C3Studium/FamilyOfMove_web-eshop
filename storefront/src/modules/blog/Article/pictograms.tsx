import type { NewsPictogram } from "@lib/data/news"

/**
 * Piktogramy čtyř fází rollu kreslené perem (prototyp 03-blog-clanek, `ROLL`).
 * Třídy `y` (žlutý tah) a `g` (přerušovaná zem) styluje `.roll` v style.module.scss.
 */
export function Pictogram({ kind, className, y, g }: { kind: NewsPictogram; className: string; y: string; g: string }) {
  const common = { className, viewBox: "0 0 120 80", "aria-hidden": true as const }
  switch (kind) {
    case "drep":
      return (
        <svg {...common}>
          <path className={g} d="M6 72H114" />
          <circle cx="58" cy="22" r="6" />
          <path d="M58 28C55 36 54 42 56 48" />
          <path d="M56 48L70 52L64 72" />
          <path d="M56 48L50 60L54 72" />
          <path d="M57 34L74 40M57 34L72 46" />
          <path className={y} d="M86 40C92 36 98 38 100 44" />
          <text x="6" y="12">
            DŘEP
          </text>
        </svg>
      )
    case "ruce":
      return (
        <svg {...common}>
          <path className={g} d="M6 72H114" />
          <circle cx="74" cy="38" r="6" />
          <path d="M68 40C60 34 52 34 46 40" />
          <path d="M46 40L42 56L38 72M46 40L52 58L48 72" />
          <path d="M66 42L80 72M66 42L90 72" />
          <path className={y} d="M80 72L90 72L85 63Z" />
          <text x="6" y="12">
            RUCE
          </text>
        </svg>
      )
    case "rameno":
      return (
        <svg {...common}>
          <path className={g} d="M6 72H114" />
          <path d="M60 70C44 70 40 52 48 44C56 36 72 38 76 50C80 62 72 70 60 70" />
          <circle cx="64" cy="52" r="5" />
          <path className={y} d="M50 46L72 66" />
          <path d="M30 30C42 16 72 14 88 28M84 22L89 29L81 31" />
          <text x="6" y="12">
            RAMENO
          </text>
        </svg>
      )
    case "beh":
      return (
        <svg {...common}>
          <path className={g} d="M6 72H114" />
          <circle cx="70" cy="18" r="6" />
          <path d="M68 24L62 44" />
          <path d="M62 44L74 56L70 72M62 44L50 54L42 62" />
          <path d="M66 30L80 38M66 30L52 34" />
          <path className={y} d="M22 30H40M18 40H34M24 50H38" />
          <text x="6" y="12">
            BĚH
          </text>
        </svg>
      )
  }
}
