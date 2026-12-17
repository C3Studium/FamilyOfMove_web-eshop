"use client"

/*
 * RODIČ přihlášeného účtu (prototyp `<MyAccount>` + components/shell).
 *
 * Drží: kdo je přihlášený, data kroužků a akce (`useArea`), toasty, překryv
 * platební brány a lístek „přidat / upravit dítě". Vlevo sloupec (kdo,
 * sekce s počty, odhlásit, pomoc), vpravo stránka (`children` = route).
 * Stránky dostanou totéž přes `useAccount()`.
 *
 * Sekce jsou skutečné adresy (/account, /account/deti …), ne hash —
 * obal je v layoutu, takže stav (omluvy, platby…) přechody přežije.
 */
import { usePathname, useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react"

import {
  getAccountExport,
  getCalendar,
  getCampInfo,
  getDocument,
  getEmployerInvoice,
  getPayment,
  getStatement,
  startPayment,
  type ApiAccount,
} from "@lib/data/activities"
import { saveCustomerPhoto } from "@lib/data/customer-photo"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { endDemo, signoutToBye, startDemo } from "./actions"
import AnimatedLayout from "./AnimatedLayout"
import AvatarFace from "./Avatar"
import { AccountCtx, LINKS, ROUTES, type AccountContext, type Avatar } from "./context"
import { demoAccountData, emptyAccountData } from "./demoData"
import { toDataSet } from "./remote"
import { HelpIcon, LogoutIcon, SECTION_ICONS } from "./icons"
import KidSheet from "./kids/KidSheet"
import type { AccountUser, AppRoute } from "./types"
import { EDGES, Note, PayingOverlay, ToBody, Toast, cx, ui } from "./ui"
import { useArea } from "./useArea"
import s from "./shell.module.scss"

type NavItem = { route: AppRoute; label: string; badge?: number; alert?: boolean }

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Která sekce je otevřená — adresa bývá s kódem země i bez něj. */
const routeOf = (path: string): AppRoute => {
  const seg = path.replace(/^\/[a-z]{2}(?=\/)/, "").split("/")[2] ?? ""
  const hit = (Object.entries(ROUTES) as [AppRoute, string][]).find(([, href]) => href.split("/")[2] === seg && seg)
  return hit ? hit[0] : "prehled"
}

/** Oříznutý čtverec 512 px jako JPEG (stejně jako dřívější fotka profilu). */
const cropToSquare = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const img = new Image()
    const url = URL.createObjectURL(file)
    img.onload = () => {
      const c = document.createElement("canvas")
      c.width = c.height = 512
      const x = c.getContext("2d")
      const m = Math.min(img.width, img.height)
      if (!x) return reject(new Error("canvas"))
      x.fillStyle = "#fff"
      x.fillRect(0, 0, 512, 512)
      x.drawImage(img, (img.width - m) / 2, (img.height - m) / 2, m, m, 0, 0, 512, 512)
      URL.revokeObjectURL(url)
      resolve(c.toDataURL("image/jpeg", 0.86))
    }
    img.onerror = () => reject(new Error("image"))
    img.src = url
  })

export default function Shell({
  user: initialUser,
  demo,
  ordersOnTheWay,
  countryCode,
  activities,
  children,
}: {
  user: AccountUser
  demo: boolean
  /** Skutečný účet: data kroužků a táborů z backendu (`null` = nepodařilo se načíst). */
  activities?: ApiAccount | null
  /** Objednávky na cestě (počet u „Objednávky"). */
  ordersOnTheWay: number
  countryCode: string
  children: ReactNode
}) {
  const router = useRouter()
  const pathname = usePathname() ?? "/account"
  const current = routeOf(pathname)
  const [, startTransition] = useTransition()

  const [user, setUserState] = useState(initialUser)
  useEffect(() => setUserState(initialUser), [initialUser])
  const setUser = useCallback((u: Partial<AccountUser>) => setUserState((p) => ({ ...p, ...u })), [])

  const [toastS, setToastS] = useState({ k: "", t: "", on: false })
  const toastTimer = useRef<number | undefined>(undefined)
  const toast = useCallback((k: string, t: string) => {
    setToastS({ k, t, on: true })
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToastS((x) => ({ ...x, on: false })), 3200)
  }, [])

  // Skutečný účet = data z backendu (`/store/activities/account`), akce jdou na server.
  // UKÁZKA: plný účet = rodina Novákových, nový = prázdný (změny jen v prohlížeči).
  const real = user.mode === "real"
  const dataset = useMemo(
    () => (real ? (activities ? toDataSet(activities) : emptyAccountData) : user.mode === "full" ? demoAccountData : emptyAccountData),
    [real, activities, user.mode]
  )
  const remote = useMemo(
    () =>
      real && activities
        ? {
            excused: activities.state.excused,
            notif: activities.state.notif,
            credits: activities.state.credits ?? {},
            booked: activities.state.booked ?? {},
            joined: activities.state.joined ?? [],
            refresh: () => router.refresh(),
            toast,
          }
        : undefined,
    [real, activities, router, toast]
  )
  const area = useArea(dataset, `fom-acc-st:${user.mode}`, remote)

  // Návrat z platební brány (`/account/platby?platba=apay_…`): ověřit stav a dát vědět.
  useEffect(() => {
    if (!real) return
    const id = new URLSearchParams(window.location.search).get("platba")
    if (!id) return
    void (async () => {
      const r = await getPayment(id)
      if (r.ok && r.data.state === "paid") toast("Zaplaceno", "Děkujeme, platba prošla. Doklad najdeš u platby.")
      else if (r.ok && r.data.state === "pending") toast("Platba se zpracovává", "Jakmile ji banka potvrdí, uvidíš ji tady.")
      else if (r.ok) toast("Platba neproběhla", "Můžeš to zkusit znovu, nebo zaplatit převodem (QR kód).")
      window.history.replaceState(null, "", window.location.pathname)
      router.refresh()
    })()
  }, [real]) // eslint-disable-line react-hooks/exhaustive-deps
  const [paying, setPaying] = useState<string | null>(null)
  const [sheet, setSheet] = useState<{ open: boolean; id?: string }>({ open: false })

  // Avatar: předvolba v prohlížeči; fotka (skutečný účet) z Medusy.
  const [avatar, setAvatarState] = useState<Avatar>(initialUser.photoUrl ? "photo" : "ini")
  useEffect(() => {
    try {
      const v = localStorage.getItem("fom-avatar") as Avatar | null
      if (v && (v !== "photo" || initialUser.photoUrl)) setAvatarState(v)
    } catch {
      /* bez úložiště zůstane výchozí */
    }
  }, [initialUser.photoUrl])
  const setAvatar = useCallback((a: Avatar) => {
    setAvatarState(a)
    try {
      localStorage.setItem("fom-avatar", a)
    } catch {
      /* nevadí */
    }
  }, [])

  const uploadPhoto = useCallback(
    async (file: File) => {
      try {
        const data = await cropToSquare(file)
        if (demo) {
          setUser({ photoUrl: data })
          setAvatar("photo")
          toast("Fotka nahraná", "V ukázce jen v tomhle okně.")
          return
        }
        const res = await saveCustomerPhoto(data)
        if (!res.success) throw new Error(res.error ?? "")
        setUser({ photoUrl: data })
        setAvatar("photo")
        toast("Fotka nahraná", "Uložili jsme ji k účtu.")
        router.refresh()
      } catch {
        toast("Nepovedlo se", "Fotku se nepodařilo nahrát, zkus jinou.")
      }
    },
    [demo, router, setAvatar, setUser, toast]
  )

  const logout = useCallback(() => {
    startTransition(async () => {
      if (demo) await endDemo()
      else await signoutToBye(countryCode)
    })
  }, [countryCode, demo])

  const ctx: AccountContext = {
    user,
    setUser,
    area,
    demo,
    links: LINKS,
    toast,
    openKid: (id) => setSheet({ open: true, id }),
    payCharge: async (no, wallet = false) => {
      const c = area.charges.find((x) => x.no === no)
      if (!c) return
      if (real) {
        setPaying(wallet ? "Otevírám peněženku…" : "Otevírám platební bránu…")
        const r = await startPayment([no], wallet ? "wallet" : "card")
        if (r.ok) {
          window.location.href = r.data.redirect_url
          return
        }
        setPaying(null)
        toast("Platba kartou teď nejde", r.error)
        return
      }
      setPaying(wallet ? "Otevírám peněženku…" : "Ověřuji kartu…")
      try {
        // UKÁZKA: platební brána kroužků zatím není — jen předvedení.
        await wait(1100)
        setPaying("Zaplaceno ✓")
        await wait(600)
        area.pay(no)
        toast("Zaplaceno", `${c.title} · ${c.amount.toLocaleString("cs-CZ")} Kč`)
      } finally {
        setPaying(null)
      }
    },
    download: async (what, doc) => {
      if (!real) {
        toast("Stahuji PDF", `${what} (ukázka)`)
        return
      }
      if (!doc) {
        toast("Doklad zatím není", "Objeví se, jakmile ho spolek vystaví.")
        return
      }
      // `doc`: id dokladu, nebo `statement:<rok>` · `export` · `ics:<id>` · `invoice:<předpis>` · `info:<přihláška>` · `url:<adresa>`.
      const [kind, ...rest] = doc.split(":")
      const arg = rest.join(":")
      if (kind === "url") {
        window.open(arg, "_blank", "noopener")
        return
      }
      const r =
        kind === "statement" ? await getStatement(Number(arg))
        : kind === "export" ? await getAccountExport()
        : kind === "ics" ? await getCalendar(arg)
        : kind === "invoice" ? await getEmployerInvoice(arg)
        : kind === "info" ? await getCampInfo(arg)
        : await getDocument(doc)
      if (r.ok) window.open(r.data.url, "_blank", "noopener")
      else toast("Nepovedlo se", r.error)
    },
    logout,
    avatar,
    setAvatar,
    uploadPhoto,
    countryCode,
  }

  const nav: NavItem[] = useMemo(
    () => [
      { route: "prehled", label: "Přehled" },
      { route: "deti", label: "Děti", badge: area.kids.length },
      { route: "treninky", label: "Tréninky" },
      { route: "platby", label: "Platby", badge: area.open.length, alert: area.open.some(area.isLate) },
      { route: "pojistovny", label: "Pojišťovny", badge: area.claimable.length, alert: true },
      { route: "objednavky", label: "Objednávky", badge: ordersOnTheWay },
      { route: "nastaveni", label: "Nastavení" },
    ],
    [area, ordersOnTheWay]
  )

  // Aktivní sekce v pásu (telefon na výšku) nebo v levé liště (telefon
  // naležato) — posunout do záběru. Posouvá se jen pás / lišta: scrollIntoView
  // by hýbal i stránkou (na šířku ji posunul do strany).
  useEffect(() => {
    const a = document.querySelector<HTMLElement>(`.${s.nav} a[aria-current="page"]`)
    if (!a) return
    const strip = a.closest<HTMLElement>(`.${s.nav}`)
    if (strip && strip.scrollWidth > strip.clientWidth) {
      const r = a.getBoundingClientRect()
      strip.scrollLeft += r.left - strip.getBoundingClientRect().left - (strip.clientWidth - r.width) / 2
    }
    const rail = a.closest<HTMLElement>(`.${s.side}`)
    if (rail && rail.scrollHeight > rail.clientHeight + 1) {
      const r = a.getBoundingClientRect()
      rail.scrollTop += r.top - rail.getBoundingClientRect().top - (rail.clientHeight - r.height) / 2
    }
  }, [current])

  const name = `${user.first} ${user.last}`.trim() || user.email

  return (
    <AccountCtx.Provider value={ctx}>
      <div className={s.wrap} style={EDGES} data-fom-page="ucet">
        <div className={s.app}>
          <aside className={s.side}>
            <div className={s.who}>
              <span className={cx(s.av, avatar === "ini" && s.yi)}>
                <AvatarFace avatar={avatar} name={name} photoUrl={user.photoUrl} />
              </span>
              <div>
                <b>{name}</b>
                <small>{user.email}</small>
              </div>
            </div>
            <nav aria-label="Účet">
              <ul className={s.nav}>
                {nav.map((n, i) => (
                  <li key={n.route}>
                    <LocalizedClientLink href={ROUTES[n.route]} aria-current={n.route === current ? "page" : undefined}>
                      <i className={s.ico}>{SECTION_ICONS[n.route]}</i>
                      <b>0{i + 1}</b>
                      <span>{n.label}</span>
                      {n.badge ? <em className={n.alert ? s.emY : undefined}>{n.badge}</em> : null}
                    </LocalizedClientLink>
                  </li>
                ))}
                {/* Jen v levé liště naležato — jinak je pomoc v lístku pod sekcemi. */}
                <li className={s.railOnly}>
                  <LocalizedClientLink href={LINKS.help}>
                    <i className={s.ico}>{HelpIcon}</i>
                    <span>Podpora</span>
                  </LocalizedClientLink>
                </li>
              </ul>
            </nav>
            <button type="button" className={cx(ui.lnk, s.out)} onClick={logout}>
              <i className={s.ico}>{LogoutIcon}</i>
              <span>Odhlásit se</span>
            </button>
            <Note seed={741} kicker="Potřebuješ poradit?" className={s.help}>
              Napiš nám, odpovíme do druhého dne.
              <br />
              <LocalizedClientLink href={LINKS.help}>Podpora a FAQ →</LocalizedClientLink>
            </Note>
          </aside>
          <div className={s.main}>
            <AnimatedLayout routeKey={current}>{children}</AnimatedLayout>
          </div>
        </div>
      </div>
      <ToBody>
        <KidSheet open={sheet.open} kidId={sheet.id} area={area} parentName={name} onClose={() => setSheet({ open: false })} toast={toast} />
        <PayingOverlay show={!!paying} message={paying ?? ""} />
        <Toast kicker={toastS.k} text={toastS.t} show={toastS.on} />
        {demo && (
          <DemoSwitch
            mode={user.mode === "new" ? "new" : "full"}
            onPick={(m) =>
              startTransition(async () => {
                if (m === "out") await endDemo()
                else await startDemo(m)
              })
            }
            onReset={() => {
              area.reset()
              toast("Ukázka od začátku", "Všechno je zpátky na začátku")
            }}
          />
        )}
      </ToBody>
    </AccountCtx.Provider>
  )
}

/** JEN UKÁZKA — lístek vlevo dole: plný účet / nový účet / odhlásit + reset. */
function DemoSwitch({ mode, onPick, onReset }: { mode: "full" | "new"; onPick: (m: "full" | "new" | "out") => void; onReset: () => void }) {
  const [min, setMin] = useState(true)
  return (
    <div className={cx(s.dsw, min && s.dswMin)} style={{ ["--nc" as string]: "polygon(0 2%, 30% 0, 70% 3%, 100% 0, 99% 50%, 100% 100%, 60% 98%, 20% 100%, 0 98%, 1% 50%)" }}>
      <button type="button" className={s.dswX} onClick={() => setMin(!min)} aria-label={min ? "Rozbalit" : "Sbalit"}>
        {min ? "+" : "–"}
      </button>
      <small>Ukázka · data účtu</small>
      <div className={s.seg} role="group" aria-label="Ukázková data">
        {(
          [
            ["full", "Plný účet"],
            ["new", "Nový účet"],
            ["out", "Odhlásit"],
          ] as const
        ).map(([k, l]) => (
          <button key={k} type="button" aria-pressed={mode === k} onClick={() => onPick(k)}>
            {l}
          </button>
        ))}
      </div>
      <p>
        Plný = rodina Novákových se 2 dětmi.{" "}
        <button type="button" onClick={onReset}>
          Reset ukázky
        </button>
      </p>
    </div>
  )
}
