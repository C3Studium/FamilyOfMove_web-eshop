"use client"

import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"

import { editable } from "@c3studium/valecms/edit"
import { placeOrder } from "@lib/data/cart"
import { EditableText, TextSlot } from "@c3studium/valecms/texts"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { itemText, type CopyBlock } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { CANCELED, PENDING, VERIFYING } from "./copy"
import { Actions, Hero, Lead, Next, ResultPage, Tips } from "./parts"
import s from "./style.module.scss"

type Contact = { supportEmail: string; supportPhone: string }

const Contacts = ({ supportEmail, supportPhone }: Contact) => (
  <p className={s.contact}>
    <a href={`mailto:${supportEmail}`}>{supportEmail}</a>
    <span aria-hidden="true"> · </span>
    <a href={`tel:${supportPhone.replace(/\s/g, "")}`}>{supportPhone}</a>
  </p>
)

/* ───────────────────────── zrušeno / nezaplaceno ───────────────────────── */

/**
 * Návrat z brány, když platba neprošla — storno, zamítnutí i zavřené okno
 * (brána je nerozlišuje). Prototyp #zruseno + tipy z #zamitnuto. Objednávka
 * v tu chvíli NENÍ — vznikne až zaplacením — proto lístek „Objednávka nebyla
 * odeslána" a výzva zaplatit (Texty obchodu › kosik.platba_zrusena_vyzva).
 *
 * `variant="nedokonceno"`: stránka „čekáme", ke které objednávka ještě
 * nevznikla (zákazník bránu opustil) — tatáž podoba, věta o převodu na cestě.
 */
export function CartCanceled({
  block,
  duvod,
  variant = "zruseno",
  contact,
}: {
  /** Blok `objednavka.zruseno`. `body` přepisuje výzvu k zaplacení. */
  block?: CopyBlock
  /** Česky formulovaný důvod od brány, když ho známe. */
  duvod?: string | null
  variant?: "zruseno" | "nedokonceno"
  contact?: Contact
}) {
  useEditRerender()
  const t = (label: keyof typeof CANCELED) => itemText(block, label, CANCELED[label])
  const ed = (label: keyof typeof CANCELED) => editableItem(block, label)
  const unfinished = variant === "nedokonceno"

  const lead = unfinished ? (
    <EditableText id="kosik.platba_ceka_brana" />
  ) : (
    <>
      {duvod ? `Platba se nedokončila — ${duvod}. Nic jsme vám nestrhli.` : <EditableText id="kosik.platba_zrusena" />}{" "}
      {block?.bodyText?.trim() || <EditableText id="kosik.platba_zrusena_vyzva" />}
    </>
  )

  const title = unfinished ? t("title.nedokoncena") : block?.title?.trim() || CANCELED.title

  return (
    <ResultPage outcome="bad" lastLabel={unfinished ? "Nezaplaceno" : "Zrušeno"} testId="payment-canceled">
      <Hero
        tone="bad"
        title={title}
        titleAttrs={unfinished ? ed("title.nedokoncena") : editable(block, "title")}
        mark={{ before: t("mk"), hl: t("mk.hl"), beforeAttrs: ed("mk"), hlAttrs: ed("mk.hl") }}
        stamp={{
          small: unfinished ? t("stitek.nedokoncena") : t("stitek"),
          text: t("stitek.text"),
          smallAttrs: unfinished ? ed("stitek.nedokoncena") : ed("stitek"),
          textAttrs: ed("stitek.text"),
        }}
      >
        {/* Věta se skládá z údaje od brány a textu — needituje se v místě. */}
        <Lead>{lead}</Lead>
        <TextSlot ids={["kosik.platba_zrusena", "kosik.platba_ceka_brana", "kosik.platba_ceka_obnova"]} className={s.lead2} />
        {!unfinished && (
          <Tips
            intro={t("tipy.uvod")}
            introAttrs={ed("tipy.uvod")}
            tips={([1, 2, 3] as const).map((n) => ({
              title: t(`tip.${n}`),
              text: t(`tip.${n}.text`),
              titleAttrs: ed(`tip.${n}`),
              textAttrs: ed(`tip.${n}.text`),
            }))}
          />
        )}
        <Actions
          primary={{
            href: "/checkout?step=payment",
            label: t("tlacitko"),
            attrs: ed("tlacitko"),
            testId: "retry-payment-button",
          }}
          links={[
            { href: "/cart", label: t("kosik"), attrs: ed("kosik") },
            { href: "/store", label: t("obchod"), attrs: ed("obchod") },
          ]}
        />
        <p className={s.help}>
          <span {...ed("pomoc")}>{t("pomoc")}</span>{" "}
          <LocalizedClientLink href="/podpora">
            <span {...ed("pomoc.odkaz")}>{t("pomoc.odkaz")}</span>
          </LocalizedClientLink>{" "}
          <span {...ed("pomoc.konec")}>{t("pomoc.konec")}</span>
        </p>
        {contact && <Contacts {...contact} />}
      </Hero>
    </ResultPage>
  )
}

/* ───────────────────────── čeká na platbu ───────────────────────── */

const REFRESH_INTERVAL_MS = 20_000

/**
 * Převod / platba, kterou banka ještě nepotvrdila (prototyp #ceka). Stránka
 * se sama obnovuje; bez objednávky (brána opuštěná) je to „nezaplaceno".
 */
export function CartPending({
  block,
  canceledBlock,
  reference,
  orderNumber,
  contact,
}: {
  /** Blok `objednavka.ceka`. `body` přepisuje větu o čekání na banku. */
  block?: CopyBlock
  /** Blok `objednavka.zruseno` — pro stav bez objednávky. */
  canceledBlock?: CopyBlock
  reference: string
  orderNumber?: string
  contact: Contact
}) {
  useEditRerender()
  const router = useRouter()
  const t = (label: keyof typeof PENDING) => itemText(block, label, PENDING[label])
  const ed = (label: keyof typeof PENDING) => editableItem(block, label)

  useEffect(() => {
    const timer = window.setInterval(() => router.refresh(), REFRESH_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [router])

  /* Objednávka ještě nevznikla = platba u nás nedoběhla (nejčastěji „Návrat
     do e-shopu" na bráně). „Objednávku máme" by byla nepravda. */
  if (!orderNumber) {
    return <CartCanceled block={canceledBlock} variant="nedokonceno" contact={contact} />
  }

  return (
    <ResultPage outcome="ok" lastLabel="Čeká na platbu" testId="payment-pending">
      <Hero
        title={block?.title?.trim() || PENDING.title}
        titleAttrs={editable(block, "title")}
        mark={{ before: t("mk"), hl: t("mk.hl"), beforeAttrs: ed("mk"), hlAttrs: ed("mk.hl") }}
        stamp={{
          small: t("stitek"),
          text: `č. ${orderNumber}`,
          smallAttrs: ed("stitek"),
          testId: "order-number",
        }}
      >
        <Lead attrs={editable(block, "body")}>
          {block?.bodyText?.trim() || <EditableText id="kosik.platba_ceka_prevod" />}
        </Lead>
        <Next
          steps={([1, 2, 3] as const).map((n) => ({
            title: t(`krok.${n}`),
            text: t(`krok.${n}.text`),
            titleAttrs: ed(`krok.${n}`),
            textAttrs: ed(`krok.${n}.text`),
          }))}
        />
        <EditableText id="kosik.platba_ceka_obnova" as="p" className={s.note} />
        <TextSlot id="kosik.platba_ceka_brana" className={s.note} />
        <dl className={s.ref}>
          <div>
            <dt>Číslo objednávky</dt>
            <dd>{orderNumber ?? reference}</dd>
          </div>
          <div>
            <dt>Kdyby něco</dt>
            <dd>
              <Contacts {...contact} />
            </dd>
          </div>
        </dl>
        <Actions
          primary={{ href: "/store", label: t("tlacitko"), attrs: ed("tlacitko") }}
          links={[{ href: "/account/orders", label: t("odkaz"), attrs: ed("odkaz") }]}
        />
      </Hero>
    </ResultPage>
  )
}

/* ───────────────────────── ověřujeme / dokončujeme ───────────────────────── */

/** A successful `placeOrder` redirects; Next signals that by a tagged rejection. */
const isRedirectSignal = (error: unknown) =>
  typeof (error as { digest?: unknown })?.digest === "string" &&
  (error as { digest: string }).digest.startsWith("NEXT_REDIRECT")

/* Brána vrací zákazníka dřív, než o platbě ví server — šest pokusů po třech
   vteřinách (~čtvrt minuty), stejně jako dosavadní PaymentConfirmed. */
const POKUSU = 6
const PRODLEVA_MS = 3000

/**
 * Návrat z brány po zaplacení: košík se dokončí na objednávku (`placeOrder`
 * přesměruje na potvrzení). Mezitím „Platbu máme, ještě ji dokončujeme"
 * s pruhem (prototyp `.paying`). Když se to nepovede, stav „znovu neplaťte"
 * — ten je v kódu schválně (peníze odešly, text nesmí zmizet ve Studiu).
 */
export function CartConfirmed({
  id,
  block,
  contact,
  preview = false,
}: {
  id: string
  /** Blok `objednavka.overujeme`. `body` přepisuje větu o ukládání. */
  block?: CopyBlock
  contact: Contact
  /** Ukázka ve Studiu: košík se NEDOKONČUJE. */
  preview?: boolean
}) {
  useEditRerender()
  const [failed, setFailed] = useState(false)
  const startedRef = useRef(false)
  const t = (label: keyof typeof VERIFYING) => itemText(block, label, VERIFYING[label])
  const ed = (label: keyof typeof VERIFYING) => editableItem(block, label)

  useEffect(() => {
    // React v dev spouští efekty dvakrát; objednávka se smí založit jen jednou.
    if (startedRef.current || preview) return
    startedRef.current = true

    const complete = async () => {
      for (let pokus = 1; pokus <= POKUSU; pokus += 1) {
        try {
          const vysledek = await placeOrder(id)
          if (vysledek && "ok" in vysledek && vysledek.ok === false) {
            throw new Error(vysledek.message)
          }
          return
        } catch (error) {
          if (isRedirectSignal(error)) return
          if (pokus === POKUSU) {
            console.error(`[objednávka] košík ${id} se nepodařilo dokončit`, error)
            setFailed(true)
            return
          }
          await new Promise((hotovo) => setTimeout(hotovo, PRODLEVA_MS))
        }
      }
    }

    complete()
  }, [id, preview])

  if (failed) {
    return (
      <ResultPage outcome="ok" lastLabel="Dořešíme" testId="payment-confirmed-failed">
        <Hero
          title="Platbu máme"
          mark={{ before: "objednávku", hl: "dokončíme ručně" }}
          stamp={{ small: "Ještě to dořešíme", text: `košík ${id}` }}
        >
          {/* Peníze odešly — nikdy nenaznačit, že se má platit znovu. */}
          <Lead>
            {`Platba prošla, ale objednávka se sama nedokončila. Znovu prosím neplaťte — platbu máme zaznamenanou a objednávku dokončíme ručně. Napište nám na ${contact.supportEmail} nebo zavolejte na ${contact.supportPhone} a uveďte číslo ${id}. Ozveme se obratem.`}
          </Lead>
          <Contacts {...contact} />
          <Actions primary={{ href: "/store", label: "Pokračovat v obchodě" }} />
        </Hero>
      </ResultPage>
    )
  }

  return (
    <ResultPage outcome="ok" lastLabel="Ověřujeme" testId="payment-confirmed">
      <Hero
        title={block?.title?.trim() || VERIFYING.title}
        titleAttrs={editable(block, "title")}
        mark={{ before: t("mk"), hl: t("mk.hl"), beforeAttrs: ed("mk"), hlAttrs: ed("mk.hl") }}
      >
        <div className={s.paying} role="status" aria-live="polite">
          <small {...ed("stitek")}>{t("stitek")}</small>
          <span {...editable(block, "body")}>
            {block?.bodyText?.trim() || <EditableText id="kosik.platba_potvrzuje" />}
          </span>
          <i className={s.bar} aria-hidden="true">
            <i />
          </i>
        </div>
      </Hero>
    </ResultPage>
  )
}
