"use server"

import { sdk } from "@lib/config"
import { toCzechErrorMessage } from "@lib/util/error-messages"
import { revalidateTag } from "next/cache"
import { getAuthHeaders, getCacheOptions, getCacheTag } from "./cookies"

export type CustomerPhoto = { url: string; updated_at: string | null }
export type PhotoResult = { success: boolean; error: string | null }

const PATH = "/store/customers/me/photo"

/** Vlastní profilová fotka, nebo `null` (nepřihlášený, bez fotky, výpadek). */
export const retrieveCustomerPhoto = async (): Promise<CustomerPhoto | null> => {
  const headers = await getAuthHeaders()
  if (!headers || !("authorization" in headers)) return null

  return sdk.client
    .fetch<{ photo: CustomerPhoto | null }>(PATH, {
      headers,
      next: { ...(await getCacheOptions("customers")) },
      cache: "force-cache",
    })
    .then(({ photo }) => photo)
    .catch(() => null)
}

/*
 * Chyba se vrací, nevyhazuje: produkční Next vyhozenou hlášku ze server action
 * zákazníkovi skryje.
 */
const change = async (method: "POST" | "DELETE", body?: { data: string }): Promise<PhotoResult> => {
  try {
    await sdk.client.fetch(PATH, {
      method,
      headers: { ...(await getAuthHeaders()) },
      ...(body ? { body } : {}),
      cache: "no-store",
    })
  } catch (error: any) {
    console.error(`[customer-photo] ${method}: ${error?.message ?? error}`)
    return { success: false, error: toCzechErrorMessage(error?.message ?? "") }
  }
  revalidateTag(await getCacheTag("customers"))
  return { success: true, error: null }
}

/** `data` = oříznutý čtverec jako data URL (viz `photo-crop`). */
export const saveCustomerPhoto = async (data: string) => change("POST", { data })

export const deleteCustomerPhoto = async () => change("DELETE")
