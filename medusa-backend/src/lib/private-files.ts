import { Client } from "minio"

import { connectionOf } from "../modules/minio-file/connection"

/**
 * Soukromé soubory — doklady s osobními údaji (štítky s adresou, faktury,
 * prezenční listiny, poukazy s kódem, fotky reklamací a zakázek).
 *
 * Leží v ODDĚLENÉM bucketu bez veřejné domény (`R2_PRIVATE_BUCKET`). V databázi
 * se ukládá adresa na náš backend, `…/admin/soubory?klic=<klíč>`:
 * - v administraci funguje přímo (route ověří přihlášení a přesměruje na
 *   podepsaný odkaz na pár minut),
 * - v odpovědích obchodu a v e-mailech se nahradí podepsaným odkazem
 *   s omezenou platností (`resolvePrivateUrls`).
 *
 * Bez `R2_PRIVATE_BUCKET` se nic nemění: soubory jdou do veřejného bucketu
 * jako dřív. Staré doklady s veřejnou adresou zůstávají funkční.
 */

/** Předpona `key` soukromého souboru v modulu souborů — podle ní `delete` ví, kde mazat. */
export const PRIVATE_KEY_PREFIX = "private/"
export const PRIVATE_FILE_PATH = "/admin/soubory"

/** Platnost podepsaných odkazů (sekundy). Podpis V4 víc než 7 dní neumí. */
export const PRIVATE_TTL = {
  admin: 5 * 60,
  store: 24 * 60 * 60,
  email: 7 * 24 * 60 * 60,
} as const

const isSafeKey = (key: string) =>
  key.length > 0 && !key.startsWith("/") && !key.split("/").includes("..") && !key.includes("\\")

export const privateFileUrl = (backendUrl: string, key: string): string =>
  `${backendUrl.replace(/\/+$/, "")}${PRIVATE_FILE_PATH}?klic=${encodeURIComponent(key)}`

/** Klíč ze soukromé adresy (na doméně nezáleží — backend se může stěhovat), jinak null. */
export const privateKeyFromUrl = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.includes(`${PRIVATE_FILE_PATH}?`)) return null
  try {
    const url = new URL(value)
    if (url.pathname !== PRIVATE_FILE_PATH) return null
    const key = url.searchParams.get("klic")
    return key && isSafeKey(key) ? key : null
  } catch {
    return null
  }
}

export type PrivateSigner = (key: string, ttlSeconds: number) => Promise<string>

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype

/**
 * Projde hodnotu (odpověď API, data e-mailu) a každou soukromou adresu nahradí
 * podepsaným odkazem. Vrací kopii; Date a jiné instance tříd nechá být.
 */
export async function resolvePrivateUrls<T>(value: T, ttlSeconds: number, signer: PrivateSigner | null): Promise<T> {
  if (!signer) return value
  const visit = async (node: unknown): Promise<unknown> => {
    if (typeof node === "string") {
      const key = privateKeyFromUrl(node)
      return key ? signer(key, ttlSeconds) : node
    }
    if (Array.isArray(node)) return Promise.all(node.map(visit))
    if (isPlainObject(node)) {
      const entries = await Promise.all(Object.entries(node).map(async ([k, v]) => [k, await visit(v)] as const))
      return Object.fromEntries(entries)
    }
    return node
  }
  return (await visit(value)) as T
}

let cached: { signer: PrivateSigner | null; bucket: string | null } | undefined

/**
 * Podepisovač z prostředí — vlastní klient S3, aby šel použít i tam, kam
 * kontejner Medusy nedosáhne (poskytovatel e-mailů). Null = soukromé úložiště
 * není nastavené.
 */
export const privateStorageFromEnv = (env: NodeJS.ProcessEnv = process.env) => {
  if (cached && env === process.env) return cached
  const bucket = env.R2_PRIVATE_BUCKET?.trim() || null
  const endpoint = env.R2_ENDPOINT?.trim()
  const accessKey = env.R2_ACCESS_KEY_ID?.trim()
  const secretKey = env.R2_SECRET_ACCESS_KEY?.trim()
  let result: { signer: PrivateSigner | null; bucket: string | null } = { signer: null, bucket: null }
  if (bucket && endpoint && accessKey && secretKey) {
    const connection = connectionOf(endpoint)
    const client = new Client({
      endPoint: connection.host,
      port: connection.port,
      useSSL: connection.useSSL,
      accessKey,
      secretKey,
      region: "auto",
    })
    result = {
      bucket,
      signer: (key, ttl) => client.presignedGetObject(bucket, key, Math.max(1, Math.min(ttl, PRIVATE_TTL.email))),
    }
  }
  if (env === process.env) cached = result
  return result
}

export const isPrivateStorageEnabled = () => privateStorageFromEnv().signer !== null

/**
 * Adresa, kterou jde stáhnout ze serveru (miniatura do PDF, „Stáhnout fotku"):
 * soukromá → podepsaný odkaz na pár minut, ostatní beze změny.
 */
export const toFetchableUrl = async (url: string, signer: PrivateSigner | null = privateStorageFromEnv().signer) => {
  const key = privateKeyFromUrl(url)
  return key && signer ? signer(key, PRIVATE_TTL.admin) : url
}
