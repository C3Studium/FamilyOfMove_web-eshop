// Ukázkový katalog pro předváděcí server (demo/serve.mjs) — přepis katalogu
// z prototypu 04-eshop. Jen pro ukázku bez backendu; ostrý obchod čte Medusu.

export const COLORS = {
  cerna: "Černá",
  bila: "Bílá",
  seda: "Šedá",
  modra: "Modrá",
  cervena: "Červená",
  zluta: "Žlutá",
  bezova: "Béžová",
}

export const CATEGORIES = [
  { id: "pcat_mikiny", handle: "mikiny", name: "Mikiny", rank: 0 },
  { id: "pcat_tricka", handle: "tricka", name: "Trička", rank: 1 },
  { id: "pcat_doplnky", handle: "doplnky", name: "Doplňky", rank: 2 },
]

const BASE = [
  { handle: "mikina-cerna", title: "Mikina s kapucí hipster basic", k: "mikiny", d: "Černá s bílým logem. Těžší bavlna, klokaní kapsa.", price: 549, colors: ["cerna"], sizes: ["S", "M", "L", "XL"], avail: "skladem", img: "s1_cut.png", badge: "Bestseller", fresh: 3 },
  { handle: "tricko-camp", title: "Klasické tričko FoM Camp", k: "tricka", d: "Táborové tričko, které vydrží i salto do písku.", price: 199, colors: ["bezova", "bila"], sizes: ["XS", "S", "M", "L", "XL"], avail: "skladem", img: "s2_cut.png", fresh: 5 },
  { handle: "tricko-hipster", title: "Tričko hipster basic", k: "tricka", d: "5 barev, volnější střih, nic neškrtí.", price: 299, colors: ["cerna", "bila", "seda", "modra", "cervena"], sizes: ["S", "M", "L", "XL"], avail: "skladem", img: "s3_cut.png", badge: "5 barev", fresh: 4 },
  { handle: "mikina-barvy", title: "Mikina s kapucí hipster basic", k: "mikiny", d: "Modrá · červená · černá. Velké logo na zádech.", price: 549, colors: ["modra", "cervena", "cerna"], sizes: ["S", "M", "L", "XL", "XXL"], avail: "skladem", img: "s4_cut.png", fresh: 2 },
  { handle: "tricko-grafika", title: "Tričko FoM grafika", k: "tricka", d: "Velký print na zádech, měkká bavlna.", price: 349, colors: ["seda", "cerna"], sizes: ["S", "M", "L", "XL"], avail: "skladem", img: "n1_cut.png", badge: "Novinka", fresh: 12 },
  { handle: "snapback", title: "Snapback 3D logo", k: "doplnky", d: "Vyšívané 3D logo, nastavitelný.", price: 399, colors: ["cerna"], sizes: ["UNI"], avail: "skladem", img: null, badge: "Novinka", fresh: 11 },
  { handle: "tricko-street", title: "Tričko Street print", k: "tricka", d: "Černé, potisk vpředu, oversize střih.", price: 349, colors: ["cerna"], sizes: ["S", "M", "L", "XL", "XXL"], avail: "skladem", img: "n2_cut.png", fresh: 10 },
  { handle: "batoh", title: "Batoh FoM", k: "doplnky", d: "Na trénink i do školy, kapsa na láhev.", price: 690, colors: ["cerna"], sizes: ["UNI"], avail: "objednavka", img: "n5_cut.png", fresh: 6 },
  { handle: "tricko-x", title: "Tričko X logo", k: "tricka", d: "Šedé s velkým X, rovný střih.", price: 299, colors: ["seda", "bila"], sizes: ["XS", "S", "M", "L", "XL"], avail: "skladem", img: "n3_cut.png", fresh: 8 },
  { handle: "naramek", title: "Silikonový náramek", k: "doplnky", d: "Malá věc pro celý klan.", price: 49, colors: ["cerna", "zluta"], sizes: ["UNI"], avail: "skladem", img: null, fresh: 1 },
  { handle: "tricko-zada", title: "Tričko logo na zádech", k: "tricka", d: "Černé, malé logo vpředu, velké vzadu.", price: 299, colors: ["cerna", "bila"], sizes: ["S", "M", "L", "XL"], avail: "objednavka", img: "n4_cut.png", badge: "Limitka", fresh: 7 },
  { handle: "samolepky", title: "Sada samolepek", k: "doplnky", d: "6 samolepek na láhev, notebook, skate.", price: 89, colors: ["zluta", "cerna"], sizes: ["UNI"], avail: "skladem", img: null, fresh: 2 },
]

// Ukázka stránkování výpisu (24 na stránku): katalog 4× — kopie mají vlastní
// handle a pořadové číslo v názvu, jinak stejné (klient 17. 12. 2026).
const REPEAT = 4
export const CATALOG = Array.from({ length: REPEAT }, (_, round) =>
  BASE.map((p) =>
    round === 0
      ? p
      : { ...p, handle: `${p.handle}-${round + 1}`, title: `${p.title} #${round + 1}`, badge: undefined, fresh: Math.max(0, p.fresh - round * 3) },
  ),
).flat()

export const SHIPPING = [
  { id: "so_zasilkovna", name: "Zásilkovna — výdejní místo", amount: 79 },
  { id: "so_ppl", name: "PPL — doručení domů", amount: 119 },
  { id: "so_osobne", name: "Osobní odběr na tréninku", amount: 0 },
]
