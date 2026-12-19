import { NextRequest, NextResponse } from "next/server"
import { studioPreviewNeedsResolve, studioPreviewPageFor } from "@lib/studio-preview/pages"
import { legacyRedirect } from "@lib/seo/legacy-wordpress"
import { SHOP_COUNTRY, withoutCountry } from "@lib/util/shop-path"
import { isBlockedBot, isPhotoBlockedBot } from "@lib/util/blocked-bots"

/*
 * Jeden trh, adresy bez kódu země (2. 12. 2026): Family of Move prodává jen
 * v Česku. Aplikace dál bydlí v `app/[countryCode]` (region Medusy, ceny,
 * košík), ale návštěvník vidí `/store`, ne `/cz/store`:
 *
 * - `/cz/…` (a jakýkoli jiný dvoupísmenný kód) → trvale 308 na cestu bez kódu
 *   — staré odkazy, e-maily a přesměrování s countryCode v kódu,
 * - každá jiná cesta → vnitřní přepis na `/cz/…` (adresa v prohlížeči zůstane).
 *
 * Middleware se tak nemusí ptát backendu na regiony — výpadek backendu web
 * neshodí a první načtení je o dotaz rychlejší. Region si stránky načtou
 * samy (`getRegion("cz")`). Viz `lib/util/shop-path.ts`.
 */

/**
 * Ukázkové stránky Studia (`@lib/studio-preview/pages`).
 *
 * - `fixed` (stavy newsletteru) → přepis bez dotazu, pro kohokoli — stránka by
 *   tentýž stav ukázala i s `?stav=` v adrese.
 * - ostatní jen pro požadavek s cookie Studia (`cms_session`) — každý jiný
 *   požadavek projde bez jediného dotazu navíc. Jestli je session platná,
 *   rozhodne až `/api/studio/ukazka` (Node, ValeCMS); middleware běží na Edge
 *   a session ověřit neumí. Odpověď:
 *   - `target` → přepis (adresa v rámu Studia zůstane vyhrazená),
 *   - `cookies` → vloží se do cookies TOHOTO požadavku (ukázkový košík, token
 *     ukázkového zákazníka); prohlížeč je nedostane, takže v rámu jde jen koukat,
 *   - `missing` → krátké vysvětlení místo cizí 404,
 *   - cokoli jiného (není redaktor, chyba) → normální cesta, jako by tu tohle nebylo.
 */
const withCookies = (request: NextRequest, extra: Record<string, string> | undefined): Headers => {
  const headers = new Headers(request.headers)
  if (!extra || !Object.keys(extra).length) return headers
  const kept = (headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !Object.hasOwn(extra, part.split("=")[0]))
  headers.set("cookie", [...kept, ...Object.entries(extra).map(([name, value]) => `${name}=${value}`)].join("; "))
  return headers
}

/**
 * Texty obchodu ve Studiu otevírají košík a pokladnu s `?ukazka=1`. Kroky
 * pokladny dotaz z adresy zahodí, proto platí i hlavička, kterou přidává
 * `@c3studium/valecms/texts`, a adresa, odkud požadavek přišel.
 */
const jeUkazkaTextu = (request: NextRequest): boolean => {
  if (request.nextUrl.searchParams.has("ukazka") || request.headers.has("x-studio-ukazka")) return true
  try {
    return new URL(request.headers.get("referer") ?? "").searchParams.has("ukazka")
  } catch {
    return false
  }
}

async function resolveStudioPreview(request: NextRequest): Promise<NextResponse | null> {
  // Ukázky mají vnitřní cesty (`/cz/products/ukazka`) — najdou se z obou tvarů adresy.
  const clean = withoutCountry(request.nextUrl.pathname)
  const page = studioPreviewPageFor(`/${SHOP_COUNTRY}${clean === "/" ? "" : clean}`)
  if (!page) return null
  if (page.fixed) {
    return NextResponse.rewrite(new URL(page.fixed, request.nextUrl.origin))
  }
  if (!studioPreviewNeedsResolve(page) || !request.cookies.get("cms_session")?.value) return null
  // Košík a pokladna zůstávají na své stránce, jen s jinými cookies — vnitřní cesta má kód země.
  const here = new URL(`${page.path}${request.nextUrl.search}`, request.nextUrl.origin)
  const ukazkaTextu = Boolean(page.cart) && jeUkazkaTextu(request)
  // V ukázce jde jen koukat: odeslaný formulář nesmí sáhnout na redaktorův
  // košík ani na ten společný ukázkový.
  if (ukazkaTextu && request.method !== "GET" && request.method !== "HEAD") {
    return NextResponse.rewrite(here, {
      request: { headers: withCookies(request, { _medusa_cart_id: "", _medusa_jwt: "" }) },
    })
  }
  // Redaktor s vlastním košíkem vidí ten svůj — krom náhledu textů, kde by
  // jiný obsah košíku otevřel jiné kroky a jiné věty.
  if (page.cart && !ukazkaTextu && request.cookies.get("_medusa_cart_id")?.value) return null

  const origin = process.env.PORT ? `http://127.0.0.1:${process.env.PORT}` : request.nextUrl.origin
  let answer: { target?: string; cookies?: Record<string, string>; missing?: string } | null = null
  try {
    const res = await fetch(
      `${origin}/api/studio/ukazka?p=${encodeURIComponent(page.path)}`,
      { headers: { cookie: request.headers.get("cookie") ?? "" }, cache: "no-store" }
    )
    if (res.status === 404) return null
    answer = await res.json().catch(() => null)
  } catch {
    return null
  }
  if (!answer) return null

  if (answer.target) {
    return NextResponse.rewrite(new URL(answer.target, request.nextUrl.origin), {
      request: { headers: withCookies(request, answer.cookies) },
    })
  }
  if (answer.cookies) {
    // Věty pro hosta (přihlášení, adresa) by přihlášený redaktor neviděl.
    const cookies = ukazkaTextu ? { ...answer.cookies, _medusa_jwt: "" } : answer.cookies
    return NextResponse.rewrite(here, { request: { headers: withCookies(request, cookies) } })
  }
  const what = String(answer.missing ?? "ukázková data").replace(/[<>&"]/g, "")
  return new NextResponse(
    `<!doctype html><html lang="cs"><meta charset="utf-8"><title>Ukázka — chybí data</title>` +
      `<body style="font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 16px;color:#2b2622">` +
      `<h1 style="font-size:1.25rem">Tahle ukázka zatím nemá data</h1>` +
      `<p>Stránka se ukazuje na skutečných datech z obchodu a chybí: <strong>${what}</strong>. ` +
      `Až v obchodě vznikne, ukázka se tu objeví sama.</p></body></html>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }
  )
}

/** Starý WordPress dál běží tady (obrázky z hledání, přihlášení majitelky). */
const LEGACY_WORDPRESS_URL =
  process.env.LEGACY_WORDPRESS_URL ?? "https://dev.eshop.example"

/**
 * Middleware to handle region selection and onboarding status.
 */
export async function middleware(request: NextRequest) {
  /* Robot Mety na trénování modelů nedostane nic. Její vyhledávací robot smí
     číst stránky (dohledatelnost v Meta AI), ale zmenšenou fotku nedostane —
     přepočet fotek byl 86 % té práce (kvůli tomu je v matcheru i
     `/_next/image`). Ostatním se fotka pustí bez další práce. */
  const robot = request.headers.get("user-agent")
  if (isBlockedBot(robot)) {
    return new NextResponse(null, { status: 403, headers: { "cache-control": "no-store" } })
  }
  if (request.nextUrl.pathname.startsWith("/_next/image")) {
    if (isPhotoBlockedBot(robot)) {
      return new NextResponse(null, { status: 403, headers: { "cache-control": "no-store" } })
    }
    return NextResponse.next()
  }

  // If the request is for the studio, we skip the middleware.
  if ( request.nextUrl.pathname.startsWith("/studio")) {
    return NextResponse.next()
  }

  /*
   * Adresy starého webu (21. 11. 2026): výrobky z hledání obrázků na Seznamu
   * a Googlu vedly na /shop/<název>/ → „Stránka nenalezena". Před regiony —
   * nepotřebuje backend a starý web byl jen český, proto pevně „cz".
   */
  const legacy = legacyRedirect(request.nextUrl.pathname, "cz", LEGACY_WORDPRESS_URL)
  if (legacy) {
    // Cíl je ve tvaru `/cz/…` — rovnou na čistou adresu, bez druhého skoku.
    const location = legacy.location.startsWith("/") ? withoutCountry(legacy.location) : legacy.location
    return NextResponse.redirect(new URL(location, request.nextUrl.origin), legacy.status)
  }

  const studioPreview = await resolveStudioPreview(request)
  if (studioPreview) {
    return studioPreview
  }

  const { pathname, search } = request.nextUrl

  // Soubory z public/ (logo.svg, fonty…) jdou rovnou; „soubor" s další cestou
  // za sebou (`/xmlrpc.php/store`) v obchodě není — prázdná 404 hned tady.
  if (pathname.includes(".")) {
    const [first, ...rest] = pathname.split("/").filter(Boolean)
    if (first?.includes(".") && rest.length) {
      return new NextResponse(null, { status: 404 })
    }
    return NextResponse.next()
  }

  // Stará adresa s kódem země → trvale na čistou (dotaz se zachová).
  const clean = withoutCountry(pathname)
  if (clean !== pathname) {
    return NextResponse.redirect(new URL(`${clean}${search}`, request.nextUrl.origin), 308)
  }

  /*
   * Odhlášený návštěvník pod /account/… → zpět na /account, kde je přihlášení.
   * Účet se chrání paralelními routami (@login má jen page.tsx bez podcest),
   * takže přímý požadavek na /account/wishlist by bez přihlášení skončil
   * rozbitou stránkou. Cookie je tu jen vrátka — platnost JWT ověří layout.
   */
  const segments = pathname.split("/").filter(Boolean)
  // Předváděcí účet (NEXT_PUBLIC_DEMO=1) má místo JWT cookie `fom_demo_ucet` (FomAccount/demo-session).
  const demoAccount = process.env.NEXT_PUBLIC_DEMO === "1" && !!request.cookies.get("fom_demo_ucet")?.value
  if (segments[0] === "account" && segments.length > 1 && !demoAccount && !request.cookies.get("_medusa_jwt")?.value) {
    return NextResponse.redirect(new URL("/account", request.nextUrl.origin), 307)
  }

  const rewrite = NextResponse.rewrite(
    new URL(`/${SHOP_COUNTRY}${pathname === "/" ? "" : pathname}${search}`, request.nextUrl.origin)
  )
  if (!request.cookies.get("_medusa_cache_id")) {
    rewrite.cookies.set("_medusa_cache_id", crypto.randomUUID(), { maxAge: 60 * 60 * 24 })
  }
  return rewrite
}

export const config = {
  matcher: [
    // `cms-media` = fotky Studia přes naši doménu (next.config rewrite, právní brief E1).
    "/((?!api|_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|images|assets|cms-media|png|svg|jpg|jpeg|gif|webp).*)",
    // Zmenšování fotek: jen kvůli odmítnutí sběračů pro AI (viz začátek middlewaru).
    "/_next/image",
  ],
}
