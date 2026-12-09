#!/usr/bin/env node
/**
 * Sestaví e-mailovou službu (`src/lib/email`) do `.email-dist/email.cjs`
 * (5. 12. 2026).
 *
 * ## Proč zvlášť, a ne v bundlu Nextu
 *
 * Route handlery v `app/` Next skládá pro serverovou vrstvu Reactu
 * (podmínka `react-server`): tam `React.createContext` ani `useContext`
 * nejsou, a e-mailové šablony na nich stojí (jazyk e-mailu, patička
 * s právními údaji, vlastní znění z administrace). Pages Router (`src/pages`)
 * by obyčejný React měl, ale samotná existence složky `pages` přepne typy
 * `next/navigation` na „může být null" a `next build` pak spadne na kontrole
 * typů ve třiceti místech obchodu.
 *
 * Proto se e-maily sestaví esbuildem do jednoho CommonJS souboru a route
 * handler ho načte obyčejným `require` (`src/lib/email/runtime.ts`) — balíky
 * z node_modules (react, react-dom, @react-email/*, resend) zůstávají venku
 * a Node je načte v běžné podobě.
 *
 * Spouští ho sám `scripts/run-next-with-storefront-env.js` před `build`
 * a `dev` (při vývoji hlídá změny); ručně:
 *
 *     node scripts/build-email.mjs           # jednou
 *     node scripts/build-email.mjs --watch   # hlídat změny
 */
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export const EMAIL_ENTRY = path.join(ROOT, "src", "lib", "email", "http.ts")
export const EMAIL_BUNDLE = path.join(ROOT, ".email-dist", "email.cjs")

const options = () => ({
  entryPoints: [EMAIL_ENTRY],
  outfile: EMAIL_BUNDLE,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  // Balíky z node_modules načte Node sám — jeden React pro šablony i renderer.
  packages: "external",
  // tsconfig má `jsx: preserve` (to je pro Next); tady se JSX překládá.
  jsx: "automatic",
  tsconfig: path.join(ROOT, "tsconfig.json"),
  sourcemap: "linked",
  logLevel: "warning",
})

/** Sestaví balík; s `watch` vrátí běžící hlídání (esbuild context). */
export async function buildEmail({ watch = false } = {}) {
  const esbuild = await import("esbuild")
  if (!watch) {
    await esbuild.build(options())
    return null
  }
  const context = await esbuild.context({
    ...options(),
    plugins: [
      {
        name: "email-log",
        setup(build) {
          build.onEnd((result) => {
            if (result.errors.length) {
              console.error(`[email] Sestavení e-mailů selhalo (${result.errors.length} chyb).`)
            }
          })
        },
      },
    ],
  })
  await context.rebuild()
  await context.watch()
  return context
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const watch = process.argv.includes("--watch")
  buildEmail({ watch })
    .then(() => {
      console.log(`[email] ${path.relative(ROOT, EMAIL_BUNDLE)} ${watch ? "— hlídám změny" : "sestaven"}`)
    })
    .catch((error) => {
      console.error(error)
      process.exit(1)
    })
}
