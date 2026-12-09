import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { PRIVATE_TTL, privateStorageFromEnv } from "../../../lib/private-files"

/**
 * GET /admin/soubory?klic=<klíč> — otevře soukromý doklad (štítek, fakturu,
 * fotku reklamace…). Přihlášení hlídá Medusa jako u každé /admin/* cesty;
 * odkaz z administrace (`<a href>`, `<img src>`) nese session cookie.
 * Odpověď je přesměrování na podepsaný odkaz do soukromého bucketu, platný
 * jen pár minut — ven neodchází nic trvalého.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const key = String((req.query as Record<string, unknown>)?.klic ?? "")
  if (!key || key.startsWith("/") || key.includes("\\") || key.split("/").includes("..")) {
    res.status(400).json({ message: "Neplatný klíč souboru." })
    return
  }
  const { signer } = privateStorageFromEnv()
  if (!signer) {
    res.status(404).json({ message: "Soukromé úložiště není nastavené (R2_PRIVATE_BUCKET)." })
    return
  }
  res.setHeader("Cache-Control", "private, no-store")
  res.redirect(302, await signer(key, PRIVATE_TTL.admin))
}
