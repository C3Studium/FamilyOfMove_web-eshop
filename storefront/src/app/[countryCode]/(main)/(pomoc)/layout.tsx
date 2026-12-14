import type { ReactNode } from "react"

import HelpShell from "@modules/support/HelpShell"

/*
 * Podpora a pravidla (podpora, obchodní podmínky, GDPR, cookies, reklamace,
 * doprava, FAQ) jako jedna stránka: rám s lištou záložek je tady, v layoutu
 * skupiny, takže při přepnutí záložky zůstává a mění se jen obsah. Skupina
 * `(pomoc)` adresy nemění — `/cz/podpora`, `/cz/smluvni-podminky/<verze>` …
 */
export default function HelpLayout({ children }: { children: ReactNode }) {
  return <HelpShell>{children}</HelpShell>
}
