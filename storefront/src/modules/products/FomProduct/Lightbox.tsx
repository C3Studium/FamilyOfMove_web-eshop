"use client"

import { useScrollLock } from "@lib/hooks/use-scroll-lock"
import Image from "next/image"
import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react"
import { createPortal } from "react-dom"

import { pad2, type Shot } from "./shared"
import { EDGES } from "./torn"
import s from "./lightbox.module.scss"

/**
 * Zvětšení fotky (prototyp „MAGNIFY POPUP"): klik přiblíží 2,4×, kurzor nebo
 * tažení prstem posouvá výřez, šipky a náhledy listují, tah prstem bez
 * přiblížení přepne fotku. Esc zavře, Tab zůstává uvnitř okna.
 */
export default function Lightbox({
  shots,
  index,
  onClose,
  onIndex,
  closeLabel,
  hint,
}: {
  shots: Shot[]
  /** Otevřená fotka, nebo `null`. */
  index: number | null
  onClose: () => void
  onIndex: (next: number) => void
  closeLabel: string
  hint: string
}) {
  const open = index !== null
  const count = shots.length
  const current = open ? shots[((index % count) + count) % count] : null
  const [zoomed, setZoomed] = useState(false)
  const [mounted, setMounted] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const lastFocus = useRef<HTMLElement | null>(null)
  const downAt = useRef<[number, number] | null>(null)
  const swipeX = useRef<number | null>(null)

  useEffect(() => setMounted(true), [])
  useScrollLock(open)

  const show = useCallback(
    (next: number) => {
      setZoomed(false)
      onIndex(((next % count) + count) % count)
    },
    [count, onIndex]
  )

  /* Fokus dovnitř a po zavření zpátky na otvírač. */
  useEffect(() => {
    if (!open) return
    lastFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const id = window.setTimeout(() => closeRef.current?.focus({ preventScroll: true }), 50)
    return () => {
      window.clearTimeout(id)
      lastFocus.current?.focus({ preventScroll: true })
    }
  }, [open])

  useEffect(() => {
    if (!open || index === null) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation()
        onClose()
      } else if (event.key === "ArrowLeft") show(index - 1)
      else if (event.key === "ArrowRight") show(index + 1)
      else if (event.key === "Tab") {
        const focusable = Array.from(sheetRef.current?.querySelectorAll<HTMLElement>("button") ?? [])
        const at = focusable.indexOf(document.activeElement as HTMLElement)
        if (event.shiftKey && at <= 0) {
          event.preventDefault()
          focusable[focusable.length - 1]?.focus()
        } else if (!event.shiftKey && at === focusable.length - 1) {
          event.preventDefault()
          focusable[0]?.focus()
        }
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [open, index, onClose, show])

  const aim = (event: PointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current
    if (!stage) return
    const r = stage.getBoundingClientRect()
    stage.style.setProperty("--ox", `${(((event.clientX - r.left) / r.width) * 100).toFixed(1)}%`)
    stage.style.setProperty("--oy", `${(((event.clientY - r.top) / r.height) * 100).toFixed(1)}%`)
  }

  if (!mounted || count === 0) return null

  return createPortal(
    <div
      className={s.lb}
      data-on={open || undefined}
      role="dialog"
      aria-modal="true"
      aria-label="Fotky produktu"
      aria-hidden={!open}
      style={EDGES as CSSProperties}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      {open && current && index !== null && (
        <div className={s.sheet} ref={sheetRef}>
          <header className={s.head}>
            <span className={s.count}>
              {pad2(index + 1)} / {pad2(count)}
            </span>
            <span className={s.hint}>{hint}</span>
            <button type="button" className={s.close} ref={closeRef} onClick={onClose}>
              {closeLabel} ✕
            </button>
          </header>
          <div
            ref={stageRef}
            className={s.stage}
            data-cut={current.cut || undefined}
            data-zoom={zoomed || undefined}
            onPointerDown={(event) => {
              downAt.current = [event.clientX, event.clientY]
              if (zoomed) event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={(event) => {
              if (zoomed && (event.pointerType === "mouse" || downAt.current)) aim(event)
            }}
            onPointerUp={(event) => {
              const start = downAt.current
              downAt.current = null
              const moved = start && Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 6
              if (moved) return
              aim(event)
              setZoomed((z) => !z)
            }}
            onTouchStart={(event) => {
              swipeX.current = event.touches[0]?.clientX ?? null
            }}
            onTouchEnd={(event) => {
              const start = swipeX.current
              swipeX.current = null
              if (start === null || zoomed) return
              const dx = (event.changedTouches[0]?.clientX ?? start) - start
              if (Math.abs(dx) > 50) show(index + (dx < 0 ? 1 : -1))
            }}
          >
            <Image
              key={current.url}
              src={current.url}
              alt={current.alt}
              fill
              sizes="(min-width: 1200px) 1100px, 100vw"
              className={s.img}
              draggable={false}
            />
          </div>
          {count > 1 && (
            <>
              <button type="button" className={`${s.arrow} ${s.left}`} aria-label="Předchozí" onClick={() => show(index - 1)}>
                ←
              </button>
              <button type="button" className={`${s.arrow} ${s.right}`} aria-label="Další" onClick={() => show(index + 1)}>
                →
              </button>
              <div className={s.thumbs}>
                {shots.map((shot, i) => (
                  <button
                    key={shot.url + i}
                    type="button"
                    data-cut={shot.cut || undefined}
                    aria-current={i === index}
                    aria-label={`Fotka ${i + 1}`}
                    onClick={() => show(i)}
                  >
                    <Image src={shot.url} alt="" fill sizes="54px" />
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>,
    document.body
  )
}
