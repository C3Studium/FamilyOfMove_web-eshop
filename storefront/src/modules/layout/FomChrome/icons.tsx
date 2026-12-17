/* Ikony chromu z prototypu (tah 1.7, barva z `currentColor`). Dekorativní. */

type IconProps = { className?: string }

export const SearchIcon = ({ className }: IconProps) => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="10.5" cy="10.5" r="6.5" />
    <path d="M15.5 15.5 21 21" />
  </svg>
)

export const CartIcon = ({ className }: IconProps) => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M3 4h2.5l2.2 11h10.6L20.5 8H7" />
    <circle cx="9.5" cy="19.5" r="1.3" />
    <circle cx="17" cy="19.5" r="1.3" />
  </svg>
)

export const UserIcon = ({ className }: IconProps) => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21c1-4.4 4.3-6.5 8-6.5s7 2.1 8 6.5" />
  </svg>
)

export const MenuIcon = ({ className }: IconProps) => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M4 7h16M4 12h11M4 17h16" />
  </svg>
)

export const BoltIcon = ({ className }: IconProps) => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M13.5 2 5 13.5h6L9.5 22 19 10h-6.2z" />
  </svg>
)

export const ArrowIcon = ({ className }: IconProps) => (
  <svg className={className} viewBox="0 0 22 12" aria-hidden="true" focusable="false">
    <path d="M0 6h20M15 1l5 5-5 5" />
  </svg>
)

export const NewsIcon = ({ className }: IconProps) => (
  <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M4 5h13v14H6a2 2 0 0 1-2-2z" />
    <path d="M17 9h3v8a2 2 0 0 1-2 2h-1" />
    <path d="M7.5 9h6M7.5 12.5h6M7.5 16h4" />
  </svg>
)
