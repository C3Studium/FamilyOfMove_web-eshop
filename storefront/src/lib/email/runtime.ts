import { statSync } from "node:fs"
import path from "node:path"

/**
 * Načtení sestavené e-mailové služby pro route handlery
 * `app/api/internal/email/*` (5. 12. 2026).
 *
 * Šablony nejdou vykreslit v bundlu route handleru (serverová vrstva Reactu
 * nemá `createContext`) — proč a jak se sestavují, říká
 * `scripts/build-email.mjs`. Tady se hotový `.email-dist/email.cjs` načte
 * obyčejným Node `require` — `__non_webpack_require__` webpack přepíše na holé
 * `require` a nic nebalí (`createRequire` ani `require` s proměnnou cestou
 * nejdou: webpack je přepisuje po svém). Soubor proto běží jen v bundlu
 * Nextu, ne přímo v Node. Při vývoji se po každém
 * přestavění (jiný čas souboru) načte znovu.
 *
 * Z `./http` se sem bere jen TYP — kdyby šel import hodnoty, webpack by
 * šablony zabalil do route handleru a byli bychom zpátky u react-server.
 */
type EmailRuntime = typeof import("./http")
type Endpoint = import("./http").EmailEndpoint

declare const __non_webpack_require__: NodeRequire

export const emailBundlePath = (): string =>
  process.env.EMAIL_BUNDLE_PATH?.trim() || path.join(process.cwd(), ".email-dist", "email.cjs")

let loaded: { file: string; mtime: number; runtime: EmailRuntime } | null = null

export const loadEmailRuntime = (): EmailRuntime => {
  const file = emailBundlePath()
  const mtime = statSync(file).mtimeMs
  if (!loaded || loaded.file !== file || loaded.mtime !== mtime) {
    const nodeRequire = __non_webpack_require__
    const resolved = nodeRequire.resolve(file)
    delete nodeRequire.cache[resolved]
    loaded = { file, mtime, runtime: nodeRequire(resolved) as EmailRuntime }
  }
  return loaded.runtime
}

/** Route handler pro jednu routu — `export const POST = emailRoute("send")`. */
export const emailRoute =
  (endpoint: Endpoint) =>
  async (request: Request): Promise<Response> => {
    let runtime: EmailRuntime
    try {
      runtime = loadEmailRuntime()
    } catch (error) {
      console.error("[email] Sestavená e-mailová služba chybí nebo nejde načíst:", error)
      return new Response(
        JSON.stringify({
          type: "config_error",
          message:
            "E-mailová služba není sestavená (.email-dist/email.cjs) — `node scripts/build-email.mjs` ve storefrontu.",
        }),
        { status: 500, headers: { "content-type": "application/json; charset=utf-8" } }
      )
    }
    return runtime.handleEmailRequest(endpoint, request)
  }
