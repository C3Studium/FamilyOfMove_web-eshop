import {
  callCeskaPosta,
  jeTestovaciProstredi,
  type CeskaPostaResponse,
} from "../../modules/ceskaPostaFulfillment/client"
import { chybaZOdpovedi, popisChyb, prectiOdpoved } from "../../modules/ceskaPostaFulfillment/parcel"
import { podaniZeStitku, type ShippingLabelInput } from "./input"

/** Přístupy k České poště z prostředí — tytéž, které dostává fulfillment provider. */
export type CpSettings = {
  apiUrl: string
  apiToken: string
  apiSecret: string
  customerId: string
  postCode: string
  locationNumber: number
}

type Env = Record<string, string | undefined>

/** Všech šest údajů, nebo nic (stejná podmínka jako provider a štítek objednávky). */
export const cpSettings = (env: Env = process.env): CpSettings | null => {
  const s = {
    apiUrl: (env.BALIKOVNA_API_URL ?? "").trim(),
    apiToken: (env.BALIKOVNA_API_TOKEN ?? "").trim(),
    apiSecret: (env.BALIKOVNA_API_SECRET ?? "").trim(),
    customerId: (env.BALIKOVNA_API_CUSTOMER_ID ?? "").trim(),
    postCode: (env.BALIKOVNA_API_POST_CODE ?? "").trim(),
    locationNumber: Number(env.BALIKOVNA_API_LOCATION_NUMBER),
  }
  const complete =
    s.apiUrl && s.apiToken && s.apiSecret && s.customerId && s.postCode && s.locationNumber
  return complete ? s : null
}

export const jeZkusebniPosta = (env: Env = process.env): boolean =>
  jeTestovaciProstredi((env.BALIKOVNA_API_URL ?? "").trim())

export type SubmitResult =
  | { state: "done"; codes: string[]; pdf: string; error: null }
  /** Pošta podání odmítla — nic nevzniklo, po opravě jde poslat znovu. */
  | { state: "failed"; error: string }
  /** Neví se, jestli u pošty zásilka vznikla. Znovu až po kontrole v portálu. */
  | { state: "unknown"; error: string }

const NEJISTE =
  "Není jisté, jestli u České pošty zásilka vznikla. Než štítek vytvoříte znovu, podívejte se do portálu pošty, ať nevznikne dvakrát."

/**
 * Jedno volání, NIKDY opakované: storno u pošty neexistuje a druhý pokus po
 * výpadku by mohl vyrobit druhou zásilku (viz `podejZasilku` u objednávek).
 */
export const submitShippingLabel = async (
  input: ShippingLabelInput,
  settings: CpSettings,
  call: typeof callCeskaPosta = callCeskaPosta
): Promise<SubmitResult> => {
  /* Chyba ve složení podání (chybí výdejna…) = nic se neposlalo. */
  let telo: Record<string, unknown>
  try {
    telo = podaniZeStitku(input, settings)
  } catch (error) {
    return { state: "failed", error: (error as Error)?.message ?? String(error) }
  }

  let odpoved: CeskaPostaResponse
  try {
    odpoved = await call(settings, "/ZSKService/v1/parcelService", "POST", telo)
  } catch (error) {
    return { state: "unknown", error: `${(error as Error)?.message ?? error}. ${NEJISTE}` }
  }

  if (odpoved.status >= 500) {
    return { state: "unknown", error: `Česká pošta odpověděla chybou ${odpoved.status}. ${NEJISTE}` }
  }
  if (odpoved.status < 200 || odpoved.status >= 300) {
    return {
      state: "failed",
      error: `Česká pošta zásilku nepřijala — ${chybaZOdpovedi(odpoved.status, odpoved.body, odpoved.raw)}`,
    }
  }

  const { ok, cislaZasilek, stitekBase64, chyby } = prectiOdpoved(odpoved.body)
  if (chyby.length) {
    return { state: "failed", error: `Česká pošta zásilku nepřijala — ${popisChyb(chyby)}` }
  }
  if (!ok || !cislaZasilek?.length) {
    return { state: "unknown", error: `Česká pošta odpověděla bez čísla zásilky. ${NEJISTE}` }
  }
  if (!stitekBase64) {
    return {
      state: "unknown",
      error: `Zásilka ${cislaZasilek.join(", ")} u České pošty vznikla, ale štítek v odpovědi chyběl. Vytiskněte ho v portálu pošty.`,
    }
  }
  return { state: "done", codes: cislaZasilek, pdf: stitekBase64, error: null }
}
