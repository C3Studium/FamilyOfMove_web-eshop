"use client"

import { convertToLocale } from "@lib/util/money"
import {
  isPriceOnRequestLine,
  PRICE_ON_REQUEST_LINE_LABEL,
} from "@lib/util/price-on-request"
import { HttpTypes } from "@medusajs/types"
import PremiumActionButton from "@modules/common/components/premium-action-button"
import { motion } from "framer-motion"
import Image from "next/image"
import { useRouter } from "next/navigation"
import styles from "./style.module.scss"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { isPackagingLine, withPackagingUnderProducts } from "@lib/util/packaging"
import { itemNote, itemValue } from "@lib/util/site-copy"
import type { CopyBlock } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import PackagingLine, { PackagingNote, packagingFor } from "@modules/common/components/packaging-line"
type ResultStatus = "success" | "pending" | "canceled" | "failed"

const copy: Record<
  ResultStatus,
  {
    eyebrow: string
    title: string
    accent: string
    description: string
    mark: string
    /**
     * Věta o penězích, která jde za odstavcem a do CMS NEPATŘÍ. „Nic jsme vám
     * nestrhli" je tvrzení o platbě, ne redakční text: přeformulované nebo
     * vymazané ve Studiu by zákazník po neúspěšné platbě nevěděl, jestli má
     * zaplatit znovu. Studio mění jen odstavec před ní.
     */
    assurance?: string
  }
> = {
  success: {
    eyebrow: "Objednávka potvrzena",
    title: "Děkujeme.",
    accent: "Máme to.",
    description:
      "Potvrzení jsme poslali na váš e-mail. Jakmile to v provozovně připravíme, dáme vám vědět.",
    mark: "✓",
  },
  pending: {
    eyebrow: "Platbu ověřujeme",
    title: "Ještě",
    accent: "malý okamžik.",
    description:
      "Platební brána nám zatím nedala vědět, jak to dopadlo. Objednávku držíme a napíšeme vám, jakmile to budeme vědět.",
    mark: "…",
  },
  canceled: {
    eyebrow: "Platba byla zrušena",
    title: "Nic se",
    accent: "neztratilo.",
    description:
      "Objednávka není zaplacená. Můžete se vrátit zpátky a zvolit jiný způsob platby.",
    mark: "×",
  },
  failed: {
    eyebrow: "Objednávka se nedokončila",
    title: "Zkusme to",
    accent: "ještě jednou.",
    description: "Platbu ani objednávku se nepovedlo potvrdit.",
    assurance: "Nic jsme vám nestrhli.",
    mark: "!",
  },
}

/*
 * Popisky stavů v bloku `kosik.rychly-vysledek` — česky, ať majitelka ve Studiu
 * pozná, ke kterému výsledku řádek patří. Položky jsou klíčované popiskem
 * jako u `global.prihlaseni`: `<stav>.stitek` (obočí), `<stav>.nadpis`
 * (nadpis v `value`, zvýrazněný konec v `note`) a `<stav>.text` (odstavec).
 * Značka (✓ … × !), tlačítka a kam vedou jsou logika výsledku, ne text.
 */
const CMS_STATE: Record<ResultStatus, string> = {
  success: "hotovo",
  pending: "overujeme",
  canceled: "zruseno",
  failed: "nedokonceno",
}

export default function ExpressResult({
  status,
  countryCode,
  productHandle,
  order,
  block,
}: {
  status: ResultStatus
  countryCode: string
  productHandle?: string
  order?: HttpTypes.StoreOrder
  /** Blok `kosik.rychly-vysledek` — texty stavů (viz CMS_STATE). */
  block?: CopyBlock
}) {
  const router = useRouter()
  const reduceMotion = useSiteReducedMotion()
  /* Výsledek je klidná stránka bez vlastního stavu. Viz hook. */
  useEditRerender()
  const key = CMS_STATE[status]
  const content = {
    ...copy[status],
    eyebrow: itemValue(block, `${key}.stitek`)?.trim() || copy[status].eyebrow,
    title: itemValue(block, `${key}.nadpis`)?.trim() || copy[status].title,
    accent: itemNote(block, `${key}.nadpis`)?.trim() || copy[status].accent,
    description: itemValue(block, `${key}.text`)?.trim() || copy[status].description,
  }
  const retryPath = productHandle
    ? `/${countryCode}/express-checkout/${productHandle}?step=payment`
    : `/${countryCode}/store`

  return (
    <main className={styles.root} data-status={status}>
      <motion.div
        className={styles.mark}
        initial={reduceMotion ? false : initial}
        animate={animate}
        transition={transition}
      >
        <span />
        <span />
        <span />
        <strong>{content.mark}</strong>
      </motion.div>

      <motion.div
        className={styles.copy}
        initial={reduceMotion ? false : initial2}
        animate={animate2}
        transition={transition2}
      >
        <span className={styles.eyebrow} {...editableItem(block, `${key}.stitek`)}>
          {content.eyebrow}
        </span>
        {/* Nadpis v holém spanu jen kvůli anotaci — `editable` píše celé pole
            a zvýrazněný konec je pole jiné. */}
        <h1>
          <span {...editableItem(block, `${key}.nadpis`)}>{content.title}</span>
          <em {...editableItem(block, `${key}.nadpis`, "note")}>{content.accent}</em>
        </h1>
        {/* Odstavec z CMS ve vlastním spanu jen tam, kde za ním stojí věta
            z kódu — `editable` píše celé pole a ta věta do pole nepatří. */}
        {content.assurance ? (
          <p>
            <span {...editableItem(block, `${key}.text`)}>{content.description}</span>{" "}
            {content.assurance}
          </p>
        ) : (
          <p {...editableItem(block, `${key}.text`)}>{content.description}</p>
        )}
      </motion.div>

      {/* data-lenis-prevent on the receipt below: on phs it becomes a scroll container
          (max-height + overflow-y: auto — see style.module.scss), and phs matches two very
          different clients. On a phone held sideways LenisProvider returns before constructing,
          so the finger drives the native scroller and nothing here is needed. On a desktop
          window sized to 568x320 Lenis IS running, it takes the wheel on a document-level
          listener and calls preventDefault — measured: a wheel over the receipt left
          receipt.scrollTop at 0 and moved the page instead, so with six items 388px of the
          order, the total included, could not be reached at all. The attribute makes Lenis bail
          out of that one subtree WITHOUT preventDefault, which hands the wheel straight back to
          the native scroller. overscroll-behavior: contain in the stylesheet is the other half:
          that one stops the native chaining once the list ends, this one stops Lenis taking the
          wheel in the first place. Same fix, same spelling, as the four overlays in
          Navbar/ContactDialog. */}
      {order && (
        <motion.section
          className={styles.receipt}
          data-lenis-prevent
          initial={reduceMotion ? false : initial3}
          animate={animate2}
          transition={transition3}
        >
          <div className={styles.receiptHeader}>
            <span>Objednávka #{order.display_id}</span>
            <span>
              {new Intl.DateTimeFormat("cs-CZ").format(
                new Date(order.created_at)
              )}
            </span>
          </div>
          {withPackagingUnderProducts(order.items ?? []).map((item) =>
            // Balné jde s výrobkem — tenký řádek hned pod ním.
            isPackagingLine(item) ? (
              order.items!.some((other: any) => !isPackagingLine(other) && packagingFor(order.items!, other) === item) ? null :
              <PackagingLine key={item.id} item={item} currencyCode={order.currency_code} compact />
            ) : (
            <div className={styles.item} key={item.id}>
              <Image
                src={item.thumbnail || "/assets/placeholder.svg"}
                alt=""
                width={54}
                height={54}
              />
              <div>
                <strong>{item.product_title || item.title}</strong>
                <small>{item.quantity} ks</small>
                <PackagingNote item={packagingFor(order.items, item)} currencyCode={order.currency_code} />
              </div>
              <span>
                {/* Cena po domluvě: místo „0 Kč" „Po domluvě". */}
                {isPriceOnRequestLine(item as any)
                  ? PRICE_ON_REQUEST_LINE_LABEL
                  : convertToLocale({
                      amount: item.total || item.unit_price * item.quantity,
                      currency_code: order.currency_code,
                    })}
              </span>
            </div>
            )
          )}
          <div className={styles.receiptTotal}>
            <span>Celkem</span>
            <strong>
              {convertToLocale({
                amount: order.total,
                currency_code: order.currency_code,
              })}
            </strong>
          </div>
        </motion.section>
      )}

      <div className={styles.actions}>
        {status === "success" ? (
          <PremiumActionButton
            text="Zpět do obchodu"
            onClickAction={() => router.push(`/${countryCode}/store`)}
            className={styles.action}
          />
        ) : (
          <PremiumActionButton
            text={status === "pending" ? "Zpět do obchodu" : "Zkusit znovu"}
            onClickAction={() =>
              router.push(
                status === "pending" ? `/${countryCode}/store` : retryPath
              )
            }
            className={styles.action}
          />
        )}
        <button
          type="button"
          className={styles.secondary}
          onClick={() => router.push(`/${countryCode}`)}
        >
          Zpět na hlavní stránku
        </button>
      </div>
    </main>
  )
}


/* Hoisted from JSX: these motion objects are static, so allocating them per
   render only gave framer-motion new references to re-diff. Values are unchanged. */
const initial = { scale: .7, opacity: 0 }
const animate = { scale: 1, opacity: 1 }
const transition = { duration: .7, ease: [0.22, 1, 0.36, 1] as [number, number, number, number] }
/* Entry offsets were 20px and 18px, i.e. fixed on a 2552-tall monitor and on a
   720px laptop alike. Expressed against the 900px landscape reference height:
   20/900 = 2.22vh -> 2.2vh. The receipt's offset is derived from the copy's by
   the ratio the two always had (18/20 = .9), not copied: 2.2 * .9 = 1.98 -> 2vh.
   Both animate to "0vh" rather than 0 so the two ends of the interpolation keep
   the same shape — a bare 0 against a unit string is what makes framer jump. */
const initial2 = { opacity: 0, y: "2.2vh" }
const animate2 = { opacity: 1, y: "0vh" }
const transition2 = { duration: .7, delay: .12, ease: [0.22, 1, 0.36, 1] as [number, number, number, number] }
const initial3 = { opacity: 0, y: "2vh" }
const transition3 = { duration: .65, delay: .24, ease: [0.22, 1, 0.36, 1] as [number, number, number, number] }
