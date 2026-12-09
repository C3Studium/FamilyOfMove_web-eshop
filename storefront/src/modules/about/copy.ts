/**
 * Texty okna „O nás" (otvírá ho položka „O nás" v hlavičce a v menu).
 * Členy týmu bere z `@modules/home/Team/data` (výchozí tým v kódu).
 */
export const ABOUT = {
  nadpis: "O nás",
  stitek: "Family of Move · tým od 2012",
  poznamka: "koho budete vídat",
  napoveda: "Táhni · kolečko · šipky",
  "napoveda.dotyk": "Posuň do strany",
  "karta.otevrit": "Otevřít profil",
  zpet: "← Zpět na tým",
  predchozi: "← Předchozí",
  dalsi: "Další →",
  zavrit: "Zavřít",
} as const

/** Slova, která problesknou kolem řady při prudkém posunu (glyfy z DepthRibbon). */
export const GLYPHS = ["flow", "kong", "lazy", "precision", "tic tac", "cat leap", "crew", "od 2012", "no limits", "fom"]
