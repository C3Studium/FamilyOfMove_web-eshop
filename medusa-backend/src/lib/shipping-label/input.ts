import { z } from "zod"

import { MAX_KUSU, sestavPodani, sluzbyProZasilku, type NastaveniOdesilatele } from "../../modules/ceskaPostaFulfillment/parcel"

/**
 * Zásilka, která nešla přes obchod (stránka Štítky) — co se z formuláře bere
 * a jak z toho vznikne podání České poště.
 *
 * Stejné podání jako u objednávky: pošta vydá číslo a štítek s čárovým kódem.
 * **Nevratné** (storno neexistuje). Prázdný štítek bez podání je v `blank-pdf`.
 *
 * Dobírka má vlastní variabilní symbol (`variabilniSymbolStitku`): číslo
 * objednávky tu není. Jen na adresu, stejně jako v obchodě.
 */
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => v ?? "")

const VAHA = "Váha balíku musí být mezi 0 a 50 kg."
const CENA = "Hodnota zásilky musí být kladné číslo v Kč."
const DOBIRKA = "Dobírka musí být v celých korunách, nejvýš 100 000 Kč."

const ParcelSchema = z.object({
  size: z
    .enum(["S", "M", "L", "XL"])
    .optional()
    .nullable()
    .transform((v) => v ?? null),
  weight_kg: z.coerce
    .number()
    .positive({ message: VAHA })
    .max(50, { message: VAHA })
    .optional()
    .nullable()
    .transform((v) => v ?? null),
})

export const ShippingLabelSchema = z
  .object({
    /** Jedno vyplnění formuláře = jeden klíč; druhé odeslání téhož nic nepodá. */
    request_key: z.string().trim().min(8).max(64),
    recipient: z.object({
      name: text(120),
      company: text(120),
      street: text(120),
      city: text(80),
      postal_code: text(12),
      phone: text(30),
      email: text(160),
    }),
    service: z.enum(["DR", "NB"]).default("DR"),
    point: z
      .object({ zip: text(12), name: text(160), address: text(240) })
      .optional()
      .nullable(),
    fragile: z.boolean().default(false),
    declared_value: z.coerce
      .number()
      .positive({ message: CENA })
      .max(500_000, { message: CENA })
      .optional()
      .nullable()
      .transform((v) => v ?? null),
    /** Kolik má pošta vybrat; půlhaléře pošta odmítá. */
    cod_amount: z.coerce
      .number()
      .int({ message: DOBIRKA })
      .positive({ message: DOBIRKA })
      .max(100_000, { message: DOBIRKA })
      .optional()
      .nullable()
      .transform((v) => v ?? null),
    parcels: z
      .array(ParcelSchema)
      .min(1)
      .max(MAX_KUSU, { message: `Na jednu adresu jde nejvýš ${MAX_KUSU} balíků.` }),
  })
  .superRefine((body, ctx) => {
    const chyba = (message: string) => ctx.addIssue({ code: "custom", message })
    const r = body.recipient
    if (!r.name && !r.company) chyba("Vyplňte jméno příjemce nebo firmu.")

    if (body.service === "NB") {
      if (!body.point?.zip) chyba("Vyberte výdejní místo Balíkovny.")
      if (body.parcels.length > 1) chyba("Do Balíkovny jde jen jeden balík — víc kusů pošta zahodí.")
      if (body.fragile) chyba("Křehké jde jen na adresu, do Balíkovny ho pošta nevezme.")
      if (body.cod_amount) chyba("Dobírka jde jen při doručení na adresu.")
    } else {
      if (!r.street || !r.city) chyba("Vyplňte ulici a město příjemce.")
      if (!/^\d{5}$/.test(r.postal_code.replace(/\s+/g, ""))) chyba("PSČ musí mít pět číslic.")
      if (r.street && !/\d/.test(r.street)) chyba("V ulici chybí číslo domu — bez něj pošta zásilku nepřijme.")
    }
    /* Na adresu stačí telefon (b2b-test 30. 11. 2026); Balíkovna bez e-mailu
       neprojde (250 MISSING_REQUIRED_EMAIL). */
    if (body.service === "NB" && !r.email) chyba("Balíkovna chce e-mail příjemce — pošle mu na něj avízo.")
    if (!r.email && !r.phone) chyba("Vyplňte telefon nebo e-mail příjemce — pošta mu pošle avízo.")
    if (r.email && !z.string().email().safeParse(r.email).success) chyba("Zkontrolujte prosím e-mail příjemce.")
    body.parcels.forEach((parcel, index) => {
      const kus = body.parcels.length > 1 ? `Balík ${index + 1}: ` : ""
      if (!parcel.weight_kg) chyba(`${kus}doplňte váhu v kg.`)
      if (!parcel.size) chyba(`${kus}vyberte velikost.`)
    })
  })

/** `cod_vs` přidává server — formulář ho poslat nemůže. */
export type ShippingLabelInput = z.infer<typeof ShippingLabelSchema> & { cod_vs?: string | null }

/**
 * Variabilní symbol dobírky štítku: deset číslic, na začátku 9 a vteřiny.
 * Pošta chce VS jedinečný; objednávky mají číslo doplněné nulami („0000000096"),
 * takže se s nimi nepotká.
 */
export const variabilniSymbolStitku = (ted: Date = new Date()): string =>
  `9${String(Math.floor(ted.getTime() / 1000) % 1_000_000_000).padStart(9, "0")}`

/** Pošta chce jméno a příjmení zvlášť; formulář má jedno pole. */
export const rozdelJmeno = (cele: string): { first_name: string; last_name: string } => {
  const slova = cele.trim().split(/\s+/).filter(Boolean)
  if (slova.length < 2) return { first_name: "", last_name: slova[0] ?? "" }
  return { first_name: slova.slice(0, -1).join(" "), last_name: slova[slova.length - 1] }
}

/** Komu štítek patří — do seznamu. */
export const popisPrijemce = (input: Pick<ShippingLabelInput, "recipient" | "service" | "point">): string => {
  const kdo = [input.recipient.company, input.recipient.name].filter(Boolean).join(", ")
  const kam = input.service === "NB" ? `Balíkovna ${input.point?.name ?? ""}`.trim() : input.recipient.city
  return [kdo, kam].filter(Boolean).join(", ")
}

export const nazevSouboru = (input: Pick<ShippingLabelInput, "recipient">, oznaceni: string): string => {
  const slug = (input.recipient.company || input.recipient.name || "prijemce")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
  return `Stitek-${slug || "prijemce"}-${oznaceni}.pdf`
}

/** Tělo pro `POST /ZSKService/v1/parcelService`. Čistá funkce — bez sítě. */
export const podaniZeStitku = (
  input: ShippingLabelInput,
  odesilatel: NastaveniOdesilatele,
  datum?: string
): Record<string, unknown> => {
  const kusy = input.parcels.map((parcel) => ({ vaha: Number(parcel.weight_kg), velikost: parcel.size ?? "M" }))
  const { vaha, velikost } = kusy[0]
  if (input.cod_amount && !input.cod_vs) throw new Error("Dobírka nemá variabilní symbol.")
  const dobirka = input.cod_amount ? { castka: input.cod_amount, variabilniSymbol: String(input.cod_vs) } : null
  return sestavPodani({
    serviceCode: input.service,
    vaha,
    velikost,
    kusy,
    prijemce: {
      ...rozdelJmeno(input.recipient.name),
      company: input.recipient.company,
      address_1: input.recipient.street,
      city: input.recipient.city,
      postal_code: input.recipient.postal_code,
      phone: input.recipient.phone,
    },
    email: input.recipient.email,
    vydejna: input.point?.zip ? { zip: input.point.zip, name: input.point.name } : null,
    dobirka,
    /* Bez vlastní hodnoty je zásilka pojištěná aspoň na to, co se má vybrat. */
    udanaCena: input.declared_value ?? input.cod_amount,
    odesilatel,
    sluzby: sluzbyProZasilku({ serviceCode: input.service, krehke: input.fragile, maDobirku: Boolean(dobirka), velikost }),
    datum,
  })
}
