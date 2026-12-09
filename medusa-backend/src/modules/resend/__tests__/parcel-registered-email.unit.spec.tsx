import { renderToStaticMarkup } from "react-dom/server"
import { ParcelRegisteredEmail } from "../emails/parcel-registered"

/** E-mail příjemci zásilky mimo obchod: číslo zásilky + informace podle čl. 13 a 14 GDPR. */
describe("parcel-registered", () => {
  const env = process.env
  beforeEach(() => {
    process.env = { ...env, STOREFRONT_PUBLIC_URL: "https://eshop.example" }
    delete process.env.MEDUSA_STOREFRONT_URL
    delete process.env.STOREFRONT_COUNTRY
  })
  afterAll(() => {
    process.env = env
  })
  const html = (props: Parameters<typeof ParcelRegisteredEmail>[0] = {}) =>
    renderToStaticMarkup(
      <ParcelRegisteredEmail customerName="Jana Nováková" parcelCodes={["DR1U", "DR2U"]} deliveryTo="Těšínská 42, 746 01 Opava" {...props} />
    )

  it("má všechna čísla se sledováním a kam zásilka jde", () => {
    const h = html()
    for (const cislo of ["DR1U", "DR2U"]) expect(h).toContain(`parcelNumbers=${cislo}`)
    expect(h).toContain("Těšínská 42, 746 01 Opava")
    expect(h).not.toContain("Dobírka při převzetí")
    expect(html({ codAmount: "1 500 Kč" })).toContain("1 500 Kč")
  })
  it("nese vše, co chce čl. 13 a 14, a odkaz na zásady", () => {
    const h = html()
    for (const text of [
      "Správce údajů", "čl. 13 a 14", "čl. 6 odst. 1 písm. b)", "písm. f)", "oprávněný zájem", "České poště, s.p.",
      "13 měsíců", "Dostala jsem je od vás", "objednal někdo jiný", "výmaz", "přenositelnost", "Úřadu pro ochranu osobních údajů",
      "Automatizovaně se o vás nerozhoduje", "Bez těchto údajů",
    ]) expect(h).toContain(text)
    expect(h).toContain("https://eshop.example/cz/ochrana-osobnich-udaju")
  })
  it("právo na námitku stojí zvlášť a tučně (čl. 21 odst. 4)", () => {
    expect(html()).toMatch(/<p[^>]*font-weight:700[^>]*>Právo vznést námitku:[^<]*<\/p>/)
  })
  it("netvrdí, že příjemce s čímkoli souhlasil", () => {
    expect(html()).not.toMatch(/souhlas(il|íte|em|it)/i)
  })
})
