/**
 * Zásobník drobných efektů (obláčky prachu, stopy křídy) pro skákající
 * míčky v Proof, Tým a Aktivitách.
 *
 * Dřív se při každém dopadu vložilo 5–6 nových prvků a po animaci zase
 * smazalo — každé vložení přepočítalo styly a vrstvy celé stránky. Tady je
 * pevný počet prvků trvale v DOM (průhledných) a dopad si jen vezme další
 * v pořadí a přehraje na něm animaci.
 */
export type FxPool = {
  /** Další prvek v pořadí — případná jeho běžící animace se zruší. */
  take(): HTMLElement
  /** Přehraje animaci; po konci je prvek zase průhledný. */
  play(el: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions): void
  clear(): void
}

export function fxPool(parent: HTMLElement, className: string, size: number): FxPool {
  const els: HTMLElement[] = []
  const anims = new Map<HTMLElement, Animation>()
  let i = 0
  return {
    take() {
      const k = i++ % size
      let el = els[k]
      if (!el) {
        el = document.createElement("i")
        el.className = className
        el.dataset.fx = ""
        el.style.opacity = "0"
        parent.appendChild(el)
        els[k] = el
      }
      anims.get(el)?.cancel()
      return el
    },
    play(el, frames, opts) {
      const a = el.animate(frames, opts)
      anims.set(el, a)
      a.onfinish = () => {
        a.cancel()
        if (anims.get(el) === a) anims.delete(el)
      }
    },
    clear() {
      anims.forEach((a) => a.cancel())
      anims.clear()
      els.forEach((el) => el.remove())
      els.length = 0
    },
  }
}
