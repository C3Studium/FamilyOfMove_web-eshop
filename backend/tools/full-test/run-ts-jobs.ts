// Všechny joby Medusy po řadě v JEDNOM `medusa exec` (start Medusy trvá desítky sekund —
// job po jobu by celý test natáhl o půl hodiny). Varianta `jobs-check/run-ts-job.ts` pro víc jobů.
//
//   cd backend && npx medusa exec ../backend-rs/tools/full-test/run-ts-jobs.ts <soubor> <soubor>…
//
// Každý job vypíše řádek `[full-test-job] {"file", "start", "end", "ok", "err"}` se skutečným
// časem (ne `Date` — ten může být zastavený přes JOBS_CHECK_NOW), podle kterého se k jobu
// přiřadí volání mocku.
import path from "node:path"

const realNow = () => Math.round(performance.timeOrigin + performance.now())

export default async function runTsJobs({ container, args }: { container: any; args: string[] }) {
  for (const soubor of args) {
    const start = realNow()
    let ok = true
    let err = ""
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require(path.resolve(process.cwd(), "src/jobs", `${soubor}.ts`))
      await mod.default(container)
    } catch (e: any) {
      ok = false
      err = String(e?.message ?? e).slice(0, 300)
    }
    // odložené účinky (subscribery na lokální sběrnici) ať dopadnou do okna jobu
    await new Promise((r) => setTimeout(r, 1500))
    console.log(`[full-test-job] ${JSON.stringify({ file: soubor, start, end: realNow(), ok, err })}`)
  }
}
