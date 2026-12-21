import path from "node:path"
import { fileURLToPath } from "node:url"
import { withValeCms } from "@c3studium/valecms/install/next.mjs"

import checkEnvVariables from "./check-env-variables.js"

/*
 * Byl to `next.config.js` (CommonJS) — přepsaný na ESM, protože ValeCMS
 * dodává svůj wrapper jako `.mjs` v balíčku s `"type": "module"`, a ten
 * z CommonJS `require()` prostě nejde načíst. Instalátor si na to proto
 * netroufl a přepis nechal na nás; jiná cesta než `next.config.mjs` tu není
 * (leda asynchronní config s dynamickým `import()`, což je křehčí a část
 * nástrojů kolem Nextu s tím neumí).
 *
 * Co se z CommonJS muselo přeložit:
 * - `require()` → `import`
 * - `__dirname` v ESM neexistuje, dopočítává se z `import.meta.url`
 * - `module.exports` → `export default`
 *
 * `check-env-variables.js` zůstává CommonJS; Node ho přes výchozí import
 * načte správně, proto je v cestě uvedená i přípona.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))

checkEnvVariables()

/**
 * Doména fotek pro `remotePatterns`. Bez schématu = https (R2 s vlastní
 * doménou); `http://127.0.0.1:9900` = lokální R2 z `local/` — tam se drží
 * i schéma a port, jinak by Next fotku z lokálu odmítl.
 */
const mediaHostPattern = (value) => {
  const raw = String(value || "").trim()
  if (!raw) return []
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    return [{
      protocol: url.protocol.replace(":", ""),
      hostname: url.hostname,
      ...(url.port ? { port: url.port } : {}),
    }]
  } catch {
    return []
  }
}

/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  /*
   * Kam se staví. `.next`, dokud někdo neřekne jinak.
   *
   * `next dev` a `next build` píšou do téhož adresáře a přepisují si navzájem
   * chunky. Když běží obojí, build spadne na `Cannot find module './7847.js'`
   * nebo `Cannot find module for page: /_document` — chybové hlášky, které
   * o skutečné příčině neřeknou nic a svádějí hledat je v kódu.
   *
   * Ověřit build s běžícím vývojem jde proto takhle:
   *
   *     NEXT_DIST_DIR=.next-check pnpm run build
   */
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactStrictMode: true,
  outputFileTracingRoot: __dirname,
  experimental: {
    /*
     * Fotky k zakázce jdou do server action `saveCommissionBrief` jako base64.
     * I po kompresi na klientovi (~800 kB/fotka) dávka 6 fotek přeroste výchozí
     * 1MB limit server action a padala by ještě před backendem. 12 MB ji nese
     * s rezervou (backend má vlastní strop na /store/made-to-order/media).
     */
    serverActions: {
      bodySizeLimit: "12mb",
    },
    /*
     * Obchod z Medusa UI bere ~30 drobností (clx, toast, Text, pár ikon), ale import
     * přes barrel táhl na každou stránku celou knihovnu: všechny ikony, DataTable,
     * kalendář s lokály i zvýrazňovač kódu (~680 kB). Tohle importy přepíše na
     * přímé cesty, takže se stáhne jen to, co se opravdu používá (6. 11. 2026).
     */
    optimizePackageImports: ["@medusajs/ui", "@medusajs/icons"],
  },
  sassOptions: {
    includePaths: [path.join(__dirname, "src")],
  },
  webpack: (config) => {
    // Zpracování CSS (PostCSS) je součást klíče mezipaměti: bez toho by build po
    // změně pluginu použil staré styly a přepočítal jen soubory, které se změnily.
    if (config.cache && typeof config.cache === "object" && config.cache.type === "filesystem") {
      config.cache.buildDependencies = {
        ...config.cache.buildDependencies,
        postcss: ["postcss.config.js", "postcss-stare-safari.js", "postcss-px-na-rem.js"].map((soubor) =>
          path.join(__dirname, soubor)
        ),
      }
    }

    config.resolve = config.resolve || {}
    config.resolve.alias = {
      ...(config.resolve.alias || {}),
      "@modules": path.resolve(__dirname, "src/modules"),
      "@lib": path.resolve(__dirname, "src/lib"),
      "@pages": path.resolve(__dirname, "src/pages"),
    }
    return config
  },
  images: {
    // Fotky výrobků jdou v kvalitě 90 (1. 12. 2026, rozhodnutí vývojáře): proti
    // 100 je soubor zhruba poloviční a rozdíl není okem vidět. 100 zůstává
    // jen fotce, která zastupuje shader (FAQImageShader), 75 dekoracím bez
    // vlastní kvality. Next 16 bude seznam hodnot vyžadovat.
    qualities: [75, 90, 100],
    /*
     * Zmenšená fotka se drží 31 dní (30. 11. 2026). Bez toho platila lhůta ze
     * zdroje: 4 h u fotek z R2, 60 s u souborů z `public/` — server tak tytéž
     * fotky stahoval a přepočítával pořád dokola (9–24 GB příchozích dat denně).
     * Fotka s novým obsahem má vždy novou adresu, takže stará nikomu nezůstane.
     */
    minimumCacheTTL: 60 * 60 * 24 * 31,
    /* Strop keše zmenšených fotek na disku kontejneru (nejstarší vypadnou). */
    maximumDiskCacheSize: 400 * 1024 * 1024,
    remotePatterns: [
      {
        protocol: "http",
        hostname: "localhost",
      },
      ...(process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL ? [{
        // Note: needed to serve images from /public folder
        protocol: process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL.startsWith('https') ? 'https' : 'http',
        hostname: process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL.replace(/^https?:\/\//, ''),
      }] : []),
      ...(process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL ? [{
        // Note: only needed when using local-file for product media
        protocol: process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL.startsWith('https') ? 'https' : 'http',
        hostname: process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL.replace(/^https?:\/\//, ''),
      }] : []),
      { // Note: can be removed after deleting demo products
        protocol: "https",
        hostname: "medusa-public-images.s3.eu-west-1.amazonaws.com",
      },
      { // Note: can be removed after deleting demo products
        protocol: "https",
        hostname: "medusa-server-testing.s3.amazonaws.com",
      },
      { // Note: can be removed after deleting demo products
        protocol: "https",
        hostname: "medusa-server-testing.s3.us-east-1.amazonaws.com",
      },
        {
          protocol: "https",
          hostname: "bucket.familyofmove.cz",
        },
      ...(process.env.NEXT_PUBLIC_MINIO_ENDPOINT ? [{ // Note: needed when using MinIO bucket storage for media
        protocol: "https",
        hostname: process.env.NEXT_PUBLIC_MINIO_ENDPOINT,
      }] : []),
      // Cloudflare R2 (od 14. 10. 2026 místo MinIO) — vlastní doména bucketu.
      // Natvrdo jako MinIO výš, ať první build po přepnutí nečeká na proměnnou;
      // NEXT_PUBLIC_MEDIA_HOST jen kdyby se doména změnila.
      {
        protocol: "https",
        hostname: "media.familyofmove.cz",
      },
      ...mediaHostPattern(process.env.NEXT_PUBLIC_MEDIA_HOST),
      ...mediaHostPattern(process.env.CMS_MEDIA_HOST), // Knihovna médií ValeCMS
    ],
  },
  /*
   * Fotky Studia (veřejný bucket `cms-media` v Supabase) přes naši doménu — prohlížeč
   * návštěvníka tak nemluví se Supabase přímo a jeho IP neodchází mimo EU bez souhlasu
   * (právní brief E1, 29. 11. 2026; `src/lib/util/cms-media.ts`). Middleware tuhle
   * cestu nechává být (matcher v `src/middleware.ts`).
   */
  /*
   * Soubory z `public/assets` a písma: prohlížeč je drží den a dalších 30 dní
   * použije starou kopii, zatímco si na pozadí ověří novou. Dřív `max-age=0`,
   * tedy dotaz na server při každé stránce.
   */
  async headers() {
    const value = "public, max-age=86400, stale-while-revalidate=2592000"
    return ["/assets/:path*", "/fonts/:path*", "/fom/street/:path*"].map((source) => ({
      source,
      headers: [{ key: "Cache-Control", value }],
    }))
  },
  async rewrites() {
    const supabase = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "")
    return supabase
      ? [{ source: "/cms-media/:path*", destination: `${supabase}/storage/v1/object/public/cms-media/:path*` }]
      : []
  },
}

/*
 * Wrapper nic z výše uvedeného nepřepisuje — ověřeno ve zdroji balíčku:
 * náš `webpack` hook si zavolá první a ke svému výsledku teprve přidá aliasy
 * `valecms.config` / `valecms.types`, `images.remotePatterns` rozšiřuje o
 * hostitele úložiště (naše položky zůstávají první) a případné `headers()`
 * skládá tak, že naše předchází jeho `noindex` pro /studio a /api/cms.
 */
export default withValeCms(nextConfig)
