/**
 * Vstupy PDF dokladů — kopie typů z backendu (`lib/potvrzeni-zakazky/fields.ts`
 * `CommissionConfirmationInput`, `lib/workshop-sheet/data.ts` `WorkshopSheet`).
 * Data skládá backend (Medusa dnes, Rust zítra), storefront jen vykresluje
 * (`app/api/internal/pdf/render`). Měnit jen spolu s backendem.
 */

export type CommissionConfirmationInput = {
  /**
   * Který ze dvou dokumentů se sází (24. 10. 2026).
   *
   * - `zakazka` — výroba podle zadání: nese brief, zálohu, dobu výroby
   *   a výjimku z odstoupení (§ 1837 písm. d) OZ).
   * - `objednavka` — kupní smlouva na běžné zboží: nese seznam položek,
   *   lhůtu odeslání a **právo odstoupit do 14 dnů**, tedy přesně opačný
   *   příběh než zakázka.
   *
   * Společné zůstává všechno ostatní — strany, ceny, vady, souhlasy
   * i celé rozvržení, stránkování a patička.
   */
  kind: "zakazka" | "objednavka"
  /**
   * Položky objednávky — jen u `objednavka`, kde zastávají to, čím je
   * u zakázky zadání. Službové řádky (doprava, balné) sem nepatří, ty jsou
   * v cenové tabulce.
   */
  items: {
    title: string
    /** „2×" u množství nad jedna, jinak prázdné. */
    quantity: string
    amount: string
  }[]
  /** Jen u `objednavka`: co se zákazníkovi slibuje o odeslání a vrácení. */
  delivery: {
    /** Věta z právních údajů (`delivery.dispatchTime`), nebo „neuvedeno". */
    dispatch: string
    /**
     * Odhad nákladů na vrácení zboží (`withdrawal.returnCostEstimate`).
     *
     * § 1820 odst. 1 písm. g) OZ ho chce u zboží, které pro svou povahu
     * nelze vrátit obvyklou poštovní cestou — výrobky křehká je, takže
     * sem patří. Prázdné = údaj chybí a věta se vynechá.
     */
    return_cost: string
  }
  order: {
    /** „#1234" — číslo objednávky, jak ho zná zákazník. */
    number: string
    placed_at: string
    confirmed_at: string
    /**
     * Okamžik, který PDF nese jako datum vytvoření (metadata dokumentu) —
     * pevná hodnota, ať stejný vstup dá stejné bajty.
     */
    placed_at_iso: string
  }
  terms: {
    /** „15. 10. 2026" — znění OP, se kterým zákazník souhlasil. */
    version: string
    /** Surová verze (`2026-10-15`) pro `confirmation_terms_version`; null bez verze. */
    version_raw: string | null
  }
  seller: {
    brand: string
    name: string
    address: string
    ico: string
    email: string
    phone: string
    /** „zapsaná v živnostenském rejstříku vedeném …" (§ 435 OZ). */
    register: string
  }
  customer: {
    name: string
    address: string
    email: string
    phone: string
  }
  product: {
    title: string
    /** „ — Modrá glazura" nebo prázdné u výchozí varianty. */
    variant_suffix: string
  }
  brief: {
    text: string
    /** Adresy fotek zadání (https), nejvýš 3 — generátor je stáhne. */
    photos: string[]
  }
  shipping: {
    method: string
  }
  price: {
    /** „Kč" u CZK, jinak kód měny. */
    currency: string
    item: string
    /** Ostatní zboží v objednávce mimo zakázku (smíšený košík), null = nic. */
    other: string | null
    shipping: string
    total: string
    paid: string
    deposit: string
    balance: string
    /**
     * Objednávka má víc položek (další zakázka nebo běžné zboží) → Celkem /
     * Zaplaceno / Zbývá platí PRO TUTO POLOŽKU; doprava a balné jsou jen
     * informace (platí se jednou s objednávkou) a `other` se netiskne.
     */
    per_item: boolean
    /** Věta pod tabulkou u `per_item` („Objednávka obsahuje další položky; doprava … se platí jednou s objednávkou."), jinak null. */
    note: string | null
  }
  deposit: {
    method: string
    paid_at: string
  }
  mto: {
    /** Smluvní záloha v procentech („25"). */
    deposit: string
    lead_time_min: string
    lead_time_max: string
  }
  vat: {
    /** „, nejsme plátci DPH" · „ včetně DPH" · „" (údaj chybí). */
    note: string
  }
  links: {
    complaints: string
    /** Poučení o odstoupení — jen u `objednavka`, kde se na ně odkazuje. */
    withdrawal: string
  }
  consent: {
    terms_at: string
    mto_at: string
  }
}

export type SheetRow = { label: string; value: string; bold?: boolean }

export type SheetItem = {
  title: string
  /** Provedení, rozměr na míru, údaje poukazu, popis vady — každý řádek zvlášť. */
  details: string[]
  quantity: string
  unit_price: string
  total: string
  /** Křehké, Mrazuvzdorné, Velká zásilka, Zakázka, Poukaz, … */
  flags: string[]
  /** Balné / doběrečné — řádek objednávky, ale ne výrobek. */
  service: boolean
}

export type SheetPiece = { label: string; specification: string; photos: string[] }

export type SheetCommission = {
  title: string
  stage: string
  pieces: SheetPiece[]
  internal_note: string | null
  money: SheetRow[]
}

export type WorkshopSheet = {
  number: string
  placed_at: string
  customer: SheetRow[]
  items: SheetItem[]
  commissions: SheetCommission[]
  payment: SheetRow[]
  customer_note: string | null
  /** Poznámka pro dílnu z adminu (`order.metadata.admin_note`, 19. 11. 2026). */
  admin_note: string | null
  /**
   * Průvodní list k zásilce (právní brief C4, GPSR): výrobce a výrobky do balíku.
   * `null`, když chybí Právní údaje — list bez výrobce by nic nesplnil.
   */
  parcel_slip: ParcelSlip | null
}

export type ParcelSlipManufacturer = { name: string; address: string; email: string }

export type ParcelSlip = {
  /** Výrobce vlastních výrobků — majitelka (Právní údaje: jméno, sídlo, e-mail). */
  manufacturer: ParcelSlipManufacturer
  /** `maker` = jiný výrobce (bezdrátový zvonek…) z metadat produktu, jinak null. */
  items: { title: string; code: string | null; maker: string | null }[]
}

/* ── Aktivity FOM: kroužky a tábory (spec aktivity §4, 7. 12. 2026) ─────────
 * Vstupy dokumentů `activity-*` pro `POST /api/internal/pdf/render`. Texty,
 * data i částky skládá Rust už naformátované („14. 3. 2017“, „2 000 Kč“);
 * PDF je jen vykreslí. Nepovinné a `null` hodnoty se vynechají. */

/** Společný blok spolku (`act_settings`). */
export type ActivityOrg = {
  name: string
  ico: string
  address: string
  registry?: string | null
  email?: string | null
  phone?: string | null
  web?: string | null
  bank_account?: string | null
  vat_note?: string | null
  signer_name?: string | null
  signer_role?: string | null
}

export type ActivityContact = { name: string; rel?: string | null; tel?: string | null }
export type ActivityConsent = { label: string; value: boolean | null }
export type ActivityParent = {
  name: string
  email?: string | null
  phone?: string | null
  address?: string | null
}
export type ActivityHealth = {
  allergies?: string | null
  medication?: string | null
  restrictions?: string | null
  diet?: string | null
  note?: string | null
}
export type ActivityDocToBring = { title: string; note?: string | null }

/** `activity-club-registration` — přihláška na kroužek. */
export type ActivityClubRegistrationInput = {
  org: ActivityOrg
  number: string
  created_on: string
  season: string
  club: string
  group: { name: string; age?: string | null; place?: string | null; schedule?: string[] | null }
  plan: string
  price: string
  child: { name: string; born: string; insurer?: string | null }
  parent: ActivityParent
  contacts?: ActivityContact[] | null
  /** Zdravotní poznámka: věta, nebo rozpis jako u tábora. */
  health?: string | ActivityHealth | null
  consents?: ActivityConsent[] | null
  terms_version?: string | null
  payment?: { account: string; vs: string; amount: string; due_on: string } | null
  signature_line?: boolean | null
}

export type ActivityCampInfoBlock = {
  title: string
  kind?: string | null
  dates?: string | null
  place?: string | null
  address?: string | null
  daily_time?: string | null
  price?: string | null
  deposit?: string | null
  balance_due_on?: string | null
}

/** `activity-camp-application` — přihláška na tábor. */
export type ActivityCampApplicationInput = {
  org: ActivityOrg
  number: string
  created_on: string
  camp: ActivityCampInfoBlock
  child: {
    name: string
    born: string
    address?: string | null
    insurer?: string | null
    insured_no?: string | null
    swimmer?: string | null
    tshirt?: string | null
  }
  parents: ActivityParent[]
  contacts?: ActivityContact[] | null
  pickup?: { alone: boolean; persons?: { name: string; rel?: string | null }[] | null } | null
  health?: ActivityHealth | null
  consents?: ActivityConsent[] | null
  documents_to_bring?: ActivityDocToBring[] | null
  cancellation?: string[] | null
  note?: string | null
  signature_line?: boolean | null
}

/** `activity-camp-info` — informace pro rodiče k turnusu. */
export type ActivityCampInfoInput = {
  org: ActivityOrg
  camp: ActivityCampInfoBlock
  child?: string | null
  sections: { title: string; text: string }[]
  documents_to_bring?: ActivityDocToBring[] | null
  contact?: { name: string; phone?: string | null } | null
}

/** `activity-attendance-sheet` — prezenční listina (mřížka, nebo jeden trénink). */
export type ActivityAttendanceSheetInput = {
  org: ActivityOrg
  title?: string | null
  group: { name: string; place?: string | null; schedule?: string | string[] | null; coach?: string | null }
  period?: string | null
  mode: "grid" | "session"
  dates: string[]
  /** `marks[i]` ke `dates[i]`: „✓“ přítomen, „–“ chyběl, „o“ omluven, „“ nezapsáno. */
  rows: { name: string; born?: string | null; marks: string[] }[]
  totals?: { sessions?: number | string | null; avg_present?: number | string | null } | null
  signature?: { label?: string | null; name?: string | null } | null
}

/** `activity-checklist` — checklist tréninku. */
export type ActivityChecklistInput = {
  org: ActivityOrg
  group: string | { name: string; place?: string | null }
  date: string
  time?: string | null
  place?: string | null
  coach?: string | null
  items: { label: string; done: boolean; by?: string | null; at?: string | null }[]
  note?: string | null
  attendance?: {
    present?: number | null
    absent?: number | null
    excused?: number | null
    expected?: number | null
  } | null
}

/** `activity-insurance-confirmation` — potvrzení o úhradě pro pojišťovnu / zaměstnavatele. */
export type ActivityInsuranceConfirmationInput = {
  org: ActivityOrg
  number: string
  issued_on: string
  purpose: "insurer" | "employer"
  layout: "generic" | "vzp"
  child: { name: string; born: string }
  insurer?: { code: string; short?: string | null; name?: string | null } | null
  activity_type: "kroužek" | "tábor" | string
  activity_name: string
  period: string
  payments: { date: string; amount: string; method?: string | null; reference?: string | null }[]
  total: string
  coach_qualification?: string | null
  statement?: string | null
  signature?: { name?: string | null; role?: string | null } | null
}

/** `activity-receipt` — potvrzení o přijetí platby (doklad spolku). */
export type ActivityReceiptInput = {
  org: ActivityOrg
  number: string
  issued_on: string
  payer: { name: string; email?: string | null }
  items: { title: string; subtitle?: string | null; child?: string | null; amount: string }[]
  total: string
  paid_on: string
  method: string
  reference?: string | null
  vat_note?: string | null
}
