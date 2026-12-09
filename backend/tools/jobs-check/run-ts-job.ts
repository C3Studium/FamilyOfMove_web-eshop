// Spustí jeden job Medusy (backend/src/jobs/<soubor>.ts) přes `medusa exec`
// nad testovací databází — srovnávací běh pro backend-rs/tools/jobs-check/check.mjs.
//
//   cd backend && npx medusa exec ../backend-rs/tools/jobs-check/run-ts-job.ts <soubor-jobu>
import path from "node:path"

export default async function runTsJob({ container, args }: { container: any; args: string[] }) {
  const soubor = args[0]
  if (!soubor) throw new Error("Chybí název souboru jobu (bez .ts)")
  // require, ne import(): na Windows ESM loader nebere cestu „c:…“.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require(path.resolve(process.cwd(), "src/jobs", `${soubor}.ts`))
  await mod.default(container)
  console.log(`[jobs-check] TS job ${soubor} doběhl`)
}
