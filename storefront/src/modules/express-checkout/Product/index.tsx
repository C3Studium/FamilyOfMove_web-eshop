"use client"

import {
  selectExpressBundle,
  selectExpressVariant,
} from "@lib/data/express-cart"
import { BundleProduct } from "@lib/data/products"
import { convertToLocale } from "@lib/util/money"
import { withCount } from "@lib/util/plurals"
import { HttpTypes } from "@medusajs/types"
import PremiumActionButton from "@modules/common/components/premium-action-button"
import { AnimatePresence, motion } from "framer-motion"
import Image from "next/image"
import { useEffect, useMemo, useState } from "react"
import styles from "../style.module.scss"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useText } from "@c3studium/valecms/texts"
const optionsAsKeymap = (
  options: HttpTypes.StoreProductVariant["options"] | undefined
) =>
  options?.reduce((result: Record<string, string>, option: any) => {
    result[option.option_id] = option.value
    return result
  }, {}) ?? {}

const findVariant = (
  product: HttpTypes.StoreProduct,
  selection: Record<string, string>
) =>
  product.variants?.find((variant) => {
    const candidate = optionsAsKeymap(variant.options)
    return (
      Object.keys(candidate).length === Object.keys(selection).length &&
      Object.entries(candidate).every(([key, value]) => selection[key] === value)
    )
  })

const isAvailable = (variant?: HttpTypes.StoreProductVariant) =>
  !!variant &&
  (!variant.manage_inventory ||
    variant.allow_backorder ||
    (variant.inventory_quantity || 0) > 0)

type ProductProps = {
  product: HttpTypes.StoreProduct
  bundle?: BundleProduct
  region: HttpTypes.StoreRegion
  countryCode: string
  onContinueAction: () => void
}

export const Product = ({
  product,
  bundle,
  region,
  countryCode,
  onContinueAction,
}: ProductProps) => {
  const reduceMotion = useSiteReducedMotion()
  /* Kam doručujeme a jak lze zaplatit (§ 11a ZOS) — stejné věty jako nahoře v košíku. */
  const texty = {
    "kosik.doruceni_sk": useText("kosik.doruceni_sk"),
    "kosik.doruceni_cz": useText("kosik.doruceni_cz"),
    "kosik.platby_sk": useText("kosik.platby_sk"),
    "kosik.platby_cz": useText("kosik.platby_cz"),
  }
  const euroRegion = region.currency_code?.toLowerCase() === "eur"
  const deliveryNote = euroRegion ? texty["kosik.doruceni_sk"] : texty["kosik.doruceni_cz"]
  const paymentNote = euroRegion ? texty["kosik.platby_sk"] : texty["kosik.platby_cz"]
  const [quantity, setQuantity] = useState(1)
  const [selection, setSelection] = useState<Record<string, string>>({})
  const [bundleSelections, setBundleSelections] = useState<
    Record<string, Record<string, string>>
  >({})
  const [activeBundleItem, setActiveBundleItem] = useState(0)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const first = product.variants?.[0]
    if (first) setSelection(optionsAsKeymap(first.options))
  }, [product])

  useEffect(() => {
    if (!bundle) return
    const initial = bundle.items.reduce(
      (result, item) => {
        result[item.product.id] = optionsAsKeymap(
          item.product.variants?.[0]?.options
        )
        return result
      },
      {} as Record<string, Record<string, string>>
    )
    setBundleSelections(initial)
  }, [bundle])

  const selectedVariant = useMemo(
    () => findVariant(product, selection),
    [product, selection]
  )

  const selectedBundleVariants = useMemo(
    () =>
      bundle?.items.map((item) =>
        findVariant(item.product, bundleSelections[item.product.id] || {})
      ) || [],
    [bundle, bundleSelections]
  )

  /* Zakázka se vyrábí na objednávku — nemá (a nemusí mít) skladem, takže
     skladová kontrola ji nesmí zablokovat, jinak se přes „Koupit hned" nedá
     dostat do doručení. Marker `made_to_order` je na produktu. */
  const madeToOrder = Boolean((product.metadata as any)?.made_to_order)
  const ready = bundle
    ? selectedBundleVariants.length === bundle.items.length &&
      selectedBundleVariants.every(isAvailable)
    : isAvailable(selectedVariant) || (!!selectedVariant && madeToOrder)

  const amount =
    selectedVariant?.calculated_price?.calculated_amount ??
    product.variants?.[0]?.calculated_price?.calculated_amount ??
    0

  const submit = async () => {
    if (!ready || isSubmitting) return
    setIsSubmitting(true)
    setError(null)

    const result = bundle
      ? await selectExpressBundle({
          bundleId: bundle.id,
          quantity,
          countryCode,
          items: bundle.items.map((item, index) => ({
            item_id: item.id,
            variant_id: selectedBundleVariants[index]!.id!,
          })),
        })
      : await selectExpressVariant({
          variantId: selectedVariant!.id!,
          quantity,
          countryCode,
        })

    setIsSubmitting(false)
    if (!result.success) {
      setError(result.message || "Nepovedlo se to uložit. Zkuste to prosím znovu.")
      return
    }
    onContinueAction()
  }

  const activeItem = bundle?.items[activeBundleItem]

  return (
    <div className={styles.productStep}>
      <motion.div
        className={styles.productPortrait}
        initial={reduceMotion ? false : { clipPath: "inset(0 0 100% 0)" }}
        animate={{ clipPath: "inset(0 0 0% 0)" }}
        transition={transition}
      >
        <Image
          src={
            product.thumbnail ||
            product.images?.[0]?.url ||
            "/assets/placeholder.svg"
          }
          alt={product.title || ""}
          width={620}
          height={760}
          quality={90}
          priority
        />
        <span>{bundle ? "Sada Family of Move" : "Family of Move"}</span>
      </motion.div>

      <div className={styles.productIdentity}>
        <div>
          <span className={styles.eyebrow}>
            {bundle
              ? `${withCount(bundle.items.length, "kus", "kusy", "kusů")} dohromady`
              : "Váš výběr"}
          </span>
          <h2>{bundle?.title || product.title}</h2>
        </div>
        {!bundle && (
          <strong>
            {convertToLocale({
              amount: amount * quantity,
              currency_code: region.currency_code,
            })}
          </strong>
        )}
      </div>

      {(deliveryNote || paymentNote) && (
        <p className={styles.deliveryNote} data-testid="express-delivery-note">
          {deliveryNote && <strong>{deliveryNote}</strong>}
          {deliveryNote && paymentNote ? " " : null}
          {paymentNote}
        </p>
      )}

      {bundle ? (
        <div className={styles.bundleConfigurator}>
          {/* aria-pressed buttons, not tablist/tab: real tabs promise arrow-key
              navigation + tabpanel wiring these don't have. The name comes from
              the product title — the visible content is only a photo + number. */}
          <div
            className={styles.bundleTabs}
            role="group"
            aria-label="Kusy v sadě"
          >
            {bundle.items.map((item, index) => (
              <button
                type="button"
                aria-pressed={activeBundleItem === index}
                aria-label={`${index + 1}. ${item.product.title || "kus sady"}`}
                data-active={activeBundleItem === index}
                onClick={() => setActiveBundleItem(index)}
                key={item.id}
              >
                <Image
                  src={
                    item.product.thumbnail ||
                    item.product.images?.[0]?.url ||
                    "/assets/placeholder.svg"
                  }
                  alt=""
                  width={68}
                  height={68}
                  quality={90}
                />
                <span>{String(index + 1).padStart(2, "0")}</span>
              </button>
            ))}
          </div>

          <AnimatePresence mode="wait">
            {activeItem && (
              <motion.div
                className={styles.bundleItem}
                key={activeItem.id}
                initial={reduceMotion ? reducedInitial : bundleItemInitial}
                animate={animate}
                exit={reduceMotion ? reducedExit : exit}
                transition={transition2}
              >
                <span className={styles.eyebrow}>Upravujete</span>
                <h3>{activeItem.product.title}</h3>
                <OptionGroups
                  product={activeItem.product}
                  selection={bundleSelections[activeItem.product.id] || {}}
                  onChangeAction={(optionId, value) =>
                    setBundleSelections((previous) => ({
                      ...previous,
                      [activeItem.product.id]: {
                        ...previous[activeItem.product.id],
                        [optionId]: value,
                      },
                    }))
                  }
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      ) : (
        <OptionGroups
          product={product}
          selection={selection}
          onChangeAction={(optionId, value) =>
            setSelection((previous) => ({ ...previous, [optionId]: value }))
          }
        />
      )}

      <div className={styles.purchaseBar}>
        <div className={styles.quantity} aria-label="Množství">
          <span>Množství</span>
          <div>
            <button
              type="button"
              onClick={() => setQuantity((value) => Math.max(1, value - 1))}
              aria-label="Snížit množství"
            >
              −
            </button>
            <output>{quantity}</output>
            <button
              type="button"
              onClick={() => setQuantity((value) => Math.min(9, value + 1))}
              aria-label="Zvýšit množství"
            >
              +
            </button>
          </div>
        </div>
        <PremiumActionButton
          text={
            isSubmitting
              ? "Připravujeme…"
              : ready
                ? "Pokračovat k doručení"
                : "Vyberte provedení"
          }
          disabled={!ready || isSubmitting}
          onClickAction={submit}
          className={styles.primaryAction}
        />
      </div>

      <AnimatePresence>
        {error && (
          <motion.p
            className={styles.error}
            role="alert"
            initial={initial2}
            animate={animate2}
            exit={exit2}
          >
            {error}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}

const OptionGroups = ({
  product,
  selection,
  onChangeAction,
}: {
  product: HttpTypes.StoreProduct
  selection: Record<string, string>
  onChangeAction: (optionId: string, value: string) => void
}) => (
  <div className={styles.optionGroups}>
    {product.options?.map((option) => (
      <fieldset key={option.id}>
        <legend>{option.title}</legend>
        <div>
          {option.values?.map((value) => {
            const active = selection[option.id!] === value.value
            return (
              <motion.button
                type="button"
                key={value.id}
                data-active={active}
                aria-pressed={active}
                onClick={() => onChangeAction(option.id!, value.value!)}
                whileTap={whileTap}
              >
                <span aria-hidden="true" />
                {value.value}
              </motion.button>
            )
          })}
        </div>
      </fieldset>
    ))}
  </div>
)


/* Hoisted from JSX: these motion objects are static, so allocating them per
   render only gave framer-motion new references to re-diff. Values are unchanged. */
const transition = { duration: .8, ease: [0.76, 0, 0.24, 1] as [number, number, number, number] }
/* Column-relative, same reason as the stage slide: the bundle item is as wide
   as the 500px step column, so 14/500 = 2.8% in and 10/500 = 2% out. Same unit
   on both ends of the interpolation. */
const bundleItemInitial = { opacity: 0, x: "2.8%" }
const animate = { opacity: 1, x: "0%" }
const exit = { opacity: 0, x: "-2%" }
/* Reduced motion: crossfade without the sideways travel. */
const reducedInitial = { opacity: 0 }
const reducedExit = { opacity: 0 }
const transition2 = { duration: .35, ease: [0.22, 1, 0.36, 1] as [number, number, number, number] }
/* 4/1080 = .37vh — the error drops in from a screen-relative distance now. */
const initial2 = { opacity: 0, y: "-0.37vh" }
const animate2 = { opacity: 1, y: "0vh" }
const exit2 = { opacity: 0 }
const whileTap = { scale: .97 }
