import type { LegalDocumentVersion } from "../types"

import obchodniPodminky from "./obchodni-podminky/2026-01-01"
import reklamacniRad from "./reklamacni-rad/2026-01-01"
import reklamacniProtokol from "./reklamacni-protokol/2026-01-01"
import odstoupeni from "./odstoupeni-od-smlouvy/2026-01-01"
import ochranaOsobnichUdaju from "./ochrana-osobnich-udaju/2026-01-01"
import cookies from "./cookies/2026-01-01"
import dopravaAPlatba from "./doprava-a-platba/2026-01-01"
import { SNAPSHOTS } from "./snapshots"

/**
 * Verze psané jako TS moduly — VZOROVÁ znění šablony.
 *
 * Každá verze je vlastní soubor `./<slug>/<YYYY-MM-DD>.ts`. Jakmile podle ní
 * někdo nakoupí, NEMAŽE se ani nepřepisuje (váže se k ní uzavřená smlouva);
 * nové znění = nový soubor, nebo dokument „Právní dokumenty" ve Studiu.
 *
 * Před spuštěním obchodu musí texty projít právník. Údaje prodávajícího se
 * dosazují z administrace (Právní údaje), viz `../facts.ts`.
 */
export const MODULE_VERSIONS: LegalDocumentVersion[] = [
  obchodniPodminky,
  reklamacniRad,
  reklamacniProtokol,
  odstoupeni,
  ochranaOsobnichUdaju,
  cookies,
  dopravaAPlatba,
]

/**
 * Všechny verze všech právních dokumentů, jak leží v repu: TS moduly a přes
 * ně otisky znění ze Studia (`./snapshots/`, zapisuje `pnpm legal:build`).
 * Otisk má přednost — je to text, ze kterého vzniklo PDF; TS modul téže verze
 * je jen starší kopie.
 *
 * Tohle je „kopie v repu" pro registr (`../registry.ts`): platí, když CMS
 * neodpovídá, a VŽDY u vydaného znění.
 *
 * Kontrola tvaru (unikátní kotvy, známé {{fakty}}…): `./validate.ts`.
 */
export const ALL_VERSIONS: LegalDocumentVersion[] = (() => {
  const byKey = new Map<string, LegalDocumentVersion>()
  for (const doc of MODULE_VERSIONS) byKey.set(`${doc.slug}@${doc.version}`, doc)
  for (const doc of SNAPSHOTS) byKey.set(`${doc.slug}@${doc.version}`, doc)
  return Array.from(byKey.values())
})()
