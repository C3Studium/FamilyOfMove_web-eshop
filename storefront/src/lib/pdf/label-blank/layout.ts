import type { ObrazekStitku } from "./images"
/** `backend/src/lib/shipping-label/sizes.ts`. */
export type VelikostBaliku = "S" | "M" | "L" | "XL"

/**
 * Štítek České pošty (stránka Štítky, 30. 11. 2026) — co kde leží. Z téhož je
 * prázdný štítek i živý náhled zásilky.
 *
 * Rozložení je přesně ze štítku, který pošta vrací k zásilce objednávky
 * (A6, body PDF, počátek vlevo dole). Čárový kód se nekreslí NIKDY: podací číslo
 * vydává jen pošta a nic, co ho napodobuje, se sem nesmí dostat.
 *
 * Jedno rozložení pro server (PDF) i živý náhled v administraci. Za běhu nic
 * neimportuje — smí do prohlížeče (test browser-safe-imports).
 */
export const A6 = { w: 297.64, h: 419.53 }

export type BalikStitku = {
  size: VelikostBaliku | null
  weight_kg: number | null
}

/** Na adresu: ulice, město a PSČ; do Balíkovny: místo a jeho PSČ. */
export type AdresatStitku = { name: string; /** Osoba pod firmou. */ person?: string; street: string; city: string; postal_code: string }

export type PodobaStitku = {
  service: "DR" | "NB"
  /** `null` = odesílatel se nevytiskne (údaje se ještě načítají). */
  sender: { name: string; address: string } | null
  /** `null` = prázdný štítek, adresa se dopíše rukou. */
  recipient: AdresatStitku | null
  /** PSČ podací pošty („PP:" vpravo nahoře); prázdné = nevytiskne se. */
  postCode: string
  parcels: BalikStitku[]
  fragile: boolean
  /** Dobírka v Kč; pošta ji tiskne jen na první balík. Prázdný štítek ji nemá. */
  cod?: number | null
}

export type PrvekTextu = {
  typ: "text"
  text: string
  x: number
  y: number
  size: number
  bold?: boolean
  zarovnani?: "vlevo" | "stred" | "vpravo"
  /** Otočené o 90° — popisky vlevo. */
  svisle?: boolean
  /** Delší text se zmenší, ať se vejde. */
  max?: number
}

export type Prvek =
  | { typ: "cara"; x1: number; y1: number; x2: number; y2: number }
  | { typ: "obrazek"; klic: ObrazekStitku; x: number; y: number; w: number; h: number }
  | PrvekTextu

export const pscSMezerou = (psc: string): string => {
  const cislice = psc.replace(/\s+/g, "")
  return /^\d{5}$/.test(cislice) ? `${cislice.slice(0, 3)} ${cislice.slice(3)}` : psc.trim()
}

/** „Mírové náměstí 1396, 397 01 Písek" → jméno / ulice / město / PSČ, jak to tiskne pošta. */
export const radkyOdesilatele = (sender: { name: string; address: string }): string[] => {
  const casti = sender.address
    .split(",")
    .map((cast) => cast.trim())
    .filter(Boolean)
  const adresa = casti.flatMap((cast) => {
    const m = /^(\d{3} ?\d{2})\s+(.+)$/.exec(cast)
    return m ? [m[2], pscSMezerou(m[1])] : [cast]
  })
  return [sender.name.trim(), ...adresa].filter(Boolean).slice(0, 4)
}

/** „4,200" — pošta tiskne váhu na tři desetinná místa. */
export const vahaNaStitku = (kg: number | null): string =>
  typeof kg === "number" && kg > 0 ? kg.toFixed(3).replace(".", ",") : ""

/** „1 500" — bez haléřů, pošta je u dobírky nebere (na štítek píše „=1500"). */
export const castkaNaStitku = (castka: number): string => String(Math.round(castka)).replace(/\B(?=(\d{3})+$)/g, " ")

/** Značky pod adresou: první stojí na 5,67 a další vždy o 34,02 bodu dál. */
const ZNACKA = { x: 5.67, y: 188.34, strana: 28.35, krok: 34.02 }

export const prvkyStitku = (stitek: PodobaStitku, index: number): Prvek[] => {
  const balik = stitek.parcels[index]
  const celkem = stitek.parcels.length
  const naAdresu = stitek.service === "DR"
  const prvky: Prvek[] = []
  const cara = (x1: number, y1: number, x2: number, y2: number) => {
    prvky.push({ typ: "cara", x1, y1, x2, y2 })
  }
  const text = (hodnota: string, x: number, y: number, size: number, dalsi: Partial<PrvekTextu> = {}) => {
    if (hodnota.trim()) prvky.push({ ...dalsi, typ: "text", text: hodnota, x, y, size })
  }

  /* Rámeček: vodorovné čáry a svislá u popisků. */
  for (const y of [377.008, 306.142, 221.103, 184.252, 170.079]) cara(1.417, y, 296.22, y)
  cara(28.346, 377.008, 28.346, 221.103)
  text("ODESÍLATEL", 13.554, 318.053, 8, { svisle: true })
  text("From", 23.154, 332.95, 8, { svisle: true })
  text("ADRESÁT", 13.554, 244.803, 8, { svisle: true })
  text("To", 23.154, 259.4, 8, { svisle: true })

  if (naAdresu) prvky.push({ typ: "obrazek", klic: "logoAdresa", x: 8.5, y: 380.97, w: 134.36, h: 34.02 })
  else prvky.push({ typ: "obrazek", klic: "logoBalikovna", x: 8.5, y: 384.97, w: 141.73, h: 19.84 })
  if (stitek.postCode.trim()) text(`PP: ${pscSMezerou(stitek.postCode)}`, 223.94, 379.84, 11)

  if (stitek.sender) {
    radkyOdesilatele(stitek.sender).forEach((radek, i) => text(radek, 34.04, 350.63 - i * 12.645, 10, { max: 258 }))
  }

  if (stitek.recipient) {
    const { name, person = "", street, city, postal_code } = stitek.recipient
    const psc = pscSMezerou(postal_code)
    const radek = (hodnota: string, y: number, size: number, bold: boolean) => text(hodnota, 34.04, y, size, { bold, max: 258 })
    /* S osobou pod firmou se firma posune o řádek výš. */
    const osoba = person.trim()
    if (naAdresu) {
      radek(name, osoba ? 291.69 : 275.22, 12, true)
      radek(osoba, 275.22, 12, false)
      radek(street, 259.49, 12, false)
      radek(city, 243.76, 14, true)
      radek(psc, 226.49, 15, true)
    } else {
      radek(name, osoba ? 275.22 : 259.49, 12, true)
      radek(osoba, 259.49, 12, false)
      radek("Balíkovna", 243.76, 12, false)
      radek(`${psc} ${city}`.trim(), 226.49, 15, true)
    }
  }

  /* Značky se skládají zleva, jen ty, které k balíku patří. */
  let x = ZNACKA.x
  const misto = (): number => {
    const tady = x
    x += ZNACKA.krok
    return tady
  }
  const znacka = (klic: ObrazekStitku): number => {
    const tady = misto()
    prvky.push({ typ: "obrazek", klic, x: tady, y: ZNACKA.y, w: ZNACKA.strana, h: ZNACKA.strana })
    return tady
  }
  if (naAdresu && stitek.cod && index === 0) {
    prvky.push({ typ: "obrazek", klic: "dobirka", x, y: ZNACKA.y, w: 85.04, h: ZNACKA.strana })
    text(`=${Math.round(stitek.cod)}`, x + 70.5, 190.34, 14, { bold: true, zarovnani: "vpravo", max: 66 })
    x += 85.04 + (ZNACKA.krok - ZNACKA.strana)
  }
  /* Do Balíkovny jde každý balík zvlášť, pošta tam 1/2 netiskne. */
  if (naAdresu && celkem > 1) {
    const tady = znacka("kusy")
    text(String(index + 1), tady + 12.9, 190.34, 5, { bold: true, zarovnani: "vpravo" })
    text(String(celkem), tady + 16, 190.34, 5, { bold: true })
  }
  znacka(naAdresu ? "dum" : "posta")
  if (naAdresu && stitek.fragile) znacka("krehke")
  if (balik.size) {
    const stred = misto() + ZNACKA.strana / 2
    text(balik.size, stred, 195.6, balik.size.length > 1 ? 21 : 26.5, { bold: true, zarovnani: "stred" })
    text("VELIKOST", stred, 189.5, 5.6, { bold: true, zarovnani: "stred" })
  }

  prvky.push({ typ: "obrazek", klic: "vaha", x: 235.27, y: ZNACKA.y, w: 56.69, h: ZNACKA.strana })
  text(vahaNaStitku(balik.weight_kg), 274.7, 198.6, 9, { zarovnani: "stred", max: 26 })

  text("Pozn.:", 5.67, 174.02, 9)
  return prvky
}
