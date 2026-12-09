import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getHeapStatistics } from "node:v8"

/**
 * Paměť procesu do logu (30. 11. 2026).
 *
 * ## Proč
 *
 * Paměť je na Railway tři čtvrtiny účtu a graf v dashboardu ukazuje jen jedno
 * číslo. Z něj se nepozná, jestli ji drží halda JavaScriptu (dá se omezit
 * `--max-old-space-size`), buffery mimo haldu (fotky, PDF), nebo ji jen
 * nevrátil systémový alokátor. Bez toho je každý strop hádání — a příliš
 * nízký strop shodí backend uprostřed objednávky.
 *
 * Řádek za deset minut, žádný zápis do databáze. Čte se
 * `railway logs -s Backend | grep "\[pamet\]"`.
 */
const mb = (bajty: number): number => Math.round(bajty / 1024 / 1024)

async function logMemory(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const pamet = process.memoryUsage()
  const halda = getHeapStatistics()

  logger.info(
    `[pamet] rss=${mb(pamet.rss)} heapUsed=${mb(pamet.heapUsed)} heapTotal=${mb(pamet.heapTotal)} ` +
      `external=${mb(pamet.external)} arrayBuffers=${mb(pamet.arrayBuffers)} ` +
      `heapLimit=${mb(halda.heap_size_limit)} uptimeMin=${Math.round(process.uptime() / 60)}`
  )
}

export default logMemory

export const config = {
  name: "log-memory",
  schedule: "*/10 * * * *",
}
