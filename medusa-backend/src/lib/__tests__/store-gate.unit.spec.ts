import { SHOP_SERVER_HEADER, onlyFromShopServer } from "../store-gate"

const run = (env: Record<string, string | undefined>, headers: Record<string, string> = {}, path = "/store/carts") => {
  const res: any = { statusCode: 200 }
  res.status = jest.fn((code: number) => ((res.statusCode = code), res))
  res.json = jest.fn((body: unknown) => ((res.body = body), res))
  const next = jest.fn()
  onlyFromShopServer(env)({ headers, path, originalUrl: path } as any, res, next)
  return { res, next }
}

/**
 * S2: obchodní API (/store, přihlášení zákazníka) jen pro server webu.
 * Zapíná se STORE_API_PRIVATE=1; bez toho se nic nemění.
 */
describe("obchodní API jen pro server webu", () => {
  const on = { STORE_API_PRIVATE: "1", SERVICE_PAIR_SECRET: "tajne-heslo-webu" }

  it("vypnuté: pustí každého jako dřív", () => {
    expect(run({}).next).toHaveBeenCalledWith()
  })

  it("zapnuté: server webu se správnou hlavičkou projde", () => {
    expect(run(on, { [SHOP_SERVER_HEADER]: "tajne-heslo-webu" }).next).toHaveBeenCalledWith()
  })

  it("zapnuté: bez hlavičky nebo se špatnou 403", () => {
    for (const headers of [{}, { [SHOP_SERVER_HEADER]: "spatne" }, { [SHOP_SERVER_HEADER]: "" }]) {
      const { res, next } = run(on, headers)
      expect(next).not.toHaveBeenCalled()
      expect(res.statusCode).toBe(403)
    }
  })

  it("bez vlastního tajemství bere REVALIDATE_SECRET (jako párování obchodu)", () => {
    const env = { STORE_API_PRIVATE: "1", REVALIDATE_SECRET: "revalidace" }
    expect(run(env, { [SHOP_SERVER_HEADER]: "revalidace" }).next).toHaveBeenCalledWith()
  })

  it("zapnuté bez jakéhokoli tajemství zavře (a řekne proč), neotevře", () => {
    const { res, next } = run({ STORE_API_PRIVATE: "1" }, { [SHOP_SERVER_HEADER]: "" })
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(503)
  })
})
