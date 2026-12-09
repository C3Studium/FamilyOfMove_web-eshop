import {
  accountOrdersLink,
  cartRecoverLink,
  complaintLink,
  orderConfirmedPath,
  orderLink,
  productLink,
  storefrontBase,
  storeLink,
  verifyEmailLink,
  withdrawalLink,
} from "../storefront-url"

/**
 * Every customer e-mail carries at least one link, and a wrong one is invisible
 * from this side: the build passes, the send succeeds, the address is
 * well-formed — and the customer lands on a 404.
 *
 * That is exactly what happened. These links pointed at `/objednavka/{id}` and
 * `/produkt/{product_id}`; the storefront routes are
 * `/[countryCode]/order/[id]/confirmed` and `/[countryCode]/products/[handle]`.
 * Two real mistakes — an invented path, and an id where a handle belongs — and
 * nothing in the repo disagreed with either.
 *
 * A third was suspected and was not real: a missing country segment. The
 * storefront's middleware 307-redirects any path without one, so that alone
 * never broke a link. We still emit the segment (see `storefront-url.ts`), and
 * these tests assert it — but as the canonical form, not as a fix for a bug.
 *
 * So these tests assert the *shape the storefront actually serves*. If someone
 * changes a route over there, this fails here, which is the only place the
 * mismatch can be noticed before a customer finds it.
 */
describe("customer e-mail links", () => {
  const env = process.env

  beforeEach(() => {
    process.env = { ...env }
    process.env.STOREFRONT_PUBLIC_URL = "https://eshop.example"
    delete process.env.MEDUSA_STOREFRONT_URL
    delete process.env.STOREFRONT_COUNTRY
  })

  afterAll(() => {
    process.env = env
  })

  it("emits the country segment, so the address in the e-mail is where they land", () => {
    expect(storefrontBase()).toBe("https://eshop.example/cz")
  })

  it("honours an override, in case a second region is ever added", () => {
    process.env.STOREFRONT_COUNTRY = "SK"
    expect(storefrontBase()).toBe("https://eshop.example/sk")
  })

  it("trims a trailing slash rather than emitting a double one", () => {
    process.env.STOREFRONT_PUBLIC_URL = "https://eshop.example/"
    expect(storefrontBase()).toBe("https://eshop.example/cz")
  })

  it("links an order to the page the storefront actually serves", () => {
    expect(orderLink({ id: "order_01" })).toBe(
      "https://eshop.example/cz/order/order_01/confirmed"
    )
  })

  it("links a product by handle — the storefront does not route products by id", () => {
    expect(productLink("miska-modra")).toBe(
      "https://eshop.example/cz/products/miska-modra"
    )
  })

  it("links an abandoned cart to the recovery page", () => {
    // Was built inline inside abandoned-cart.tsx off a different env chain.
    expect(cartRecoverLink("cart_01")).toBe(
      "https://eshop.example/cz/cart/recover/cart_01"
    )
  })

  it("links to the shop listing and to account orders", () => {
    expect(storeLink()).toBe("https://eshop.example/cz/store")
    expect(accountOrdersLink()).toBe(
      "https://eshop.example/cz/account/orders"
    )
  })

  it("links to reklamace and odstoupení — the pages the storefront serves", () => {
    expect(complaintLink()).toBe(
      "https://eshop.example/cz/reklamacni-protokol"
    )
    expect(withdrawalLink()).toBe(
      "https://eshop.example/cz/odstoupeni-od-smlouvy"
    )
  })

  it("links e-mail verification to the page the storefront serves, with the address encoded", () => {
    expect(verifyEmailLink("tok-1", "jana+test@seznam.cz")).toBe(
      "https://eshop.example/cz/verify-email?token=tok-1&email=jana%2Btest%40seznam.cz"
    )
  })

  it("returns nothing rather than a broken link when the id or handle is missing", () => {
    // A half-built URL in an e-mail is worse than no button: the customer
    // clicks it. Callers render the button only when this is non-empty.
    expect(orderLink({})).toBe("")
    expect(orderLink(null)).toBe("")
    expect(productLink(null)).toBe("")
    expect(productLink(undefined)).toBe("")
    expect(cartRecoverLink(null)).toBe("")
    expect(verifyEmailLink(null, "jana@seznam.cz")).toBe("")
    expect(verifyEmailLink("tok-1", null)).toBe("")
  })

  it("returns nothing when no storefront is configured", () => {
    delete process.env.STOREFRONT_PUBLIC_URL
    expect(storefrontBase()).toBe("")
    expect(orderLink({ id: "order_01" })).toBe("")
    expect(productLink("miska-modra")).toBe("")
    expect(cartRecoverLink("cart_01")).toBe("")
    expect(storeLink()).toBe("")
  })

  it("builds the ComGate balance-return path as a storefront-relative path (starts with /)", () => {
    // Musí začínat „/" — comgate `resolveStorefrontReturnUrl` jinak spadne na
    // fallback (/payment/{session}/confirmed → 404). Bez query i s ní.
    expect(orderConfirmedPath("order_01")).toBe("/cz/order/order_01/confirmed")
    expect(orderConfirmedPath("order_01", "paid")).toBe(
      "/cz/order/order_01/confirmed?platba=paid"
    )
  })

  it("honours STOREFRONT_COUNTRY on the balance-return path too", () => {
    process.env.STOREFRONT_COUNTRY = "SK"
    expect(orderConfirmedPath("order_01", "zruseno")).toBe(
      "/sk/order/order_01/confirmed?platba=zruseno"
    )
  })

  it("falls back to MEDUSA_STOREFRONT_URL", () => {
    delete process.env.STOREFRONT_PUBLIC_URL
    process.env.MEDUSA_STOREFRONT_URL = "https://eshop.example"
    expect(orderLink({ id: "order_01" })).toBe(
      "https://eshop.example/cz/order/order_01/confirmed"
    )
  })
})

describe("země odkazů v cizojazyčném e-mailu", () => {
  const { linkCountryFor, storefrontCountryOf } = jest.requireActual("../storefront-url")

  it("země obchodu z objednávky má přednost, jinak země jazyka", () => {
    expect(linkCountryFor("en", "fr")).toBe("fr")
    expect(linkCountryFor("de", "at")).toBe("at")
    expect(linkCountryFor("sk", null)).toBe("sk")
    expect(linkCountryFor("en", null)).toBeUndefined()
    expect(linkCountryFor("en", "xyz")).toBeUndefined()
  })

  it("země z objednávky: metadata storefrontu → doručení → fakturace", () => {
    expect(storefrontCountryOf({ metadata: { country_code: "IT" }, shipping_address: { country_code: "cz" } })).toBe("it")
    expect(storefrontCountryOf({ shipping_address: { country_code: "fr" } })).toBe("fr")
    expect(storefrontCountryOf({ billing_address: { country_code: "es" } })).toBe("es")
    expect(storefrontCountryOf(null)).toBeNull()
  })
})
