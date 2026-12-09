// Krok 3b — skutečný storefront (:8150, vlastní NEXT_DIST_DIR) nad Rustem bez Medusy (:9353),
// projitý v Playwrightu: domů → kategorie → výrobek → košík → pokladna (osobní odběr
// s platbou při vyzvednutí; ComGate přes mock) → potvrzení → účet.
//
// E-maily: Rust je posílá storefrontu (`STOREFRONT_INTERNAL_URL`), ten s EMAIL_DRY_RUN=1
// jen zapíše do složky (`EMAIL_OUTBOX_DIR`). Prohlížeč smí jen na localhost — vše ostatní
// (platební brána, mapy, analytika) se zablokuje a zapíše. Build zapisuje do
// storefront/tsconfig.json a přepisuje konce řádků scss — po doběhnutí se vrátí.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import { DB, PORTS, dbUrl, outDir, pg, repo, storefront } from "./config.mjs"
import { calls, setComgate } from "./mock.mjs"
import { run, sleep, start, stop, waitHttp, freePort } from "./procs.mjs"
import { startMedusa, startRust } from "./seed.mjs"

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d
// `--no-recovery`: pokladna bez záchrany (bez F5 a přímého načtení adresy) — krok, který
// po kliknutí nepostoupí, je chyba. Výchozí chování (se záchranou) beze změny.
const NO_RECOVERY = process.argv.includes("--no-recovery")
// `--sf-backend=medusa`: týž průchod nad Medusou (eshop_full_medusa) na portu Rustu — pro
// srovnání, zda vada patří obchodu, nebo backendu. Výchozí `rust`.
const SF_BACKEND = arg("sf-backend", "rust")
// `--sf-rounds=N`: nákup a obě pokladny N× za sebou (registrace a účet jen jednou na konci).
const ROUNDS = Math.max(1, Number(arg("sf-rounds", 1)))
// `--sf-init=soubor.js`: skript do stránky před jejím načtením (ladění); konzole prohlížeče
// jde do logs/sf-console.log.
const SF_INIT = arg("sf-init", null)
// strana mocku: Rust sám = c, Medusa = a
const SIDE = SF_BACKEND === "medusa" ? "a" : "c"

const SF = `http://localhost:${PORTS.storefront}`
const BACKEND = `http://localhost:${PORTS.alone}`
const DIST = ".next-fulltest"

const gitDirty = () =>
  new Set(execFileSync("git", ["status", "--porcelain", "--", "storefront"], { cwd: repo, encoding: "utf8" })
    .split(/\r?\n/).filter((l) => /^ M /.test(l)).map((l) => l.slice(3)))

export const sfEnvFor = (pk) => sfEnv(pk)
const sfEnv = (pk) => ({
  NODE_ENV: "production",
  NEXT_DIST_DIR: DIST,
  NEXT_TELEMETRY_DISABLED: "1",
  PORT: String(PORTS.storefront),
  NEXT_PUBLIC_MEDUSA_BACKEND_URL: BACKEND,
  MEDUSA_BACKEND_URL: BACKEND,
  MEDUSA_INTERNAL_URL: BACKEND,
  BACKEND_PUBLIC_URL: BACKEND,
  NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY: pk,
  NEXT_PUBLIC_BASE_URL: SF,
  NEXT_PUBLIC_SITE_URL: SF,
  NEXT_PUBLIC_DEFAULT_REGION: "cz",
  REVALIDATE_SECRET: "pair-check",
  SERVICE_PAIR_SECRET: "pair-check",
  ADMIN_BRIDGE_SECRET: "bridge-check",
  CMS_CRON_SECRET: "cron-check",
  EMAIL_DRY_RUN: "1",
  EMAIL_OUTBOX_DIR: path.join(outDir, "outbox"),
  RESEND_API_KEY: "",
  NEXT_PUBLIC_SUPABASE_URL: "",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
  SUPABASE_SERVICE_ROLE_KEY: "",
  NEXT_PUBLIC_GA_MEASUREMENT_ID: "",
  NEXT_PUBLIC_CLARITY_PROJECT_ID: "",
  NEXT_PUBLIC_AHREFS_VERIFICATION: "",
  NEXT_PUBLIC_PACKETA_API_KEY: "",
  MAPY_API_KEY: "",
  PAGESPEED_API_KEY: "",
  CLARITY_API_TOKEN: "",
  LEGACY_WORDPRESS_URL: "",
  STORE_API_PRIVATE: "",
})

export async function storefrontPhase(R) {
  const step = R.section("3b. Storefront :8150 nad Rustem bez Medusy (Playwright)")
  const res = (R.data.alone.storefront = { steps: [], blocked: {}, backendErrors: [], emails: 0 })
  const db = await pg(dbUrl(SF_BACKEND === "medusa" ? DB.medusa : DB.alone))
  const pk = (await db.query(`select token from api_key where type = 'publishable' and title = 'Webshop' and revoked_at is null limit 1`)).rows[0].token
  await db.end()
  // Rust posílá e-maily a obnovu obchodu skutečnému storefrontu (ne mocku).
  await freePort(PORTS.alone)
  const rust = SF_BACKEND === "medusa"
    ? await startMedusa("sf-medusa", SIDE, DB.medusa, PORTS.alone)
    : await startRust("sf-rust", SIDE, DB.alone, PORTS.alone, { STOREFRONT_INTERNAL_URL: SF, ENGINE_PROXY_LOG: path.join(outDir, "proxy-storefront.jsonl") })
  const dirtyBefore = gitDirty()
  let sf = null
  try {
    fs.rmSync(path.join(outDir, "outbox"), { recursive: true, force: true })
    const env = sfEnv(pk)
    let mode = "start"
    if (!process.argv.includes("--reuse-storefront-build") || !fs.existsSync(path.join(storefront, DIST, "BUILD_ID"))) {
      const t0 = Date.now()
      const b = await run("sf-build", process.execPath, ["scripts/run-next-with-storefront-env.js", "build"], { cwd: storefront, env, timeout: 30 * 60_000 })
      const why = b.code === 0 ? "" : (b.log.match(/Failed to compile\.[\s\S]*?(?=Import trace|$)/)?.[0] ?? b.log.slice(-600)).replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").slice(0, 400)
      step("next build (vlastní NEXT_DIST_DIR)", b.code === 0, `${Math.round((Date.now() - t0) / 1000)} s${why ? ` — ${why}` : ""}`)
      if (b.code !== 0) {
        res.buildLog = b.log.replace(/\x1b\[[0-9;]*m/g, "").slice(-3000)
        // Bez produkčního buildu aspoň vývojový server (stejný kód, překládá se za běhu).
        mode = "dev"
      }
    }
    await freePort(PORTS.storefront)
    sf = mode === "start"
      ? start("sf-start", process.execPath, ["scripts/run-next-with-storefront-env.js", "start", "-p", String(PORTS.storefront)], { cwd: storefront, env })
      : start("sf-dev", process.execPath, ["scripts/run-next-with-storefront-env.js", "dev", "-p", String(PORTS.storefront)], { cwd: storefront, env: { ...env, NODE_ENV: "development", NEXT_DIST_DIR: `${DIST}-dev` } })
    res.mode = mode
    await waitHttp(`${SF}/cz`, { proc: sf, name: "storefront", timeout: 600_000 })
    step(`storefront běží (${mode === "start" ? "next start" : "next dev — build selhal"})`, mode === "start")
    await drive(res, step, pk, mode)
  } catch (e) {
    step("storefront", false, String(e?.message ?? e).slice(0, 300))
  } finally {
    await stop(sf)
    await stop(rust)
    // tsconfig.json a scss, které build přepsal
    const after = gitDirty()
    const touched = [...after].filter((f) => !dirtyBefore.has(f))
    if (touched.length) execFileSync("git", ["checkout", "--", ...touched], { cwd: repo })
    if (touched.length) console.log(`   vráceno po buildu: ${touched.join(", ")}`)
  }
  const outbox = path.join(outDir, "outbox")
  res.emails = fs.existsSync(outbox) ? fs.readdirSync(outbox, { recursive: true }).filter((f) => /\.(json|html|eml)$/.test(f)).length : 0
  // Medusa posílá e-maily na mock (ne storefrontu) — outbox tu je prázdný, krok jen informuje.
  step(`e-maily z Rustu přes storefront (EMAIL_DRY_RUN=1): ${res.emails} v outboxu`, SF_BACKEND === "medusa" ? null : res.emails > 0, outbox)
  const blocked = Object.entries(res.blocked)
  step(`zablokovaná volání prohlížeče ven: ${blocked.length} hostů`, null, blocked.map(([h, n]) => `${h} ×${n}`).join(", "))
  return [storefrontDetails(res)]
}

/** Průchod obchodem v Playwrightu. */
async function drive(res, step, pk, mode = "start") {
  const pwDir = [path.join(storefront, "node_modules/playwright"), "C:/Users/ADMIN/Documents/GitHub/ValeEcom-v2/storefront/node_modules/playwright"].find((p) => fs.existsSync(p))
  const { chromium } = createRequire(path.join(pwDir, "package.json"))(pwDir)
  const browser = await chromium.launch({ headless: true })
  // vysoké okno — tlačítka pokladny bez posouvání (viz jsClick)
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 2400 }, locale: "cs-CZ" })
  await ctx.route("**/*", (route) => {
    const u = new URL(route.request().url())
    if (["localhost", "127.0.0.1"].includes(u.hostname)) return route.continue()
    res.blocked[u.hostname] = (res.blocked[u.hostname] ?? 0) + 1
    return route.abort()
  })
  if (SF_INIT) {
    await ctx.addInitScript({ path: path.resolve(SF_INIT) })
    const consoleLog = path.join(outDir, "logs", "sf-console.log")
    fs.writeFileSync(consoleLog, "")
    ctx.on("console", (m) => fs.appendFileSync(consoleLog, `[${new Date().toISOString().slice(11, 23)}] ${m.type()} ${m.text()}\n`))
  }
  const page = await ctx.newPage()
  // vývojový server překládá stránku při prvním otevření — dá se mu víc času
  page.setDefaultTimeout(mode === "dev" ? 180_000 : 30_000)
  page.setDefaultNavigationTimeout(mode === "dev" ? 240_000 : 60_000)
  // Kam chtěl jít router obchodu (`router.push` → GET s hlavičkou `rsc`, bez předběžného načtení)
  // a kam přesměrovat serverová akce (`redirect()` v akci → hlavička x-action-redirect). Když
  // React přechod nedokončí (viz `checkout` níž), načte se tatáž adresa přímo.
  const nav = { push: null, redirect: null }
  page.on("request", (q) => {
    const h = q.headers()
    if (q.method() !== "GET" || !h["rsc"] || h["next-router-prefetch"]) return
    const u = new URL(q.url())
    u.searchParams.delete("_rsc")
    nav.push = u.toString()
  })
  // Chyby backendu, které vidí prohlížeč (volání Rustu z klienta).
  page.on("response", (r) => {
    const u = new URL(r.url())
    if (u.port === String(PORTS.alone) && r.status() >= 400 && r.status() !== 401) res.backendErrors.push(`${r.request().method()} ${u.pathname} → ${r.status()}`)
    const redirect = r.headers()["x-action-redirect"]
    if (r.request().headers()["next-action"] && redirect) nav.redirect = new URL(redirect.split(";")[0], SF).toString()
  })
  const shots = path.join(outDir, "shots")
  fs.mkdirSync(shots, { recursive: true })
  const ok = async (name, fn) => {
    const t0 = Date.now()
    try {
      const note = await fn()
      res.steps.push({ name, ok: true, note: note ?? "" })
      step(name, true, `${note ?? ""} (${Math.round((Date.now() - t0) / 100) / 10} s)`)
      return true
    } catch (e) {
      const file = path.join(shots, `${res.steps.length}.png`)
      await page.screenshot({ path: file, fullPage: false }).catch(() => {})
      res.steps.push({ name, ok: false, note: String(e?.message ?? e).split("\n")[0].slice(0, 300), shot: file, url: page.url() })
      step(name, false, `${String(e?.message ?? e).split("\n")[0].slice(0, 200)} — ${page.url()}`)
      return false
    }
  }
  const settle = () => page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {})

  try {
    await ok("domovská stránka", async () => {
      const r = await page.goto(`${SF}/cz`, { waitUntil: "domcontentloaded" })
      if (!r || r.status() >= 400) throw new Error(`HTTP ${r?.status()}`)
      // lišta cookies (nezbytné stačí) — jinak překrývá tlačítka dole
      await page.getByRole("button", { name: /Odmítnout vše/ }).first().click({ timeout: 10_000 }).catch(() => {})
      await settle()
      return await page.title()
    })
    await ok("kategorie", async () => {
      const href = await page.$$eval("a[href*='/categories/']", (as) => as.map((a) => a.getAttribute("href")).find(Boolean))
      const r = await page.goto(new URL(href ?? "/cz/categories/vyrobky", SF).toString(), { waitUntil: "domcontentloaded" })
      if (!r || r.status() >= 400) throw new Error(`HTTP ${r?.status()} ${href}`)
      await settle()
      const n = await page.locator("a[href*='/products/']").count()
      if (!n) throw new Error("v kategorii nejsou žádné výrobky")
      return `${href} — ${n} odkazů na výrobky`
    })
    const buy = async (handle) => {
      const r = await page.goto(`${SF}/cz/products/${handle}`, { waitUntil: "domcontentloaded" })
      if (!r || r.status() >= 400) throw new Error(`HTTP ${r?.status()}`)
      await settle()
      const btn = page.locator("[data-testid=add-product-button]").first()
      await btn.waitFor({ state: "visible" })
      // Přidání jde serverovou akcí Next (POST na stránku s hlavičkou next-action), backend volá server.
      const added = page.waitForResponse((x) => x.request().method() === "POST" && (Boolean(x.request().headers()["next-action"]) || /\/store\/carts\/[^/]+\/line-items/.test(x.url())), { timeout: 120_000 })
      await btn.click()
      const x = await added
      if (x.status() >= 400) throw new Error(`přidání do košíku: ${x.status()}`)
      await settle()
      return `přidáno (${x.status()})`
    }
    await ok("výrobek → do košíku", () => buy("ukazka-miska-zahrada"))
    await ok("košík", async () => {
      await page.goto(`${SF}/cz/cart`, { waitUntil: "domcontentloaded" })
      await settle()
      const body = await page.locator("main").innerText()
      if (!/Miska/i.test(body)) throw new Error("v košíku není Miska")
      return "Miska v košíku"
    })
    // Pokladna má kroky Adresa → Doručení → Poznámka → Platba → Přehled (`?step=`); projde je
    // podle toho, na kterém kroku stránka právě je.
    // Klik přes DOM (`el.click()`): obchod má plynulé posouvání (Lenis) a Playwright pak prvek
    // pod okrajem okna nedokáže doposunout — klik myší skončí mimo (stejně nad Medusou i Rustem).
    const jsClick = async (loc) => {
      await loc.waitFor({ state: "attached" })
      await loc.evaluate((e) => e.click())
    }
    // Zaseknutý přechod Reactu (změřeno 6. 12. 2026, NAPROSTO STEJNĚ nad Medusou i nad Rustem —
    // tentýž build obchodu, `tools/full-test` s Medusou na místě Rustu): po serverové akci
    // (uložení dopravy) nebo po `router.push` (Pokračovat) přijde odpověď RSC od Nextu celá
    // a včas, ale React přechod nikdy nedokončí — dráha přechodu zůstane v kořeni `suspended`
    // bez `pinged`, přestože všechny thenables, na které render čekal, jsou splněné; další
    // přechody se na stavu routeru zaplétají s ní, takže od té chvíle stojí každé kliknutí
    // (Next 15.5.21 + React 19.2.0-canary-0bdb9206-20250818). Backend v tom roli nemá: požadavky
    // na něj doběhnou a odpovědi jsou správné. Stav pokladny je v košíku na serveru a v adrese,
    // proto průchod: (1) obnoví stránku (F5) a krok zopakuje, (2) když stojí i tak, načte přímo
    // adresu, o kterou si router obchodu právě řekl (`nav.push`), resp. kam přesměrovala
    // serverová akce (`nav.redirect`). Kolikrát to bylo třeba, jde do poznámky kroku.
    // Příčina nalezena 7. 12. 2026: React v Next 15.5 ztratí ping, když se přechod pozastaví
    // uvnitř už viditelné hranice Suspense (`checkout/loading.tsx`) na kusu RSC, který se
    // vyřeší synchronně při `.then()`. Pokladna proto `loading.tsx` nemá (viz checkout/page.tsx);
    // záchrana zůstává jen jako pojistka, `--no-recovery` ji vypne a zaseknutí je pak chyba.
    const rescue = { reloads: 0, direct: 0 }
    const rescueNote = () => (rescue.reloads || rescue.direct ? ` (zaseknutý přechod Reactu: obnovení ${rescue.reloads}×, přímé načtení ${rescue.direct}×)` : "")
    const fresh = async () => {
      rescue.reloads++
      await page.reload({ waitUntil: "domcontentloaded" })
      await settle()
    }
    const direct = async (url) => {
      rescue.direct++
      await page.goto(url, { waitUntil: "domcontentloaded" })
      await settle()
    }
    const checkout = async (label, email, deliveryRe, payment) => {
      await page.goto(`${SF}/cz/checkout`, { waitUntil: "domcontentloaded" })
      await settle()
      // lišta cookies by překrývala tlačítka dole
      await page.getByRole("button", { name: /Odmítnout vše/ }).first().click({ timeout: 5000 }).catch(() => {})
      const fill = async (id, v) => {
        const f = page.locator(`[data-testid=${id}]`).first()
        if (await f.count()) await f.fill(v)
      }
      const stepOf = (u = page.url()) => new URL(u).searchParams.get("step") ?? "address"
      const done = []
      const advanced = (st, ms) => page.waitForURL((u) => stepOf(u.toString()) !== st, { timeout: ms }).then(() => true, () => false)
      // Adresa, o kterou si router po kliknutí řekl (jen pokladna, jiný krok než teď).
      const wanted = (st) => {
        for (const u of [nav.redirect, nav.push]) if (u && new URL(u).pathname.endsWith("/checkout") && stepOf(u) !== st) return u
        return null
      }
      for (let i = 0; i < 10; i++) {
        const st = stepOf()
        done.push(st)
        if (st === "review") break
        if (!["address", "delivery", "note", "payment"].includes(st)) throw new Error(`neznámý krok pokladny ${st}`)
        for (let attempt = 0; attempt < (NO_RECOVERY ? 1 : 4) && stepOf() === st; attempt++) {
          if (attempt > 0) await fresh()
          nav.push = nav.redirect = null
          if (st === "address") {
            await fill("shipping-email-input", email)
            await fill("shipping-first-name-input", "Jana")
            await fill("shipping-last-name-input", "Nováková")
            await fill("shipping-address-input", "Na Příkopě 1")
            await fill("shipping-city-input", "Praha")
            await fill("shipping-postal-code-input", "11000")
            await fill("shipping-phone-input", "+420777000111")
            await jsClick(page.locator("[data-testid=submit-address-button]").first())
          } else if (st === "delivery") {
            // Výběr klávesnicí (mezerník na radiu headless-ui): klik myší v Playwrightu radio jen
            // zaostří a volba se neuloží (stejně nad Medusou i Rustem — vada průchodu, ne backendu).
            // Po obnovení stránky je volba už z košíku zaškrtnutá a mezerník nic nemění.
            const opt = page.locator("[data-testid=delivery-option-radio]").filter({ hasText: deliveryRe }).first()
            if ((await opt.getAttribute("aria-checked")) !== "true") {
              await opt.focus()
              await page.keyboard.press("Space")
              await page.waitForFunction((el) => el?.getAttribute("aria-checked") === "true", await opt.elementHandle(), { timeout: 60_000 })
            }
            // „Pokračovat“ se odemkne, až košík ze serveru dopravu nese (= uložení prošlo).
            const submit = page.locator("[data-testid=submit-delivery-option-button]").first()
            const enabled = await page.waitForFunction((el) => el && !el.disabled, await submit.elementHandle(), { timeout: 20_000 }).then(() => true, () => false)
            if (!enabled) continue
            await jsClick(submit)
          } else if (st === "note") {
            await jsClick(page.locator("[data-testid=checkout-note-continue]").first())
          } else if (st === "payment") {
            if (!(await page.locator("[data-testid=zero-charge-payment]").count())) {
              if (payment === "comgate") {
                // Dlaždice skupiny ComGate (banka/karta…), v rozbalené skupině první metoda, pak
                // „Pokračovat ke shrnutí“ (volba se jen přenese do Přehledu, platí se až tam).
                await jsClick(page.locator("button[data-group]:not([data-group=extra])").first())
                const confirm = page.locator("[data-testid=confirm-comgate-payment-button]").first()
                if (!(await confirm.isVisible().catch(() => false))) {
                  const method = page.locator("button[data-active]:not([data-group])").first()
                  await method.waitFor({ state: "attached", timeout: 10_000 }).catch(() => {})
                  if (await method.count()) await jsClick(method)
                }
                await jsClick(confirm)
              } else {
                // Doplňková dlaždice (platba při vyzvednutí…) — uloží platební relaci serverovou akcí.
                // Druhý klik na zvolenou dlaždici volbu ruší — po obnovení stránky už může být zvolená.
                const tile = page.locator("button[data-group=extra]").filter({ hasText: payment }).first()
                if ((await tile.getAttribute("aria-pressed")) !== "true") await jsClick(tile)
                const submit = page.locator("[data-testid=submit-payment-button]").first()
                await submit.waitFor({ state: "attached", timeout: 20_000 })
                const enabled = await page.waitForFunction((el) => el && !el.disabled, await submit.elementHandle(), { timeout: 20_000 }).then(() => true, () => false)
                if (!enabled) continue
                await jsClick(submit)
              }
            } else await jsClick(page.locator("[data-testid=submit-payment-button]").first())
          }
          if (await advanced(st, st === "payment" ? 40_000 : 20_000)) break
          const url = wanted(st)
          if (url && attempt > 0) await direct(url)
        }
        await settle()
        if (stepOf() === st) {
          const errs = (await page.locator("[data-testid$=error-message]").allInnerTexts().catch(() => [])).map((t) => t.trim()).filter(Boolean)
          throw new Error(`pokladna nepostoupila z kroku „${st}“${errs.length ? ` — ${errs.join(" · ")}` : ""}${rescueNote()}`)
        }
      }
      if (stepOf() !== "review") throw new Error(`pokladna nedošla na přehled (${done.join(" → ")})`)
      const terms = page.locator("[data-testid=terms-checkbox]").first()
      if (await terms.count()) await terms.check({ force: true }).catch(() => terms.click({ force: true }))
      return `${label}: ${done.join(" → ")}${rescueNote()}`
    }
    const confirmed = /\/order\/[^/]+\/confirmed|\/cart\/[^/]+\/confirmed/
    for (let round = 1; round <= ROUNDS; round++) {
    const R = ROUNDS > 1 ? `[${round}/${ROUNDS}] ` : ""
    if (round > 1) await ok(`${R}výrobek → do košíku`, () => buy("ukazka-miska-zahrada"))
    let pickupOk = await ok(`${R}pokladna: adresa, osobní odběr, platba při vyzvednutí`, () => checkout("osobní odběr", "full-sf-odber@obchod.test", /Osobní odběr/i, /při (vyzvednutí|převzetí)|na místě|v provozovně/i))
    if (pickupOk) {
      await ok(`${R}objednat → potvrzení`, async () => {
        Object.assign(rescue, { reloads: 0, direct: 0 })
        nav.push = nav.redirect = null
        await jsClick(page.locator("[data-testid=submit-order-button]").first())
        // Objednávka vznikne serverovou akcí s `redirect()` na potvrzení; když React přechod
        // nedokončí, načte se adresa z přesměrování přímo (objednávka už existuje).
        let there = await page.waitForURL(confirmed, { timeout: 60_000 }).then(() => true, () => false)
        if (!there && !NO_RECOVERY && nav.redirect && confirmed.test(nav.redirect)) {
          await direct(nav.redirect)
          there = confirmed.test(page.url())
        }
        if (!there) throw new Error(`po odeslání nejsme na potvrzení (${page.url()})`)
        await settle()
        return `${new URL(page.url()).pathname}${rescueNote()}`
      })
    }
    // ComGate: brána je zablokovaná, zaplacení oznámí mock (stav PAID + oznámení Rustu).
    await ok(`${R}výrobek ve slevě → do košíku`, () => buy("full-hrnek-ve-sleve"))
    const comgateOk = await ok(`${R}pokladna: Česká pošta, ComGate`, () => {
      Object.assign(rescue, { reloads: 0, direct: 0 })
      return checkout("ComGate", "full-sf-karta@obchod.test", /Česká pošta.*adresu|na adresu/i, "comgate")
    })
    if (comgateOk) {
      await ok(`${R}zaplatit (mock ComGate) → potvrzení`, async () => {
        const since = Date.now()
        await jsClick(page.locator("[data-testid=submit-order-button]").first())
        // založení platby u mocku
        let tx = null
        for (let i = 0; i < 60 && !tx; i++) {
          await sleep(500)
          const c = calls.find((x) => x.side === SIDE && x.at >= since && x.method === "POST" && x.path.endsWith("/v2.0/payment.json"))
          if (c) tx = c
        }
        if (!tx) throw new Error("ComGate platba se u mocku nezaložila")
        const created = JSON.parse(tx.body || "{}")
        const trans = await findTrans(created.refId)
        setComgate(trans, { status: "PAID" })
        const hook = await fetch(`${BACKEND}/hooks/payment/pp_comgate_comgate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transId: trans, status: "PAID" }) })
        await sleep(2000)
        // návrat z brány (adresa z požadavku na mock)
        const back = created.url_paid ?? created.url ?? created.returnUrl
        if (back) await page.goto(back.replace(/^https?:\/\/[^/]+/, SF), { waitUntil: "domcontentloaded" }).catch(() => {})
        await page.waitForURL(/confirmed/, { timeout: 180_000 }).catch(() => {})
        await settle()
        if (!/confirmed/.test(page.url())) throw new Error(`po zaplacení nejsme na potvrzení (oznámení ${hook.status})`)
        return new URL(page.url()).pathname
      })
    }
    }
    await ok("účet: registrace", async () => {
      await page.goto(`${SF}/cz/account`, { waitUntil: "domcontentloaded" })
      await settle()
      await page.locator("[data-testid=login-page] [data-testid=register-button]").first().click()
      const reg = page.locator("[data-testid=register-page]").first()
      await reg.waitFor({ state: "visible" })
      for (const [id, v] of [["first-name-input", "Jana"], ["last-name-input", "Nováková"], ["phone-input", "777000111"]]) {
        const f = reg.locator(`[data-testid=${id}]`).first()
        if (await f.count()) await f.fill(v, { timeout: 5000 }).catch(() => {})
      }
      await reg.locator("[data-testid=email-input]").first().fill("full-sf-odber@obchod.test")
      await reg.locator("[data-testid=password-input]").first().fill("Heslo-123456")
      for (const cb of await reg.locator("input[type=checkbox]").all()) await cb.check({ force: true }).catch(() => {})
      await reg.locator("[data-testid=register-button]").first().click()
      await page.locator("[data-testid=register-page]").waitFor({ state: "detached", timeout: 30_000 })
      await settle()
      const err = await page.locator("[data-testid=register-error]").innerText().catch(() => "")
      if (err.trim()) throw new Error(`registrace: ${err.trim()}`)
      return new URL(page.url()).pathname
    })
    await ok("účet: objednávky", async () => {
      await page.goto(`${SF}/cz/account/orders`, { waitUntil: "domcontentloaded" })
      await settle()
      if (await page.locator("[data-testid=login-page]").count()) throw new Error("nepřihlášeno — místo objednávek přihlašovací formulář")
      // objednávky z pokladny výše (osobní odběr, ComGate) mají v účtu být, když jsou na stejný e-mail
      const links = await page.locator("a[href*=\"/account/orders/details/\"]").count()
      return `${links} objednávek v účtu`
    })
  } finally {
    await browser.close()
  }
}

// transId podle refId (číslo/ID košíku z požadavku na založení platby)
const findTrans = async (refId) => {
  const { comgate } = await import("../checkout-stack.mjs")
  const all = [...comgate.values()].filter((t) => !refId || t.refId === refId)
  return all[all.length - 1]?.transId
}

const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
const storefrontDetails = (r) => {
  const L = ["## Storefront nad Rustem — podrobně", ""]
  if (r.buildLog) L.push("**Produkční build selhal** (běželo se na `next dev`):", "", "```", r.buildLog.split(/\r?\n/).filter((l) => l.trim()).slice(-30).join("\n"), "```", "")
  L.push("Pozn.: zaseknutá pokladna (přechod Reactu po serverové akci nebo `router.push` nedoběhl, stejně nad Medusou i Rustem) byla vada obchodu: React 19.2 canary v Next 15.5 ztratí ping uvnitř viditelné hranice Suspense z `checkout/loading.tsx`; pokladna ho od 7. 12. 2026 nemá. Záchrana průchodu (F5, přímé načtení) zůstává jako pojistka — počty u kroků pokladny, `--no-recovery` ji vypne. Pokladnu přes API pokrývá příběh (2, 3a).", "")
  L.push("| | Krok | Poznámka |", "|---|---|---|")
  for (const s of r.steps) L.push(`| ${s.ok ? "✓" : "✗"} | ${esc(s.name)} | ${esc(s.note)}${s.url ? ` (${esc(s.url)})` : ""} |`)
  if (r.backendErrors.length) {
    const by = {}
    for (const e of r.backendErrors) by[e] = (by[e] ?? 0) + 1
    L.push("", "Chybové odpovědi Rustu viděné prohlížečem:", "", ...Object.entries(by).map(([e, n]) => `- \`${e}\` ×${n}`))
  }
  return L.join("\n")
}
