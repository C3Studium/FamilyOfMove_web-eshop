/**
 * Loga plateb (Comgate, Visa, Mastercard, Google Pay, Apple Pay) — stejná sada
 * jako v patičce Keramické zahrady (`constants/icons.ts` → `paymentIcons`),
 * soubory v `public/assets/icons`.
 *
 * Každé logo má barevnou verzi (světlé pozadí) a bílou (tmavé pozadí). Bílé
 * Comgate a Visa jsou z KZ; Google Pay a Apple Pay mají bílou verzi
 * odvozenou (tmavé → bílá, bílá výplň → průhledná, barvy zůstávají);
 * Mastercard je jen barevný, sedí na obou.
 *
 * `tone`: „dark" = vždy bílá (tmavá patička), „auto" = barevná, v tmavém
 * vzhledu stránky (`html[data-theme="dark"]`) bílá.
 */
import s from "./style.module.scss"

export const PAYMENT_LOGOS = [
  { alt: "Comgate", href: "https://www.comgate.cz/", src: "/assets/icons/comgate.png", white: "/assets/icons/comgate_white.png" },
  { alt: "Visa", href: "https://www.visa.com/", src: "/assets/icons/visa.png", white: "/assets/icons/visa_white.png" },
  { alt: "Mastercard", href: "https://www.mastercard.com/", src: "/assets/icons/mastercard.png", white: "/assets/icons/mastercard.png" },
  { alt: "Google Pay", href: "https://pay.google.com/", src: "/assets/icons/googlepay.png", white: "/assets/icons/googlepay_white.png" },
  { alt: "Apple Pay", href: "https://www.apple.com/apple-pay/", src: "/assets/icons/applepay.png", white: "/assets/icons/applepay_white.png" },
] as const

export default function PaymentLogos({
  label = "Bezpečná platba",
  tone = "auto",
  className,
}: {
  /** Popisek před logy; `null` = bez popisku. */
  label?: string | null
  tone?: "auto" | "dark"
  className?: string
}) {
  return (
    <div className={className ? `${s.root} ${className}` : s.root} data-tone={tone}>
      {label && <small className={s.label}>{label}</small>}
      <ul className={s.list} aria-label={label ?? "Platební metody"}>
        {PAYMENT_LOGOS.map((logo) => (
          <li key={logo.alt}>
            <a href={logo.href} target="_blank" rel="noopener noreferrer" className={s.logo} title={logo.alt}>
              {/* Malá statická PNG s průhledným okrajem — obyčejné <img>, bez optimalizace. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className={s.color} src={logo.src} alt={logo.alt} width={60} height={40} loading="lazy" decoding="async" />
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className={s.white} src={logo.white} alt="" aria-hidden="true" width={60} height={40} loading="lazy" decoding="async" />
            </a>
          </li>
        ))}
      </ul>
    </div>
  )
}
