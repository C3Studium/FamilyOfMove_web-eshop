import { isBalikovnaPickupMethod } from "../../../../../lib/shipping-rates"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import { generateCpLabelWorkflow } from "../../../../../workflows/generate-cp-label"
import { notifyMerchant } from "../../../../../lib/notify"
import {
  LINE_QUANTITY_FIELDS,
  lineQuantityOf,
} from "../../../../../lib/order-quantity"
import { ensureParcelTracking } from "../../../../../lib/parcel-tracking/start"
import { isPersonalPickupOrder } from "../../../../../lib/personal-pickup"
import {
  labelPerParcel,
  parcelDefaultsFor,
  type ParcelDefaults,
  type ParcelLabel,
} from "../../../../../lib/cp-label-parcels"
import { jeVelikost, pocetKusu } from "../../../../../modules/ceskaPostaFulfillment/parcel"

/** Velikost a počet balíků, jak odešly ČP (z `fulfillment.data`). */
const sentParcelOf = (fulfillment: any): { size: string | null; count: number; codes: string[] } => {
  const data = fulfillment?.data ?? {}
  const codes = Array.isArray(data.parcel_codes)
    ? (data.parcel_codes as unknown[]).map(String)
    : typeof data.parcel_code === "string"
      ? [data.parcel_code]
      : []
  return {
    size: typeof data.size_category === "string" ? data.size_category : null,
    count: Math.max(1, Number(data.parcel_count) || codes.length || 1),
    codes,
  }
}

/**
 * Přístupy k ČP jsou KOMPLETNÍ až se všemi šesti údaji — stejná podmínka, jakou
 * má fulfillment provider (`ceskaPostaFulfillment` hasCredentials). Dřív se tu
 * kontroloval jen TOKEN+SECRET, takže tlačítko „Vygenerovat štítek" svítilo,
 * i když chyběl POST_CODE / LOCATION_NUMBER — a podání pak spadlo do režimu
 * „jen záznam" (bez štítku). Teď gate odpovídá realitě podání.
 */
const cpCredentialsReady = (): boolean =>
  Boolean(
    process.env.BALIKOVNA_API_URL &&
      process.env.BALIKOVNA_API_TOKEN &&
      process.env.BALIKOVNA_API_SECRET &&
      process.env.BALIKOVNA_API_CUSTOMER_ID &&
      process.env.BALIKOVNA_API_POST_CODE &&
      process.env.BALIKOVNA_API_LOCATION_NUMBER
  )

/**
 * The carrier label for an order's parcel, as a downloadable PDF.
 *
 * ## Where a label actually comes from
 *
 * Not from us. A Česká pošta label carries a barcode that ČP issued when the
 * parcel was booked; printing something that merely *looks* like one produces a
 * parcel the post office will refuse, after she has taped it shut. So this
 * route never generates a label — it returns the one the carrier gave us.
 *
 * `createFulfillment` stores those in the fulfilment's `labels` (and the
 * provider can serve more through `getFulfillmentDocuments`). While the shop
 * runs in record-only mode there are none, and this route says so plainly
 * rather than returning an empty PDF.
 *
 * ## What this means today
 *
 * Until the ČP B2B account exists (P4-2, `docs/TODO-carrier-account.md`) this
 * always answers „no label yet, book the parcel in the ČP portal". The moment
 * credentials land and the provider starts returning labels, the same button
 * starts downloading real ones — no further wiring.
 */

type LabelResponse = {
  available: boolean
  reason?: string
  labels: Array<{
    url: string
    tracking_number: string | null
    pdf_base64?: string | null
  }>
  /**
   * Kam zásilka jede — u Balíkovny podle manuálu ČP: adresa štítku je
   * „BALÍKOVNA, {ZIP} {NAME}" (PSČ výhradně z pole zip widgetu, ne z adresy).
   * Admin to ukazuje pod tlačítky, aby šlo ověřit celý řetěz checkout →
   * objednávka → štítek i dřív, než existují ČP přístupy.
   */
  destination?: {
    type: "balikovna"
    zip: string | null
    name: string | null
    address: string | null
    address_line: string | null
  } | null
  /** Co je špatně, ale nebrání odpovědi — admin je ukáže oranžově. */
  warnings?: string[]
  /** Jsou nastavené ČP přístupy? Widget podle toho nabídne „Vygenerovat". */
  credentials_ready?: boolean
  /** Trvalý odkaz na PDF štítku v úložišti (MinIO), když už byl vygenerován. */
  label_url?: string | null
  /** Název souboru pro stažení: `Stitek-Jmeno-Prijmeni-0026.pdf`. */
  filename?: string | null
  /** Kdy byl štítek vygenerován (ISO), když byl. */
  generated_at?: string | null
  /** Co widget předvyplní před podáním (velikost podle výrobků, 1 balík). */
  parcel_defaults?: ParcelDefaults
  /** Jak zásilka odešla: velikost a počet balíků. */
  parcel?: { size: string | null; count: number } | null
  /** Vícekusová zásilka: každý balík jako samostatné PDF („1/2", „2/2"). */
  parcels?: ParcelLabel[]
}

const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)

  const { data: orders } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "metadata",
      "items.id",
      "items.title",
      // Množství přes detail i řádek — výslovné `items.quantity` z query.graph
      // nechodí (lib/order-quantity).
      ...LINE_QUANTITY_FIELDS,
      "items.metadata",
      "items.variant_id",
      "items.product_id",
      "shipping_methods.name",
      "shipping_methods.data",
      "fulfillments.id",
      "fulfillments.canceled_at",
      "fulfillments.data",
      "fulfillments.requires_shipping",
      "fulfillments.labels.url",
      "fulfillments.labels.tracking_number",
    ],
    filters: { id: req.params.orderId },
  })

  const order = orders[0] as any

  /*
   * Balíkovna context: který checkout zapsal do cart.metadata, to completion
   * přeneslo na objednávku. Jede-li objednávka do Balíkovny a místo chybí,
   * je to přesně ta chyba, kterou má admin UKÁZAT, ne spolknout.
   */
  // Jen výdejní místo — Balíkovna na adresu výdejnu nemá (16. 11. 2026).
  const viaBalikovna = (order?.shipping_methods ?? []).some((method: any) =>
    isBalikovnaPickupMethod(method)
  )
  const orderMeta = (order?.metadata ?? {}) as Record<string, unknown>
  const pointZip =
    typeof orderMeta.balikovna_point_zip === "string"
      ? orderMeta.balikovna_point_zip
      : null
  const pointName =
    typeof orderMeta.balikovna_point_name === "string"
      ? orderMeta.balikovna_point_name
      : null
  const destination: LabelResponse["destination"] = viaBalikovna
    ? {
        type: "balikovna",
        zip: pointZip,
        name: pointName,
        address:
          typeof orderMeta.balikovna_point_address === "string"
            ? orderMeta.balikovna_point_address
            : null,
        // Formát štítku dle manuálu ČP — ZIP z widgetu, nikdy z adresy.
        address_line:
          pointZip && pointName ? `BALÍKOVNA, ${pointZip} ${pointName}` : null,
      }
    : null
  const warnings: string[] = []
  if (viaBalikovna && (!pointZip || !pointName)) {
    warnings.push(
      "Objednávka jede do Balíkovny, ale nemá uložené výdejní místo — bez něj štítek nepůjde vystavit. Zkontrolujte, že zákazník místo vybral (metadata objednávky)."
    )
  }

  // Trvalá kopie štítku + stav přístupů — pro widget na detailu objednávky.
  const credentialsReady = cpCredentialsReady()
  const labelUrl =
    typeof orderMeta.cp_label_url === "string" && orderMeta.cp_label_url
      ? orderMeta.cp_label_url
      : null
  const labelFilename =
    typeof orderMeta.cp_label_filename === "string" && orderMeta.cp_label_filename
      ? orderMeta.cp_label_filename
      : null
  const labelGeneratedAt =
    typeof orderMeta.cp_label_generated_at === "string" &&
    orderMeta.cp_label_generated_at
      ? orderMeta.cp_label_generated_at
      : null

  const parcelDefaults = parcelDefaultsFor({
    items: (order?.items ?? []).map((item: any) => ({ ...item, quantity: lineQuantityOf(item) })),
    balikovnaPickup: viaBalikovna,
    fragile: (order?.shipping_methods ?? []).some((method: any) => method?.data?.fragile === true),
  })

  const withContext = (body: LabelResponse): LabelResponse => ({
    ...body,
    parcel_defaults: parcelDefaults,
    destination,
    warnings,
    credentials_ready: credentialsReady,
    label_url: labelUrl,
    filename: labelFilename,
    generated_at: labelGeneratedAt,
  })

  // ?parcel=stock|zakazka — a mixed order ships as TWO parcels when she
  // wants: the stock items now, the commission when the kiln says so. The
  // split is by the line-item marker the checkout writes; each variant gets
  // its own podací lístek. Default (no param) = everything in one.
  const parcel =
    req.query.parcel === "stock" || req.query.parcel === "zakazka"
      ? req.query.parcel
      : "all"
  const isCommissionItem = (item: any) =>
    Boolean((item?.metadata as any)?.made_to_order)
  const parcelItems = (order?.items ?? []).filter((item: any) =>
    parcel === "all"
      ? true
      : parcel === "zakazka"
        ? isCommissionItem(item)
        : !isCommissionItem(item)
  )

  if (!order) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      "Objednávka nebyla nalezena."
    )
  }

  if (parcel !== "all" && !parcelItems.length) {
    res.status(200).json(
      withContext({
        available: false,
        reason:
          parcel === "zakazka"
            ? "V objednávce žádná zakázka není — stačí jeden lístek."
            : "V objednávce nejsou skladové položky — stačí jeden lístek.",
        labels: [],
      })
    )
    return
  }

  // The ČP nAPI credentials gate everything real. Named plainly so the
  // button can exist today and start working the day the account does.
  if (!process.env.BALIKOVNA_API_TOKEN || !process.env.BALIKOVNA_API_SECRET) {
    res.status(200).json({
      ...withContext({
        available: false,
        reason:
          "Podací lístek zatím nejde vytvořit — čekáme na přístupy k České poště (B2B účet). Jakmile budou, tlačítko začne fungovat samo.",
        labels: [],
      }),
      parcel,
      items: parcelItems.map((item: any) => ({
        title: item.title,
        quantity: lineQuantityOf(item),
      })),
    } as never)
    return
  }

  // Plnění se štítkem, jinak první se zbožím — plnění bez dopravy (balné
  // z nativní stránky) štítek nemá. Viz POST níž.
  const liveFulfillments = (order.fulfillments || []).filter(
    (item: any) => !item?.canceled_at && item?.requires_shipping !== false
  )
  const fulfillment =
    liveFulfillments.find((item: any) => typeof item?.data?.label_pdf_base64 === "string") ??
    liveFulfillments[0]

  /*
   * Bez plnění = štítek ještě nebyl. Žádný důvod (21. 11. 2026, vývojář):
   * plnění vzniká právě štítkem, takže dřívější „Nejdřív ji připravte
   * k odeslání" posílalo pryč od jediného tlačítka, které to vyřeší. Widget
   * rovnou ukáže volbu velikosti a počtu balíků.
   */
  if (!fulfillment) {
    res.status(200).json(
      withContext({
        available: false,
        labels: [],
      })
    )
    return
  }

  /*
   * nAPI vrací PDF štítku base64 přímo v odpovědi podání a provider ho ukládá
   * do `fulfillment.data.label_pdf_base64` (label_url zůstává prázdné — žádná
   * URL u dopravce neexistuje). Admin z base64 udělá blob a otevře ho; filtr
   * jen podle URL by skutečně podanou zásilku vydával za „bez štítku".
   */
  const pdfBase64 =
    typeof fulfillment?.data?.label_pdf_base64 === "string" &&
    fulfillment.data.label_pdf_base64
      ? (fulfillment.data.label_pdf_base64 as string)
      : null

  const labels = (fulfillment.labels || [])
    .filter((label: any) => label?.url || pdfBase64)
    .map((label: any, index: number) => ({
      url: label.url || "",
      tracking_number: label.tracking_number ?? null,
      // PDF nese jen první štítek — podání je jedno volání s jedním PDF.
      pdf_base64: index === 0 ? pdfBase64 : null,
    }))

  if (!labels.length) {
    const recordOnly = fulfillment?.data?.mode === "manual"

    res.status(200).json(
      withContext({
        available: false,
        reason: recordOnly
          ? "Zásilka zatím není podaná u České pošty, takže štítek neexistuje. Podejte ji v portálu České pošty — jakmile bude e-shop napojený, štítek se stáhne odsud."
          : "Dopravce zatím štítek nevrátil. Zkuste to prosím za chvíli.",
        labels: [],
      })
    )
    return
  }

  const sent = sentParcelOf(fulfillment)
  const parcels = pdfBase64 && sent.count > 1 ? await labelPerParcel(pdfBase64, sent.codes) : []
  res.status(200).json(
    withContext({ available: true, labels, parcel: { size: sent.size, count: sent.count }, parcels })
  )
}

/**
 * Název souboru štítku: dohledatelný podle zákazníka a čísla objednávky.
 * `Stitek-Jmeno-Prijmeni-0026.pdf` — bez diakritiky a mezer, ať projde všude.
 */
const labelFilenameFor = (order: any): string => {
  const name = [
    order?.shipping_address?.first_name ?? order?.customer?.first_name,
    order?.shipping_address?.last_name ?? order?.customer?.last_name,
  ]
    .filter(Boolean)
    .join(" ")
    .trim()
  const slug = fold(name || "zakaznik")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
  const id = order?.display_id ?? String(order?.id ?? "").slice(-6)
  return `Stitek-${slug || "zakaznik"}-${id}.pdf`
}

/**
 * „Vygenerovat štítek" — podá zásilku České poště (vznikne štítek + číslo
 * zásilky) BEZ odeslání, uloží PDF do úložiště a vrátí trvalý odkaz. Objednávka
 * zůstane „K odeslání"; zákazníkovi nic nechodí (to až na „Zásilku jsem předala
 * dopravci"). Viz `generateCpLabelWorkflow`.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)

  if (!cpCredentialsReady()) {
    res.status(200).json({
      available: false,
      labels: [],
      credentials_ready: false,
      reason:
        "Štítek zatím nejde vytvořit — chybí kompletní přístupy k České poště. " +
        "Potřeba je BALIKOVNA_API_URL, TOKEN, SECRET, CUSTOMER_ID, POST_CODE a " +
        "LOCATION_NUMBER (to se tahá z ČP endpointu podle CONTRACT_NUMBER). " +
        "Jakmile budou nastavené, tlačítko začne fungovat.",
    } as LabelResponse)
    return
  }

  const { data: orders } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "display_id",
      "email",
      "metadata",
      "shipping_address.first_name",
      "shipping_address.last_name",
      "customer.first_name",
      "customer.last_name",
      "shipping_methods.name",
      "shipping_methods.data",
      "shipping_methods.shipping_option.provider_id",
      "fulfillments.id",
      "fulfillments.canceled_at",
      "fulfillments.shipped_at",
      "fulfillments.data",
    ],
    filters: { id: req.params.orderId },
  })
  const order = orders[0] as any
  if (!order) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Objednávka nebyla nalezena.")
  }

  /*
   * Osobní odběr se neposílá — není co podávat.
   *
   * Čte se sdíleným pravidlem (`lib/personal-pickup`), ne vlastní kopií:
   * zakázka s cenou po domluvě vzniká na odběr a dopravu dostane až
   * v administraci, a Medusa data metody SLUČUJE, takže vedle
   * `service_code: "DR"` zůstane `personal_pickup: true`. Zdejší kopie na to
   * skočila a u #69 štítek odmítla vystavit hláškou „objednávka je na osobní
   * odběr", přestože zásilka jela Českou poštou (5. 11. 2026).
   */
  if (isPersonalPickupOrder(order)) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Objednávka je na osobní odběr — žádný štítek se nevystavuje."
    )
  }

  const international = (order.shipping_methods ?? []).some((method: any) => {
    const data = method?.data ?? {}
    return data.international === true || data.service_code === "INT"
  })
  if (international) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Balík do zahraničí se podává ručně na poště — štítek se odsud nevytváří. Po podání potvrďte předání dopravci."
    )
  }

  // Jen zásilky České pošty (Balíkovna / Do ruky). Jiní dopravci sem nepatří —
  // štítek by se tím stejně nevygeneroval.
  const viaCp = (order.shipping_methods ?? []).some((method: any) => {
    const provider = String(method?.shipping_option?.provider_id ?? "")
    return (
      provider.includes("ceska-posta") ||
      fold(String(method?.name ?? "")).includes("balikovna") ||
      fold(String(method?.name ?? "")).includes("balik") ||
      fold(String(method?.name ?? "")).includes("posta")
    )
  })
  if (!viaCp) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Tahle objednávka nejede Českou poštou — štítek odsud vytvořit nejde."
    )
  }

  // Testovací generování (?test=1): dočasně nasadíme zkušební výdejnu (zip
  // 10000), kterou ČP TEST prostředí zná — reálnou výdejnu z widgetu test
  // odmítá (247 INVALID_ADDRESS). Slouží k ověření celého toku štítku (PDF,
  // e-mail, uložení) na testovacím účtu. Razítko hned zase smažeme, ať na
  // objednávce nezůstane a nepřepíše reálnou výdejnu.
  const isTest =
    String(req.query.test ?? "") === "1" || req.query.test === "true"
  const orderModule = req.scope.resolve(Modules.ORDER) as any

  /*
   * Velikost a počet balíků z widgetu (21. 11. 2026). Provider je čte
   * z metadat objednávky — jiná cesta dovnitř `createFulfillment` z workflow
   * nevede. Píšou se VŽDY (i prázdné), ať nezůstane volba z minulého
   * štítku: Medusa metadata slučuje, vynechaný klíč by přežil.
   * Balíkovna na výdejnu jen jeden balík (víc ČP tiše zahodí).
   */
  const volba = (req.body ?? {}) as { size?: unknown; packages?: unknown; weight_kg?: unknown; fragile?: unknown }
  const vaha = Number(volba.weight_kg)
  const naVydejnu = (order.shipping_methods ?? []).some((method: any) =>
    isBalikovnaPickupMethod(method)
  )
  await orderModule.updateOrders([
    {
      id: req.params.orderId,
      metadata: {
        ...(order.metadata ?? {}),
        cp_parcel_size: jeVelikost(volba.size) ? volba.size : "",
        cp_parcel_count: naVydejnu ? 1 : pocetKusu(volba.packages ?? 1, "DR"),
        cp_parcel_weight: Number.isFinite(vaha) && vaha > 0 && vaha <= 50 ? vaha : "",
        cp_parcel_fragile: naVydejnu || typeof volba.fragile !== "boolean" ? "" : volba.fragile ? "1" : "0",
        ...(isTest ? { cp_test_zip: "10000" } : {}),
      },
    },
  ])

  // Podání u ČP (vznikne štítek) bez odeslání. Brána i razítko dobírky jsou
  // uvnitř workflow — případné „nezaplaceno" vyhodí srozumitelnou hlášku sem.
  try {
    await generateCpLabelWorkflow(req.scope).run({
      input: {
        order_id: req.params.orderId,
        created_by: (req as any).auth_context?.actor_id ?? null,
      },
    })
  } finally {
    if (isTest) {
      // Smaž cp_test_zip, ZACHOVEJ zbytek (workflow mezitím razítkuje
      // cp_dobirka/cp_email) — proto čteme čerstvá metadata.
      const { data: fresh } = await query.graph({
        entity: "order",
        fields: ["id", "metadata"],
        filters: { id: req.params.orderId },
      })
      const freshMeta = { ...(((fresh[0] as any)?.metadata ?? {}) as Record<string, unknown>) }
      // Medusa metadata při update SLUČUJE — vynechaný klíč zůstane (změřeno
      // 11. 10. 2026 na #39: `delete` nechal cp_test_zip="10000" na objednávce,
      // další ostrý štítek by jel na zkušební výdejnu). Klíč se maže prázdným
      // řetězcem; i kdyby zůstal jako "", provider ho bere jako „není".
      freshMeta.cp_test_zip = ""
      await orderModule
        .updateOrders([{ id: req.params.orderId, metadata: freshMeta }])
        .catch(() => undefined)
    }
  }

  // Po podání načteme štítek z fulfillmentu (base64 od ČP).
  const { data: afterOrders } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "display_id",
      "metadata",
      "shipping_address.first_name",
      "shipping_address.last_name",
      "customer.first_name",
      "customer.last_name",
      "fulfillments.id",
      "fulfillments.canceled_at",
      "fulfillments.shipped_at",
      "fulfillments.data",
      "fulfillments.requires_shipping",
    ],
    filters: { id: req.params.orderId },
  })
  const afterOrder = afterOrders[0] as any
  // Štítek nese plnění se zbožím. Plnění bez dopravy (balné z nativní stránky)
  // žádný štítek nemá — kdyby se vzalo, hlásilo by „štítek nevznikl".
  const liveFulfillments = (afterOrder?.fulfillments || []).filter(
    (item: any) => !item?.canceled_at && item?.requires_shipping !== false
  )
  const fulfillment =
    liveFulfillments.find((item: any) => typeof item?.data?.label_pdf_base64 === "string") ??
    liveFulfillments[0]
  const pdfBase64 =
    typeof fulfillment?.data?.label_pdf_base64 === "string" &&
    fulfillment.data.label_pdf_base64
      ? (fulfillment.data.label_pdf_base64 as string)
      : null
  const trackingNumber =
    typeof fulfillment?.data?.parcel_code === "string"
      ? (fulfillment.data.parcel_code as string)
      : null

  if (!pdfBase64) {
    const recordOnly = fulfillment?.data?.mode === "manual"
    // Konkrétní důvod od brány (když nějaký je) — např. 247 neplatná adresa
    // v testovacím prostředí, 250 chybí e-mail, 261 velikost. Lepší než obecné
    // „zkontrolujte přístupy".
    const carrierError =
      typeof fulfillment?.data?.carrier_error === "string"
        ? (fulfillment.data.carrier_error as string)
        : null
    res.status(200).json({
      available: false,
      labels: [],
      credentials_ready: cpCredentialsReady(),
      reason: recordOnly
        ? carrierError
          ? `Zásilka se podala jen jako záznam — Česká pošta ji nepřijala: ${carrierError}`
          : "Zásilka se podala jen jako záznam (bez napojení na ČP) — štítek nevznikl. " +
            "Nejspíš chybí přístupy (BALIKOVNA_API_POST_CODE / LOCATION_NUMBER). Zkontrolujte ČP přístupy."
        : "Česká pošta zatím štítek nevrátila. Zkuste to prosím za chvíli.",
    } as LabelResponse)
    return
  }

  // Trvalá kopie do úložiště (MinIO) — ČP nemá reprint API, tak ať štítek
  // nezávisí jen na jednom záznamu. Název podle zákazníka a čísla objednávky.
  const filename = labelFilenameFor(afterOrder)
  let labelUrl: string | null = null
  try {
    const fileModule = req.scope.resolve(Modules.FILE)
    const [uploaded] = await fileModule.createFiles([
      {
        filename,
        mimeType: "application/pdf",
        content: pdfBase64,
        access: "private" as const,
      },
    ])
    labelUrl = uploaded?.url ?? null
  } catch {
    // Úložiště je doplněk — i bez něj se štítek stáhne z base64 níž.
  }

  const generatedAt = new Date().toISOString()
  try {
    const orderModule = req.scope.resolve(Modules.ORDER) as any
    await orderModule.updateOrders([
      {
        id: afterOrder.id,
        metadata: {
          ...((afterOrder.metadata ?? {}) as Record<string, unknown>),
          cp_label_url: labelUrl,
          cp_label_filename: filename,
          cp_label_tracking: trackingNumber,
          cp_label_generated_at: generatedAt,
        },
      },
    ])
  } catch {
    // Razítko je jen pro rychlé zobrazení v GET — štítek vracíme tak jako tak.
  }

  // Sledování zásilky začíná štítkem (docs/sledovani-zasilek.md §4): záznam
  // s podacím číslem, fáze „label", job se pak ptá ČP. Testovací štítek
  // (?test=1) záznam zakládá TAKÉ — s poznámkou, ať jde simulace vyzkoušet.
  // Fail-open: chyba sledování nikdy nesmí shodit vrácení štítku.
  if (trackingNumber) {
    try {
      await ensureParcelTracking(req.scope, {
        order_id: afterOrder.id,
        parcel_code: trackingNumber,
        service_code:
          typeof fulfillment?.data?.service_code === "string"
            ? String(fulfillment.data.service_code).toUpperCase()
            : ((order.shipping_methods ?? [])
                .map((method: any) => method?.data?.service_code)
                .find((code: unknown) => typeof code === "string" && code) as
                | string
                | undefined) ?? null,
        note: isTest ? "test label" : null,
      })
    } catch (error) {
      req.scope
        .resolve(ContainerRegistrationKeys.LOGGER)
        .warn(
          `[sledování] Záznam sledování pro ${trackingNumber} se nepodařilo založit: ${
            (error as Error)?.message ?? String(error)
          }`
        )
    }
  }

  // Štítek i majitelce do schránky (adresa z Nastavení → E-maily, jinak env),
  // ať ho má po ruce i mimo administraci. Odkaz na PDF + podací číslo; chyba
  // e-mailu nesmí shodit vrácení štítku. Klíč na den, ať reprint nezahltí.
  try {
    await notifyMerchant(req.scope, {
      key: `mn:cp-label:${afterOrder.id}:${generatedAt.slice(0, 10)}`,
      title: `Štítek České pošty je připravený — objednávka #${
        afterOrder.display_id ?? ""
      }`,
      description: [
        filename,
        trackingNumber ? `podací číslo ${trackingNumber}` : null,
        labelUrl ? `stáhnout: ${labelUrl}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      audience: "owner",
      email: true,
      resource: { id: afterOrder.id, type: "order" },
    }).catch(() => undefined)
  } catch {
    // Upozornění je doplněk — štítek vracíme tak jako tak.
  }

  const sent = sentParcelOf(fulfillment)
  const parcels = sent.count > 1 ? await labelPerParcel(pdfBase64, sent.codes) : []

  res.status(200).json({
    available: true,
    credentials_ready: true,
    label_url: labelUrl,
    filename,
    generated_at: generatedAt,
    parcel: { size: sent.size, count: sent.count },
    parcels,
    labels: [
      {
        url: labelUrl ?? "",
        tracking_number: trackingNumber,
        pdf_base64: pdfBase64,
      },
    ],
  } as LabelResponse)
}
