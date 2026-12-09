"use client"

import { useEffect, useRef, useState } from "react"
import { HttpTypes } from "@medusajs/types"

import s from "./style.module.scss"

type AvatarProps = {
  customer: HttpTypes.StoreCustomer | null
  url?: string | null
  size?: "sm" | "md" | "lg"
}

const initialsOf = (customer: HttpTypes.StoreCustomer | null) =>
  [customer?.first_name, customer?.last_name]
    .map((part) => Array.from(part?.trim() ?? "")[0] ?? "")
    .join("")
    .toLocaleUpperCase("cs") ||
  (customer?.email ?? "").slice(0, 1).toLocaleUpperCase("cs")

/**
 * Profilová fotka, bez ní (nebo když nejde načíst) iniciály.
 *
 * Obyčejné `<img>`, ne `next/image`: soubor je už zmenšený na 512 px, takže
 * optimalizace by jen platila paměť a přenos na Railway navíc.
 */
const Avatar = ({ customer, url, size = "md" }: AvatarProps) => {
  const ref = useRef<HTMLImageElement>(null)
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)

  /* Fotka mohla selhat ještě před hydratací — `onError` by pak nepřišel. */
  useEffect(() => {
    const img = ref.current
    if (url && img?.complete && img.naturalWidth === 0) setBrokenUrl(url)
  }, [url])

  return (
    <span className={s.root} data-size={size} data-testid="customer-avatar">
      {url && url !== brokenUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img ref={ref} src={url} alt="Vaše profilová fotka" onError={() => setBrokenUrl(url)} />
      ) : (
        <span aria-hidden="true">{initialsOf(customer)}</span>
      )}
    </span>
  )
}

export default Avatar
