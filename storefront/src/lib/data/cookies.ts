import "server-only"
import { cookies as nextCookies } from "next/headers"
import { cookieSecure } from "@lib/util/cookie-secure"
import { REGION_CHOICE_COOKIE, REGION_CHOICE_MAX_AGE } from "@lib/util/region-choice"

export const getAuthHeaders = async (): Promise<
  { authorization: string } | {}
> => {
  try {
    const cookies = await nextCookies()
    const token = cookies.get("_medusa_jwt")?.value

    if (!token) {
      return {}
    }

    return { authorization: `Bearer ${token}` }
  } catch {
    return {}
  }
}

export const getCacheTag = async (tag: string): Promise<string> => {
  try {
    const cookies = await nextCookies()
    const cacheId = cookies.get("_medusa_cache_id")?.value

    if (!cacheId) {
      return ""
    }

    return `${tag}-${cacheId}`
  } catch (error) {
    return ""
  }
}

export const getCacheOptions = async (
  tag: string
): Promise<{ tags: string[] } | {}> => {
  if (typeof window !== "undefined") {
    return {}
  }

  const cacheTag = await getCacheTag(tag)

  if (!cacheTag) {
    return {}
  }

  return { tags: [`${cacheTag}`] }
}

export const setAuthToken = async (token: string) => {
  const cookies = await nextCookies()
  cookies.set("_medusa_jwt", token, {
    maxAge: 60 * 60 * 24 * 7,
    httpOnly: true,
    sameSite: "strict",
    secure: cookieSecure(process.env.NODE_ENV, process.env.NEXT_PUBLIC_BASE_URL),
  })
}

export const removeAuthToken = async () => {
  const cookies = await nextCookies()
  cookies.set("_medusa_jwt", "", {
    maxAge: -1,
  })
}

export const getCartId = async () => {
  const cookies = await nextCookies()
  return cookies.get("_medusa_cart_id")?.value
}

export const setCartId = async (cartId: string) => {
  const cookies = await nextCookies()
  cookies.set("_medusa_cart_id", cartId, {
    maxAge: 60 * 60 * 24 * 7,
    httpOnly: true,
    sameSite: "strict",
    secure: cookieSecure(process.env.NODE_ENV, process.env.NEXT_PUBLIC_BASE_URL),
  })
}

export const removeCartId = async () => {
  const cookies = await nextCookies()
  cookies.set("_medusa_cart_id", "", {
    maxAge: -1,
  })
}

const EXPRESS_CART_COOKIE = "_medusa_express_cart_id"

export const getExpressCartId = async () => {
  const cookies = await nextCookies()
  return cookies.get(EXPRESS_CART_COOKIE)?.value
}

export const setExpressCartId = async (cartId: string) => {
  const cookies = await nextCookies()
  cookies.set(EXPRESS_CART_COOKIE, cartId, {
    maxAge: 60 * 60 * 24,
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecure(process.env.NODE_ENV, process.env.NEXT_PUBLIC_BASE_URL),
  })
}

export const removeExpressCartId = async () => {
  const cookies = await nextCookies()
  cookies.set(EXPRESS_CART_COOKIE, "", {
    maxAge: -1,
  })
}

/** Země, kterou si zákazník vybral v přepínači (jen jeho vlastní volba, viz lib/util/region-choice). */
export const setRegionChoice = async (countryCode: string) => {
  const cookies = await nextCookies()
  cookies.set(REGION_CHOICE_COOKIE, countryCode.toLowerCase(), {
    maxAge: REGION_CHOICE_MAX_AGE,
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecure(process.env.NODE_ENV, process.env.NEXT_PUBLIC_BASE_URL),
  })
}
