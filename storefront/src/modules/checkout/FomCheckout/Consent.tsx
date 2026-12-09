"use client"

import type { ReactNode } from "react"

import { madeToOrderAckText, type MadeToOrderAckItem } from "@lib/util/made-to-order"
import { LEGAL_LINKS } from "@modules/checkout/components/legal-consent/labels"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { Check } from "./fields"
import f from "./form.module.scss"

/**
 * Souhlasy před odesláním objednávky — ZNĚNÍ 1:1 ze staré pokladny
 * (`components/legal-consent`, varianta `review`), jen v podobě `.chk`
 * prototypu. Nic není předem zaškrtnuté (§ 1817 OZ).
 *
 * - OP a poučení o odstoupení: zaškrtávátko.
 * - Zakázka: povinné poučení na KAŽDOU zakázkovou položku (§ 1837 písm. d)
 *   OZ, Z10) — text `madeToOrderAckText`, shodný s PDF Potvrzení zakázky.
 * - Osobní údaje: jen informační věta (zpracování stojí na plnění smlouvy).
 *
 * Co se ke kterému zaškrtnutí uloží, řeší `recordCheckoutConsent`.
 * Prototyp tu má ještě „Chci novinky…" — marketingový souhlas stará pokladna
 * nemá a backend pro něj v pokladně není, proto tu chybí.
 */
const DocLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <LocalizedClientLink href={href} target="_blank" rel="noopener">
    {children}
  </LocalizedClientLink>
)

export default function Consent({
  accepted,
  onAcceptedChange,
  madeToOrderItems,
  madeToOrderAcks,
  onMadeToOrderAckChange,
  invalidTerms,
  invalidAcks,
}: {
  accepted: boolean
  onAcceptedChange: (accepted: boolean) => void
  madeToOrderItems: MadeToOrderAckItem[]
  madeToOrderAcks: Record<string, string | undefined>
  onMadeToOrderAckChange: (itemId: string, accepted: boolean) => void
  invalidTerms: boolean
  invalidAcks: boolean
}) {
  return (
    <div className={f.consent}>
      <Check checked={accepted} onChange={onAcceptedChange} invalid={invalidTerms} testId="terms-checkbox">
        Seznámil(a) jsem se s <DocLink href={LEGAL_LINKS.terms}>obchodními podmínkami</DocLink> a{" "}
        <DocLink href={LEGAL_LINKS.withdrawal}>poučením o odstoupení od smlouvy</DocLink> a souhlasím s nimi.
      </Check>

      {madeToOrderItems.map((item) => (
        <Check
          key={item.id}
          checked={Boolean(madeToOrderAcks[item.id])}
          onChange={(value) => onMadeToOrderAckChange(item.id, value)}
          invalid={invalidAcks && !madeToOrderAcks[item.id]}
          testId="made-to-order-checkbox"
          lineId={item.id}
        >
          {madeToOrderAckText(item.title)}{" "}
          <DocLink href={LEGAL_LINKS.termsMadeToOrder}>Pravidla zakázky v obchodních podmínkách</DocLink>.
        </Check>
      ))}

      <p className={f.privacy}>
        Osobní údaje z objednávky zpracujeme, abychom ji mohli vyřídit a splnit povinnosti, které nám s ní
        ukládá zákon. Podrobnosti najdete v <DocLink href={LEGAL_LINKS.privacy}>zásadách ochrany osobních údajů</DocLink>.
      </p>
    </div>
  )
}
