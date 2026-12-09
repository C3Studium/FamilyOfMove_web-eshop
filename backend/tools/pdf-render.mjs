// Vykreslení PDF dokladů pro srovnávací mock (`checkout-stack.mjs`) — STEJNÝ kód jako
// storefront (`storefront/src/lib/pdf/render.ts`, `POST /api/internal/pdf/render`), načtený
// přímo z TypeScriptu (Node s odstraněním typů). Storefront ve worktree nemá vlastní
// node_modules: `pdf-lib` a `@pdf-lib/fontkit` se berou z backendu (tytéž verze).
import { register } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const backend = path.resolve(here, "../../backend")
register(
  "data:text/javascript," +
    encodeURIComponent(`
import fs from "node:fs"
import { fileURLToPath } from "node:url"
const PARENT = ${JSON.stringify(pathToFileURL(path.join(backend, "package.json")).href)}
export async function resolve(spec, ctx, next) {
  if (spec === "pdf-lib" || spec.startsWith("@pdf-lib/")) return next(spec, { ...ctx, parentURL: PARENT })
  if (spec.startsWith(".") && ctx.parentURL && !/[.][cm]?[jt]s$/.test(spec)) {
    const ts = new URL(spec + ".ts", ctx.parentURL)
    if (fs.existsSync(fileURLToPath(ts))) return { url: ts.href, shortCircuit: true }
  }
  return next(spec, ctx)
}`),
)
const mod = await import(pathToFileURL(path.resolve(here, "../../storefront/src/lib/pdf/render.ts")).href)
export const renderPdf = mod.renderPdf
