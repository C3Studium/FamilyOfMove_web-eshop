"use client"

import React, { useCallback, useId, useRef, useState } from "react"
import { HttpTypes } from "@medusajs/types"

import { deleteCustomerPhoto, saveCustomerPhoto } from "@lib/data/customer-photo"
import { loadDrawable } from "@lib/util/compress-image"
import {
  clampCrop,
  cropRect,
  initialCrop,
  MAX_ZOOM,
  panCrop,
  type PhotoCrop,
} from "@lib/util/photo-crop"
import PremiumActionButton from "@modules/common/components/premium-action-button"

import AccountInfo from "../account-info"
import Avatar from "../avatar"
import s from "./style.module.scss"

type ProfilePhotoProps = {
  customer: HttpTypes.StoreCustomer
  url: string | null
}

/** Výsledek, který se ukládá — stačí na kolečko 170 px i na retině. */
const OUTPUT = 512
/** Pracovní kopie: plná fotka z telefonu (48 Mpx) by zbytečně držela paměť. */
const WORK_MAX = 1600
const MAX_FILE_BYTES = 30 * 1024 * 1024

const CANT_READ = "Tuhle fotku se nepodařilo otevřít. Zkuste prosím jinou — ve formátu JPG, PNG nebo WEBP."

/** Zmenšená kopie fotky na bílém podkladu (průhledné PNG by v JPEG zčernalo). */
const workingCopy = async (file: File) => {
  const source = await loadDrawable(file)
  const scale = Math.min(1, WORK_MAX / Math.max(source.width, source.height))
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(source.width * scale))
  canvas.height = Math.max(1, Math.round(source.height * scale))
  const ctx = canvas.getContext("2d")
  if (!ctx || !source.width || !source.height) throw new Error("no image")
  ctx.fillStyle = "#fff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  ;(source as Partial<ImageBitmap>).close?.()
  return canvas
}

const draw = (target: HTMLCanvasElement, image: HTMLCanvasElement, crop: PhotoCrop) => {
  const ctx = target.getContext("2d")
  if (!ctx) return
  const { sx, sy, side } = cropRect(image.width, image.height, crop)
  ctx.imageSmoothingQuality = "high"
  ctx.drawImage(image, sx, sy, side, side, 0, 0, target.width, target.height)
}

const ProfilePhoto: React.FC<ProfilePhotoProps> = ({ customer, url }) => {
  const [image, setImage] = useState<HTMLCanvasElement | null>(null)
  const [crop, setCrop] = useState<PhotoCrop>({ x: 0, y: 0, zoom: 1 })
  const [reading, setReading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<"saved" | "removed" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null)
  const hintId = useId()
  const zoomId = useId()

  /* Náhled i uložený obrázek je totéž plátno — co je vidět, to se uloží. */
  const attach = useCallback(
    (node: HTMLCanvasElement | null) => {
      canvasRef.current = node
      if (node && image) draw(node, image, crop)
    },
    [image, crop]
  )

  const reset = () => {
    setImage(null)
    setError(null)
    setDone(null)
  }

  const pick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Stejný soubor jde vybrat znovu, i když napoprvé selhal.
    event.target.value = ""
    if (!file) return
    setError(null)
    setDone(null)
    if (file.size > MAX_FILE_BYTES) {
      setError("Fotka je příliš velká — vyberte prosím menší než 30 MB.")
      return
    }
    setReading(true)
    try {
      const next = await workingCopy(file)
      setImage(next)
      setCrop(initialCrop(next.width, next.height))
    } catch {
      setError(CANT_READ)
    } finally {
      setReading(false)
    }
  }

  const pan = (dx: number, dy: number) => {
    if (!image) return
    const shown = canvasRef.current?.clientWidth || OUTPUT
    setCrop((now) => panCrop(image.width, image.height, now, dx, dy, shown))
  }

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) return
    pan(event.clientX - drag.x, event.clientY - drag.y)
    dragRef.current = { id: drag.id, x: event.clientX, y: event.clientY }
  }

  const onPointerEnd = () => {
    dragRef.current = null
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
    const step = 12
    const move: Record<string, [number, number]> = {
      ArrowLeft: [step, 0],
      ArrowRight: [-step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    }
    if (!move[event.key]) return
    event.preventDefault()
    pan(...move[event.key])
  }

  const run = async (task: () => Promise<{ success: boolean; error: string | null }>, ok: "saved" | "removed") => {
    setBusy(true)
    setError(null)
    try {
      const result = await task()
      if (result.success) {
        setImage(null)
        setDone(ok)
      } else {
        setError(result.error)
      }
    } catch {
      setError("Nepodařilo se spojit s obchodem. Zkuste to prosím znovu.")
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if (!image || !canvasRef.current) {
      setError("Nejdřív prosím vyberte fotku.")
      return
    }
    draw(canvasRef.current, image, crop)
    const data = canvasRef.current.toDataURL("image/jpeg", 0.86)
    await run(() => saveCustomerPhoto(data), "saved")
  }

  return (
    <form action={save} className={s.root}>
      <AccountInfo
        label="Profilová fotka"
        currentInfo={<Avatar customer={customer} url={url} size="lg" />}
        isSuccess={done !== null}
        isError={error !== null}
        errorMessage={error ?? undefined}
        successMessage={done === "removed" ? "Fotku jsme odebrali." : "Fotku jsme uložili."}
        saveDisabled={!image || busy}
        clearState={reset}
        data-testid="account-photo-editor"
      >
        <div className={s.editor}>
          <input
            ref={inputRef}
            type="file"
            /* Bez HEIC schválně: iPhone pak fotku sám převede na JPEG. */
            accept="image/jpeg,image/png,image/webp"
            onChange={pick}
            className={s.file}
            tabIndex={-1}
            aria-hidden="true"
            data-testid="photo-input"
          />

          {image && (
            <>
              <canvas
                ref={attach}
                width={OUTPUT}
                height={OUTPUT}
                className={s.preview}
                tabIndex={0}
                role="img"
                aria-label="Náhled profilové fotky, šipkami ji posunete"
                aria-describedby={hintId}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerEnd}
                onPointerCancel={onPointerEnd}
                onKeyDown={onKeyDown}
                data-testid="photo-preview"
              />
              <label className={s.zoom} htmlFor={zoomId}>
                <span>Přiblížení</span>
                <input
                  id={zoomId}
                  type="range"
                  min={1}
                  max={MAX_ZOOM}
                  step={0.05}
                  value={crop.zoom}
                  onChange={(event) => {
                    const zoom = Number(event.target.value)
                    setCrop((now) => clampCrop(image.width, image.height, { ...now, zoom }))
                  }}
                  data-testid="photo-zoom"
                />
              </label>
            </>
          )}

          <p id={hintId} className={s.hint}>
            {image
              ? "Fotku posunete tažením. Uloží se přesně to, co vidíte ve čtverci."
              : "JPG, PNG nebo WEBP. Ukazuje se jen ve vašem účtu a můžete ji kdykoli odebrat."}
          </p>

          <div className={s.buttons}>
            <PremiumActionButton
              text={reading ? "Otevírám fotku…" : image ? "Vybrat jinou" : "Vybrat fotku"}
              onClickAction={() => inputRef.current?.click()}
              disabled={reading || busy}
              compact
              data-testid="photo-pick-button"
            />
            {url && !image && (
              <PremiumActionButton
                text={busy ? "Odebírám…" : "Odebrat fotku"}
                onClickAction={() => run(deleteCustomerPhoto, "removed")}
                disabled={busy}
                compact
                data-testid="photo-remove-button"
              />
            )}
          </div>
        </div>
      </AccountInfo>
    </form>
  )
}

export default ProfilePhoto
