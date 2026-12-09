"use client"

/*
 * Platby — /account/platby: k úhradě, „zaplaceno do" po dětech, zaplacené
 * s doklady, jak platit. Kurzovné a tábory = UKÁZKOVÁ DATA (demoData);
 * platby za e-shop jsou v Objednávkách (Medusa).
 */
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { Fragment, useEffect, useState } from "react"

import { ROUTES, useAccount } from "../context"
import { SCHOOL_MONTHS, df, fmt, schoolMonth } from "../lib"
import type { Charge } from "../types"
import { Arrow, Empty, Hl, KidChip, PageHead, Pill, QrCode, SectionHead, cx, kidVars, ui } from "../ui"
import s from "./payments.module.scss"

const vs = (no: string) => no.replace(/\D/g, "")

export default function Payments() {
  const p = useAccount()
  const a = p.area
  const [open, setOpen] = useState<string | null>(null)
  const marker = (
    <>
      co je zaplacené a <Hl>do kdy</Hl>
    </>
  )
  if (!a.charges.length)
    return (
      <>
        <PageHead title="PLATBY" marker={marker} />
        <Empty seed={781} kicker="Nic k úhradě" text="Kurzovné se objeví, jakmile dítě zařadíme do skupiny." />
      </>
    )
  const late = a.open.filter(a.isLate)
  const sum = a.open.reduce((x, c) => x + c.amount, 0)
  const now = schoolMonth(a.today)
  const toggle = (no: string) => {
    setOpen(open === no ? null : no)
    requestAnimationFrame(() => document.getElementById("pay-" + no)?.scrollIntoView({ behavior: "smooth", block: "center" }))
  }

  const row = (c: Charge) => {
    const k = a.kid(c.kid)
    const L = a.isLate(c)
    return (
      <Fragment key={c.no}>
        <div className={cx(s.tr, L ? s.late : !c.paid && s.due)}>
          <span className={s.no}>{c.no}</span>
          <span className={s.tx}>
            <b>{c.title}</b>
            <small>
              {k ? k.first + " · " : ""}
              {c.sub}
            </small>
            {L && <span className={s.lateTag}>po splatnosti</span>}
          </span>
          <span className={s.dd}>{c.paid ? `zaplaceno ${df(c.paid, true)}` : `${L ? "po splatnosti" : "splatné"} ${df(c.due as Date, true)}`}</span>
          <span className={s.am}>{fmt(c.amount)}</span>
          <span className={s.r}>
            {c.paid ? (
              <>
                <button type="button" className={ui.lnk} onClick={() => p.download(`Doklad ${c.no}`, c.doc)}>
                  Doklad
                </button>
                {p.user.ico && (
                  <button type="button" className={ui.lnk} onClick={() => p.download(`Faktura ${c.no}`, `invoice:${c.no}`)}>
                    Faktura pro firmu
                  </button>
                )}
                {c.insurable && (
                  <LocalizedClientLink className={ui.lnk} href={ROUTES.pojistovny}>
                    Pro pojišťovnu
                  </LocalizedClientLink>
                )}
              </>
            ) : (
              <button type="button" className={cx(ui.btn, ui.btnSm, L && ui.btnK)} aria-expanded={open === c.no} onClick={() => toggle(c.no)}>
                {open === c.no ? "Zavřít" : "Zaplatit"}
              </button>
            )}
          </span>
        </div>
        {open === c.no && !c.paid && (
          <div id={"pay-" + c.no}>
            <BankBox charge={c} />
          </div>
        )}
      </Fragment>
    )
  }

  return (
    <>
      <PageHead title="PLATBY" marker={marker} />
      <div className={s.sum}>
        <div>
          <span className={ui.lab}>K úhradě</span>
          <b>{fmt(sum)}</b>
        </div>
        <div>
          {late.length ? (
            <Pill tone="b">
              {late.length} po splatnosti · {fmt(late.reduce((x, c) => x + c.amount, 0))}
            </Pill>
          ) : a.open.length ? (
            <Pill tone="w">Nejbližší splatnost {df(a.open[0].due as Date, true)}</Pill>
          ) : (
            <Pill>Vše zaplaceno</Pill>
          )}
        </div>
        {a.open.length > 0 && (
          <button type="button" className={cx(ui.btn, ui.btnK)} onClick={() => toggle(a.open[0].no)}>
            Zaplatit nejbližší
            <Arrow />
          </button>
        )}
      </div>
      <section className={ui.blk}>
        <SectionHead n={1} title="Zaplaceno do" note="Školní rok 2026/27 · září–červen" />
        <div className={s.cov}>
          {a.kids
            .filter((k) => k.paidTill)
            .map((k) => {
              const till = a.paidTill(k) as Date
              const last = till.getFullYear() > 2027 || (till.getFullYear() === 2027 && till.getMonth() >= 5) ? 9 : schoolMonth(till)
              const next = a.open.find((c) => c.kid === k.id && c.extends)
              return (
                <div key={k.id} className={s.cv} style={kidVars(k)}>
                  <span className={s.who}>
                    <KidChip kid={k} />
                    <span>
                      <b>{k.first}</b>
                      <small>{k.group}</small>
                    </span>
                  </span>
                  <div className={s.mo}>
                    {SCHOOL_MONTHS.map((m, i) => (
                      <span key={m} className={cx(i <= last ? s.p : next && s.due, i === now && s.now)}>
                        {m}
                      </span>
                    ))}
                  </div>
                  <span className={s.till}>
                    <b>{df(till, true)}</b>
                    <small>
                      {k.plan}
                      {next ? ` · další do ${df(next.due as Date)}` : " · celý rok ✓"}
                    </small>
                  </span>
                </div>
              )
            })}
          <em>↑ teď jsme tady · šrafované = čeká na platbu</em>
        </div>
      </section>
      <section className={ui.blk}>
        <SectionHead n={2} title="K úhradě" />
        {a.open.length ? (
          <div className={ui.tbl}>
            <div className={cx(s.tr, s.hd)}>
              <span className={s.no}>Číslo</span>
              <span>Za co</span>
              <span className={s.dd}>Splatnost</span>
              <span style={{ textAlign: "right" }}>Částka</span>
              <span />
            </div>
            {a.open.map(row)}
          </div>
        ) : (
          <p className={ui.sub}>
            <b>Nic.</b> Všechno je zaplacené, díky!
          </p>
        )}
      </section>
      <section className={ui.blk}>
        <SectionHead
          n={3}
          title="Zaplacené"
          end={
            <button type="button" className={ui.lnk} onClick={() => p.download(`Výpis plateb ${p.area.today.getFullYear()}`, `statement:${p.area.today.getFullYear()}`)}>
              Výpis za rok PDF
            </button>
          }
        />
        <div className={ui.tbl}>{a.paid.map(row)}</div>
      </section>
      <section className={ui.blk}>
        <SectionHead n={4} title="Jak platit" />
        <dl className={ui.dlist}>
          <div>
            <dt>Účet</dt>
            <dd>
              {a.data.bank.account}{" "}
              <small>
                {a.data.bank.bankName} · {a.data.bank.holder}
              </small>
            </dd>
            <button
              type="button"
              className={ui.lnk}
              onClick={() => {
                navigator.clipboard?.writeText(a.data.bank.account).catch(() => {})
                p.toast("Zkopírováno", a.data.bank.account)
              }}
            >
              Kopírovat
            </button>
          </div>
          <div>
            <dt>Variabilní symbol</dt>
            <dd>
              číslo platby bez písmen <small>např. P-2027-018 → 2027018</small>
            </dd>
          </div>
          <div>
            <dt>Od zaměstnavatele</dt>
            <dd>
              Kurzovné jde zaplatit z FKSP nebo benefitů. <small>Fakturu na firmu vystavíme — zapni si ji v nastavení.</small>
            </dd>
            <LocalizedClientLink className={ui.lnk} href={ROUTES.nastaveni}>
              Fakturace
            </LocalizedClientLink>
          </div>
        </dl>
      </section>
    </>
  )
}

/** Pod předpisem: převod s kopírováním, QR (zástupný), karta / peněženka. */
function BankBox({ charge: c }: { charge: Charge }) {
  const p = useAccount()
  const a = p.area
  const copy = (v: string) => {
    navigator.clipboard?.writeText(v).catch(() => {})
    p.toast("Zkopírováno", v)
  }
  const rows: [string, string, boolean][] = [
    ["Číslo účtu", a.data.bank.account, true],
    ...(a.data.bank.iban ? ([["IBAN", a.data.bank.iban, true]] as [string, string, boolean][]) : []),
    ["Částka", fmt(c.amount), true],
    ["Var. symbol", c.vs ?? vs(c.no), true],
    ["Zpráva", c.no, false],
  ]
  return (
    <div className={s.bank}>
      <div>
        <h3>Zaplatit {fmt(c.amount)}</h3>
        <dl>
          {rows.map(([k, v, cp]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
              {cp ? (
                <button type="button" className={ui.lnk} onClick={() => copy(k === "Částka" ? String(c.amount) : v)}>
                  Kopírovat
                </button>
              ) : (
                <span />
              )}
            </div>
          ))}
        </dl>
        <p>Převod spárujeme do druhého dne. Rychlejší je karta — platba se propíše hned.</p>
        <div className={s.bankActs}>
          <button type="button" className={cx(ui.btn, ui.btnK)} onClick={() => p.payCharge(c.no)}>
            Zaplatit kartou
            <Arrow />
          </button>
          <button type="button" className={ui.btn} onClick={() => p.payCharge(c.no, true)}>
            Apple / Google Pay
          </button>
        </div>
      </div>
      <div className={s.qrw}>
        {c.spd ? <SpdQr value={c.spd} className={s.qr} /> : <QrCode seed={+vs(c.no) || 7} className={s.qr} />}
        <small>
          QR platba —
          <br />
          naskenuj v bance
        </small>
      </div>
    </div>
  )
}

/** QR platba (formát SPD české bankovní asociace) — naskenuje ji každá česká banka. */
function SpdQr({ value, className }: { value: string; className?: string }) {
  const [svg, setSvg] = useState("")
  useEffect(() => {
    let live = true
    void import("qrcode").then((q) =>
      q.toString(value, { type: "svg", margin: 1, errorCorrectionLevel: "M" }).then((t) => {
        if (live) setSvg(t)
      })
    )
    return () => {
      live = false
    }
  }, [value])
  return <div className={className} role="img" aria-label="QR kód pro platbu" dangerouslySetInnerHTML={{ __html: svg }} />
}
