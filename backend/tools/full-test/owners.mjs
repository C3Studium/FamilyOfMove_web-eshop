// Routy, které Rust bez Medusy neumí (404 bez handleru, 503 zápis bez Medusy, 502).
// Všechny větve přepisu jsou sloučené v main (6. 12. 2026) — každá taková routa je mezera
// v main, ne „rozpracovaná větev“. Výjimka „studio“: části, které se ZÁMĚRNĚ stěhují do
// ValeCMS Studia (rozhodnutí 6. 12.: newsletter; soubory adminu /app) — bez Medusy se čekají,
// nejsou mezera a nepočítají se do selhání.

const STUDIO = [
  /^(GET|POST|PUT|PATCH|DELETE) \/admin\/newsletter(\/|$)/,
  /^(GET|POST|PUT|PATCH|DELETE) \/store\/newsletter(\/|$)/,
  /^(GET|POST) \/hooks\/newsletter(\/|$)/,
  /^GET \/app(\/|$)/,
]

/** Přesunuto do Studia (záměrně bez Medusy i bez Rustu)? */
export const isStudio = (method, p) => {
  const key = `${method} ${String(p).split("?")[0]}`
  return STUDIO.some((re) => re.test(key))
}

/** Cesta s id nahrazenými `:id` (seskupení). */
export const routeKey = (method, p) =>
  `${method} ${p.split("?")[0].replace(/\/undefined(?=\/|$)/g, "/:id").replace(/\/[a-z]+_[0-9A-Z]{26}\b/g, "/:id").replace(/\/[0-9A-HJKMNP-TV-Z]{26}\b/g, "/:id").replace(/\/(cart|order)_[0-9A-Za-z]+/g, "/:id")}`

/** Souhrn závislostí na Meduse (sbírají ho fáze do R.data.needsMedusa); Studio zvlášť. */
export const ownersSummary = (R) => {
  const all = R.data.needsMedusa ?? []
  const group = (xs) => {
    const by = {}
    for (const x of xs) {
      const k = routeKey(x.method, x.path)
      const e = (by[k] ??= { n: 0, where: new Set() })
      e.n++
      e.where.add(x.where)
    }
    return Object.entries(by).sort()
  }
  const table = (rows) => ["| Routa | Kolikrát | Kde |", "|---|---|---|", ...rows.map(([k, e]) => `| \`${k}\` | ${e.n} | ${[...e.where].join(", ")} |`)]
  const gaps = group(all.filter((x) => !isStudio(x.method, x.path)))
  const studio = group(all.filter((x) => isStudio(x.method, x.path)))
  const lines = [gaps.length ? `## Routy, které pořád potřebují Medusu — ${gaps.length} rout` : "## Routy, které pořád potřebují Medusu", ""]
  lines.push(...(gaps.length ? table(gaps) : ["Žádné."]), "")
  if (studio.length) {
    lines.push(`## Přesunuto do Studia — ${studio.length} rout`, "", "Záměrně mimo Rust i Medusu (newsletter a soubory adminu přebírá ValeCMS Studio) — nepočítá se jako selhání.", "")
    lines.push(...table(studio), "")
  }
  return lines.join("\n")
}
