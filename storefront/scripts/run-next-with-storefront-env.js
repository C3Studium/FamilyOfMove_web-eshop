#!/usr/bin/env node

const fs = require("fs")
const path = require("path")
const { spawn } = require("child_process")
const { resolveBuildStamp } = require("./build-stamp")

const command = process.argv[2]
const commandArgs = process.argv.slice(3)

if (!command || !["build", "dev", "start"].includes(command)) {
  console.error("Usage: run-next-with-storefront-env.js <build|dev|start> [...args]")
  process.exit(1)
}

function loadLocalEnvironment() {
  const environment =
    process.env.NODE_ENV || (command === "dev" ? "development" : "production")
  const candidates = [
    `.env.${environment}.local`,
    ".env.local",
    `.env.${environment}`,
    ".env",
  ]

  for (const filename of candidates) {
    const filepath = path.resolve(process.cwd(), filename)

    if (!fs.existsSync(filepath)) {
      continue
    }

    for (const line of fs.readFileSync(filepath, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)

      if (!match || match[1] in process.env) {
        continue
      }

      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "")
    }
  }
}

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

async function fetchPublishableKey(backendUrl) {
  const timeout = Number(process.env.STOREFRONT_BOOTSTRAP_TIMEOUT_MS || 180000)
  const deadline = Date.now() + timeout
  const endpoint = `${backendUrl.replace(/\/$/, "")}/key-exchange`
  let lastError

  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpoint, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10000),
      })

      if (!response.ok) {
        throw new Error(`Backend returned HTTP ${response.status}`)
      }

      const data = await response.json()

      if (typeof data.publishableApiKey !== "string" || !data.publishableApiKey) {
        throw new Error("The backend did not return the Webshop publishable key")
      }

      return data.publishableApiKey
    } catch (error) {
      lastError = error
      await delay(5000)
    }
  }

  throw new Error(
    `Could not retrieve the Medusa publishable key from ${endpoint}: ${
      lastError instanceof Error ? lastError.message : "unknown error"
    }`
  )
}

/**
 * Soukromá síť Railway (30. 11. 2026).
 *
 * Obchod četl katalog z backendu přes veřejnou adresu, takže každá odpověď
 * šla ven do internetu a zpátky — a odchozí data backendu se platí. Uvnitř
 * projektu je síť zdarma. `MEDUSA_INTERNAL_URL` (jedna nebo víc adres
 * oddělených čárkou) se proto při startu vyzkouší, a když odpoví, čte z ní
 * celý server. Prohlížeč dál dostává veřejnou `NEXT_PUBLIC_MEDUSA_BACKEND_URL`.
 *
 * Jen pro `start`: při sestavení soukromá síť není. Když vnitřní adresa
 * neodpoví (backend se zrovna nasazuje, síť ještě nenaběhla), zůstane veřejná
 * — pomalejší cesta je lepší než obchod bez katalogu.
 */
async function pickInternalBackend(environment) {
  const candidates = (environment.MEDUSA_INTERNAL_URL || "")
    .split(",")
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean)

  if (!candidates.length) return

  for (let attempt = 1; attempt <= 40; attempt += 1) {
    for (const base of candidates) {
      try {
        const response = await fetch(`${base}/health`, {
          signal: AbortSignal.timeout(2000),
        })
        if (response.ok) {
          environment.MEDUSA_BACKEND_URL = base
          console.log(`Backend po soukromé síti: ${base}`)
          return
        }
      } catch {
        /* zkusí se další adresa nebo další kolo */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }

  console.warn(
    "Backend po soukromé síti neodpověděl, zůstává veřejná adresa (MEDUSA_INTERNAL_URL)."
  )
}

async function main() {
  loadLocalEnvironment()

  const childEnvironment = { ...process.env }

  if (command === "start") {
    await pickInternalBackend(childEnvironment)
  }

  /*
   * Otisk verze do klientského balíku. `NEXT_PUBLIC_*` Next zapéká při
   * sestavení, takže `start` už nemá co nastavovat — hodnota v běžícím
   * serveru pochází z buildu a musí tak zůstat, jinak by každý restart
   * serveru vypadal jako nová verze a vyresetoval by session všem.
   */
  if (command !== "start") {
    childEnvironment.NEXT_PUBLIC_BUILD_STAMP = resolveBuildStamp(command)
    console.log(`Otisk verze: ${childEnvironment.NEXT_PUBLIC_BUILD_STAMP}`)
  }

  if (!childEnvironment.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY) {
    const backendUrl =
      childEnvironment.MEDUSA_BACKEND_URL ||
      childEnvironment.NEXT_PUBLIC_MEDUSA_BACKEND_URL

    if (!backendUrl) {
      throw new Error(
        "Set MEDUSA_BACKEND_URL or NEXT_PUBLIC_MEDUSA_BACKEND_URL so the storefront can retrieve its publishable key"
      )
    }

    console.log("Retrieving the Medusa publishable key from the configured backend...")
    childEnvironment.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY =
      await fetchPublishableKey(backendUrl)
    console.log("Medusa publishable key retrieved successfully.")
  }

  /*
   * E-mailová služba (5. 12. 2026) se sestavuje mimo Next do
   * `.email-dist/email.cjs` — proč, říká `scripts/build-email.mjs`. Tady,
   * ať ji dostane každá cesta ke spuštění (pnpm dev/build, build do vlastní
   * složky pro iPhone…): `build` ji sestaví, `dev` ji navíc hlídá, `start`
   * ji sestaví jen tehdy, když chybí (esbuild by jinak zbytečně držel paměť).
   */
  const { buildEmail, EMAIL_BUNDLE } = await import("./build-email.mjs")
  if (command === "dev") {
    await buildEmail({ watch: true })
    console.log("[email] .email-dist/email.cjs sestaven, hlídám změny v src/lib/email")
  } else if (command === "build" || !fs.existsSync(EMAIL_BUNDLE)) {
    await buildEmail()
    console.log("[email] .email-dist/email.cjs sestaven")
  }

  const nextBinary = require.resolve("next/dist/bin/next")

  /*
   * `start` běží přímo v tomhle procesu (30. 11. 2026): obal vedle serveru
   * držel 54 MB paměti a npm nad ním dalších ~50 MB, a paměť je na Railway
   * 77 % účtu. Build a vývoj dál pouští potomka — tam to nevadí.
   */
  if (command === "start") {
    Object.assign(process.env, childEnvironment)
    process.argv = [process.argv[0], nextBinary, command, ...commandArgs]
    require(nextBinary)
    return
  }
  const child = spawn(process.execPath, [nextBinary, command, ...commandArgs], {
    env: childEnvironment,
    stdio: "inherit",
  })

  child.on("error", (error) => {
    console.error(error)
    process.exit(1)
  })

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }

    process.exit(code ?? 1)
  })
}

main().catch((error) => {
  console.error(`Storefront bootstrap failed: ${error.message}`)
  process.exit(1)
})
