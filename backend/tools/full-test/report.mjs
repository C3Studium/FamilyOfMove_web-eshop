// Záznam průběhu celého testu → `backend-rs/docs/full-test-report.md` (+ JSON vedle v target).
import fs from "node:fs"
import path from "node:path"
import { outDir, rsRoot } from "./config.mjs"

export const createReport = () => {
  const sections = []
  const R = {
    sections,
    data: {},
    started: new Date(),
    section(title) {
      const s = { title, steps: [], notes: [] }
      sections.push(s)
      console.log(`\n■ ${title}`)
      const step = (name, ok, note = "") => {
        s.steps.push({ name, ok, note })
        console.log(`  ${ok === null ? "·" : ok ? "✓" : "✗"} ${name}${note ? `  — ${note}` : ""}`)
      }
      step.note = (text) => s.notes.push(text)
      return step
    },
  }
  return R
}

const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ")

export const writeReport = (R, extra = []) => {
  const lines = []
  lines.push("# Celý test 1:1 — Rust proti Meduse", "")
  lines.push(`Běh: ${R.started.toISOString().slice(0, 16).replace("T", " ")} UTC · ${Math.round((Date.now() - R.started) / 60000)} min · \`node backend-rs/tools/full-test/run.mjs\``, "")
  lines.push("Vygenerováno skriptem — needitovat ručně (přepíše se dalším během).", "")
  lines.push(...headline(R), "")
  for (const s of R.sections) {
    lines.push(`## ${s.title}`, "")
    if (s.steps.length) {
      lines.push("| | Krok | Poznámka |", "|---|---|---|")
      for (const st of s.steps) lines.push(`| ${st.ok === null ? "·" : st.ok ? "✓" : "✗"} | ${esc(st.name)} | ${esc(st.note)} |`)
      lines.push("")
    }
    for (const n of s.notes) lines.push(n, "")
  }
  for (const block of extra) lines.push(block, "")
  const file = path.join(rsRoot, "docs", "full-test-report.md")
  fs.writeFileSync(file, lines.join("\n"))
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify({ sections: R.sections, data: R.data }, null, 1))
  return file
}

/** Souhrn nahoře: čísla jednotlivých fází. */
const headline = (R) => {
  const L = ["## Souhrn", ""]
  const sd = R.data.schemaDiff
  if (sd) L.push(`- **Schéma:** backend-rs migrate vs. medusa db:migrate — ${sd.length ? `${sd.length} rozdílů` : "shodné"}`)
  const c = R.data.compare
  if (c) {
    const n = (k) => c.steps.filter((s) => s.kind === k).length
    const jn = (k) => c.jobs.filter((s) => s.kind === k).length
    L.push(`- **Srovnání (A Medusa / B Rust bez Medusy):** kroky příběhu ${n("same")}/${c.steps.length} shodně; ${n("mismatch")} rozdílů, ${n("needs-medusa")} chybí Medusa, ${n("deliberate")} záměrných odchylek, ${n("studio")} přesunuto do Studia`)
    L.push(`- **Joby:** ${jn("same")}/${c.jobs.length} shodně; ${jn("mismatch")} rozdílů, ${jn("needs-medusa")} jen v Meduse, ${jn("studio")} přesunuto do Studia`)
    for (const cp of c.checkpoints) L.push(`  - DB „${cp.label}“: ${cp.same}/${cp.tables} tabulek shodně${cp.differ.length ? ` (rozdíl: ${cp.differ.map((d) => d.t + (d.deliberate ? " ≈" : "")).join(", ")})` : ""}; mock ${cp.mock.onlyA.length + cp.mock.onlyB.length ? `${cp.mock.onlyA.length} jen A / ${cp.mock.onlyB.length} jen B` : "shodně"}`)
    if (c.race) L.push(`  - ${c.race} řádků rozdílu = známá chyba Medusy (ztracený zápis metadat, README › Pokladna), nepočítá se`)
  }
  const a = R.data.alone
  if (a?.steps?.length) {
    const n = (k) => a.steps.filter((s) => s.kind === k).length
    L.push(`- **Rust sám — příběh:** ${n("ok")}/${a.steps.length} požadavků prošlo; ${n("needs-medusa")} „Medusa chybí“, ${n("error")} jiná chyba, ${n("studio")} přesunuto do Studia → ${n("needs-medusa") ? "příběh bez Medusy NEdokončen" : "příběh dokončen bez Medusy"}`)
    const jn = (k) => a.jobs.filter((s) => s.kind === k).length
    L.push(`- **Rust sám — joby:** ${jn("ok")}/${a.jobs.length} doběhly, ${jn("needs-medusa")} jen v Meduse, ${jn("error")} chyba`)
  }
  if (a?.storefront) {
    const s = a.storefront.steps
    L.push(`- **Storefront nad Rustem:** ${s.filter((x) => x.ok).length}/${s.length} kroků prošlo; e-mailů v outboxu ${a.storefront.emails}`)
  }
  if (a?.crawl) L.push(`- **Admin bez Medusy:** ${a.crawl.pages} stránek, ${a.crawl.calls} volání; selže ${Object.values(a.crawl.failed).reduce((s, n) => s + n, 0)} požadavků na ${Object.keys(a.crawl.failed).length} routách; přesunuto do Studia ${Object.keys(a.crawl.studio ?? {}).length} rout`)
  return L
}
