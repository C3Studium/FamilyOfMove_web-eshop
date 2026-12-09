import { cartFunnel } from "../cart-funnel"

const now = new Date("2026-12-01T12:00:00Z")
const vcera = "2026-11-30T10:00:00Z"
const zbozi = [{ id: "i1" }]

describe("cartFunnel", () => {
  it("deset košíků jednoho člověka je jeden člověk", () => {
    const carts = Array.from({ length: 10 }, () => ({
      created_at: vcera,
      email: "Jana@Example.cz",
      items: zbozi,
    }))
    const funnel = cartFunnel(carts, [], now)
    expect(funnel.abandoned_known).toBe(1)
    expect(funnel.abandoned).toBe(1)
  })

  it("kdo nakonec objednal, nedokončený není", () => {
    const funnel = cartFunnel(
      [
        { created_at: vcera, email: "jana@example.cz", items: zbozi },
        { created_at: vcera, email: "petr@example.cz", items: zbozi },
      ],
      [{ email: "JANA@example.cz" }],
      now
    )
    expect(funnel.completed).toBe(1)
    expect(funnel.abandoned_known).toBe(1)
    expect(funnel.started).toBe(2)
    expect(funnel.abandonment_rate).toBe(0.5)
  })

  it("dokončené jsou objednávky, ne košíky s razítkem", () => {
    const funnel = cartFunnel(
      [
        { created_at: vcera, completed_at: vcera, email: "a@example.cz", items: zbozi },
        { created_at: vcera, completed_at: vcera, email: "b@example.cz", items: zbozi },
      ],
      [{ email: "a@example.cz" }],
      now
    )
    expect(funnel.completed).toBe(1)
    expect(funnel.abandoned).toBe(0)
  })

  it("košík bez e-mailu se počítá zvlášť, prázdný a čerstvý vůbec", () => {
    const funnel = cartFunnel(
      [
        { created_at: vcera, items: zbozi },
        { created_at: vcera, items: [] },
        { created_at: "2026-12-01T11:30:00Z", items: zbozi },
      ],
      [],
      now
    )
    expect(funnel.abandoned_anonymous).toBe(1)
    expect(funnel.abandoned_known).toBe(0)
    expect(funnel.started).toBe(1)
  })

  it("nic = nuly, ne dělení nulou", () => {
    expect(cartFunnel([], [], now)).toEqual({
      started: 0,
      completed: 0,
      abandoned: 0,
      abandoned_known: 0,
      abandoned_anonymous: 0,
      abandonment_rate: 0,
    })
  })
})
