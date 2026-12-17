/**
 * Prstenec karet „O nás" — engine bez Reactu.
 *
 * Port pohybu z `DepthRibbon` (portfolio, stránka projektů: `path="ring"`,
 * `view="row"`): karty stojí na velkém prstenci s jemnou vlnou, hlavní karta
 * je na středu a větší, sousedky ztlumené a natočené po obvodu. Kolečko,
 * tah a šipky jedou po dráze, po zastavení se dojede na nejbližší kartu;
 * prudký posun kameru odtáhne do přehledu (`stir`) a kolem řady problesknou
 * slova („glyfy"). Pružiny (`springTo`) a doběh jsou z originálu.
 *
 * Rozdíl proti originálu: žádné WebGL ani atlas. Karet je jen pár (jedna na
 * člena týmu) a každá je skládaná z vrstev jako okno člena (fotka, jméno,
 * výřez postavy, pásky), takže je to DOM v CSS 3D (`preserve-3d`). Engine
 * jen každý snímek zapíše transformace; když se nic nehýbe, smyčka spí.
 */

import { sfx } from "@/motion/sound/engine"

const TAU = Math.PI * 2

/** Mezera mezi středy karet jako násobek šířky karty (originál 0,3 výšky — tady mnohem víc místa). */
const GAP = 1.85
/** Poloměr prstence jako násobek šířky karty. */
const RADIUS = 3.6
/** Vlnka prstence nahoru a dolů (podíl šířky karty). */
const LIFT = 0.05
/** O kolik je hlavní karta větší než sousedky (originál `rowScale`). */
const ROW_SCALE = 0.14
/** Ztlumení sousedek (krytí závoje). */
const DIM = 0.62
/** Odtažení do přehledu: od jaké rychlosti (karty/s) a kdy naplno. */
const SCOPE_FROM = 1.4
const SCOPE_FULL = 4.5
/** Po kolika ms klidu jet samo na dalšího člena. */
const AUTOPLAY_MS = 5200
/** Nejmenší karta, se kterou počítá počítač (dřív spodní mez); pod ní se scéna zmenšuje celá. */
const REF = 180

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const smooth = (w: number) => w * w * (3 - 2 * w)
const wrap = (v: number, n: number) => ((v % n) + n) % n

/** Pružina s kritickým útlumem (z DepthRibbon). `response` = doba odezvy v s. */
const springTo = (value: number, velocity: number, target: number, dt: number, response: number) => {
  const omega = TAU / Math.max(response, 0.02)
  const substeps = Math.max(1, Math.ceil(dt / (1 / 120)))
  const h = dt / substeps
  let v = velocity
  let x = value
  for (let i = 0; i < substeps; i++) {
    v += (omega * omega * (target - x) - 2 * omega * v) * h
    x += v * h
  }
  return [x, v] as const
}

export type RingCallbacks = {
  /** Karta, ke které řada právě jede (mění se při posunu). */
  onIndex: (index: number) => void
  /** Klik na hlavní kartu. */
  onPick: (index: number) => void
}

export type RingHandle = {
  step: (direction: number) => void
  goTo: (index: number) => void
  /** Klik / Enter na kartu: hlavní = otevřít, jiná = dojet k ní. Po tahu se ignoruje. */
  press: (index: number) => void
  /** Detail člena: řada ustoupí doleva. */
  setDetail: (on: boolean) => void
  destroy: () => void
}

type Press = { id: number; x: number; s0: number; moved: boolean; lastX: number; lastT: number; vx: number }

export function createRing(root: HTMLElement, words: string[], cb: RingCallbacks): RingHandle {
  const world = root.querySelector<HTMLElement>("[data-world]")!
  const cards = Array.from(root.querySelectorAll<HTMLElement>("[data-card]"))
  const tilts = cards.map((card) => card.querySelector<HTMLElement>("[data-tilt]"))
  const veils = cards.map((card) => card.querySelector<HTMLElement>("[data-veil]"))
  /* Oblouky nad a pod řadou: [čára, drobné dílky, hlavní dílky] × [horní, spodní]. */
  const arcs = ["top", "bot"].map((k) =>
    ["line", "tick", "major"].map((p) => root.querySelector<SVGPathElement>(`[data-arc="${k}-${p}"]`))
  )
  // Glyfy jen s myší — na dotyku je DepthRibbon (portfolio) taky vypíná.
  const glyphs = window.matchMedia("(pointer: coarse)").matches
    ? []
    : Array.from(root.querySelectorAll<HTMLElement>("[data-glyph]"))
  const n = cards.length

  let s = 0
  let velocity = 0
  let pendingTravel = 0
  let lastS = 0
  let speedNow = 0
  let stir = 0
  let stirV = 0
  let shift = 0
  let shiftV = 0
  let tiltX = 0
  let tiltXV = 0
  let tiltY = 0
  let tiltYV = 0
  let glow = 0
  let detail = false
  /** Panel s údajů (pro posun na telefonu), jeho levý okraj — měří se při změně, ne v každém snímku. */
  const panel = root.parentElement?.querySelector<HTMLElement>("[data-panel]") ?? null
  let panelLeft = 0
  /** Nízké okno (telefon naležato): posun podle panelu místo pevného posunu počítače. */
  let short = false
  /** Jen vybraná karta (detail na telefonu): sousedky zmizí. */
  let solo = 0
  let soloV = 0
  let time = 0
  let wheelAt = -10
  /** Kolečko po gestech: součet a zámek do (performance.now). */
  let wheelAcc = 0
  let wheelLock = 0
  /** Běží volné kolečko (bez detailu) — po jeho konci se dosedne na kartu. */
  let wheelFree = false
  let last = 0
  let raf = 0
  let destroyed = false
  let press: Press | null = null
  /* Tah skončil před chvílí — následný `click` na kartu není výběr. */
  let draggedAt = -10
  let reported = -1
  const pointer = { inside: false, nx: 0, ny: 0 }

  /* Rozměry scény bez `innerHeight`: ResizeObserver na kořeni. */
  let width = root.clientWidth
  let height = root.clientHeight
  /** Skutečná šířka hlavní karty na obrazovce (px) — z ní poloměr, rozestup i posuny. */
  let cardW = 300
  /**
   * Měřítko celé scény pod nejmenší „počítačovou" kartou (REF). Jako kamera
   * v DepthRibbon (portfolio): menší okno = táž scéna, jen zmenšená. Karta se
   * staví v plné velikosti REF a zmenší se `scale3d(k)` (i hloubka vrstev —
   * lísteček, pásky), perspektiva i odstup oblouků se násobí stejným `k`;
   * promítnutý obraz je pak přesná zmenšenina, prstenec se nezploští.
   */
  let k = 1
  /** Perspektiva scény (px) — CSS i oblouky (drawArcs) z jedné hodnoty. */
  let persp = 1500
  /**
   * Velikost z boxu scény (jako DepthRibbon `rowFill` = podíl výšky, který
   * hlavní karta zabere; na úzké scéně rozhoduje šířka). Podíly bere z CSS
   * proměnných scény, ať je telefon (naležato i na výšku) může zvětšit:
   * `--ring-fill` (výška, výchozí 0,58) a `--ring-wfill` (šířka, 0,3).
   * Čte se jen při změně rozměru, ne v každém snímku.
   */
  const measure = () => {
    width = root.clientWidth
    height = root.clientHeight
    const cs = getComputedStyle(root)
    const fill = parseFloat(cs.getPropertyValue("--ring-fill")) || 0.58
    const wfill = parseFloat(cs.getPropertyValue("--ring-wfill")) || 0.3
    // Karta poměru 0,8 zabere `fill` výšky scény; na úzké scéně `wfill` šířky.
    cardW = Math.round(clamp(Math.min(height * fill * 0.8, width * wfill), 40, 440))
    k = Math.min(1, cardW / REF)
    persp = Math.round(1500 * k)
    root.style.setProperty("--cw", `${Math.max(cardW, REF)}px`)
    root.style.perspective = `${persp}px`
    panelLeft = panel ? panel.offsetLeft : 0
    short = window.matchMedia("(max-height: 520px)").matches
  }
  measure()
  const ro = new ResizeObserver(() => {
    measure()
    wake()
  })
  ro.observe(root)

  const current = () => wrap(Math.round(s + pendingTravel), n)

  /** Nejkratší cesta k indexu po prstenci (v kartách). */
  const travelTo = (index: number) => {
    const from = s + pendingTravel
    let d = wrap(index - from, n)
    if (d > n / 2) d -= n
    pendingTravel += d
    velocity = 0
    wake()
  }

  /* ── automatický posun ─────────────────────────────────────── */
  let autoTimer = 0
  const scheduleAuto = () => {
    window.clearTimeout(autoTimer)
    if (detail || destroyed) return
    autoTimer = window.setTimeout(() => {
      if (detail || pointer.inside || press || destroyed) return scheduleAuto()
      travelTo(current() + 1)
    }, AUTOPLAY_MS)
  }

  /* ── snímek ─────────────────────────────────────────────────── */
  function frame(now: number) {
    raf = 0
    if (destroyed) return
    const dt = last ? clamp((now - last) / 1000, 0, 0.05) : 1 / 60
    last = now
    time += dt
    let busy = false

    const dragging = !!press && press.moved
    // Volné kolečko skončilo (chvíli bez události): cíl rovnou na kartu nejblíž
    // tomu, kam řada dojede — dosedne jedním pohybem, bez čekání a návratu.
    if (wheelFree && time - wheelAt > 0.18) {
      wheelFree = false
      pendingTravel = Math.round(s + pendingTravel) - s
    }
    if (!dragging) {
      const glide = pendingTravel * (1 - Math.exp(-dt / 0.22))
      pendingTravel -= glide
      if (Math.abs(pendingTravel) < 1e-4) pendingTravel = 0
      s += velocity * dt + glide
      velocity *= Math.exp(-dt * 1.8)
      if (Math.abs(velocity) < 1e-3) velocity = 0
      // Po zastavení dojet na nejbližší kartu (hlavní karta přesně na středu).
      const idle = !press && time - wheelAt > 0.25 && Math.abs(velocity) < 0.35 && pendingTravel === 0
      if (idle) {
        const off = Math.round(s) - s
        if (Math.abs(off) > 1e-3) {
          pendingTravel = off
          velocity = 0
        } else {
          s = Math.round(s)
        }
      }
    }
    // Poloha drží rozsah, ať čísla nerostou.
    if (Math.abs(s) > n * 4) {
      const k = Math.round(s / n) * n
      s -= k
      lastS -= k
    }

    const moved = s - lastS
    lastS = s
    speedNow += (Math.abs(moved) / Math.max(dt, 1e-3) - speedNow) * (1 - Math.exp(-dt / 0.12))
    if (speedNow < 1e-3) speedNow = 0

    const hard = clamp((speedNow - SCOPE_FROM) / (SCOPE_FULL - SCOPE_FROM), 0, 1)
    const stirTarget = hard * hard * 0.85
    ;[stir, stirV] = springTo(stir, stirV, stirTarget, dt, stirTarget > stir ? 0.9 : 1.4)

    // Detail: počítač ustoupí o pevný kus; telefon (nízké nebo úzké okno) tak,
    // aby hlavní karta stála uprostřed volného místa vlevo od panelu (+10 px za
    // lísteček, který kartu vlevo přesahuje). Panel přes celou šířku = bez posunu.
    const byPanel = short || width < 900
    const shiftTarget = !detail
      ? 0
      : !byPanel
        ? -Math.min(width * 0.25, 420)
        : panelLeft > width * 0.3
          ? panelLeft / 2 - width / 2 + 10 * k
          : 0
    ;[shift, shiftV] = springTo(shift, shiftV, shiftTarget, dt, 0.9)
    // S detailem na telefonu je vidět jen vybraná karta.
    const soloTarget = detail && byPanel ? 1 : 0
    ;[solo, soloV] = springTo(solo, soloV, soloTarget, dt, soloTarget > solo ? 0.35 : 0.6)
    if (Math.abs(solo - soloTarget) < 2e-3 && Math.abs(soloV) < 2e-3) {
      solo = soloTarget
      soloV = 0
    }

    const tx = pointer.inside && !press ? pointer.nx : 0
    const ty = pointer.inside && !press ? pointer.ny : 0
    ;[tiltX, tiltXV] = springTo(tiltX, tiltXV, tx, dt, 0.7)
    ;[tiltY, tiltYV] = springTo(tiltY, tiltYV, ty, dt, 0.7)

    const glowTarget = clamp(speedNow / 2.2, 0, 1)
    glow += (glowTarget - glow) * (1 - Math.exp(-dt / (glowTarget > glow ? 0.08 : 0.5)))
    if (Math.abs(glow - glowTarget) < 0.002) glow = glowTarget

    busy =
      !!press ||
      velocity !== 0 ||
      pendingTravel !== 0 ||
      Math.abs(Math.round(s) - s) > 1e-3 ||
      speedNow > 0 ||
      Math.abs(stir - stirTarget) > 1e-3 ||
      Math.abs(stirV) > 1e-3 ||
      Math.abs(shift - shiftTarget) > 0.3 ||
      Math.abs(shiftV) > 0.3 ||
      solo !== soloTarget ||
      Math.abs(tiltX - tx) > 1e-3 ||
      Math.abs(tiltY - ty) > 1e-3 ||
      Math.abs(tiltXV) + Math.abs(tiltYV) > 1e-3 ||
      glow !== glowTarget

    render()

    const index = current()
    if (index !== reported) {
      reported = index
      cb.onIndex(index)
    }

    if (busy) raf = requestAnimationFrame(frame)
    else {
      last = 0
      scheduleAuto()
    }
  }

  /**
   * Oblouky kopírují karty: stejný prstenec (poloměr, vlnka, zvětšení hlavní
   * karty), stejné natočení světa a stejná perspektiva scény (CSS .scene:
   * 1500px, počátek 50 % 46 %). Horní běží nad horními hranami fotek, spodní
   * pod spodními, vždy ve stejné (promítnuté) vzdálenosti.
   */
  function drawArcs(spacing: number, R: number, A: number, lead: number) {
    if (!arcs[0][0]) return
    const P = persp
    const ox = width / 2
    const oy = height * 0.46
    const half = cardW * 0.625
    const ang = (stir * 16 * Math.PI) / 180
    const ca = Math.cos(ang)
    const sa = Math.sin(ang)
    const wz = -stir * cardW * 2.2
    const SAMPLES = 64
    const MAX = 1.45
    const build = (sign: number, gap: number) => {
      let d = ""
      for (let k = 0; k <= SAMPLES; k++) {
        const theta = -MAX + (2 * MAX * k) / SAMPLES
        const c = theta / A
        const scale = 1 + ROW_SCALE * smooth(clamp(1 - Math.abs(c), 0, 1)) * lead
        const x = R * Math.sin(theta) + shift
        const z0 = R * (Math.cos(theta) - 1)
        const y0 = Math.sin(theta * 3) * cardW * LIFT + sign * half * scale
        // rotateX světa (kolem středu scény), pak jeho posun do hloubky
        const y = y0 * ca - z0 * sa
        const z = y0 * sa + z0 * ca + wz
        const kk = P / Math.max(80, P - z)
        const sx = ox + (width / 2 + x - ox) * kk
        const sy = oy + (height / 2 + y - oy) * kk + sign * gap * kk
        d += `${k ? "L" : "M"}${sx.toFixed(1)} ${sy.toFixed(1)}`
      }
      return d
    }
    const off = (s * spacing * 0.22).toFixed(1)
    for (let a = 0; a < 2; a++) {
      const sign = a ? 1 : -1
      const [line, tick, major] = arcs[a]
      line?.setAttribute("d", build(sign, 30 * k))
      // dílky začínají na čáře a míří ke kartám (tah 10 / 16 px, střed posunutý)
      tick?.setAttribute("d", build(sign, 25 * k))
      major?.setAttribute("d", build(sign, 22 * k))
      tick?.style.setProperty("stroke-dashoffset", off)
      major?.style.setProperty("stroke-dashoffset", off)
    }
  }

  function render() {
    const spacing = cardW * GAP
    const R = cardW * RADIUS
    const A = spacing / R
    const lead = clamp(1 - stir, 0, 1)

    world.style.transform =
      `translate3d(${shift.toFixed(1)}px, 0, ${(-stir * cardW * 2.2).toFixed(1)}px) ` +
      `rotateX(${(stir * 16).toFixed(2)}deg)`

    for (let i = 0; i < n; i++) {
      let d = wrap(i - s + n / 2, n) - n / 2
      if (n === 1) d = 0
      const ad = Math.abs(d)
      const theta = d * A
      const x = R * Math.sin(theta)
      const z = R * (Math.cos(theta) - 1)
      const y = Math.sin(theta * 3) * cardW * LIFT
      const cw = smooth(clamp(1 - ad, 0, 1))
      const scale = 1 + ROW_SCALE * cw * lead
      // Šev prstence (karta přeskočí na druhou stranu) je schovaný ve tmě.
      const seam = n > 2 ? clamp((n / 2 - ad) / 0.5, 0, 1) : 1
      const card = cards[i]
      card.style.transform =
        `translate(-50%, -50%) translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, ${z.toFixed(1)}px) ` +
        `rotateY(${theta.toFixed(4)}rad) scale3d(${(scale * k).toFixed(4)}, ${(scale * k).toFixed(4)}, ${(scale * k).toFixed(4)})`
      const op = seam * (1 - solo * (1 - cw))
      card.style.opacity = op < 1 ? op.toFixed(3) : ""
      card.style.visibility = op <= 0.01 ? "hidden" : ""
      card.toggleAttribute("data-lead", ad < 0.5)
      const veil = veils[i]
      if (veil) {
        const dim = (1 - cw) * DIM * lead + (detail ? (1 - cw) * 0.25 : 0)
        veil.style.opacity = dim.toFixed(3)
      }
      const tilt = tilts[i]
      if (tilt) {
        const k = cw * lead
        tilt.style.transform =
          k > 0.001
            ? `rotateY(${(tiltX * 16 * k).toFixed(2)}deg) rotateX(${(-tiltY * 11 * k).toFixed(2)}deg)`
            : ""
      }
    }

    drawArcs(spacing, R, A, lead)

    for (let g = 0; g < glyphs.length; g++) {
      const el = glyphs[g]
      const a = glow * (0.55 + 0.45 * Math.sin(time * 3 + g * 1.7))
      if (a > 0.01 && el.dataset.on !== "1") {
        // Nové slovo a místo při každém probliknutí.
        el.dataset.on = "1"
        el.textContent = words[(g * 3 + Math.floor(time * 7)) % words.length] ?? ""
        el.style.left = `${(8 + ((g * 37 + Math.floor(time * 13)) % 84)).toFixed(0)}%`
        el.style.top = `${(g % 2 ? 14 : 72) + ((g * 11) % 12)}%`
      } else if (a <= 0.01) {
        el.dataset.on = ""
      }
      el.style.opacity = a > 0.01 ? a.toFixed(3) : "0"
    }
  }

  function wake() {
    window.clearTimeout(autoTimer)
    if (!raf && !destroyed) raf = requestAnimationFrame(frame)
  }

  /* ── vstupy ─────────────────────────────────────────────────── */
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || press) return
    press = { id: event.pointerId, x: event.clientX, s0: s + pendingTravel, moved: false, lastX: event.clientX, lastT: time, vx: 0 }
    pendingTravel = 0
    velocity = 0
    wake()
  }
  const onPointerMove = (event: PointerEvent) => {
    const rect = root.getBoundingClientRect()
    pointer.inside = true
    pointer.nx = clamp(((event.clientX - rect.left) / rect.width) * 2 - 1, -1, 1)
    pointer.ny = clamp(((event.clientY - rect.top) / rect.height) * 2 - 1, -1, 1)
    if (press && press.id === event.pointerId) {
      const dx = event.clientX - press.x
      if (!press.moved && Math.abs(dx) > 6) {
        press.moved = true
        root.setAttribute("data-drag", "")
      }
      if (press.moved) {
        const spacing = cardW * GAP * 0.62
        s = press.s0 - dx / spacing
        const dtp = Math.max(time - press.lastT, 1 / 120)
        const vx = (event.clientX - press.lastX) / dtp
        press.vx = press.vx * 0.6 + vx * 0.4
        press.lastX = event.clientX
        press.lastT = time
      }
    }
    wake()
  }
  const endPress = (event: PointerEvent) => {
    if (!press || press.id !== event.pointerId) return
    if (press.moved) {
      const spacing = cardW * GAP * 0.62
      velocity = clamp(-press.vx / spacing, -8, 8)
      draggedAt = time
      root.removeAttribute("data-drag")
    }
    press = null
    wake()
  }
  const onLeave = () => {
    pointer.inside = false
    wake()
  }
  const onWheel = (event: WheelEvent) => {
    event.preventDefault()
    const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 400 : 1
    const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * unit
    const now = performance.now()
    wheelAt = time
    if (!detail) {
      // Jen prstenec: kolečko jede plynule jako běžný scroll (o kolik se točí,
      // o tolik řada ujede), po zastavení dojede na nejbližší kartu (frame).
      const spacing = cardW * GAP * 0.62
      // ~300 px kolečka (tři zářezy myši) = jedna karta
      pendingTravel = clamp(pendingTravel + delta / (spacing * 0.6), -2.5, 2.5)
      velocity = 0
      wheelAcc = 0
      wheelFree = true
      // šustnutí nejvýš jednou za 280 ms, ne s každou událostí kolečka
      if (now > wheelLock && Math.abs(delta) > 2) {
        wheelLock = now + 280
        sfx.modal(() => sfx.whoosh(delta > 0 ? 1 : -1, 0.3, 0.1))
      }
      wake()
      return
    }
    // Otevřené údaje člena: jedno gesto = jeden člen dál / zpět. Doběh
    // setrvačnosti trackpadu drží zámek, ať gesto nepřeskočí víc lidí.
    if (now < wheelLock) {
      wheelLock = Math.max(wheelLock, now + 160)
      return
    }
    wheelAcc += delta
    if (Math.abs(wheelAcc) < 24) return
    const dir = wheelAcc > 0 ? 1 : -1
    wheelAcc = 0
    wheelLock = now + 650
    // dojet na sousední celou kartu (od nejbližšího cíle, ne od rozjeté polohy)
    pendingTravel = clamp(Math.round(s + pendingTravel) + dir - s, -1.5, 1.5)
    velocity = 0
    sfx.modal(() => sfx.whoosh(dir, 0.45, 0.14))
    wake()
  }

  root.addEventListener("pointerdown", onPointerDown)
  window.addEventListener("pointermove", onPointerMove)
  window.addEventListener("pointerup", endPress)
  window.addEventListener("pointercancel", endPress)
  root.addEventListener("pointerleave", onLeave)
  root.addEventListener("wheel", onWheel, { passive: false })

  render()
  cb.onIndex(0)
  reported = 0
  wake()

  return {
    step: (direction) => travelTo(current() + direction),
    goTo: (index) => travelTo(index),
    press: (index) => {
      if (time - draggedAt < 0.25) return
      if (index === current() && Math.abs(pendingTravel) < 0.5) cb.onPick(index)
      else travelTo(index)
    },
    setDetail: (on) => {
      detail = on
      panelLeft = panel ? panel.offsetLeft : 0
      wake()
    },
    destroy: () => {
      destroyed = true
      cancelAnimationFrame(raf)
      window.clearTimeout(autoTimer)
      ro.disconnect()
      root.removeEventListener("pointerdown", onPointerDown)
      window.removeEventListener("pointermove", onPointerMove)
      window.removeEventListener("pointerup", endPress)
      window.removeEventListener("pointercancel", endPress)
      root.removeEventListener("pointerleave", onLeave)
      root.removeEventListener("wheel", onWheel)
    },
  }
}
