import { isValidElement, type ComponentProps } from "react"

import LegalDocument from "@modules/legal/LegalDocument"
import LegalPage from "@modules/legal/LegalPage"

import HelpShell from "../HelpShell"
import type { HelpTab } from "../tabs"
import LegalViewClient from "./LegalViewClient"

type LegalPageProps = ComponentProps<typeof LegalPage>
type LegalDocumentProps = ComponentProps<typeof LegalDocument>

/**
 * Právní dokument v rámu nápovědy (prototyp 08, pohled #obchodni-podminky
 * a spol.: drobečky, velký nadpis, obsah vlevo, text, boční sloupec).
 *
 * ZNĚNÍ SE TU NEMĚNÍ. Všechno o dokumentu počítá dál `LegalPage` (serverová
 * půlka v `@modules/legal`): verzi ze sloučeného registru, archivní adresy
 * `/smluvni-podminky/<verze>` (neznámá → 404), upozornění na nové / archivní
 * znění, fakty, PDF z manifestu, další znění a soubory ze Studia. Stránka ji
 * zavolá a hotová data, která by šla do `LegalDocument`, vykreslí ve FoM
 * podobě — kapitoly, bloky a vnořenou značku (`renderInline`) stejně jako
 * `LegalDocument`, jen jiným písmem a rozvržením.
 *
 * Kdyby `LegalPage` jednou vrátila něco jiného než `LegalDocument`, vykreslí
 * se její výstup beze změny (jen v rámu) — text tím nikdy nezmizí.
 */
export default async function LegalView({
  tab,
  ...pageProps
}: LegalPageProps & { tab: HelpTab }) {
  const element = await LegalPage(pageProps)
  const props =
    isValidElement<LegalDocumentProps>(element) && element.type === LegalDocument
      ? element.props
      : null

  return (
    <HelpShell current={tab} page="pravni">
      {props ? <LegalViewClient {...props} tab={tab} /> : element}
    </HelpShell>
  )
}
