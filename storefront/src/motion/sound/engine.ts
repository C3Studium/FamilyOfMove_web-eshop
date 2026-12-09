/**
 * Zvuky webu — syntéza přes Web Audio, žádné soubory.
 *
 * Každý zvuk je krátký, TICHÝ a co nejvěrnější „předmět": cvaknutí
 * spínače, papír přiložený na zeď, odlupovaná páska (řada drobných
 * prasknutí), gumový míček, závan vzduchu, fixa, štětec, výpadek kazety.
 * Základ je růžový šum (teplejší než bílý) přes filtry, krátké přechodové
 * „ťuky" a malá syntetická místnost (dozvuk) — zvuky pak sedí v prostoru
 * místo pípání. Každé přehrání se lehce liší (výška, barva, síla), ať to
 * nezní strojově. Žádné čtvercové vlny ani tónové sweepy.
 *
 * Pravidla:
 *   · ve výchozím stavu ZAPNUTO (3. 12. 2026); vypíná se přepínačem v hlavičce
 *     (SoundSwitch), volba v localStorage `fom-sound`. Prohlížeč pustí zvuk až
 *     po prvním gestu — do té doby stav "wait" a nápověda v oponě.
 *   · tiše, ale slyšitelně: dřív hlavní hlasitost 0,24 — cvaknutí mělo špičku
 *     −43 dBFS, na reproduktorech notebooku neslyšné (měřeno 4. 12. 2026).
 *     Teď 0,7 + omezovač (měřeno: cvaknutí −21 dBFS, nejhlasitější −14 dBFS).
 *   · omezení hustoty: stejný zvuk nejvýš jednou za `gap` ms (glitch 90,
 *     skok 60 …), ať se z rychlého scrollu nestane kulomet.
 *   · skrytá záložka = ticho.
 *   · prohlížeč pustí zvuk až po gestu (klik, klávesa). Kontext se probouzí
 *     jen z gesta (`unlock`) a zvuky, které přijdou, dokud spí, se ZAHODÍ —
 *     jinak by se nahromadily a po prvním kliknutí zazněly všechny naráz.
 *     Po dřívější interakci s webem (obnovení, odkaz) smí hrát hned, i opona.
 *   · plánuje se s předstihem LEAD, ať vytížený snímek neusekne začátek zvuku.
 *   · čerstvý kontext chvíli (GRACE) hlásí „suspended", i když smí hrát —
 *     zvuky z té chvíle jdou do vlastní sběrnice; když se do konce GRACE
 *     nerozběhl (prohlížeč blokuje), sběrnice se odpojí a nic se nenahromadí.
 *   · stav pro UI: `sfx.state` = "off" | "wait" (zapnuto, čeká na klik) | "live".
 *   · měřák (4. 12. 2026): za kompresorem je AnalyserNode — `sfx.levels()`
 *     čte, co OPRAVDU odchází do reproduktorů, a `sfx.onPlay` hlásí každý
 *     naplánovaný zvuk. Ikona v hlavičce tak poskočí jen při skutečném zvuku.
 *   · kontrola: po zvuku se ověří, že kontext běží a jeho hodiny jdou; když
 *     „běží", ale hodiny stojí (uspání, výměna sluchátek), kontext se postaví
 *     znovu. Když neběží, UI se vrátí do "wait" (klik ho probudí).
 *
 * Volání odkudkoli: `sfx.slap()`, `sfx.glitch("echo")` … — bez zapnutí jsou
 * to prázdné funkce (žádná práce navíc).
 */

export const SOUND_KEY = "fom-sound"

type Tier = "focus" | "echo" | "dust"

let ctx: AudioContext | null = null
let master: GainNode | null = null
/** Měřák výstupu (za kompresorem, před reproduktory). */
let analyser: AnalyserNode | null = null
let freq: Uint8Array<ArrayBuffer> | null = null
const playListeners = new Set<() => void>()
let verifyAt = 0
/** Sběrnice, do které jdou zvuky (viz GRACE). */
let bus: GainNode | null = null
/** Do kdy (performance.now) smí čerstvý kontext přijímat zvuky, i když ještě neběží. */
let graceUntil = 0
const GRACE = 450
let noiseBuf: AudioBuffer | null = null
/** Růžový šum (teplejší, „vzduch" a papír). */
let pinkBuf: AudioBuffer | null = null
/** Dozvuk malé místnosti (posílá se do něj jen kousek). */
let room: ConvolverNode | null = null
let enabled = false
/** Probouzí se z gesta — zvuky z téhož gesta se smí naplánovat. */
let unlocking = false
let gestures = false
/** Předstih plánování (s). */
const LEAD = 0.025
const last: Record<string, number> = {}
const listeners = new Set<(on: boolean) => void>()
export type SoundState = "off" | "wait" | "live"
const stateListeners = new Set<(st: SoundState) => void>()
const stateNow = (): SoundState => (!enabled ? "off" : ctx?.state === "running" ? "live" : "wait")
const emit = () => {
  const st = stateNow()
  stateListeners.forEach((fn) => fn(st))
}

const R = Math.random

function ensure(): AudioContext | null {
  if (typeof window === "undefined") return null
  if (!ctx) {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) return null
    ctx = new AC({ latencyHint: "interactive" })
    const comp = ctx.createDynamicsCompressor()
    comp.threshold.value = -20
    comp.knee.value = 12
    comp.ratio.value = 3
    comp.attack.value = 0.004
    comp.release.value = 0.15
    // jemné oříznutí hloubek a výšek: nic nehučí ani nesyčí
    const hp = ctx.createBiquadFilter()
    hp.type = "highpass"
    hp.frequency.value = 55
    const lp = ctx.createBiquadFilter()
    lp.type = "lowpass"
    lp.frequency.value = 9500
    master = ctx.createGain()
    master.gain.value = 0.7
    master.connect(hp)
    hp.connect(lp)
    lp.connect(comp)
    analyser = ctx.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.5
    analyser.minDecibels = -96
    analyser.maxDecibels = -30
    freq = new Uint8Array(analyser.frequencyBinCount)
    // dorovnání hlasitosti za kompresorem a omezovač proti přebuzení
    const makeup = ctx.createGain()
    makeup.gain.value = 1.1
    const limit = ctx.createDynamicsCompressor()
    limit.threshold.value = -9
    limit.knee.value = 0
    limit.ratio.value = 20
    limit.attack.value = 0.002
    limit.release.value = 0.08
    comp.connect(makeup)
    makeup.connect(limit)
    limit.connect(analyser)
    analyser.connect(ctx.destination)
    // místnost: 0,35 s klesajícího šumu (tlumeného), poslat ~10 %
    room = ctx.createConvolver()
    const len = Math.round(ctx.sampleRate * 0.35)
    const ir = ctx.createBuffer(2, len, ctx.sampleRate)
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch)
      let lpS = 0
      for (let i = 0; i < len; i++) {
        lpS += 0.35 * ((R() * 2 - 1) - lpS)
        d[i] = lpS * Math.pow(1 - i / len, 3.2)
      }
    }
    room.buffer = ir
    const wet = ctx.createGain()
    wet.gain.value = 0.55
    room.connect(wet)
    wet.connect(master)
    bus = ctx.createGain()
    bus.connect(master)
    graceUntil = performance.now() + GRACE
    ctx.onstatechange = emit
    // Nerozběhl se (blokováno do gesta): zvuky z čekání zahodit.
    window.setTimeout(() => {
      if (!ctx || ctx.state === "running" || !master) return
      bus?.disconnect()
      bus = ctx.createGain()
      bus.connect(master)
      emit()
    }, GRACE + 20)
    // 1 s bílého šumu — zdroj pro všechno „papírové"
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
    const d = noiseBuf.getChannelData(0)
    for (let i = 0; i < d.length; i++) d[i] = R() * 2 - 1
    // růžový šum (Paul Kellet, zkrácená verze)
    pinkBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
    const pk = pinkBuf.getChannelData(0)
    let b0 = 0
    let b1 = 0
    let b2 = 0
    for (let i = 0; i < pk.length; i++) {
      const w = R() * 2 - 1
      b0 = 0.99765 * b0 + w * 0.099046
      b1 = 0.963 * b1 + w * 0.2965164
      b2 = 0.57 * b2 + w * 1.0526913
      pk[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2
    }
  }
  return ctx
}

/** Zahodit kontext a postavit nový (zaseknuté hodiny). */
function rebuild() {
  const old = ctx
  ctx = null
  master = null
  bus = null
  room = null
  analyser = null
  freq = null
  if (old) {
    old.onstatechange = null
    void old.close().catch(() => undefined)
  }
  if (enabled) ensure()
  emit()
}

/**
 * Hraje to opravdu? Chvíli po zvuku: kontext neběží → UI zpět na "wait";
 * běží, ale hodiny stojí → nový kontext. Nejvýš jednou za 2 s.
 */
function verify(c: AudioContext) {
  const now = performance.now()
  if (now - verifyAt < 2000) return
  verifyAt = now
  const t0 = c.currentTime
  window.setTimeout(() => {
    if (ctx !== c || !enabled) return
    if (c.state === "running" && c.currentTime - t0 < 0.1) rebuild()
    else emit()
  }, 400)
}

/** Probudit kontext — jen z gesta uživatele (jinak to prohlížeč odmítne). */
function unlock() {
  const c = ensure()
  if (!c || c.state === "running" || unlocking) return
  unlocking = true
  c.resume()
    .catch(() => undefined)
    .finally(() => {
      unlocking = false
    })
}

/** Gesta na dokumentu probouzí kontext (jednou nainstalovat). */
function listen() {
  if (gestures || typeof document === "undefined") return
  gestures = true
  const wake = () => {
    if (enabled) unlock()
  }
  for (const ev of ["pointerdown", "keydown", "touchend"]) document.addEventListener(ev, wake, { capture: true, passive: true })
}

/**
 * Okna přes celou obrazovku (O nás, člen týmu): dokud je některé otevřené,
 * stránka pod ním mlčí (míčky, nástěnka, glitche, kapitoly) a hraje jen
 * okno — jeho zvuky jdou přes `sfx.modal(() => …)`. Po zavření stránka zase
 * zní. Počítadlo: okno nad oknem se nepřebije.
 */
let modals = 0
let fromModal = false

/** Smí zvuk zaznít? (zapnuto, viditelná záložka, kontext běží, nejvýš jednou za `gap` ms) */
function may(key: string, gap: number) {
  if (!enabled || typeof document === "undefined" || document.hidden) return null
  if (modals > 0 && !fromModal) return null
  const c = ensure()
  // spící kontext: zahodit (nehromadit), probudí ho až gesto
  if (!c || (c.state !== "running" && !unlocking && performance.now() > graceUntil)) return null
  const now = performance.now()
  if (now - (last[key] ?? -1e9) < gap) return null
  last[key] = now
  playListeners.forEach((fn) => fn())
  verify(c)
  return c
}

function noise(c: AudioContext, t: number, dur: number, pink = false) {
  const src = c.createBufferSource()
  src.buffer = pink ? pinkBuf : noiseBuf
  src.loop = true
  src.playbackRate.value = 0.9 + R() * 0.2
  src.start(t, R() * 0.5)
  src.stop(t + dur + 0.05)
  return src
}

function env(c: AudioContext, t: number, peak: number, a: number, d: number) {
  const g = c.createGain()
  g.gain.setValueAtTime(0.0001, t)
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + a)
  g.gain.exponentialRampToValueAtTime(0.0001, t + a + d)
  return g
}

function filter(c: AudioContext, type: BiquadFilterType, f: number, q = 0.8) {
  const b = c.createBiquadFilter()
  b.type = type
  b.frequency.value = f
  b.Q.value = q
  return b
}

/** Prostor: lehké rozmístění do stran (−1…1). */
function pan(c: AudioContext, p: number) {
  const s = c.createStereoPanner()
  s.pan.value = Math.max(-1, Math.min(1, p))
  return s
}

/** Náhodná odchylka ±r (poměrně), ať se opakování liší. */
const vary = (v: number, r = 0.12) => v * (1 + (R() * 2 - 1) * r)

/** Zapojit řetěz do výstupu; `wet` = kolik poslat do místnosti. */
const out = (...nodes: AudioNode[]) => send(0.12, ...nodes)
function send(wet: number, ...nodes: AudioNode[]) {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1])
  const end = nodes[nodes.length - 1]
  end.connect(bus ?? master!)
  if (room && wet > 0 && ctx) {
    const g = ctx.createGain()
    g.gain.value = wet
    end.connect(g)
    g.connect(room)
  }
}

/** Drobné prasknutí (přechod) v čase `t` — základ pásky, kliku, praskotu. */
function crack(c: AudioContext, t: number, vol: number, f: number, p = 0, wet = 0.1) {
  send(wet, noise(c, t, 0.012), filter(c, "bandpass", vary(f, 0.25), 1.6), env(c, t, vol, 0.0008, vary(0.008, 0.4)), pan(c, p))
}

export const sfx = {
  get on() {
    return enabled
  },

  /** Zapnout / vypnout (z přepínače — tedy z gesta, kontext smí vzniknout). */
  set(on: boolean) {
    enabled = on
    try {
      localStorage.setItem(SOUND_KEY, on ? "on" : "off")
    } catch {
      /* soukromé okno */
    }
    if (on) {
      listen()
      unlock()
      sfx.click()
    } else if (ctx && ctx.state === "running") void ctx.suspend()
    listeners.forEach((fn) => fn(on))
    emit()
  },

  /** "off" | "wait" (zapnuto, prohlížeč čeká na klik) | "live". */
  get state(): SoundState {
    return stateNow()
  },

  onState(fn: (st: SoundState) => void) {
    stateListeners.add(fn)
    fn(stateNow())
    return () => void stateListeners.delete(fn)
  },

  /** Načíst uloženou volbu (kontext vznikne až při prvním zvuku po gestu). */
  restore() {
    listen()
    try {
      // výchozí ZAPNUTO — vypne jen uložená volba "off" (přepínač v hlavičce)
      enabled = localStorage.getItem(SOUND_KEY) !== "off"
    } catch {
      enabled = true
    }
    // zapnuto z minula: kontext hned (smí-li prohlížeč hrát, rozběhne se sám)
    if (enabled) ensure()
    listeners.forEach((fn) => fn(enabled))
    emit()
    return enabled
  },

  /** Každý naplánovaný zvuk (pro ikonu v hlavičce). */
  onPlay(fn: () => void) {
    playListeners.add(fn)
    return () => void playListeners.delete(fn)
  },

  /**
   * Skutečná hlasitost výstupu ve 4 pásmech (0…1) do `out`; vrací maximum.
   * 0 = z reproduktorů nic nejde (vypnuto, spící kontext, ticho).
   */
  levels(out: number[]) {
    if (!analyser || !freq || !ctx || ctx.state !== "running") {
      out.fill(0)
      return 0
    }
    analyser.getByteFrequencyData(freq)
    // pásma (při 48 kHz ~190 Hz na koš): hloubky, středy, výšky, šum
    const bands: [number, number][] = [
      [1, 5],
      [5, 14],
      [14, 32],
      [32, 64],
    ]
    let peak = 0
    bands.forEach(([a, b], i) => {
      let m = 0
      for (let k = a; k < b; k++) m = Math.max(m, freq![k])
      out[i] = m / 255
      peak = Math.max(peak, out[i])
    })
    return peak
  },

  subscribe(fn: (on: boolean) => void) {
    listeners.add(fn)
    return () => void listeners.delete(fn)
  },

  /**
   * Otevřelo se okno přes celou obrazovku: zvuky stránky utichnou, dokud se
   * nezavolá vrácená funkce (zavření okna). Volat víckrát je bezpečné.
   */
  muteSite(): () => void {
    modals++
    let done = false
    return () => {
      if (done) return
      done = true
      modals = Math.max(0, modals - 1)
    }
  },

  /** Zvuk z okna (hraje i při `muteSite`): `sfx.modal(() => sfx.whoosh(1))`. */
  modal(fn: () => void) {
    const prev = fromModal
    fromModal = true
    try {
      fn()
    } finally {
      fromModal = prev
    }
  },

  /** Je otevřené okno, které ztlumilo stránku? */
  get muted() {
    return modals > 0
  },  /** Kliknutí: dvojí cvak spínače (stisk + puštění), bez tónu. */
  click() {
    const c = may("click", 40)
    if (!c) return
    const t = c.currentTime + LEAD
    crack(c, t, vary(0.22), 3400, 0, 0.06)
    crack(c, t + vary(0.045, 0.2), vary(0.09), 4600, 0, 0.04)
    // tělo spínače: krátké tupé ťuknutí
    send(0.05, noise(c, t, 0.02, true), filter(c, "lowpass", 900), env(c, t, 0.1, 0.001, 0.012))
  },

  /** Najetí: sotva slyšitelné ťuknutí nehtem. */
  tick() {
    const c = may("tick", 70)
    if (!c) return
    const t = c.currentTime + LEAD
    crack(c, t, vary(0.05, 0.3), 5200, (R() - 0.5) * 0.3, 0.03)
  },

  /** Glitch: výpadek kazety — krátký zašumělý drop s praskotem, ne pípání. */
  glitch(tier: Tier = "echo") {
    const c = may("glitch", tier === "focus" ? 80 : 160)
    if (!c) return
    const t = c.currentTime + LEAD
    const dur = tier === "focus" ? 0.16 : tier === "echo" ? 0.09 : 0.05
    const vol = tier === "focus" ? 0.1 : tier === "echo" ? 0.05 : 0.025
    const p = (R() - 0.5) * 0.5
    // šum pásku, přerušovaný (vypadávající signál)
    const g = c.createGain()
    g.gain.setValueAtTime(0.0001, t)
    const steps = 5 + ((R() * 4) | 0)
    for (let i = 0; i < steps; i++) {
      const a = t + (i * dur) / steps
      g.gain.setTargetAtTime(R() < 0.65 ? vol * (0.5 + R() * 0.5) : 0.0001, a, 0.003)
    }
    g.gain.setTargetAtTime(0.0001, t + dur, 0.01)
    const bp = filter(c, "bandpass", vary(2600, 0.3), 0.7)
    out(noise(c, t, dur + 0.05), bp, g, pan(c, p))
    // pár prasknutí na hranách výpadku
    const n = tier === "focus" ? 4 : tier === "echo" ? 2 : 1
    for (let i = 0; i < n; i++) crack(c, t + R() * dur, vol * 1.6, 3000 + R() * 3000, p, 0.05)
    // tlumené „cuknutí" motoru (jen focus)
    if (tier === "focus") {
      const o = c.createOscillator()
      o.type = "sine"
      o.frequency.setValueAtTime(vary(70), t)
      o.frequency.linearRampToValueAtTime(vary(52), t + dur)
      o.start(t)
      o.stop(t + dur + 0.05)
      out(o, env(c, t, 0.05, 0.01, dur))
    }
  },

  /** Papír přiložený na zeď: měkké plácnutí dlaní (šum, rychlý útlum) + tupý dotek. */
  slap(size = 1, p = 0) {
    const c = may("slap", 70)
    if (!c) return
    const t = c.currentTime + LEAD
    const v = 0.26 * Math.min(1.3, size)
    // papír: širší šum, horní propust, krátké „flap"
    send(0.14, noise(c, t, 0.08, true), filter(c, "bandpass", vary(1700 - size * 300, 0.15), 0.7), env(c, t, vary(v), 0.003, vary(0.06, 0.2)), pan(c, p))
    // dlaň o zeď: tlumený nízký šum (ne tón)
    send(0.1, noise(c, t, 0.06, true), filter(c, "lowpass", vary(260, 0.15), 0.9), env(c, t, v * 1.3, 0.002, 0.05), pan(c, p))
    // jemné zašustění okrajů papíru po dopadu
    send(0.08, noise(c, t + 0.03, 0.1), filter(c, "highpass", 4200), env(c, t + 0.03, v * 0.12, 0.01, 0.08), pan(c, p))
  },

  /** Lepicí páska: přitlačit (hladké tření) nebo odlepit (řada drobných prasknutí). */
  tape(kind: "lay" | "rip" = "rip", p = 0) {
    const c = may("tape-" + kind, 90)
    if (!c) return
    const t = c.currentTime + LEAD
    if (kind === "lay") {
      // prst přejede po pásce
      const len = vary(0.18, 0.2)
      const bp = filter(c, "bandpass", 1400, 0.9)
      bp.frequency.setValueAtTime(vary(1100), t)
      bp.frequency.linearRampToValueAtTime(vary(1900), t + len)
      const g = c.createGain()
      g.gain.setValueAtTime(0.0001, t)
      g.gain.linearRampToValueAtTime(0.06, t + len * 0.3)
      g.gain.linearRampToValueAtTime(0.0001, t + len)
      out(noise(c, t, len, true), bp, g, pan(c, p))
      return
    }
    // odlepování: zrychlující řada prasknutí + lehký šum lepidla
    const len = vary(0.24, 0.15)
    let a = 0
    while (a < len) {
      const k = a / len
      crack(c, t + a, vary(0.09 + 0.06 * k, 0.4), 1800 + 2600 * k, p, 0.08)
      a += vary(0.016 - 0.009 * k, 0.5)
    }
    const g = c.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(0.035, t + len * 0.7)
    g.gain.linearRampToValueAtTime(0.0001, t + len + 0.02)
    out(noise(c, t, len), filter(c, "bandpass", 3200, 1.1), g, pan(c, p))
  },

  /** Fixa po papíře: tiché skřípání v tazích (délka podle textu). */
  write(ms = 500) {
    const c = may("write", 120)
    if (!c) return
    const t = c.currentTime + LEAD
    const dur = Math.min(1.1, Math.max(0.2, ms / 1000))
    const g = c.createGain()
    g.gain.setValueAtTime(0.0001, t)
    let a = 0
    while (a < dur) {
      const st = vary(0.07, 0.4)
      g.gain.setTargetAtTime(vary(0.035, 0.4), t + a, 0.012)
      g.gain.setTargetAtTime(0.0001, t + a + st * 0.75, 0.01)
      a += st
    }
    g.gain.setTargetAtTime(0.0001, t + dur, 0.01)
    const bp = filter(c, "bandpass", vary(2600, 0.1), 1.6)
    out(noise(c, t, dur), bp, g)
  },

  /** Gumový míček: tupé „tup" (nízký šum + krátký tlumený tón); `v` = síla 0–1. */
  hop(v = 0.6, p = 0) {
    const c = may("hop", 60)
    if (!c) return
    const t = c.currentTime + LEAD
    const o = c.createOscillator()
    o.type = "sine"
    const f0 = vary(150 + v * 50, 0.06)
    o.frequency.setValueAtTime(f0, t)
    o.frequency.exponentialRampToValueAtTime(f0 * 0.62, t + 0.05)
    o.start(t)
    o.stop(t + 0.1)
    send(0.12, o, env(c, t, 0.08 + v * 0.14, 0.002, 0.055), pan(c, p))
    // gumový „pláč" povrchu
    send(0.1, noise(c, t, 0.03, true), filter(c, "bandpass", vary(700, 0.15), 2), env(c, t, 0.05 + v * 0.07, 0.001, 0.025), pan(c, p))
  },

  /** Závan vzduchu (kamera, posun): měkký růžový šum přes dolní propust, nahoru (1) / dolů (−1). */
  whoosh(dir = 1, len = 0.6, vol = 0.22) {
    const c = may("whoosh", 260)
    if (!c) return
    const t = c.currentTime + LEAD
    const v = vol * 0.75
    const lp = filter(c, "lowpass", 400, 0.5)
    const lo = vary(dir > 0 ? 280 : 1600, 0.1)
    const hi = vary(dir > 0 ? 1600 : 280, 0.1)
    lp.frequency.setValueAtTime(lo, t)
    lp.frequency.exponentialRampToValueAtTime((lo + hi) / 1.4, t + len * 0.5)
    lp.frequency.exponentialRampToValueAtTime(hi, t + len)
    const g = c.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(v, t + len * 0.5)
    g.gain.exponentialRampToValueAtTime(0.0001, t + len)
    const sp = pan(c, dir * -0.4)
    sp.pan.linearRampToValueAtTime(dir * 0.4, t + len)
    send(0.18, noise(c, t, len, true), lp, g, sp)
  },

  /** Štětec (přetření sekce): suché štětiny po papíře v několika tazích. */
  brush(len = 1) {
    const c = may("brush", 400)
    if (!c) return
    const t = c.currentTime + LEAD
    const bp = filter(c, "bandpass", 2200, 0.6)
    bp.frequency.setValueAtTime(vary(1500), t)
    bp.frequency.linearRampToValueAtTime(vary(2800), t + len * 0.6)
    bp.frequency.linearRampToValueAtTime(vary(1800), t + len)
    const g = c.createGain()
    g.gain.setValueAtTime(0.0001, t)
    const n = 4
    for (let i = 0; i < n; i++) {
      const a = t + (i * len) / n
      g.gain.setTargetAtTime(vary(0.07, 0.25), a, 0.03)
      g.gain.setTargetAtTime(0.012, a + (len / n) * 0.7, 0.04)
    }
    g.gain.setTargetAtTime(0.0001, t + len, 0.05)
    send(0.15, noise(c, t, len + 0.1, true), bp, g)
  },
}
