#!/usr/bin/env node
// Projde admin (Medusa /app) přes Rust a nechá ho načíst všechny sekce menu, jejich
// detaily a stránky rozšíření projektu. Jen čte — kliká na řádky tabulek a odkazy
// menu, žádná tlačítka. Co admin volá, zapíše Rust do ENGINE_PROXY_LOG.
//
//   node tools/admin-crawl.mjs [--base=http://localhost:9306] [--headed]
//
// Playwright: z PLAYWRIGHT_DIR, jinak ze storefrontu hlavního stromu.

import { createRequire } from "node:module"
import path from "node:path"

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d
const BASE = arg("base", "http://localhost:9306")
const EMAIL = arg("email", "admin@localhost.test")
const PASSWORD = arg("password", "local-admin-123")
const PW_DIR = process.env.PLAYWRIGHT_DIR ?? "C:/Users/ADMIN/Documents/GitHub/ValeEcom-v2/storefront/node_modules/playwright"
const require = createRequire(path.join(PW_DIR, "package.json"))
const { chromium } = require(PW_DIR)

// Standardní sekce Medusy (seznam → první řádek = detail).
const CORE = [
  "/orders", "/draft-orders", "/products", "/collections", "/categories", "/inventory", "/reservations",
  "/customers", "/customer-groups", "/promotions", "/campaigns", "/price-lists",
  "/settings/store", "/settings/profile", "/settings/users", "/settings/regions", "/settings/tax-regions",
  "/settings/return-reasons", "/settings/refund-reasons", "/settings/sales-channels", "/settings/product-types",
  "/settings/product-tags", "/settings/locations", "/settings/shipping-profiles", "/settings/publishable-api-keys",
  "/settings/secret-api-keys", "/settings/workflows", "/settings/shipping-option-types", "/settings/translations",
]
// Stránky rozšíření projektu (backend/src/admin/routes/**/page.tsx).
const CUSTOM = (
  "/baleni-workbench /bundled-products /denni-prace /denni-prace/k-odeslani /denni-prace/nove /denni-prace/odeslano " +
  "/denni-prace/pripravujeme /denni-prace/problem-s-platbou /dokumenty /doprava-platba /dovolena-oznameni /emaily " +
  "/emaily-prijemci /kurzy-sprava /made-to-order /merchant-catalog /merchant-orders /nastaveni-obchodu " +
  "/nastaveni-obchodu/baleni /nastaveni-obchodu/doprava /nastaveni-obchodu/emaily /nastaveni-obchodu/zkusebni-rezim " +
  "/navod /newsletter /novy-produkt /objednavky /obsah /poukazy /pravni /pravni-udaje /pravni/dokumenty /pravni/texty " +
  "/prehled /prehled/emaily /prehled/platby /prehled/prace /prehled/produkty /prehled/provoz /prehled/recenze " +
  "/prehled/slevy /prehled/statistiky /prehled/vraceni /prehled/zakazky /prehled/zasoby /produkty-workbench " +
  "/reklamace /reviews /rozdeleni /sezonni-vybery /sklad-nizky-stav /sklad-vyprodano /sklad-workbench /slevy-workbench " +
  "/statistiky-workbench /stitky /web /zakazkova-vyroba /zakazkova-vyroba/poptavky /zakazkova-vyroba/produkty " +
  "/zakazkova-vyroba/zakazky /zakazky /zakaznici-workbench /zkusebni-rezim"
).split(" ")

const browser = await chromium.launch({ headless: !process.argv.includes("--headed") })
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: "cs-CZ" })
const page = await ctx.newPage()
const seen = new Set()
let requests = 0
page.on("request", (r) => {
  if (new URL(r.url()).pathname.match(/^\/(admin|auth)\//)) requests++
})

async function settle(ms = 6000) {
  await page.waitForLoadState("networkidle", { timeout: ms }).catch(() => {})
  await page.waitForTimeout(400)
}

async function visit(p) {
  const url = `${BASE}/app${p}`
  if (seen.has(url)) return
  seen.add(url)
  const before = requests
  // Jako člověk: kliknout na odkaz v menu (bez nového načtení celé aplikace), jinak adresa.
  const link = page.locator(`a[href="/app${p}"]`).first()
  if ((await link.count()) && (await link.isVisible().catch(() => false))) {
    await link.click({ timeout: 3000 }).catch(() => page.goto(url))
  } else {
    await page.goto(url, { waitUntil: "domcontentloaded" }).catch((e) => console.log("  chyba", p, e.message))
  }
  await settle()
  console.log(`${p}  (+${requests - before} volání)`)
}

/** Klikne na první řádek tabulky (detail) a nechá ho načíst. */
async function openFirstRow(p) {
  const skip = /\/(create|organize|export|invite|edit|import)\b/
  const links = await page.$$eval(`main a[href^="/app${p}/"]`, (as) => as.map((a) => a.getAttribute("href")))
  const href = links.find((h) => !skip.test(h))
  let row = page.locator("table tbody tr").first()
  if (href) row = page.locator(`main a[href="${href}"]`).first()
  else if (!(await row.count())) return
  const before = page.url()
  await row.click({ timeout: 3000 }).catch(() => {})
  await settle()
  if (page.url() !== before) {
    seen.add(page.url())
    console.log(`  → ${new URL(page.url()).pathname}`)
  }
}

await page.goto(`${BASE}/app/login`)
await page.fill("input[name=email]", EMAIL)
await page.fill("input[name=password]", PASSWORD)
await page.click("button[type=submit]")
await page.waitForURL((u) => !u.pathname.endsWith("/login"), { timeout: 20000 })
await settle()
console.log("přihlášeno:", page.url())

// Detail výrobku (nativní i vlastní stránka projektu) a varianty — seznam výrobků
// v adminu projektu řádky neotevírá, id se vezmou z API.
const api = (p) => page.evaluate((u) => fetch(u, { credentials: "include" }).then((r) => r.json()), `${BASE}${p}`)
const prods = (await api("/admin/products?limit=3&fields=id,variants.id&order=-updated_at")).products ?? []
for (const pr of prods) {
  await visit(`/products/${pr.id}`)
  if (pr.variants?.[0]) await visit(`/products/${pr.id}/variants/${pr.variants[0].id}`)
  await visit(`/produkt/${pr.id}`)
}
if (process.argv.includes("--only-details")) {
  console.log(`hotovo: ${seen.size} stránek, ${requests} volání API`)
  await browser.close()
  process.exit(0)
}

// Odkazy z menu (i to, co v seznamu výš chybí).
const menu = await page.$$eval("aside a[href^='/app/'], nav a[href^='/app/']", (as) => as.map((a) => a.getAttribute("href")))
const all = [...new Set([...CORE, ...CUSTOM, ...menu.map((h) => h.replace(/^\/app/, ""))])]
for (const p of all) {
  await visit(p)
  if (CORE.includes(p) || ["/merchant-orders", "/objednavky", "/reklamace", "/kurzy-sprava", "/zakazky", "/poukazy"].includes(p)) {
    await openFirstRow(p)
  }
}

// Detaily hlavních seznamů (panely projektu u objednávky a výrobku): několik řádků.
for (const [p, n] of [["/orders", 5], ["/products", 4], ["/customers", 2], ["/inventory", 2], ["/collections", 1], ["/categories", 1], ["/promotions", 1], ["/price-lists", 1], ["/customer-groups", 1], ["/settings/regions", 1], ["/settings/locations", 1], ["/settings/sales-channels", 1], ["/settings/users", 1], ["/settings/product-types", 1], ["/settings/product-tags", 1], ["/settings/publishable-api-keys", 1], ["/reservations", 1], ["/campaigns", 1]]) {
  for (let i = 0; i < n; i++) {
    await page.goto(`${BASE}/app${p}`, { waitUntil: "domcontentloaded" })
    await settle()
    const rows = page.locator("table tbody tr")
    if ((await rows.count()) <= i) break
    await rows.nth(i).locator("td").nth(1).click({ timeout: 3000 }).catch(() => rows.nth(i).click({ timeout: 3000 }).catch(() => {}))
    await settle()
    const u = new URL(page.url()).pathname
    console.log(`  ${p} řádek ${i + 1} → ${u}`)
    seen.add(u)
    // Varianta výrobku: první odkaz na variantu.
    if (p === "/products" && i === 0) {
      const v = await page.$$eval("a[href*='/variants/']", (as) => as.map((a) => a.getAttribute("href")))
      if (v[0]) {
        await page.goto(`${BASE}${v[0].startsWith("/app") ? v[0] : "/app" + v[0]}`)
        await settle()
        console.log(`    varianta → ${new URL(page.url()).pathname}`)
      }
    }
  }
}

console.log(`hotovo: ${seen.size} stránek, ${requests} volání API`)
await browser.close()
