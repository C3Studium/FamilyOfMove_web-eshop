// Ukázková data jako na ostrém provozu: rodiče s účty, děti, přihlášky do kroužků
// a na tábor, platby, docházka, zkušební tréninky, poptávky, akce, další merch,
// objednávky a recenze. Generuje `seed.sql` a `remove.sql` vedle sebe:
//
//   node backend/demo/build.mjs
//
// Spouští se příkazem `backend-rs demo seed` (Railway: `railway ssh --service Backend
// -- /app/backend-rs demo seed`), mazání `backend-rs demo remove`.
//
// Pravidla, aby šlo všechno beze stopy smazat a nic neodešlo ven:
// - každé id začíná `demo` (`cus_demo_…`, `achild_demo_…`, `order_demo_…`);
// - e-maily jsou na `ukazka.test` (vyhrazená doména) — obchod je nepošle
//   (`storefront/src/lib/email/send.ts`, `isDemoRecipient`);
// - objednávky mají `metadata.demo = true` (hlídka provozu je přeskakuje) a čísla od 9001,
//   takže ostré číslování objednávek zůstane nedotčené;
// - nevyřízené objednávky jsou jen na osobní odběr — u ukázky nesmí jít nic podat
//   u České pošty ani Zásilkovny (odeslané jsou už doručené).
// Hesla účtů doplní `backend-rs demo seed` (hash se počítá až při spuštění).

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const DIR = path.dirname(fileURLToPath(import.meta.url))

/* ───────────────────────────── SQL pomůcky ───────────────────────────── */

const sql = (text) => ({ sql: text })
// Pole Postgresu (text[]) — obyčejné pole JS se zapíše jako JSON.
const arr = (xs) => ({ pgArray: xs })
const lit = (v) => {
  if (v === null || v === undefined) return "null"
  if (typeof v === "object" && "sql" in v) return v.sql
  if (typeof v === "number") return String(v)
  if (typeof v === "boolean") return v ? "true" : "false"
  if (typeof v === "object" && "pgArray" in v) return `'{${v.pgArray.map((x) => String(x).replace(/[{}",]/g, "")).join(",")}}'`
  if (typeof v === "object") return `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`
  return `'${String(v).replace(/'/g, "''")}'`
}
const out = []
const say = (line) => out.push(line)
const insert = (table, rows) => {
  if (!rows.length) return
  const cols = Object.keys(rows[0])
  say(`insert into "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) values`)
  say(rows.map((r) => `  (${cols.map((c) => lit(r[c])).join(", ")})`).join(",\n"))
  say("on conflict do nothing;\n")
}
const raw = (n) => ({ value: String(n), precision: 20 })

// Deterministická „náhoda" — stejný výstup při každém sestavení.
let seed = 20261222
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = (xs) => xs[Math.floor(rnd() * xs.length)]
const pad = (n, w = 2) => String(n).padStart(w, "0")
const ts = (date, h = 10, m = 0) => `${date}T${pad(h)}:${pad(m)}:00+01:00`
const addDays = (date, d) => {
  const t = new Date(`${date}T12:00:00Z`)
  t.setUTCDate(t.getUTCDate() + d)
  return t.toISOString().slice(0, 10)
}
const fold = (s) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, ".")

// Hodnoty, které se liší mezi databázemi, se dohledají při spuštění.
const SALES_CHANNEL = sql(`(select id from sales_channel where deleted_at is null order by created_at limit 1)`)
const SHIPPING_PROFILE = sql(`(select id from shipping_profile where deleted_at is null order by created_at limit 1)`)
const LOCATION = sql(`(select id from stock_location where deleted_at is null order by created_at limit 1)`)
const REGION_CZ = sql(`(select id from region where currency_code = 'czk' and deleted_at is null order by created_at limit 1)`)
const optionId = (name) => sql(`(select id from shipping_option where name = ${lit(name)} and deleted_at is null limit 1)`)
const thumbOf = (handle) => sql(`(select thumbnail from product where handle = ${lit(handle)} and deleted_at is null limit 1)`)

const DEMO_DOMAIN = "ukazka.test"
const emailOf = (first, last) => `${fold(first)}.${fold(last)}@${DEMO_DOMAIN}`

/* ───────────────────────────── lidé ───────────────────────────── */

// Rodiče s účtem (přihlásí se heslem z `backend-rs demo seed`) a jejich děti.
const FAMILIES = [
  ["Jana", "Nováková", "+420 603 112 845", "Budějovická 1123", "Písek", "39701", [["Ema", "Nováková", "2017-03-14", "111", "Alergie na pyl"], ["Tomáš", "Novák", "2013-06-02", "111", null]]],
  ["Petr", "Dvořák", "+420 724 553 190", "Nádražní 742", "Písek", "39701", [["Anna", "Dvořáková", "2016-11-20", "207", null], ["Jakub", "Dvořák", "2012-01-09", "207", "Astma, inhalátor v batohu"]]],
  ["Lucie", "Černá", "+420 731 448 201", "Pražská 18", "Písek", "39701", [["Matyáš", "Černý", "2015-08-30", "211", null]]],
  ["Martin", "Procházka", "+420 605 902 377", "Tylova 451", "Písek", "39701", [["Ondřej", "Procházka", "2011-04-17", "201", null], ["Klára", "Procházková", "2018-02-05", "201", null]]],
  ["Kateřina", "Kučerová", "+420 777 230 664", "Husova 9", "Protivín", "39811", [["Vojtěch", "Kučera", "2014-12-11", "111", "Brýle při skocích sundat"]]],
  ["Tomáš", "Veselý", "+420 736 118 902", "Žižkova 300", "Písek", "39701", [["Adéla", "Veselá", "2016-05-23", "205", null], ["Šimon", "Veselý", "2013-09-01", "205", null]]],
  ["Michaela", "Horáková", "+420 608 774 315", "Jablonského 2087", "Písek", "39701", [["Filip", "Horák", "2012-07-29", "111", null]]],
  ["David", "Němec", "+420 721 604 559", "Čechova 56", "Mirotice", "39801", [["Eliška", "Němcová", "2017-10-02", "209", null]]],
  ["Veronika", "Marková", "+420 739 225 841", "Harantova 1310", "Písek", "39701", [["Daniel", "Marek", "2010-03-08", "211", null], ["Sofie", "Marková", "2015-01-19", "211", "Celiakie — vlastní svačina"]]],
  ["Ondřej", "Pokorný", "+420 602 337 106", "Smetanova 2401", "Písek", "39701", [["Lukáš", "Pokorný", "2014-06-14", "111", null]]],
  ["Barbora", "Králová", "+420 774 819 263", "Dukelská 27", "Písek", "39701", [["Natálie", "Králová", "2016-09-27", "207", null]]],
  ["Jiří", "Růžička", "+420 725 041 988", "Kollárova 610", "Písek", "39701", [["Jan", "Růžička", "2011-11-30", "201", null], ["Tereza", "Růžičková", "2014-04-04", "201", null]]],
  ["Hana", "Benešová", "+420 607 552 430", "Komenského 89", "Čimelice", "39804", [["Max", "Beneš", "2013-02-21", "111", null]]],
  ["Pavel", "Fiala", "+420 733 690 125", "Erbenova 1940", "Písek", "39701", [["Viktorie", "Fialová", "2018-07-12", "205", null]]],
]

// Zákazníci jen e-shopu (část bez účtu — objednávali jako host).
const SHOPPERS = [
  ["Radek", "Svoboda", "+420 604 771 293", "Vítězná 12", "Praha", "15000", true],
  ["Alena", "Zemanová", "+420 728 304 557", "Lidická 33", "Brno", "60200", true],
  ["Filip", "Doležal", "+420 739 662 018", "Na Výsluní 7", "Strakonice", "38601", false],
  ["Monika", "Kolářová", "+420 776 120 449", "Sadová 501", "České Budějovice", "37001", true],
  ["Marek", "Šimek", "+420 608 905 731", "Polní 88", "Tábor", "39002", false],
  ["Simona", "Jelínková", "+420 731 512 664", "U Parku 4", "Plzeň", "30100", true],
]

const COLORS = [["#FFC400", "#111"], ["#b8312f", "#fff"], ["#2f6db8", "#fff"], ["#3f8f4e", "#fff"], ["#7a4fb5", "#fff"], ["#111", "#FFC400"]]

const customers = []
const addresses = []
const auth = []
const providers = []
const children = []

FAMILIES.forEach(([first, last, phone, street, city, zip, kids], i) => {
  const n = pad(i + 1)
  const id = `cus_demo_p${n}`
  const created = addDays("2026-08-20", i * 3)
  customers.push({ id, email: emailOf(first, last), first_name: first, last_name: last, phone, has_account: true, metadata: { demo: true }, created_at: ts(created, 19, 12), updated_at: ts(created, 19, 12) })
  addresses.push({ id: `cuaddr_demo_p${n}`, customer_id: id, first_name: first, last_name: last, address_1: street, city, postal_code: zip, country_code: "cz", phone, is_default_shipping: true, is_default_billing: true, created_at: ts(created, 19, 15), updated_at: ts(created, 19, 15) })
  auth.push({ id: `authid_demo_p${n}`, app_metadata: { customer_id: id }, created_at: ts(created, 19, 12), updated_at: ts(created, 19, 12) })
  providers.push({ id: `provid_demo_p${n}`, entity_id: emailOf(first, last), provider: "emailpass", auth_identity_id: `authid_demo_p${n}`, provider_metadata: {}, created_at: ts(created, 19, 12), updated_at: ts(created, 19, 12) })
  kids.forEach(([kf, kl, born, insurer, health], k) => {
    const [color, text] = COLORS[(i + k) % COLORS.length]
    children.push({
      id: `achild_demo_p${n}_${k + 1}`, customer_id: id, first_name: kf, last_name: kl, birth_date: born, color, text_color: text,
      insurer_code: insurer, health_note: health,
      contacts: k === 0 ? [{ name: `${first} ${last}`, rel: i % 2 ? "táta" : "máma", tel: phone }] : [],
      consent_photo: (i + k) % 4 !== 0, consent_alone: Number(born.slice(0, 4)) <= 2013, consent_share: (i + k) % 3 !== 0,
      created_at: ts(created, 19, 20 + k), updated_at: ts(created, 19, 20 + k),
    })
  })
})

SHOPPERS.forEach(([first, last, phone, street, city, zip, account], i) => {
  const n = pad(i + 1)
  const id = `cus_demo_s${n}`
  const created = addDays("2026-10-02", i * 9)
  customers.push({ id, email: emailOf(first, last), first_name: first, last_name: last, phone, has_account: account, metadata: { demo: true }, created_at: ts(created, 20, 40), updated_at: ts(created, 20, 40) })
  addresses.push({ id: `cuaddr_demo_s${n}`, customer_id: id, first_name: first, last_name: last, address_1: street, city, postal_code: zip, country_code: "cz", phone, is_default_shipping: true, is_default_billing: true, created_at: ts(created, 20, 41), updated_at: ts(created, 20, 41) })
  if (account) {
    auth.push({ id: `authid_demo_s${n}`, app_metadata: { customer_id: id }, created_at: ts(created, 20, 40), updated_at: ts(created, 20, 40) })
    providers.push({ id: `provid_demo_s${n}`, entity_id: emailOf(first, last), provider: "emailpass", auth_identity_id: `authid_demo_s${n}`, provider_metadata: {}, created_at: ts(created, 20, 40), updated_at: ts(created, 20, 40) })
  }
})

/* ───────────────────────────── aktivity ───────────────────────────── */

// Kroužek, sezóna, skupiny Začátečníci/Pokročilí a tábory jsou ostrá nabídka
// (`backend/tools/activities-seed-fom.sql`, demo ji pustí, když v databázi ještě není).
// Ukázka přidává dvě skupiny navíc.
const groups = [
  { id: "agrp_demo_nejmensi", club_id: "aclub_parkour_pisek", season_id: "aseas_2026_27", name: "Nejmenší", level: "Začátečník", age_label: "5–7 let", age_min: 5, age_max: 7, venue_name: "ZŠ Edvarda Beneše a MŠ Písek, Mírové nám. 1466, Písek", venue_short: "Písek · ZŠ E. Beneše", capacity: 10, state: "open", public: true, color: "#3f8f4e", sort: 0 },
  { id: "agrp_demo_teens", club_id: "aclub_parkour_pisek", season_id: "aseas_2026_27", name: "Teens", level: "Pokročilý", age_label: "14–18 let", age_min: 14, age_max: 18, venue_name: "ZŠ Edvarda Beneše a MŠ Písek, Mírové nám. 1466, Písek", venue_short: "Písek · ZŠ E. Beneše", capacity: 12, state: "open", public: true, color: "#2f6db8", sort: 3 },
]
const slots = [
  { id: "aslot_demo_nej_pa", group_id: "agrp_demo_nejmensi", weekday: 5, starts_time: "15:00", ends_time: "16:00" },
  { id: "aslot_demo_teen_po", group_id: "agrp_demo_teens", weekday: 1, starts_time: "17:30", ends_time: "19:00" },
  { id: "aslot_demo_teen_pa", group_id: "agrp_demo_teens", weekday: 5, starts_time: "16:30", ends_time: "18:00" },
]
const GROUP_SLOTS = {
  agrp_zacatecnici: ["aslot_zac_st", "aslot_zac_ct"],
  agrp_pokrocili: ["aslot_pok_st", "aslot_pok_ct"],
  agrp_demo_nejmensi: ["aslot_demo_nej_pa"],
  agrp_demo_teens: ["aslot_demo_teen_po", "aslot_demo_teen_pa"],
}
const GROUP_TITLE = { agrp_zacatecnici: "Začátečníci", agrp_pokrocili: "Pokročilí", agrp_demo_nejmensi: "Nejmenší", agrp_demo_teens: "Teens" }
const SLOT_LABEL = { aslot_zac_st: "St 16:00", aslot_zac_ct: "Čt 16:00", aslot_pok_st: "St 17:00", aslot_pok_ct: "Čt 17:00", aslot_demo_nej_pa: "Pá 15:00", aslot_demo_teen_po: "Po 17:30", aslot_demo_teen_pa: "Pá 16:30" }
const PRICES = { 1: { term: 200000, year: 400000 }, 2: { term: 370000, year: 740000 } }

const groupFor = (born) => {
  const age = 2026 - Number(born.slice(0, 4))
  if (age <= 7) return "agrp_demo_nejmensi"
  if (age <= 10) return "agrp_zacatecnici"
  if (age <= 13) return "agrp_pokrocili"
  return "agrp_demo_teens"
}

const registrations = []
const charges = []
const payments = []
let regNo = 9101
let chargeNo = 9101

const payFor = (charge, method, date) => {
  const id = `apay_demo_${charge.id.slice("achg_demo_".length)}`
  payments.push({ id, customer_id: charge.customer_id, charge_ids: arr([charge.id]), amount_minor: charge.amount_minor, method, provider: method === "card" ? "comgate" : "manual", trans_id: method === "card" ? `DEMO-${charge.vs}` : null, state: "paid", paid_at: ts(date, 18, 30), created_by: method === "card" ? "web" : "ukázka", created_at: ts(date, 18, 30), updated_at: ts(date, 18, 30) })
  Object.assign(charge, { state: "paid", paid_at: ts(date, 18, 30), paid_method: method, payment_id: id })
}

children.forEach((child, idx) => {
  // Dva sourozenci zůstávají jen na tábor / bez přihlášky, ať účty nejsou všechny stejné.
  if (idx % 9 === 8) return
  const group = groupFor(child.birth_date)
  const all = GROUP_SLOTS[group]
  const twice = all.length > 1 && rnd() < 0.45
  const slotIds = twice ? all : [pick(all)]
  const plan = rnd() < 0.3 ? "year" : "term"
  const state = idx === 3 ? "waitlist" : idx === 11 ? "submitted" : idx === 15 ? "cancelled" : "confirmed"
  const price = PRICES[slotIds.length][plan]
  const created = addDays("2026-08-24", (idx * 2) % 25)
  const id = `areg_demo_${child.id.slice("achild_demo_".length)}`
  registrations.push({
    id, no: `PK-2026-${regNo++}`, kind: "club", customer_id: child.customer_id, child_id: child.id, group_id: group, slot_ids: arr(slotIds),
    plan, period: plan === "year" ? "year" : "h1", camp_id: null, state, waitlist_pos: state === "waitlist" ? 1 : null,
    price_minor: price, application: {}, renew: state === "confirmed",
    confirmed_at: state === "confirmed" || state === "cancelled" ? ts(addDays(created, 2), 9, 15) : null,
    cancelled_at: state === "cancelled" ? ts("2026-11-04", 16, 2) : null, cancel_reason: state === "cancelled" ? "Stěhujeme se do Prahy." : null,
    terms_version: "2026-01-01", created_at: ts(created, 20, 5), updated_at: ts(created, 20, 5),
  })
  if (state !== "confirmed" && state !== "cancelled") return
  const n = chargeNo++
  const charge = {
    id: `achg_demo_${pad(n - 9100, 3)}`, no: `P-2026-${n}`, vs: `126${pad(n, 7)}`, kind: plan === "year" ? "club_year" : "club_term",
    customer_id: child.customer_id, child_id: child.id, registration_id: id,
    title: plan === "year" ? "Kurzovné · celý rok 2026/27" : "Kurzovné · 1. pololetí 2026/27",
    subtitle: `${GROUP_TITLE[group]} · ${slotIds.map((s) => SLOT_LABEL[s]).join(", ")}`,
    amount_minor: price, due_on: idx % 7 === 5 ? "2026-10-15" : idx % 7 === 6 ? "2026-12-31" : "2026-09-30",
    covers_from: "2026-09-01", covers_to: plan === "year" ? "2027-06-30" : "2027-01-31", insurable: true,
    state: "open", paid_at: null, paid_method: null, payment_id: null, void_reason: null,
    created_at: ts(addDays(created, 2), 9, 15), updated_at: ts(addDays(created, 2), 9, 15),
  }
  if (state === "cancelled") Object.assign(charge, { state: "void", void_reason: "Přihláška zrušena před začátkem placení." })
  else if (idx % 7 < 5) payFor(charge, pick(["transfer", "transfer", "card", "cash"]), addDays(created, 4 + (idx % 6)))
  charges.push(charge)
})

// Tábor Štědronín (předregistrace bez plateb, jak je ostrý tábor nastavený).
const campKids = children.filter((c) => Number(c.birth_date.slice(0, 4)) <= 2016).slice(0, 7)
const parentOf = (customerId) => customers.find((c) => c.id === customerId)
campKids.forEach((child, i) => {
  const parent = parentOf(child.customer_id)
  registrations.push({
    id: `areg_demo_tab_${child.id.slice("achild_demo_".length)}`, no: `PT-2027-${9101 + i}`, kind: "camp", customer_id: child.customer_id, child_id: child.id,
    group_id: null, slot_ids: arr([]), plan: null, period: null, camp_id: "acamp_stedronin_2027", state: "prereg", waitlist_pos: null, price_minor: 750000,
    application: {
      child: { first: child.first_name, last: child.last_name, born: child.birth_date, insurer: child.insurer_code, swimmer: pick(["yes", "yes", "partly"]), tshirt: pick(["134", "146", "158", "XS", "S"]) },
      parents: [{ name: `${parent.first_name} ${parent.last_name}`, phone: parent.phone, email: parent.email }],
      health: { allergies: child.health_note && /alergi/i.test(child.health_note) ? "pyl" : "", medication: "", restrictions: "", diet: "", note: child.health_note ?? "" },
      consents: { terms: true, health_processing: true, photo: child.consent_photo, share: child.consent_share }, docs: i % 2 ? { posudek: true } : {},
    },
    renew: false, confirmed_at: null, cancelled_at: null, cancel_reason: null, terms_version: "2026-01-01",
    created_at: ts(addDays("2026-11-12", i * 3), 21, 10), updated_at: ts(addDays("2026-11-12", i * 3), 21, 10),
  })
})

const trials = [
  { id: "atrial_demo_01", customer_id: null, child_id: null, parent_name: "Kamila Vávrová", email: emailOf("Kamila", "Vávrová"), phone: "+420 732 118 650", child_name: "Hugo Vávra", child_born: "2016-08-03", group_id: "agrp_zacatecnici", on_date: "2027-01-06", state: "confirmed", note: "Chodí na gymnastiku.", created_at: ts("2026-12-18", 20, 4), updated_at: ts("2026-12-19", 9, 0) },
  { id: "atrial_demo_02", customer_id: null, child_id: null, parent_name: "Roman Kříž", email: emailOf("Roman", "Kříž"), phone: "+420 604 552 917", child_name: "Matěj Kříž", child_born: "2012-02-14", group_id: "agrp_pokrocili", on_date: "2027-01-07", state: "requested", note: null, created_at: ts("2026-12-21", 21, 30), updated_at: ts("2026-12-21", 21, 30) },
  { id: "atrial_demo_03", customer_id: null, child_id: null, parent_name: "Ivana Šťastná", email: emailOf("Ivana", "Šťastná"), phone: "+420 721 330 482", child_name: "Bára Šťastná", child_born: "2019-05-21", group_id: "agrp_demo_nejmensi", on_date: "2026-12-04", state: "attended", note: "Trochu se bojí výšek.", created_at: ts("2026-11-27", 19, 2), updated_at: ts("2026-12-04", 16, 10) },
  { id: "atrial_demo_04", customer_id: null, child_id: null, parent_name: "Josef Malý", email: emailOf("Josef", "Malý"), phone: "+420 775 441 203", child_name: "Tobiáš Malý", child_born: "2010-10-10", group_id: "agrp_demo_teens", on_date: "2026-11-30", state: "no_show", note: null, created_at: ts("2026-11-24", 18, 45), updated_at: ts("2026-11-30", 19, 5) },
]

const inquiries = [
  { id: "ainq_demo_01", no: "PP-2026-9101", kind: "workshop", name: "Mgr. Eva Šustrová", email: emailOf("Eva", "Šustrová"), phone: "+420 382 214 551", organization: "ZŠ J. K. Tyla Písek, 4.A", wish_date: "duben 2027, dopoledne", people: 26, place: "Písek", message: "Dobrý den, chtěli bychom pro třídu dvouhodinový parkourový workshop v rámci projektového týdne.", state: "new", created_at: ts("2026-12-17", 10, 22), updated_at: ts("2026-12-17", 10, 22) },
  { id: "ainq_demo_02", no: "PP-2026-9102", kind: "other", name: "Lenka Bartošová", email: emailOf("Lenka", "Bartošová"), phone: "+420 736 902 115", organization: null, wish_date: "sobota 13. 2. 2027", people: 12, place: "Písek", message: "Narozeninová oslava pro syna (9 let), cca 12 dětí. Šlo by to v hale?", state: "replied", created_at: ts("2026-12-08", 19, 40), updated_at: ts("2026-12-09", 8, 15) },
  { id: "ainq_demo_03", no: "PP-2026-9103", kind: "other", name: "Ing. Pavel Hruška", email: emailOf("Pavel", "Hruška"), phone: "+420 602 881 340", organization: "Město Písek — odbor kultury", wish_date: "Dny města, červen 2027", people: null, place: "Palackého sady", message: "Máte zájem o vystoupení na Dnech města? Prosím o nabídku.", state: "agreed", created_at: ts("2026-11-20", 13, 5), updated_at: ts("2026-11-28", 11, 0) },
]

const events = [
  { id: "aevt_demo_jam", title: "Zimní jam 2027", short: "Jam", kind: "jam", starts_on: "2027-01-16", ends_on: "2027-01-16", time_text: "14:00–18:00", place: "Písek · ZŠ E. Beneše", age_label: "všechny věky", note: "Otevřený trénink pro členy i kamarády, na konci soutěž o nejlepší run.", capacity: 60, price_text: "zdarma", members_only: false, public: true, state: "open", created_at: ts("2026-12-01", 12, 0), updated_at: ts("2026-12-01", 12, 0) },
]
const signups = children.slice(0, 9).map((c, i) => ({ event_id: "aevt_demo_jam", child_id: c.id, customer_id: c.customer_id, state: i === 4 ? "cancelled" : "joined", created_at: ts(addDays("2026-12-02", i), 20, 0), updated_at: ts(addDays("2026-12-02", i), 20, 0) }))

const insurance = charges.filter((c) => c.state === "paid").slice(0, 3).map((c, i) => ({
  id: `ains_demo_0${i + 1}`, no: `PO-2026-${9101 + i}`, customer_id: c.customer_id, child_id: c.child_id,
  insurer_code: children.find((k) => k.id === c.child_id).insurer_code, charge_ids: arr([c.id]), mode: "pdf",
  status: i === 0 ? "done" : "wait", created_at: ts(addDays("2026-10-20", i * 5), 20, 0), updated_at: ts(addDays("2026-10-20", i * 5), 20, 0),
}))

/* ───────────────────────────── merch navíc ───────────────────────────── */

const NEW_PRODUCTS = [
  { key: "detske", handle: "detske-tricko-fom", title: "Dětské tričko FoM", cat: "tricka", price: 249, desc: "Měkká bavlna, malé logo vpředu. Na trénink i do školy.", colors: ["Černá", "Žlutá"], sizes: ["116", "128", "140", "152"], thumb: thumbOf("tricko-camp"), weight: 160 },
  { key: "zip", handle: "mikina-zip-crew", title: "Mikina na zip FoM Crew", cat: "mikiny", price: 649, desc: "Zip přes celou délku, kapsy na zip, vyšité logo Crew.", colors: ["Černá"], sizes: ["S", "M", "L", "XL"], thumb: thumbOf("mikina-barvy"), weight: 520 },
  { key: "crew26", handle: "tricko-crew-2026", title: "Tričko Crew 2026 — limitka", cat: "tricka", price: 399, desc: "Limitovaná edice k sezóně 2026/27, číslovaný potisk na zádech.", colors: ["Černá"], sizes: ["S", "M", "L", "XL"], thumb: thumbOf("tricko-street"), weight: 210 },
  { key: "kratasy", handle: "kratasy-trenink", title: "Kraťasy na trénink", cat: "doplnky", price: 449, desc: "Lehké, pružné, s kapsou na zip. Nic nebrání ve skoku.", colors: ["Černá"], sizes: ["S", "M", "L"], thumb: null, weight: 180 },
  { key: "ksiltovka", handle: "ksiltovka-fom-zluta", title: "Kšiltovka FoM žlutá", cat: "doplnky", price: 349, desc: "Žlutá s černým logem, nastavitelná.", colors: ["Žlutá"], sizes: ["UNI"], thumb: null, weight: 90 },
  { key: "vak", handle: "vak-fom", title: "Vak na záda FoM", cat: "doplnky", price: 199, desc: "Na boty a láhev, stahovací šňůrky.", colors: ["Černá"], sizes: ["UNI"], thumb: null, weight: 110 },
  { key: "reflex", handle: "naramek-reflexni", title: "Reflexní náramek", cat: "doplnky", price: 59, desc: "Svítí ve tmě, cesta z tréninku je vidět.", colors: ["Žlutá"], sizes: ["UNI"], thumb: null, weight: 15 },
  { key: "jam26", handle: "samolepky-jam-2026", title: "Samolepky Jam 2026", cat: "doplnky", price: 69, desc: "Sada 8 samolepek z letošního jamu.", colors: ["Mix"], sizes: ["UNI"], thumb: null, weight: 20 },
]

const products = []
const productChannels = []
const productProfiles = []
const productCategories = []
const options = []
const optionValues = []
const productOptions = []
const variants = []
const variantOptions = []
const priceSets = []
const prices = []
const variantPriceSets = []
const inventoryItems = []
const inventoryLevels = []
const variantItems = []
const VARIANT = {}

const slug = (s) => fold(s).replace(/\./g, "-")

NEW_PRODUCTS.forEach((p, pi) => {
  const pid = `prod_demo_${p.key}`
  const created = ts(addDays("2026-11-03", pi * 4), 11, 0)
  products.push({ id: pid, title: p.title, handle: p.handle, description: p.desc, is_giftcard: false, status: "published", thumbnail: p.thumb, weight: p.weight, discountable: true, metadata: { fom_merch: true, demo: true }, created_at: created, updated_at: created })
  productChannels.push({ id: `prodsc_demo_${p.key}`, product_id: pid, sales_channel_id: SALES_CHANNEL, created_at: created, updated_at: created })
  productProfiles.push({ id: `prodsp_demo_${p.key}`, product_id: pid, shipping_profile_id: SHIPPING_PROFILE, created_at: created, updated_at: created })
  productCategories.push(`insert into product_category_product (product_id, product_category_id) select ${lit(pid)}, id from product_category where handle = ${lit(p.cat)} and deleted_at is null on conflict do nothing;`)
  const axes = [["Barva", p.colors], ["Velikost", p.sizes]]
  const valueIds = axes.map(([title, values], ai) => {
    const oid = `opt_demo_${p.key}_${ai}`
    options.push({ id: oid, title, is_exclusive: true, created_at: created, updated_at: created })
    productOptions.push({ id: `prodopt_demo_${p.key}_${ai}`, product_id: pid, product_option_id: oid, created_at: created, updated_at: created })
    return values.map((value, vi) => {
      const vid = `optval_demo_${p.key}_${ai}_${vi}`
      optionValues.push({ id: vid, value, option_id: oid, rank: vi, created_at: created, updated_at: created })
      return vid
    })
  })
  let rank = 0
  p.colors.forEach((color, ci) =>
    p.sizes.forEach((size, si) => {
      const vid = `variant_demo_${p.key}_${ci}_${si}`
      const sku = `FOM-${slug(p.handle).toUpperCase()}-${slug(color).toUpperCase()}-${slug(size).toUpperCase()}`
      const title = `${color} / ${size}`
      VARIANT[`${p.key}:${color}:${size}`] = { id: vid, sku, title, product: pid, productTitle: p.title, handle: p.handle, desc: p.desc, price: p.price, thumb: p.thumb }
      variants.push({ id: vid, title, sku, allow_backorder: p.cat !== "doplnky", manage_inventory: true, weight: p.weight, variant_rank: rank++, product_id: pid, created_at: created, updated_at: created })
      variantOptions.push({ variant_id: vid, option_value_id: valueIds[0][ci] }, { variant_id: vid, option_value_id: valueIds[1][si] })
      priceSets.push({ id: `pset_demo_${p.key}_${ci}_${si}`, created_at: created, updated_at: created })
      prices.push({ id: `price_demo_${p.key}_${ci}_${si}`, price_set_id: `pset_demo_${p.key}_${ci}_${si}`, currency_code: "czk", amount: p.price, raw_amount: raw(p.price), rules_count: 0, created_at: created, updated_at: created })
      variantPriceSets.push({ id: `pvps_demo_${p.key}_${ci}_${si}`, variant_id: vid, price_set_id: `pset_demo_${p.key}_${ci}_${si}`, created_at: created, updated_at: created })
      const iid = `iitem_demo_${p.key}_${ci}_${si}`
      inventoryItems.push({ id: iid, sku, title, description: title, weight: p.weight, requires_shipping: true, created_at: created, updated_at: created })
      const stock = Math.floor(rnd() * 14) + (si === 0 ? 0 : 2)
      inventoryLevels.push({ id: `ilev_demo_${p.key}_${ci}_${si}`, inventory_item_id: iid, location_id: LOCATION, stocked_quantity: stock, raw_stocked_quantity: raw(stock), reserved_quantity: 0, raw_reserved_quantity: raw(0), incoming_quantity: 0, raw_incoming_quantity: raw(0), created_at: created, updated_at: created })
      variantItems.push({ id: `pvitem_demo_${p.key}_${ci}_${si}`, variant_id: vid, inventory_item_id: iid, required_quantity: 1, created_at: created, updated_at: created })
    })
  )
})

// Ostré výrobky v objednávkách — dohledají se podle SKU (když v databázi nejsou, řádek zůstane bez odkazu).
const EXISTING = [
  { sku: "FOM-TRICKO-GRAFIKA-SEDA-M", title: "Tričko FoM grafika", variant: "Šedá / M", handle: "tricko-grafika", price: 349 },
  { sku: "FOM-TRICKO-GRAFIKA-CERNA-L", title: "Tričko FoM grafika", variant: "Černá / L", handle: "tricko-grafika", price: 349 },
  { sku: "FOM-MIKINA-CERNA-CERNA-M", title: "Mikina s kapucí hipster basic", variant: "Černá / M", handle: "mikina-cerna", price: 549 },
  { sku: "FOM-MIKINA-CERNA-CERNA-L", title: "Mikina s kapucí hipster basic", variant: "Černá / L", handle: "mikina-cerna", price: 549 },
  { sku: "FOM-BATOH-CERNA-UNI", title: "Batoh FoM", variant: "Černá / UNI", handle: "batoh", price: 690 },
  { sku: "FOM-SNAPBACK-CERNA-UNI", title: "Snapback 3D logo", variant: "Černá / UNI", handle: "snapback", price: 399 },
  { sku: "FOM-SAMOLEPKY-ZLUTA-UNI", title: "Sada samolepek", variant: "Žlutá / UNI", handle: "samolepky", price: 89 },
  { sku: "FOM-TRICKO-CAMP-BEZOVA-S", title: "Klasické tričko FoM Camp", variant: "Béžová / S", handle: "tricko-camp", price: 199 },
]
const lineOf = (key) => {
  if (key.startsWith("x:")) {
    const e = EXISTING[Number(key.slice(2))]
    return {
      title: e.title, subtitle: e.variant, price: e.price, sku: e.sku, variantTitle: e.variant, handle: e.handle,
      variantId: sql(`(select id from product_variant where sku = ${lit(e.sku)} and deleted_at is null limit 1)`),
      productId: sql(`(select id from product where handle = ${lit(e.handle)} and deleted_at is null limit 1)`),
      thumb: thumbOf(e.handle), desc: null,
    }
  }
  const v = VARIANT[key]
  return { title: v.productTitle, subtitle: v.title, price: v.price, sku: v.sku, variantTitle: v.title, handle: v.handle, variantId: v.id, productId: v.product, thumb: v.thumb, desc: v.desc }
}

/* ───────────────────────────── objednávky ───────────────────────────── */

const SHIP = {
  pickup: { name: "Osobní odběr v provozovně", amount: 0, provider: "pickup_osobni-odber", pay: "pp_osobni-odber_pickup", data: { service_code: "PICKUP", personal_pickup: true } },
  packeta: { name: "Zásilkovna — výdejní místo", amount: 79, provider: "packeta_packeta", pay: "pp_comgate_comgate", data: { id: "packeta_pickup" } },
  post: { name: "Česká pošta — na adresu", amount: 129, provider: "ceska-posta-fulfillment_balikovna", pay: "pp_comgate_comgate", data: { service_code: "DR" } },
  box: { name: "Balíkovna", amount: 89, provider: "ceska-posta-fulfillment_balikovna", pay: "pp_dobirka_ceska-posta", data: { service_code: "NB" } },
}

// [zákazník, den, doprava, stav, položky [klíč, ks]]
// stav: delivered (doručeno), ready (zaplaceno, čeká na odběr), unpaid (odběr, platí se na místě), canceled
const ORDERS = [
  ["s01", "2026-10-05", "post", "delivered", [["x:2", 1], ["x:6", 2]]],
  ["p01", "2026-10-09", "packeta", "delivered", [["x:0", 1], ["detske:Černá:128", 1]]],
  ["s02", "2026-10-14", "box", "delivered", [["x:4", 1]]],
  ["p04", "2026-10-21", "pickup", "delivered", [["detske:Žlutá:140", 2], ["reflex:Žlutá:UNI", 2]]],
  ["s04", "2026-10-26", "post", "delivered", [["x:3", 1], ["x:5", 1]]],
  ["p06", "2026-11-02", "packeta", "delivered", [["zip:Černá:M", 1]]],
  ["s03", "2026-11-05", "box", "canceled", [["x:1", 1]]],
  ["p09", "2026-11-08", "post", "delivered", [["crew26:Černá:L", 1], ["x:6", 1]]],
  ["s06", "2026-11-12", "packeta", "delivered", [["x:7", 2], ["vak:Černá:UNI", 1]]],
  ["p02", "2026-11-16", "pickup", "delivered", [["ksiltovka:Žlutá:UNI", 1], ["jam26:Mix:UNI", 3]]],
  ["s05", "2026-11-19", "post", "delivered", [["x:2", 2]]],
  ["p11", "2026-11-23", "packeta", "delivered", [["detske:Černá:116", 1], ["x:6", 1]]],
  ["s01", "2026-11-27", "packeta", "delivered", [["crew26:Černá:M", 1], ["kratasy:Černá:M", 1]]],
  ["p07", "2026-12-01", "post", "delivered", [["zip:Černá:L", 1], ["reflex:Žlutá:UNI", 1]]],
  ["p03", "2026-12-04", "pickup", "delivered", [["x:5", 1]]],
  ["s02", "2026-12-07", "box", "delivered", [["x:0", 1], ["x:1", 1]]],
  ["p12", "2026-12-10", "packeta", "delivered", [["detske:Žlutá:152", 1], ["detske:Černá:140", 1]]],
  ["p05", "2026-12-12", "post", "delivered", [["x:4", 1], ["vak:Černá:UNI", 1]]],
  ["s06", "2026-12-14", "pickup", "ready", [["crew26:Černá:S", 1]]],
  ["p08", "2026-12-16", "pickup", "ready", [["ksiltovka:Žlutá:UNI", 1], ["x:6", 2]]],
  ["p10", "2026-12-18", "pickup", "unpaid", [["zip:Černá:XL", 1]]],
  ["s04", "2026-12-19", "pickup", "ready", [["x:3", 1], ["jam26:Mix:UNI", 1]]],
  ["p13", "2026-12-20", "pickup", "unpaid", [["detske:Černá:128", 1], ["reflex:Žlutá:UNI", 1]]],
  ["p14", "2026-12-21", "pickup", "ready", [["kratasy:Černá:S", 1]]],
]

const orders = []
const orderAddresses = []
const summaries = []
const orderItems = []
const lineItems = []
const shippings = []
const shippingMethods = []
const orderPayCols = []
const payCols = []
const paySessions = []
const shopPayments = []
const captures = []
const transactions = []
const fulfillments = []
const fulfillmentItems = []
const orderFulfillments = []

ORDERS.forEach(([who, day, shipKey, state, lines], oi) => {
  const n = pad(oi + 1)
  const id = `order_demo_${n}`
  const customer = customers.find((c) => c.id === `cus_demo_${who}`)
  const address = addresses.find((a) => a.customer_id === customer.id)
  const ship = SHIP[shipKey]
  const at = ts(day, 9 + (oi % 11), (oi * 7) % 60)
  const items = lines.map(([key, qty]) => ({ ...lineOf(key), qty }))
  const subtotal = items.reduce((s, it) => s + it.price * it.qty, 0)
  const total = subtotal + ship.amount
  const paid = state === "delivered" || state === "ready"
  const shipped = state === "delivered"

  const addr = (suffix) => ({ id: `ordaddr_demo_${n}${suffix}`, customer_id: null, company: "", first_name: customer.first_name, last_name: customer.last_name, address_1: address.address_1, address_2: "", city: address.city, country_code: "cz", province: "", postal_code: address.postal_code, phone: customer.phone, metadata: null, created_at: at, updated_at: at })
  orderAddresses.push(addr("s"), addr("b"))
  orders.push({
    id, region_id: REGION_CZ, display_id: 9001 + oi, customer_id: customer.id, version: 1, sales_channel_id: SALES_CHANNEL,
    status: state === "canceled" ? "canceled" : shipped ? "completed" : "pending", is_draft_order: false, email: customer.email, currency_code: "czk",
    shipping_address_id: `ordaddr_demo_${n}s`, billing_address_id: `ordaddr_demo_${n}b`, no_notification: true,
    metadata: { demo: true, locale: "cs", country_code: "cz", terms_version: "2026-01-01", privacy_version: "2026-01-01", withdrawal_info_version: "2026-01-01", terms_accepted_at: at },
    created_at: at, updated_at: at, canceled_at: state === "canceled" ? ts(addDays(day, 1), 10, 0) : null,
  })
  const captured = paid ? total : 0
  summaries.push({
    id: `ordsum_demo_${n}`, order_id: id, version: 1,
    totals: {
      paid_total: captured, raw_paid_total: raw(captured), refunded_total: 0, raw_refunded_total: raw(0),
      accounting_total: total, raw_accounting_total: raw(total), credit_line_total: 0, raw_credit_line_total: raw(0),
      transaction_total: captured, raw_transaction_total: raw(captured), pending_difference: total - captured, raw_pending_difference: raw(total - captured),
      current_order_total: total, raw_current_order_total: raw(total), original_order_total: total, raw_original_order_total: raw(total),
    },
    created_at: at, updated_at: at,
  })
  items.forEach((it, li) => {
    const lid = `ordli_demo_${n}_${li + 1}`
    const q = it.qty
    const done = shipped ? q : 0
    lineItems.push({
      id: lid, title: it.title, subtitle: it.subtitle, thumbnail: it.thumb, variant_id: it.variantId, product_id: it.productId,
      product_title: it.title, product_description: it.desc, product_handle: it.handle, variant_sku: it.sku, variant_title: it.variantTitle,
      requires_shipping: true, is_discountable: true, is_tax_inclusive: false, unit_price: it.price, raw_unit_price: raw(it.price),
      metadata: null, created_at: at, updated_at: at, is_custom_price: false, is_giftcard: false,
    })
    orderItems.push({
      id: `orditem_demo_${n}_${li + 1}`, order_id: id, version: 1, item_id: lid, quantity: q, raw_quantity: raw(q),
      fulfilled_quantity: done, raw_fulfilled_quantity: raw(done), shipped_quantity: done, raw_shipped_quantity: raw(done),
      delivered_quantity: done, raw_delivered_quantity: raw(done),
      return_requested_quantity: 0, raw_return_requested_quantity: raw(0), return_received_quantity: 0, raw_return_received_quantity: raw(0),
      return_dismissed_quantity: 0, raw_return_dismissed_quantity: raw(0), written_off_quantity: 0, raw_written_off_quantity: raw(0),
      metadata: null, created_at: at, updated_at: at,
    })
  })
  shippingMethods.push({ id: `ordsm_demo_${n}`, name: ship.name, amount: ship.amount, raw_amount: raw(ship.amount), is_tax_inclusive: false, shipping_option_id: optionId(ship.name), data: ship.data, created_at: at, updated_at: at, is_custom_amount: false })
  shippings.push({ id: `ordspmv_demo_${n}`, order_id: id, version: 1, shipping_method_id: `ordsm_demo_${n}`, created_at: at, updated_at: at })

  // Platba: karta (ComGate) zachycená, dobírka/odběr zachycené po doručení/odběru, neplacené jen autorizované.
  const provider = shipKey === "pickup" ? SHIP.pickup.pay : ship.pay
  const pcStatus = state === "canceled" ? "canceled" : paid ? "completed" : "authorized"
  payCols.push({ id: `pay_col_demo_${n}`, currency_code: "czk", amount: total, raw_amount: raw(total), authorized_amount: state === "canceled" ? 0 : total, raw_authorized_amount: raw(state === "canceled" ? 0 : total), captured_amount: captured, raw_captured_amount: raw(captured), refunded_amount: 0, raw_refunded_amount: raw(0), created_at: at, updated_at: at, completed_at: paid ? at : null, status: pcStatus })
  orderPayCols.push({ id: `ordpay_demo_${n}`, order_id: id, payment_collection_id: `pay_col_demo_${n}`, created_at: at, updated_at: at })
  const payData = provider === "pp_comgate_comgate" ? { transId: `DEMO-${9001 + oi}`, status: paid ? "PAID" : "CANCELLED" } : { amount: total, currency_code: "czk", collected: paid }
  paySessions.push({ id: `payses_demo_${n}`, currency_code: "czk", amount: total, raw_amount: raw(total), provider_id: provider, data: payData, context: {}, status: state === "canceled" ? "canceled" : "authorized", authorized_at: state === "canceled" ? null : at, payment_collection_id: `pay_col_demo_${n}`, metadata: {}, created_at: at, updated_at: at })
  if (state !== "canceled") {
    shopPayments.push({ id: `pay_demo_${n}`, amount: total, raw_amount: raw(total), currency_code: "czk", provider_id: provider, data: payData, created_at: at, updated_at: at, captured_at: paid ? at : null, canceled_at: null, payment_collection_id: `pay_col_demo_${n}`, payment_session_id: `payses_demo_${n}` })
  }
  if (paid) {
    captures.push({ id: `capt_demo_${n}`, amount: total, raw_amount: raw(total), payment_id: `pay_demo_${n}`, created_at: at, updated_at: at })
    transactions.push({ id: `ordtrx_demo_${n}`, order_id: id, version: 1, amount: total, raw_amount: raw(total), currency_code: "czk", reference: "capture", reference_id: `capt_demo_${n}`, created_at: at, updated_at: at })
  }
  if (shipped) {
    const fid = `ful_demo_${n}`
    fulfillments.push({ id: fid, location_id: LOCATION, packed_at: ts(addDays(day, 1), 15, 0), shipped_at: ts(addDays(day, 1), 16, 30), delivered_at: ts(addDays(day, 3), 11, 0), provider_id: ship.provider, shipping_option_id: optionId(ship.name), data: {}, metadata: { demo: true }, requires_shipping: shipKey !== "pickup", created_at: ts(addDays(day, 1), 15, 0), updated_at: ts(addDays(day, 3), 11, 0) })
    orderFulfillments.push({ id: `ordful_demo_${n}`, order_id: id, fulfillment_id: fid, created_at: ts(addDays(day, 1), 15, 0), updated_at: ts(addDays(day, 1), 15, 0) })
    items.forEach((it, li) => fulfillmentItems.push({ id: `fulit_demo_${n}_${li + 1}`, title: it.title, sku: it.sku, barcode: "", quantity: it.qty, raw_quantity: raw(it.qty), line_item_id: `ordli_demo_${n}_${li + 1}`, inventory_item_id: null, fulfillment_id: fid, created_at: ts(addDays(day, 1), 15, 0), updated_at: ts(addDays(day, 1), 15, 0) }))
  }
})

/* ───────────────────────────── recenze, newsletter ───────────────────────────── */

const REVIEWS = [
  ["prod_demo_detske", "p01", 5, "Syn ho nechce sundat", "Pěkně padne, po praní se nesrazilo. Bereme i druhou barvu."],
  ["prod_demo_zip", "p06", 5, "Konečně mikina na zip", "Kvalitní zip, kapsy na mobil. Doporučuju."],
  ["prod_demo_crew26", "p09", 4, "Limitka se povedla", "Potisk super, jen bych bral o číslo větší."],
  ["prod_demo_ksiltovka", "p02", 5, "Žlutá svítí", "Dcera ji nosí na každý trénink."],
  ["prod_demo_reflex", "p04", 5, "Malá věc, velká radost", "Děti je chtěly hned všechny."],
  ["prod_demo_vak", "s06", 4, null, "Na boty ideální, šňůrky by mohly být silnější."],
]
const reviews = REVIEWS.map(([product, who, rating, title, content], i) => {
  const c = customers.find((x) => x.id === `cus_demo_${who}`)
  return { id: `rev_demo_${pad(i + 1)}`, title, content, rating, first_name: c.first_name, last_name: c.last_name, status: "schváleno", product_id: product, customer_id: c.id, verified_purchase: true, created_at: ts(addDays("2026-11-20", i * 4), 20, 0), updated_at: ts(addDays("2026-11-20", i * 4), 20, 0) }
})
const newsletter = customers.filter((_, i) => i % 3 !== 1).map((c, i) => ({ id: `nlsub_demo_${pad(i + 1)}`, email: c.email, source: "ukázka", subscribed_at: c.created_at, confirmed_at: c.created_at, created_at: c.created_at, updated_at: c.created_at }))

/* ───────────────────────────── výstup ───────────────────────────── */

say("-- VYGENEROVÁNO: node backend/demo/build.mjs — neupravovat ručně.")
say("-- Ukázková data (vše s id `…demo…`, e-maily @ukazka.test). Pouští `backend-rs demo seed`.")
say("-- Opakovatelné: každý řádek `on conflict do nothing`.\n")
say("-- lidé"); insert("customer", customers); insert("customer_address", addresses); insert("auth_identity", auth); insert("provider_identity", providers)
say("-- aktivity"); insert("act_group", groups); insert("act_group_slot", slots); insert("act_child", children); insert("act_registration", registrations)
insert("act_payment", payments); insert("act_charge", charges); insert("act_trial", trials); insert("act_inquiry", inquiries)
insert("act_event", events); insert("act_event_signup", signups); insert("act_insurance_request", insurance)

// Odehrané tréninky od začátku lekcí do včerejška (backend sám tvoří jen budoucí)
// a docházka ukázkových dětí; omluvené tréninky dávají náhradu.
const DEMO_GROUPS = Object.keys(GROUP_SLOTS).map((g) => lit(g)).join(", ")
say(`insert into act_session (id, group_id, slot_id, on_date, starts_time, ends_time, state, closed_at, closed_by, series_id, venue, created_at, updated_at)
select 'ases_demo_' || sl.id || '_' || to_char(d, 'YYYYMMDD'), sl.group_id, sl.id, d::date, sl.starts_time, sl.ends_time, 'held',
       (d::date + sl.ends_time)::timestamp at time zone 'Europe/Prague', 'ukázka', sl.series_id, sl.venue, now(), now()
  from act_group_slot sl
  join act_group g on g.id = sl.group_id
  join act_season s on s.id = g.season_id
 cross join generate_series(coalesce(s.lessons_start_on, s.starts_on), current_date - 1, interval '1 day') d
 where sl.group_id in (${DEMO_GROUPS})
   and extract(isodow from d) = sl.weekday
   and not exists (select 1 from act_closure c where (c.season_id = s.id or c.season_id is null) and (c.group_id is null or c.group_id = g.id) and d::date between c.from_on and c.to_on)
   and not exists (select 1 from act_session x where x.slot_id = sl.id and x.on_date = d::date)
on conflict do nothing;
`)
say(`insert into act_attendance (session_id, child_id, status, source, recorded_by, recorded_at)
select s.id, r.child_id,
       case when h < 84 then 'present' when h < 92 then 'absent' else 'excused' end,
       'coach', 'ukázka', (s.on_date + s.ends_time)::timestamp at time zone 'Europe/Prague'
  from act_registration r
  join act_session s on s.group_id = r.group_id and s.slot_id = any(r.slot_ids)
 cross join lateral (select abs(('x' || substr(md5(s.id || r.child_id), 1, 8))::bit(32)::int) % 100 as h) x
 where r.id like 'areg_demo_%' and r.kind = 'club' and r.state in ('confirmed', 'cancelled')
   and s.on_date < current_date and s.on_date >= r.confirmed_at::date
   and (r.cancelled_at is null or s.on_date < r.cancelled_at::date)
on conflict do nothing;
`)
say(`insert into act_makeup_credit (id, child_id, customer_id, source_session_id, state, expires_on, created_at, updated_at)
select 'amk_demo_' || substr(md5(a.session_id || a.child_id), 1, 16), a.child_id, c.customer_id, a.session_id,
       case when s.on_date < current_date - 60 then 'expired' else 'available' end, s.on_date + 90, now(), now()
  from act_attendance a
  join act_session s on s.id = a.session_id
  join act_child c on c.id = a.child_id
 where a.child_id like 'achild_demo_%' and a.status = 'excused'
on conflict do nothing;
`)
say("-- merch"); insert("product", products); insert("product_sales_channel", productChannels); insert("product_shipping_profile", productProfiles)
productCategories.forEach(say); say("")
insert("product_option", options); insert("product_option_value", optionValues); insert("product_product_option", productOptions)
insert("product_variant", variants); insert("product_variant_option", variantOptions); insert("price_set", priceSets); insert("price", prices)
insert("product_variant_price_set", variantPriceSets); insert("inventory_item", inventoryItems); insert("inventory_level", inventoryLevels); insert("product_variant_inventory_item", variantItems)
say("-- objednávky"); insert("order_address", orderAddresses); insert("order", orders); insert("order_summary", summaries)
insert("order_line_item", lineItems); insert("order_item", orderItems); insert("order_shipping_method", shippingMethods); insert("order_shipping", shippings)
insert("payment_collection", payCols); insert("order_payment_collection", orderPayCols); insert("payment_session", paySessions); insert("payment", shopPayments)
insert("capture", captures); insert("order_transaction", transactions)
insert("fulfillment", fulfillments); insert("fulfillment_item", fulfillmentItems); insert("order_fulfillment", orderFulfillments)
say("-- recenze, newsletter"); insert("review", reviews); insert("newsletter_subscriber", newsletter)
fs.writeFileSync(path.join(DIR, "seed.sql"), out.join("\n"))

// Mazání: v pořadí od závislých řádků; vše podle prefixu id.
const like = (table, col = "id", pattern = "%demo%") => `delete from "${table}" where ${col} like '${pattern}';`
const removal = [
  "-- VYGENEROVÁNO: node backend/demo/build.mjs — neupravovat ručně.",
  "-- Smaže všechna ukázková data (`backend-rs demo remove`). Ostrá data nechává být.",
  like("order_fulfillment"), like("fulfillment_item"), like("fulfillment"),
  like("order_transaction"), like("capture"), like("payment"), like("payment_session"), like("order_payment_collection"), like("payment_collection"),
  like("order_shipping"), like("order_shipping_method"), like("order_item"), like("order_line_item"), like("order_summary"),
  `delete from "order_change_action" where order_id like 'order_demo_%';`, `delete from "order_change" where order_id like 'order_demo_%';`,
  like("order", "id", "order_demo_%"), like("order_address"),
  like("review"), like("newsletter_subscriber"),
  `delete from "wishlist_item" where product_variant_id like 'variant_demo_%';`, `delete from "cart_line_item" where product_id like 'prod_demo_%';`,
  like("product_variant_inventory_item"), like("inventory_level"), like("inventory_item"), like("product_variant_price_set"), like("price"), like("price_set"),
  `delete from "product_variant_option" where variant_id like 'variant_demo_%';`, like("product_variant"),
  like("product_product_option"), like("product_option_value"), like("product_option"),
  `delete from "product_category_product" where product_id like 'prod_demo_%';`, like("product_shipping_profile"), like("product_sales_channel"), like("product", "id", "prod_demo_%"),
  `delete from "act_attendance" where child_id like 'achild_demo_%';`, `delete from "act_makeup_credit" where child_id like 'achild_demo_%';`,
  `delete from "act_event_signup" where child_id like 'achild_demo_%';`, like("act_event"),
  // Řádky patřící ukázkovým rodičům i podle zákazníka — ne každý má `demo` v id.
  `delete from "act_insurance_request" where id like '%demo%' or customer_id like 'cus_demo_%';`,
  `delete from "act_document" where customer_id like 'cus_demo_%';`,
  `delete from "act_refund" where payment_id in (select id from act_payment where id like '%demo%' or customer_id like 'cus_demo_%');`,
  `delete from "act_charge" where id like '%demo%' or customer_id like 'cus_demo_%';`,
  `delete from "act_payment" where id like '%demo%' or customer_id like 'cus_demo_%';`,
  `delete from "act_makeup_credit" where customer_id like 'cus_demo_%';`, `delete from "act_event_signup" where customer_id like 'cus_demo_%';`,
  like("act_trial"), like("act_inquiry"), `delete from "act_registration" where id like '%demo%' or customer_id like 'cus_demo_%';`,
  `delete from "act_attendance" where session_id in (select id from act_session where id like 'ases_demo_%' or group_id like 'agrp_demo_%');`,
  `update "act_trial" set session_id = null where session_id in (select id from act_session where id like 'ases_demo_%' or group_id like 'agrp_demo_%');`,
  `delete from "act_session" where id like 'ases_demo_%' or group_id like 'agrp_demo_%';`, `delete from "act_session_skip" where slot_id like 'aslot_demo_%';`,
  like("act_group_slot"), like("act_group_staff", "group_id", "agrp_demo_%"), like("act_group"), `delete from "act_child" where id like '%demo%' or customer_id like 'cus_demo_%';`,
  `delete from "cart" where customer_id like 'cus_demo_%';`, `delete from "customer_group_customer" where customer_id like 'cus_demo_%';`,
  like("provider_identity"), like("auth_identity"), like("customer_address"), like("customer", "id", "cus_demo_%"),
  "",
]
fs.writeFileSync(path.join(DIR, "remove.sql"), removal.join("\n"))
console.log(`seed.sql: ${customers.length} zákazníků, ${children.length} dětí, ${registrations.length} přihlášek, ${charges.length} plateb kurzovného, ${products.length} výrobků (${variants.length} variant), ${orders.length} objednávek, ${reviews.length} recenzí`)
