"use client"

import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useEffect, useMemo, useState } from "react"

import {
  isComgate,
  isDobirkaPayment,
  isPickupPayment,
  isRetiredPayment,
  paymentInfoMap,
} from "@lib/constants"
import { EditableText, TextSlot } from "@c3studium/valecms/texts"
import { initiatePaymentSession, syncPaymentChoice } from "@lib/data/cart"
import { selectProductionPaymentMode } from "@lib/data/made-to-order-actions"
import { useLegalFacts } from "@lib/legal/facts-context"
import {
  fromComgateOptionId,
  getComgateMethodLogo,
  legacyComgateOptionForMethod,
  toComgateOptionId,
  type ComgatePaymentMethod,
} from "@lib/util/comgate"
import { isDobirkaFeeLine } from "@lib/util/dobirka"
import type { ProductionPaymentMode } from "@lib/util/made-to-order"
import { rememberLastPaymentMethod } from "@lib/util/payment-preference"
import { isZeroChargeCart, zeroChargeCopy } from "@lib/util/price-on-request"
import type { CopyBlock } from "@lib/util/site-copy"
import { chargeSplit } from "@modules/checkout/components/pre-contract-info"
import ProductionPaymentModeChoice from "@modules/checkout/components/production-payment-mode"
import { useContactDialog } from "@modules/layout/ContactDialog"

import { copyText, StepHead, useStepAction } from "./ui"
import p from "./pay.module.scss"
import f from "./form.module.scss"
import s from "./style.module.scss"

type Group = "card" | "wallet" | "bank"
type GroupMethod = ComgatePaymentMethod & { optionId: string; group: Group }

const GROUPS: Record<Group, { title: string; detail: string }> = {
  card: { title: "Platební karta", detail: "Visa, Mastercard a další karty" },
  wallet: { title: "Apple / Google Pay", detail: "Rychlá platba uloženou peněženkou" },
  bank: { title: "Platba přes banku", detail: "Okamžitý převod — vyber svou banku" },
}
const GROUP_ORDER: Group[] = ["card", "wallet", "bank"]

/* Když ComGate seznam metod nevrátí, nabídnou se tyhle (stará pokladna). */
const blank = { logo: "", logo_120c: "", logo_240: "", logo_240c: "", logo_150s: "", logo_100s: "" }
const FALLBACK_METHODS: ComgatePaymentMethod[] = [
  { id: "CARD_ALL", group: "CARD", groupLabel: "Platba kartou", name: "Platební karta", name_short: "Platební karta", description: "Visa, Mastercard a další podporované karty", ...blank },
  { id: "APPLEPAY_REDIRECT", group: "CARD", groupLabel: "Mobilní peněženka", name: "Apple Pay", name_short: "Apple Pay", description: "Potvrdíte přes Face ID nebo Touch ID", ...blank },
  { id: "GOOGLEPAY_REDIRECT", group: "CARD", groupLabel: "Mobilní peněženka", name: "Google Pay", name_short: "Google Pay", description: "Rychle potvrdíte přes Google účet", ...blank },
  { id: "BANK_ALL", group: "BANK", groupLabel: "Bankovní převod", name: "Ostatní banky", name_short: "Ostatní banky", description: "Banku si vyberete v zabezpečené bráně ComGate", ...blank },
]

/* Apple/Google Pay mají u ComGate skupinu CARD — vlastní dlaždice. Odložené
   platby a splátky se nenabízejí (karta = jen karta). */
const groupOf = (method: ComgatePaymentMethod): Group | null => {
  const id = method.id.toUpperCase()
  const group = method.group.toUpperCase()
  if (id.includes("APPLE") || id.includes("GOOGLE")) return "wallet"
  if (group === "BANK" || id.startsWith("BANK_")) return "bank"
  if (group === "CARD") return "card"
  return null
}
const expandable = (group: Group, count: number) => count > 1 || (group === "wallet" && count >= 1)
const fold = (value: string) =>
  value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase("cs")
const isOtherBank = (method: ComgatePaymentMethod) =>
  method.id.includes("OTHER") || fold(method.name_short || method.name).includes("ostatni")
const legacyMethodId = (optionId: string) =>
  ({
    pp_comgate_card: "CARD_ALL",
    pp_comgate_applepay: "APPLEPAY_REDIRECT",
    pp_comgate_googlepay: "GOOGLEPAY_REDIRECT",
    pp_comgate_bank: "BANK_ALL",
  })[optionId] ?? ""

/**
 * 04 Platba — dlaždice `.pay` prototypu (karta · peněženka · banka · dobírka
 * nebo platba při vyzvednutí).
 *
 * Logika ze staré pokladny (`components/payment` + `comgate-payment-selector`):
 * ComGate se tady jen VYBÍRÁ a volba (`?method=`) jde do Souhrnu — platební
 * relace vzniká až tlačítkem „Objednávka zavazující k platbě" po souhlasu.
 * Ostatní způsoby (osobní odběr, dobírka, testovací) zakládají relaci hned.
 * Zakázka: nejdřív kolik zaplatit teď (záloha / celek / vlastní), pak čím —
 * a jen předem (ComGate). Objednávka za 0 (cena po domluvě, poukaz) platbu
 * nepotřebuje.
 */
export default function PaymentStep({
  cart,
  paymentMethods,
  comgateMethods,
  hasPickupShipping,
  allowsDobirka,
  dobirkaBlockedByPickupPoint,
  dobirkaPaused,
  dobirkaFeeCzk,
  productionMode,
  kroky,
}: {
  cart: any
  paymentMethods: { id: string }[]
  comgateMethods: ComgatePaymentMethod[]
  hasPickupShipping: boolean
  allowsDobirka: boolean
  dobirkaBlockedByPickupPoint: boolean
  dobirkaPaused: boolean
  dobirkaFeeCzk: number
  productionMode: ProductionPaymentMode | null
  kroky?: CopyBlock
}) {
  const facts = useLegalFacts()
  const contact = useContactDialog()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  const activeSession = cart.payment_collection?.payment_sessions?.find(
    (session: any) => session.status === "pending"
  )
  const activeComgateMethod = String(activeSession?.data?.method || "")

  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [flag, setFlag] = useState(false)
  const [selected, setSelected] = useState<string>(() => {
    if (isComgate(activeSession?.provider_id)) {
      return comgateMethods.some((method) => method.id === activeComgateMethod)
        ? toComgateOptionId(activeComgateMethod)
        : legacyComgateOptionForMethod(activeComgateMethod)
    }
    // Volba z dřívějška v adrese (návrat ze Souhrnu).
    const fromUrl = searchParams.get("method")
    return fromUrl || activeSession?.provider_id || ""
  })

  /* Zakázka: záloha je povinná a platí se předem — odběr ani dobírka ji
     nepokryjí, zbývá jen ComGate. */
  const depositByCard = Boolean(productionMode?.has_made_to_order)
  const zeroCharge = isZeroChargeCart(cart, chargeSplit(productionMode, cart?.total ?? 0).now)
  const zeroCopy = zeroChargeCopy(cart)
  const paidByGiftcard = cart?.gift_cards?.length > 0 && cart?.total === 0
  const hasComgate = paymentMethods.some((method) => isComgate(method.id))

  /* Ostatní způsoby platby — podle dopravy, zboží a země. */
  const otherMethods = useMemo(
    () =>
      paymentMethods.filter(
        (provider) =>
          !isComgate(provider.id) &&
          !isRetiredPayment(provider.id) &&
          ((hasPickupShipping && !depositByCard) || !isPickupPayment(provider.id)) &&
          ((allowsDobirka && !depositByCard) || !isDobirkaPayment(provider.id))
      ),
    [paymentMethods, hasPickupShipping, allowsDobirka, depositByCard]
  )

  /* Volba, která už neplatí (změna dopravy, zakázka…), se zruší. */
  useEffect(() => {
    const blockedForDeposit =
      depositByCard && (isPickupPayment(selected) || isDobirkaPayment(selected))
    if (
      (!hasPickupShipping && isPickupPayment(selected)) ||
      (!allowsDobirka && isDobirkaPayment(selected)) ||
      blockedForDeposit
    ) {
      setSelected("")
    }
  }, [hasPickupShipping, allowsDobirka, selected, depositByCard])

  /* ComGate metody po dlaždicích. */
  const methods = useMemo<GroupMethod[]>(
    () =>
      (comgateMethods.length ? comgateMethods : FALLBACK_METHODS).flatMap((method) => {
        const group = groupOf(method)
        return group ? [{ ...method, optionId: toComgateOptionId(method.id), group }] : []
      }),
    [comgateMethods]
  )
  const selectedMethodId = fromComgateOptionId(selected) || legacyMethodId(selected)
  const selectedMethod =
    methods.find((method) => method.id === selectedMethodId) ||
    methods.find((method) =>
      selectedMethodId === "CARD_ALL"
        ? method.group === "card"
        : selectedMethodId === "BANK_ALL"
          ? method.group === "bank" && isOtherBank(method)
          : false
    )
  const groups = GROUP_ORDER.map((group) => ({
    group,
    methods: methods.filter((method) => method.group === group),
  })).filter((entry) => entry.methods.length > 0)

  const [openGroup, setOpenGroup] = useState<Group | null>(selectedMethod?.group ?? null)
  const [bankSearch, setBankSearch] = useState("")

  const dobirkaDetail = <EditableText id="checkout.payment_1" />
  const extraDetail = (id: string) =>
    isPickupPayment(id)
      ? <EditableText id="pokladna.platba_na_miste" />
      : isDobirkaPayment(id)
        ? dobirkaFeeCzk > 0
          ? <>{dobirkaDetail} · + {dobirkaFeeCzk} Kč doběrečné</>
          : dobirkaDetail
        : "Zaplatíte v dalším kroku"

  const goReview = (method?: string | null) => {
    const params = new URLSearchParams(searchParams)
    params.set("step", "review")
    if (method) params.set("method", method)
    else params.delete("method")
    router.push(`${pathname}?${params.toString()}`, { scroll: false })
  }

  /* ComGate: volba jde do Souhrnu, relace až po souhlasu. Odchod od dobírky
     ke kartě srovná řádek doběrečného hned (jen zobrazení). */
  const continueToReview = async (optionId: string) => {
    if (isLoading || !optionId) return
    setError(null)
    rememberLastPaymentMethod(optionId)
    if ((cart?.items ?? []).some((item: any) => isDobirkaFeeLine(item))) {
      setIsLoading(true)
      try {
        await syncPaymentChoice("pp_comgate_comgate")
      } finally {
        setIsLoading(false)
      }
    }
    goReview(optionId)
  }

  /* Ostatní způsoby: relace hned (stará pokladna `setPaymentMethod`). */
  const chooseOther = async (id: string) => {
    setError(null)
    setFlag(false)
    if (id === selected) {
      // Druhý klik na zvolenou dlaždici volbu zruší (13. 11. 2026).
      setSelected("")
      return
    }
    setSelected(id)
    setOpenGroup(null)
    setIsLoading(true)
    try {
      const result = await initiatePaymentSession(cart, { provider_id: id })
      if (!result.success) setError(result.message || "Platbu se nepovedlo připravit. Zkuste to prosím znovu.")
    } finally {
      setIsLoading(false)
    }
  }

  const chooseComgate = (method: GroupMethod) => {
    if (isLoading) return
    setError(null)
    setFlag(false)
    setSelected(selectedMethod?.optionId === method.optionId ? "" : method.optionId)
  }

  const openTile = (group: Group, groupMethods: GroupMethod[]) => {
    if (isLoading) return
    if (!expandable(group, groupMethods.length)) {
      setOpenGroup(null)
      setBankSearch("")
      chooseComgate(groupMethods[0])
      return
    }
    setOpenGroup((current) => (current === group ? null : group))
    if (group !== "bank") setBankSearch("")
  }

  const submitOther = async () => {
    setIsLoading(true)
    try {
      if (activeSession?.provider_id !== selected) {
        const result = await initiatePaymentSession(cart, { provider_id: selected })
        if (!result.success) throw new Error(result.message)
      }
      rememberLastPaymentMethod(selected)
      goReview(null)
    } catch (submitError) {
      setError(
        submitError instanceof Error && submitError.message
          ? submitError.message
          : "Platbu se nepovedlo připravit. Zkuste to prosím znovu."
      )
    } finally {
      setIsLoading(false)
    }
  }

  const advance = () => {
    if (isLoading) return
    if (zeroCharge) return goReview(null)
    if (paidByGiftcard) return goReview(null)
    if (!selected) {
      setFlag(true)
      return
    }
    if (isComgate(selected) || fromComgateOptionId(selected)) return void continueToReview(selected)
    void submitOther()
  }

  useStepAction({
    label: "Pokračovat na souhrn",
    onAction: advance,
    busy: isLoading,
    testId: "submit-payment-button",
  })

  const otazka = copyText(kroky, "platba.otazka")
  const pomoc = copyText(kroky, "platba.pomoc")
  const napis = copyText(kroky, "platba.napis")
  const odpoved = copyText(kroky, "platba.odpoved")
  const intro = depositByCard ? "pokladna.platba_zaloha_kartou" : hasComgate ? "pokladna.platba_uvod" : "checkout.payment_2"
  const phone = String(facts["seller.phone"] ?? "").trim()
  const showPhone = phone && !phone.includes("DOPLNIT")

  const tileCount = (hasComgate ? groups.length : 0) + otherMethods.length
  const activeGroupMethods = groups.find((entry) => entry.group === openGroup)?.methods ?? []
  const otherBank = openGroup === "bank" ? activeGroupMethods.find(isOtherBank) : undefined
  const listed = activeGroupMethods.filter((method) => {
    if (method === otherBank) return false
    if (openGroup !== "bank" || !bankSearch.trim()) return true
    return fold(`${method.name_short} ${method.name}`).includes(fold(bankSearch.trim()))
  })
  const selectedName = selectedMethod
    ? selectedMethod.name_short || selectedMethod.name
    : selected && !fromComgateOptionId(selected)
      ? paymentInfoMap[selected]?.title ?? null
      : null

  return (
    <section className={s.step} aria-labelledby="fom-step-platba">
      <StepHead
        num="04"
        title="Platba"
        titleId="fom-step-platba"
        lead={<span {...otazka.attrs}>{otazka.text}</span>}
      >
        {zeroCharge ? zeroCopy.heading : <EditableText id={intro} />}
      </StepHead>

      {!zeroCharge && dobirkaBlockedByPickupPoint && !depositByCard ? (
        <EditableText id="pokladna.platba_balikovna_karta" as="p" className={f.notice} />
      ) : null}
      <TextSlot
        ids={["pokladna.platba_uvod", "checkout.payment_2", "pokladna.platba_balikovna_karta", "kosik.poukaz_vse", "checkout.payment_1", "pokladna.platba_na_miste"]}
        className={f.notice}
      />
      {!zeroCharge && dobirkaPaused && !depositByCard ? (
        <p className={f.notice}>
          Dobírka je teď dočasně nedostupná — zaplaťte prosím kartou nebo zvolte osobní odběr.
        </p>
      ) : null}

      {zeroCharge ? (
        <div className={f.prefill} data-testid="zero-charge-payment">
          <b>{zeroCopy.heading}</b>
          <EditableText id={zeroCopy.noteId} as="span" />
        </div>
      ) : null}

      {!zeroCharge && productionMode?.has_made_to_order ? (
        <div className={p.production}>
          <ProductionPaymentModeChoice
            initial={productionMode}
            onSelect={(mode, amount) => selectProductionPaymentMode(cart.id, mode, amount)}
          />
        </div>
      ) : null}

      {paidByGiftcard && !zeroCharge ? (
        <div className={f.prefill}>
          <b>Způsob platby</b>
          <span>Dárkový poukaz</span>
        </div>
      ) : null}

      {!zeroCharge && !paidByGiftcard && tileCount > 0 ? (
        <>
          <div
            className={[p.pay, flag ? p.err : ""].filter(Boolean).join(" ")}
            data-count={tileCount}
            role="group"
            aria-label="Způsob platby"
          >
            {hasComgate &&
              groups.map(({ group, methods: groupMethods }, index) => {
                const isExpandable = expandable(group, groupMethods.length)
                const on = selectedMethod?.group === group
                return (
                  <button
                    key={group}
                    type="button"
                    className={[p.pc, on ? p.on : "", openGroup === group ? p.open : ""].filter(Boolean).join(" ")}
                    aria-pressed={isExpandable ? undefined : on}
                    aria-expanded={isExpandable ? openGroup === group : undefined}
                    onClick={() => openTile(group, groupMethods)}
                    disabled={isLoading}
                    data-testid={`payment-group-${group}`}
                  >
                    <span className={p.tp}>
                      <span className={p.n}>{String(index + 1).padStart(2, "0")}</span>
                      <span className={p.chips} aria-hidden="true">
                        {chipsFor(group, groupMethods)}
                        <i>
                          <span>{isExpandable ? (openGroup === group ? "−" : "+") : "+"}</span>
                        </i>
                      </span>
                    </span>
                    <b>{GROUPS[group].title}</b>
                    <small>
                      {on && selectedMethod && isExpandable
                        ? `Vybráno: ${selectedMethod.name_short || selectedMethod.name}`
                        : GROUPS[group].detail}
                    </small>
                  </button>
                )
              })}
            {otherMethods.map((provider, index) => {
              const on = selected === provider.id
              return (
                <button
                  key={provider.id}
                  type="button"
                  className={[p.pc, on ? p.on : ""].filter(Boolean).join(" ")}
                  aria-pressed={on}
                  onClick={() => void chooseOther(provider.id)}
                  disabled={isLoading}
                  data-testid={`payment-option-${provider.id}`}
                >
                  <span className={p.tp}>
                    <span className={p.n}>
                      {String((hasComgate ? groups.length : 0) + index + 1).padStart(2, "0")}
                    </span>
                    <span className={p.chips} aria-hidden="true">
                      {isDobirkaPayment(provider.id) && dobirkaFeeCzk > 0 ? <em>+{dobirkaFeeCzk} Kč</em> : null}
                      <i>
                        <span>+</span>
                      </i>
                    </span>
                  </span>
                  <b>{paymentInfoMap[provider.id]?.title ?? provider.id}</b>
                  <small>{extraDetail(provider.id)}</small>
                </button>
              )
            })}
          </div>

          {hasComgate && openGroup && expandable(openGroup, activeGroupMethods.length) ? (
            <div className={p.picker}>
              <div className={p.pickerHead}>
                <span>{openGroup === "bank" ? "Vyber banku" : GROUPS[openGroup].title}</span>
                <small>
                  {activeGroupMethods.length}{" "}
                  {activeGroupMethods.length === 1
                    ? "možnost"
                    : activeGroupMethods.length < 5
                      ? "možnosti"
                      : "možností"}
                </small>
              </div>
              {openGroup === "bank" ? (
                <input
                  className={p.search}
                  type="search"
                  value={bankSearch}
                  onChange={(event) => setBankSearch(event.target.value)}
                  placeholder="Hledej banku…"
                  aria-label="Hledat banku"
                  autoComplete="off"
                />
              ) : null}
              <div className={p.list}>
                {listed.map((method) => (
                  <button
                    key={method.id}
                    type="button"
                    aria-pressed={selectedMethod?.optionId === method.optionId}
                    onClick={() => chooseComgate(method)}
                    disabled={isLoading}
                  >
                    <MethodLogo method={method} />
                    <span>{method.name_short || method.name}</span>
                    {selectedMethod?.optionId === method.optionId ? <small>✓ vybráno</small> : null}
                  </button>
                ))}
                {!listed.length ? (
                  <p className={p.none}>Takovou banku nemáme. Zkuste volbu „Ostatní banky“.</p>
                ) : null}
                {otherBank ? (
                  <button
                    type="button"
                    aria-pressed={selectedMethod?.optionId === otherBank.optionId}
                    onClick={() => chooseComgate(otherBank)}
                    disabled={isLoading}
                  >
                    <MethodLogo method={otherBank} />
                    <span>
                      Ostatní banky <small>Banku si vyberete v zabezpečené bráně</small>
                    </span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {selectedName ? (
            <p className={p.chosen} aria-live="polite">
              Vybráno: <b>{selectedName}</b>
            </p>
          ) : null}
          {flag ? (
            <p className={f.formError} role="alert">
              Vyber prosím způsob platby.
            </p>
          ) : null}
        </>
      ) : null}

      {isLoading && fromComgateOptionId(selected) ? (
        <p className={p.status} aria-live="polite">
          Připravujeme shrnutí objednávky…
        </p>
      ) : null}
      {error ? (
        <p className={f.formError} role="alert" data-testid="payment-method-error-message">
          {error}
        </p>
      ) : null}

      <p className={p.help}>
        <span {...pomoc.attrs}>{pomoc.text}</span>{" "}
        <button type="button" onClick={() => contact.open("Objednávka")} {...napis.attrs}>
          {napis.text}
        </button>{" "}
        <span {...odpoved.attrs}>{odpoved.text}</span>
        {showPhone ? (
          <>
            {" "}
            Nebo zavolej: <a href={`tel:${phone.replace(/[^\d+]/g, "")}`}>{phone}</a>
          </>
        ) : null}
      </p>
    </section>
  )
}

/** Štítky v rohu dlaždice (`.chips` prototypu). */
function chipsFor(group: Group, methods: GroupMethod[]) {
  if (group === "card") {
    return (
      <>
        <em>VISA</em>
        <em>MC</em>
      </>
    )
  }
  if (group === "wallet") {
    return methods.slice(0, 2).map((method) => (
      <em key={method.id}>{method.id.toUpperCase().includes("APPLE") ? "APPLE PAY" : "G PAY"}</em>
    ))
  }
  return methods
    .filter((method) => !isOtherBank(method))
    .slice(0, 3)
    .map((method) => {
      const logo = getComgateMethodLogo(method)
      return (
        <em key={method.id}>
          {logo ? <img src={logo} alt="" decoding="async" /> : (method.name_short || method.name).slice(0, 4)}
        </em>
      )
    })
}

function MethodLogo({ method }: { method: ComgatePaymentMethod }) {
  const logo = getComgateMethodLogo(method)
  return (
    <span className={p.logo} aria-hidden="true">
      {logo ? <img src={logo} alt="" decoding="async" /> : (method.name_short || method.name || "P").slice(0, 1)}
    </span>
  )
}
