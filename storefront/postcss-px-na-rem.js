/*
 * Velikosti v px → rem, ve VÝSLEDNÉM CSS; zdroj zůstává v px (20. 12. 2026).
 *
 * Proč: na 2K monitoru (okno 2552 × 1351) rostly jen hodnoty z up() a vw,
 * písmo a mezery v px zůstávaly jako na Full HD — texty byly drobné a vedle
 * velkých nadpisů neseděly. Do 1920 px je 1rem = 16 px, takže se tam nemění
 * nic; nad tím zvedá kořenové písmo globals.scss („Velké monitory") a celý
 * vzhled roste s oknem.
 *
 * V px zůstává: vlasová linka (do 2 px), nula, hodnoty s url() nebo textem
 * a proměnné, které skript čte přes parseFloat jako holé px.
 */
const CTE_SKRIPT = new Set(['--blog-edge', '--sideW', '--padL'])
const PX = /(?<![\w#.])(\d*\.?\d+)px\b/g

const naRem = (hodnota) =>
  hodnota.replace(PX, (cele, cislo) => {
    const n = Number(cislo)
    return n <= 2 ? cele : `${Number((n / 16).toFixed(5))}rem`
  })

module.exports = () => ({
  postcssPlugin: 'px-na-rem',
  // Až nad hotovým CSS (po Tailwindu), každá deklarace jednou.
  OnceExit(root) {
    const soubor = (root.source?.input?.file ?? '').replace(/\\/g, '/')
    // Jen styly webu — Studio a balíčky mají vlastní měřítko.
    if (!soubor.includes('/src/') || soubor.includes('/node_modules/')) return
    root.walkDecls((decl) => {
      if (!decl.value.includes('px') || /url\(|["']/.test(decl.value) || CTE_SKRIPT.has(decl.prop)) return
      decl.value = naRem(decl.value)
    })
  },
})
module.exports.postcss = true
module.exports.naRem = naRem
