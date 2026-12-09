import { permanentRedirect } from "next/navigation"

type CategoryPageProps = {
  params: Promise<{ category: string[]; countryCode: string }>
}

/**
 * Compatibility route for existing category bookmarks and indexed URLs.
 * Category browsing now lives in the e-shop listing (`/store?k=<handle>`,
 * one canonical URL per filter state — the listing filters client-side).
 */
export default async function CategoryPage({ params }: CategoryPageProps) {
  const { category, countryCode } = await params
  const handle = category.at(-1)
  const destination = handle
    ? `/${countryCode}/store?k=${encodeURIComponent(handle)}`
    : `/${countryCode}/store`

  permanentRedirect(destination)
}
