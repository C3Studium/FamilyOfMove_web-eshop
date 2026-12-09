import { ctePrimoZBackendu, visiPlatbaComgate } from "../kontroly"

/**
 * Dva plané poplachy z 2. 12. 2026 (souhrn 09:00–13:00, 32 hlášení):
 * dobírka #98 hlášená jako „nezachycená platba ComGate“ a obchod čtoucí
 * backend po soukromé síti Railway hlášený jako „služby si nerozumí“.
 */
const objednavka = (provider: string, captured = 0, status = "authorized") => ({
  status: "pending",
  payment_collections: [
    { status, amount: 695, captured_amount: captured, payments: [{ provider_id: provider }] },
  ],
})

describe("platby: autorizováno a nezachyceno hlídá jen ComGate", () => {
  it("ComGate bez zachycení je poplach (nenastavená notifikační URL)", () => {
    expect(visiPlatbaComgate(objednavka("pp_comgate_comgate"))).toBe(true)
  })

  it("dobírka, platba u pultu a testovací platba čekají na peníze z podstaty", () => {
    for (const provider of ["pp_dobirka_ceska-posta", "pp_osobni-odber_pickup", "pp_system_default"]) {
      expect(visiPlatbaComgate(objednavka(provider))).toBe(false)
    }
  })

  it("zachycená nebo zrušená ComGate platba poplach není", () => {
    expect(visiPlatbaComgate(objednavka("pp_comgate_comgate", 695))).toBe(false)
    expect(visiPlatbaComgate({ ...objednavka("pp_comgate_comgate"), status: "canceled" })).toBe(false)
  })

  it("bez údaje o platbě (session ještě bez payments) se bere poskytovatel ze session", () => {
    expect(
      visiPlatbaComgate({
        status: "pending",
        payment_collections: [
          { status: "authorized", amount: 10, captured_amount: 0, payment_sessions: [{ provider_id: "pp_comgate_comgate" }] },
        ],
      })
    ).toBe(true)
  })
})

describe("spárování: odkud obchod čte backend", () => {
  const ja = "https://admin.eshop.example"

  it("veřejná adresa backendu sedí", () => {
    expect(ctePrimoZBackendu(ja, ja, {})).toBe(true)
  })

  it("soukromá síť Railway k TOMUHLE backendu sedí (úspora z 30. 11.)", () => {
    expect(ctePrimoZBackendu("http://backend.railway.internal:8080", ja, { RAILWAY_PRIVATE_DOMAIN: "backend.railway.internal" })).toBe(true)
    // Bez proměnné od Railway stačí, že je to soukromá síť Railway.
    expect(ctePrimoZBackendu("http://backend.railway.internal:8080", ja, {})).toBe(true)
  })

  it("jiný backend (jiná služba nebo cizí adresa) je nesoulad", () => {
    expect(ctePrimoZBackendu("http://stary-backend.railway.internal:8080", ja, { RAILWAY_PRIVATE_DOMAIN: "backend.railway.internal" })).toBe(false)
    expect(ctePrimoZBackendu("https://dev.eshop.example", ja, {})).toBe(false)
  })
})
