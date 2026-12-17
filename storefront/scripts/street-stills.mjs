#!/usr/bin/env node
// Obrázky pouliční scény pro slabší stroje (src/modules/street-scene/stills.ts).
//
//   node scripts/street-stills.mjs http://localhost:4600
//
// Potřebuje běžící web: bere z něj písma a barevné tokeny. Kreslí stejný engine
// jako na stránce, v plné kvalitě, 1600 × 900 s průhledným pozadím.
// BROWSER=<cesta k Chrome/Edge>, když Playwright nemá vlastní prohlížeč.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { build } from "esbuild"
import { chromium } from "playwright"
import sharp from "sharp"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const base = process.argv[2] || "http://localhost:4600"
const out = path.join(root, "public/fom/street")
fs.mkdirSync(out, { recursive: true })

const bundle = await build({
  stdin: {
    contents: `export { createStreetScene } from "./src/modules/street-scene/engine"
export { STILLS } from "./src/modules/street-scene/stills"`,
    resolveDir: root,
    loader: "ts",
  },
  alias: { "@": path.join(root, "src") },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "Street",
})

const browser = await chromium.launch({ executablePath: process.env.BROWSER || undefined })
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 })
await page.goto(`${base}/podpora?nopl=1&fx=high`, { waitUntil: "load" })
await page.addScriptTag({ content: bundle.outputFiles[0].text })
const names = await page.evaluate(() => Object.keys(window.Street.STILLS))

let total = 0
for (const name of names)
  for (const tone of ["light", "dark"]) {
    const data = await page.evaluate(
      async ([name, tone]) => {
        document.documentElement.dataset.theme = tone
        await Promise.all([document.fonts.load("100px Anton"), document.fonts.load("20px 'Permanent Marker'"), document.fonts.load("600 12px 'DM Sans'")])
        const cv = document.createElement("canvas")
        cv.style.cssText = "position:fixed;left:0;top:0;width:1600px;height:900px;z-index:9999"
        document.body.append(cv)
        // první kresba může předběhnout písma — platí poslední, po chvíli klidu
        let timer = 0
        let scene
        await new Promise((done) => {
          scene = window.Street.createStreetScene(cv, {
            ...window.Street.STILLS[name],
            still: true,
            life: 0,
            onDrawn: () => {
              clearTimeout(timer)
              timer = setTimeout(done, 700)
            },
          })
        })
        const url = cv.toDataURL("image/png")
        scene.destroy()
        cv.remove()
        return url.slice(url.indexOf(",") + 1)
      },
      [name, tone]
    )
    const file = path.join(out, `${name}-${tone}.webp`)
    await sharp(Buffer.from(data, "base64")).webp({ quality: 72, alphaQuality: 70, effort: 6 }).toFile(file)
    const kb = fs.statSync(file).size / 1024
    total += kb
    console.log(`${name}-${tone}.webp  ${kb.toFixed(0)} kB`)
  }
await browser.close()
console.log(`celkem ${total.toFixed(0)} kB, ${names.length * 2} obrázků`)
