/*
 * Výchozí texty košíku = znění prototypu 06-kosik-a-pokladna (krok 01 Košík).
 * Studio je přepisuje položkami bloků (label → value), viz index.tsx.
 */

export const HEAD = {
  "pocet.prazdny": "prázdný",
} as const

export const FREE = {
  chybi: "Do dopravy zdarma ti chybí",
  splneno: "Doprava zdarma",
  "splneno.konec": "✓ máš ji v kapse",
  "zdarma-od": "zdarma od",
} as const

export const LINES = {
  odebrat: "Odebrat",
  "odebrat.sadu": "Odebrat sadu",
  pozdeji: "Uložit na později",
  "za-kus": "/ ks",
  pokracovat: "← Pokračovat v nákupu",
} as const

export const PROMO = {
  nadpis: "Slevový kód",
  placeholder: "Máš kód?",
  tlacitko: "Použít",
} as const

export const SUMMARY = {
  mezisoucet: "Mezisoučet",
  doprava: "Doprava",
  "doprava.vyber": "vybereš dál",
  celkem: "Celkem",
  dph: "vč. DPH",
  pokladna: "K pokladně",
  "vyhoda.odber": "Osobně na tréninku zdarma",
  "vyhoda.vraceni": "Vrácení do 14 dnů od převzetí",
  "vyhoda.podpora": "Nákup podporuje kroužky a kempy",
  prodava: "Prodává",
} as const

export const EMPTY = {
  stitek: "Zatím nic",
  text: "Košík je prázdný. Mikina na trénink ale nepočká.",
  tlacitko: "Do e-shopu",
} as const

export const UPSELL = {
  nadpis: "Přihoď k tomu",
  poznamka: "maličkosti pro klan",
} as const

export const ACCOUNT = {
  nadpis: "Máš u nás účet?",
  tlacitko: "Přihlásit se",
} as const

/** „1 kus · 2 kusy · 5 kusů". */
export const kus = (n: number) => (n === 1 ? "kus" : n >= 2 && n <= 4 ? "kusy" : "kusů")
