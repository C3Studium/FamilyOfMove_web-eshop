/**
 * Hlášení chyb obchodu do provozního deníku (3. 11. 2026).
 *
 * ## Proč to tu je
 *
 * Když na webu spadne stránka, dozví se to log na Railway a nikdo jiný.
 * Zákazník vidí chybovou stránku, my nevidíme nic — a tohle je ten druh
 * poruchy, o které se jinak dozvíme až tím, že někdo zavolá.
 *
 * `onRequestError` volá Next na každou nezachycenou chybu serverového
 * požadavku: stránky, serverových komponent i routních handlerů. Jedno místo
 * tedy pokryje celý web a nová stránka je hlášená ode dne, kdy vznikne.
 *
 * ## Co se neposílá
 *
 * Nic z obsahu požadavku — jen cesta, text chyby a zkrácená stopa. V tělech
 * a hlavičkách jdou osobní data a přihlašovací tokeny, a hlásič chyb je to
 * poslední místo, kde mají být.
 *
 * ## Proč to nikdy nic neshodí
 *
 * Chybová cesta je ta nejhorší možná chvíle na druhou chybu. Odeslání má
 * proto krátký časový strop, vlastní `catch` a nikdy se na ně nečeká dýl,
 * než je potřeba — když hlášení nedojde, zůstane aspoň chybová stránka
 * taková, jaká byla.
 */

type ChybovyKontext = {
  routerKind?: string
  routePath?: string
  routeType?: string
}

const adresaBackendu = (): string =>
  (
    process.env.MEDUSA_BACKEND_URL ||
    process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL ||
    ""
  ).replace(/\/+$/, "")

export async function onRequestError(
  error: unknown,
  request: { path?: string; url?: string },
  context: ChybovyKontext
): Promise<void> {
  const zaklad = adresaBackendu()
  const tajemstvi = (process.env.ADMIN_BRIDGE_SECRET ?? "").trim()

  /* Bez adresy nebo tajemství se nehlásí — doplněk provozu, ne podmínka. */
  if (!zaklad || !tajemstvi) return

  /* 9. 12. 2026: „controller[kState].transformAlgorithm is not a function" hází Node,
     když prohlížeč odejde uprostřed streamované stránky (zrušené přednačtení, robot).
     Zákazník nic nevidí — do deníku nepatří. */
  if (/transformAlgorithm is not a function/.test(String((error as Error)?.message ?? ""))) return

  try {
    const zprava = String((error as Error)?.message ?? error).slice(0, 2000)
    const stopa = String((error as Error)?.stack ?? "")
      .split("\n")
      .slice(0, 8)
      .join("\n")
      .slice(0, 4000)

    await fetch(`${zaklad}/hooks/provoz`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tajemstvi}`,
      },
      body: JSON.stringify({
        kde: context?.routeType ?? context?.routerKind ?? "web",
        cesta: request?.path ?? request?.url ?? context?.routePath ?? "",
        zprava,
        stopa,
        uroven: "error",
      }),
      signal: AbortSignal.timeout(5_000),
    })
  } catch {
    /* Hlásič chyb nesmí být další chyba. */
  }
}

/**
 * Paměť serveru do logu (30. 11. 2026) — řádek za deset minut.
 *
 * Paměť je na Railway tři čtvrtiny účtu a graf ukazuje jedno číslo. Tady je
 * rozpad: halda JavaScriptu, buffery mimo haldu (zmenšování fotek) a zbytek,
 * který drží systémový alokátor. Podle toho se nastavuje strop, ne od oka.
 * Čte se `railway logs -s Storefront | grep "\[pamet\]"`.
 */
export async function register(): Promise<void> {
  // S2: každý fetch serveru webu na backend nese hlavičku x-shop-server
  // (Node i Edge, vývoj i produkce) — lib/shop-server.ts.
  const { installShopServerFetch } = await import("./lib/shop-server")
  installShopServerFetch()

  if (process.env.NEXT_RUNTIME !== "nodejs") return
  if (process.env.NODE_ENV !== "production") return

  const mb = (bajty: number): number => Math.round(bajty / 1024 / 1024)
  const zapis = () => {
    const pamet = process.memoryUsage()
    console.log(
      `[pamet] rss=${mb(pamet.rss)} heapUsed=${mb(pamet.heapUsed)} heapTotal=${mb(pamet.heapTotal)} ` +
        `external=${mb(pamet.external)} arrayBuffers=${mb(pamet.arrayBuffers)} ` +
        `uptimeMin=${Math.round(process.uptime() / 60)}`
    )
  }

  const casovac = setInterval(zapis, 10 * 60 * 1000)
  casovac.unref?.()
}
