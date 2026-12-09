import { notFound } from "next/navigation"

/**
 * Země v adrese jsou dvě písmena. Cokoli jiného v prvním dílu adresy
 * (`/.env`, `/xmlrpc.php/store`, `/product-sitemap.xml/products/x`) dřív
 * vykreslilo celou stránku se stavem 200 — roboti tak za noc 30. 11. 2026
 * stáhli 1 490 smyšlených adres, `/xmlrpc.php/store` má 1 MB.
 * Neznámou dvoupísmennou zemi přesměruje middleware dřív, než dojde sem.
 */
export default async function CountryLayout({
  children,
  params,
}: {
  children: React.ReactNode
  params: Promise<{ countryCode: string }>
}) {
  const { countryCode } = await params
  if (!/^[a-z]{2}$/i.test(countryCode)) notFound()
  return children
}
