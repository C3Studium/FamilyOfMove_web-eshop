"use client"

import Image from "next/image"
import { useEffect, useId, useRef, useState, useTransition } from "react"

import type {
  CommissionNote,
  CommissionUpload,
} from "@lib/util/made-to-order"
import { toCommissionMessages } from "@lib/util/made-to-order"
import { compressImage } from "@lib/util/compress-image"

import styles from "./style.module.scss"
import { EditableText, useText } from "@c3studium/valecms/texts"

const MAX_PHOTOS = 6
/* Pokladna ukládá sama: text po odkliknutí z pole a během psaní po téhle pauze,
   ať je uložený dřív, než zákazník klikne na „Zaplatit" (brána čte uložený brief). */
const AUTOSAVE_DELAY_MS = 1200
/* Horní mez pro VSTUPNÍ soubor — komprese ho pak stlačí na pár set kB. Není to
   limit uploadu (ten řeší komprese), jen pojistka proti nesmyslně velkému souboru. */
const MAX_SOURCE_BYTES = 40 * 1024 * 1024
const ACCEPT = "image/jpeg,image/png,image/webp,image/heic"

type Draft = { id: string; name: string; preview: string; upload: CommissionUpload }

type Props = {
  /** Free text already saved — the brief as it stands. */
  note: string
  /** Photos already saved, as URLs. */
  photos: string[]
  /** What the piece is, for the heading. */
  title?: string
  /**
   * The owner's instruction — „co mi pošlete": rozměry, fotku místa, barvu… Set per product in
   * the admin (production profile → „Otázka pro zákazníka"), mirrored onto the product and shown
   * here as the brief's lede. Empty → the generic lede stands in.
   */
  prompt?: string
  /** Diary entries, when this is rendering against a placed order. */
  notes?: CommissionNote[]
  /**
   * `checkout` edits one brief in place; `order` appends to a diary that already has history
   * in it, so the saved entries are listed above the box.
   */
  variant: "checkout" | "order"
  /**
   * Skryje vlastní hlavičku (eyebrow + nadpis + lede) — pro použití v popupu,
   * kde titulek nese chrome modalu (`Modal.Title`) a druhý nadpis by byl navíc.
   */
  hideHeader?: boolean
  onSubmitAction: (input: {
    note: string
    keepPhotos: string[]
    newPhotos: CommissionUpload[]
  }) => Promise<{ success: boolean; message?: string; photos?: string[]; notes?: CommissionNote[] }>
  /**
   * Volá se po ULOŽENÍ s tím, jestli brief má obsah (text NEBO fotka). Checkout
   * i express podle toho pouští/blokují krok k platbě — u zakázky musí být
   * vyplněná aspoň jedna věc. Rodič si počáteční stav seeduje sám z uloženého briefu.
   */
  onCompletionChange?: (complete: boolean) => void
}

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index])

const readAsBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error("read failed"))
    reader.readAsDataURL(file)
  })

/**
 * The brief for a commissioned piece: what the customer wants, in their words and their
 * photographs.
 *
 * A zakázka is the one thing in the shop that does not exist yet, so it is the one thing that
 * cannot be described by a product page. „Takhle vypadá ta fasáda", „v téhle modré, ne té na
 * fotce" — that is the difference between the right piece and an expensive misunderstanding,
 * and it needs a picture more than it needs a paragraph.
 *
 * It stays open after the order is placed, because what someone meant usually becomes sayable
 * only once they can see the thing starting.
 */
export default function CommissionBrief({
  note,
  photos,
  title,
  prompt,
  notes = [],
  variant,
  hideHeader = false,
  onSubmitAction,
  onCompletionChange,
}: Props) {
  /* Věty z administrace (Právní věci a texty → Texty obchodu). */
  const texty = {
    "zakazka.brief_vyzva": useText("zakazka.brief_vyzva"),
  }
  const [text, setText] = useState(note)
  const [kept, setKept] = useState(photos)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [entries, setEntries] = useState(notes)

  /*
   * Když rodič pošle čerstvé vlákno (popup ho po otevření načte znovu, ať tam
   * jsou i odpovědi provozovny, co přišly po načtení stránky), překresli zápisy.
   * Jen varianta „order" má vlákno. Klíčujeme přes množinu id — ne přes identitu
   * pole —, jinak by prázdný default `[]` (vzniká při každém renderu) spouštěl
   * smyčku. Vlastní přidání (`setEntries` po odeslání) prop nemění, takže ho to
   * nepřepíše.
   */
  const notesSignature = notes.map((entry) => entry.id).join("|")
  useEffect(() => {
    if (variant === "order") setEntries(notes)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notesSignature, variant])
  const [status, setStatus] = useState<{ kind: "idle" | "saved" | "error"; message?: string }>({
    kind: "idle",
  })
  /** Fotka otevřená přes celou obrazovku (zvětšení z vlákna). */
  const [lightbox, setLightbox] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const fileInput = useRef<HTMLInputElement>(null)
  const fieldId = useId()

  const total = kept.length + drafts.length

  /*
   * Samoukládání — jen v pokladně (14. 10. 2026). Zákazník čekal, že se poznámka
   * a fotky uloží samy; tlačítko „Uložit k zakázce" přehlédl a k platbě ho pak
   * nepustila brána. Deník u objednávky (`order`) dál odesílá tlačítkem — tam je
   * každé uložení zpráva do provozovny a nesmí odejít samo.
   *
   * `latest` drží stav synchronně (setState se projeví až po renderu, uložení
   * spuštěné hned po něm by poslalo starou verzi); `saved` je naposledy uložený
   * stav, ať se zbytečně neukládá totéž. Uložení běží jedno po druhém — co se
   * mezitím změní, pošle smyčka hned po něm. Fotky jde během ukládání jen
   * prohlížet, text se píše dál.
   */
  const autoSave = variant === "checkout"
  const [saving, setSaving] = useState(false)
  const latest = useRef({ text: note, kept: photos, drafts: [] as Draft[] })
  const saved = useRef({ text: note, kept: photos })
  const inFlight = useRef(false)
  const again = useRef(false)
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (typingTimer.current) clearTimeout(typingTimer.current)
    },
    []
  )

  const runAutoSave = async () => {
    if (!autoSave) return
    if (inFlight.current) {
      again.current = true
      return
    }
    inFlight.current = true
    setSaving(true)
    try {
      do {
        again.current = false
        const snap = latest.current
        const unchanged =
          snap.drafts.length === 0 &&
          snap.text === saved.current.text &&
          sameList(snap.kept, saved.current.kept)
        if (unchanged) continue

        const sentDrafts = new Set(snap.drafts.map((draft) => draft.id))
        const result = await onSubmitAction({
          note: snap.text,
          keepPhotos: snap.kept,
          newPhotos: snap.drafts.map((draft) => draft.upload),
        })

        if (!result.success) {
          setStatus({ kind: "error", message: result.message ?? "Nepovedlo se to uložit." })
          break
        }

        const savedPhotos = result.photos ?? snap.kept
        saved.current = { text: snap.text, kept: savedPhotos }

        /*
         * Během ukládání mohl zákazník dál psát, přidat fotku nebo nějakou
         * odebrat — nic z toho se nesmí přepsat výsledkem. Ponechané fotky
         * jsou ty, které jsou v `latest` TEĎ, plus právě nahrané z konceptů,
         * které mezitím neodebral (server vrací ponechané a za nimi nové ve
         * stejném pořadí). Rozdíl proti uloženému stavu pošle další kolo.
         */
        const uploaded = savedPhotos.filter((url) => !snap.kept.includes(url))
        const stillWanted = new Set(latest.current.drafts.map((draft) => draft.id))
        const uploadedKept =
          uploaded.length === snap.drafts.length
            ? uploaded.filter((_, index) => stillWanted.has(snap.drafts[index].id))
            : uploaded
        const nextKept = [
          ...latest.current.kept.filter((url) => savedPhotos.includes(url) || !snap.kept.includes(url)),
          ...uploadedKept.filter((url) => !latest.current.kept.includes(url)),
        ]
        const remainingDrafts = latest.current.drafts.filter((draft) => !sentDrafts.has(draft.id))
        latest.current = { ...latest.current, kept: nextKept, drafts: remainingDrafts }
        setKept(nextKept)
        setDrafts(remainingDrafts)
        if (
          remainingDrafts.length > 0 ||
          latest.current.text !== saved.current.text ||
          !sameList(nextKept, saved.current.kept)
        ) {
          again.current = true
        }
        setStatus({ kind: "saved" })
        onCompletionChange?.(Boolean(snap.text.trim()) || savedPhotos.length > 0)
      } while (again.current)
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  /** Nový stav do `latest` (a do Reactu) a v pokladně hned uložit. */
  const changePhotos = (next: { kept?: string[]; drafts?: Draft[] }) => {
    latest.current = { ...latest.current, ...next }
    if (next.kept) setKept(next.kept)
    if (next.drafts) setDrafts(next.drafts)
    void runAutoSave()
  }

  /*
   * Samoukládání v pokladně běží na pozadí a nic nezamyká (3. 11. 2026):
   * zákazník po napsání textu čekal, než mohl přidat fotky. Změny za běhu
   * zařadí fronta v `runAutoSave`. Zamyká jen ruční odeslání deníku (`order`).
   */
  const busy = isPending

  const pick = async (files: FileList | null) => {
    if (!files?.length) return
    setStatus({ kind: "idle" })

    const room = MAX_PHOTOS - total
    if (room <= 0) {
      setStatus({ kind: "error", message: `Víc než ${MAX_PHOTOS} fotek bohužel nejde přidat.` })
      return
    }

    const accepted: Draft[] = []
    for (const file of Array.from(files).slice(0, room)) {
      if (file.size > MAX_SOURCE_BYTES) {
        setStatus({
          kind: "error",
          message: `„${file.name}" je moc velká — přidejte prosím menší.`,
        })
        continue
      }
      // Zmenšit a zkomprimovat (cíl ~800 kB). Když to prohlížeč neumí (typicky
      // HEIC na desktopu), vezmi originál — backend má na fotku dost velký strop.
      let upload = await compressImage(file).catch(() => null)
      if (!upload) {
        const data = await readAsBase64(file).catch(() => null)
        if (!data) continue
        upload = { filename: file.name, mime_type: file.type, data }
      }
      accepted.push({
        id: `${file.name}-${file.size}-${accepted.length}`,
        name: file.name,
        preview: upload.data,
        upload,
      })
    }

    if (fileInput.current) fileInput.current.value = ""
    if (!accepted.length) return
    changePhotos({ drafts: [...latest.current.drafts, ...accepted] })
  }

  const save = () => {
    if (isPending) return
    if (!text.trim() && !kept.length && !drafts.length) {
      setStatus({ kind: "error", message: texty["zakazka.brief_vyzva"] })
      return
    }

    startTransition(async () => {
      const result = await onSubmitAction({
        note: text,
        keepPhotos: kept,
        newPhotos: drafts.map((draft) => draft.upload),
      })

      if (!result.success) {
        setStatus({ kind: "error", message: result.message ?? "Nepovedlo se to uložit." })
        return
      }

      if (result.photos) setKept(result.photos)
      if (result.notes) {
        setEntries(result.notes)
        // The order variant appends; once saved the box starts empty again.
        setText("")
        setKept([])
      }
      setDrafts([])
      latest.current = result.notes
        ? { text: "", kept: [], drafts: [] }
        : { text, kept: result.photos ?? kept, drafts: [] }
      setStatus({ kind: "saved" })

      // Krok k platbě se odemyká podle ULOŽENÉHO briefu: text nebo aspoň jedna
      // fotka. (Order varianta je deník, žádnou bránu neřídí.)
      if (variant === "checkout") {
        const savedPhotos = result.photos ?? kept
        onCompletionChange?.(Boolean(text.trim()) || savedPhotos.length > 0)
      }
    })
  }

  return (
    <section
      className={variant === "order" ? styles.rootOrder : styles.root}
      aria-busy={isPending || undefined}
      data-testid="commission-brief"
    >
      {!hideHeader && (
        <header className={styles.header}>
          <p className={styles.eyebrow}>Zakázková výroba</p>
          <h3 className={styles.heading}>
            {variant === "order" ? "Napište mi" : "Co si představujete?"}
          </h3>
          {title && <p className={styles.piece}>{title}</p>}
          <p className={styles.lede}>
            {variant === "order"
              ? <EditableText id="zakazka.brief_poznamka" />
              : prompt?.trim()
              ? prompt
              : <EditableText id="zakazka.brief_kosik" />}
          </p>
        </header>
      )}

      {/* data-lenis-prevent: the thread scrolls itself, otherwise Lenis eats the wheel
          and touch and scrolls the page instead of the conversation. */}
      {variant === "order" && entries.length > 0 && (
        <ol
          className={styles.thread}
          data-lenis-prevent
          data-testid="commission-thread"
        >
          {toCommissionMessages(entries).map((msg) => (
            <li
              key={msg.key}
              className={
                msg.author === "customer" ? styles.entryMine : styles.entryAtelier
              }
            >
              <span className={styles.entryWho}>
                {msg.author === "customer" ? "Vy" : "Provozovna"}
              </span>
              {msg.text && <p className={styles.entryText}>{msg.text}</p>}
              {msg.photos.length > 0 && (
                <div className={styles.entryPhotos}>
                  {msg.photos.map((url) => (
                    <button
                      key={url}
                      type="button"
                      className={styles.entryPhoto}
                      onClick={() => setLightbox(url)}
                      aria-label="Zvětšit fotku"
                    >
                      <Image src={url} alt="" width={220} height={160} unoptimized />
                    </button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      {/* Note on the left, photos on the right — side by side where there is room, stacked on a
          phone (the grid wraps on its own). The order variant keeps the single column it had, so
          the diary above still reads as one thread. */}
      <div className={variant === "order" ? styles.fields : styles.fieldsGrid}>
        <div className={styles.noteCol}>
          <label className={styles.label} htmlFor={fieldId}>
            Poznámka
          </label>
          <textarea
            id={fieldId}
            className={styles.textarea}
            value={text}
            rows={variant === "order" ? 3 : 6}
            maxLength={2000}
            placeholder="Rozměry, barva, nápis, kam to přijde…"
            onChange={(event) => {
              const value = event.target.value
              setText(value)
              latest.current = { ...latest.current, text: value }
              setStatus({ kind: "idle" })
              if (autoSave) {
                if (typingTimer.current) clearTimeout(typingTimer.current)
                typingTimer.current = setTimeout(() => void runAutoSave(), AUTOSAVE_DELAY_MS)
              }
            }}
            onBlur={() => {
              if (!autoSave) return
              if (typingTimer.current) clearTimeout(typingTimer.current)
              void runAutoSave()
            }}
            disabled={isPending}
            data-testid="commission-note-input"
          />
        </div>

        <div className={styles.photosCol}>
          <span className={styles.label}>
            Fotky <em className={styles.labelHint}>nepovinné</em>
          </span>

          {/* Empty state is one big dropzone that fills the column next to the note, so the right
              half is an invitation rather than a small button adrift in whitespace. Once a photo is
              in, it becomes the thumbnail grid with a small add tile. */}
          {total === 0 ? (
            <button
              type="button"
              className={styles.dropzone}
              onClick={() => fileInput.current?.click()}
              disabled={busy}
              data-testid="commission-add-photo"
            >
              <span className={styles.dropIcon} aria-hidden="true">
                +
              </span>
              <span className={styles.dropText}>Přidat fotky</span>
              <span className={styles.dropHint}>
                JPG nebo PNG, až {MAX_PHOTOS} fotek
              </span>
            </button>
          ) : (
            <div className={styles.photos}>
              {kept.map((url) => (
                <figure key={url} className={styles.photo}>
                  <Image src={url} alt="" width={120} height={120} unoptimized />
                  <button
                    type="button"
                    onClick={() =>
                      changePhotos({
                        kept: latest.current.kept.filter((u) => u !== url),
                      })
                    }
                    disabled={busy}
                    aria-label="Odebrat fotku"
                  >
                    ×
                  </button>
                </figure>
              ))}
              {drafts.map((draft) => (
                <figure key={draft.id} className={styles.photoDraft}>
                  <Image src={draft.preview} alt="" width={120} height={120} unoptimized />
                  <button
                    type="button"
                    onClick={() =>
                      changePhotos({
                        drafts: latest.current.drafts.filter((d) => d.id !== draft.id),
                      })
                    }
                    disabled={busy}
                    aria-label="Odebrat fotku"
                  >
                    ×
                  </button>
                </figure>
              ))}

              {total < MAX_PHOTOS && (
                <button
                  type="button"
                  className={styles.add}
                  onClick={() => fileInput.current?.click()}
                  disabled={busy}
                  data-testid="commission-add-photo"
                >
                  <span aria-hidden="true">+</span>
                  Přidat
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <input
        ref={fileInput}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={(event) => void pick(event.target.files)}
        data-testid="commission-file-input"
      />

      <div className={styles.actions}>
        {/* V pokladně se ukládá samo — tlačítko jen u deníku objednávky, kde
            každé odeslání je zpráva do provozovny. */}
        {!autoSave && (
          <button
            type="button"
            className={styles.save}
            onClick={save}
            disabled={isPending}
            data-testid="commission-save"
          >
            {isPending ? "Ukládám…" : "Odeslat do provozovny"}
          </button>
        )}
        <span
          className={status.kind === "error" ? styles.error : styles.ok}
          role="status"
          aria-live="polite"
          data-testid="commission-status"
        >
          {status.kind === "error"
            ? status.message
            : saving
            ? drafts.length
              ? "Nahrávám fotky…"
              : "Ukládám…"
            : status.kind === "saved"
            ? <EditableText id="checkout.commission_brief_1" />
            : autoSave
            ? `Ukládá se samo · ${total}/${MAX_PHOTOS} fotek`
            : `${total}/${MAX_PHOTOS} fotek`}
        </span>
      </div>

      {/* Zvětšení fotky z vlákna přes celou obrazovku — klik kamkoli zavře. */}
      {lightbox && (
        <div
          className={styles.lightbox}
          role="dialog"
          aria-modal="true"
          aria-label="Fotka přes celou obrazovku"
          onClick={() => setLightbox(null)}
        >
          <Image
            src={lightbox}
            alt=""
            width={1600}
            height={1600}
            unoptimized
            className={styles.lightboxImg}
          />
        </div>
      )}
    </section>
  )
}
