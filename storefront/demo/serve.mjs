#!/usr/bin/env node
// Předváděcí server: storefront BEZ backendu a bez Studia.
//
//   pnpm demo            → sestaví (pokud je třeba) a spustí produkční web
//   pnpm demo -- --dev   → vývojový režim (rychlé změny, pomalejší první načtení)
//   pnpm demo -- --build → vynutí nové sestavení
//
// Proměnné: DEMO_PORT (výchozí 4600), DEMO_BACKEND_PORT (9100), DEMO_HOST
// (výchozí 0.0.0.0 — web je vidět i v místní síti).
//
// Uvnitř běží demo/mock-backend.mjs (náhrada Medusy s katalogem z prototypu,
// košík a objednávky v paměti) a Next proti němu. Sestavení jde do vlastní
// složky `.next-demo`, takže nepřepíše běžící `next dev`; tsconfig.json, který
// Next při sestavení upraví, se vrátí do původní podoby.

import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { startMockBackend } from "./mock-backend.mjs"

// Písmeno disku velké: s `c:…` jako cwd načte webpack Next dvakrát (`c:` i
// `C:`) a klientské komponenty pak nenajdou kontext routeru („invariant
// expected app router to be mounted").
const root = path
  .resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  .replace(/^[a-z]:/, (drive) => drive.toUpperCase())
const args = new Set(process.argv.slice(2))
const dev = args.has("--dev")
const forceBuild = args.has("--build")

const port = Number(process.env.DEMO_PORT || 4600)
const backendPort = Number(process.env.DEMO_BACKEND_PORT || 9100)
const host = process.env.DEMO_HOST || "0.0.0.0"
const distDir = dev ? ".next-demo-dev" : ".next-demo"

const env = {
  ...process.env,
  MEDUSA_BACKEND_URL: `http://127.0.0.1:${backendPort}`,
  NEXT_PUBLIC_MEDUSA_BACKEND_URL: `http://127.0.0.1:${backendPort}`,
  NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY: "pk_demo",
  NEXT_PUBLIC_DEFAULT_REGION: "cz",
  NEXT_PUBLIC_BASE_URL: process.env.NEXT_PUBLIC_BASE_URL || `http://localhost:${port}`,
  NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL || `http://localhost:${port}`,
  NEXT_DIST_DIR: distDir,
  NEXT_PUBLIC_DEMO: "1",
  NEXT_PUBLIC_CMS_BRAND: "Family of Move",
  // Bez Studia: prázdné CMS = texty a fotky z kódu (výchozí obsah sekcí).
  DATABASE_URL: "",
  NEXT_TELEMETRY_DISABLED: "1",
}

const run = (cmd, cmdArgs) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { cwd: root, env, stdio: "inherit", shell: process.platform === "win32" })
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${cmdArgs.join(" ")} → ${code}`))))
  })

/*
 * Next při startu s jinou distDir dopíše do tsconfig.json cesty k typům
 * (`.next-demo…/types`). Původní podoba se vrátí při každém konci procesu
 * (i po Ctrl+C); dev server ho za běhu sleduje, proto ne dřív.
 */
const tsconfigFile = path.join(root, "tsconfig.json")
const tsconfigOriginal = fs.readFileSync(tsconfigFile)
const restoreTsconfig = () => {
  try {
    if (!fs.readFileSync(tsconfigFile).equals(tsconfigOriginal)) fs.writeFileSync(tsconfigFile, tsconfigOriginal)
  } catch {}
}
process.on("exit", restoreTsconfig)

async function main() {
  const backend = await startMockBackend(backendPort)
  console.log(`[demo] ukázkový backend na http://127.0.0.1:${backendPort}`)

  const stop = () => {
    restoreTsconfig()
    backend.close()
    process.exit(0)
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)

  await run("node", ["scripts/gen-palette.mjs"])
  await run("node", ["scripts/sync-styles.js"])

  if (dev) {
    const child = spawn("node", ["scripts/run-next-with-storefront-env.js", "dev", "-p", String(port), "-H", host], {
      cwd: root,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    })
    await new Promise((resolve) => child.on("exit", resolve))
    return stop()
  }

  const built = fs.existsSync(path.join(root, distDir, "BUILD_ID"))
  if (!built || forceBuild) {
    console.log(`[demo] sestavuji web do ${distDir} …`)
    await run("node", ["scripts/run-next-with-storefront-env.js", "build"])
    restoreTsconfig()
  }

  console.log(`[demo] web: http://localhost:${port}/`)
  const child = spawn("node", ["scripts/run-next-with-storefront-env.js", "start", "-p", String(port), "-H", host], {
    cwd: root,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  })
  child.on("exit", stop)
}

main().catch((error) => {
  console.error(`[demo] ${error.message}`)
  process.exit(1)
})
