"use client"

import { setShippingMethod } from "@lib/data/cart"
import { countryNameCs } from "@lib/util/country-name-cs"
import PhoneInput from "@modules/common/components/phone-input"
import {
  setExpressAddress,
  setExpressCartMetadata,
  type ExpressPrefillAddress,
} from "@lib/data/express-cart"
import { calculatePriceForShippingOption } from "@lib/data/fulfillment"
import { convertToLocale } from "@lib/util/money"
import { withCount } from "@lib/util/plurals"
import {
  isMadeToOrderLine,
} from "@lib/util/commission"
import {
  deliveryAllowedUnder,
  deliveryRestrictionFor,
} from "@lib/util/fragile"
import { shippingKindAllowed } from "@lib/util/shipping-kinds"
import {
  type DeliveryRestriction,
} from "@lib/util/fragile"
import {
  commissionPieceFilled,
  commissionPiecesOf,
  readCommissionBrief,
} from "@lib/util/made-to-order"
import CheckoutCommissionBriefs from "@modules/checkout/components/commission-briefs"
import { HttpTypes } from "@medusajs/types"
import PremiumActionButton from "@modules/common/components/premium-action-button"
import { AnimatePresence, motion } from "framer-motion"
import { useEffect, useMemo, useState } from "react"
import styles from "../style.module.scss"
import { useText } from "@c3studium/valecms/texts"
import { DOPRAVA_TEXT_KEY } from "@lib/util/fragile"

/** Pickup se pozná z typu fulfillment setu — stejně jako v běžném checkoutu. */
const isPickupOption = (option: HttpTypes.StoreCartShippingOption) =>
  (option as any).service_zone?.fulfillment_set?.type === "pickup"

type ShippingProps = {
  cart: HttpTypes.StoreCart
  region: HttpTypes.StoreRegion
  countryCode: string
  shippingMethods: HttpTypes.StoreCartShippingOption[]
  packetaApiKey?: string
  packetaShippingMethodId?: string
  /** Saved address of a logged-in customer — fills empty fields, never overwrites the cart's. */
  prefillAddress?: ExpressPrefillAddress | null
  onContinueAction: () => void
}

type AddressState = {
  firstName: string
  lastName: string
  email: string
  phone: string
  address: string
  postalCode: string
  city: string
}

export const Shipping = ({
  cart,
  region,
  countryCode,
  shippingMethods,
  packetaApiKey,
  packetaShippingMethodId,
  prefillAddress,
  onContinueAction,
}: ShippingProps) => {
  const current = cart.shipping_address
  /* Věta o omezení doručení — mění se v administraci (Texty obchodu). */
  const texty = {

    "pokladna.doprava_krehke": useText("pokladna.doprava_krehke"),
    "pokladna.doprava_zakazka": useText("pokladna.doprava_zakazka"),
    "pokladna.doprava_cena_po_domluve": useText("pokladna.doprava_cena_po_domluve"),
  }
  const dopravaVeta = (omezeni: NonNullable<DeliveryRestriction>) =>
    texty[DOPRAVA_TEXT_KEY[omezeni]]

  /* Zakázka, křehký kus i samotný dárkový poukaz smí jen podmnožinu dopravy —
     stejné omezení jako v běžném checkoutu (express ho dosud neměl, ukazoval
     všechny dopravy). Nepovolené se odfiltrují pryč. Rozhoduje táž funkce co
     v pokladně, aby se oba vchody nemohly rozejít. */
  const restriction: DeliveryRestriction = deliveryRestrictionFor(
    cart as never,
    (cart.items ?? []).some(isMadeToOrderLine)
  )
  /* Dopis jen pro samé poukazy, BOX jen malá zásilka (17. 11. 2026). */
  const shownMethods = useMemo(
    () =>
      shippingMethods.filter(
        (method) =>
          shippingKindAllowed(method, isPickupOption(method), cart as never) &&
          (!restriction || deliveryAllowedUnder(method, isPickupOption(method), restriction))
      ),
    [shippingMethods, restriction, cart]
  )

  /* Brief k zakázce (co si zákazník představuje + fotky). Sbírá se tady v kroku
     doručení: zakázka jde stejně jen na odběr/křehkou poštu, express nemá
     rekapitulaci, a v kroku platby se předtím nezobrazoval vůbec.

     Samotné okno kreslí `CheckoutCommissionBriefs`. Tenhle seznam zůstává jen
     kvůli bráně pod ním — potřebuje vědět, kolik zakázek v košíku je a jak
     na tom byly při načtení stránky. Nic víc než id a obsah z něj nečte. */
  const commissionLines = (cart.items ?? [])
    .filter(isMadeToOrderLine)
    .map((item) => ({
      id: item.id as string,
      brief: readCommissionBrief(item),
    }))

  /* U zakázky se nedá dál k platbě, dokud není brief vyplněný — aspoň text NEBO
     fotka. Počáteční stav z už uloženého briefu; CommissionBrief po uložení hlásí
     změnu. Pozor: klik na dopravu u hotové adresy jinak auto-přeskočí na platbu. */
  /* Po KUSECH, ne po řádku: řádek s množstvím 2 jsou dva kusy a každý má své
     zadání. Složený pohled na řádku by byl neprázdný už s jedním z nich. */
  const lineBriefDone = (item: any) =>
    commissionPiecesOf(item).every(commissionPieceFilled)
  const [commissionComplete, setCommissionComplete] = useState<
    Record<string, boolean>
  >(() =>
    Object.fromEntries(
      ((cart?.items ?? []) as any[])
        .filter(isMadeToOrderLine)
        .map((item) => [item.id as string, lineBriefDone(item)])
    )
  )
  const allCommissionsComplete = commissionLines.every(
    (line) => commissionComplete[line.id]
  )

  /* What the cart already knows wins; a logged-in customer's saved address
     fills the rest — the account should never be asked to retype itself. */
  const [address, setAddress] = useState<AddressState>({
    firstName: current?.first_name || prefillAddress?.firstName || "",
    lastName: current?.last_name || prefillAddress?.lastName || "",
    email: cart.email || prefillAddress?.email || "",
    phone: current?.phone || prefillAddress?.phone || "",
    address: current?.address_1 || prefillAddress?.address || "",
    postalCode: current?.postal_code || prefillAddress?.postalCode || "",
    city: current?.city || prefillAddress?.city || "",
  })
  const [shippingMethodId, setShippingMethodId] = useState(
    cart.shipping_methods?.at(-1)?.shipping_option_id || ""
  )
  const [prices, setPrices] = useState<Record<string, number>>({})
  const [packetaPoint, setPacketaPoint] = useState<string>(
    String(cart.metadata?.packeta_pickup_point_label || "")
  )
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const calculated = shownMethods.filter(
      (method) => method.price_type === "calculated"
    )
    if (!calculated.length) return

    Promise.all(
      calculated.map(async (method) => {
        const priced = await calculatePriceForShippingOption(method.id, cart.id)
        return [method.id, priced?.amount] as const
      })
    ).then((entries) => {
      setPrices(
        entries.reduce((result, [id, amount]) => {
          if (typeof amount === "number") result[id] = amount
          return result
        }, {} as Record<string, number>)
      )
    })
  }, [cart.id, shownMethods])

  const selectedMethod = shownMethods.find(
    (method) => method.id === shippingMethodId
  )
  const isPacketa = shippingMethodId === packetaShippingMethodId

  /* A single offered delivery is no choice at all — preselect it (still shown,
     still changeable). Packeta is exempt: preselecting it would pop the pickup
     point widget at nobody's request. */
  useEffect(() => {
    if (shippingMethodId || shownMethods.length !== 1) return
    const only = shownMethods[0]
    if (only.id === packetaShippingMethodId) return
    setShippingMethodId(only.id)
  }, [shippingMethodId, shownMethods, packetaShippingMethodId])

  const valid = useMemo(
    () =>
      Object.values(address).every((value) => value.trim().length > 0) &&
      !!shippingMethodId &&
      (!isPacketa || !!packetaPoint) &&
      allCommissionsComplete,
    [address, shippingMethodId, isPacketa, packetaPoint, allCommissionsComplete]
  )

  /* Česky („Česko"), ne anglický `display_name` z Medusy („Czech Republic")
     — klasická pokladna to tak má, express zaostával (13. 11. 2026). */
  const countryLabel = countryNameCs(
    countryCode,
    region.countries?.find(
      (country) => country.iso_2?.toLowerCase() === countryCode.toLowerCase()
    )?.display_name
  )

  const updateField = (field: keyof AddressState, value: string) => {
    setAddress((previous) => ({ ...previous, [field]: value }))
  }

  const openPacketa = () => {
    setError(null)
    if (!packetaApiKey) {
      setError("Výběr výdejního místa se nám nepovedlo spustit. Napište nám prosím.")
      return
    }

    const choose = () => {
      if (!window.Packeta?.Widget) return
      window.Packeta.Widget.pick(
        packetaApiKey,
        async (point: any) => {
          if (!point) return
          const label =
            point.formatedValue || point.name || point.address || String(point.id)
          const result = await setExpressCartMetadata(cart.id, {
            packeta_pickup_point: point.id,
            packeta_pickup_point_label: label,
          })
          if (!result.success) {
            setError(result.message || "Výdejní místo se nepovedlo uložit.")
            return
          }
          setPacketaPoint(label)
        },
        {
          language: "cs",
          valueFormat:
            '"Packeta",id,carrierId,carrierPickupPointId,name,city,street',
          view: "modal",
          vendors: [
            { country: "cz" },
            { country: "sk" },
            { country: "hu" },
            { country: "pl" },
            { country: "ro" },
            { country: "cz", group: "zbox" },
            { country: "sk", group: "zbox" },
          ],
        }
      )
    }

    if (window.Packeta?.Widget) {
      choose()
      return
    }

    let script = document.getElementById(
      "packeta-widget-script"
    ) as HTMLScriptElement | null
    if (!script) {
      script = document.createElement("script")
      script.id = "packeta-widget-script"
      script.src = "https://widget.packeta.com/v6/www/js/library.js"
      script.async = true
      document.body.appendChild(script)
    }
    script.addEventListener("load", choose, { once: true })
    script.addEventListener(
      "error",
      () => setError("Mapu výdejních míst se nepovedlo načíst."),
      { once: true }
    )
  }

  const submitWith = async (methodId: string) => {
    const addressComplete = Object.values(address).every(
      (value) => value.trim().length > 0
    )
    const needsPacketaPoint =
      methodId === packetaShippingMethodId && !packetaPoint

    if (
      !methodId ||
      !addressComplete ||
      needsPacketaPoint ||
      isSubmitting ||
      // Zakázka bez vyplněného briefu (text/fotka) nesmí přeskočit na platbu —
      // ani klikem na dopravu (ten jinak auto-pokračuje).
      !allCommissionsComplete
    ) {
      if (!allCommissionsComplete) {
        setError(
          "U zakázky nejdřív prosím napište, co si představujete (text nebo fotka), a uložte to."
        )
      }
      return
    }

    setIsSubmitting(true)
    setError(null)

    const addressResult = await setExpressAddress({
      cartId: cart.id,
      countryCode,
      data: address,
    })

    if (!addressResult.success) {
      setError(addressResult.message || "Adresu se nepovedlo uložit.")
      setIsSubmitting(false)
      return
    }

    const shippingResult = await setShippingMethod({
      cartId: cart.id,
      shippingMethodId: methodId,
    })

    setIsSubmitting(false)
    if (!shippingResult.success) {
      setError(shippingResult.message || "Dopravu se nepovedlo uložit.")
      return
    }

    onContinueAction()
  }

  const submit = () => submitWith(shippingMethodId)

  /**
   * Clicking a delivery option when the address is already complete is the last
   * act this step needs — save and move on; a further „Pokračovat" click would
   * buy nothing. With the address still unfinished (or Packeta, which first
   * needs its pickup point), the click only selects and the button stays.
   */
  const chooseMethod = (methodId: string) => {
    setShippingMethodId(methodId)
    if (methodId === packetaShippingMethodId) {
      openPacketa()
      return
    }
    void submitWith(methodId)
  }

  return (
    <div className={styles.deliveryStep}>
      <div className={styles.sectionIntro}>
        <span className={styles.eyebrow}>Kam to poslat</span>
        <p>
          Vyplňte prosím kontaktní údaje a vyberte způsob doručení. Zemi
          doručení není třeba vybírat — je nastavená automaticky.
        </p>
      </div>

      <div className={styles.fields}>
        <Field
          label="Jméno"
          name="given-name"
          autoComplete="given-name"
          value={address.firstName}
          onChangeAction={(value) => updateField("firstName", value)}
        />
        <Field
          label="Příjmení"
          name="family-name"
          autoComplete="family-name"
          value={address.lastName}
          onChangeAction={(value) => updateField("lastName", value)}
        />
        <Field
          label="E-mail"
          type="email"
          name="email"
          autoComplete="email"
          value={address.email}
          onChangeAction={(value) => updateField("email", value)}
          wide
        />
        {/* Předvolba přes PhoneInput; do stavu jde složené číslo, stejně jako
            dřív jeden řetězec. */}
        <label className={`${styles.field} ${styles.fieldWide}`}>
          <span>Telefon</span>
          <PhoneInput
            name="tel"
            value={address.phone}
            onChange={(e) => updateField("phone", e.target.value)}
            required
          />
        </label>
        <Field
          label="Ulice a číslo"
          name="street-address"
          autoComplete="street-address"
          value={address.address}
          onChangeAction={(value) => updateField("address", value)}
          wide
        />
        <Field
          label="PSČ"
          name="postal-code"
          autoComplete="postal-code"
          inputMode="numeric"
          value={address.postalCode}
          onChangeAction={(value) => updateField("postalCode", value)}
        />
        <Field
          label="Město"
          name="address-level2"
          autoComplete="address-level2"
          value={address.city}
          onChangeAction={(value) => updateField("city", value)}
        />
        <div className={`${styles.field} ${styles.countryField}`}>
          <span>Země doručení</span>
          <strong>{countryLabel}</strong>
          <small>Nastaveno automaticky</small>
        </div>
      </div>

      <div className={styles.methodSection}>
        <div className={styles.methodHeading}>
          <span className={styles.eyebrow}>Způsob doručení</span>
          <span>
            {withCount(shownMethods.length, "možnost", "možnosti", "možností")}
          </span>
        </div>
        {restriction && dopravaVeta(restriction) && (
          <p className={styles.restrictionNote}>
            {dopravaVeta(restriction)}
          </p>
        )}
        <div
          className={styles.methodList}
          role="group"
          aria-label="Způsob doručení"
        >
          {shownMethods.map((method) => {
            const selected = method.id === shippingMethodId
            const amount =
              method.price_type === "flat" ? method.amount : prices[method.id]
            return (
              <motion.button
                type="button"
                key={method.id}
                className={styles.method}
                data-selected={selected}
                aria-pressed={selected}
                onClick={() => chooseMethod(method.id)}
                whileTap={whileTap}
              >
                <span className={styles.methodFill} aria-hidden="true" />
                <span className={styles.radioMark}>
                  <span />
                </span>
                <span className={styles.methodCopy}>
                  <strong>{method.name}</strong>
                  <small>
                    {method.id === packetaShippingMethodId
                      ? packetaPoint || "Výdejní místo si vyberete vzápětí"
                      : /osobní odběr/i.test(method.name)
                        ? "Vyzvednete si osobně v provozovně"
                        : /balíkovn/i.test(method.name)
                          ? "Výdejní místo si vyberete vzápětí"
                          : "Doručení na uvedenou adresu"}
                  </small>
                </span>
                <span className={styles.methodPrice}>
                  {typeof amount === "number"
                    ? convertToLocale({
                        amount,
                        currency_code: cart.currency_code,
                      })
                    : "—"}
                </span>
              </motion.button>
            )
          })}
        </div>
        {isPacketa && (
          <button
            type="button"
            className={styles.packetaEdit}
            onClick={openPacketa}
          >
            {packetaPoint ? "Změnit výdejní místo" : "Vybrat výdejní místo"} ↗︎
          </button>
        )}
      </div>

      {/* Zakázka: co si zákazník představuje + fotky. Až ZA způsobem doručení.
          Ukládá se do EXPRESS košíku (jiný cookie), proto se cart.id předává. */}
      {/* Jedno okno, mezi zakázkami se přepíná číslem — tatáž komponenta jako
          v běžné pokladně, aby se ty dva toky nerozešly. */}
      <CheckoutCommissionBriefs
        cart={cart}
        /* Express má vlastní košík pod jinou cookie, takže si server jeho id
           sám nenajde — musí se poslat. */
        passCartId
        onCompletionChange={(lineId, complete) =>
          setCommissionComplete((current) =>
            current[lineId] === complete
              ? current
              : { ...current, [lineId]: complete }
          )
        }
      />

      {commissionLines.length > 0 && !allCommissionsComplete && (
        <p className={styles.restrictionNote}>
          U zakázky nejdřív prosím napište, co si představujete — text nebo
          fotku — a uložte to tlačítkem Uložit k zakázce.
        </p>
      )}

      <PremiumActionButton
        text={
          isSubmitting
            ? "Ukládáme…"
            : selectedMethod
              ? "Pokračovat k platbě"
              : "Vyberte dopravu"
        }
        disabled={!valid || isSubmitting}
        onClickAction={submit}
        className={styles.fullAction}
      />

      <AnimatePresence>
        {error && (
          <motion.p
            className={styles.error}
            role="alert"
            initial={initial}
            animate={animate}
            exit={exit}
          >
            {error}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}

const Field = ({
  label,
  type = "text",
  name,
  autoComplete,
  inputMode,
  value,
  onChangeAction,
  wide = false,
}: {
  label: string
  type?: string
  name: string
  autoComplete: string
  inputMode?: "numeric" | "tel" | "email"
  value: string
  onChangeAction: (value: string) => void
  wide?: boolean
}) => (
  <label className={`${styles.field} ${wide ? styles.fieldWide : ""}`}>
    <span>{label}</span>
    <input
      required
      type={type}
      name={name}
      autoComplete={autoComplete}
      inputMode={inputMode}
      value={value}
      onChange={(event) => onChangeAction(event.target.value)}
    />
  </label>
)


/* Hoisted from JSX: these motion objects are static, so allocating them per
   render only gave framer-motion new references to re-diff. Values are unchanged. */
const whileTap = { scale: .99 }
/* 4/1080 = .37vh — screen-relative drop-in, same unit on both ends. */
const initial = { opacity: 0, y: "-0.37vh" }
const animate = { opacity: 1, y: "0vh" }
const exit = { opacity: 0 }
