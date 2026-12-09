/* Značka Family of Move (prototyp `<symbol id="fom">`) — místo fotky u výrobku bez fotek. */
export default function FomMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="22 22 212 212" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="16" strokeLinejoin="round" strokeLinecap="round">
        <path d="M34,128 L128,34 L128,128 L222,128 L128,222 Z" />
        <path d="M65.33,159.33 L93.53,131.13" />
        <path d="M96.67,190.67 L128,159.33 L159.33,190.67" />
      </g>
    </svg>
  )
}
