module.exports = {
  plugins: {
    tailwindcss: {},
    autoprefixer: {},
    /* Zálohy pro starší Safari (dvh/svh, inset, overflow: clip) — viz soubor. */
    "./postcss-stare-safari.js": {},
    /* Nad 1920 px roste celý vzhled s oknem — viz soubor. */
    "./postcss-px-na-rem.js": {},
  },
}
