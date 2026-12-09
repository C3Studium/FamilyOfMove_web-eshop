/**
 * Hlavní stránka — sekce „Čísla, zmínky a recenze" (`#proof`).
 * Prototyp: 01-hlavni-stranka, blok `proof` (tmavý betonový panel 80 vh).
 *
 * Bloky Studia (všechno nepovinné — prázdné CMS = texty z prototypu):
 *
 * `index.cisla` — 01 · Pohyb v číslech
 *   - `title` „Pohyb", `headline` „v číslech"
 *   - položky = zdi s čísly: `label` číslo („12"), `value` popisek („pohybu
 *     od založení"), `note` jednotka („let"), `lead` = „y" pro žlutou zeď
 *     (žádná označená → žlutá je ta s největším číslem)
 *   - vyhrazené položky (nejsou zdi):
 *     `small` (value) drobný řádek nad nadpisem „Aktuální čísla · od 2014",
 *     `bigword` (value) obří slovo na pozadí „Spojuje",
 *     `note.1`…`note.4` lístky na zdi — `note` = nadpisek („Trénink"),
 *     `value` = text (zalomení řádků zůstanou)
 *
 * `index.psali` — 02 · Psali o nás
 *   - `title` „Psali o nás"
 *   - jedna řada log, jede opačně než sponzoři; položky: `label` drobný řádek („Písecký"),
 *     `value` jméno novin („deník.cz"), `note` titulek článku, `lead` kam
 *     karta vede: slug článku v aktualitách (`zimni-jam-v-hale-pisek`),
 *     cesta na webu (`/tabory`), nebo `https://…` článek novin (nová karta)
 *   - `gallery[i]` = logo novin i-té položky (bez loga se vysází jméno novin)
 *   - bez položek: tři ukázky z prototypu (štítek „ukázka"), vedou na články
 *     z aktualit
 *
 * `index.sponzori` — 02b · Naši sponzoři (pod „Psali o nás", jedna řada log)
 *   - `title` „Naši sponzoři"
 *   - `gallery[i]` = logo (nejlépe PNG/SVG s průhledným pozadím)
 *   - `items[i]` (nepovinné): `value` jméno sponzora, `lead` jeho web
 *   - bez log: prázdná místa se štítkem „ukázka"
 *
 * `index.recenze` — 03 · recenze
 *   - `title` „Co o nás říkají", položka `cta` (value) „Celá recenze"
 *   - recenze samotné = dokumenty `review` (prop `reviews`); prázdné → ukázky
 *     z prototypu
 */

import type { ClubReview } from "@lib/data/club-reviews"
import type { CopyBlocks } from "@lib/util/site-copy"

import { buildClips, buildReviews, buildSponsors, buildStats } from "./data"
import ProofClient from "./ProofClient"

export default function HomeProof({ copy, reviews }: { copy: CopyBlocks; reviews: ClubReview[] }) {
  const cisla = copy["index.cisla"]
  const psali = copy["index.psali"]
  const sponzori = copy["index.sponzori"]
  const recenze = copy["index.recenze"]

  return (
    <ProofClient
      cisla={cisla}
      psali={psali}
      sponzori={sponzori}
      recenze={recenze}
      stats={buildStats(cisla)}
      clips={buildClips(psali)}
      sponsors={buildSponsors(sponzori)}
      reviews={buildReviews(reviews)}
    />
  )
}
