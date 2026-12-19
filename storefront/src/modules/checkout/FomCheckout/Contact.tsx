"use client"

import { editable } from "@c3studium/valecms/edit"
import type { HttpTypes } from "@medusajs/types"
import { usePathname, useRouter } from "next/navigation"
import {
  useActionState,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react"

import { EditableText, TextSlot, useText } from "@c3studium/valecms/texts"
import { applySavedAddressToCart, setAddresses } from "@lib/data/cart"
import { useAdresaNapoveda } from "@lib/hooks/use-adresa-napoveda"
import { usePscMesto } from "@lib/hooks/use-psc-mesto"
import compareAddresses from "@lib/util/compare-addresses"
import { countryNameCs } from "@lib/util/country-name-cs"
import { itemFieldPath, itemText, type CopyBlock } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { Check, Field, PhoneField } from "./fields"
import { copyText, StepHead, useStepAction } from "./ui"
import f from "./form.module.scss"
import s from "./style.module.scss"

export const CONTACT_FORM_ID = "fom-checkout-kontakt"

type Data = Record<string, string>

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/**
 * 02 Kontakt — e-mail, jméno, telefon a adresa (doručovací + fakturační,
 * nákup na firmu). Jeden formulář, jedna serverová akce `setAddresses`
 * (ta po uložení přesměruje na `?step=delivery`), tytéž názvy polí jako stará
 * pokladna (`shipping_address.*`, `billing_address.*`, `same_as_billing`,
 * `nakup_na_firmu`). Prototyp má adresu až u dopravy; tady zůstává u kontaktu,
 * protože podle ní backend počítá nabídku dopravy.
 */
export default function ContactStep({
  cart,
  customer,
  countryCode,
  companyPurchase,
  kroky,
}: {
  cart: HttpTypes.StoreCart
  customer: HttpTypes.StoreCustomer | null
  countryCode: string
  companyPurchase: boolean
  kroky?: CopyBlock
}) {
  const texty = {
    "pokladna.firma_uvod": useText("pokladna.firma_uvod"),
    "pokladna.firma_nazev": useText("pokladna.firma_nazev"),
    "pokladna.firma_dic": useText("pokladna.firma_dic"),
  }
  const router = useRouter()
  const pathname = usePathname()
  const routeCountry = countryCode.toLowerCase()
  const metadata = (cart.metadata ?? {}) as Record<string, unknown>

  const [data, setData] = useState<Data>(() => ({
    email: cart.email || customer?.email || "",
    "shipping_address.first_name": cart.shipping_address?.first_name || "",
    "shipping_address.last_name": cart.shipping_address?.last_name || "",
    "shipping_address.address_1": cart.shipping_address?.address_1 || "",
    "shipping_address.company": cart.shipping_address?.company || "",
    "shipping_address.postal_code": cart.shipping_address?.postal_code || "",
    "shipping_address.city": cart.shipping_address?.city || "",
    "shipping_address.province": cart.shipping_address?.province || "",
    "shipping_address.phone": cart.shipping_address?.phone || "",
    "shipping_address.ico": String(metadata.firma_ico ?? ""),
    "shipping_address.dic": String(metadata.firma_dic ?? ""),
    "shipping_address.firma_ulice": String(metadata.firma_ulice ?? ""),
    "shipping_address.firma_psc": String(metadata.firma_psc ?? ""),
    "shipping_address.firma_mesto": String(metadata.firma_mesto ?? ""),
    "billing_address.first_name": cart.billing_address?.first_name || "",
    "billing_address.last_name": cart.billing_address?.last_name || "",
    "billing_address.address_1": cart.billing_address?.address_1 || "",
    "billing_address.postal_code": cart.billing_address?.postal_code || "",
    "billing_address.city": cart.billing_address?.city || "",
    "billing_address.province": cart.billing_address?.province || "",
    "billing_address.phone": cart.billing_address?.phone || "",
  }))
  const set = (name: string, value: string) =>
    setData((prev) => (prev[name] === value ? prev : { ...prev, [name]: value }))
  const onInput = (event: ChangeEvent<HTMLInputElement>) => {
    const { name, value } = event.target
    // Vybraná adresa z našeptávače doplní i PSČ a město.
    const prefix = name.startsWith("billing_address.") ? "billing_address" : "shipping_address"
    const navrhy = prefix === "billing_address" ? navrhyFakturacni : navrhyDodaci
    const vybrana = name.endsWith(".address_1")
      ? navrhy.find((navrh) => navrh.ulice === value)
      : undefined
    setData((prev) => ({
      ...prev,
      [name]: value,
      ...(vybrana?.psc ? { [`${prefix}.postal_code`]: vybrana.psc } : {}),
      ...(vybrana?.mesto ? { [`${prefix}.city`]: vybrana.mesto } : {}),
    }))
    if (errors[name]) setErrors((prev) => ({ ...prev, [name]: false }))
  }

  /* Fakturační adresa stejná jako dodací — z košíku, výchozí ano. */
  const [sameAsBilling, setSameAsBilling] = useState(
    cart.shipping_address && cart.billing_address
      ? compareAddresses(cart.shipping_address, cart.billing_address)
      : true
  )

  /* Nákup na firmu — odvozený z košíku (návrat o krok zpět ho drží). Vypnutý
     v administraci se nenabízí, ledaže košík firemní údaje už nese. */
  const firmaVKosiku = Boolean(cart.shipping_address?.company || metadata.firma_ico)
  const [naFirmu, setNaFirmu] = useState(firmaVKosiku)
  const nabizetFirmu = companyPurchase || firmaVKosiku

  /* Uložené adresy přihlášeného zákazníka v zemích regionu. */
  const regionCountries = useMemo(
    () => cart.region?.countries?.map((country) => country.iso_2),
    [cart.region]
  )
  const savedAddresses = useMemo(
    () =>
      (customer?.addresses ?? []).filter(
        (address) => address.country_code && regionCountries?.includes(address.country_code)
      ),
    [customer?.addresses, regionCountries]
  )
  const applyAddress = (address: HttpTypes.StoreCustomerAddress) =>
    setData((prev) => ({
      ...prev,
      "shipping_address.first_name": address.first_name || "",
      "shipping_address.last_name": address.last_name || "",
      "shipping_address.address_1": address.address_1 || "",
      "shipping_address.company": address.company || "",
      "shipping_address.postal_code": address.postal_code || "",
      "shipping_address.city": address.city || "",
      "shipping_address.province": address.province || "",
      "shipping_address.phone": address.phone || "",
    }))

  /* Přihlášený s uloženou adresou a prázdným košíkem: adresa se zapíše
     akcí a pokladna rovnou pokračuje na doručení. Selže-li, ukáže se
     běžný formulář — nic se neztratí (stará pokladna, `addresses`). */
  const savedDefault = savedAddresses.find((a) => a.is_default_shipping) ?? savedAddresses[0] ?? null
  const [prefill, setPrefill] = useState<"idle" | "applying" | "failed">("idle")
  const shouldPrefill = !cart.shipping_address && Boolean(savedDefault) && prefill !== "failed"
  useEffect(() => {
    if (!shouldPrefill || prefill !== "idle") return
    setPrefill("applying")
    applySavedAddressToCart()
      .then((result) => {
        if (result.success) router.replace(`${pathname}?step=delivery`, { scroll: false })
        else setPrefill("failed")
      })
      .catch(() => setPrefill("failed"))
  }, [shouldPrefill, prefill, pathname, router])

  /* Našeptávač adres (Mapy.cz) a obce podle PSČ — jako stará pokladna. */
  const navrhyDodaci = useAdresaNapoveda(data["shipping_address.address_1"], routeCountry)
  const navrhyFakturacni = useAdresaNapoveda(
    sameAsBilling ? "" : data["billing_address.address_1"],
    routeCountry
  )
  useAddressMatch("shipping_address", data, navrhyDodaci, setData)
  useAddressMatch("billing_address", data, navrhyFakturacni, setData)
  const obceDodaci = usePscMesto(data["shipping_address.postal_code"], routeCountry, (mesto) =>
    setData((prev) => (prev["shipping_address.city"] ? prev : { ...prev, "shipping_address.city": mesto }))
  )
  const obceFakturacni = usePscMesto(
    sameAsBilling ? "" : data["billing_address.postal_code"],
    routeCountry,
    (mesto) =>
      setData((prev) => (prev["billing_address.city"] ? prev : { ...prev, "billing_address.city": mesto }))
  )

  /* Uložení — serverová akce; vrací hlášku, nebo přesměruje na doručení. */
  const [message, formAction, pending] = useActionState(setAddresses, null)

  /* Kontrola před odesláním (`.fd.err` prototypu). */
  const [errors, setErrors] = useState<Record<string, boolean>>({})
  const formRef = useRef<HTMLFormElement>(null)
  const pscOk = (value: string) =>
    routeCountry !== "cz" || /^\d{3}\s?\d{2}$/.test(value.trim())
  const validate = (): string[] => {
    const need: [string, (value: string) => boolean][] = [
      ["email", (v) => EMAIL_RE.test(v.trim())],
      ["shipping_address.first_name", (v) => v.trim().length > 0],
      ["shipping_address.last_name", (v) => v.trim().length > 0],
      ["shipping_address.address_1", (v) => v.trim().length > 1],
      ["shipping_address.postal_code", (v) => v.trim().length > 0 && pscOk(v)],
      ["shipping_address.city", (v) => v.trim().length > 1],
    ]
    if (!sameAsBilling) {
      need.push(
        ["billing_address.first_name", (v) => v.trim().length > 0],
        ["billing_address.last_name", (v) => v.trim().length > 0],
        ["billing_address.address_1", (v) => v.trim().length > 1],
        ["billing_address.postal_code", (v) => v.trim().length > 0 && pscOk(v)],
        ["billing_address.city", (v) => v.trim().length > 1]
      )
    }
    if (naFirmu && nabizetFirmu) {
      need.push(
        ["shipping_address.company", (v) => v.trim().length > 0],
        ["shipping_address.ico", (v) => v.trim().length > 0],
        ["shipping_address.firma_ulice", (v) => v.trim().length > 0],
        ["shipping_address.firma_psc", (v) => v.trim().length > 0],
        ["shipping_address.firma_mesto", (v) => v.trim().length > 0]
      )
    }
    return need.filter(([name, ok]) => !ok(data[name] ?? "")).map(([name]) => name)
  }
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    const bad = validate()
    if (!bad.length) {
      setErrors({})
      return
    }
    event.preventDefault()
    setErrors(Object.fromEntries(bad.map((name) => [name, true])))
    const first = formRef.current?.querySelector<HTMLInputElement>(`[name="${bad[0]}"]`)
    first?.focus({ preventScroll: true })
    first?.scrollIntoView({ block: "center", behavior: "smooth" })
  }

  useStepAction(
    shouldPrefill && prefill === "applying"
      ? { label: "Doplňujeme adresu…", disabled: true, busy: true }
      : {
          label: "Pokračovat na doručení",
          form: CONTACT_FORM_ID,
          busy: pending,
          testId: "submit-address-button",
        }
  )

  const otazka = copyText(kroky, "kontakt.otazka")
  const veta = copyText(kroky, "kontakt.text")
  const adresaNadpis = copyText(kroky, "adresa.nadpis")
  const errorText = (name: string, text: string) => ({ invalid: Boolean(errors[name]), error: text })
  const countryName = countryNameCs(
    routeCountry,
    cart.region?.countries?.find((country) => country.iso_2 === routeCountry)?.display_name
  )

  return (
    <section className={s.step} aria-labelledby="fom-step-kontakt">
      <StepHead
        num="02"
        title="Kontakt"
        titleId="fom-step-kontakt"
        aside={
          customer ? null : (
            <LocalizedClientLink href="/account?redirectTo=/checkout">Přihlásit se</LocalizedClientLink>
          )
        }
        lead={<span {...otazka.attrs}>{otazka.text}</span>}
      >
        <span {...veta.attrs}>{veta.text}</span>
      </StepHead>

      {customer?.email ? (
        <p className={f.who}>
          Přihlášen(a) jako <b>{customer.email}</b> — objednávku najdeš ve svém účtu.
        </p>
      ) : null}

      <TextSlot ids={["checkout.addresses_2", "checkout.shipping_address_1"]} className={f.who} />
      {shouldPrefill && savedDefault ? (
        <div className={f.prefill} aria-busy="true" role="status">
          <b>
            {savedDefault.first_name} {savedDefault.last_name}
          </b>
          <span>
            {savedDefault.address_1}, {savedDefault.postal_code} {savedDefault.city}
          </span>
          <EditableText id="checkout.addresses_2" as="small" />
        </div>
      ) : (
        <form
          id={CONTACT_FORM_ID}
          ref={formRef}
          action={formAction}
          onSubmit={onSubmit}
          noValidate
          className={f.form}
        >
          <div className={f.fs}>
            <Field
              wide
              label="E-mail"
              name="email"
              type="email"
              autoComplete="email"
              value={data.email}
              onChange={onInput}
              required
              data-testid="shipping-email-input"
              {...errorText("email", "Zadej platný e-mail.")}
            />
            <Field
              label="Jméno"
              name="shipping_address.first_name"
              autoComplete="given-name"
              value={data["shipping_address.first_name"]}
              onChange={onInput}
              required
              data-testid="shipping-first-name-input"
              {...errorText("shipping_address.first_name", "Doplň jméno.")}
            />
            <Field
              label="Příjmení"
              name="shipping_address.last_name"
              autoComplete="family-name"
              value={data["shipping_address.last_name"]}
              onChange={onInput}
              required
              data-testid="shipping-last-name-input"
              {...errorText("shipping_address.last_name", "Doplň příjmení.")}
            />
            <PhoneField
              label="Telefon"
              hint="pro dopravce"
              name="shipping_address.phone"
              value={data["shipping_address.phone"]}
              onValue={(value) => set("shipping_address.phone", value)}
              countryCode={routeCountry}
              testId="shipping-phone-input"
            />
          </div>

          {savedAddresses.length > 0 && (
            <div className={f.saved}>
              <label htmlFor="fom-saved-address">Uložené adresy</label>
              <select
                id="fom-saved-address"
                defaultValue=""
                onChange={(event) => {
                  const address = savedAddresses.find((a) => a.id === event.target.value)
                  if (address) applyAddress(address)
                }}
              >
                <option value="" disabled>
                  Vybrat z účtu…
                </option>
                {savedAddresses.map((address) => (
                  <option key={address.id} value={address.id}>
                    {[address.first_name, address.last_name].filter(Boolean).join(" ")} · {address.address_1},{" "}
                    {address.city}
                  </option>
                ))}
              </select>
            </div>
          )}

          <h3 className={f.subhead} {...adresaNadpis.attrs}>
            {adresaNadpis.text}
          </h3>
          <div className={f.fs}>
            <Field
              wide
              label="Ulice a číslo"
              name="shipping_address.address_1"
              autoComplete="address-line1"
              value={data["shipping_address.address_1"]}
              onChange={onInput}
              required
              data-testid="shipping-address-input"
              suggestions={navrhyDodaci.map((navrh) => ({
                value: navrh.ulice,
                label: [navrh.psc.replace(/^(\d{3})(\d{2})$/, "$1 $2"), navrh.mesto].filter(Boolean).join(" "),
              }))}
              {...errorText("shipping_address.address_1", "Doplň ulici a číslo.")}
            />
            <Field
              label="PSČ"
              name="shipping_address.postal_code"
              autoComplete="postal-code"
              inputMode={routeCountry === "cz" ? "numeric" : undefined}
              placeholder={routeCountry === "cz" ? "397 01" : undefined}
              value={data["shipping_address.postal_code"]}
              onChange={onInput}
              required
              data-testid="shipping-postal-code-input"
              {...errorText("shipping_address.postal_code", "PSČ má 5 číslic.")}
            />
            <Field
              label="Město"
              name="shipping_address.city"
              autoComplete="address-level2"
              value={data["shipping_address.city"]}
              onChange={onInput}
              required
              data-testid="shipping-city-input"
              suggestions={obceDodaci.length > 1 ? obceDodaci.map((obec) => ({ value: obec })) : undefined}
              {...errorText("shipping_address.city", "Doplň město.")}
            />
            {routeCountry !== "cz" && (
              <Field
                wide
                label="Kraj / Okres"
                name="shipping_address.province"
                autoComplete="address-level1"
                value={data["shipping_address.province"]}
                onChange={onInput}
                data-testid="shipping-province-input"
              />
            )}
            <div className={`${f.fd} ${f.w} ${f.country}`}>
              <span className={f.fdLabel}>Země doručení</span>
              <strong>{countryName}</strong>
              <EditableText id="checkout.shipping_address_1" as="small" />
            </div>
            <input
              type="hidden"
              name="shipping_address.country_code"
              value={routeCountry}
              data-testid="shipping-country-select"
            />
          </div>

          <div className={f.checks}>
            <Check
              name="same_as_billing"
              checked={sameAsBilling}
              onChange={setSameAsBilling}
              testId="billing-address-checkbox"
            >
              Fakturační adresa je stejná jako dodací adresa
            </Check>
          </div>

          {!sameAsBilling && (
            <fieldset className={f.group}>
              <legend className={f.subhead}>Fakturační adresa</legend>
              <div className={f.fs}>
                <Field
                  label="Jméno"
                  name="billing_address.first_name"
                  autoComplete="billing given-name"
                  value={data["billing_address.first_name"]}
                  onChange={onInput}
                  required
                  data-testid="billing-first-name-input"
                  {...errorText("billing_address.first_name", "Doplň jméno.")}
                />
                <Field
                  label="Příjmení"
                  name="billing_address.last_name"
                  autoComplete="billing family-name"
                  value={data["billing_address.last_name"]}
                  onChange={onInput}
                  required
                  data-testid="billing-last-name-input"
                  {...errorText("billing_address.last_name", "Doplň příjmení.")}
                />
                <Field
                  wide
                  label="Ulice a číslo"
                  name="billing_address.address_1"
                  autoComplete="billing address-line1"
                  value={data["billing_address.address_1"]}
                  onChange={onInput}
                  required
                  data-testid="billing-address-input"
                  suggestions={navrhyFakturacni.map((navrh) => ({
                    value: navrh.ulice,
                    label: [navrh.psc, navrh.mesto].filter(Boolean).join(" "),
                  }))}
                  {...errorText("billing_address.address_1", "Doplň ulici a číslo.")}
                />
                <Field
                  label="PSČ"
                  name="billing_address.postal_code"
                  autoComplete="billing postal-code"
                  inputMode={routeCountry === "cz" ? "numeric" : undefined}
                  value={data["billing_address.postal_code"]}
                  onChange={onInput}
                  required
                  data-testid="billing-postal-input"
                  {...errorText("billing_address.postal_code", "PSČ má 5 číslic.")}
                />
                <Field
                  label="Město"
                  name="billing_address.city"
                  autoComplete="billing address-level2"
                  value={data["billing_address.city"]}
                  onChange={onInput}
                  required
                  data-testid="billing-city-input"
                  suggestions={obceFakturacni.length > 1 ? obceFakturacni.map((obec) => ({ value: obec })) : undefined}
                  {...errorText("billing_address.city", "Doplň město.")}
                />
                {routeCountry !== "cz" && (
                  <Field
                    wide
                    label="Kraj / Okres"
                    name="billing_address.province"
                    autoComplete="billing address-level1"
                    value={data["billing_address.province"]}
                    onChange={onInput}
                    data-testid="billing-province-input"
                  />
                )}
                <PhoneField
                  label="Telefon"
                  hint="nepovinné"
                  name="billing_address.phone"
                  value={data["billing_address.phone"]}
                  onValue={(value) => set("billing_address.phone", value)}
                  countryCode={routeCountry}
                  testId="billing-phone-input"
                />
                <input type="hidden" name="billing_address.country_code" value={routeCountry} />
              </div>
            </fieldset>
          )}

          {nabizetFirmu && (
            <section className={f.firma} aria-labelledby="fom-firma-popis">
              <TextSlot ids={["pokladna.firma_nazev", "pokladna.firma_dic"]} />
              <Check
                name="nakup_na_firmu"
                checked={naFirmu}
                onChange={setNaFirmu}
                testId="company-purchase-checkbox"
              >
                Nakupuji na firmu
              </Check>
              <FirmaIntro kroky={kroky} fallback={texty["pokladna.firma_uvod"]} />

              {naFirmu && (
                <div className={f.fs}>
                  <Field
                    wide
                    label="Název firmy nebo jméno a příjmení"
                    name="shipping_address.company"
                    autoComplete="organization"
                    title={texty["pokladna.firma_nazev"]}
                    value={data["shipping_address.company"]}
                    onChange={onInput}
                    required
                    data-testid="shipping-company-input"
                    {...errorText("shipping_address.company", "Doplň název firmy.")}
                  />
                  <Field
                    label="IČO"
                    name="shipping_address.ico"
                    inputMode={routeCountry === "cz" ? "numeric" : undefined}
                    autoComplete="off"
                    title="Osm číslic, například 27074358."
                    value={data["shipping_address.ico"]}
                    onChange={onInput}
                    required
                    data-testid="shipping-ico-input"
                    {...errorText("shipping_address.ico", "Doplň IČO.")}
                  />
                  <Field
                    label="DIČ"
                    hint="nepovinné"
                    name="shipping_address.dic"
                    autoComplete="off"
                    title={texty["pokladna.firma_dic"]}
                    value={data["shipping_address.dic"]}
                    onChange={onInput}
                    data-testid="shipping-dic-input"
                  />
                  <Field
                    wide
                    label="Ulice a číslo popisné sídla"
                    name="shipping_address.firma_ulice"
                    autoComplete="off"
                    value={data["shipping_address.firma_ulice"]}
                    onChange={onInput}
                    required
                    data-testid="shipping-firma-ulice-input"
                    {...errorText("shipping_address.firma_ulice", "Doplň sídlo firmy.")}
                  />
                  <Field
                    label="PSČ sídla"
                    name="shipping_address.firma_psc"
                    inputMode="numeric"
                    autoComplete="off"
                    value={data["shipping_address.firma_psc"]}
                    onChange={onInput}
                    required
                    data-testid="shipping-firma-psc-input"
                    {...errorText("shipping_address.firma_psc", "Doplň PSČ sídla.")}
                  />
                  <Field
                    label="Město sídla"
                    name="shipping_address.firma_mesto"
                    autoComplete="off"
                    value={data["shipping_address.firma_mesto"]}
                    onChange={onInput}
                    required
                    data-testid="shipping-firma-mesto-input"
                    {...errorText("shipping_address.firma_mesto", "Doplň město sídla.")}
                  />
                </div>
              )}
            </section>
          )}

          {message ? (
            <p className={f.formError} role="alert" data-testid="address-error-message">
              {String(message)}
            </p>
          ) : null}
        </form>
      )}
    </section>
  )
}

/** Úvod nákupu na firmu — věta ze Studia (`adresa.firma`), jinak z Textů obchodu. */
function FirmaIntro({ kroky, fallback }: { kroky?: CopyBlock; fallback?: string }) {
  const block = copyTextWithFallback(kroky, "adresa.firma", fallback ?? "")
  if (!block.text) return null
  return (
    <p id="fom-firma-popis" className={f.note} {...block.attrs}>
      {block.text}
    </p>
  )
}

const copyTextWithFallback = (block: CopyBlock | undefined, label: string, fallback: string) => {
  const path = itemFieldPath(block, label)
  return { text: itemText(block, label, fallback), attrs: path ? editable(block, path) : {} }
}

/**
 * Adresa, která přesně odpovídá návrhu našeptávače (vybraná i dopsaná ručně),
 * doplní PSČ a město — stejně jako stará pokladna (15. 11. 2026).
 */
function useAddressMatch(
  prefix: "shipping_address" | "billing_address",
  data: Data,
  navrhy: { ulice: string; psc: string; mesto: string }[],
  setData: (update: (prev: Data) => Data) => void
) {
  const text = String(data[`${prefix}.address_1`] ?? "").trim().toLowerCase()
  useEffect(() => {
    if (!text) return
    const shoda = navrhy.find((navrh) => navrh.ulice.trim().toLowerCase() === text)
    if (!shoda) return
    setData((prev) => {
      const psc = shoda.psc || prev[`${prefix}.postal_code`]
      const mesto = shoda.mesto || prev[`${prefix}.city`]
      return prev[`${prefix}.postal_code`] === psc && prev[`${prefix}.city`] === mesto
        ? prev
        : { ...prev, [`${prefix}.postal_code`]: psc, [`${prefix}.city`]: mesto }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, navrhy])
}
