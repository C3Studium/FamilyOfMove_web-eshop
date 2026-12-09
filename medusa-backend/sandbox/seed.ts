/**
 * Seed sandboxu — spouští se přes `node sandbox/backend.mjs seed`
 * (= `medusa exec ./sandbox/seed.ts` se sandboxovým prostředím).
 *
 * Totéž co `pnpm seed` (src/scripts/seed.ts), jen v sandboxovém režimu:
 * názvy „Sandbox — …“, e-maily do zachytávače, zkušební režim a výsledek
 * (id, publishable key) v sandbox/.run/seed-state.json.
 */
import type { ExecArgs } from "@medusajs/framework/types"

import { seedShop } from "../src/scripts/seed"

export default async function seedSandbox({ container }: ExecArgs) {
  await seedShop(container, { sandbox: true })
}
