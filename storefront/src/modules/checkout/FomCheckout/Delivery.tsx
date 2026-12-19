"use client"

import type { HttpTypes, StoreOrderAddress } from "@medusajs/types"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"

import { EditableText, TextSlot, useText } from "@c3studium/valecms/texts"
import {
  dropShippingIfNotNeeded,
  mergeCartMetadata,
  setShippingMethod,
} from "@lib/data/cart"
import { calculatePriceForShippingOption } from "@lib/data/fulfillment"
import { useScrollLock } from "@lib/hooks/use-scroll-lock"
import {
  BALIKOVNA_WIDGET_ORIGIN,
  BALIKOVNA_WIDGET_URL,
  balikovnaPointFromMetadata,
  formatBalikovnaPoint,
  isBalikovnaAddressOption,
  isBalikovnaOption,
  parsePickerResult,
  type BalikovnaPoint,
} from "@lib/util/balikovna"
import {
  cartHasFragile,
  deliveryAllowedUnder,
  DOPRAVA_TEXT_KEY,
  restrictionRowHint,
  type DeliveryRestriction,
} from "@lib/util/fragile"
import { isInternationalShippingOption } from "@lib/util/international-shipping"
import { convertToLocale } from "@lib/util/money"
import { cartNeedsShipping } from "@lib/util/needs-shipping"
import { pickupPointLabel } from "@lib/util/pickup-point"
import { shippingKindAllowed } from "@lib/util/shipping-kinds"
import type { CopyBlock } from "@lib/util/site-copy"

import { nextFromDelivery } from "./steps"
import { copyText, StepHead, useStepAction } from "./ui"
import f from "./form.module.scss"
import s from "./style.module.scss"

const getFulfillmentType = (option: HttpTypes.StoreCartShippingOption): string | undefined =>
  (option as any).service_zone?.fulfillment_set?.type

const formatAddress = (address: StoreOrderAddress | null | undefined): string => {
  if (!address) return ""
  let ret = ""
  if (address.address_1) ret += ` ${address.address_1}`
  if (address.address_2) ret += `, ${address.address_2}`
  if (address.postal_code) ret += `, ${address.postal_code} ${address.city}`
  if (address.country_code) ret += `, ${address.country_code.toUpperCase()}`
  return ret.trim()
}

const PACKETA_SCRIPT_ID = "packeta-widget-script"
const PACKETA_SCRIPT_SRC = "https://widget.packeta.com/v6/www/js/library.js"

/* Ikony z prototypu (`IC`): obchod, krabice, dodávka, pošta. Žlutá čára = míček. */
const ICONS = {
  store: (
    <>
      <path d="M5 13h22v14H5z" />
      <path d="M4 13l3-7h18l3 7" />
      <path d="M13 27v-8h6v8" />
      <path className={f.icY} d="M9 9h14" />
    </>
  ),
  box: (
    <>
      <path d="M5 10 16 4l11 6v12l-11 6-11-6z" />
      <path d="M5 10l11 6 11-6M16 16v12" />
      <path className={f.icY} d="M10.5 7 21.5 13" />
    </>
  ),
  truck: (
    <>
      <path d="M3 8h15v13H3zM18 12h6l5 5v4H18z" />
      <circle cx="8" cy="23" r="2.4" />
      <circle cx="23" cy="23" r="2.4" />
      <path className={f.icY} d="M6 12h8" />
    </>
  ),
  post: (
    <>
      <path d="M4 9h24v16H4z" />
      <path d="M4 9l12 9 12-9" />
      <path className={f.icY} d="M22 5l4 4" />
    </>
  ),
}

/**
 * 03 Doručení — nabídka dopravy z Medusy (`.opts` prototypu).
 *
 * Logika ze staré pokladny (`components/shipping`): ceny počítaných
 * doprav, omezení u křehkého zboží a zakázek, druhy zásilek (dopis, BOX),
 * výdejní místa Balíkovny (oficiální widget ČP v dialogu, uloží se do
 * metadat košíku sloučením) i Zásilkovny (widget Packeta), osobní odběr
 * s mapou, doprava do zahraničí a přeskočení kroku, když není co posílat.
 * Pokladna nic nevybírá za zákazníka (13. 11. 2026).
 */
export default function DeliveryStep({
  cart,
  options: availableOptions,
  restriction,
  packetaApiKey,
  packetaShippingMethodId,
  kroky,
}: {
  cart: HttpTypes.StoreCart
  options: HttpTypes.StoreCartShippingOption[]
  restriction: DeliveryRestriction
  packetaApiKey: string | null
  packetaShippingMethodId: string | null
  kroky?: CopyBlock
}) {
  const texty = {
    "checkout.shipping_1": useText("checkout.shipping_1"),
    "checkout.shipping_2": useText("checkout.shipping_2"),
    "pokladna.doprava_balikovna_vyber": useText("pokladna.doprava_balikovna_vyber"),
    "pokladna.doprava_vydejni_vyber": useText("pokladna.doprava_vydejni_vyber"),
  }
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const metadata = (cart.metadata ?? {}) as Record<string, unknown>
  const packetaId = packetaShippingMethodId ? String(packetaShippingMethodId) : null

  const [isLoading, setIsLoading] = useState(false)
  const [isLoadingPrices, setIsLoadingPrices] = useState(true)
  const [prices, setPrices] = useState<Record<string, number>>({})
  const [error, setError] = useState<string | null>(null)
  const [flag, setFlag] = useState<"none" | "option" | "point" | null>(null)
  const [shippingMethodId, setShippingMethodId] = useState<string | null>(
    cart.shipping_methods?.at(-1)?.shipping_option_id || null
  )
  const [packetaSelected, setPacketaSelected] = useState(Boolean(metadata.packeta_pickup_point))
  const [packetaInfo, setPacketaInfo] = useState<string | null>(
    metadata.packeta_pickup_point ? pickupPointLabel(metadata) || null : null
  )
  const [balikovnaPoint, setBalikovnaPoint] = useState<BalikovnaPoint | null>(() =>
    balikovnaPointFromMetadata(metadata)
  )
  const [balikovnaOpen, setBalikovnaOpen] = useState(false)

  /* Dopravci napřed, osobní odběr na konec — jeden seznam (stará pokladna). */
  const deliveryOptions = useMemo(() => {
    const isPickup = (option: HttpTypes.StoreCartShippingOption) => getFulfillmentType(option) === "pickup"
    return [
      ...availableOptions.filter((option) => !isPickup(option)),
      ...availableOptions.filter(isPickup),
    ]
  }, [availableOptions])

  /* Počítané ceny (calculated) se doptají backendu. */
  useEffect(() => {
    setIsLoadingPrices(true)
    const promises = deliveryOptions
      .filter((option) => option.price_type === "calculated")
      .map((option) => calculatePriceForShippingOption(option.id, cart.id))
    if (!promises.length) {
      setIsLoadingPrices(false)
      return
    }
    Promise.allSettled(promises).then((results) => {
      const map: Record<string, number> = {}
      results.forEach((result) => {
        if (result.status === "fulfilled" && result.value?.id) map[result.value.id] = result.value.amount!
      })
      setPrices(map)
      setIsLoadingPrices(false)
    })
  }, [deliveryOptions, cart.id])

  /* Packeta: skript widgetu jen tehdy, když je Zásilkovna v nabídce. */
  const packetaOffered = useMemo(
    () => Boolean(packetaId) && deliveryOptions.some((option) => option.id === packetaId),
    [deliveryOptions, packetaId]
  )
  useEffect(() => {
    if (typeof window === "undefined" || !packetaOffered) return
    if ((window as any).Packeta?.Widget) return
    if (!document.getElementById(PACKETA_SCRIPT_ID)) {
      const script = document.createElement("script")
      script.id = PACKETA_SCRIPT_ID
      script.src = PACKETA_SCRIPT_SRC
      script.async = true
      document.body.appendChild(script)
    }
  }, [packetaOffered])

  /* Balíkovna: výběr hlásí widget zprávou `pickerResult` z originu ČP. */
  useEffect(() => {
    if (!balikovnaOpen) return
    const listener = (event: MessageEvent) => {
      if (event.origin !== BALIKOVNA_WIDGET_ORIGIN) return
      const point = parsePickerResult(event.data)
      if (!point) return
      setBalikovnaOpen(false)
      setBalikovnaPoint(point)
      setFlag(null)
      void saveBalikovnaPoint(point)
    }
    window.addEventListener("message", listener)
    return () => window.removeEventListener("message", listener)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [balikovnaOpen, cart.id])

  async function saveBalikovnaPoint(point: BalikovnaPoint) {
    try {
      // Sloučení metadat na serveru — nikdy nepřepsat celé (souhlas, záloha…).
      await mergeCartMetadata(
        {
          balikovna_point_id: point.id,
          balikovna_point_zip: point.zip,
          balikovna_point_name: point.name,
          balikovna_point_address: point.address,
          // "" smaže typ předchozí výdejny (metadata se slučují).
          balikovna_point_subtype: point.subtype ?? "",
        },
        cart.id
      )
      setError(null)
    } catch (err) {
      console.error(texty["checkout.shipping_1"], err)
      setBalikovnaPoint(null)
      setError("Spojení vypadlo, Balíkovna se neuložila. Zkuste to prosím znovu.")
    }
  }

  async function savePacketaPoint(pickupPoint: string) {
    try {
      await mergeCartMetadata({ packeta_pickup_point: pickupPoint }, cart.id)
      setPacketaSelected(true)
      setFlag(null)
      setError(null)
    } catch (err) {
      console.error("Network error while saving pickup point:", err)
      setError("Spojení vypadlo, výdejní místo se neuložilo. Zkuste to prosím znovu.")
    }
  }

  const openPacketa = () => {
    const pick = () => {
      if (!(window as any).Packeta?.Widget) return
      if (!packetaApiKey) {
        console.error("PACKETA_API_KEY is not configured")
        setError("Výběr výdejního místa se nám nepovedlo spustit. Napište nám prosím.")
        return
      }
      try {
        ;(window as any).Packeta.Widget.pick(
          packetaApiKey,
          (point: any) => {
            if (!point) return
            const formatted: string = point.formatedValue || String(point)
            setPacketaInfo(normalizePacketa(formatted))
            setPacketaSelected(true)
            const number = formatted.split(",")[1]?.trim()
            if (number) void savePacketaPoint(number)
          },
          {
            language: "cs",
            valueFormat: '"Packeta",id,carrierId,carrierPickupPointId,name,city,street',
            view: "modal",
            vendors: [
              { country: "cz" },
              { country: "hu" },
              { country: "sk" },
              { country: "ro" },
              { country: "cz", group: "zbox" },
              { country: "sk", group: "zbox" },
              { country: "hu", group: "zbox" },
              { country: "pl" },
              { country: "ro", group: "zbox" },
            ],
          }
        )
      } catch (err) {
        console.error("Packeta.Widget.pick threw:", err)
      }
    }

    if (!(window as any).Packeta?.Widget) {
      let script = document.getElementById(PACKETA_SCRIPT_ID) as HTMLScriptElement | null
      if (!script) {
        script = document.createElement("script")
        script.id = PACKETA_SCRIPT_ID
        script.src = PACKETA_SCRIPT_SRC
        script.async = true
        document.body.appendChild(script)
      }
      script.addEventListener("load", () => pick(), { once: true })
      setError(texty["checkout.shipping_2"])
      return
    }
    pick()
  }

  const goNext = () => {
    router.push(`${pathname}?step=${nextFromDelivery(cart.items)}`, { scroll: false })
  }

  const choose = async (id: string) => {
    setError(null)
    setFlag(null)
    const previous = shippingMethodId
    setIsLoading(true)

    if (id === packetaId) openPacketa()
    else setPacketaSelected(false)

    const option = deliveryOptions.find((candidate) => candidate.id === id)
    if (isBalikovnaOption(option) && !balikovnaPoint) setBalikovnaOpen(true)

    setShippingMethodId(id)
    try {
      const result = await setShippingMethod({ cartId: cart.id, shippingMethodId: id })
      if (!result?.success) {
        setShippingMethodId(previous)
        setError(result?.message || "Dopravu se nepovedlo uložit. Zkuste to prosím znovu.")
      }
    } catch {
      setShippingMethodId(previous)
      setError("Dopravu se nepovedlo uložit. Zkuste to prosím znovu.")
    } finally {
      setIsLoading(false)
    }
  }

  /* Nic k odeslání (jen elektronický poukaz): krok se přeskočí na platbu
     a dřív zvolená doprava se z košíku smaže. */
  const needsShipping = cartNeedsShipping(cart as any)
  const staleShipping = !needsShipping && (cart.shipping_methods?.length ?? 0) > 0
  useEffect(() => {
    if (needsShipping) return
    let cancelled = false
    ;(async () => {
      if (staleShipping) {
        const dropped = await dropShippingIfNotNeeded(cart.id)
        if (dropped && !cancelled) router.refresh()
      }
      if (!cancelled) {
        const params = new URLSearchParams(searchParams)
        params.set("step", "payment")
        router.replace(`${pathname}?${params.toString()}`, { scroll: false })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [needsShipping, staleShipping, cart.id, pathname, router, searchParams])

  const selected = deliveryOptions.find((option) => option.id === shippingMethodId)
  const optsRef = useRef<HTMLDivElement>(null)

  const advance = () => {
    if (isLoading) return
    if (!cart.shipping_methods?.[0] || !shippingMethodId) {
      setFlag("option")
      optsRef.current?.scrollIntoView({ block: "center", behavior: "smooth" })
      return
    }
    if ((shippingMethodId === packetaId && !packetaSelected) || (isBalikovnaOption(selected) && !balikovnaPoint)) {
      setFlag("point")
      return
    }
    goNext()
  }

  const next = nextFromDelivery(cart.items)
  useStepAction(
    needsShipping
      ? {
          label: next === "brief" ? "Pokračovat k zadání" : "Pokračovat na platbu",
          onAction: advance,
          busy: isLoading,
          testId: "submit-delivery-option-button",
        }
      : null
  )

  const oboci = copyText(kroky, "doprava.oboci")
  const otazka = copyText(kroky, "doprava.otazka")
  const money = (amount: number) => convertToLocale({ amount, currency_code: cart.currency_code })

  if (!needsShipping) {
    return (
      <section className={s.step} data-testid="delivery-not-needed">
        <StepHead num="03" title="Doručení" />
        <EditableText id="pokladna.doprava_poukaz" as="p" className={s.sub2} />
      </section>
    )
  }

  const visible = deliveryOptions.filter((option) => {
    const isPickup = getFulfillmentType(option) === "pickup"
    if (!shippingKindAllowed(option, isPickup, cart as never)) return false
    if (!restriction) return true
    return deliveryAllowedUnder(option, isPickup, restriction)
  })

  return (
    <section className={s.step} aria-labelledby="fom-step-doruceni">
      <StepHead
        num="03"
        title="Doručení"
        titleId="fom-step-doruceni"
        lead={<span {...oboci.attrs}>{oboci.text}</span>}
      >
        <span {...otazka.attrs}>{otazka.text}</span>
      </StepHead>

      {restriction ? (
        <EditableText id={DOPRAVA_TEXT_KEY[restriction]} as="p" className={f.notice} role="status" />
      ) : null}
      <TextSlot
        ids={["pokladna.doprava_krehke", "pokladna.doprava_poukaz", "pokladna.doprava_balikovna_vyber", "pokladna.doprava_vydejni_vyber", "pokladna.odber_info"]}
        className={f.notice}
      />

      <div
        ref={optsRef}
        className={[f.opts, flag === "option" ? f.err : ""].filter(Boolean).join(" ")}
        role="radiogroup"
        aria-label="Způsob dopravy"
        data-testid="delivery-options-container"
      >
        {visible.map((option) => {
          const isPickup = getFulfillmentType(option) === "pickup"
          const on = option.id === shippingMethodId
          const pickupAddress = isPickup
            ? formatAddress((option as any).service_zone?.fulfillment_set?.location?.address)
            : ""
          const hasNoPrice =
            option.price_type === "calculated" && !isLoadingPrices && typeof prices[option.id] !== "number"
          const blocked = Boolean(restriction) && !deliveryAllowedUnder(option, isPickup, restriction)
          const disabled = hasNoPrice || blocked || Boolean(option.insufficient_inventory)
          const amount =
            option.price_type === "flat"
              ? option.amount ?? null
              : typeof prices[option.id] === "number"
                ? prices[option.id]
                : null
          const icon = isPickup
            ? ICONS.store
            : option.id === packetaId || isBalikovnaOption(option)
              ? ICONS.box
              : isBalikovnaAddressOption(option)
                ? ICONS.truck
                : ICONS.post
          const fragileFee = Number((option as any)?.data?.rates?.fragile) || 0
          const chosenName = cart.shipping_methods?.find(
            (method: any) => method?.shipping_option_id === option.id
          )?.name
          const inputId = `fom-ship-${option.id}`

          return (
            <div
              key={option.id}
              className={[f.op, on ? f.on : "", disabled ? f.dis : ""].filter(Boolean).join(" ")}
            >
              <input
                type="radio"
                name="fom-ship"
                id={inputId}
                value={option.id}
                checked={on}
                disabled={disabled || isLoading}
                onChange={() => void choose(option.id)}
                data-testid="delivery-option-radio"
              />
              <label htmlFor={inputId}>
                <span className={f.rd} aria-hidden="true" />
                <svg className={f.ic} viewBox="0 0 32 32" aria-hidden="true">
                  {icon}
                </svg>
                <span className={f.tx}>
                  <b>{option.name}</b>
                  {blocked && restriction ? (
                    <small>{restrictionRowHint[restriction]}</small>
                  ) : option.insufficient_inventory ? (
                    <small>Tolik kusů bohužel nemáme</small>
                  ) : isInternationalShippingOption(option as any) ? (
                    <small>
                      {chosenName && chosenName !== option.name
                        ? chosenName
                        : "Vybereme nejlevnější službu České pošty podle hmotnosti zásilky a země."}
                    </small>
                  ) : pickupAddress ? (
                    <small>{pickupAddress}</small>
                  ) : null}
                </span>
                <span className={[f.pr, amount === 0 ? f.fr : ""].filter(Boolean).join(" ")}>
                  {amount === 0 ? (
                    "zdarma"
                  ) : amount != null ? (
                    money(amount)
                  ) : isLoadingPrices ? (
                    <span className={f.loading}>
                      <span className={f.srOnly}>Počítáme cenu…</span>
                    </span>
                  ) : (
                    <span aria-label="Cena zatím není známa">–</span>
                  )}
                </span>
              </label>

              <div className={f.more} aria-hidden={!on}>
                <div>
                  <div className={f.moreIn}>
                    {isPickup ? <EditableText id="pokladna.odber_info" as="p" /> : null}
                    {isPickup && pickupAddress ? (
                      <p>
                        <a
                          className={f.link}
                          href={`https://mapy.cz/zakladni?q=${encodeURIComponent(pickupAddress)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          tabIndex={on ? undefined : -1}
                        >
                          Zobrazit na mapě ↗
                        </a>
                      </p>
                    ) : null}
                    {option.price_type === "calculated" &&
                    typeof prices[option.id] === "number" &&
                    fragileFee > 0 &&
                    cartHasFragile(cart as never) ? (
                      <p>
                        Doprava {money(prices[option.id] - fragileFee)} + příplatek za křehké {money(fragileFee)}
                      </p>
                    ) : null}

                    {on && isBalikovnaOption(option) ? (
                      <PointPicker
                        set={Boolean(balikovnaPoint)}
                        title={balikovnaPoint ? formatBalikovnaPoint(balikovnaPoint) : null}
                        detail={balikovnaPoint?.address || null}
                        emptyText={texty["pokladna.doprava_balikovna_vyber"] || "Balíkovna zatím není vybraná."}
                        buttonText={balikovnaPoint ? "Změnit Balíkovnu" : "Vybrat Balíkovnu"}
                        onPick={() => setBalikovnaOpen(true)}
                        invalid={flag === "point"}
                        testId={balikovnaPoint ? "balikovna-confirmation" : "open-balikovna-button"}
                      />
                    ) : null}
                    {on && option.id === packetaId ? (
                      <PointPicker
                        set={packetaSelected && Boolean(packetaInfo)}
                        title={packetaSelected ? packetaInfo : null}
                        emptyText={texty["pokladna.doprava_vydejni_vyber"] || "Výdejní místo zatím není vybrané."}
                        buttonText={packetaSelected ? "Změnit místo" : "Vybrat místo"}
                        onPick={openPacketa}
                        invalid={flag === "point"}
                        testId={packetaSelected ? "packeta-confirmation" : "reopen-packeta-button"}
                      />
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          )
        })}
      </div>
      {flag === "option" ? (
        <p className={f.formError} role="alert">
          Vyber prosím způsob dopravy.
        </p>
      ) : null}

      {error ? (
        <p className={f.formError} role="alert" data-testid="delivery-option-error-message">
          {error}
        </p>
      ) : null}

      {balikovnaOpen ? <BalikovnaDialog onClose={() => setBalikovnaOpen(false)} /> : null}
    </section>
  )
}

/** Vybrané výdejní místo + tlačítko na výběr (`.pick .cur` prototypu). */
function PointPicker({
  set,
  title,
  detail,
  emptyText,
  buttonText,
  onPick,
  invalid,
  testId,
}: {
  set: boolean
  title: string | null
  detail?: string | null
  emptyText: string
  buttonText: string
  onPick: () => void
  invalid: boolean
  testId?: string
}) {
  return (
    <div className={[f.pick, invalid ? f.err : ""].filter(Boolean).join(" ")} data-testid={testId}>
      <div className={[f.cur, set ? f.set : ""].filter(Boolean).join(" ")}>
        <span>
          {set && title ? (
            <>
              <b>{title}</b>
              {detail ? <small>{detail}</small> : null}
            </>
          ) : (
            emptyText
          )}
        </span>
        <button type="button" onClick={onPick}>
          {buttonText}
        </button>
      </div>
      {invalid ? (
        <span className={f.err2} role="alert">
          Vyber prosím výdejní místo.
        </span>
      ) : null}
    </div>
  )
}

/**
 * Oficiální dialog Balíkovny (iframe ČP) na `document.body` — portál vynese
 * dialog ven z předků s `transform`, které by `position: fixed` přikotvily.
 */
function BalikovnaDialog({ onClose }: { onClose: () => void }) {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  useScrollLock(true)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  if (!mounted) return null
  return createPortal(
    <div className={f.modal} role="dialog" aria-modal="true" aria-label="Výběr Balíkovny">
      <button type="button" className={f.backdrop} aria-label="Zavřít výběr Balíkovny" onClick={onClose} />
      <div className={f.panel}>
        <div className={f.panelHead}>
          <span>Vyberte svou Balíkovnu</span>
          <button type="button" onClick={onClose} aria-label="Zavřít">
            ×
          </button>
        </div>
        <iframe
          title="Výběr místa pro vyzvednutí zásilky"
          src={BALIKOVNA_WIDGET_URL}
          allow="geolocation"
          className={f.frame}
        />
      </div>
    </div>,
    document.body
  )
}

/** Hezčí popis výdejny ze řetězce widgetu Packeta („město, ulice"). */
function normalizePacketa(value: string): string {
  if (!value) return value
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  for (let i = 0; i + 2 < parts.length; i++) {
    if (parts[i] === parts[i + 2]) return `${parts[i]}, ${parts[i + 1]}`
  }
  for (let i = 1; i < parts.length; i++) {
    if (/\d/.test(parts[i]) || parts[i].includes("(")) return `${parts[i - 1] ?? parts[i]}, ${parts[i]}`
  }
  if (parts.length >= 2) return `${parts[parts.length - 2]}, ${parts[parts.length - 1]}`
  return value
}
