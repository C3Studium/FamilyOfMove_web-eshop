"use client"

import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useEffect, useRef, useState } from "react"

import { isComgate, isDobirkaPayment, isManual, isPickupPayment } from "@lib/constants"
import { useContactEmails } from "@lib/context/contact-emails"
import {
  initiatePaymentSession,
  placeOrder,
  recordCheckoutConsent,
  updateCart,
} from "@lib/data/cart"
import { isMadeToOrderLine, type ProductionLeadTime } from "@lib/util/commission"
import {
  buildComgateSessionPayload,
  extractComgateRedirectUrl,
  type ComgatePaymentMethod,
} from "@lib/util/comgate"
import { maBezneZbozi, maZakazku } from "@lib/util/checkout-steps"
import { CUSTOMER_NOTE_KEY, CUSTOMER_NOTE_MAX } from "@lib/util/customer-note"
import { isDobirkaFeeLine } from "@lib/util/dobirka"
import {
  allMadeToOrderAcked,
  commissionPieceFilled,
  commissionPiecesOf,
  madeToOrderAckItems,
  parcelNote,
  type ProductionPaymentMode,
} from "@lib/util/made-to-order"
import { convertToLocale } from "@lib/util/money"
import { cartNeedsShipping } from "@lib/util/needs-shipping"
import { isPackagingLine } from "@lib/util/packaging"
import { pickupPointLabel } from "@lib/util/pickup-point"
import {
  isPriceOnRequestLine,
  isZeroChargeCart,
  PRICE_ON_REQUEST_LINE_LABEL,
  ZERO_PAYMENT_PROVIDER,
  zeroChargeCopy,
} from "@lib/util/price-on-request"
import { useText } from "@c3studium/valecms/texts"
import type { CopyBlock } from "@lib/util/site-copy"
import { ORDER_BUTTON_LABEL } from "@modules/checkout/components/legal-consent/labels"
import PreContractInfo, { chargeSplit, describePayment } from "@modules/checkout/components/pre-contract-info"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import Consent from "./Consent"
import { Arrow, copyText, StepHead, useStepAction } from "./ui"
import f from "./form.module.scss"
import r from "./review.module.scss"
import s from "./style.module.scss"

/* Hlášky u tlačítka — znění ze staré pokladny (`components/review`). */
const CONSENT_GATE_HINT = "Než objednávku dokončíte, potvrďte prosím souhlas s obchodními podmínkami."
const MADE_TO_ORDER_GATE_HINT =
  "Potvrďte prosím ještě, že berete na vědomí, že výrobek podle vašeho zadání nelze vrátit ve 14denní lhůtě a že záloha se po zahájení výroby nevrací."
const MADE_TO_ORDER_GATE_HINT_MANY =
  "Potvrďte prosím poučení u každého výrobku na zakázku — že ho nelze vrátit ve 14denní lhůtě a že záloha se po zahájení výroby nevrací."
const COMMISSION_GATE_HINT =
  "Tohle je výroba na míru — než objednávku zaplatíte, napište prosím nebo nahrajte fotku, co si představujete (uloží se samo). Bez toho nevíme, co máme vyrobit."

export const ORDER_BLOCK_ID = "fom-objednavka"

/**
 * 05 Souhrn — rekapitulace (`.rev` prototypu: kontakt, doručení, platba,
 * košík, každý blok se „Změnit"), poznámka, předsmluvní informace, souhlasy
 * a tlačítko „Objednávka zavazující k platbě" (§ 1826a OZ).
 *
 * Logika odeslání 1:1 ze staré pokladny (`review` + `payment-button`):
 * souhlas se zapíše na košík PŘED platební relací; ComGate (`?method=`)
 * relaci založí až tady a přesměruje na bránu; osobní odběr, dobírka
 * a testovací platba objednávku rovnou dokončí; objednávka za 0 si založí
 * relaci `pp_system_default`. Zakázka bez zadání nebo bez poučení dál nepustí.
 */
export default function ReviewStep({
  cart,
  countryCode,
  productionMode,
  vacationNotice,
  comgateMethods,
  leadTimes,
  kroky,
}: {
  cart: any
  countryCode: string
  productionMode: ProductionPaymentMode | null
  vacationNotice: string | null
  comgateMethods: ComgatePaymentMethod[]
  leadTimes: ProductionLeadTime[]
  kroky?: CopyBlock
}) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { objednavky: orderEmail } = useContactEmails()
  const comgateMethod = searchParams.get("method")

  const [accepted, setAccepted] = useState(false)
  const [madeToOrderAcks, setMadeToOrderAcks] = useState<Record<string, string | undefined>>({})
  const [busy, setBusy] = useState<null | "redirect" | "place">(null)
  const [error, setError] = useState<string | null>(null)
  const [tried, setTried] = useState(false)

  const commissionLines = ((cart?.items ?? []) as any[]).filter(isMadeToOrderLine).map((item) => ({
    id: item.id as string,
    title: (item.product_title || item.title || "") as string,
  }))
  /* Zadání po KUSECH, ne po řádku (stará pokladna). */
  const allCommissionsComplete = ((cart?.items ?? []) as any[])
    .filter(isMadeToOrderLine)
    .every((item) => commissionPiecesOf(item).every(commissionPieceFilled))
  const hasMadeToOrder = commissionLines.length > 0 || Boolean(productionMode?.has_made_to_order)
  const ackItems = madeToOrderAckItems(commissionLines, hasMadeToOrder)
  const madeToOrderOk = allMadeToOrderAcked(ackItems, madeToOrderAcks)
  const consentReady = accepted && madeToOrderOk

  const { now: chargeNow, later: outstanding } = chargeSplit(productionMode, cart?.total ?? 0)
  const currency_code = cart?.currency_code ?? "czk"
  const money = (amount?: number | null) => convertToLocale({ amount: amount ?? 0, currency_code })
  const paidByGiftcard = cart?.gift_cards?.length > 0 && cart?.total === 0
  const zeroCharge = isZeroChargeCart(cart, chargeNow)
  const zeroCopy = zeroChargeCopy(cart)
  const zeroNote = useText(zeroCopy.noteId)
  const session = cart?.payment_collection?.payment_sessions?.find((item: any) => item.status === "pending")
    ?? cart?.payment_collection?.payment_sessions?.[0]
  const providerId: string | undefined = session?.provider_id

  const previousStepsCompleted = Boolean(
    cart.shipping_address &&
      (!cartNeedsShipping(cart) || (cart.shipping_methods?.length ?? 0) > 0) &&
      (cart.payment_collection || paidByGiftcard || comgateMethod || zeroCharge)
  )
  const notReady =
    !cart.shipping_address ||
    !cart.billing_address ||
    !cart.email ||
    (cartNeedsShipping(cart) && (cart.shipping_methods?.length ?? 0) < 1)

  const payment = zeroCharge
    ? { label: zeroCopy.reviewLabel, note: zeroCopy.reviewNote }
    : describePayment({
        comgateOptionId: comgateMethod,
        comgateMethods,
        providerId,
        paidByGiftcard: Boolean(paidByGiftcard),
      })

  /* Věta pod tlačítkem: čím a kolik se platí (název tlačítka je vždy týž). */
  const amount = ` ${money(chargeNow)}`
  const note = zeroCharge
    ? zeroNote
    : comgateMethod
      ? outstanding > 0
        ? `Teď se strhne ${money(chargeNow)} přes platební bránu ComGate, zbývajících ${money(outstanding)} po dokončení zakázky.`
        : `Teď se strhne ${money(chargeNow)} přes platební bránu ComGate.`
      : isManual(providerId)
        ? `Testovací platba —${amount}. Objednávka se založí bez skutečné platby.`
        : isPickupPayment(providerId)
          ? `Zaplatíte${amount} při vyzvednutí v provozovně.`
          : isDobirkaPayment(providerId)
            ? `Zaplatíte${amount} doručovateli při převzetí zásilky (dobírka).`
            : isComgate(providerId)
              ? `Zaplatíte${amount} hned online přes platební bránu ComGate.`
              : null
  const path: "zero" | "comgate-new" | "comgate-session" | "direct" | null = zeroCharge
    ? "zero"
    : comgateMethod
      ? "comgate-new"
      : isComgate(providerId)
        ? "comgate-session"
        : isManual(providerId) || isPickupPayment(providerId) || isDobirkaPayment(providerId)
          ? "direct"
          : null
  const label = zeroCharge ? zeroCopy.button : path ? ORDER_BUTTON_LABEL : "Nejdřív vyberte platbu"
  const comgateRedirect: string | undefined =
    typeof session?.data?.redirectUrl === "string" ? session.data.redirectUrl : undefined

  /* Souhlas na košík PŘED platbou — záznam existuje, ať se na bráně stane cokoli. */
  const recordConsent = async () => {
    await recordCheckoutConsent({
      clientAcceptedAt: new Date().toISOString(),
      madeToOrderAck: hasMadeToOrder && madeToOrderOk,
      madeToOrderAcks: hasMadeToOrder ? madeToOrderAcks : undefined,
      countryCode,
    })
  }

  const gateHint = !allCommissionsComplete
    ? null
    : !accepted
      ? CONSENT_GATE_HINT
      : !madeToOrderOk
        ? ackItems.length > 1
          ? MADE_TO_ORDER_GATE_HINT_MANY
          : MADE_TO_ORDER_GATE_HINT
        : null

  const consentRef = useRef<HTMLDivElement>(null)
  const submit = async () => {
    if (busy || notReady || !path) return
    setError(null)
    if (!allCommissionsComplete) {
      // Zadání zakázky má vlastní krok — pošleme tam, ne do zdi.
      router.push(`${pathname}?step=brief`, { scroll: false })
      return
    }
    if (!consentReady) {
      setTried(true)
      consentRef.current?.scrollIntoView({ block: "center", behavior: "smooth" })
      return
    }

    if (path === "comgate-new") {
      setBusy("redirect")
      try {
        await recordConsent()
        const result = await initiatePaymentSession(cart, buildComgateSessionPayload(cart, comgateMethod!) as any)
        if (!result.success) throw new Error(result.message)
        const redirectUrl = extractComgateRedirectUrl(result.data)
        if (!redirectUrl) throw new Error("Platební brána se neozvala. Zkuste to prosím znovu.")
        window.location.assign(redirectUrl)
      } catch (paymentError) {
        setError(
          paymentError instanceof Error && paymentError.message
            ? paymentError.message
            : "Platbu se nepovedlo spustit. Zkuste to prosím znovu."
        )
        setBusy(null)
      }
      return
    }

    if (path === "comgate-session") {
      if (!comgateRedirect) {
        setError(`Platební bránu se nepovedlo otevřít. Zkuste to prosím znovu, nebo nám napište na ${orderEmail}.`)
        return
      }
      setBusy("redirect")
      try {
        await recordConsent()
      } catch (err) {
        setError(err instanceof Error ? err.message : "Objednávku se nepodařilo odeslat.")
        setBusy(null)
        return
      }
      window.location.href = comgateRedirect
      return
    }

    setBusy("place")
    try {
      await recordConsent()
      if (path === "zero" && providerId !== ZERO_PAYMENT_PROVIDER) {
        const result = await initiatePaymentSession(cart, { provider_id: ZERO_PAYMENT_PROVIDER })
        if (!result.success) {
          throw new Error(result.message || "Objednávku se nepodařilo připravit. Zkuste to prosím znovu.")
        }
      }
      // Neúspěch se VRACÍ, ne hází (viz `placeOrder`).
      const result = await placeOrder()
      if (result && "ok" in result && result.ok === false) {
        setError(result.message)
        setBusy(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Objednávku se nepodařilo dokončit.")
      setBusy(null)
    }
  }

  const busyLabel = busy === "redirect" ? "Přesměrováváme k platbě…" : busy === "place" ? "Odesíláme…" : null
  useStepAction(
    previousStepsCompleted
      ? {
          label: busyLabel ?? label,
          onAction: () => void submit(),
          disabled: notReady || !path || (path === "comgate-session" && !comgateRedirect),
          busy: Boolean(busy),
          testId: "submit-order-button",
        }
      : null
  )

  /* ── Poznámka k objednávce (dřív krok `note`) ── */
  const showNote = maBezneZbozi(cart?.items) || !maZakazku(cart?.items)

  const otazka = copyText(kroky, "souhrn.otazka")
  const veta = copyText(kroky, "souhrn.text")

  if (!previousStepsCompleted) {
    const missing = !cart.shipping_address
      ? { href: "/checkout?step=address", label: "Doplnit kontakt a adresu" }
      : cartNeedsShipping(cart) && !(cart.shipping_methods?.length ?? 0)
        ? { href: "/checkout?step=delivery", label: "Vybrat dopravu" }
        : { href: "/checkout?step=payment", label: "Vybrat platbu" }
    return (
      <section className={s.step} aria-labelledby="fom-step-souhrn">
        <StepHead num="05" title="Souhrn" titleId="fom-step-souhrn" lead="Ještě něco chybí.">
          Než objednávku zkontroluješ, doplň prosím předchozí kroky.
        </StepHead>
        <LocalizedClientLink href={missing.href} className={r.missing}>
          {missing.label} <Arrow />
        </LocalizedClientLink>
      </section>
    )
  }

  const address = cart.shipping_address
  const shippingMethod = cart.shipping_methods?.at(-1)
  const pickupPoint = pickupPointLabel(cart.metadata as Record<string, unknown>)
  const lines = ((cart.items ?? []) as any[]).filter((item) => !isDobirkaFeeLine(item) && !isPackagingLine(item))
  const count = lines.reduce((sum, item) => sum + Number(item.quantity ?? 0), 0)
  const kus = count === 1 ? "kus" : count >= 2 && count <= 4 ? "kusy" : "kusů"
  const ico = cart.metadata?.firma_ico ? String(cart.metadata.firma_ico) : null
  const dic = cart.metadata?.firma_dic ? String(cart.metadata.firma_dic) : null
  const deposit =
    productionMode?.has_made_to_order && chargeNow > 0
      ? {
          goodsNow: productionMode.production_only?.always_now ?? 0,
          goodsLabel:
            productionMode.production_only?.has_plain_goods === false
              ? "Balné"
              : (productionMode.production_only?.postage_now ?? 1) > 0
                ? "Zboží a doprava"
                : "Ostatní zboží",
          depositNow: Math.max(0, chargeNow - (productionMode.production_only?.always_now ?? 0)),
          parcel: parcelNote(productionMode),
        }
      : null

  return (
    <section className={s.step} aria-labelledby="fom-step-souhrn">
      <StepHead
        num="05"
        title="Souhrn"
        titleId="fom-step-souhrn"
        lead={<span {...otazka.attrs}>{otazka.text}</span>}
      >
        <span {...veta.attrs}>{veta.text}</span>
      </StepHead>

      <div className={r.rev}>
        <div className={r.rb}>
          <header>
            <i>02</i>Kontakt
            <LocalizedClientLink href="/checkout?step=address">Změnit</LocalizedClientLink>
          </header>
          <b>
            {address?.first_name} {address?.last_name}
          </b>
          <small>{[cart.email, address?.phone].filter(Boolean).join(" · ")}</small>
          {address?.company ? (
            <small data-testid="summary-company">
              {address.company}
              {ico ? ` · IČO ${ico}` : ""}
              {dic ? ` · DIČ ${dic}` : ""}
            </small>
          ) : null}
        </div>
        <div className={r.rb}>
          <header>
            <i>03</i>Doručení
            <LocalizedClientLink href="/checkout?step=delivery">Změnit</LocalizedClientLink>
          </header>
          {shippingMethod ? (
            <b>
              {shippingMethod.name} ·{" "}
              {Number(shippingMethod.total ?? shippingMethod.amount ?? 0) === 0
                ? "zdarma"
                : money(shippingMethod.total ?? shippingMethod.amount)}
            </b>
          ) : (
            <b>Bez dopravy</b>
          )}
          {pickupPoint ? (
            <span>
              {pickupPoint}
              <small>Výdejní místo</small>
            </span>
          ) : address ? (
            <span>
              {address.address_1}
              <small>
                {address.postal_code} {address.city} · {address.country_code?.toUpperCase()}
              </small>
            </span>
          ) : null}
        </div>
        <div className={r.rb}>
          <header>
            <i>04</i>Platba
            <LocalizedClientLink href="/checkout?step=payment">Změnit</LocalizedClientLink>
          </header>
          <b data-testid="review-payment">{payment?.label ?? "Způsob platby vyberete v kroku 04"}</b>
          {payment?.note ? <small>{payment.note}</small> : null}
        </div>
        <div className={`${r.rb} ${r.items}`}>
          <header>
            <i>01</i>Košík · {count} {kus}
            <LocalizedClientLink href="/cart">Upravit</LocalizedClientLink>
          </header>
          {lines.map((item) => {
            const agreedLater = isPriceOnRequestLine(item)
            return (
              <p key={item.id}>
                <span>
                  {item.quantity}× {item.product_title ?? item.title}
                  {item.variant_title ? <small>{item.variant_title}</small> : null}
                </span>
                <b>{agreedLater ? PRICE_ON_REQUEST_LINE_LABEL : money(item.total)}</b>
              </p>
            )
          })}
        </div>
      </div>

      {deposit ? (
        <dl className={r.plan} data-testid="recap-deposit">
          <div className={r.planNow}>
            <dt>Zaplatíte teď</dt>
            <dd>{money(chargeNow)}</dd>
          </div>
          {deposit.goodsNow > 0.005 && deposit.depositNow > 0.005 ? (
            <>
              <div>
                <dt>
                  {deposit.goodsLabel} <span>celou cenu</span>
                </dt>
                <dd>{money(deposit.goodsNow)}</dd>
              </div>
              <div>
                <dt>
                  Zakázková výroba <span>jen záloha</span>
                </dt>
                <dd>{money(deposit.depositNow)}</dd>
              </div>
            </>
          ) : null}
          {outstanding > 0.005 ? (
            <div>
              <dt>Po dokončení zakázky</dt>
              <dd>{money(outstanding)}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {deposit && outstanding > 0.005 && deposit.parcel ? (
        <p className={r.sideNote} data-testid="recap-parcel-note">
          {deposit.parcel}
        </p>
      ) : null}

      {showNote ? <CustomerNote cart={cart} kroky={kroky} /> : null}

      <div className={r.legal}>
        <PreContractInfo cart={cart} payment={payment} leadTimes={leadTimes} productionMode={productionMode} />
      </div>

      <div ref={consentRef}>
        <Consent
          accepted={accepted}
          onAcceptedChange={(value) => {
            setAccepted(value)
            setError(null)
          }}
          madeToOrderItems={ackItems}
          madeToOrderAcks={madeToOrderAcks}
          onMadeToOrderAckChange={(itemId, checked) => {
            setMadeToOrderAcks((current) => ({
              ...current,
              [itemId]: checked ? new Date().toISOString() : undefined,
            }))
            setError(null)
          }}
          invalidTerms={tried && !accepted}
          invalidAcks={tried && !madeToOrderOk}
        />
      </div>

      <div id={ORDER_BLOCK_ID} className={r.order}>
        {vacationNotice ? (
          <p className={f.notice} data-testid="vacation-notice">
            {vacationNotice}
          </p>
        ) : null}
        {!allCommissionsComplete ? <p className={f.notice}>{COMMISSION_GATE_HINT}</p> : null}
        {tried && gateHint ? (
          <p className={r.gateHint} role="alert">
            {gateHint}
          </p>
        ) : null}
        {note ? (
          <p className={r.payNote} data-testid="submit-order-note">
            {note}
          </p>
        ) : null}
        {error ? (
          <p className={f.formError} role="alert" data-testid="order-error-message">
            {error}
          </p>
        ) : null}
      </div>

      {busy ? (
        <div className={r.paying} role="status" aria-live="polite">
          <div className={r.payingNote}>
            <small>{busy === "redirect" ? "Platební brána ComGate" : "Objednávka"}</small>
            <span>{busy === "redirect" ? "Přesměrováváme k platbě…" : "Odesíláme objednávku…"}</span>
            <div className={r.bar}>
              <i />
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}

/**
 * Nepovinná poznámka k objednávce (`customer_note` v metadatech košíku;
 * admin ji ukáže jako „Poznámka od zákazníka"). Ukládá se chvíli po
 * posledním úhozu a při opuštění pole — stará pokladna, `note-step`.
 * Prázdná hodnota se zapisuje taky: Medusa metadata slučuje.
 */
function CustomerNote({ cart, kroky }: { cart: any; kroky?: CopyBlock }) {
  const saved = typeof cart?.metadata?.[CUSTOMER_NOTE_KEY] === "string" ? (cart.metadata[CUSTOMER_NOTE_KEY] as string) : ""
  const [text, setText] = useState(saved)
  const [state, setState] = useState<"ulozeno" | "uklada" | "chyba" | null>(null)
  const last = useRef(saved)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const placeholder = copyText(kroky, "souhrn.poznamka")

  const save = async (value: string) => {
    const clean = value.slice(0, CUSTOMER_NOTE_MAX)
    if (clean === last.current) return
    setState("uklada")
    try {
      await updateCart({ metadata: { [CUSTOMER_NOTE_KEY]: clean } })
      last.current = clean
      setState("ulozeno")
    } catch {
      setState("chyba")
    }
  }

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    []
  )

  return (
    <div className={`${f.fd} ${r.note}`}>
      <label htmlFor="fom-customer-note">
        Poznámka<em>nepovinné</em>
      </label>
      <textarea
        id="fom-customer-note"
        value={text}
        maxLength={CUSTOMER_NOTE_MAX}
        placeholder={placeholder.text}
        onChange={(event) => {
          const value = event.currentTarget.value
          setText(value)
          setState(null)
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => void save(value), 800)
        }}
        onBlur={() => void save(text)}
        rows={4}
        data-testid="checkout-customer-note"
      />
      <span className={r.noteMeta} aria-live="polite">
        <span>
          {state === "uklada"
            ? "Ukládám…"
            : state === "ulozeno"
              ? "Uloženo."
              : state === "chyba"
                ? "Poznámku se nepodařilo uložit — zkuste to prosím znovu."
                : ""}
        </span>
        <span>
          {text.length} / {CUSTOMER_NOTE_MAX}
        </span>
      </span>
    </div>
  )
}
