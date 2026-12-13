"use client"

// Co ten prohlížeč unese.
//
// Animace, shadery a velké obrázky mají smysl na stroji, který na ně má. Na
// pomalé lince nebo na telefonu se čtyřmi jádry stojí víc, než přinesou —
// a tenhle poskytovatel je to jediné místo, kde se to zjišťuje. Sekce se pak
// ptají jeho, ne každá zvlášť `navigator`, což by znamenalo pět různých
// prahů rozesetých po komponentách.
//
// Všechno se měří až na klientovi: server o síti ani o zařízení neví nic,
// a hádat to z hlavičky User-Agent je způsob, jak se splést u každého desátého.

import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'

import { getTier, onTier, type Tier } from '@/motion/tier'
import type { FxLevel, FxMode, FxSpec } from '@/fx/core'
import { useFx, useFxMode } from '@/fx/react'

type Perf = {
    /** režim FX enginu (src/fx): high | default | lite | static */
    mode: FxMode
    slowNetwork: boolean
    lowPower: boolean
    mobile: boolean
    touch: boolean
    heavy: boolean
}

const PerformanceContext = createContext<Perf | null>(null)

export function PerformanceProvider({ children }: { children: ReactNode }) {
    const [slowNetwork, setSlowNetwork] = useState(false)
    const [lowPower, setLowPower] = useState(false)
    const [mobile, setMobile] = useState(false)
    const [touch, setTouch] = useState(false)

    useEffect(() => {
        const connection = (navigator as any)?.connection
        if (connection) {
            const check = () => setSlowNetwork(
                ['slow-2g', '2g', '3g'].includes(connection.effectiveType) || connection.saveData === true,
            )
            check()
            connection.addEventListener?.('change', check)
            return () => connection.removeEventListener?.('change', check)
        }
        return undefined
    }, [])

    useEffect(() => {
        // Jedno měřítko pro celý web: úroveň zařízení (motion/tier). Plné efekty
        // jen na silném stroji a na počítači střední třídy; telefon, tablet a slabý
        // nebo zpomalený stroj (hlídač snímků) dostanou úspornou verzi — i za běhu.
        const coarse = window.matchMedia?.('(pointer: coarse)').matches
        const isTouch = Boolean(coarse) || navigator.maxTouchPoints > 0
        setTouch(isTouch)
        setMobile(window.matchMedia?.('(max-width: 900px)').matches ?? false)
        // Pod high (slabý notebook 8 GB / i5, telefon) = odlehčená verze jako na
        // telefonu: film jako fotka, bez létajícího míčku, glitche jen při najetí.
        const sync = (t: Tier) => setLowPower(t !== 'high')
        sync(getTier())
        return onTier(sync)
    }, [])

    const mode = useFxMode()
    const value = useMemo(
        () => ({ mode, slowNetwork, lowPower, mobile, touch, heavy: !slowNetwork && !lowPower }),
        [mode, slowNetwork, lowPower, mobile, touch],
    )

    return <PerformanceContext.Provider value={value}>{children}</PerformanceContext.Provider>
}

/**
 * `const { heavy } = usePerformance()` a pak `{heavy ? <Shader /> : null}`.
 *
 * Mimo poskytovatele vrací hodnoty, které nic nevypínají: komponenta použitá
 * bez něj se má vykreslit celá, ne v úsporném režimu.
 */
export function usePerformance(): Perf {
    return useContext(PerformanceContext) ?? {
        mode: 'default', slowNetwork: false, lowPower: false, mobile: false, touch: false, heavy: true,
    }
}

/**
 * Těžká animace sekce, zapsaná v FX enginu (panel `?fx=hud`):
 *
 *   const { on, level, mode } = useHeavyFx('hero-film', { kind: '2d', weight: 'heavy' })
 *
 * `on` = smí běžet: engine ji v tomhle režimu nevypnul (`level` není fallback)
 * a zároveň platí dosavadní `heavy` (pomalá síť, telefon / tablet v úsporném
 * režimu — klient: telefony jsou v pořádku, jejich chování se nemění).
 */
export function useHeavyFx(name: string, spec: FxSpec): { on: boolean; level: FxLevel; mode: FxMode } {
    const { heavy } = usePerformance()
    const { level, mode } = useFx(name, spec)
    return { on: heavy && level !== 'fallback', level, mode }
}
