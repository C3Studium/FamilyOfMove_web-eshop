"use client"

import Arrow from "@modules/common/icons/arrow"
import ArrowRight from "@modules/common/icons/arrow-right"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import WebButton from "@modules/common/components/Buttons/webButton"
import LinkCat from "./Link"
import CollectionCategoryLink from "./CategoryLink"
import { AnimatePresence, Easing, motion, useAnimate, type AnimationSequence } from "framer-motion"
import Image from "next/image"
import React, { useCallback, useEffect, useRef, useState } from "react"
import { withCount } from "@lib/util/plurals"
import { useDeviceTier } from "@lib/hooks/use-device-tier"
import styles from "./styles.module.scss"

export type NavigationCategory = {
  id: string
  name: string
  /** Catalogue URL for this entry — built by the data layer, which knows what it is. */
  href: string
}

export type NavigationCollection = {
  id: string
  title: string
  href: string
  image: string
  /** Věta pod jménem, z admina (`metadata.subtitle`). Prázdná, dokud ji nikdo nenapíše. */
  description: string
  categories: NavigationCategory[]
  /** Shown when the entry has no sub-categories to list. */
  productCount: number
}

type ProductButtonProps = {
  onClickAction: (next: boolean) => void
  isActive: boolean
  /** True anywhere in the catalogue, so the button stays lit like the other nav links do. */
  isRouteActive?: boolean
  /** False when the catalogue returned nothing to put in the menu. */
  hasMenu?: boolean
  /**
   * Název na tlačítku, z CMS (`menu.e-shop`). Výchozí je záloha pro výpadek —
   * nepojmenované tlačítko je nepoužitelné a nikdo ho tak nemyslel.
   */
  label?: string
  /** Atributy překryvu ValeCMS pro ten název. */
  editAttrs?: Record<string, string | undefined>
}

type CollectionListProps = {
  active: boolean
  setActive: (next: boolean) => void
  collections: NavigationCollection[]
  activeIndex: number
  onActiveIndexChange: (index: number) => void
}

const ease = [0.76, 0, 0.24, 1] as Easing

/**
 * Whether a pointer event is a real hover, and not a tap wearing a mouse costume.
 *
 * Chromium replays a touch tap as *compatibility* events about 150ms later, and those arrive
 * with `pointerType: "mouse"` — so reading the event's own type cannot tell them apart. Two
 * things can: a device that reports no hover at all never produces a genuine one, and a real
 * touch that happened moments ago explains any "mouse" event that follows it.
 *
 * Only the button highlight rides on hover now (the menu itself is click-driven), but an
 * ungated highlight would still stick on after every tap — lit by the tap's own echo.
 */
function useIsRealHover() {
  const lastTouchAt = useRef(-Infinity)
  const deviceHovers = useRef(true)

  useEffect(() => {
    const query = window.matchMedia("(hover: hover) and (pointer: fine)")
    const sync = () => {
      deviceHovers.current = query.matches
    }
    sync()
    query.addEventListener("change", sync)

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.pointerType === "pen") {
        lastTouchAt.current = event.timeStamp
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)

    return () => {
      query.removeEventListener("change", sync)
      document.removeEventListener("pointerdown", onPointerDown, true)
    }
  }, [])

  return useCallback((event: { pointerType?: string; timeStamp: number }) => {
    if (!deviceHovers.current) return false
    if (event.pointerType && event.pointerType !== "mouse") return false
    // The echo lands ~150ms after the tap; a second is comfortably clear of it.
    return event.timeStamp - lastTouchAt.current > 1000
  }, [])
}

/* Hoisted so the menu — which re-renders on every hover of a collection card — stops
   allocating a fresh object per motion prop, per card, per render. Values unchanged. */
const menuFadeFrom = { opacity: 0 }
const menuFadeTo = { opacity: 1 }
const menuFadeTransition = { duration: 0.35, ease }
const panelInitial = { opacity: 0, y: -10, clipPath: "inset(0 0 100% 0 round 18px)" }
const panelAnimate = { opacity: 1, y: 0, clipPath: "inset(0 0 0% 0 round 18px)" }
const panelExit = { opacity: 0, y: -8, clipPath: "inset(0 0 100% 0 round 18px)" }
const panelTransition = { duration: 0.65, ease }
const crumbInitial = { opacity: 0, y: -8 }
const crumbAnimate = { opacity: 1, y: 0 }
const crumbTransition = { delay: 0.18, duration: 0.35, ease }
const titleTransition = { duration: 0.2, delay: 0.12 }
/*
 * The site's micro curve — the same [0.22, 1, 0.36, 1] as `easeMicro` in lib/motion-tokens.
 * A size change wants to arrive rather than depart: the reveal curve this file uses everywhere
 * else is symmetrical, so it accelerates into the opening and lands hard, which on a row that
 * grows by 200px reads as a snap.
 */
const easeSoft = [0.22, 1, 0.36, 1] as Easing

/* The accordion row opening and closing. Long enough to read as one continuous movement, and
   `layout` re-measures every card on every frame of it, so it does not get to be longer. */
const cardLayoutTransition = { duration: 0.36, ease: easeSoft }

/*
 * The categories arrive one after another rather than as a block.
 *
 * `cardContentVariants` already staggers the panel's own three children — eyebrow, title, and
 * this list — but the links are a level below that, so they all shared the list's single beat.
 * This gives them their own.
 */
const categoryListVariants = {
  hidden: { opacity: 0, y: 14 },
  show: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.42, ease, delayChildren: 0.04, staggerChildren: 0.04 },
  },
}
const cardContentVariants = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: { delay: 0.1, delayChildren: 0.18, staggerChildren: 0.055 },
  },
}
const flexGrowLead = { flexGrow: 4 }
const flexGrowRest = { flexGrow: 1 }
/* Klid o 5 px níž (13. 11. 2026) — viz Buttons/button; cíl beze změny. */
const thumbDown = { y: "calc(105% + 5px)" }
const thumbUp = { y: "calc(0% + 0px)" }
const arrowTilted = { rotate: -45 }
const arrowFlat = { rotate: 0 }


const footerLinks = [
  { label: "Smluvní podmínky", href: "/smluvni-podminky" },
  { label: "Cookies", href: "/cookies" },
  { label: "Ochrana osobních údajů", href: "/ochrana-osobnich-udaju" },
  { label: "Odstoupení od smlouvy", href: "/odstoupeni-od-smlouvy" },
  { label: "Doprava a platba", href: "/doprava-a-platba" },
]

export function ProductButton({
  onClickAction,
  isActive,
  isRouteActive = false,
  hasMenu = true,
  label = "E-shop",
  editAttrs,
}: ProductButtonProps) {
  const [isHovered, setIsHovered] = useState(false)
  const isRealHover = useIsRealHover()
  const highlighted = isActive || isHovered || isRouteActive

  // With nothing to put in the menu, the label still has to lead somewhere: the
  // catalogue itself. A control that opens an empty panel is worse than a link.
  if (!hasMenu) {
    return (
      <LocalizedClientLink
        href="/store"
        className={styles.button}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
      >
        <ProductButtonFace
          highlighted={isHovered || isRouteActive}
          label={label}
          editAttrs={editAttrs}
        />
      </LocalizedClientLink>
    )
  }

  return (
    <LocalizedClientLink
      href="/store"
      className={styles.button}
      aria-expanded={isActive}
      aria-controls="collection-navigation"
      onClick={(event: React.MouseEvent<HTMLAnchorElement>) => {
        // A modifier or middle click keeps the link's native meaning — /store in a new tab.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return

        /* One rule for every input — mouse, finger, Enter: a plain activation toggles the
           menu, open shut, shut open. Nothing else opens it (hover used to, and a menu that
           appears on a fly-by but hides on the very click that "opened" it reads as broken),
           so `isActive` is stable by click time and the toggle can trust it. The shop itself
           is reached from the „Zobrazit celý e-shop" link inside the menu, where it can be
           seen and read. */
        event.preventDefault()
        onClickAction(!isActive)
      }}
      /* Hover only lights the button up — gated on real hover so a tap's synthetic
         pointerenter doesn't leave the highlight stuck on after the finger lifts. */
      onPointerEnter={(event: React.PointerEvent<HTMLAnchorElement>) => {
        if (isRealHover(event)) setIsHovered(true)
      }}
      onPointerLeave={() => setIsHovered(false)}
    >
      <ProductButtonFace highlighted={highlighted} label={label} editAttrs={editAttrs} />
    </LocalizedClientLink>
  )
}

function ProductButtonFace({
  highlighted,
  label,
  editAttrs,
}: {
  highlighted: boolean
  label: string
  editAttrs?: Record<string, string | undefined>
}) {
  return (
    <>
      <motion.span
        className={styles.buttonBackdrop}
        initial={false}
        animate={highlighted ? thumbUp : thumbDown}
        transition={menuFadeTransition}
      >
        <Image src="/assets/placeholder.svg" alt="" fill sizes="110px" />
        <span />
      </motion.span>
      {/* Colour rides the same `highlighted` flag as the backdrop and arrow.
          The CSS :hover/[aria-expanded] rules alone missed the third case —
          being ON the catalogue route — leaving black text on the dark thumb. */}
      <span
        className={`${styles.buttonLabel} ${highlighted ? styles.buttonLabelOn : ""}`}
      >
        {/* Vlastní `<span>`, ne holý text: překryv edituje ten element, na kterém
            sedí `editable()`, a kdyby to byl celý řádek, spolkl by při uložení
            i šipku vedle názvu. */}
        <span {...editAttrs}>{label}</span>
        <motion.span animate={highlighted ? arrowTilted : arrowFlat} transition={menuFadeTransition}>
          {highlighted ? <ArrowRight size={12} color="white" /> : <Arrow size={12} />}
        </motion.span>
      </span>
    </>
  )
}

export function CollectionList({
  active,
  setActive,
  collections,
  activeIndex,
  onActiveIndexChange,
}: CollectionListProps) {
  const items = collections
  const safeActiveIndex = Math.min(activeIndex, items.length - 1)
  const [cardsScope, animateCards] = useAnimate<HTMLDivElement>()
  const previousIndex = useRef(0)

  /*
   * Read once here rather than per card — seven cards would mean seven matchMedia listeners for
   * one answer. It decides how a card animates, not how it looks: the stylesheet turns the rail
   * into an accordion on its own, and this makes the height change animate instead of jump.
   */
  const { isPhone } = useDeviceTier()

  useEffect(() => {
    if (!active || previousIndex.current === safeActiveIndex) return

    const sequence: AnimationSequence = items.map((_, index) => [
      `[data-collection-index="${index}"]`,
      { flexGrow: index === safeActiveIndex ? 4 : 1 },
      { duration: 0.62, ease, at: 0 },
    ])
    const controls = animateCards(sequence)

    previousIndex.current = safeActiveIndex
    return () => controls.stop()
  }, [active, animateCards, items, safeActiveIndex])

  useEffect(() => {
    if (!active) previousIndex.current = 0
  }, [active])

  // The menu is click-driven, so it needs the keyboard's way out too.
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActive(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [active, setActive])

  return (
    <AnimatePresence initial={false}>
      {active && items.length > 0 && (
        <motion.div
          id="collection-navigation"
          className={styles.collectionList}
          /* This element is the menu's scroller. Lenis handles the wheel on a document-level
             listener and scrolls programmatically, so without this the page behind the open menu
             moved instead of the menu — the same reason the mobile drawer carries it. */
          data-lenis-prevent
          initial={menuFadeFrom}
          animate={menuFadeTo}
          exit={menuFadeFrom}
          transition={menuFadeTransition}
        >
          {/* The menu opens and closes by click only, so leaving with the pointer no longer
              shuts it — clicking outside (this backdrop), Escape, the E-shop button again,
              or any link inside are the ways out. */}
          <button
            type="button"
            className={styles.backdrop}
            aria-label="Zavřít nabídku produktů"
            onClick={() => setActive(false)}
          />
          <motion.div
            className={styles.menuPanel}
            initial={panelInitial}
            animate={panelAnimate}
            exit={panelExit}
            transition={panelTransition}
            role="dialog"
            aria-label="Výběr produktových kolekcí"
          >
            {/* <div className={styles.collectionTabs} aria-label="Typ kolekce">
              {["Kolekce", "Kolekce", "Kolekce"].map((label, index) => (
                <button
                  key={`${label}-${index}`}
                  type="button"
                  className={index === 1 ? styles.collectionTabActive : ""}
                >
                  {label}
                </button>
              ))}
            </div>
            {currentCollection && (
              <motion.div
                className={styles.contextBar}
                initial={crumbInitial}
                animate={crumbAnimate}
                transition={crumbTransition}
              >
                <button type="button" onClick={() => router.back()}>
                  <Arrow size={14} />
                  Zpět
                </button>
                <p><span>Kolekce</span> {currentCollection.title}</p>
              </motion.div>
            )} */}

            <div ref={cardsScope} className={styles.collectionCards}>
              {items.map((collection, index) => (
                <CollectionCard
                  key={collection.id}
                  collection={collection}
                  index={index}
                  isActive={safeActiveIndex === index}
                  isAccordion={isPhone}
                  onActivate={() => onActiveIndexChange(index)}
                  onNavigate={() => setActive(false)}
                />
              ))}
            </div>
            {/* The one way into the shop as a whole. The cards each lead to a single
                collection and the footer below is legal text, so without this there was no
                „everything" — and on touch, where the button toggles rather than navigates,
                no route to /store at all.

                Pilulka WebButtonu, ne holý odkaz: v řadě obrázků a drobného
                textu se řádek s podtržením ztrácel. Je to týž prvek jako
                „Napište mi" na Kurzech — jedny míry ve `cta-pill`. */}
            <div className={styles.storeRow}>
              <WebButton
                Kind="Link"
                href="/store"
                title="Zobrazit celý e-shop"
                className={styles.storeLink}
                onClickAction={() => setActive(false)}
                testId="menu-store-link"
              />
            </div>

            <nav className={styles.menuFooter} aria-label="Důležité odkazy">
              <div className={styles.footerLinks}>
                {footerLinks.map((link, index) => (
                  <LinkCat
                    key={link.href}
                    text={link.label}
                    href={link.href}
                    index={index}
                    className={styles.footerLink}
                    onClickAction={() => setActive(false)}
                  />
                ))}
              </div>
              <div className={styles.footerMeta}>
                <span>Alex Novak · © {new Date().getFullYear()} všechna práva vyhrazena</span>
                <span>{new Intl.DateTimeFormat("cs-CZ", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Prague" }).format(new Date())} CET</span>
              </div>
            </nav>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

type CollectionCardProps = {
  collection: NavigationCollection
  index: number
  isActive: boolean
  isAccordion: boolean
  onActivate: () => void
  onNavigate: () => void
}

function CollectionCard({
  collection,
  index,
  isActive,
  isAccordion,
  onActivate,
  onNavigate,
}: CollectionCardProps) {
  // Sub-categories when the entry has them. When it does not — which is every card while the
  // catalogue has no collections — say how many objects are inside rather than offering a
  // "Zobrazit vše" link that just repeats the card itself.
  const links = collection.categories.map((category) => ({
    id: category.id,
    label: category.name,
    href: category.href,
  }))

  return (
    <motion.article
      className={styles.collectionCard}
      data-collection-index={index}
      style={index === 0 ? flexGrowLead : flexGrowRest}
      /*
       * As an accordion the card's height changes when it opens, and nothing was animating that:
       * the rail's motion comes from writing `flexGrow` to these cards, which does nothing once
       * the stylesheet takes them out of flex context. `layout` measures the box before and after
       * and tweens the difference, which is the whole animation here.
       *
       * Off on the rail, where flexGrow is already doing the work and this would animate the same
       * change a second time.
       */
      layout={isAccordion}
      transition={isAccordion ? cardLayoutTransition : undefined}
      /*
       * Hover activation is for a mouse only, and switching it off on touch is what makes the
       * accordion work at all.
       *
       * A tap fires `pointerover` → `mouseenter` → `focus` → `click`, in that order and in
       * separate renders. So the card became active on the synthetic `mouseenter`, and by the
       * time `click` ran, `isActive` was already `true` — the handler below took that as "second
       * tap", navigated, and the menu closed on the very tap that was meant to open the card.
       * The card looked like it opened for a frame and then the whole menu went away.
       *
       * Without these two the only thing that activates a card on touch is the click, so the
       * first tap opens and the second one goes.
       */
      onMouseEnter={
        isAccordion
          ? undefined
          : () => {
              if (!isActive) onActivate()
            }
      }
      onFocus={isAccordion ? undefined : onActivate}
    >
      <div className={`${styles.cardImage} ${isActive ? styles.cardImageActive : ""}`}>
        <Image src={collection.image} alt="" fill sizes="44vw" priority={index === 0} />
        <div className={`${styles.imageShade} ${isActive ? styles.imageShadeActive : ""}`} />
      </div>

      {/* The whole card is the link, and the visible "Otevřít" pill lives inside it. It used
          to be a bare <span> stacked above this anchor, so clicking it did nothing. */}
      <LocalizedClientLink
        href={collection.href}
        className={styles.cardHitArea}
        aria-label={
          isActive ? `Otevřít ${collection.title}` : `Rozbalit ${collection.title}`
        }
        aria-expanded={isActive}
        onClick={(event: React.MouseEvent<HTMLAnchorElement>) => {
          /*
           * A card opens on the first activation and navigates on the second.
           *
           * Cards used to become active on `mouseenter` and `focus` alone, which is no event a
           * finger produces: on a phone the first tap went straight through this link to the
           * collection page, so the categories inside a card could not be reached at all and the
           * whole menu was a list of five links. Under a mouse nothing changes — hover has
           * already made the card active by the time it can be clicked, so the click still
           * navigates on the first try.
           */
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return

          if (!isActive) {
            event.preventDefault()
            onActivate()
            return
          }

          onNavigate()
        }}
      >
        {isActive && (
          <span className={styles.openLabel}>
            Otevřít <ArrowRight size={12} color="white" />
          </span>
        )}
      </LocalizedClientLink>

      {/*
        `popLayout` takes the outgoing child out of flow while it fades. In the rail both children
        are absolutely positioned, so it changes nothing there — but in the accordion they are in
        flow, and `sync` meant the collapsing title and the arriving panel briefly occupied the
        same card. The row doubled in height for a frame and the whole list jumped.
      */}
      <AnimatePresence mode={isAccordion ? "popLayout" : "sync"} initial={false}>
        {!isActive ? (
          <motion.h3
            key="vertical-title"
            className={styles.verticalTitle}
            initial={menuFadeFrom}
            animate={menuFadeTo}
            exit={menuFadeFrom}
            transition={titleTransition}
          >
            {collection.title}
          </motion.h3>
        ) : (
          <motion.div
            key="expanded-content"
            className={styles.expandedContent}
            initial="hidden"
            animate="show"
            exit="hidden"
            variants={cardContentVariants}
          >
            <motion.span className={styles.cardEyebrow} variants={contentItemVariants}>
              {String(index + 1).padStart(2, "0")}
            </motion.span>
            <motion.h3 variants={contentItemVariants}>{collection.title}</motion.h3>
            <motion.div className={styles.categoryLinks} variants={categoryListVariants}>
              {links.length > 0 ? (
                links.map((link) => (
                  <motion.div key={link.id} variants={categoryVariants}>
                    <CollectionCategoryLink
                      href={link.href}
                      onClick={onNavigate}
                      label={link.label}
                    />
                  </motion.div>
                ))
              ) : (
                <motion.span className={styles.cardCount} variants={categoryVariants}>
                  {withCount(collection.productCount, "výrobek", "výrobky", "výrobků")}
                </motion.span>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.article>
  )
}

const contentItemVariants = {
  hidden: { opacity: 0, y: 14 },
  show: { opacity: 1, y: 0, transition: { duration: 0.42, ease } },
}

const categoryVariants = {
  hidden: { opacity: 0, x: -12 },
  show: { opacity: 1, x: 0, transition: { duration: 0.38, ease } },
}
