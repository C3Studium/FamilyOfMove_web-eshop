"use client"

/**
 * React vazby FX enginu (./core).
 *
 *   const mode = useFxMode()                        // "high" | "default" | "lite" | "static"
 *   const { level } = useFx("ball", { kind: "svg", weight: "mid" })
 *
 *   <Fx name="street-stage" kind="2d" weight="heavy"
 *       presets={{ default: { life: 0.15 } }}
 *       fallback={<img src={still} alt="" />}>
 *     <StreetScene life={0.4} />
 *   </Fx>
 *
 * `children` je buď prvek (předvolba se do něj vmíchá jako props), nebo funkce
 * `(level, preset, mode) => …` pro složitější případy. Úroveň podle tabulky
 * v `levelFor`; mění se za běhu, když engine sníží režim.
 *
 * Server a první vykreslení na klientovi dostanou `default` (stejné HTML, žádný
 * nesoulad hydratace); skutečný režim hned po ní. CSS má režim už z <head>
 * (`html[data-fx-mode]`), takže co jde vyřešit stylem, neblikne vůbec.
 */
import { cloneElement, isValidElement, type ReactElement, type ReactNode, useEffect, useRef, useSyncExternalStore } from "react"

import { getFx, levelFor, onFx, registerFx, type FxLevel, type FxMode, type FxSpec, type FxState } from "./core"

const SERVER: FxState = { mode: "default", source: "boot", reason: "ssr" }
const subscribe = (fn: () => void) => onFx(fn)

export function useFxState(): FxState {
  return useSyncExternalStore(subscribe, getFx, () => SERVER)
}

export function useFxMode(): FxMode {
  return useFxState().mode
}

/** Úroveň pro jednu animaci + zápis do registru (panel `?fx=hud`). */
export function useFx(name: string, spec: FxSpec): { mode: FxMode; level: FxLevel } {
  const mode = useFxMode()
  const level = levelFor(spec, mode)
  const reg = useRef<ReturnType<typeof registerFx> | null>(null)
  useEffect(() => {
    reg.current = registerFx(name, spec, level)
    return () => {
      reg.current?.remove()
      reg.current = null
    }
    // jméno a druh se za života komponenty nemění
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name])
  useEffect(() => {
    reg.current?.update(level)
  }, [level])
  return { mode, level }
}

type Presets<P> = Partial<Record<"default" | "lite", Partial<P>>>

export function Fx<P extends object>({
  name,
  kind,
  weight,
  essential,
  offBelow,
  presets,
  fallback = null,
  children,
}: FxSpec & {
  name: string
  presets?: Presets<P>
  /** Co vykreslit v režimu, kde animace neběží (statický snímek, plakát…). */
  fallback?: ReactNode
  children: ReactElement<P> | ((level: FxLevel, preset: Partial<P>, mode: FxMode) => ReactNode)
}) {
  const hasPreset = !!presets && Object.keys(presets).length > 0
  const { mode, level } = useFx(name, { kind, weight, essential, offBelow, hasPreset })
  const preset = (level === "preset" ? (mode === "lite" ? presets?.lite ?? presets?.default : presets?.default) : undefined) ?? {}
  if (typeof children === "function") return <>{children(level, preset, mode)}</>
  if (level === "fallback") return <>{fallback}</>
  if (level === "preset" && isValidElement(children)) return cloneElement(children, preset)
  return children
}
