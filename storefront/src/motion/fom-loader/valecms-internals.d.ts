// Typy dvou vnitřních souborů enginu opony, které veřejný vstup
// `@c3studium/valecms/motion` nevyváží a vlastní opona je potřebuje stejně
// jako knihovní `Preloader` (preloader.jsx je importuje odtud):
//
//   claimGate           nárok na bránu dřív, než ji LoadProvider pustí jako
//                       „web bez opony" (gate.jsx) — STEJNÝ modul, který čte
//                       LoadProvider, jinak by nárok nikdo neviděl
//   isEditSurfaceFrame  editační plocha Studia: tam se opona nehraje
//
// Ambientní (žádný import/export nahoře), protože podcesty se importují přímo.

declare module "@c3studium/valecms/motion/gate.jsx" {
  /** Vezme nárok na bránu; vrací funkci, která ho vrátí. */
  export function claimGate(): () => void
}

declare module "@c3studium/valecms/preview/frame.js" {
  export function isEditSurfaceFrame(): boolean
}
