"use client"

import {
  fromComgateOptionId,
  getComgateMethodLogo,
  toComgateOptionId,
  type ComgatePaymentMethod,
} from "@lib/util/comgate"
import ApplePay from "@modules/common/icons/apple-pay"
import GooglePay from "@modules/common/icons/google-pay"
import PremiumActionButton from "@modules/common/components/premium-action-button"
import { AnimatePresence, motion, type Variants } from "framer-motion"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import styles from "./style.module.scss"

type MethodGroup = "card" | "wallet" | "bank"

type SelectorMethod = ComgatePaymentMethod & {
  optionId: string
  selectorGroup: MethodGroup
}

/**
 * A payment method that is not ComGate's — today only „Zaplatíte při vyzvednutí", which the
 * checkout offers when the delivery is Osobní odběr. It sat in a second list *below* this
 * component, which put the confirm button between the two: the customer read the confirm
 * label and only then met a further option. Rendered here it is simply the
 * last tile of the one grid, and the button stays where a button belongs — after the choices.
 */
export type ExtraPaymentOption = {
  id: string
  title: string
  detail: string
  logo?: ReactNode
}

type ComgatePaymentSelectorProps = {
  methods: ComgatePaymentMethod[]
  selectedOptionId: string
  onSelect: (optionId: string) => void | Promise<void>
  onConfirm: () => void | Promise<void>
  /**
   * Název potvrzovacího tlačítka. Selector sdílí krok Platba v pokladně (tam
   * tlačítko jen přejde na Přehled → „Pokračovat ke shrnutí") a rychlý nákup
   * (tam objednávku odesílá a spouští platbu → „Objednávka zavazující
   * k platbě", § 1826a OZ). Výchozí je to první: nikdy netvrdit, že se
   * objednává, když se neobjednává.
   */
  confirmLabel?: string
  /** Text tlačítka během `isSubmitting`. */
  busyLabel?: string
  /** Zamkne jen potvrzovací tlačítko (např. dokud chybí souhlas) — výběr metody zůstává. */
  confirmDisabled?: boolean
  /** Věta hned pod potvrzovacím tlačítkem (kolik a jak se platí, proč je zamčené). */
  confirmHint?: ReactNode
  extraOptions?: ExtraPaymentOption[]
  onSelectExtra?: (optionId: string) => void | Promise<void>
  disabled?: boolean
  isSubmitting?: boolean
  className?: string
}

const ease = [0.76, 0, 0.24, 1] as const

const groupOrder: MethodGroup[] = ["card", "wallet", "bank"]

const groupMeta: Record<
  MethodGroup,
  { index: string; title: string; detail: string }
> = {
  card: {
    index: "01",
    title: "Platební karta",
    detail: "Visa, Mastercard a další karty",
  },
  wallet: {
    index: "02",
    title: "Apple / Google Pay",
    detail: "Rychlá platba uloženou peněženkou",
  },
  bank: {
    index: "03",
    title: "Platba přes banku",
    detail: "Vyberte svou banku nebo jinou banku",
  },
}

const fallbackMethods: ComgatePaymentMethod[] = [
  {
    id: "CARD_ALL",
    group: "CARD",
    groupLabel: "Platba kartou",
    name: "Platební karta",
    name_short: "Platební karta",
    description: "Visa, Mastercard a další podporované karty",
    logo: "",
    logo_120c: "",
    logo_240: "",
    logo_240c: "",
    logo_150s: "",
    logo_100s: "",
  },
  {
    id: "APPLEPAY_REDIRECT",
    group: "CARD",
    groupLabel: "Mobilní peněženka",
    name: "Apple Pay",
    name_short: "Apple Pay",
    description: "Potvrdíte přes Face ID nebo Touch ID",
    logo: "",
    logo_120c: "",
    logo_240: "",
    logo_240c: "",
    logo_150s: "",
    logo_100s: "",
  },
  {
    id: "GOOGLEPAY_REDIRECT",
    group: "CARD",
    groupLabel: "Mobilní peněženka",
    name: "Google Pay",
    name_short: "Google Pay",
    description: "Rychle potvrdíte přes Google účet",
    logo: "",
    logo_120c: "",
    logo_240: "",
    logo_240c: "",
    logo_150s: "",
    logo_100s: "",
  },
  {
    id: "BANK_ALL",
    group: "BANK",
    groupLabel: "Bankovní převod",
    name: "Ostatní banky",
    name_short: "Ostatní banky",
    description: "Banku si vyberete v zabezpečené bráně ComGate",
    logo: "",
    logo_120c: "",
    logo_240: "",
    logo_240c: "",
    logo_150s: "",
    logo_100s: "",
  },
]

const resolveGroup = (method: ComgatePaymentMethod): MethodGroup | null => {
  const id = method.id.toUpperCase()
  const group = method.group.toUpperCase()

  // Apple Pay i Google Pay mají u ComGate group=CARD; poznáme je podle id a
  // odkloníme do vlastní „peněženkové" skupiny (ať nejsou pod platební kartou).
  if (id.includes("APPLE") || id.includes("GOOGLE")) return "wallet"
  if (group === "BANK" || id.startsWith("BANK_")) return "bank"
  // Jen SKUTEČNÁ karta. Vše ostatní — odložené (LATER) i splátkové (PART):
  // Twisto, Skip Pay, PlatímPak, ESSOX, Cofidis — se u nás NENABÍZÍ, aby pod
  // „Platební kartou" nebyly žádné pod-možnosti (karta = jen karta).
  if (group === "CARD") return "card"
  return null
}

/* „Platební karta" je po vyřazení splátek vždy jediná metoda → klik ji rovnou
   vybere (karta nemá mít pod-možnosti). Peněženka naopak vždy ukáže, co zařízení
   umí: na Applu Apple i Google Pay, na Windows jen Google (tak to vrací ComGate
   podle user-agenta) — ať si zákazník vybere sám a neskočí to na „Vybrali jste". */
const isExpandable = (group: MethodGroup, count: number) =>
  count > 1 || (group === "wallet" && count >= 1)

/* Česká shoda: 1 možnost, 2–4 možnosti, 5+ možností. */
const pluralMoznosti = (n: number) =>
  n === 1 ? "možnost" : n >= 2 && n <= 4 ? "možnosti" : "možností"

const legacyMethodId = (optionId: string) => {
  if (optionId === "pp_comgate_card") return "CARD_ALL"
  if (optionId === "pp_comgate_applepay") return "APPLEPAY_REDIRECT"
  if (optionId === "pp_comgate_googlepay") return "GOOGLEPAY_REDIRECT"
  if (optionId === "pp_comgate_bank") return "BANK_ALL"
  return ""
}

const normalize = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("cs")

/* Entrance travel rides the window height instead of a frozen pixel count. One coefficient
   — 100/1080 vh per px, the 1080-tall baseline these offsets were drawn against — derives
   every nudge, so a 768-tall laptop gets proportionally shorter travel instead of the same
   8px. Both ends of each tween carry the unit: framer interpolates cleanly only when the
   two sides are the same shape, so the rest state is travel(0), not a bare 0. */
const VH_PER_PX = 100 / 1080
const travel = (px: number) => `${+(px * VH_PER_PX).toFixed(3)}vh`

const listVariants: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { staggerChildren: 0.055, delayChildren: 0.04 },
  },
  exit: { opacity: 0, transition: { duration: 0.18 } },
}

const itemVariants: Variants = {
  hidden: { opacity: 0, y: travel(8) },
  visible: {
    opacity: 1,
    y: travel(0),
    transition: { duration: 0.42, ease },
  },
}

const panelVariants: Variants = {
  hidden: { height: 0, opacity: 0, y: travel(-8) },
  visible: {
    height: "auto",
    opacity: 1,
    y: travel(0),
    transition: {
      height: { duration: 0.5, ease },
      opacity: { duration: 0.32, delay: 0.1 },
      y: { duration: 0.42, ease },
    },
  },
  exit: {
    height: 0,
    opacity: 0,
    y: travel(-6),
    transition: {
      height: { duration: 0.42, ease },
      opacity: { duration: 0.18 },
      y: { duration: 0.28, ease },
    },
  },
}

const MethodLogo = ({ method }: { method: SelectorMethod }) => {
  const methodId = method.id.toUpperCase()

  if (methodId.includes("APPLE")) {
    return <ApplePay aria-hidden="true" />
  }

  if (methodId.includes("GOOGLE")) {
    return <GooglePay aria-hidden="true" />
  }

  const logo = getComgateMethodLogo(method)

  return logo ? (
    <img src={logo} alt="" decoding="async" />
  ) : (
    <span aria-hidden="true">
      {(method.name_short || method.name || "P").slice(0, 1)}
    </span>
  )
}

export default function ComgatePaymentSelector({
  methods,
  selectedOptionId,
  onSelect,
  onConfirm,
  confirmLabel = "Pokračovat ke shrnutí",
  busyLabel = "Chvilku…",
  confirmDisabled = false,
  confirmHint,
  extraOptions = [],
  onSelectExtra,
  disabled = false,
  isSubmitting = false,
  className = "",
}: ComgatePaymentSelectorProps) {
  const options = useMemo<SelectorMethod[]>(
    () =>
      (methods.length ? methods : fallbackMethods).flatMap((method) => {
        const selectorGroup = resolveGroup(method)

        return selectorGroup
          ? [
              {
                ...method,
                optionId: toComgateOptionId(method.id),
                selectorGroup,
              },
            ]
          : []
      }),
    [methods]
  )
  const selectedMethodId =
    fromComgateOptionId(selectedOptionId) || legacyMethodId(selectedOptionId)
  const selectedMethod =
    options.find((method) => method.id === selectedMethodId) ||
    options.find((method) => {
      if (selectedMethodId === "CARD_ALL") {
        return method.selectorGroup === "card"
      }
      if (selectedMethodId === "BANK_ALL") {
        return (
          method.selectorGroup === "bank" &&
          (method.id.includes("OTHER") ||
            normalize(method.name_short || method.name).includes("ostatni"))
        )
      }
      return false
    })
  const [isChanging, setIsChanging] = useState(!selectedMethod)
  const [openGroup, setOpenGroup] = useState<MethodGroup | null>(
    selectedMethod?.selectorGroup || null
  )
  const [bankSearch, setBankSearch] = useState("")

  /* Loga bank se stáhnou hned s krokem Platba (15. 11. 2026), ne až po
     rozbalení seznamu — otevření je pak okamžité, bez probliknutí prázdných
     koleček. Prohlížeč je drží v mezipaměti, takže se stahují jednou. */
  useEffect(() => {
    for (const method of options) {
      const src = getComgateMethodLogo(method)
      if (!src) continue
      const image = new Image()
      image.decoding = "async"
      image.src = src
    }
  }, [options])

  const grouped = useMemo(
    () =>
      groupOrder.map((id) => ({
        id,
        methods: options.filter((method) => method.selectorGroup === id),
      })),
    [options]
  )

  /* Volba zůstává otevřená (13. 11. 2026, vývojář): klik vybere, druhý klik na
     tutéž zrušení, jiná dlaždice změní — a teprve tlačítko pod mřížkou potvrdí. */
  const choose = async (method: SelectorMethod) => {
    if (disabled || isSubmitting) return
    await onSelect(selectedMethod?.optionId === method.optionId ? "" : method.optionId)
  }

  const open = (group: MethodGroup, groupMethods: SelectorMethod[]) => {
    if (disabled || isSubmitting) return

    if (!isExpandable(group, groupMethods.length)) {
      // Dlaždice bez seznamu (karta, peněženka) zavře otevřený seznam bank
      // (15. 11. 2026) — jinak visel pod jinou zvolenou platbou.
      setOpenGroup(null)
      setBankSearch("")
      void choose(groupMethods[0])
      return
    }

    setOpenGroup((current) => (current === group ? null : group))
    if (group !== "bank") setBankSearch("")
  }

  /* The grid is one row of tiles: ComGate's groups first, then anything the checkout added.
     The count drives the layout — three tiles keep the wide bank row, four make a 2×2. */
  const visibleGroups = useMemo(
    () => grouped.filter((group) => group.methods.length > 0),
    [grouped]
  )
  const tileCount = visibleGroups.length + extraOptions.length

  const activeGroupMethods =
    grouped.find((group) => group.id === openGroup)?.methods || []
  const isBankOpen = openGroup === "bank"
  const otherBank = isBankOpen
    ? activeGroupMethods.find(
        (method) =>
          method.id.includes("OTHER") ||
          normalize(method.name_short || method.name).includes("ostatni")
      )
    : undefined
  const filteredMethods = activeGroupMethods.filter((method) => {
    if (method === otherBank) return false
    if (!isBankOpen || !bankSearch.trim()) return true
    return normalize(`${method.name_short} ${method.name}`).includes(
      normalize(bankSearch.trim())
    )
  })

  return (
    <div className={`${styles.selector} ${className}`}>
      <AnimatePresence mode="wait" initial={false}>
        {SBALIT_PO_VYBERU && selectedMethod && !isChanging ? (
          <motion.div
            className={styles.selectedState}
            key="selected"
            initial={initial}
            animate={animate}
            exit={exit}
            transition={transition}
          >
            <div className={styles.selected}>
              <span className={styles.selectedLogo}>
                <MethodLogo method={selectedMethod} />
              </span>
              <span className={styles.selectedCopy}>
                <small>Vybrali jste</small>
                <strong>
                  {selectedMethod.name_short || selectedMethod.name}
                </strong>
                <span>
                  {isSubmitting
                    ? "Otevíráme bezpečnou platbu…"
                    : selectedMethod.description ||
                      "Bezpečná platba přes ComGate"}
                </span>
              </span>
              <button
                type="button"
                className={styles.change}
                onClick={() => {
                  setOpenGroup(selectedMethod.selectorGroup)
                  setIsChanging(true)
                }}
                disabled={disabled || isSubmitting}
              >
                Změnit
                <span aria-hidden="true">↗︎</span>
              </button>
            </div>
            <PremiumActionButton
              text={isSubmitting ? busyLabel : confirmLabel}
              onClickAction={onConfirm}
              disabled={disabled || isSubmitting || confirmDisabled}
              active={isSubmitting}
              className={styles.confirm}
              data-testid="confirm-comgate-payment-button"
            />
            {confirmHint ? (
              <div className={styles.confirmHint}>{confirmHint}</div>
            ) : null}
          </motion.div>
        ) : (
          <motion.div
            className={styles.chooser}
            key="chooser"
            variants={listVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
          >
            <div className={styles.groups} data-count={tileCount}>
              {visibleGroups.map(({ id, methods: groupMethods }) => {
                const meta = groupMeta[id]
                const expanded = openGroup === id

                return (
                  <motion.button
                    type="button"
                    className={styles.group}
                    key={id}
                    variants={itemVariants}
                    data-group={id}
                    /*
                     * `data-open`, ne `data-active`.
                     *
                     * Rozbalená skupina a vybraná platba tu měly jeden a týž
                     * atribut, a tím i jeden a týž tmavý podklad. majitelka
                     * 12. 11. 2026: „zvládla jsem označit dvě možnosti, není
                     * jisté, co tedy platí." Měly pravdu obě dlaždice — jen
                     * každá říkala něco jiného.
                     *
                     * Tmavá výplň teď znamená JEDINÉ: tohle se zaplatí.
                     * Rozbalená skupina má svůj vlastní, tišší stav.
                     */
                    data-open={expanded}
                    data-active={selectedMethod?.selectorGroup === id}
                    aria-pressed={
                      isExpandable(id, groupMethods.length)
                        ? undefined
                        : selectedMethod?.selectorGroup === id
                    }
                    aria-expanded={
                      isExpandable(id, groupMethods.length) ? expanded : undefined
                    }
                    onClick={() => open(id, groupMethods)}
                    disabled={disabled || isSubmitting}
                  >
                    <span className={styles.groupFill} aria-hidden="true" />
                    <span className={styles.groupIndex}>{meta.index}</span>
                    <span className={styles.groupCopy}>
                      <strong>{meta.title}</strong>
                      <small>{meta.detail}</small>
                    </span>
                    <span className={styles.logoStack} aria-hidden="true">
                      {groupMethods.slice(0, 3).map((method) => (
                        <span key={method.id}>
                          <MethodLogo method={method} />
                        </span>
                      ))}
                    </span>
                    <span className={styles.groupArrow} aria-hidden="true">
                      {isExpandable(id, groupMethods.length)
                        ? expanded
                          ? "−"
                          : "+"
                        : "↗︎"}
                    </span>
                  </motion.button>
                )
              })}

              {extraOptions.map((option, index) => {
                const vybrano = selectedOptionId === option.id

                return (
                <motion.button
                  type="button"
                  className={styles.group}
                  key={option.id}
                  variants={itemVariants}
                  data-group="extra"
                  data-active={vybrano}
                  aria-pressed={vybrano}
                  onClick={() => {
                    setOpenGroup(null)
                    setBankSearch("")
                    void onSelectExtra?.(option.id)
                  }}
                  disabled={disabled || isSubmitting}
                  data-testid={`payment-option-${option.id}`}
                >
                  <span className={styles.groupFill} aria-hidden="true" />
                  <span className={styles.groupIndex}>
                    {String(visibleGroups.length + index + 1).padStart(2, "0")}
                  </span>
                  <span className={styles.groupCopy}>
                    <strong>{option.title}</strong>
                    <small>{option.detail}</small>
                    {/* Barva sama neřekne, co znamená. Slovo ano. */}
                    {vybrano && <em className={styles.groupChosen}>Vybráno</em>}
                  </span>
                  <span className={styles.logoStack} aria-hidden="true">
                    {option.logo ? <span>{option.logo}</span> : null}
                  </span>
                  <span className={styles.groupArrow} aria-hidden="true">
                    {vybrano ? "✓" : "↗︎"}
                  </span>
                </motion.button>
                )
              })}
            </div>

            <AnimatePresence initial={false}>
              {openGroup && isExpandable(openGroup, activeGroupMethods.length) && (
                <motion.div
                  className={styles.pickerWrap}
                  key={openGroup}
                  variants={panelVariants}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                >
                  <div className={styles.picker}>
                    <div className={styles.pickerHeader}>
                      <span>
                        {openGroup === "bank"
                          ? "Vyberte banku"
                          : groupMeta[openGroup].title}
                      </span>
                      <small>
                        {activeGroupMethods.length}{" "}
                        {pluralMoznosti(activeGroupMethods.length)}
                      </small>
                    </div>

                    {isBankOpen && (
                      <label className={styles.search}>
                        <span>Hledat banku</span>
                        <input
                          type="search"
                          value={bankSearch}
                          onChange={(event) =>
                            setBankSearch(event.target.value)
                          }
                          placeholder="Napište název banky…"
                          autoComplete="off"
                        />
                        {bankSearch && (
                          <button
                            type="button"
                            onClick={() => setBankSearch("")}
                            aria-label="Vymazat hledání"
                          >
                            ×
                          </button>
                        )}
                      </label>
                    )}

                    <motion.div
                      className={styles.methodGrid}
                      variants={listVariants}
                      initial="hidden"
                      animate="visible"
                    >
                      {filteredMethods.map((method) => (
                        <motion.button
                          type="button"
                          key={method.id}
                          className={styles.method}
                          variants={itemVariants}
                          data-active={selectedMethod?.optionId === method.optionId}
                          aria-pressed={selectedMethod?.optionId === method.optionId}
                          onClick={() => void choose(method)}
                          disabled={disabled || isSubmitting}
                        >
                          <span className={styles.methodLogo}>
                            <MethodLogo method={method} />
                          </span>
                          <span>{method.name_short || method.name}</span>
                          <span aria-hidden="true">↗︎</span>
                        </motion.button>
                      ))}
                    </motion.div>

                    {!filteredMethods.length && (
                      <p className={styles.noResults}>
                        Takovou banku nemáme. Zkuste volbu „Ostatní banky“.
                      </p>
                    )}

                    {otherBank && (
                      <button
                        type="button"
                        className={styles.otherBank}
                        onClick={() => void choose(otherBank)}
                        disabled={disabled || isSubmitting}
                      >
                        <span className={styles.methodLogo}>
                          <MethodLogo method={otherBank} />
                        </span>
                        <span>
                          <strong>Ostatní banky</strong>
                          <small>Banku si vyberete v zabezpečené bráně</small>
                        </span>
                        <span aria-hidden="true">↗︎</span>
                      </button>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Potvrzení volby — pod otevřenou mřížkou, ne místo ní. */}
            {selectedMethod && (
              <div className={styles.confirmRow}>
                <p className={styles.confirmChosen}>
                  Vybráno: <strong>{selectedMethod.name_short || selectedMethod.name}</strong>
                </p>
                <PremiumActionButton
                  text={isSubmitting ? busyLabel : confirmLabel}
                  onClickAction={onConfirm}
                  disabled={disabled || isSubmitting || confirmDisabled}
                  active={isSubmitting}
                  className={styles.confirm}
                  data-testid="confirm-comgate-payment-button"
                />
                {confirmHint ? (
                  <div className={styles.confirmHint}>{confirmHint}</div>
                ) : null}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** Sbalit volbu na „Vybrali jste" — vypnuto, volba zůstává otevřená (13. 11. 2026). */
const SBALIT_PO_VYBERU = false


/* Hoisted from JSX: these motion objects are static, so allocating them per
   render only gave framer-motion new references to re-diff. The offsets now come
   from travel(), so the nudge is a share of the window height rather than a pixel. */
const initial = { opacity: 0, y: travel(7) }
const animate = { opacity: 1, y: travel(0) }
const exit = { opacity: 0, y: travel(-5) }
const transition = { duration: 0.42, ease }
