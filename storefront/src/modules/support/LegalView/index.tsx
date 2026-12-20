import { legalPageData, type LegalPageProps } from "@modules/legal/page-data"

import type { HelpTab } from "../tabs"
import LegalViewClient from "./LegalViewClient"

/**
 * Právní dokument v rámu nápovědy (prototyp 08, pohled #obchodni-podminky
 * a spol.: drobečky, velký nadpis, obsah vlevo, text, boční sloupec).
 *
 * Všechno o dokumentu počítá `legalPageData`: verzi ze sloučeného registru,
 * archivní adresy `/smluvni-podminky/<verze>` (neznámá → 404), upozornění na
 * nové / archivní znění, fakty, PDF z manifestu, další znění a soubory ze
 * Studia. Znění se tu nemění, jen vykreslí. Rám s lištou záložek je v layoutu
 * skupiny `(pomoc)` (`HelpShell`).
 */
export default async function LegalView({ tab, ...props }: LegalPageProps & { tab: HelpTab }) {
  return <LegalViewClient {...(await legalPageData(props))} tab={tab} />
}
