/*
 * ─────────────────────────────────────────────────────────────────────────
 *  UKÁZKOVÁ DATA — NAHRADIT API
 * ─────────────────────────────────────────────────────────────────────────
 *
 * Port `demoData.ts` z prototypu fom-account: rodina Novákových (Jana +
 * Ema 9 + Tobiáš 12). Děti, tréninky, platby za kroužky, žádosti pojišťovnám,
 * tábory a akce backend (Medusa) zatím nezná — až bude API klubu, nahradí
 * `demoAccountData` / `emptyAccountData` a akce v `useArea.ts`.
 *
 * Peníze za e-shop, objednávky a údaje rodiče drží Medusa; tady jsou jen
 * `DEMO_ORDERS` pro ukázkový účet (předváděcí režim bez backendu).
 *
 * „Dnes" je pevně 1. 12. 2026, aby data seděla. V provozu `new Date()`.
 * Částky pojišťoven jsou ORIENTAČNÍ — pojišťovny je mění každý rok.
 */
import { D } from "./lib"
import type { AccountDataSet, Kid, OrderView } from "./types"

export const DEMO_TODAY = D(2026, 12, 1)

const ema: Kid = {
  id: "ema", first: "Ema", last: "Nováková", born: D(2017, 3, 14), color: "#FDF202", textColor: "#111",
  group: "Mini parkour 6–9", level: "Level 2 · Skokan", coach: "Kuba Hrdina", coachTel: "+420 731 555 210",
  place: "ZŠ J. K. Tyla, Písek — tělocvična", slots: [{ d: 2, from: "16:00", to: "17:00" }], since: "září 2024",
  insurer: "111", insuredNo: "•••• •• 5678", paidTill: D(2027, 1, 31), plan: "Pololetí",
  health: "Alergie na pyl — lék má v batohu",
  contacts: [{ name: "Jana Nováková", rel: "máma", tel: "+420 777 123 456" }, { name: "Petr Novák", rel: "táta", tel: "+420 605 987 321" }],
  consents: { photo: true, alone: false, share: true },
  attendance: [1, 1, 1, 0, 1, "o", 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1],
}
const tobias: Kid = {
  id: "tobias", first: "Tobiáš", last: "Novák", born: D(2014, 6, 2), color: "#2b4c8c", textColor: "#fff",
  group: "Junior 10–14", level: "Level 4 · Traceur", coach: "Matyáš Král", coachTel: "+420 739 410 882",
  place: "Parkour hala Písek, Harantova 2", slots: [{ d: 1, from: "17:00", to: "18:30" }, { d: 4, from: "17:00", to: "18:30" }], since: "říjen 2021",
  insurer: "205", insuredNo: "•••• •• 2210", paidTill: D(2027, 6, 30), plan: "Celý rok",
  health: "Bez omezení", contacts: [{ name: "Jana Nováková", rel: "máma", tel: "+420 777 123 456" }],
  consents: { photo: true, alone: true, share: true },
  attendance: [1, 1, 1, 1, 1, 1, 1, "o", 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
}

export const INSURERS = [
  { code: "111", short: "VZP", name: "Všeobecná zdravotní pojišťovna", amount: 500, how: "potvrzení klubu, žádost online" },
  { code: "201", short: "VoZP", name: "Vojenská zdravotní pojišťovna", amount: 1000, how: "potvrzení klubu" },
  { code: "205", short: "ČPZP", name: "Česká průmyslová zdravotní pojišťovna", amount: 1000, how: "vlastní formulář pojišťovny", ownForm: true },
  { code: "207", short: "OZP", name: "Oborová zdravotní pojišťovna", amount: 1200, how: "potvrzení klubu" },
  { code: "209", short: "ZPŠ", name: "Zaměstnanecká pojišťovna Škoda", amount: 1000, how: "vlastní formulář pojišťovny", ownForm: true },
  { code: "211", short: "ZPMV", name: "Zdravotní pojišťovna ministerstva vnitra", amount: 1500, how: "potvrzení klubu" },
  { code: "213", short: "RBP", name: "RBP, zdravotní pojišťovna", amount: 1000, how: "vlastní formulář pojišťovny", ownForm: true },
]

const base = {
  today: DEMO_TODAY,
  insurers: INSURERS,
  bank: { account: "2400123456/2010", bankName: "Fio banka", holder: "Family of Move z.s." },
  club: { name: "Family of Move z.s.", ico: "22 81 61 23", city: "Písek", signer: "M. Král" },
  daysOff: [
    { from: D(2026, 12, 23), to: D(2027, 1, 3), label: "Vánoční pauza" },
    { from: D(2027, 1, 29), to: D(2027, 1, 29), label: "Pololetní prázdniny" },
    { from: D(2027, 2, 8), to: D(2027, 2, 14), label: "Jarní prázdniny (Písek)" },
    { from: D(2027, 3, 25), to: D(2027, 3, 29), label: "Velikonoce" },
  ],
  makeups: [
    { id: "mk1", date: D(2026, 12, 5), from: "10:00", to: "11:30", title: "Otevřený trénink", place: "Parkour hala Písek", forKids: ["ema", "tobias"], free: 6 },
    { id: "mk2", date: D(2026, 12, 9), from: "16:00", to: "17:00", title: "Mini parkour 6–9 · středa", place: "ZŠ J. K. Tyla", forKids: ["ema"], free: 3 },
    { id: "mk3", date: D(2026, 12, 11), from: "17:00", to: "18:30", title: "Junior 10–14 · pátek", place: "Parkour hala Písek", forKids: ["tobias"], free: 2 },
    { id: "mk4", date: D(2026, 12, 19), from: "10:00", to: "11:30", title: "Otevřený trénink", place: "Parkour hala Písek", forKids: ["ema", "tobias"], free: 8 },
  ],
}

/** Plný účet s historií (rodina Novákových). */
export const demoAccountData: AccountDataSet = {
  ...base,
  household: "Klan Novákových",
  kids: [ema, tobias],
  charges: [
    { no: "C-2026-220", kid: null, title: "Členský příspěvek spolku 2026/27", sub: "za celou rodinu", amount: 300, due: D(2026, 11, 20) },
    { no: "P-2027-018", kid: "ema", title: "Kurzovné · 2. pololetí 2026/27", sub: "Mini parkour 6–9 · únor–červen", amount: 2900, due: D(2027, 2, 15), extends: D(2027, 6, 30) },
    { no: "T-2027-004B", kid: "ema", title: "Letní tábor FoM 2027 · doplatek", sub: "Běh 1 · 5.–11. 7. 2027", amount: 3900, due: D(2027, 5, 31) },
    { no: "T-2027-004A", kid: "ema", title: "Letní tábor FoM 2027 · záloha", sub: "Běh 1 · 5.–11. 7. 2027", amount: 2000, due: D(2026, 11, 30), paid: D(2026, 11, 14), method: "kartou" },
    { no: "A-2026-077", kid: "tobias", title: "Víkendový workshop · Praha", sub: "10. 10. 2026", amount: 450, paid: D(2026, 10, 1), method: "převodem" },
    { no: "P-2026-113", kid: "tobias", title: "Kurzovné · celý rok 2026/27", sub: "Junior 10–14 · září–červen", amount: 5400, paid: D(2026, 9, 3), method: "převodem", insurable: true },
    { no: "P-2026-112", kid: "ema", title: "Kurzovné · 1. pololetí 2026/27", sub: "Mini parkour 6–9 · září–leden", amount: 2900, paid: D(2026, 9, 2), method: "kartou", insurable: true },
    { no: "P-2026-041", kid: "ema", title: "Kurzovné · 2. pololetí 2025/26", sub: "Mini parkour 6–9 · únor–červen", amount: 2700, paid: D(2026, 2, 9), method: "kartou", insurable: true },
  ],
  requests: [
    { no: "R-2026-031", kid: "tobias", insurer: "205", charge: "P-2026-113", status: "wait", date: D(2026, 11, 24), text: "Formulář ČPZP nahrán — potvrdíme do 5 pracovních dnů" },
    { no: "R-2025-019", kid: "ema", insurer: "111", charge: "P-2025-090", status: "done", date: D(2025, 10, 6), text: "Potvrzení o úhradě vystaveno" },
  ],
  registrations: [
    { id: "jam", from: D(2026, 12, 12), title: "Vánoční jam", place: "Parkour hala Písek", time: "10:00–14:00", kid: "tobias", status: ["Přihlášeno", ""], note: "Zdarma pro členy, vezmi přezůvky.", event: true },
    { id: "ukazka", from: D(2027, 1, 16), title: "Ukázkový trénink pro rodiče", place: "ZŠ J. K. Tyla", time: "10:00–11:00", kid: "ema", status: ["Volná místa", "n"], note: "Přijď se podívat, co Ema umí. 12 míst.", event: true, open: true },
    { id: "tabor", from: D(2027, 7, 5), to: D(2027, 7, 11), title: "Letní tábor FoM 2027 · Běh 1", place: "Chata Hájenka, Šumava", kid: "ema", status: ["Přihlášeno", "w"], note: "Záloha zaplacena · doplatek 3 900 Kč do 31. 5. 2027", camp: true },
    { id: "primestsky", from: D(2026, 8, 10), to: D(2026, 8, 14), title: "Příměstský tábor 2026", place: "Písek", time: "8:00–16:00", kid: "tobias", status: ["Proběhlo", "n"], note: "Díky, že jste byli s námi.", past: true },
  ],
}

/** Čerstvě založený účet: zatím nic. */
export const emptyAccountData: AccountDataSet = { ...base, kids: [], charges: [], requests: [], registrations: [] }

/** Ukázkoví rodiče (předváděcí režim bez backendu). */
export const DEMO_PEOPLE = {
  full: { first: "Jana", last: "Nováková", email: "jana.novakova@email.cz", phone: "+420 777 123 456", street: "Budějovická 12", zip: "397 01", city: "Písek" },
  new: { first: "Petra", last: "Svobodová", email: "petra.svobodova@email.cz", phone: "", street: "", zip: "", city: "" },
}

/** Skupiny nabízené při přidání dítěte (z výpisu kroužků). */
export const GROUPS = ["Mini parkour 6–9 · Písek", "Junior 10–14 · Písek", "Teens 15+ · Písek", "Zatím nevím, poraďte"]
/** Barvy nově přidaných dětí. */
export const KID_COLORS: [string, string][] = [["#FFC400", "#111"], ["#b8312f", "#fff"], ["#d8c7a8", "#111"], ["#3d9a4f", "#fff"]]

const IMG = (file: string) => `/demo/eshop/${file}`

/** Objednávky ukázkového účtu (rodina Novákových) — skutečný účet je má z Medusy. */
export const DEMO_ORDERS: OrderView[] = [
  {
    id: "demo-13696", no: "FOM-13696", date: "2026-12-01T09:12:00.000Z", status: "ship", currency: "czk",
    lines: [
      { id: "l1", title: "Mikina s kapucí hipster basic", variant: "M · Černá", qty: 1, total: 549, thumb: IMG("s1_cut.png"), variantId: null },
      { id: "l2", title: "Tričko hipster basic", variant: "L · Bílá", qty: 2, total: 598, thumb: IMG("s3_cut.png"), variantId: null },
      { id: "l3", title: "Snapback 3D logo", variant: "UNI", qty: 1, total: 399, thumb: null, variantId: null },
    ],
    shipping: { label: "Balíkovna Písek — centrum", price: 90 }, payment: "Platební karta", total: 1636, tracking: "DR1146 5521 88U",
  },
  {
    id: "demo-12811", no: "FOM-12811", date: "2026-10-14T15:40:00.000Z", status: "done", currency: "czk",
    lines: [
      { id: "l1", title: "Klasické tričko FoM Camp", variant: "S · Béžová", qty: 2, total: 398, thumb: IMG("s2_cut.png"), variantId: null },
      { id: "l2", title: "Silikonový náramek", variant: "UNI · Žlutá", qty: 2, total: 98, thumb: null, variantId: null },
    ],
    shipping: { label: "Osobně na tréninku", price: 0 }, payment: "Převodem", total: 496,
  },
  {
    id: "demo-11502", no: "FOM-11502", date: "2026-06-02T11:05:00.000Z", status: "ret", currency: "czk",
    lines: [{ id: "l1", title: "Mikina s kapucí hipster basic", variant: "L · Modrá", qty: 1, total: 549, thumb: IMG("s4_cut.png"), variantId: null }],
    shipping: { label: "Balíkovna na adresu", price: 110 }, payment: "Apple Pay", total: 659,
  },
]
