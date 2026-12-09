"use client"

import type { ReactNode } from "react"

import { editable } from "@c3studium/valecms/edit"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { fillPlaceholders, itemText, type CopyBlock } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"

import { CONFIRMED, HELP } from "./copy"
import { Actions, Hero, Next, Recap } from "./parts"
import s from "./style.module.scss"

/**
 * Hlavička potvrzené objednávky (prototyp #potvrzeno): „Díky, jméno!",
 * „objednávka je naše", lístek s číslem, rekapitulace a tři další kroky.
 * Texty z bloku `objednavka.potvrzeno`; věty se zástupci ({jmeno}, {email},
 * {kam}) se v místě needitují — mění se ve formuláři bloku.
 */
export function OrderHero({
  block,
  name,
  email,
  orderNumber,
  recap,
  delivery,
  commission,
  children,
}: {
  block?: CopyBlock
  name: string
  email: string
  orderNumber: string
  recap: { total: string; shipping: string; payment: string }
  /** carrier = poštou/přepravcem (s `where`), pickup = osobně, none = nic se neposílá. */
  delivery: { kind: "carrier" | "pickup" | "none"; where: string }
  /** Je v objednávce zakázka (krok „Vyrábíme" místo „Balíme")? */
  commission: boolean
  children?: ReactNode
}) {
  useEditRerender()
  const t = (label: keyof typeof CONFIRMED) => itemText(block, label, CONFIRMED[label])
  const ed = (label: keyof typeof CONFIRMED) => editableItem(block, label)
  const fill = (text: string) => fillPlaceholders(text, { jmeno: name, email, kam: delivery.where })

  const rawTitle = block?.title?.trim() || CONFIRMED.title
  const title = name ? fill(rawTitle) : t("title.bez-jmena")

  const steps = [
    { title: t("krok.1"), text: fill(t("krok.1.text")), titleAttrs: ed("krok.1") },
    commission
      ? { title: t("krok.2-zakazka"), text: t("krok.2-zakazka.text"), titleAttrs: ed("krok.2-zakazka"), textAttrs: ed("krok.2-zakazka.text") }
      : { title: t("krok.2"), text: t("krok.2.text"), titleAttrs: ed("krok.2"), textAttrs: ed("krok.2.text") },
    ...(delivery.kind === "pickup"
      ? [{ title: t("krok.3-odber"), text: t("krok.3-odber.text"), titleAttrs: ed("krok.3-odber"), textAttrs: ed("krok.3-odber.text") }]
      : delivery.kind === "carrier"
        ? [{ title: t("krok.3"), text: fill(t("krok.3.text")), titleAttrs: ed("krok.3") }]
        : []),
  ]

  return (
    <Hero
      title={title}
      /* Nadpis se jménem se needituje v místě (uložil by se dosazený údaj). */
      titleAttrs={name ? undefined : ed("title.bez-jmena")}
      mark={{ before: t("mk"), hl: t("mk.hl"), beforeAttrs: ed("mk"), hlAttrs: ed("mk.hl") }}
      stamp={{
        small: t("stitek"),
        text: `č. ${orderNumber}`,
        smallAttrs: ed("stitek"),
        testId: "order-id",
      }}
    >
      <Recap
        cells={[
          { label: "Celkem", value: recap.total, big: true, testId: "order-total" },
          { label: "Doprava", value: recap.shipping },
          { label: "Platba", value: recap.payment, testId: "order-payment-status" },
          { label: "Potvrzení na", value: email, testId: "order-email" },
        ]}
      />
      {children}
      <Next steps={steps} />
      <Actions
        primary={{ href: "/store", label: t("tlacitko"), attrs: ed("tlacitko") }}
        links={[{ href: "/account/orders", label: t("odkaz"), attrs: ed("odkaz") }]}
      />
    </Hero>
  )
}

/** Okénko s kontaktem (blok `objednavka.pomoc`: title, headline). */
export function HelpBox({
  block,
  email,
  phone,
}: {
  block?: CopyBlock
  email: string
  phone: string
}) {
  useEditRerender()
  return (
    <section className={s.support} aria-labelledby="fom-help">
      <div>
        <p className={s.supportKicker} {...editable(block, "title")}>
          {block?.title?.trim() || HELP.title}
        </p>
        <h2 id="fom-help" className={s.supportTitle} {...editable(block, "headline")}>
          {block?.headline?.trim() || HELP.headline}
        </h2>
      </div>
      <p>
        Napiš na <a href={`mailto:${email}`}>{email}</a> nebo zavolej na{" "}
        <a href={`tel:${phone.replace(/\s/g, "")}`}>{phone}</a>.
      </p>
    </section>
  )
}
