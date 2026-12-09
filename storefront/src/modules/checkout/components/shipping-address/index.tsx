import { HttpTypes } from "@medusajs/types"
import { motion, type Variants } from "framer-motion"
import Checkbox from "@modules/common/components/checkbox"
import Input from "@modules/common/components/input"
import PhoneInput from "@modules/common/components/phone-input"
import { mapKeys } from "lodash"
import React, { useEffect, useMemo, useState } from "react"
import AddressSelect from "../address-select"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { useCopyBlock } from "@modules/common/components/cms-text/copy-context"
import styles from "./style.module.scss"
import { useTexty } from "@lib/context/texty"
import { countryNameCs } from "@lib/util/country-name-cs"
import { usePscMesto } from "@lib/hooks/use-psc-mesto"
import { useAdresaNapoveda } from "@lib/hooks/use-adresa-napoveda"

/*
 * Nájezdová geometrie v jednotce toho, proti čemu se pohybuje.
 *
 * Blok stoupá proti obrazovce, takže jeho posun patří do vh, ne do px:
 * původních 12px čtených na referenčním okně vysokém 1080 je 12/1080 = 1.11vh
 * (8.5px na laptopu 768, 15px na desktopu 1351). Posun položek uvnitř si drží
 * poměr, který návrh měl — 8/12 — místo druhého ručně vybraného čísla.
 *
 * Obě strany interpolace nesou stejný tvar výrazu ("1.11vh" ↔︎ "0vh"); kdyby
 * cíl zůstal číslem 0, framer by míchal px s vh a animace by skočila.
 */
const PROMPT_RISE_VH = 1.11
/** Položka uvnitř bloku: 8/12 posunu bloku. */
const PROMPT_ITEM_RISE_VH = +(PROMPT_RISE_VH * (8 / 12)).toFixed(2) // 0.74

const savedAddressPromptVariants: Variants = {
  hidden: {
    opacity: 0,
    y: `${PROMPT_RISE_VH}vh`,
  },
  visible: {
    opacity: 1,
    y: "0vh",
    transition: {
      duration: 0.56,
      ease: [0.22, 1, 0.36, 1],
      staggerChildren: 0.08,
      delayChildren: 0.06,
    },
  },
}

const savedAddressPromptItemVariants: Variants = {
  hidden: { opacity: 0, y: `${PROMPT_ITEM_RISE_VH}vh` },
  visible: {
    opacity: 1,
    y: "0vh",
    transition: {
      duration: 0.46,
      ease: [0.22, 1, 0.36, 1],
    },
  },
}

const ShippingAddress = ({
  customer,
  cart,
  checked,
  onChange,
  countryCode,
  companyPurchase = true,
}: {
  customer: HttpTypes.StoreCustomer | null
  cart: HttpTypes.StoreCart | null
  checked: boolean
  onChange: () => void
  countryCode: string
  /** Nabízet nákup na firmu? Z nastavení obchodu, jen zobrazení. */
  companyPurchase?: boolean
}) => {
  /* Věty z administrace (Právní věci a texty → Texty obchodu). */
  const texty = useTexty()
  /* Dvě pomocné věty z CMS (`pokladna.kroky`); popisky polí a pozdrav se
     jménem zůstávají v kódu. Bez provideru věty z kódu. */
  const steps = useCopyBlock("pokladna.kroky")
  const routeCountry = countryCode.toLowerCase()
  const [formData, setFormData] = useState<Record<string, any>>({
    "shipping_address.first_name": cart?.shipping_address?.first_name || "",
    "shipping_address.last_name": cart?.shipping_address?.last_name || "",
    "shipping_address.address_1": cart?.shipping_address?.address_1 || "",
    "shipping_address.company": cart?.shipping_address?.company || "",
    "shipping_address.postal_code": cart?.shipping_address?.postal_code || "",
    "shipping_address.city": cart?.shipping_address?.city || "",
    "shipping_address.country_code": routeCountry,
    "shipping_address.province": cart?.shipping_address?.province || "",
    "shipping_address.phone": cart?.shipping_address?.phone || "",
    "shipping_address.ico": (cart?.metadata?.firma_ico as string) || "",
    "shipping_address.dic": (cart?.metadata?.firma_dic as string) || "",
    "shipping_address.firma_ulice": (cart?.metadata?.firma_ulice as string) || "",
    "shipping_address.firma_psc": (cart?.metadata?.firma_psc as string) || "",
    "shipping_address.firma_mesto": (cart?.metadata?.firma_mesto as string) || "",
    email: cart?.email || "",
  })

  /*
   * Nákup na firmu.
   *
   * Odvozeno z košíku, ne jen z prázdného stavu: kdo se v checkoutu vrátí
   * o krok zpět, má firemní pole vyplněná a zaškrtnutí by musel opakovat.
   * Je-li v košíku název firmy nebo IČO, byl to firemní nákup.
   */
  const [naFirmu, setNaFirmu] = useState<boolean>(() =>
    Boolean(cart?.shipping_address?.company || cart?.metadata?.firma_ico)
  )

  /*
   * Nabízet firemní nákup vůbec?
   *
   * Vypnuté v administraci celou sekci schová. S jednou výjimkou: když už
   * košík firemní údaje NESE — někdo je vyplnil, než se volba vypnula, nebo
   * se vrátil o krok zpět — sekce zůstane. Jinak by se ty údaje v košíku
   * držely dál a zákazník by je neměl jak odebrat, a to je horší než políčko
   * navíc. Čte se z košíku, ne ze zaškrtnutí, ať sekce nezmizí pod rukou
   * tomu, kdo si ji právě odškrtl.
   */
  const firmaVKosiku = Boolean(
    cart?.shipping_address?.company || cart?.metadata?.firma_ico
  )
  const nabizetFirmu = companyPurchase || firmaVKosiku

  const countriesInRegion = useMemo(
    () => cart?.region?.countries?.map((c) => c.iso_2),
    [cart?.region]
  )

  // check if customer has saved addresses that are in the current region
  const addressesInRegion = useMemo(
    () =>
      customer?.addresses.filter(
        (a) => a.country_code && countriesInRegion?.includes(a.country_code)
      ),
    [customer?.addresses, countriesInRegion]
  )

  const setFormAddress = (
    address?: HttpTypes.StoreCartAddress,
    email?: string
  ) => {
    address &&
      setFormData((prevState: Record<string, any>) => ({
        ...prevState,
        "shipping_address.first_name": address?.first_name || "",
        "shipping_address.last_name": address?.last_name || "",
        "shipping_address.address_1": address?.address_1 || "",
        "shipping_address.company": address?.company || "",
        "shipping_address.postal_code": address?.postal_code || "",
        "shipping_address.city": address?.city || "",
        "shipping_address.country_code": routeCountry,
        "shipping_address.province": address?.province || "",
        "shipping_address.phone": address?.phone || "",
      }))

    email &&
      setFormData((prevState: Record<string, any>) => ({
        ...prevState,
        email: email,
      }))
  }

  useEffect(() => {
    // Ensure cart is not null and has a shipping_address before setting form data
    if (cart && cart.shipping_address) {
      setFormAddress(cart?.shipping_address, cart?.email)
    }

    if (cart && !cart.email && customer?.email) {
      setFormAddress(undefined, customer.email)
    }
  }, [cart, routeCountry]) // route country is the source of truth

  /* Našeptávač adres (Mapy.cz, 15. 11. 2026) — bez klíče na serveru prázdný. */
  const navrhyAdres = useAdresaNapoveda(
    formData["shipping_address.address_1"],
    formData["shipping_address.country_code"]
  )

  /*
   * Adresa, která přesně odpovídá návrhu (vybraná ze seznamu i dopsaná
   * ručně), doplní PSČ a město (15. 11. 2026). Samotný výběr ze seznamu
   * nestačil: návrhy se při psaní obnovují a okamžik výběru se míjel.
   */
  const adresaText = String(formData["shipping_address.address_1"] ?? "").trim().toLowerCase()
  useEffect(() => {
    if (!adresaText) return
    const shoda = navrhyAdres.find((navrh) => navrh.ulice.trim().toLowerCase() === adresaText)
    if (!shoda) return
    setFormData((pred: Record<string, any>) => {
      const psc = shoda.psc || pred["shipping_address.postal_code"]
      const mesto = shoda.mesto || pred["shipping_address.city"]
      return pred["shipping_address.postal_code"] === psc && pred["shipping_address.city"] === mesto
        ? pred
        : { ...pred, "shipping_address.postal_code": psc, "shipping_address.city": mesto }
    })
  }, [adresaText, navrhyAdres])

  const handleChange = (
    e: React.ChangeEvent<
      HTMLInputElement | HTMLInputElement | HTMLSelectElement
    >
  ) => {
    /* Vybraná adresa z našeptávače doplní i PSČ a město. */
    const vybrana =
      e.target.name === "shipping_address.address_1"
        ? navrhyAdres.find((navrh) => navrh.ulice === e.target.value)
        : undefined
    setFormData({
      ...formData,
      [e.target.name]: e.target.value,
      ...(vybrana?.psc ? { "shipping_address.postal_code": vybrana.psc } : {}),
      ...(vybrana?.mesto ? { "shipping_address.city": vybrana.mesto } : {}),
    })
  }

  /* PSČ doplní město (14. 11. 2026): jedna obec → rovnou, víc → nabídka
     u pole Město. Prázdné město jen doplní, napsané nikdy nepřepíše. */
  const obcePodlePsc = usePscMesto(
    formData["shipping_address.postal_code"],
    formData["shipping_address.country_code"],
    (mesto) =>
      setFormData((pred: Record<string, any>) =>
        pred["shipping_address.city"]
          ? pred
          : { ...pred, "shipping_address.city": mesto }
      )
  )

  return (
    <div className={styles.root}>
      {customer && (addressesInRegion?.length || 0) > 0 && (
        <motion.section
          className={styles.addressPrompt}
          variants={savedAddressPromptVariants}
          initial="hidden"
          animate="visible"
          aria-labelledby="saved-addresses-heading"
        >
          {/* Jen výběr uložených adres (15. 11. 2026, vývojář) — pozdrav
              „Vítejte zpět, …" a věta k němu zabíraly půl šířky a výběr
              vedle se kvůli nim zkracoval („Kam vám to má…"). */}
          <motion.div
            className={styles.addressPromptSelect}
            variants={savedAddressPromptItemVariants}
          >
            <AddressSelect
              addresses={addressesInRegion || []}
              addressInput={
                mapKeys(formData, (_, key) =>
                  key.replace("shipping_address.", "")
                ) as HttpTypes.StoreCartAddress
              }
              onSelect={setFormAddress}
            />
          </motion.div>
        </motion.section>
      )}
      <div className={styles.formGrid}>
        <Input
          label="Jméno"
          name="shipping_address.first_name"
          autoComplete="given-name"
          value={formData["shipping_address.first_name"]}
          onChange={handleChange}
          required
          data-testid="shipping-first-name-input"
          className={styles.input}
          variant="contact"
        />
        <Input
          label="Příjmení"
          name="shipping_address.last_name"
          autoComplete="family-name"
          value={formData["shipping_address.last_name"]}
          onChange={handleChange}
          required
          data-testid="shipping-last-name-input"
          className={styles.input}
          variant="contact"
        />
        <Input
          label="Adresa"
          name="shipping_address.address_1"
          autoComplete="address-line1"
          value={formData["shipping_address.address_1"]}
          onChange={handleChange}
          required
          data-testid="shipping-address-input"
          className={styles.input}
          variant="contact"
          list={navrhyAdres.length ? "adresy-napoveda-dodaci" : undefined}
        />
        {navrhyAdres.length > 0 && (
          <datalist id="adresy-napoveda-dodaci">
            {navrhyAdres.map((navrh) => (
              <option
                key={`${navrh.ulice}|${navrh.psc}|${navrh.mesto}`}
                value={navrh.ulice}
                label={[navrh.psc.replace(/^(\d{3})(\d{2})$/, "$1 $2"), navrh.mesto].filter(Boolean).join(" ")}
              />
            ))}
          </datalist>
        )}
        <Input
          label="PSČ"
          name="shipping_address.postal_code"
          autoComplete="postal-code"
          inputMode={routeCountry === "cz" ? "numeric" : undefined}
          value={formData["shipping_address.postal_code"]}
          onChange={handleChange}
          required
          data-testid="shipping-postal-code-input"
          className={styles.input}
          variant="contact"
        />
        <Input
          label="Město"
          name="shipping_address.city"
          autoComplete="address-level2"
          value={formData["shipping_address.city"]}
          onChange={handleChange}
          required
          data-testid="shipping-city-input"
          className={styles.input}
          variant="contact"
          list={obcePodlePsc.length > 1 ? "obce-podle-psc-dodaci" : undefined}
        />
        {obcePodlePsc.length > 1 && (
          <datalist id="obce-podle-psc-dodaci">
            {obcePodlePsc.map((obec) => (
              <option key={obec} value={obec} />
            ))}
          </datalist>
        )}
        <div className={styles.countryField}>
          <span className={styles.countryLabel}>Země doručení</span>
          <strong>{countryNameCs(routeCountry, cart?.region?.countries?.find((country) => country.iso_2 === routeCountry)?.display_name)}</strong>
          <span>{texty["checkout.shipping_address_1"]}</span>
        </div>
        <input
          type="hidden"
          name="shipping_address.country_code"
          value={routeCountry}
          data-testid="shipping-country-select"
        />
        {/*
          * Kraj se v české verzi obchodu neptáme — PSČ ho určuje samo a
          * dopravci ho z něj čtou. Je to políčko navíc na formuláři, který je
          * na telefonu stejně nejdelší částí pokladny.
          *
          * Zemi drží adresa (`routeCountry`), ne výběr ve formuláři, takže se
          * to za běhu nemůže změnit — a na `/sk`, `/de` a dalších verzích, kde
          * kraj něco znamená, pole zůstává.
          */}
        {routeCountry !== "cz" && (
          <Input
            label="Kraj / Okres"
            name="shipping_address.province"
            autoComplete="address-level1"
            value={formData["shipping_address.province"]}
            onChange={handleChange}
            data-testid="shipping-province-input"
            className={styles.input}
            variant="contact"
          />
        )}
      </div>
      {/* E-mail a telefon hned pod jménem a adresou (16. 11. 2026, vývojář),
          zaškrtávátko fakturační adresy až za nimi. */}
      <div className={styles.contactGrid}>
        <Input
          label="E-mail"
          name="email"
          type="email"
          title="Enter a valid email address."
          autoComplete="email"
          value={formData.email}
          onChange={handleChange}
          required
          data-testid="shipping-email-input"
          className={styles.input}
          variant="contact"
        />
        {/* Událost z PhoneInputu nese jen target.name/value — přesně to,
            co handleChange čte; typ se proto jen zúží přetypováním. */}
        <PhoneInput
          label="Telefon"
          name="shipping_address.phone"
          value={formData["shipping_address.phone"]}
          onChange={(e) =>
            handleChange(e as React.ChangeEvent<HTMLInputElement>)
          }
          data-testid="shipping-phone-input"
          className={styles.input}
          variant="contact"
        />
      </div>
      <div className={styles.checkboxRow}>
        <Checkbox
          label="Fakturační adresa je stejná jako dodací adresa"
          name="same_as_billing"
          checked={checked}
          onChange={onChange}
          data-testid="billing-address-checkbox"
        />
      </div>
        {/*
          Firemní nákup je vlastní formulář, ne pár políček navíc.

          „Společnost" tu kdysi stálo pro všechny a devět z deseti lidí nakupuje
          jako fyzická osoba — pro ně to bylo prázdné pole k přeskočení. Firma
          naopak potřebuje víc než jen název: bez IČO a sídla nejde vystavit
          doklad a zjistí se to až po zaplacení.

          Proto stojí až pod kontaktem, ve vlastním rámu a s vlastní mřížkou:
          jsou to fakturační údaje odběratele, ne další řádek dodací adresy.
          Zabalené v <section> i kvůli odečítačkám — nadpis říká, čeho se ta
          pole týkají.

          Pole se vykreslují jen zaškrtnuté. Nezaškrtnuté se neodešlou vůbec,
          takže se v košíku vyprázdní i případná dřívější hodnota — to je
          správně, není to firemní nákup.
        */}
        {nabizetFirmu && (
          <section className={styles.firmaSekce} aria-labelledby="firma-nadpis">
            <div className={styles.firmaHlavicka}>
              <Checkbox
                label="Nakupuji na firmu"
                name="nakup_na_firmu"
                checked={naFirmu}
                onChange={() => setNaFirmu((stav) => !stav)}
                data-testid="company-purchase-checkbox"
              />
              <p
                id="firma-nadpis"
                className={styles.firmaPopis}
                {...editableItem(steps, "adresa.firma")}
              >
                {itemText(
                  steps,
                  "adresa.firma",
                  texty["pokladna.firma_uvod"]
                )}
              </p>
            </div>

            {naFirmu && (
              <div className={styles.firmaGrid}>
                <Input
                  label="Název firmy nebo jméno a příjmení"
                  name="shipping_address.company"
                  value={formData["shipping_address.company"]}
                  onChange={handleChange}
                  autoComplete="organization"
                  required
                  title={texty["pokladna.firma_nazev"]}
                  data-testid="shipping-company-input"
                  className={`${styles.input} ${styles.firmaSiroke}`}
                  variant="contact"
                />
                <Input
                  label="IČO"
                  name="shipping_address.ico"
                  value={formData["shipping_address.ico"]}
                  onChange={handleChange}
                  inputMode={routeCountry === "cz" ? "numeric" : undefined}
                  autoComplete="off"
                  required
                  title="Osm číslic, například 27074358."
                  data-testid="shipping-ico-input"
                  className={styles.input}
                  variant="contact"
                />
                <Input
                  label="DIČ"
                  name="shipping_address.dic"
                  value={formData["shipping_address.dic"]}
                  onChange={handleChange}
                  autoComplete="off"
                  title={texty["pokladna.firma_dic"]}
                  data-testid="shipping-dic-input"
                  className={styles.input}
                  variant="contact"
                />
                {/* Sídlo zvlášť: na dokladu musí být sídlo nebo místo podnikání,
                    a to se s adresou, kam se zboží veze, běžně neshoduje. */}
                <Input
                  label="Ulice a číslo popisné sídla"
                  name="shipping_address.firma_ulice"
                  value={formData["shipping_address.firma_ulice"]}
                  onChange={handleChange}
                  autoComplete="off"
                  required
                  data-testid="shipping-firma-ulice-input"
                  className={`${styles.input} ${styles.firmaSiroke}`}
                  variant="contact"
                />
                <Input
                  label="PSČ sídla"
                  name="shipping_address.firma_psc"
                  value={formData["shipping_address.firma_psc"]}
                  onChange={handleChange}
                  inputMode="numeric"
                  autoComplete="off"
                  required
                  data-testid="shipping-firma-psc-input"
                  className={styles.input}
                  variant="contact"
                />
                <Input
                  label="Město sídla"
                  name="shipping_address.firma_mesto"
                  value={formData["shipping_address.firma_mesto"]}
                  onChange={handleChange}
                  autoComplete="off"
                  required
                  data-testid="shipping-firma-mesto-input"
                  className={styles.input}
                  variant="contact"
                />
              </div>
            )}
          </section>
        )}
    </div>
  )
}

export default ShippingAddress
