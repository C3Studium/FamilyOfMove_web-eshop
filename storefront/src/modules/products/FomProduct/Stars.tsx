import { useId } from "react"

const STAR = "M12 2.5l2.9 6.2 6.6.7-5 4.5 1.4 6.6L12 17.2 6.1 20.5l1.4-6.6-5-4.5 6.6-.7z"

/** Pět hvězd, poslední může být zčásti (prototyp `.rating .stars`, `#half`). */
export default function Stars({ value, className }: { value: number; className?: string }) {
  const id = useId().replace(/:/g, "")
  return (
    <span className={className} aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => {
        const fill = Math.max(0, Math.min(1, value - i))
        const grad = `${id}-s${i}`
        return (
          <svg key={i} viewBox="0 0 24 24">
            {fill > 0 && fill < 1 && (
              <defs>
                <linearGradient id={grad}>
                  <stop offset={`${fill * 100}%`} stopColor="currentColor" />
                  <stop offset={`${fill * 100}%`} stopColor="currentColor" stopOpacity="0.2" />
                </linearGradient>
              </defs>
            )}
            <path
              d={STAR}
              fill={fill >= 1 ? "currentColor" : fill <= 0 ? "currentColor" : `url(#${grad})`}
              fillOpacity={fill <= 0 ? 0.2 : 1}
            />
          </svg>
        )
      })}
    </span>
  )
}
