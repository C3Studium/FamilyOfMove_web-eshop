/* eslint-disable @next/next/no-img-element */
import type { ReactElement } from "react"

import type { Avatar } from "./context"
import { initials } from "./lib"

/** Avatary FoM (prototyp src/account/avatars.tsx) — rodič si může nahrát i fotku. */
export const AVATAR_PRESETS: Record<"fom" | "ball" | "tape", ReactElement> = {
  fom: (
    <svg viewBox="0 0 40 40" aria-hidden="true">
      <rect width="40" height="40" fill="#111" />
      <g transform="translate(9 9) scale(.104) translate(-22 -22)" fill="none" stroke="#FDF202" strokeWidth="18" strokeLinejoin="round">
        <path d="M34,128 L128,34 L128,128 L222,128 L128,222 Z" />
      </g>
    </svg>
  ),
  ball: (
    <svg viewBox="0 0 40 40" aria-hidden="true">
      <rect width="40" height="40" fill="#EFEBE4" />
      <circle cx="20" cy="22" r="10" fill="#FFC400" />
      <ellipse cx="20" cy="35" rx="9" ry="2" fill="#1113" />
      <path d="M8 10 q6-6 12 0" stroke="#111" strokeWidth="1.6" fill="none" />
    </svg>
  ),
  tape: (
    <svg viewBox="0 0 40 40" aria-hidden="true">
      <rect width="40" height="40" fill="#FDF202" />
      <path d="M6 14 L34 10 L35 18 L7 22 Z" fill="#e2d8ba" />
      <text x="20" y="33" textAnchor="middle" fontFamily="Anton,Impact" fontSize="11" fill="#111">
        FoM
      </text>
    </svg>
  ),
}

/** Co je v kulatém avataru: iniciály, předvolba, nebo nahraná fotka. */
export default function AvatarFace({ avatar, name, photoUrl }: { avatar: Avatar; name: string; photoUrl: string | null }) {
  if (avatar === "photo" && photoUrl) return <img src={photoUrl} alt="" />
  if (avatar === "fom" || avatar === "ball" || avatar === "tape") return AVATAR_PRESETS[avatar]
  return <span data-ini>{initials(name) || "?"}</span>
}
