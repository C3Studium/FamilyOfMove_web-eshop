"use client"

import { surfaceRoot, useStudioSurface } from "@c3studium/valecms/edit"
import { Transition } from "@headlessui/react"
import styles from "./style.module.scss"
import { convertToLocale } from "@lib/util/money"
import { isDobirkaFeeLine } from "@lib/util/dobirka"
import { isPackagingLine, withPackagingUnderProducts } from "@lib/util/packaging"
import PackagingLine, { PackagingNote, packagingFor } from "@modules/common/components/packaging-line"
import { PLATCE_DPH } from "@lib/util/dph"
import { HttpTypes } from "@medusajs/types"
import WebButton from "@modules/common/components/Buttons/webButton"
import Magnetic from "@modules/common/components/Buttons/Magnetic"
import DeleteButton from "@modules/common/components/delete-button"
import LineItemOptions from "@modules/common/components/line-item-options"
import LineItemPrice from "@modules/common/components/line-item-price"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import Cart from "@modules/common/icons/cart"
import Thumbnail from "@modules/products/components/thumbnail"
import { usePathname } from "next/navigation"
import { useDismiss } from "@lib/hooks/use-dismiss"
import { clearCart } from "@lib/data/cart"
import { Fragment, useCallback, useEffect, useRef, useState, useTransition, type WheelEvent } from "react"
import { motion } from 'framer-motion';
import { useFormStatus } from 'react-dom';
import CartDropdownQuantity from "./quantity"

/*
 * „Telefonní" chování košíku (bublina po přidání, panel se sám neotvírá)
 * platí přesně tam, kde je vidět spodní lišta — telefon na výšku i naležato
 * a svislý tablet (22. 11. 2026). Hranici drží CSS lišty
 * (Navbar/mobileBar/style.module.scss), proto se čte z ní, ne z druhé
 * kopie media query, která by se jednou rozešla.
 */
const jeTelefon = () => {
  if (typeof document === "undefined") return false
  const lista = document.querySelector(".navbar__bottomBar")
  return Boolean(lista) && getComputedStyle(lista as Element).display !== "none"
}
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { useCopyBlock } from "@modules/common/components/cms-text/copy-context"

/**
 * Texty panelu z bloku `global.kosik` (položky `panel.*`), poskytuje je
 * hlavní layout (`CopyProvider`). Částky, DPH a počet položek jsou v kódu.
 */
const PANEL_DEFAULTS = {
  "panel.nadpis": "Košík",
  "panel.prazdny": "V košíku zatím nic není.",
  "panel.do-obchodu": "Do obchodu",
  "panel.do-kosiku": "Přejít do košíku",
  "panel.smazat": "Smazat košík",
} as const

const CartDropdown = ({
  cart: cartState,
}: {
  cart?: HttpTypes.StoreCart | null
}) => {
  const copy = useCopyBlock("global.kosik")
  const text = (label: keyof typeof PANEL_DEFAULTS) =>
    itemText(copy, label, PANEL_DEFAULTS[label])
  const [activeTimer, setActiveTimer] = useState<ReturnType<typeof setTimeout> | undefined>(
    undefined
  )
  const [cartDropdownOpen, setCartDropdownOpen] = useState(false)
  /*
   * Povrch „Košík v menu" ve Studiu (`valecms.config.ts`, `surfaces`): panel
   * se v rámu otevře sám, texty v něm jdou upravit klikáním. Mimo rám Studia
   * vždycky `false`.
   */
  const studioOpen = useStudioSurface("kosik-panel")

  const open = () => setCartDropdownOpen(true)
  /* Stable, so the dismiss listeners bind once per open rather than once per render. */
  const close = useCallback(() => setCartDropdownOpen(false), [])

  // „Smazat košík" — vysype celý košík naráz (i uložené věci), pak zavře panel.
  const [clearing, startClearing] = useTransition()
  const handleClearCart = () => {
    startClearing(async () => {
      await clearCart()
      close()
    })
  }

  /*
   * The panel is rendered `static`, so Headless UI hands its open state to us and stops managing
   * dismissal with it — including its own outside-click handling. `onMouseLeave` below covered
   * that on a desktop and nowhere else: a finger sends no `mouseleave`, so on a phone the cart
   * stayed open over the page until something inside it was tapped.
   *
   * The ref goes on the wrapper, which holds the button as well as the panel, so pressing the
   * cart icon still toggles instead of counting as a press outside.
   */
  const dismissRef = useDismiss<HTMLDivElement>(cartDropdownOpen, close)

  // Balné ani doběrečné nejsou kusy zboží — do počtu v ikoně nepatří.
  const totalItems =
    cartState?.items?.reduce((acc, item) => {
      if (isPackagingLine(item) || isDobirkaFeeLine(item)) return acc
      return acc + item.quantity
    }, 0) || 0

  const cartTotal = cartState?.total ?? 0
  const itemRef = useRef<number>(totalItems || 0)
  const itemsRef = useRef<HTMLDivElement | null>(null)

  const timedOpen = () => {
    open()

    const timer = setTimeout(close, 5000)

    setActiveTimer(timer)
  }

  const openAndCancel = () => {
    if (activeTimer) {
      clearTimeout(activeTimer)
    }

    open()
  }

  // Clean up the timer when the component unmounts
  useEffect(() => {
    return () => {
      if (activeTimer) {
        clearTimeout(activeTimer)
      }
    }
  }, [activeTimer])

  const pathname = usePathname()

  /*
   * Odchod na jinou stránku panel zavře.
   *
   * majitelka, 12. 11. 2026: „dam zelene pole Prejit do kosiku, jen se promeni na
   * cerne… musela jsem vypnout krizkem, teprve pak jsem objevila dalsi cerne
   * pole Pokracovat na udaje." Přechod do košíku PROBĚHL — jenže panel zůstal
   * otevřený přes stránku, na kterou se přešlo, takže to vypadalo, že tlačítko
   * nic nedělá.
   *
   * Zavření visí na adrese, ne na kliku do jednoho odkazu: ven z panelu vede
   * i název výrobku, jeho obrázek a „Do obchodu", a každý z nich by jinak
   * potřeboval vlastní onClick. Jeden z nich by se zapomněl.
   */
  const prvniAdresa = useRef(pathname)
  useEffect(() => {
    if (prvniAdresa.current === pathname) return
    prvniAdresa.current = pathname
    close()
  }, [pathname, close])

  // open cart dropdown when modifying the cart items, but only if we're not on the cart page
  useEffect(() => {
    /*
     * Telefon: po přidání se košík NEOTEVÍRÁ (21. 11. 2026, zpětná vazba
     * zákazníků — panel přes celou stránku zakryl výrobek i tlačítko).
     * Otevře se jen klepnutím na košík; přidání potvrdí číslo u ikony.
     * Stejná hranice jako telefonní styly panelu (style.module.scss).
     */
    if (itemRef.current !== totalItems && !pathname.includes("/cart") && !jeTelefon()) {
      timedOpen()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [totalItems, itemRef.current])

  /*
   * Potvrzení přidání na telefonu (21. 11. 2026, zpětná vazba starších
   * zákazníků — bez otevřeného panelu nebylo vidět, že se něco stalo):
   * tlačítko košíku na pár vteřin ztmavne a nad ním vyskočí bublina
   * „Výrobek přidán do košíku". Jen při ZVÝŠENÍ počtu, ne při ubrání.
   */
  const [pridano, setPridano] = useState(false)
  const predchoziPocet = useRef(totalItems)
  useEffect(() => {
    const predtim = predchoziPocet.current
    predchoziPocet.current = totalItems
    if (totalItems <= predtim || pathname.includes("/cart") || !jeTelefon()) return
    setPridano(true)
    const casovac = setTimeout(() => setPridano(false), 3500)
    return () => clearTimeout(casovac)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [totalItems])

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = itemsRef.current
    if (!el) return

    const delta = e.deltaY
    const atTop = el.scrollTop === 0
    const atBottom = Math.ceil(el.scrollTop + el.clientHeight) >= el.scrollHeight

    const tryingToScrollUpPastTop = atTop && delta < 0
    const tryingToScrollDownPastBottom = atBottom && delta > 0

    // If the container can scroll in the wheel direction, keep the event inside.
    // If the user is trying to scroll past the top or bottom, prevent the event so the page doesn't scroll.
    const canScrollUp = el.scrollTop > 0
    const canScrollDown = Math.ceil(el.scrollTop + el.clientHeight) < el.scrollHeight

    if ((delta < 0 && canScrollUp) || (delta > 0 && canScrollDown)) {
      // inner scrolling — stop propagation so the page doesn't pick up the event
      e.stopPropagation()
      return
    }

    if (tryingToScrollUpPastTop || tryingToScrollDownPastBottom) {
      // prevent the page from scrolling when flinging past edges
      e.preventDefault()
      e.stopPropagation()
    }
  }

  return (
    <div
      ref={dismissRef}
      className={styles.root}
      onMouseEnter={openAndCancel}
      onMouseLeave={close}
    >
      <div className={styles.popover}>
        {/*
          Košíková ikona je ODKAZ na /cart: klik = přejít do košíku (dřív jen
          přepínal panel). Náhled košíku se otevírá HOVEREM — `onMouseEnter` na
          obalu výš. Na dotyku, kde hover není, panel stejně vyskočí při přidání
          položky (efekt `timedOpen` níž) a zavře ho křížek; ťuknutí na ikonu
          tam rovnou vede do /cart, což je na telefonu beztak přívětivější.
        */}
        <LocalizedClientLink
          href="/cart"
          className={pridano ? `${styles.popoverButton} ${styles.popoverButtonAdded}` : styles.popoverButton}
          aria-label={`Košík, ${totalItems} položek`}
          data-testid="nav-cart-link"
          /* Neprázdný košík — spodní lišta ho trvale zvýrazní (mobileBar/style.module.scss). */
          data-plny={totalItems > 0 ? "true" : undefined}
          onClick={close}
        >
          <span className={styles.cartLink}>
            <Magnetic>
              <Cart  size={40}/>
              <p className={styles.cartCount}>
                {totalItems}
              </p>
            </Magnetic>
          </span>
        </LocalizedClientLink>
        {/* Bublina nad košíkem (telefon) — role=status ji přečte i čtečka. */}
        <span className={styles.addedBubble} data-visible={pridano ? "true" : "false"} role="status" aria-live="polite">
          {pridano ? "Výrobek přidán do košíku" : ""}
        </span>
        <Transition
          show={cartDropdownOpen || studioOpen}
          as={Fragment}
          enter="transition ease-out duration-200"
          enterFrom="opacity-0 translate-y-1"
          enterTo="opacity-100 translate-y-0"
          leave="transition ease-in duration-150"
          leaveFrom="opacity-100 translate-y-0"
          leaveTo="opacity-0 translate-y-1"
        >
          <div
            className={styles.popoverPanel}
            data-testid="nav-cart-dropdown"
            {...surfaceRoot("kosik-panel")}
          >
            <div className={styles.panelHeader}>
              <h3 {...editableItem(copy, "panel.nadpis")}>{text("panel.nadpis")}</h3>
              {/*
                Zavírací křížek — na dotyku jediná cesta ven.
                Na myši se panel zavře odjetím kurzoru (onMouseLeave), jenže
                dotyk žádné "odjetí" nemá: po ťuknutí do košíku panel zůstane
                stát a zavře ho leda ťuknutí mimo, což není nikde napsané.
                Ve stylech je proto vidět jen na dotykových zařízeních.
              */}
              <button
                type="button"
                className={styles.panelClose}
                onClick={close}
                aria-label="Zavřít košík"
              >
                <span aria-hidden="true">✕</span>
              </button>
            </div>
            {cartState && cartState.items?.length ? (
              <>
                <div className={styles.items} ref={itemsRef} onWheel={handleWheel}>
                  {withPackagingUnderProducts(
                    cartState.items.sort((a, b) => {
                      return (a.created_at ?? "") > (b.created_at ?? "")
                        ? -1
                        : 1
                    })
                  )
                    .map((item) =>
                      /* Balné je uvnitř karty výrobku (PackagingNote);
                         samostatně jen balné bez výrobku v seznamu. */
                      isPackagingLine(item) ? (
                        cartState.items!.some((other) => !isPackagingLine(other) && packagingFor(cartState.items, other) === item) ? null :
                        <PackagingLine
                          key={item.id}
                          item={item}
                          currencyCode={cartState.currency_code}
                          compact
                        />
                      ) :
                      /* Doběrečné: fee row — no product link, no quantity,
                         no „Odebrat". It follows the payment choice only. */
                      isDobirkaFeeLine(item) ? (
                        <div
                          className={styles.cartItem}
                          key={item.id}
                          data-testid="cart-item-dobirka-fee"
                        >
                          <div className={styles.itemDetails}>
                            <div className={styles.itemInfo}>
                              <div className={styles.itemHeader}>
                                <div className={styles.itemTitle}>
                                  <h3 title={item.title ?? undefined}>{item.title}</h3>
                                </div>
                                <div className={styles.itemPrice}>
                                  <LineItemPrice
                                    item={item}
                                    style="tight"
                                    currencyCode={cartState.currency_code}
                                  />
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : (
                      <div
                        className={styles.cartItem}
                        key={item.id}
                        data-testid="cart-item"
                      >
                        <LocalizedClientLink
                          href={`/products/${item.product_handle}`}
                          className={styles.productLink}
                        >
                          <Thumbnail
                            thumbnail={item.thumbnail}
                            images={item.variant?.product?.images}
                            size="square"
                          />
                        </LocalizedClientLink>
                        <div className={styles.itemDetails}>
                          <div className={styles.itemInfo}>
                            <div className={styles.itemHeader}>
                              <div className={styles.itemTitle}>
                                <h3>
                                  <LocalizedClientLink
                                    href={`/products/${item.product_handle}`}
                                    data-testid="product-link"
                                  >
                                    {item.title}
                                  </LocalizedClientLink>
                                </h3>
                                <LineItemOptions
                                  variant={item.variant}
                                  data-testid="cart-item-variant"
                                  data-value={item.variant}
                                />
                                <PackagingNote
                                  item={packagingFor(cartState.items, item)}
                                  currencyCode={cartState.currency_code}
                                  compact
                                />

                              </div>
                              <div className={styles.itemPrice}>
                                <LineItemPrice
                                  item={item}
                                  style="tight"
                                  currencyCode={cartState.currency_code}
                                />
                              </div>
                            </div>
                          </div>
                          {/* Množství a odebrání patří k sobě — dokud stály
                              pod sebou, byl každý řádek panelu o ovladač vyšší
                              a do panelu se vešly sotva dvě položky. */}
                          <div className={styles.itemActions}>
                            <CartDropdownQuantity item={item} />
                            <DeleteButton
                              id={item.id}
                              bundle_id={item.metadata?.bundle_id as string | undefined}
                              className={styles.removeBtn}
                              data-testid="cart-item-remove-button"
                            >
                              Odebrat
                            </DeleteButton>
                          </div>
                        </div>
                      </div>
                      )
                    )}
                </div>
                <div className={styles.subtotal}>
                  <div className={styles.subtotalRow}>
                    <span className={styles.subtotalLabel}>
                      Celkem
                      {/* Jen pro plátce DPH — viz `lib/util/dph.ts`. */}
                      {PLATCE_DPH && (
                        <>
                          {" "}
                          <span className={styles.normal}>včetně DPH</span>
                        </>
                      )}
                    </span>
                    <span
                      className={styles.subtotalValue}
                      data-testid="cart-subtotal"
                      data-value={cartTotal}
                    >
                      {convertToLocale({
                        amount: cartTotal,
                        currency_code: cartState.currency_code,
                      })}
                    </span>
                  </div>
                  <LocalizedClientLink href="/cart" passHref onClick={close}>
                    {/* Texty tlačítek bez úpravy v místě — vnitřek si animují samy. */}
                    <ClickButton
                      text={text("panel.do-kosiku")}
                      className={styles.goToCartBtn}
                      type="button"
                      data-testid="go-to-cart-button"
                    />
                  </LocalizedClientLink>
                  <button
                    type="button"
                    className={styles.clearCartBtn}
                    onClick={handleClearCart}
                    disabled={clearing}
                    aria-busy={clearing || undefined}
                    data-testid="clear-cart-button"
                  >
                    {clearing ? "Mažu…" : text("panel.smazat")}
                  </button>
                </div>
              </>
            ) : (
              <div className={styles.empty}>
                <div className={styles.emptyContent}>
                  <div className={styles.emptyIconContainer}>
                    <div className={styles.emptyIcon}>
                      <span>0</span>
                    </div>
                    <span>položek</span>
                  </div>

                  <span className={styles.emptyText} {...editableItem(copy, "panel.prazdny")}>
                    {text("panel.prazdny")}
                  </span>
                  <div className={styles.emptyAction} onClick={close}>
                    <WebButton
                      title={text("panel.do-obchodu")}
                      href="/store"
                      Kind="Link"
                      className={styles.emptyStoreButton}
                      alt="Demo Shop"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </Transition>
      </div>
    </div>
  )
}

export default CartDropdown


type ClickButtonProps = {
    text: string;
    onClickAction?: () => void | Promise<void>;
    ClickAction?: () => void | Promise<void>; // backward compatibility
    disabled?: boolean;
    type?: "button" | "submit";
    className?: string;
    "data-testid"?: string;
}

// Base animated button used across the site. Can act as a submit button in forms.
function ClickButton({ onClickAction, ClickAction, disabled = false, text, type = "button", className, "data-testid": dataTestId }: ClickButtonProps) {
    /*
     * isActive je stav MYŠI, ne doteku.
     *
     * Posuvník uvnitř tlačítka se zvedne při najetí kurzorem a spustí zpátky
     * při odjetí. Prst ale žádné „odjetí" neposílá: po ťuknutí přišel
     * emulovaný mouseenter, tlačítko zčernalo a tak už zůstalo. majitelka to
     * popsala přesně — „jen se promeni na cerne".
     *
     * Proto ukazovátko místo myši: přepíná to jen skutečný kurzor.
     */
    const [ isActive , setIsActive ] = useState<boolean>(false);
    const { pending } = useFormStatus();
    const isSubmitting = type === "submit" ? pending : false;
    const isDisabled = disabled || isSubmitting;
    const handleClick = onClickAction ?? ClickAction;

    return (
        <div className={className ? `${styles.ClickButton} ${className}` : styles.ClickButton}>
            <button 
                type={type}
                className={styles.button}
                onClick={handleClick}
                disabled={isDisabled}
                aria-busy={isDisabled || undefined}
                onPointerEnter={(event) => {
                    if (event.pointerType === "mouse") setIsActive(true)
                }}
                onPointerLeave={(event) => {
                    if (event.pointerType === "mouse") setIsActive(false)
                }}
                data-testid={dataTestId}
            >
                <motion.div 
                    className={styles.slider}
                    animate={{top: isActive ? "-100%" : "0%"}}
                    transition={transition}
                >
                    <div 
                        className={styles.el}
                        style={{ backgroundColor: "var(--darkOlive)" }}
                    >
                        <PerspectiveText label={text}/>
                    </div>
                    <div 
                        className={styles.el}
                        style={{ backgroundColor: "var(--bgBlack)" }}
                    >
                        <PerspectiveText label={text} />
                    </div>
                </motion.div>
            </button>
        </div>
    )
}

function PerspectiveText({label}: {label: string}) {
    return (    
        <div className={styles.perspectiveText}>
            <p>{label}</p>
            <p>{label}</p>
        </div>
    )
}


/* Hoisted from JSX: these motion objects are static, so allocating them per
   render only gave framer-motion new references to re-diff. Values are unchanged. */
const transition = { duration: 0.5, type: "tween" as const, ease: [0.76, 0, 0.24, 1] as [number, number, number, number]}
