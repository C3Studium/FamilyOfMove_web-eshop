/**
 * Čtvercový výřez fotky — čistá geometrie bez prohlížeče (test vedle).
 *
 * `x`, `y` je střed výřezu v bodech fotky, `zoom` 1 = největší čtverec, který
 * se do fotky vejde. Výřez nikdy nepřesáhne okraj.
 */
export type PhotoCrop = { x: number; y: number; zoom: number }

export const MAX_ZOOM = 4

export const cropSide = (width: number, height: number, zoom: number) =>
  Math.min(width, height) / zoom

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export const clampCrop = (width: number, height: number, crop: PhotoCrop): PhotoCrop => {
  const zoom = clamp(crop.zoom, 1, MAX_ZOOM)
  const half = cropSide(width, height, zoom) / 2
  return {
    zoom,
    x: clamp(crop.x, half, width - half),
    y: clamp(crop.y, half, height - half),
  }
}

/** Výchozí výřez: prostředek fotky. */
export const initialCrop = (width: number, height: number): PhotoCrop => ({
  x: width / 2,
  y: height / 2,
  zoom: 1,
})

/** Posun prstem nebo myší o `dx`, `dy` bodů náhledu širokého `shown`. */
export const panCrop = (
  width: number,
  height: number,
  crop: PhotoCrop,
  dx: number,
  dy: number,
  shown: number
): PhotoCrop => {
  const ratio = cropSide(width, height, crop.zoom) / Math.max(1, shown)
  return clampCrop(width, height, {
    ...crop,
    x: crop.x - dx * ratio,
    y: crop.y - dy * ratio,
  })
}

/** Obdélník zdroje pro `drawImage`. */
export const cropRect = (width: number, height: number, crop: PhotoCrop) => {
  const side = cropSide(width, height, crop.zoom)
  return { sx: crop.x - side / 2, sy: crop.y - side / 2, side }
}
