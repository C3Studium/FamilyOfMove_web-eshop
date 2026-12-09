import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"

import { popisPrijemce, ShippingLabelSchema, variabilniSymbolStitku, type ShippingLabelInput } from "../../../lib/shipping-label/input"
import { sendParcelNotice } from "../../../lib/shipping-label/notice"
import { postCodeOf, senderOf } from "../../../lib/shipping-label/sender"
import { cpSettings, jeZkusebniPosta, submitShippingLabel } from "../../../lib/shipping-label/submit"
import { labelDetail, labelRow } from "../../../lib/shipping-label/view"
import { SHIPPING_LABEL_MODULE } from "../../../modules/shipping-label"
import type ShippingLabelModuleService from "../../../modules/shipping-label/service"

/**
 * Stránka Štítky (30. 11. 2026, přání majitelka) — zásilka, která nešla přes
 * obchod, ale u České pošty být má.
 *
 * POST ji podá stejně jako objednávku (nevratné) a vrátí štítek s čárovým
 * kódem. Prázdný štítek, který poště nic neposílá, má vlastní trasu `blank`.
 */
const LIST_FIELDS = ["id", "state", "title", "data", "parcel_codes", "error", "created_at"] as const

export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const service = req.scope.resolve<ShippingLabelModuleService>(SHIPPING_LABEL_MODULE)
  const labels = await service.listShippingLabels(
    {},
    { select: [...LIST_FIELDS] as any, order: { created_at: "DESC" }, take: 50 }
  )
  res.json({
    labels: (labels as any[]).map(labelRow),
    credentials_ready: Boolean(cpSettings()),
    test_environment: jeZkusebniPosta(),
    sender: await senderOf(req.scope),
    post_code: postCodeOf(),
  })
}

export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const parsed = ShippingLabelSchema.safeParse(req.body ?? {})
  if (parsed.success === false) {
    const messages = [...new Set(parsed.error.issues.map((issue) => issue.message))]
    throw new MedusaError(MedusaError.Types.INVALID_DATA, messages.join(" "))
  }
  const input: ShippingLabelInput = {
    ...parsed.data,
    cod_vs: parsed.data.cod_amount ? variabilniSymbolStitku() : null,
  }
  const service = req.scope.resolve<ShippingLabelModuleService>(SHIPPING_LABEL_MODULE)
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)

  const settings = cpSettings()
  if (!settings) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Štítek České pošty teď nejde vytvořit — chybí přístupy k České poště. Prázdný štítek jde vytisknout i tak."
    )
  }

  /* Dvojklik nebo znovu odeslaný požadavek: totéž vyplnění už jednou prošlo. */
  const findExisting = async () =>
    ((await service.listShippingLabels({ request_key: input.request_key } as any, { take: 1 })) as any[])[0]
  const answerExisting = async (existing: any) => {
    if (existing.state === "sending") {
      throw new MedusaError(MedusaError.Types.CONFLICT, "Tenhle štítek se právě vytváří — počkejte prosím chvilku.")
    }
    res.json({ label: await labelDetail(existing) })
  }
  const existing = await findExisting()
  if (existing) return answerExisting(existing)

  let label: any
  try {
    /* Řádek vzniká PŘED voláním pošty: jedinečný klíč zastaví souběžné druhé podání. */
    label = await service.createShippingLabels({
      kind: "post",
      state: "sending",
      request_key: input.request_key,
      title: popisPrijemce(input),
      data: input as unknown as Record<string, unknown>,
      created_by: req.auth_context?.actor_id ?? null,
    } as any)
  } catch (error) {
    const raced = await findExisting()
    if (raced) return answerExisting(raced)
    throw error
  }

  const result = await submitShippingLabel(input, settings)
  if (result.state === "done") {
    logger.info(
      `[štítky] podána zásilka ${result.codes.join(", ")} (${input.service}, bez objednávky${
        input.cod_amount ? `, dobírka ${input.cod_amount} Kč / VS ${input.cod_vs}` : ""
      })`
    )
  } else {
    logger.error(`[štítky] ${label.id}: ${result.error}`)
  }
  const update = {
    id: label.id,
    state: result.state,
    error: result.error,
    ...(result.state === "done"
      ? { parcel_codes: result.codes as unknown as Record<string, unknown>, label_pdf_base64: result.pdf }
      : {}),
  }
  label = { ...label, ...update }
  await service.updateShippingLabels(update as any)

  /* E-mail příjemci až po uložení: i kdyby neodešel, štítek je v bezpečí. */
  const emailSent =
    result.state === "done" ? await sendParcelNotice(req.scope, { id: label.id, parcel_codes: result.codes }, input) : false

  res.json({ label: await labelDetail(label), email_sent: emailSent })
}
