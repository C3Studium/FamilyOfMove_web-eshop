// Kopie PDF ve storefrontu (`storefront/src/lib/pdf/`) = bajtově totéž co backend (Medusa):
// dárkový poukaz (shrnutí + list k tisku) a pozvánka na kurz. Stejný vstup musí dát stejné
// bajty — otisk obsahu je v klíči úložiště a drží stálou adresu přílohy.
//
//   node backend-rs/tools/pdf-copies-check.mjs        (z kořene repa; potřebuje backend/node_modules)
import { register } from "node:module"
import path from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")
const backend = path.join(root, "backend")
register(
  "data:text/javascript," +
    encodeURIComponent(`
import fs from "node:fs"
import { fileURLToPath } from "node:url"
const PARENT = ${JSON.stringify(pathToFileURL(path.join(backend, "package.json")).href)}
export async function resolve(spec, ctx, next) {
  if (spec === "pdf-lib" || spec.startsWith("@pdf-lib/") || spec.startsWith("@medusajs/")) return next(spec, { ...ctx, parentURL: PARENT })
  if (spec.startsWith(".") && ctx.parentURL && !/[.][cm]?[jt]s$/.test(spec)) {
    for (const ext of [".ts", "/index.ts"]) {
      const ts = new URL(spec + ext, ctx.parentURL)
      if (fs.existsSync(fileURLToPath(ts))) return { url: ts.href, shortCircuit: true }
    }
  }
  return next(spec, ctx)
}`),
)
const load = (p) => import(pathToFileURL(path.join(root, p)).href)
const va = await load("backend/src/lib/gift-voucher-pdf.ts")
const vb = await load("storefront/src/lib/pdf/gift-voucher.ts")
const ia = await load("backend/src/lib/course-invitation.ts")
const ib = await load("storefront/src/lib/pdf/course-invitation.ts")
const sha = (x) => createHash("sha256").update(Buffer.from(x)).digest("hex")

const vouchers = [
  { voucherId: "gv_01TEST", code: "7HQ4 M2XP", value: "1 500 Kč", balance: null, validUntil: "30. 10. 2027", issuedAt: "2026-10-30T10:00:00.000Z", recipientName: "Jana", buyerName: "Petr Novák", dedication: "Všechno nejlepší k narozeninám, ať se ti daří!", voucherUrl: "https://obchod.test/poukaz/gv_01TEST?token=abc", sellerName: "Dílna", sellerAddress: "Ulice 1, Město", sellerPhone: "+420 777 000 000", sellerEmail: "info@obchod.test", sellerWeb: "obchod.test", remainderNote: "Zbytek propadá.", locale: "cs" },
  { voucherId: "gv_02TEST", code: "ABCD EFGH", value: "CZK 2,000", balance: "CZK 500", validUntil: "01/01/2028", issuedAt: null, recipientName: null, buyerName: "Ján", dedication: null, voucherUrl: null, sellerName: "Dílna", sellerAddress: "Ulice 1", sellerPhone: "", sellerEmail: "", sellerWeb: "", remainderNote: null, locale: "en" },
  { voucherId: "gv_03TEST", code: "WXYZ 2346", value: "500 Kč", validUntil: "2. 2. 2027", issuedAt: "2026-12-05T08:00:00.000Z", sellerName: "Dílna Demo", sellerAddress: "", sellerPhone: "", sellerEmail: "", sellerWeb: "", locale: "cs", recipientName: "Zuzana", buyerName: "Miro", dedication: "a".repeat(500) },
]
const invitations = [
  { reservationId: "crsres_01TEST", customerName: "Jana Nováková", courseTitle: "Točení na kruhu pro začátečníky", courseDate: "středa 28. 10. 2026 17:00", courseLocation: "Dílna, Ulice 1, Město", courseDuration: "3 hodiny", partySize: 2, totalAmount: "1 800 Kč", paid: true, sellerName: "Dílna", sellerPhone: "+420 777 000 000", sellerEmail: "info@obchod.test", sellerWeb: "obchod.test", cancellationTerms: "Zrušit lze nejpozději 48 hodin před začátkem." },
  { reservationId: "crsres_02TEST", customerName: "Vážený zákazníku", courseTitle: "Glazování", courseDate: "pátek 4. 12. 2026 9:00", courseLocation: "", courseDuration: "", partySize: 1, totalAmount: "900 Kč", paid: false, sellerName: "", sellerPhone: "", sellerEmail: "", sellerWeb: "", cancellationTerms: "" },
]
let ok = 0, total = 0
const cmp = async (label, fa, fb, input) => {
  total++
  const x = sha(await fa(input)), y = sha(await fb(input))
  console.log(`${x === y ? "✓" : "✗"} ${label}  ${x.slice(0, 12)} ${y.slice(0, 12)}`)
  if (x === y) ok++
}
for (const v of vouchers) {
  await cmp(`poukaz ${v.voucherId}`, va.generateGiftVoucherPdf, vb.generateGiftVoucherPdf, v)
  await cmp(`poukaz k tisku ${v.voucherId}`, va.generateGiftVoucherPrintPdf, vb.generateGiftVoucherPrintPdf, v)
}
for (const i of invitations) await cmp(`pozvánka ${i.reservationId}`, ia.generateCourseInvitationPdf, ib.generateCourseInvitationPdf, i)

// Reklamační protokol: pdf-lib zapíše čas vytvoření (`new Date()`) — pro srovnání zastavený.
const pa = await load("backend/src/lib/reklamacni-protokol.ts")
const pb = await load("storefront/src/lib/pdf/claim-protocol.ts")
const RealDate = Date
const FIXED = RealDate.parse("2026-12-05T10:00:00.000Z")
globalThis.Date = class extends RealDate {
  constructor(...a) {
    super(...(a.length ? a : [FIXED]))
  }
  static now() {
    return FIXED
  }
}
const seller = { name: "Dílna Demo", address: "Mírové náměstí 1396, 397 01 Písek", ico: "12345678", email: "info@obchod.test", phone: "+420 777 000 000" }
const protocols = [
  { locale: "cs", protocolNumber: "REK-2026-75", kind: "reklamace", orderDisplayId: "75", customerName: "Řehoř Žluťoučký", email: "a@b.cz", createdAt: "2026-12-01T09:00:00.000Z", reason: "Prasklá glazura na dně.", items: "Krmítko · 1 ks · 1 274 Kč\nMísa · 2 ks · 900 Kč", damageCause: null, requestedResolution: "vrácení peněz", resolution: null, refunds: [], confirmation: false },
  { locale: "cs", protocolNumber: "ODS-2026-80-2", kind: "odstoupeni", orderDisplayId: "80", customerName: null, email: "c@d.cz", createdAt: "2026-12-02T09:00:00.000Z", reason: "Nelíbí se.", items: null, resolution: { outcome: "Schváleno — vrácení peněz", note: "Zboží v pořádku.", decidedAt: "2026-12-04T09:00:00.000Z" }, refunds: [{ amount: 1274, currency: "czk", method: "comgate", at: "2026-12-04T09:00:00.000Z", note: "celá objednávka", lines: ["Krmítko · 1 ks · 1 274 Kč"], creditNote: "č. D2026001" }, { amount: 90.5, currency: "czk", method: "manual", at: "2026-12-05T09:00:00.000Z", note: null, lines: null, creditNote: "Zkušební režim — dobropis se vystaví až v ostrém režimu." }], confirmation: true },
  { locale: "en", protocolNumber: "ZAK-2026-81", kind: "zruseni_zakazky", orderDisplayId: "81", customerName: "John", email: "e@f.com", createdAt: "2026-12-03T09:00:00.000Z", reason: "Cancelled.", items: "Vase · 1 pc", damageCause: "Damaged in transit", resolution: { outcome: "Approved", note: null, decidedAt: "2026-12-03T09:00:00.000Z" }, refunds: [{ amount: 500, currency: "czk", method: "manual", at: "2026-12-03T09:00:00.000Z", lines: ["Deposit · 500 Kč"] }], confirmation: true },
]
for (const d of protocols) {
  const asDates = { ...d, createdAt: new Date(d.createdAt), resolution: d.resolution ? { ...d.resolution, decidedAt: new Date(d.resolution.decidedAt) } : null, refunds: d.refunds.map((r) => ({ ...r, at: new Date(r.at) })) }
  await cmp(`protokol ${d.protocolNumber}`, () => pa.generateProtocolPdf(asDates, seller), () => pb.generateClaimProtocolPdf({ data: d, seller }), d)
}
globalThis.Date = RealDate
console.log(`${ok}/${total} bajtově shodně`)
process.exit(ok === total ? 0 : 1)
