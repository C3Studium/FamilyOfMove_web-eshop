/**
 * Kusy glitche ve filmech (hero, ShopCta, obchod) — levně pro grafiku.
 *
 * Dřív každý kus: `clip()` cestou + `drawImage(canvas → týž canvas)`, odbarvení
 * režimem `saturation` a záblesk režimem `lighten`. Na grafice každý takový
 * kus rozbije dávku (maska ořezu, kopie cíle pro „nerozdělitelné" míchání)
 * a shluk 50–150 kusů stál stovky ms — zamrznutí hero chvíli po odhalení.
 *
 * Teď je kus jen vyplněná cesta: posunutý kus = vzor ze snímku obrazu
 * posunutý o (dx, dy), odbarvený kus = vzor z jednou za snímek odbarvené
 * kopie, záblesk = sčítání (`lighter`, obyčejné míchání). Vzhled stejný.
 *
 * Použití: `begin()` na začátku glitche, pak pro každý kus postavit cestu
 * (`beginPath … closePath`) a zavolat `shift()` / `tint()`.
 */
export type GlitchPieces = {
  /** Snímek aktuálního obrazu; `tint` = barva režimu `saturation` pro odbarvení. */
  begin(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, tint: string): void
  /** Vyplní aktuální cestu obrazem posunutým o (dx, dy). */
  shift(ctx: CanvasRenderingContext2D, dx: number, dy: number): void
  /** Vyplní aktuální cestu odbarveným obrazem. */
  tint(ctx: CanvasRenderingContext2D): void
  /** Uvolní paměť kopií (při zničení filmu). */
  release(): void
}

/**
 * Zahřátí grafiky: první glitch na stránce platí za přípravu shaderů (vzor
 * v cestě, sčítání, odbarvení) ~100 ms — zamrznutí chvíli po odhalení hero.
 * Malý neviditelný glitch během zahřátí opony (Preloader `warm`) to zaplatí
 * pod oponou; shadery sdílí všechny canvasy stránky.
 */
let warmed = false
export function warmGlitch() {
  if (warmed || typeof document === "undefined") return
  warmed = true
  const c = document.createElement("canvas")
  c.width = 320
  c.height = 200
  const ctx = c.getContext("2d")
  if (!ctx) return
  const g = ctx.createLinearGradient(0, 0, 320, 200)
  g.addColorStop(0, "#345")
  g.addColorStop(1, "#c96")
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 320, 200)
  const pieces = glitchPieces()
  pieces.begin(ctx, c, "#808080")
  const path = (x: number) => {
    ctx.beginPath()
    ctx.moveTo(x, 20)
    ctx.lineTo(x + 70, 26)
    ctx.lineTo(x + 52, 90)
    ctx.lineTo(x + 6, 70)
    ctx.closePath()
  }
  ctx.save()
  path(10)
  pieces.shift(ctx, 7, 2)
  ctx.restore()
  ctx.save()
  path(110)
  ctx.globalAlpha = 0.7
  ctx.fillStyle = "#fd0"
  ctx.fill()
  ctx.restore()
  ctx.save()
  path(200)
  pieces.tint(ctx)
  ctx.restore()
  ctx.save()
  path(60)
  ctx.globalCompositeOperation = "lighter"
  ctx.globalAlpha = 0.3
  pieces.shift(ctx, 3, 0)
  ctx.restore()
  ctx.globalCompositeOperation = "source-over"
  ctx.fillStyle = "rgba(20, 20, 20, 0.01)"
  ctx.fillRect(0, 0, 320, 200)
  // kreslení se na grafiku odešle až s dalším snímkem; canvas musí do té doby žít
  window.setTimeout(() => {
    pieces.release()
    c.width = c.height = 0
  }, 1000)
}

export function glitchPieces(): GlitchPieces {
  let src: HTMLCanvasElement | null = null
  let pat: CanvasPattern | null = null
  let tintCol = ""
  let tintPat: CanvasPattern | null = null
  let tinted: HTMLCanvasElement | null = null
  let tctx: CanvasRenderingContext2D | null = null
  const m = typeof DOMMatrix === "undefined" ? null : new DOMMatrix()

  const pattern = (ctx: CanvasRenderingContext2D, c: HTMLCanvasElement) => {
    if (!c.width || !c.height) return null
    try {
      return ctx.createPattern(c, "no-repeat")
    } catch {
      return null
    }
  }

  return {
    begin(ctx, canvas, tint) {
      src = canvas
      tintCol = tint
      tintPat = null
      // vzor z canvasu = jeho snímek v tuhle chvíli (další kreslení ho nemění)
      pat = pattern(ctx, canvas)
    },
    shift(ctx, dx, dy) {
      if (!pat) return
      if (m) {
        m.e = dx
        m.f = dy
        pat.setTransform(m)
      }
      ctx.fillStyle = pat
      ctx.fill()
    },
    tint(ctx) {
      if (!tintPat && src) {
        if (!tinted) {
          tinted = document.createElement("canvas")
          tctx = tinted.getContext("2d")
        }
        if (!tctx) return
        if (tinted.width !== src.width || tinted.height !== src.height) {
          tinted.width = src.width
          tinted.height = src.height
        }
        // jedno odbarvení celé plochy za snímek místo jednoho za každý kus
        tctx.globalCompositeOperation = "copy"
        tctx.drawImage(src, 0, 0)
        tctx.globalCompositeOperation = "saturation"
        tctx.fillStyle = tintCol
        tctx.fillRect(0, 0, tinted.width, tinted.height)
        tintPat = pattern(ctx, tinted)
      }
      if (!tintPat) return
      ctx.fillStyle = tintPat
      ctx.fill()
    },
    release() {
      if (tinted) tinted.width = tinted.height = 0
      tinted = null
      tctx = null
      src = null
      pat = null
      tintPat = null
    },
  }
}
