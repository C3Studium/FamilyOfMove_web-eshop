import { frame } from "framer-motion"

/**
 * Kapitola uprostřed okna — jeden hit-test pro všechny, kdo se ptají
 * (rámeček kazety, řada kapitol).
 *
 * `elementsFromPoint` potřebuje hotové styly i rozvržení. Uprostřed snímku
 * scrollu (po zápisech ostatních) si je vynutí znovu — na slabém notebooku
 * ~3 ms navíc, a dřív to dělaly obě komponenty zvlášť. Tady se měří jednou,
 * ve fázi čtení dalšího snímku, kdy je rozvržení ještě čisté.
 */
type Ask = (chapter: HTMLElement | null) => void

const asked = new Map<HTMLElement, Set<Ask>>()
let queued = false

function hit(root: HTMLElement): HTMLElement | null {
  const de = document.documentElement
  for (const el of document.elementsFromPoint(de.clientWidth / 2, de.clientHeight / 2)) {
    const c = el.closest<HTMLElement>("[data-tone]")
    // Jen obsah kapitoly — prázdná předsádka / rozpěrka další kapitoly leží nad
    // ní, ale nic neukazuje.
    if (c && c.parentElement === root && c.firstElementChild?.contains(el)) return c
    if (el === document.body) break
  }
  return null
}

function flush() {
  queued = false
  const work = Array.from(asked)
  asked.clear()
  // nejdřív všechna měření, pak odpovědi (ty smí zapisovat)
  const found = work.map(([root]) => (root.isConnected ? hit(root) : null))
  work.forEach(([, fns], i) => fns.forEach((fn) => fn(found[i])))
}

/** Zeptat se na kapitolu uprostřed okna; odpověď přijde na začátku dalšího snímku. Vrací zrušení. */
export function askCenterChapter(root: HTMLElement, fn: Ask): () => void {
  let fns = asked.get(root)
  if (!fns) asked.set(root, (fns = new Set()))
  fns.add(fn)
  if (!queued) {
    queued = true
    frame.read(flush)
  }
  return () => {
    asked.get(root)?.delete(fn)
  }
}
