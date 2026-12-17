/*
 * Ikony sekcí účtu pro levou lištu na telefonu naležato. Stejný jazyk jako
 * ikony chromu (FomChrome/icons.tsx): 24×24, tah 1.7, `currentColor`, bez
 * výplně. Dekorativní — název sekce nese popisek vedle.
 */
import type { ReactNode } from "react"

import type { AppRoute } from "./types"

const Svg = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    {children}
  </svg>
)

export const SECTION_ICONS: Record<AppRoute, ReactNode> = {
  prehled: (
    <Svg>
      <path d="M4 11 12 4l8 7v9h-5.5v-5.5h-5V20H4z" />
    </Svg>
  ),
  deti: (
    <Svg>
      <circle cx="9" cy="8" r="3" />
      <path d="M3.5 20c.6-3.6 2.8-5.5 5.5-5.5s4.9 1.9 5.5 5.5" />
      <circle cx="17" cy="9.5" r="2.3" />
      <path d="M15.6 14.6c2.5-.3 4.3 1.3 4.9 4.4" />
    </Svg>
  ),
  treninky: (
    <Svg>
      <rect x="4" y="5.5" width="16" height="14.5" rx="1" />
      <path d="M4 10h16M8.5 3.5v4M15.5 3.5v4M8 14h2.5M13.5 14H16M8 17h2.5" />
    </Svg>
  ),
  platby: (
    <Svg>
      <rect x="3" y="6" width="18" height="12" rx="1.5" />
      <path d="M3 10h18M7 14.5h4" />
    </Svg>
  ),
  pojistovny: (
    <Svg>
      <path d="M12 3.5 19 6v5.5c0 4.4-3 7.6-7 9-4-1.4-7-4.6-7-9V6z" />
      <path d="m9 12 2.2 2.2L15.3 10" />
    </Svg>
  ),
  objednavky: (
    <Svg>
      <path d="M4 8l8-4 8 4v8.5l-8 4-8-4z" />
      <path d="M4 8l8 4 8-4M12 12v8.5" />
    </Svg>
  ),
  nastaveni: (
    <Svg>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </Svg>
  ),
}

export const HelpIcon = (
  <Svg>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M9.6 9.6a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1.1.8-1.1 1.6v.5" />
    <path d="M12 16.6v.4" />
  </Svg>
)

export const LogoutIcon = (
  <Svg>
    <path d="M13.5 4H5v16h8.5M10 12h10M16.5 8.5 20 12l-3.5 3.5" />
  </Svg>
)
