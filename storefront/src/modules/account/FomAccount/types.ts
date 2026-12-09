/*
 * Typy účtu (prototyp fom-account › my-account/types.ts).
 *
 * Děti, tréninky, platby za kroužky a žádosti pojišťovnám backend zatím
 * nezná — jdou z `demoData.ts`. Objednávky e-shopu a údaje rodiče jsou
 * z Medusy (`OrderView`, `AccountUser`).
 */

/** Stránky přihlášeného účtu (sekce v levém sloupci). */
export type AppRoute = "prehled" | "deti" | "treninky" | "platby" | "pojistovny" | "objednavky" | "nastaveni"
/** Obrazovky nepřihlášeného (na /account, `?v=`). */
export type AuthView = "prihlaseni" | "registrace" | "heslo" | "odhlaseno"

/** Týdenní hodina tréninku: d = den v týdnu (0 = neděle … 6 = sobota). */
export type Slot = { d: number; from: string; to: string }
export type Consents = { photo: boolean; alone: boolean; share: boolean }
export type Contact = { name: string; rel: string; tel: string }
/** 1 = byl(a), 0 = chyběl(a), 'o' = omluveno */
export type Attendance = (1 | 0 | "o")[]

export type Kid = {
  id: string
  first: string
  last: string
  born: Date
  /** Barva dítěte napříč účtem (kalendář, pruhy, čipy) + barva textu na ní. */
  color: string
  textColor: string
  group: string
  level?: string
  coach?: string
  coachTel?: string
  place?: string
  slots: Slot[]
  since?: string
  /** Kód zdravotní pojišťovny ('111' = VZP …) + maskované číslo pojištěnce. */
  insurer: string
  insuredNo?: string
  paidTill?: Date
  plan?: string
  health?: string
  contacts: Contact[]
  consents: Consents
  attendance?: Attendance
  /** Nové dítě čeká na zařazení do skupiny. */
  wantedGroup?: string
  /** Skutečný účet: přihlášky dítěte (kroužky i tábory). */
  registrations?: { id: string; no: string; kind: "club" | "camp"; state: string; group_id?: string | null; camp_id?: string | null }[]
}

export type Insurer = { code: string; short: string; name: string; amount: number; how: string; ownForm?: boolean }

/** Předpis platby. Zaplacený, když má `paid`. `extends` = po zaplacení se „zaplaceno do" posune na tohle datum. */
export type Charge = {
  no: string
  kid: string | null
  title: string
  sub: string
  amount: number
  due?: Date
  paid?: Date
  method?: string
  insurable?: boolean
  extends?: Date
  /** Skutečný účet: variabilní symbol, QR platba (SPD), stav a doklad po zaplacení. */
  vs?: string
  spd?: string | null
  state?: string
  doc?: string | null
}

export type InsuranceRequest = { no: string; kid: string; insurer: string; charge: string; status: "wait" | "done" | "rejected"; date: Date; text: string; doc?: string | null }

export type Registration = {
  id: string
  from: Date
  to?: Date
  title: string
  place: string
  time?: string
  kid: string
  status: [string, "" | "w" | "n"]
  note: string
  event?: boolean
  open?: boolean
  camp?: boolean
  past?: boolean
  /** Skutečný účet: číslo přihlášky, doklady a předpisy tábora, fotky z akce, chybějící dokumenty. */
  no?: string
  photos?: string | null
  missingDocs?: { key: string; title: string; note?: string | null }[]
  docs?: { id: string; title: string }[]
  charges?: string[]
}
export type DayOff = { from: Date; to: Date; label: string }
export type MakeupSlot = { id: string; date: Date; from: string; to: string; title: string; place: string; forKids: string[]; free: number }

/** Všechno, co čtou stránky kroužků. Ukázka: `demoAccountData`; jinak z API. */
export type AccountDataSet = {
  today: Date
  kids: Kid[]
  insurers: Insurer[]
  charges: Charge[]
  requests: InsuranceRequest[]
  registrations: Registration[]
  daysOff: DayOff[]
  makeups: MakeupSlot[]
  bank: { account: string; bankName: string; holder: string; iban?: string }
  club: { name: string; ico: string; city: string; signer: string }
  household?: string
}

/** Jeden trénink / akce v kalendáři a seznamech. */
export type Session = {
  id: string
  kid: string
  date: Date
  from: string
  to: string
  title: string
  place: string
  excused?: boolean
  makeup?: boolean
  event?: boolean
}

/* ── Z Medusy ─────────────────────────────────────────────────────────── */

/** Stav objednávky pro výpis: na cestě / doručeno / vráceno / přijato / zrušeno. */
export type OrderStatus = "ship" | "done" | "ret" | "new" | "cancel"

export type OrderLineView = {
  id: string
  title: string
  variant: string
  qty: number
  /** Celkem za řádek (v hlavní jednotce měny). */
  total: number
  thumb: string | null
  /** Pro „Koupit znovu" — bez varianty se řádek do košíku nevrátí. */
  variantId: string | null
}

/** Objednávka e-shopu pro účet — z Medusy (`listOrders`), v ukázce z `demoData`. */
export type OrderView = {
  id: string
  no: string
  /** ISO datum (serializovatelné do klienta). */
  date: string
  status: OrderStatus
  /** Popisek stavu z backendu, když ho zná (jinak podle `status`). */
  statusLabel?: string
  lines: OrderLineView[]
  shipping: { label: string; price: number }
  payment: string
  total: number
  currency: string
  /** Detail objednávky (reklamace, vrácení, úpravy) — jen u Medusy. */
  detailHref?: string
  tracking?: string
}

/** Kdo je přihlášený. `mode` = odkud data kroužků: ukázka plná / prázdná / skutečný účet. */
export type AccountUser = {
  first: string
  last: string
  email: string
  phone: string
  photoUrl: string | null
  mode: "full" | "new" | "real"
  /** Fakturační adresa z Medusy (výchozí), pokud ji má. */
  address: {
    id: string | null
    street: string
    zip: string
    city: string
    country: string
    company: string
  }
  ico: string
}
