"use client"

import { RadioGroup } from "@headlessui/react"
import { cartNeedsShipping } from "@lib/util/needs-shipping"
import {
  isComgate,
  isDobirkaPayment,
  isManual,
  isPickupPayment,
  isRetiredPayment,
  paymentInfoMap,
} from "@lib/constants"
import {
  isZeroChargeCart,
  zeroChargeCopy,
} from "@lib/util/price-on-request"
import { initiatePaymentSession, syncPaymentChoice } from "@lib/data/cart"
import { isDobirkaFeeLine } from "@lib/util/dobirka"
import {
  legacyComgateOptionForMethod,
  toComgateOptionId,
  type ComgatePaymentMethod,
} from "@lib/util/comgate"
import {
  readLastPaymentMethod,
  rememberLastPaymentMethod,
} from "@lib/util/payment-preference"
import { CheckCircleSolid, CreditCard } from "@medusajs/icons"
import { Container, Text, clx } from "@medusajs/ui"
import PremiumActionButton from "@modules/common/components/premium-action-button"
import ErrorMessage from "@modules/checkout/components/error-message"
import PomocTelefonem from "@modules/checkout/components/pomoc-telefonem"
import PaymentContainer from "@modules/checkout/components/payment-container"
import ComgatePaymentSelector, {
  type ExtraPaymentOption,
} from "@modules/common/components/comgate-payment-selector"
import ProductionPaymentModeChoice from "@modules/checkout/components/production-payment-mode"
import { chargeSplit } from "@modules/checkout/components/pre-contract-info"
import { selectProductionPaymentMode } from "@lib/data/made-to-order-actions"
import type { ProductionPaymentMode } from "@lib/util/made-to-order"
import Divider from "@modules/common/components/divider"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { useCopyBlock } from "@modules/common/components/cms-text/copy-context"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useTexty } from "@lib/context/texty"

import styles from "./style.module.scss"
import NavodTip from "@modules/common/components/navod-tip"

/** Pokladna nic nevybírá za zákazníka (13. 11. 2026). */
const AUTOMATICKY_VYBER_VYPNUT = true

const Payment = ({
  cart,
  availablePaymentMethods,
  comgateMethods,
  hasPickupShipping = false,
  allowsDobirka = false,
  dobirkaBlockedByPickupPoint = false,
  dobirkaPaused = false,
  dobirkaFeeCzk = 0,
  productionMode,
}: {
  cart: any
  availablePaymentMethods: any[]
  comgateMethods: ComgatePaymentMethod[]
  /** Decided by the checkout form, which can see the fulfilment provider of the chosen option. */
  hasPickupShipping?: boolean
  /** All three dobírka conditions hold: every piece allows it, ČP carriage, Czech address. */
  allowsDobirka?: boolean
  /** Dobírka by šla (zboží, země), ale doprava je Balíkovna — tam jen předem kartou. */
  dobirkaBlockedByPickupPoint?: boolean
  /** Dobírka dočasně vypnutá v administraci — zákazník se dozví proč chybí. */
  dobirkaPaused?: boolean
  /** Doběrečné from the admin setting — shown next to the tile; 0 hides it. */
  dobirkaFeeCzk?: number
  /** Zakázková výroba: kolik zaplatit teď. Volba se dělá TADY (ne v Přehledu). */
  productionMode?: ProductionPaymentMode | null
}) => {
  /* Z CMS (`pokladna.kroky`) jen otázka nad výběrem; věty o tom, kdy a jak
     se platí, se mění v administraci (Texty obchodu). */
  const steps = useCopyBlock("pokladna.kroky")
  const texty = useTexty()
  const activeSession = cart.payment_collection?.payment_sessions?.find(
    (paymentSession: any) => paymentSession.status === "pending"
  )
  const activeComgateMethod = String(activeSession?.data?.method || "")

  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState(() => {
    if (isComgate(activeSession?.provider_id)) {
      return comgateMethods.some((method) => method.id === activeComgateMethod)
        ? toComgateOptionId(activeComgateMethod)
        : legacyComgateOptionForMethod(activeComgateMethod)
    }
    return activeSession?.provider_id ?? ""
  })

  /*
   * U ZAKÁZKY je záloha POVINNÁ a platí se PŘEDEM (ComGate) — i při osobním
   * odběru. „Zaplatíte při vyzvednutí" i dobírka zálohu nepokryjí (platilo by se
   * až později/na místě), proto se u zakázky nenabízejí a na zálohu zbývá jen
   * ComGate (karta / peněženka / banka). Doplatek u odběru se vyrovná na místě,
   * balík dál dobírkou. Osobní odběr jako DORUČENÍ zůstává — mění se jen platba.
   */
  const depositByCard = Boolean(productionMode?.has_made_to_order)

  /*
   * Cena po domluvě a k úhradě 0: ComGate 0 Kč nevezme a kartu tu chtít nemá
   * smysl — relace `pp_system_default` a rovnou do Přehledu. Jakmile je
   * k úhradě víc (běžné zboží), platí se normálně kartou jako u zakázky.
   *
   * Rozhoduje částka spočítaná serverem, ne součet košíku. Od 6. 11. 2026 si
   * i kus s cenou po domluvě vybírá dopravu, a poštovné v takovém košíku padá
   * do doplatku — zvolená Česká pošta tedy `cart.total` zvedne, ale k úhradě
   * je pořád nula. Bez toho by pokladna poslala ComGate platbu za 0 Kč.
   */
  const zeroCharge = isZeroChargeCart(
    cart,
    chargeSplit(productionMode, cart?.total ?? 0).now
  )
  const zeroCopy = zeroChargeCopy(cart)

  /*
   * "Zaplatím při vyzvednutí" exists only for Osobní odběr — the customer collects from the
   * workshop and pays there. It is not dobírka and must never be offered for a carrier
   * shipment, so it is filtered out unless collection is the chosen delivery.
   */
  const nonComgatePaymentMethods = useMemo(
    () =>
      availablePaymentMethods.filter(
        (provider) =>
          !isComgate(provider.id) &&
          // The backend still lists a provider left over from a rename; a session on it
          // fails, so offering it only ever gives the customer a dead end.
          !isRetiredPayment(provider.id) &&
          ((hasPickupShipping && !depositByCard) || !isPickupPayment(provider.id)) &&
          // Dobírka is opt-in per product, Česká pošta only, Czechia only.
          ((allowsDobirka && !depositByCard) || !isDobirkaPayment(provider.id))
      ),
    [availablePaymentMethods, hasPickupShipping, allowsDobirka, depositByCard]
  )

  /*
   * Whatever is left after ComGate becomes a tile in ComGate's own grid. The copy comes from
   * here rather than the old shared container, which described every method as "Visa,
   * Mastercard a další podporované karty" — including pay-on-collection, where no card is
   * involved and the money changes hands in the workshop.
   */
  // Dobírka jen na adresu (Balíkovna ji nemá) — peníze vybere doručovatel.
  const dobirkaDetail = texty["checkout.payment_1"]

  const extraPaymentOptions = useMemo<ExtraPaymentOption[]>(
    () =>
      nonComgatePaymentMethods.map((provider) => ({
        id: provider.id,
        title: paymentInfoMap[provider.id]?.title ?? provider.id,
        detail: isPickupPayment(provider.id)
          ? texty["pokladna.platba_na_miste"]
          : isDobirkaPayment(provider.id)
          ? dobirkaFeeCzk > 0
            ? // The surcharge, said up front — the amount comes from the
              // admin setting, never from a constant in this file.
              `${dobirkaDetail} · + ${dobirkaFeeCzk} Kč doběrečné`
            : dobirkaDetail
          : "Zaplatíte v dalším kroku",
        logo: paymentInfoMap[provider.id]?.icon,
      })),
    [nonComgatePaymentMethods, dobirkaFeeCzk, dobirkaDetail]
  )

  // Switching away from Osobní odběr must clear a pickup payment already chosen.
  // U zakázky stejně tak smaž už zvolený odběr/dobírku — zálohu platit nemůžou.
  // Stejně tak dobírka, která už nejde (výdejna změněná na box, jiná země…) —
  // jinak by zůstala zvolená, i když dlaždice zmizela.
  useEffect(() => {
    const blockedForDeposit =
      depositByCard &&
      (isPickupPayment(selectedPaymentMethod) ||
        isDobirkaPayment(selectedPaymentMethod))
    if (
      (!hasPickupShipping && isPickupPayment(selectedPaymentMethod)) ||
      (!allowsDobirka && isDobirkaPayment(selectedPaymentMethod)) ||
      blockedForDeposit
    ) {
      setSelectedPaymentMethod("")
    }
  }, [hasPickupShipping, allowsDobirka, selectedPaymentMethod, depositByCard])

  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const isOpen = searchParams.get("step") === "payment"
  const hasComgate = availablePaymentMethods.some((method) =>
    isComgate(method.id)
  )

  /* The method this browser paid with last time, restored as a preselection
     after mount (localStorage is client-only; gating the selector's render on
     `restored` keeps server and client HTML identical). Only restored when the
     stored method is actually on offer right now — dobírka/pickup ids pass
     through `nonComgatePaymentMethods`, which already encodes their rules.
     A session in flight always wins over the memory. */
  const [restored, setRestored] = useState(false)
  useEffect(() => {
    /* Vypnuto (13. 11. 2026, vývojář): minulá platba se už nepředvybírá —
       zákazník platbu zvolí a potvrdí sám. Rozběhnutá relace (current) zůstává. */
    if (AUTOMATICKY_VYBER_VYPNUT) {
      setRestored(true)
      return
    }
    setSelectedPaymentMethod((current: string) => {
      if (current) return current
      const stored = readLastPaymentMethod()
      if (!stored) return current
      if (isComgate(stored)) return hasComgate ? stored : current
      return nonComgatePaymentMethods.some((provider) => provider.id === stored)
        ? stored
        : current
    })
    setRestored(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* No ComGate and exactly one other way to pay → no decision to make;
     preselect it. The tile stays visible and the customer still confirms. */
  useEffect(() => {
    if (AUTOMATICKY_VYBER_VYPNUT) return
    if (!restored || hasComgate || selectedPaymentMethod) return
    if (nonComgatePaymentMethods.length === 1) {
      setSelectedPaymentMethod(nonComgatePaymentMethods[0].id)
    }
  }, [restored, hasComgate, selectedPaymentMethod, nonComgatePaymentMethods])

  const paidByGiftcard =
    cart?.gift_cards && cart?.gift_cards?.length > 0 && cart?.total === 0
  const paymentReady =
    (activeSession &&
      (!cartNeedsShipping(cart as any) || (cart?.shipping_methods?.length ?? 0) !== 0)) ||
    paidByGiftcard

  const createQueryString = useCallback(
    (name: string, value: string) => {
      const params = new URLSearchParams(searchParams)
      params.set(name, value)
      return params.toString()
    },
    [searchParams]
  )

  const handleEdit = () => {
    router.push(pathname + "?" + createQueryString("step", "payment"), {
      scroll: false,
    })
  }

  /**
   * Picking a ComGate method no longer goes to the bank. It carries the choice to the Review
   * step, where the customer sees the recap and gives consent; the payment session is created
   * there, from the final action. Consent has to exist before the payment does.
   */
  const continueToReview = async (optionId: string) => {
    if (isLoading || !optionId) return

    setSelectedPaymentMethod(optionId)
    setError(null)
    // The choice carried through to the recap — remember it for next time.
    rememberLastPaymentMethod(optionId)

    /*
     * Switching away from dobírka towards a card: the fee line must leave the
     * recap NOW, not at the gateway click (the card session is created only
     * from the final button, after consent). Display sync only — the server
     * enforces the fee regardless at session creation and completion.
     */
    if ((cart?.items ?? []).some((item: any) => isDobirkaFeeLine(item))) {
      setIsLoading(true)
      try {
        await syncPaymentChoice("pp_comgate_comgate")
      } finally {
        setIsLoading(false)
      }
    }

    const params = new URLSearchParams(searchParams)
    params.set("step", "review")
    params.set("method", optionId)
    router.push(`${pathname}?${params.toString()}`, { scroll: false })
  }

  const selectComgate = (optionId: string) => {
    if (isLoading) return
    setSelectedPaymentMethod(optionId)
    setError(null)
  }

  const setPaymentMethod = async (method: string) => {
    setError(null)
    setSelectedPaymentMethod(method)

    if (isComgate(method)) {
      continueToReview(method)
      return
    }

    const result = await initiatePaymentSession(cart, { provider_id: method })

    if (!result.success) {
      setError(result.message || "Platbu se nepovedlo připravit. Zkuste to prosím znovu.")
    }
  }

  /* Objednávka za 0 Kč: rovnou do Přehledu (bez `?method=`). Relaci
     `pp_system_default` zakládá až tlačítko odeslání (PaymentButton
     `zeroCharge`) — backend ji u zakázky bez vyplněného zadání odmítne
     a zadání se píše až v Přehledu, stejně jako u platby kartou. */
  const continueWithoutPayment = () => {
    setError(null)
    const params = new URLSearchParams(searchParams)
    params.set("step", "review")
    params.delete("method")
    router.push(`${pathname}?${params.toString()}`, { scroll: false })
  }

  const handleSubmit = async () => {
    if (paidByGiftcard) {
      router.push(pathname + "?" + createQueryString("step", "review"), {
        scroll: false,
      })
      return
    }

    if (!selectedPaymentMethod || isComgate(selectedPaymentMethod)) return

    setIsLoading(true)
    try {
      const hasSelectedSession =
        activeSession?.provider_id === selectedPaymentMethod

      if (!hasSelectedSession) {
        const result = await initiatePaymentSession(cart, {
          provider_id: selectedPaymentMethod,
        })
        if (!result.success) {
          throw new Error(result.message)
        }
      }

      rememberLastPaymentMethod(selectedPaymentMethod)
      router.push(pathname + "?" + createQueryString("step", "review"), {
        scroll: false,
      })
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "Platbu se nepovedlo připravit. Zkuste to prosím znovu."
      )
    } finally {
      setIsLoading(false)
    }
  }

  useEffect(() => {
    setError(null)
  }, [isOpen])

  const activeComgateInfo = comgateMethods.find(
    (method) => method.id === activeComgateMethod
  )

  return (
    <div className={styles.root}>
      <div className={styles.headerRow}>
        <h2
          className={clx(styles.heading, {
            [styles.headingDisabled]: !isOpen && !paymentReady,
          })}
        >
          Platba
          <NavodTip tema="obchod.platba" />
          {!isOpen && paymentReady && <CheckCircleSolid />}
        </h2>
        {!isOpen && paymentReady && (
          <PremiumActionButton
            compact
            text="Upravit"
            onClickAction={handleEdit}
            className={styles.editBtn}
            data-testid="edit-delivery-button"
          />
        )}
      </div>
      <div>
        <div className={isOpen ? styles.open : styles.closed}>
          {/* Zakázková výroba: kolik zaplatit teď. Rozhodnutí patří SEM, nad
              výběr způsobu platby — zákazník nejdřív zvolí částku (záloha /
              půlka / celek / vlastní), pak teprve metodu. Volba se uloží na
              košík; Přehled i pravý souhrn ji pak jen čtou. Vykreslí se jen
              když košík zakázku opravdu obsahuje (říká API, neodhadujeme). */}
          {zeroCharge && (
            <div className={styles.methodIntro} data-testid="zero-charge-payment">
              <span>{zeroCopy.heading}</span>
              <p>{zeroCopy.note}</p>
            </div>
          )}
          {zeroCharge && (
            <div className={styles.buttonRow}>
              <PremiumActionButton
                text="Pokračovat k přehledu"
                tone="dark"
                onClickAction={continueWithoutPayment}
                className={styles.submitBtn}
                data-testid="submit-payment-button"
              />
            </div>
          )}

          {!zeroCharge && productionMode?.has_made_to_order && (
            <div className={styles.productionPayment}>
              <ProductionPaymentModeChoice
                initial={productionMode}
                onSelect={(mode, amount) =>
                  selectProductionPaymentMode(cart.id, mode, amount)
                }
              />
              <Divider className={styles.divider} />
            </div>
          )}

          {!zeroCharge && !paidByGiftcard && availablePaymentMethods?.length > 0 && (
            <>
              <div className={styles.methodIntro}>
                <span {...editableItem(steps, "platba.otazka")}>
                  {itemText(steps, "platba.otazka", "Jak chcete zaplatit?")}
                </span>
                {/* Znění z administrace (Texty obchodu); vypnuté se neukáže. */}
                {(depositByCard
                  ? texty["pokladna.platba_zaloha_kartou"]
                  : hasComgate
                    ? texty["pokladna.platba_uvod"]
                    : texty["checkout.payment_2"]) && (
                  <p>
                    {depositByCard
                      ? texty["pokladna.platba_zaloha_kartou"]
                      : hasComgate
                        ? texty["pokladna.platba_uvod"]
                        : "Platit budete bezpečně až v dalším kroku."}
                  </p>
                )}
                {dobirkaBlockedByPickupPoint && !depositByCard && (
                  <p>
                    {texty["pokladna.platba_balikovna_karta"]}</p>
                )}
                {dobirkaPaused && !depositByCard && (
                  <p>Dobírka je teď dočasně nedostupná — zaplaťte prosím kartou nebo zvolte osobní odběr.</p>
                )}
              </div>
              {/* One grid, not two lists. Osobní odběr's „Zaplatíte při vyzvednutí" joins
                  ComGate's three as the fourth tile — and only when collection is the chosen
                  delivery, so a carrier shipment still sees exactly three. */}
              {hasComgate ? (
                restored && (
                  <ComgatePaymentSelector
                    methods={comgateMethods}
                    selectedOptionId={selectedPaymentMethod}
                    onSelect={selectComgate}
                    /* Tady tlačítko NIC neodesílá — jen přenese volbu do
                       Přehledu. Objednává se až tam (§ 1826a OZ). */
                    confirmLabel="Pokračovat ke shrnutí"
                    busyLabel="Připravujeme shrnutí…"
                    onConfirm={() => continueToReview(selectedPaymentMethod)}
                    extraOptions={extraPaymentOptions}
                    onSelectExtra={(id) =>
                      /* Druhý klik na zvolenou dlaždici volbu zruší (13. 11. 2026). */
                      id === selectedPaymentMethod
                        ? setSelectedPaymentMethod("")
                        : void setPaymentMethod(id)
                    }
                    disabled={isLoading}
                    isSubmitting={isLoading}
                  />
                )
              ) : (
                nonComgatePaymentMethods.length > 0 && (
                  /* Fallback for a shop with no ComGate configured at all. */
                  <RadioGroup
                    className={styles.methodList}
                    value={selectedPaymentMethod}
                    onChange={(value: string) => void setPaymentMethod(value)}
                    aria-label="Další způsoby platby"
                  >
                    {nonComgatePaymentMethods.map((paymentMethod) => (
                      <PaymentContainer
                        key={paymentMethod.id}
                        paymentInfoMap={paymentInfoMap}
                        paymentProviderId={paymentMethod.id}
                        selectedPaymentOptionId={selectedPaymentMethod}
                        disabled={isLoading}
                      />
                    ))}
                  </RadioGroup>
                )
              )}
            </>
          )}

          {paidByGiftcard && (
            <div className={styles.colThird}>
              <Text className={styles.sectionTitle}>Způsob platby</Text>
              <Text className={styles.sectionText}>Dárkový poukaz</Text>
            </div>
          )}

          <div aria-live="polite">
            {isLoading && isComgate(selectedPaymentMethod) && (
              <p className={styles.paymentStatus}>
                Připravujeme shrnutí objednávky…
              </p>
            )}
          </div>
          {/* Outside the aria-live wrapper: ErrorMessage is its own
              role="alert" region — nesting the two double-announced errors. */}
          <ErrorMessage
            error={error}
            data-testid="payment-method-error-message"
          />

          {!zeroCharge &&
            (paidByGiftcard ||
            (selectedPaymentMethod && !isComgate(selectedPaymentMethod))) && (
            <div className={styles.buttonRow}>
              <PremiumActionButton
                text="Pokračovat k přehledu"
                tone="dark"
                onClickAction={handleSubmit}
                className={styles.submitBtn}
                data-testid="submit-payment-button"
                disabled={
                  (!selectedPaymentMethod && !paidByGiftcard) || isLoading
                }
              />
            </div>
          )}
          <PomocTelefonem />
        </div>

        <div className={isOpen ? styles.closed : styles.open}>
          {cart && paymentReady && activeSession ? (
            <div className={styles.summaryRow}>
              <div className={styles.colThird}>
                <Text className={styles.sectionTitle}>Způsob platby</Text>
                <Text className={styles.sectionText}>
                  {(zeroCharge && isManual(activeSession?.provider_id)
                    ? zeroCopy.title
                    : null) ||
                    activeComgateInfo?.name_short ||
                    activeComgateInfo?.name ||
                    paymentInfoMap[activeSession?.provider_id]?.title ||
                    activeSession?.provider_id}
                </Text>
              </div>
              <div className={styles.colThird}>
                <Text className={styles.sectionTitle}>Detaily platby</Text>
                <div className={styles.detailsRow}>
                  <Container className={styles.iconBox}>
                    {paymentInfoMap[selectedPaymentMethod]?.icon || (
                      <CreditCard />
                    )}
                  </Container>
                  <Text className={styles.sectionText}>
                    Můžete pokračovat
                  </Text>
                </div>
              </div>
            </div>
          ) : paidByGiftcard ? (
            <div className={styles.colThird}>
              <Text className={styles.sectionTitle}>Způsob platby</Text>
              <Text className={styles.sectionText}>Dárkový poukaz</Text>
            </div>
          ) : null}
        </div>
      </div>
      <Divider className={styles.divider} />
    </div>
  )
}

export default Payment
