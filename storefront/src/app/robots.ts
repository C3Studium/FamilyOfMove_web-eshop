import type { MetadataRoute } from "next"

/**
 * robots.txt — dřív tuhle cestu spolkla dynamická routa [countryCode] a
 * servírovala místo ní HTML domovské stránky. Roboti smí do katalogu a na
 * obsahové stránky; soukromé a procesní cesty (účet, košík, pokladna,
 * tokenové landingy) indexovat nemají co.
 */
/**
 * Roboti, kteří web jen vysávají pro AI Mety (30. 11. 2026: 54 % požadavků, 80 %
 * odeslaných dat a 86 % přepočtů fotek za noc). Náhledy odkazů na Facebooku
 * a WhatsAppu dělá `facebookexternalhit` — ten sem NEPATŘÍ. Stejný seznam
 * odmítá i middleware (`lib/util/blocked-bots`), robots.txt Meta čte jednou denně.
 */
import { BLOCKED_BOTS, NO_PHOTO_BOTS } from "@lib/util/blocked-bots"

export default function robots(): MetadataRoute.Robots {
  const base = (process.env.NEXT_PUBLIC_BASE_URL || "https://shop.familyofmove.cz").replace(/\/$/, "")

  const soukrome = [
          "/*/account",
          "/*/cart",
          "/*/checkout",
          "/*/express-checkout",
          "/*/order/",
          "/*/forgot-password",
          "/*/reset-password",
          "/*/verify-email",
          "/*/newsletter",
          "/*/results",
          "/*/search",
          "/api/",
          "/studio",
  ]

  return {
    rules: [
      /* Trénování modelů Mety: nic. */
      { userAgent: [...BLOCKED_BOTS], disallow: "/" },
      /*
       * Vyhledávání Meta AI smí číst stránky, jen ne zmenšené fotky. Skupina
       * pro konkrétního robota nahrazuje skupinu „*“, proto tu soukromé cesty
       * musí být znovu.
       */
      { userAgent: [...NO_PHOTO_BOTS], allow: "/", disallow: ["/_next/image", ...soukrome] },
      { userAgent: "*", allow: "/", disallow: soukrome },
    ],
    sitemap: `${base}/sitemap.xml`,
  }
}
