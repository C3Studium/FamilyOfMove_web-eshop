// Normalizace odpovědí, volání mocku a řádků DB pro celý test.
//
// Vychází z normalizace srovnávacích sad (`checkout-check.mjs` → `normalizer`, `diff`;
// `admin-write-check.mjs` → `blind`, `firstDiff`), jen s jedním rozdílem: obě strany tu
// běží nad VLASTNÍ kopií téhož seedu. Id ze seedu (ULID starší než začátek příběhu) jsou
// proto na obou stranách stejná a nechávají se doslova; nová id (vzniklá v příběhu) se
// nahradí zástupcem podle pořadí, v jakém se v odpovědích objevila (`<order#3>`).

// ULID: 10 znaků čas (ms) + 16 náhodných, Crockford base32.
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
export const ulidTime = (u) => [...u.slice(0, 10)].reduce((t, c) => t * 32 + B32.indexOf(c), 0)
const ID = /\b(?:([a-z][a-z0-9]*(?:_[a-z0-9]+)*)_)?([0-9A-HJKMNP-TV-Z]{26})\b/g
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const TS_KEYS = new Set(["created_at", "updated_at", "deleted_at", "canceled_at", "captured_at", "refunded_at", "shipped_at", "delivered_at", "packed_at",
  "completed_at", "requested_at", "received_at", "confirmed_at", "declined_at", "last_used_at", "revoked_at", "authorized_at", "paid_at", "sent_at", "expires_at",
  "confirmation_sent_at", "last_login_at", "applied_at", "decided_at", "at", "iat", "exp"])
const TRANS = /\bMOCK-\d{4}-[0-9A-Z]{4}\b/g
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g
// Souhrn dne (`send-provozni-souhrn`): u „Úlohy na pozadí“ vypíše tři nejčastější joby — všechny
// běžely jednou a se zastaveným časem jobů mají týž čas řádku, takže které tři to jsou, určí
// pořadí řádků se shodným časem (náhodné i v Meduse). Počet běhů se srovnává dál.
const JOB_TIES = /(\n {4})job:[^\n]*/g
// Klíče, jejichž hodnota je časová nebo náhodná i při shodném chování.
export const IGNORE_KEYS = new Set(["confirmation_pdf_sha256", "lastCheckedAt", "createdAt", "collected_at", "created", "created_label", "duration_ms", "token", "access_token", "fetched_at"])

/** Normalizátor jedné strany: `norm(hodnota)`; `since` = začátek příběhu (ms). */
export const normalizer = (since) => {
  const map = new Map()
  const idOf = (prefix, ulid, whole) => {
    if (ulidTime(ulid) < since) return whole
    if (!map.has(whole)) map.set(whole, `<${prefix || "id"}#${map.size}>`)
    return map.get(whole)
  }
  const str = (v) => {
    if (ISO.test(v)) return "<čas>"
    return v
      .replace(JWT, "<jwt>")
      .replace(/%2F/g, "/")
      .replace(/([?&])token=[0-9a-zA-Z._-]{16,}/g, "$1token=<podpis>")
      .replace(/X-Amz-(Date|Signature|Credential)=[^&"]+/g, "X-Amz-$1=<…>")
      .replace(/-[0-9a-f]{8}(?:[0-9a-f]{8})?\.pdf/g, "-<sha>.pdf")
        .replace(JOB_TIES, "$1job:<pořadí shod>")
      .replace(ID, (whole, prefix, ulid) => idOf(prefix, ulid, whole))
      .replace(TRANS, (t) => {
        if (!map.has(t)) map.set(t, `<trans#${map.size}>`)
        return map.get(t)
      })
      .replace(/\d{1,2}\. ?\d{1,2}\. ?\d{4},? \d{1,2}:\d{2}(:\d{2})?/g, "<datum>")
      .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?\b/g, "<čas>")
  }
  const canon = (x) => {
    if (Array.isArray(x)) return x.map(canon)
    if (x && typeof x === "object") return Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])]))
    if (typeof x === "string") return ISO.test(x) ? "" : x.replace(ID, "").replace(TRANS, "")
    return x
  }
  const shape = (v) => JSON.stringify(canon(v))
  const norm = (v, k = "") => {
    if (Array.isArray(v)) {
      // Pořadí vnořených polí Medusa často neurčuje (plán dotazu) — řadí se podle obsahu bez id.
      const sorted = v.every((x) => x && typeof x === "object") ? [...v].sort((a, b) => shape(a).localeCompare(shape(b))) : v
      return sorted.map((x) => norm(x))
    }
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).filter((key) => !IGNORE_KEYS.has(key)).sort()
        .map((key) => [key, TS_KEYS.has(key) && v[key] && typeof v[key] !== "object" ? "<čas>" : norm(v[key], key)]))
    }
    if (typeof v === "string") return str(v)
    return v
  }
  norm.map = map
  return norm
}

/** Rozdíl dvou normalizovaných hodnot → řádky „cesta: A=… B=…“. */
export const diff = (x, y, p = "") => {
  if (JSON.stringify(x) === JSON.stringify(y)) return []
  if (x && y && typeof x === "object" && typeof y === "object" && Array.isArray(x) === Array.isArray(y)) {
    if (Array.isArray(x) && x.length !== y.length) {
      const sa = new Set(x.map((e) => JSON.stringify(e)))
      const sb = new Set(y.map((e) => JSON.stringify(e)))
      return [`${p}: délka A=${x.length} B=${y.length}; jen A ${JSON.stringify(x.filter((e) => !sb.has(JSON.stringify(e))).slice(0, 2)).slice(0, 400)}; jen B ${JSON.stringify(y.filter((e) => !sa.has(JSON.stringify(e))).slice(0, 2)).slice(0, 400)}`]
    }
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => diff(x[k], y[k], `${p}.${k}`))
  }
  return [`${p}: A=${JSON.stringify(x)?.slice(0, 300)}  B=${JSON.stringify(y)?.slice(0, 300)}`]
}

/** Řádek DB bez nových id a časů (porovnání multimnožin řádků, `blind` z admin-write-check). */
export const blindRow = (row, since) => {
  const b = (v, k) => {
    if (v === null || v === undefined) return v
    if (TS_KEYS.has(k) || (typeof v === "string" && ISO.test(v))) return "<čas>"
    if (typeof v === "string") {
      return v.replace(JWT, "<jwt>").replace(/%2F/gi, "/").replace(ID, (whole, prefix, ulid) => (ulidTime(ulid) < since ? whole : `<${prefix || "id"}>`)).replace(TRANS, "<trans>")
        .replace(/http:\/\/127\.0\.0\.1:\d+\/[a-z]\/ext\/obchod\.test/g, "https://obchod.test")
        .replace(/([?&])token=[0-9a-zA-Z._-]{16,}/g, "$1token=<podpis>").replace(/X-Amz-(Date|Signature|Credential)=[^&"]+/g, "X-Amz-$1=<…>")
        .replace(/-[0-9a-f]{8}(?:[0-9a-f]{8})?\.pdf/g, "-<sha>.pdf")
        .replace(JOB_TIES, "$1job:<pořadí shod>")
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?\b/g, "<čas>")
        .replace(/\d{1,2}\. ?\d{1,2}\. ?\d{4},? \d{1,2}:\d{2}(:\d{2})?/g, "<datum>")
    }
    // pořadí vnořených polí (položky v datech e-mailu…) Medusa neurčuje — řadit podle obsahu
    if (Array.isArray(v)) return v.map((x) => b(x)).sort((p, q) => (p && typeof p === "object" ? JSON.stringify(p).localeCompare(JSON.stringify(q)) : 0))
    if (typeof v === "object") {
      if (k === "data" && v.order) v = { ...v, order: unstampOrder(v.order) }
      return Object.fromEntries(Object.keys(v).sort().filter((key) => !IGNORE_KEYS.has(key) && !(RACE_KEYS.has(key) && k === "metadata")).map((key) => [key, b(v[key], key)]))
    }
    return v
  }
  return b(row)
}

/**
 * Chyba Medusy (README, Pokladna): souběžné subscribery přepisují celá metadata objednávky,
 * faktura iDoklad tak podle časování smaže adresu PDF potvrzení. Rust zapisuje sloučením.
 * V metadatech se proto adresa PDF potvrzení nesrovnává (PDF samo v R2 ano — klíč je v řádku zakázky).
 */
export const RACE_KEYS = new Set(["confirmation_pdf_key", "confirmation_pdf_url"])
export const RACE_LINE = /metadata\.confirmation_pdf_(key|url): A=undefined /

/** Volání mocku → porovnatelná podoba (cesta bez strany, tělo normalizované). */
export const rawCall = (c) => {
  let body = c.body
  try {
    body = JSON.parse(c.body)
  } catch {}
  // Medusa volá obnovu obchodu na veřejné adrese (přes pojistku `/ext/obchod.test`), Rust na vnitřní.
  const p = c.path.replace(/^\/ext\/obchod\.test/, "")
  const q = (() => { try { return decodeURIComponent(c.query || "") } catch { return c.query || "" } })()
  unstamp(body)
  return { route: `${c.method} ${p}`, query: q, body }
}
export const normCall = (c, norm) => norm(rawCall(c))

/**
 * Volání, která se neporovnávají (stejně jako `CACHED` v checkout-check): kurzy ČNB a token
 * iDokladu drží oba backendy v paměti (záleží, kdo se ptal dřív), PDF dokladů kreslí Medusa
 * sama a Rust přes storefront (PDF se porovnávají obsahem v DB/R2, ne voláním).
 */
export const NOT_COMPARED = (c) =>
  c.path.startsWith("/ext/www.cnb.cz") || c.path.startsWith("/ext/identity.idoklad.cz") || c.path === "/api/internal/pdf/render" || c.path.startsWith("/ext/telemetry") ||
  // protokoly glazur: Medusa je drží 1–5 min v paměti, Rust se ptá pokaždé (README, Pokladna)
  /\/api\/certifikaty$/.test(c.path)
/**
 * Dvojice normalizátorů A/B se společnými zástupci nových id. Obě strany mají vlastní
 * databázi, takže nová id se liší — a liší se i jejich počet, jakmile jedna strana vytvoří
 * něco navíc (pak by číslování podle pořadí ujelo a rozdíl by se táhl do všech dalších
 * kroků). Proto se nová id párují podle místa: `bind(a, b)` projde obě odpovědi souběžně
 * (pole seřazená podle obsahu bez id) a id na stejném místě se stejnou předponou dostanou
 * společného zástupce. Id bez páru dostane zástupce jen své strany (`<order#a3>`) —
 * a ukáže se jako rozdíl.
 */
export const pairing = (since) => {
  const maps = { a: new Map(), b: new Map() }
  const used = { a: new Set(), b: new Set() }
  let n = 0
  const own = { a: 0, b: 0 }
  const TOK = new RegExp(`${ID.source}|${TRANS.source}`, "g")
  const tokens = (s) => {
    const out = []
    for (const m of s.matchAll(TOK)) {
      if (m[2] && ulidTime(m[2]) < since) continue
      out.push({ whole: m[0], prefix: m[2] ? m[1] || "id" : "trans" })
    }
    return out
  }
  const canon = (x) => {
    if (Array.isArray(x)) return x.map(canon)
    if (x && typeof x === "object") return Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])]))
    if (typeof x === "string") return ISO.test(x) ? "" : x.replace(ID, "").replace(TRANS, "").replace(JWT, "")
    return x
  }
  const shape = (v) => JSON.stringify(canon(v))
  const sortArr = (v) => (v.every((x) => x && typeof x === "object") ? [...v].sort((p, q) => shape(p).localeCompare(shape(q))) : v)
  const pair = (x, y) => {
    const ka = maps.a.get(x.whole)
    const kb = maps.b.get(y.whole)
    if (ka && kb) return
    if (ka) {
      if (!used.b.has(ka)) maps.b.set(y.whole, ka), used.b.add(ka)
    } else if (kb) {
      if (!used.a.has(kb)) maps.a.set(x.whole, kb), used.a.add(kb)
    } else {
      const t = `<${x.prefix}#${n++}>`
      maps.a.set(x.whole, t), maps.b.set(y.whole, t), used.a.add(t), used.b.add(t)
    }
  }
  const bind = (x, y) => {
    if (typeof x === "string" && typeof y === "string") {
      const tx = tokens(x)
      const ty = tokens(y)
      for (let i = 0; i < Math.min(tx.length, ty.length); i++) if (tx[i].prefix === ty[i].prefix) pair(tx[i], ty[i])
      return
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      const sx = sortArr(x)
      const sy = sortArr(y)
      for (let i = 0; i < Math.min(sx.length, sy.length); i++) bind(sx[i], sy[i])
      return
    }
    if (x && y && typeof x === "object" && typeof y === "object") for (const k of Object.keys(x)) if (k in y) bind(x[k], y[k])
  }
  /** Seznamy (volání mocku) — seřadit podle obsahu bez id a spárovat po řadě. */
  // Seznamy (volání mocku jedné trasy): každé volání A se spáruje s nejpodobnějším voláním B —
  // jedno volání navíc na jedné straně pak nerozhodí párování ostatních.
  const bindLists = (xs, ys) => {
    const free = [...ys]
    for (const x of xs) {
      let best = -1
      let score = -1
      free.forEach((y, i) => {
        const s = similarity(x, y)
        if (s > score) [best, score] = [i, s]
      })
      if (best < 0) break
      bind(x, free[best])
      free.splice(best, 1)
    }
  }
  const make = (side) => {
    const map = maps[side]
    const tok = (whole, prefix) => {
      if (!map.has(whole)) {
        const t = `<${prefix}#${side}${own[side]++}>`
        map.set(whole, t)
        used[side].add(t)
      }
      return map.get(whole)
    }
    const str = (v) => {
      if (ISO.test(v)) return "<čas>"
      return v
        .replace(JWT, "<jwt>")
        // Rust v jobech volá veřejnou adresu obchodu napřímo — při testu je to adresa mocku
        .replace(/http:\/\/127\.0\.0\.1:\d+\/[a-z]\/ext\/obchod\.test/g, "https://obchod.test")
        .replace(/%2F/g, "/")
        .replace(/([?&])token=[0-9a-zA-Z._-]{16,}/g, "$1token=<podpis>")
        .replace(/X-Amz-(Date|Signature|Credential)=[^&"]+/g, "X-Amz-$1=<…>")
        .replace(/-[0-9a-f]{8}(?:[0-9a-f]{8})?\.pdf/g, "-<sha>.pdf")
        .replace(JOB_TIES, "$1job:<pořadí shod>")
        .replace(ID, (whole, prefix, ulid) => (ulidTime(ulid) < since ? whole : tok(whole, prefix || "id")))
        .replace(TRANS, (t) => tok(t, "trans"))
        .replace(/\d{1,2}\. ?\d{1,2}\. ?\d{4},? \d{1,2}:\d{2}(:\d{2})?/g, "<datum>")
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?\b/g, "<čas>")
    }
    const norm = (v) => {
      if (Array.isArray(v)) return sortArr(v).map((x) => norm(x))
      if (v && typeof v === "object") {
        return Object.fromEntries(Object.keys(v).filter((key) => !IGNORE_KEYS.has(key)).sort()
          .map((key) => [key, TS_KEYS.has(key) && v[key] && typeof v[key] !== "object" ? "<čas>" : norm(v[key])]))
      }
      if (typeof v === "string") return str(v)
      return v
    }
    return norm
  }
  return { bind, bindLists, na: make("a"), nb: make("b") }
}

/**
 * Snímek objednávky v datech e-mailu (`data.order`) vzniká souběžně s fakturou iDoklad —
 * razítka `idoklad_*` a adresa PDF potvrzení v něm jsou podle časování (v Meduse i v Rustu;
 * `unstamp` z checkout-check). Na objednávce samé se porovnávají, ze snímku se vynechají.
 */
const unstampOrder = (o) => {
  const m = o?.metadata
  if (!m || typeof m !== "object") return o
  return { ...o, metadata: Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith("idoklad_") && !k.startsWith("confirmation_pdf_"))) }
}
const unstamp = (body) => {
  if (body?.data?.order) body.data.order = unstampOrder(body.data.order)
}

/** Podobnost dvou hodnot: počet shodných listů (cesta = hodnota) — párování e-mailů podle obsahu. */
export const similarity = (x, y) => {
  const leaves = (v, p = "", out = new Set()) => {
    if (v && typeof v === "object") for (const k of Object.keys(v)) leaves(v[k], `${p}.${k}`, out)
    else out.add(`${p}=${typeof v === "string" ? v.replace(ID, "").replace(TRANS, "") : v}`)
    return out
  }
  const a = leaves(x)
  let n = 0
  for (const l of leaves(y)) if (a.has(l)) n++
  return n
}
