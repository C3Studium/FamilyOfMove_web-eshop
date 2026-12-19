/**
 * FX engine — jedno místo, které rozhoduje, kolik animace tenhle stroj dostane.
 *
 * Bez Reactu a bez Next.js (kvůli pozdějšímu přenesení do ValeCMS); React vazby
 * jsou v `./react`, skript před prvním vykreslením v `./boot`.
 *
 * Režimy (od nejbohatšího):
 *
 *   high     všechno v plné kvalitě (16 GB, i7 / Ryzen 7 / M1 a výš)
 *   default  odlehčená verze (8 GB, nebo třída i5): interaktivní 3D zůstává, pozadí
 *            jako snímek, filmy jako fotka, bez létajícího míčku, glitche jen
 *            při najetí, bez blur / blend / zrna — jako telefon, ale velká plocha
 *   lite     totéž + lehčí „mid" animace (4 GB, i3, 8 GB a zároveň i5, špatná síť)
 *   static   žádný pohyb (jen ručně, `?fx=static`)
 *
 * Pravidla klienta (12. 12. 2026): plynulé věci stabilně 60 snímků, pozadí nikdy
 * pod 24 — slabší stroj nedostane méně snímků, ale méně práce. 3D „O nás" drží
 * kvalitu ve všech režimech kromě `static`.
 *
 * Odkud režim je:
 *   1. cookie `fom_fx` (skript v <head> ho nastaví ještě před prvním vykreslením),
 *   2. jinak detekce: GPU, jádra, paměť, krátký test výkonu ve volné chvíli,
 *   3. za běhu hlídač snímků (`reportFrame` z motion/ticker): když stroj
 *      nedrží 60, režim klesne o stupeň — hned, bez obnovení stránky — a zapíše
 *      se do cookie na den, při opravdu pomalém běhu na 14 dní (silný stroj nejvýš na `default`).
 *   `?fx=high|default|lite|static` vynutí režim (cookie), `?fx=auto` ho vrátí
 *   detekci, `?fx=hud` ukáže panel s režimem a snímky (jen
 *   přihlášenému správci Studia; při vývoji každému).
 */

export type FxMode = "high" | "default" | "lite" | "static"
export type FxKind = "3d" | "2d" | "svg" | "image" | "css"
export type FxWeight = "heavy" | "mid" | "low"
/** Co má animace v daném režimu vykreslit. */
export type FxLevel = "full" | "preset" | "fallback"
export type FxSource = "boot" | "detect" | "monitor" | "user"

export const MODES: readonly FxMode[] = ["high", "default", "lite", "static"]
export const FX_COOKIE = "fom_fx"
/** Zvýšit, když se změní detekce — stará cookie se pak zahodí a měří se znovu. */
export const FX_VERSION = 5

export type FxState = {
  mode: FxMode
  source: FxSource
  /** jedno slovo pro diagnostiku (`<html data-fx-why>`, panel) */
  reason: string
  /** výsledek testu výkonu (ms, menší = rychlejší), když proběhl */
  bench?: number
  gpu?: string
  /**
   * Nejnižší režim, kam smí hlídač snímků stroj poslat. Silný stroj (vlastní
   * grafika / Apple / 12+ vláken s rychlým testem) má `default`: jedno trhnutí při
   * načítání ho nesmí odsoudit k ploché verzi. Bez hodnoty = `lite`.
   */
  floor?: FxMode
}

const rank = (m: FxMode) => MODES.indexOf(m)
/** `a` je stejně nebo méně bohatý režim než `b`. */
export const atMost = (a: FxMode, b: FxMode) => rank(a) >= rank(b)

let state: FxState = { mode: "default", source: "boot", reason: "ssr" }
const listeners = new Set<(s: FxState) => void>()

/** Na klientovi engine nastartuje při prvním dotazu (cookie se čte synchronně). */
export const getFx = () => {
  if (!started && typeof window !== "undefined") initFx()
  return state
}
export const fxMode = () => getFx().mode

export function onFx(fn: (s: FxState) => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/* ── cookie ───────────────────────────────────────────────────────────── */

/** `3.lite.monitor.default` — verze, režim, odkud, (podlaha hlídače). */
export function readCookie(): { mode: FxMode; source: FxSource; floor?: FxMode } | null {
  if (typeof document === "undefined") return null
  const m = document.cookie.match(/(?:^|;\s*)fom_fx=(\d+)\.(high|default|lite|static)\.(\w+)(?:\.(high|default|lite))?/)
  if (!m || Number(m[1]) !== FX_VERSION) return null
  return { mode: m[2] as FxMode, source: (m[3] as FxSource) || "detect", floor: m[4] as FxMode | undefined }
}

/**
 * Detekce a ruční volba platí půl roku. Snížení od hlídače jen den: zpomalení
 * bývá chvilkové (jiná záložka, aktualizace, přehrávání videa) a další den se
 * stroj změří znovu, místo aby zůstal na horší verzi navždy. Když stroj nedal ani
 * polovinu snímků (`sure`), chvilka to není — 14 dní, ať se neseká každý den znovu.
 */
function writeCookie(mode: FxMode, source: FxSource, sure = false) {
  try {
    const secure = location.protocol === "https:" ? "; Secure" : ""
    const age = 60 * 60 * 24 * (source !== "monitor" ? 180 : sure ? 14 : 1)
    const floor = state.floor ? `.${state.floor}` : ""
    document.cookie = `${FX_COOKIE}=${FX_VERSION}.${mode}.${source}${floor}; Path=/; Max-Age=${age}; SameSite=Lax${secure}`
  } catch {
    /* cookies vypnuté — režim platí aspoň pro tuhle stránku */
  }
}

export function clearCookie() {
  try {
    document.cookie = `${FX_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
  } catch {}
}

/* ── stav na <html> (pro CSS) ─────────────────────────────────────────── */

function stamp() {
  if (typeof document === "undefined") return
  const root = document.documentElement
  root.dataset.fxMode = state.mode
  root.dataset.fxWhy = `${state.source}:${state.reason}`
}

/** Nastavit režim. `persist` = zapsat do cookie (detekce, hlídač, ruční volba). */
export function setFx(mode: FxMode, source: FxSource, reason: string, extra?: Partial<FxState>, persist = true, sure = false) {
  const changed = mode !== state.mode
  state = { ...state, ...extra, mode, source, reason }
  stamp()
  if (persist) writeCookie(mode, source, sure)
  if (changed || source !== "boot") listeners.forEach((fn) => fn(state))
}

/** O stupeň níž — nejvýš na podlahu stroje (`lite`, silný stroj `default`); `static` jen ručně. */
export function demoteFx(reason: string, sure = false): FxMode {
  if (state.source === "user") return state.mode
  const floor = rank(state.floor ?? "lite")
  if (rank(state.mode) >= floor) return state.mode
  const next = MODES[Math.min(floor, rank(state.mode) + 1)]
  if (next !== state.mode) setFx(next, "monitor", reason, undefined, true, sure)
  return next
}

/* ── pravidla pro jednotlivé animace ──────────────────────────────────── */

export type FxSpec = {
  kind: FxKind
  weight: FxWeight
  /**
   * Nosná část webu (3D „O nás"): plná kvalita ve všech režimech kromě `static`.
   */
  essential?: boolean
  /** Vlastní hranice: pod tímhle režimem (méně bohatým) jen záložní podoba. */
  offBelow?: FxMode
  /** Má lehčí předvolbu (props pro `default` / `lite`). */
  hasPreset?: boolean
}

/**
 * Co má animace v režimu `mode` vykreslit.
 *
 *            high   default   lite       static
 *   heavy    full   preset    fallback   fallback
 *   mid      full   full      preset     fallback
 *   low      full   full      full       fallback
 *
 * „preset" bez předvolby = fallback. Pod high je web odlehčený jako na telefonu
 * (klient 13. 12. 2026): pozadí jako snímek, filmy jako fotka, bez létajícího
 * míčku, glitche jen při najetí. Interaktivní 3D (`essential`, prstenec „O nás")
 * zůstává všude.
 */
export function levelFor(spec: FxSpec, mode: FxMode = state.mode): FxLevel {
  if (mode === "static") return "fallback"
  if (spec.essential) return "full"
  if (spec.offBelow && rank(mode) > rank(spec.offBelow)) return "fallback"
  if (spec.weight === "heavy") {
    if (mode === "high") return "full"
    if (mode === "default") return spec.hasPreset ? "preset" : "fallback"
    return "fallback"
  }
  if (spec.weight === "mid") {
    if (mode !== "lite") return "full"
    return spec.hasPreset ? "preset" : "fallback"
  }
  return "full"
}

/* ── registr (panel, měření) ──────────────────────────────────────────── */

export type FxEntry = { name: string; spec: FxSpec; level: FxLevel }
const registry = new Map<symbol, FxEntry>()
const regListeners = new Set<() => void>()

export function registerFx(name: string, spec: FxSpec, level: FxLevel) {
  const key = Symbol(name)
  registry.set(key, { name, spec, level })
  regListeners.forEach((fn) => fn())
  return {
    update(level: FxLevel) {
      const e = registry.get(key)
      if (e && e.level !== level) {
        e.level = level
        regListeners.forEach((fn) => fn())
      }
    },
    remove() {
      registry.delete(key)
      regListeners.forEach((fn) => fn())
    },
  }
}

export const listFx = () => Array.from(registry.values())
export function onRegistry(fn: () => void) {
  regListeners.add(fn)
  return () => {
    regListeners.delete(fn)
  }
}

/* ── hlídač snímků ────────────────────────────────────────────────────── */

/**
 * Volá ho společný čas (motion/ticker) v každém snímku, kdy se něco hýbe.
 *
 * Cíl je stabilních 60: snímek nad 25 ms (pod 40 fps) je „pomalý". Okno ~1,5 s;
 * když je pomalých víc než pětina (nebo medián nad 20 ms) dvakrát za sebou,
 * režim klesne o stupeň. Medián nad 30 ms (pod ~33 fps) je jasný hned: stačí jedno
 * okno, na pomalém stroji by dvě trvala přes deset vteřin sekání. Po změně režimu 3 s klid (stránka se přestavuje).
 * Okno na pozadí / bez fokusu a načítání stránky se nepočítají.
 */
const SLOW_MS = 25
const CRAWL_MS = 30
const WINDOW = 90
const STRIKES = 2
const LOAD_GRACE_MS = 4000
const AFTER_CHANGE_MS = 3000
let quietUntil = -1
let samples: number[] = []
let strikes = 0
const stats = { fps: 0, p50: 0, slowPct: 0, windows: 0 }
export const frameStats = () => stats

export function reportFrame(dt: number, now: number) {
  if (quietUntil < 0) quietUntil = now + LOAD_GRACE_MS
  if (now < quietUntil || dt > 250 || dt <= 0) return
  if (document.hidden || !document.hasFocus()) return
  samples.push(dt)
  if (samples.length < WINDOW) return
  const sorted = [...samples].sort((a, b) => a - b)
  const p50 = sorted[sorted.length >> 1]
  const slow = samples.filter((d) => d > SLOW_MS).length / samples.length
  const total = samples.reduce((a, b) => a + b, 0)
  stats.fps = Math.round((samples.length / total) * 1000)
  stats.p50 = Math.round(p50 * 10) / 10
  stats.slowPct = Math.round(slow * 100)
  stats.windows++
  samples = []
  if (slow > 0.2 || p50 > 20) {
    const crawl = p50 > CRAWL_MS
    strikes += crawl ? STRIKES : 1
    if (strikes >= STRIKES) {
      strikes = 0
      const before = state.mode
      const after = demoteFx(`frames-${stats.fps}fps`, crawl)
      if (after !== before) quietUntil = now + AFTER_CHANGE_MS
    }
  } else strikes = 0
}

/* ── detekce ──────────────────────────────────────────────────────────── */

type GpuInfo = { renderer: string; tier: "software" | "weak" | "integrated" | "discrete" | "apple" | "unknown" }

function readGpu(): GpuInfo {
  let canvas: HTMLCanvasElement | null = null
  let gl: WebGLRenderingContext | null = null
  try {
    canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    gl = (canvas.getContext("webgl2") || canvas.getContext("webgl")) as WebGLRenderingContext | null
    if (!gl) return { renderer: "", tier: "software" }
    const dbg = gl.getExtension("WEBGL_debug_renderer_info")
    const r = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || "")
    const tier: GpuInfo["tier"] = /swiftshader|llvmpipe|software|basic render|microsoft basic/i.test(r)
      ? "software"
      : /nvidia|geforce|rtx|gtx|quadro|radeon (rx|pro)|\brx \d{3,4}\b|\barc\b/i.test(r)
        ? "discrete"
        : /apple\s?(m\d|gpu)/i.test(r)
          ? "apple"
          : /\bgma\b|hd graphics\s*(2000|2500|3000|4000|4400|4600|5[0-9]{2})\b|mali-?4|adreno.*\b[2-5]\d{2}\b|powervr|videocore/i.test(r)
            ? "weak"
            : /intel|uhd|iris|radeon(\(tm\))? graphics|vega|amd/i.test(r)
              ? "integrated"
              : "unknown"
    return { renderer: r.replace(/ANGLE \(|\)$|Direct3D.*$/g, "").trim().slice(0, 60), tier }
  } catch {
    return { renderer: "", tier: "unknown" }
  } finally {
    ;(gl?.getExtension("WEBGL_lose_context") as { loseContext(): void } | null)?.loseContext()
    if (canvas) canvas.width = canvas.height = 0
  }
}

/**
 * Krátký test hlavního vlákna: práce, jakou dělá web ve snímku — výpočty,
 * objekty, řetězce, kreslení cest do plátna. Měří se třikrát, platí nejrychlejší
 * (jedna rušená chvíle stroj neodsoudí). Kalibrace (Edge, 12. 12. 2026, desktop
 * 24 vláken): 1× ~6 ms, 2× ~14, 4× ~32, 6× ~60 (zpomalení CPU v DevTools).
 */
function bench(): number {
  const cv = document.createElement("canvas")
  cv.width = cv.height = 256
  const x = cv.getContext("2d")
  let best = Infinity
  for (let run = 0; run < 3; run++) {
    const t0 = performance.now()
    let acc = 0
    const arr: { a: number; b: string }[] = []
    for (let i = 0; i < 160000; i++) {
      acc += Math.sin(i * 0.01) * Math.sqrt(i)
      if (i % 8 === 0) arr.push({ a: acc, b: (i & 255).toString(16) })
    }
    arr.sort((p, q) => p.a - q.a)
    if (x) {
      for (let i = 0; i < 1600; i++) {
        x.beginPath()
        x.moveTo((i * 7) % 256, (i * 13) % 256)
        x.lineTo((i * 17) % 256, (i * 3) % 256)
        x.stroke()
      }
    }
    best = Math.min(best, performance.now() - t0 + (acc > 1e300 ? 1 : 0))
  }
  cv.width = cv.height = 0
  return Math.round(best * 10) / 10
}

/**
 * Prahy testu (ms, kalibrace výš). FAST ≈ i7 / Ryzen 7 / M1 a výš (do ~3× pomalejší
 * než silný desktop), SLOW ≈ i3 a slabší (5× a víc). Mezi nimi = třída i5.
 */
const BENCH_FAST = 18
const BENCH_SLOW = 45

/** Paměť (GB), od které je stroj v pořádku — klient: „16 GB je pořád dobré, 8 GB ne". */
const MEM_OK = 16

type Net = { saveData?: boolean; effectiveType?: string; downlink?: number; addEventListener?: (t: string, fn: () => void) => void }
const connection = () => (navigator as Navigator & { connection?: Net }).connection

/**
 * Špatné připojení: úsporný režim dat, odhad 2G/3G, nebo propustnost pod 1,5 Mb/s.
 * Prohlížeče bez Network Information API (Firefox, Safari) ho nehlásí — tam nic.
 * Platí jen pro tuhle návštěvu (síť se mění), do cookie se neukládá.
 */
export function badNetwork(): string | null {
  const c = connection()
  if (!c) return null
  if (c.saveData) return "save-data"
  if (c.effectiveType && /^(slow-2g|2g|3g)$/.test(c.effectiveType)) return `net-${c.effectiveType}`
  if (typeof c.downlink === "number" && c.downlink > 0 && c.downlink < 1.5) return "net-slow"
  return null
}

/**
 * Detekce bez cookie — jen dvě věci rozhodují (klient 13. 12. 2026):
 *
 *   1. slabý stroj: 8 GB paměti a méně, procesor třídy i5 a slabší → nižší režim
 *      (16 GB a i7 / Ryzen 7 / M1 a výš = plná verze, ať je grafika jakákoli),
 *   2. špatné připojení → `lite` (viz `badNetwork`, řeší initFx za běhu).
 *
 *   high      paměť ≥ 16 GB (nebo neznámá) a rychlý test (i7 a výš)
 *   default   8 GB, nebo test třídy i5, nebo do 8 vláken
 *   lite      8 GB a zároveň test třídy i5 (úvodní stránka tam v `default` nedala
 *             30 snímků, v `lite` ano — 17. 12. 2026), 4 GB a méně, do 4 vláken, test třídy i3, nebo bez grafiky (software)
 *
 * Paměť: Chromium (Chrome, Edge, Vivaldi, Opera) ji dnes hlásí skutečně (až 32);
 * Firefox a Safari vůbec — tam rozhoduje test a počet vláken. 8 GB = vždy nižší
 * režim, i s rychlým procesorem (klient).
 *
 * Telefony a tablety (klient: „jsou v pořádku") `default` jako dřív.
 * Systémové „omezit animace" se záměrně nečte (MotionPreferenceProvider:
 * reducedMotion="never"); `static` je jen ruční `?fx=static`.
 */
export function detect(): FxState {
  const nav = navigator as Navigator & { deviceMemory?: number }
  if (matchMedia("(hover: none) and (pointer: coarse)").matches) return { mode: "default", source: "detect", reason: "touch" }
  const cores = nav.hardwareConcurrency || 0
  const mem = nav.deviceMemory || 0
  const gpu = readGpu()
  const b = bench()
  const base = { source: "detect" as const, bench: b, gpu: gpu.renderer }
  // Bez grafické karty (software) se nic z webu plynule nevykreslí — to je slabý stroj.
  if (gpu.tier === "software") return { ...base, mode: "lite", reason: "gpu-software" }
  if ((mem > 0 && mem <= 4) || (cores > 0 && cores <= 4) || b > BENCH_SLOW)
    return { ...base, mode: "lite", reason: mem > 0 && mem <= 4 ? `mem-${mem}gb` : b > BENCH_SLOW ? "cpu-i3" : `cpu-${cores}t` }
  const fast = b <= BENCH_FAST
  if (mem > 0 && mem < MEM_OK && !fast) return { ...base, mode: "lite", reason: `mem-${mem}gb-i5` }
  if (mem > 0 && mem < MEM_OK) return { ...base, mode: "default", reason: `mem-${mem}gb` }
  if (!fast) return { ...base, mode: "default", reason: "cpu-i5" }
  if (cores > 0 && cores <= 8) return { ...base, mode: "default", reason: `cpu-${cores}t` }
  // Silný stroj: plná verze a hlídač snímků ho nesníží (jen ruční volba).
  return { ...base, mode: "high", reason: mem ? `ok-${mem}gb` : "ok", floor: "high" }
}

/* ── start ────────────────────────────────────────────────────────────── */

let started = false

/**
 * Spustit engine (jednou, na klientovi). Režim z <head> skriptu / cookie platí
 * hned; bez cookie proběhne detekce ve volné chvíli po načtení a výsledek se uloží.
 */
export function initFx() {
  if (started || typeof window === "undefined") return
  started = true
  const q = new URLSearchParams(location.search).get("fx")
  if (q && (MODES as readonly string[]).includes(q)) {
    setFx(q as FxMode, "user", "query")
    return
  }
  if (q === "auto") clearCookie()
  const c = q === "auto" ? null : readCookie()
  if (c) {
    setFx(c.mode, c.source, "cookie", { floor: c.floor }, false)
    watchNetwork()
    return
  }
  // Do detekce zatím rozumný výchozí režim podle dotyku (bez zápisu do cookie).
  const touch = matchMedia("(hover: none) and (pointer: coarse)").matches
  setFx("default", "boot", touch ? "touch" : "pending", undefined, false)
  const run = () => {
    const d = detect()
    // Hlídač mohl mezitím režim snížit — detekce ho nezvedne.
    const mode = atMost(state.mode, d.mode) && state.source === "monitor" ? state.mode : d.mode
    setFx(mode, d.source, d.reason, { bench: d.bench, gpu: d.gpu, floor: d.floor })
    watchNetwork()
  }
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback
  if (document.readyState === "complete") setTimeout(() => (ric ? ric(run, { timeout: 2000 }) : run()), 300)
  else window.addEventListener("load", () => setTimeout(() => (ric ? ric(run, { timeout: 2000 }) : run()), 300), { once: true })
}

/**
 * Špatné připojení sníží režim na `lite` jen pro tuhle návštěvu (bez zápisu do
 * cookie — stroj se tím nemění). Když se síť zlepší, vrátí se režim stroje.
 */
let hwMode: FxMode | null = null
let netWatched = false
function watchNetwork() {
  const apply = () => {
    const net = badNetwork()
    if (state.source === "user") return
    if (net && !atMost(state.mode, "lite")) {
      hwMode = state.mode
      setFx("lite", state.source, net, undefined, false)
    } else if (!net && hwMode) {
      const back = hwMode
      hwMode = null
      setFx(back, state.source, "net-ok", undefined, false)
    }
  }
  apply()
  if (netWatched) return
  netWatched = true
  connection()?.addEventListener?.("change", apply)
}
