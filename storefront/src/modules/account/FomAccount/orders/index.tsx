"use client"

/* eslint-disable @next/next/no-img-element */

/*
 * Objednávky — /account/orders: E-shop | Tábory a akce.
 *
 * E-shop = objednávky z Medusy (`listOrders`, převedené na `OrderView`
 * v route); rozbalí se na položky, průběh, detail (reklamace, vrácení,
 * úpravy — stránka /account/orders/details/{id}) a „Koupit znovu" (košík
 * Medusy). Tábory a akce = UKÁZKOVÁ DATA (demoData).
 */
import { useRouter } from "next/navigation"
import { useState, useTransition } from "react"

import { addToCart } from "@lib/data/cart"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { ROUTES, useAccount } from "../context"
import { accusative, df, pieces } from "../lib"
import type { OrderStatus, OrderView } from "../types"
import { Arrow, Empty, Hl, PageHead, Pill, cx, kidVars, nc, ui } from "../ui"
import s from "./orders.module.scss"

const STATUS: Record<OrderStatus, [string, "" | "w" | "n" | "b"]> = {
  ship: ["Na cestě", "w"],
  done: ["Doručeno", ""],
  ret: ["Vráceno", "n"],
  new: ["Přijato", "w"],
  cancel: ["Zrušeno", "b"],
}

/** Částka v měně objednávky (celé koruny bez haléřů). */
export const money = (n: number, currency = "czk") =>
  n.toLocaleString("cs-CZ", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  })

export default function Orders({ orders }: { orders: OrderView[] }) {
  const p = useAccount()
  const a = p.area
  const rg = a.data.registrations
  const [tab, setTab] = useState<"eshop" | "akce">("eshop")
  const [open, setOpen] = useState<string | null>(orders[0]?.id ?? null)
  return (
    <>
      <PageHead
        title="OBJEDNÁVKY"
        marker={
          <>
            merch, tábory, <Hl>akce</Hl>
          </>
        }
        actions={
          <LocalizedClientLink className={ui.btn} href={p.links.shop}>
            Do e-shopu
            <Arrow />
          </LocalizedClientLink>
        }
      />
      <div className={s.tabs}>
        <button type="button" aria-pressed={tab === "eshop"} onClick={() => setTab("eshop")}>
          E-shop<em>{orders.length}</em>
        </button>
        <button type="button" aria-pressed={tab === "akce"} onClick={() => setTab("akce")}>
          Tábory a akce<em>{rg.length}</em>
        </button>
      </div>
      {tab === "eshop" ? (
        orders.length ? (
          orders.map((o) => <OrderRow key={o.id} order={o} open={open === o.id} onToggle={() => setOpen(open === o.id ? null : o.id)} />)
        ) : (
          <Empty seed={811} kicker="Zatím nic" text="Žádná objednávka. Mikina na trénink ale nepočká.">
            <LocalizedClientLink className={cx(ui.cta, ui.ctaK)} href={p.links.shop}>
              Do e-shopu
              <Arrow />
            </LocalizedClientLink>
          </Empty>
        )
      ) : rg.length ? (
        rg.map((r) => {
          const k = a.kid(r.kid)
          const joined = !r.open || a.joined.includes(r.id)
          return (
            <div key={r.id} className={s.reg} style={kidVars(k)}>
              <span className={s.dte}>
                <b>
                  {df(r.from)}
                  {r.to ? "–" + df(r.to) : ""}
                </b>
                <small>{r.from.getFullYear()}</small>
              </span>
              <span className={s.tx}>
                <b>{r.title}</b>
                <small>
                  {r.place}
                  {r.time ? " · " + r.time : ""}
                </small>
                <span className={s.kd}>
                  <i />
                  {k?.first}
                </span>
              </span>
              <span>
                {r.open && joined ? <Pill>Přihlášeno</Pill> : <Pill tone={r.status[1]}>{r.status[0]}</Pill>}
                <span className={s.note}>{r.note}</span>
              </span>
              <span className={s.r}>
                {r.camp ? (
                  <>
                    <LocalizedClientLink className={cx(ui.btn, ui.btnK, ui.btnSm)} href={ROUTES.platby}>
                      Doplatit
                    </LocalizedClientLink>
                    <button type="button" className={cx(ui.btn, ui.btnSm)} onClick={() => p.download("Dokumenty k táboru", r.docs?.[0]?.id)}>
                      Dokumenty
                    </button>
                  </>
                ) : r.open ? (
                  joined ? (
                    <button
                      type="button"
                      className={ui.lnk}
                      onClick={() => {
                        a.toggleJoin(r.id)
                        p.toast("Odhlášeno", r.title)
                      }}
                    >
                      Odhlásit
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={cx(ui.btn, ui.btnK, ui.btnSm)}
                      onClick={() => {
                        a.toggleJoin(r.id)
                        p.toast("Přihlášeno", r.title)
                      }}
                    >
                      Přihlásit {k ? accusative(k.first) : ""}
                    </button>
                  )
                ) : r.past ? (
                  <button type="button" className={ui.lnk} onClick={() => p.download("Fotky z akce", r.photos ? `url:${r.photos}` : null)}>
                    Fotky z akce
                  </button>
                ) : (
                  <button type="button" className={cx(ui.btn, ui.btnSm)} onClick={() => p.download(`${r.title}.ics`, `ics:${r.id}`)}>
                    Do kalendáře
                  </button>
                )}
              </span>
            </div>
          )
        })
      ) : (
        <Empty seed={821} kicker="Zatím nic" text="Přihlášky na tábory a akce se objeví tady.">
          <a className={cx(ui.cta, ui.ctaK)} href={p.links.camps}>
            Tábory 2027
            <Arrow />
          </a>
        </Empty>
      )}
      {!p.demo && (
        <div className={s.more}>
          <LocalizedClientLink className={ui.lnk} href="/account/wishlist">
            Uložené na později
          </LocalizedClientLink>
          <LocalizedClientLink className={ui.lnk} href="/account/reviews">
            Moje recenze
          </LocalizedClientLink>
        </div>
      )}
    </>
  )
}

/** Objednávka: číslo, náhledy, stav, celkem → rozbalí položky, průběh, detail, „koupit znovu". */
function OrderRow({ order: o, open, onToggle }: { order: OrderView; open: boolean; onToggle: () => void }) {
  const p = useAccount()
  const router = useRouter()
  const [busy, startBusy] = useTransition()
  const n = o.lines.reduce((x, l) => x + l.qty, 0)
  const [label, tone] = STATUS[o.status]
  const date = new Date(o.date)
  const plus = (d: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + d)
  const track: [string, string, boolean][] =
    o.status === "ret"
      ? [
          ["Přijato", df(date, true), true],
          ["Odesláno", df(plus(1), true), true],
          ["Doručeno", df(plus(3), true), true],
          ["Vráceno", "peníze vráceny", true],
        ]
      : o.status === "cancel"
        ? [
            ["Přijato", df(date, true), true],
            ["Zrušeno", "objednávka byla zrušena", true],
          ]
        : [
            ["Přijato", df(date, true), true],
            ["Zabaleno", o.status === "new" ? "chystáme" : "u nás v Písku", o.status !== "new"],
            ["Na cestě", o.status === "ship" ? (o.tracking ? `zásilka ${o.tracking}` : o.shipping.label) : o.status === "done" ? "předáno dopravci" : "", o.status === "ship" || o.status === "done"],
            ["Doručeno", o.status === "done" ? "převzato" : "", o.status === "done"],
          ]
  const nowI = track.findIndex((t) => !t[2])
  const reorderable = o.lines.filter((l) => l.variantId)

  const reorder = () => {
    if (!reorderable.length) {
      p.toast("Koupit znovu", p.demo ? "V ukázce se košík neplní — vyber v e-shopu." : "Tyhle kousky už v e-shopu nejsou.")
      return
    }
    startBusy(async () => {
      let ok = 0
      for (const l of reorderable) {
        const r = await addToCart({ variantId: l.variantId as string, quantity: l.qty, countryCode: p.countryCode }).catch(() => null)
        if (r?.success) ok++
      }
      p.toast(ok ? "Přidáno do košíku" : "Nepovedlo se", ok ? `${ok} ${pieces(ok)} z ${o.no}` : "Některé kousky už nejsou skladem.")
      router.refresh()
    })
  }

  return (
    <div className={cx(s.ord, open && s.open)}>
      <button type="button" aria-expanded={open} onClick={onToggle}>
        <span className={s.no}>
          <b>{o.no}</b>
          <small>
            {df(date, true)} · {n} {pieces(n)}
          </small>
          <span className={s.stMobile}>
            <Pill tone={tone}>{o.statusLabel ?? label}</Pill>
          </span>
        </span>
        <span className={s.ths}>
          {o.lines.slice(0, 4).map((l, i) => (
            <span key={l.id} className={s.th} style={nc(900 + i * 5, 3, 4)}>
              {l.thumb ? <img src={l.thumb} alt="" loading="lazy" /> : <span>{l.title[0]}</span>}
            </span>
          ))}
        </span>
        <span className={s.st}>
          <Pill tone={tone}>{o.statusLabel ?? label}</Pill>
        </span>
        <span className={s.am}>{money(o.total, o.currency)}</span>
        <i className={s.chev} aria-hidden="true" />
      </button>
      <div className={s.body} inert={!open}>
        <div>
          <div className={s.in}>
            <div>
              <div className={s.items}>
                {o.lines.map((l) => (
                  <p key={l.id}>
                    <span>
                      {l.qty}× {l.title} {l.variant && <small>{l.variant}</small>}
                    </span>
                    <b>{money(l.total, o.currency)}</b>
                  </p>
                ))}
                <p>
                  <span>Doprava · {o.shipping.label}</span>
                  <b>{o.shipping.price ? money(o.shipping.price, o.currency) : "zdarma"}</b>
                </p>
                <p>
                  <span>Platba · {o.payment}</span>
                  <b>{money(o.total, o.currency)}</b>
                </p>
              </div>
              <div className={s.acts}>
                {o.detailHref ? (
                  <LocalizedClientLink className={cx(ui.btn, ui.btnK)} href={o.detailHref}>
                    Detail objednávky
                    <Arrow />
                  </LocalizedClientLink>
                ) : (
                  o.status === "ship" && (
                    <button type="button" className={cx(ui.btn, ui.btnK)} onClick={() => p.toast("Balíkovna", "Zásilka je na cestě, doručení zítra.")}>
                      Sledovat zásilku
                      <Arrow />
                    </button>
                  )
                )}
                {!o.detailHref && (
                  <button type="button" className={ui.btn} onClick={() => p.download(`Faktura ${o.no}`)}>
                    Faktura PDF
                  </button>
                )}
                <button type="button" className={ui.btn} onClick={reorder} disabled={busy}>
                  {busy ? "Přidávám…" : "Koupit znovu"}
                </button>
                {o.status === "done" && (
                  <LocalizedClientLink className={ui.lnk} href={o.detailHref ?? p.links.returns}>
                    Vrátit zboží
                  </LocalizedClientLink>
                )}
              </div>
            </div>
            <ol className={s.track}>
              {track.map(([t, d, ok], j) => (
                <li key={t} className={ok ? s.tOk : j === nowI ? s.tNow : undefined}>
                  <i />
                  <span>
                    <b>{t}</b>
                    {d && (
                      <>
                        <br />
                        <small>{d}</small>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </div>
  )
}
