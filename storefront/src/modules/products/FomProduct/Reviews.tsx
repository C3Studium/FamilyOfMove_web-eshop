"use client"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { withCount } from "@lib/util/plurals"
import type { CopyBlock } from "@lib/util/site-copy"
import ProductReviewsForm from "@modules/products/components/product-reviews/form"
import ReportReview from "@modules/products/components/product-reviews/report"
import { useEffect, useId, useState, type CSSProperties } from "react"

import type { StoreProductReview } from "../../../types/global"
import { copyOf } from "./copy"
import Stars from "./Stars"
import { tornNote } from "./torn"
import s from "./extras.module.scss"

/** Recenze z backendu nesou i `verified_purchase` (server ho počítá podle objednávek). */
type Review = StoreProductReview & { verified_purchase?: boolean | null }

const PAGE = 4

const cs = (value: number) => value.toLocaleString("cs-CZ", { minimumFractionDigits: 1, maximumFractionDigits: 1 })

/**
 * Recenze (`#recenze`) — logika z `product-reviews` (veřejné schválené recenze,
 * další stránka přes `/api/product-reviews/:id`, štítek „Ověřený nákup" jen
 * u `verified_purchase`, nahlášení recenze, formulář pro přihlášené), podoba
 * FoM lístků. Text o tom, jak recenze ověřujeme (§ 5 ZOS), ukazuje převzatý
 * formulář (Texty obchodu, `produkt.recenze_pravidla`) — vždy, i bez recenzí.
 */
export default function Reviews({
  productId,
  initialReviews,
  initialRating,
  initialCount,
  block,
  texts,
}: {
  productId: string
  initialReviews: StoreProductReview[]
  initialRating: number
  initialCount: number
  /** Blok `produkt.recenze`. */
  block?: CopyBlock
  /** Blok `global.produkt` — pozvánka k recenzi ve formuláři. */
  texts?: CopyBlock
}) {
  useEditRerender()
  const { t, ed } = copyOf(block)
  const id = useId()

  const [reviews, setReviews] = useState<Review[]>(initialReviews)
  const [rating, setRating] = useState(initialRating)
  const [count, setCount] = useState(initialCount)
  const [visible, setVisible] = useState(PAGE)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setReviews(initialReviews)
    setRating(initialRating)
    setCount(initialCount)
    setVisible(PAGE)
    setError(null)
  }, [productId, initialReviews, initialRating, initialCount])

  const shown = reviews.filter(Boolean).slice(0, visible)
  const canReveal = visible < reviews.length
  const canMore = canReveal || reviews.length < count

  const more = async () => {
    if (canReveal) {
      setVisible((n) => n + PAGE)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/product-reviews/${productId}?limit=${PAGE}&offset=${reviews.length}`, {
        cache: "no-store",
      })
      if (!res.ok) throw new Error("Recenze se nepovedlo načíst.")
      const payload = await res.json()
      const incoming = (Array.isArray(payload.reviews) ? payload.reviews : []).filter(
        (review: unknown): review is Review =>
          Boolean(review) && typeof (review as { id?: unknown }).id === "string"
      )
      const fresh = incoming.filter((review: Review) => !reviews.some((current) => current.id === review.id))
      setReviews((current) => current.concat(fresh))
      if (Number(payload.count)) setCount(Number(payload.count))
      if (Number(payload.average_rating)) setRating(Number(payload.average_rating))
      setVisible((n) => n + PAGE)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Recenze se nepovedlo načíst.")
    } finally {
      setLoading(false)
    }
  }

  const has = count > 0 && shown.length > 0

  return (
    <section id="recenze" className={s.reviews} aria-labelledby={`${id}-h`}>
      <header className={s.head}>
        <small {...ed("stitek")}>{t("stitek", "Recenze")}</small>
        <h2 id={`${id}-h`} {...ed("nadpis")}>
          {t("nadpis", "Co říkají ti, co to nosí")}
        </h2>
        {has && (
          <p className={s.avg}>
            <b>{cs(rating)}</b>
            <Stars value={rating} className={s.stars} />
            <span>{withCount(count, "recenze", "recenze", "recenzí")}</span>
          </p>
        )}
      </header>

      {has ? (
        <ul className={s.revList}>
          {shown.map((review, i) => (
            <li
              key={review.id}
              className={s.rev}
              style={{ "--nc": tornNote(700 + i * 13), "--r": `${i % 2 ? 0.8 : -0.6}deg` } as CSSProperties}
            >
              <div className={s.revTop}>
                <Stars value={review.rating ?? 0} className={s.stars} />
                <span className={s.srOnly}>{`Hodnocení ${review.rating ?? 0} z 5`}</span>
                {review.verified_purchase === true && <span className={s.verified}>Ověřený nákup</span>}
              </div>
              {review.title ? <b className={s.revTitle}>{review.title}</b> : null}
              <p>{review.content ?? ""}</p>
              <footer>
                <span>
                  {review.first_name ?? ""} {review.last_name ?? ""}
                </span>
                <ReportReview reviewId={review.id} />
              </footer>
            </li>
          ))}
        </ul>
      ) : (
        <p className={s.empty} {...ed("prazdne")}>
          {t("prazdne", "Zatím tu žádná recenze není. Napiš první.")}
        </p>
      )}

      {error && (
        <p className={s.error} role="alert">
          {error}
        </p>
      )}
      {has && canMore && (
        <button type="button" className={s.moreBtn} onClick={more} disabled={loading}>
          <span {...ed("dalsi")}>{loading ? "Načítám…" : t("dalsi", "Další recenze")}</span>
          <span aria-hidden="true">↓</span>
        </button>
      )}

      <div className={s.form}>
        <ProductReviewsForm productId={productId} previewMode={false} texts={texts} />
      </div>
    </section>
  )
}
