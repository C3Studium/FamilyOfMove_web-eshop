import { Metadata } from "next"

import NotFoundPage from "@modules/common/FomNotFound/page"

export const metadata: Metadata = {
  title: "Stránka nenalezena",
  description: "Tuhle stránku jsme nenašli.",
}

// FoM „nenalezeno" (modules/common/FomNotFound); texty z bloku `global.nenalezeno`.
export default function NotFound() {
  return <NotFoundPage from="store" scene={false} />
}
