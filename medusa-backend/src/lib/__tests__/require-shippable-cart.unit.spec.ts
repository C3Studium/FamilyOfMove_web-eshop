import { itemsWithoutShippingProfile } from "../require-shippable-cart"

const kus = (title: string, profil?: string, requires_shipping = true) => ({
  id: `item_${title}`,
  title,
  requires_shipping,
  variant: {
    product: {
      id: `prod_${title}`,
      ...(profil ? { shipping_profile: { id: profil } } : {}),
    },
  },
})

describe("kusy bez profilu dopravy", () => {
  it("najde kus, jehož produkt profil nemá", () => {
    const cart = {
      items: [kus("Růže", "sp_zaklad"), kus("Motýl")],
    }

    expect(itemsWithoutShippingProfile(cart)).toEqual([
      { productId: "prod_Motýl", title: "Motýl" },
    ])
  })

  it("mlčí, když profil mají všechny", () => {
    const cart = {
      items: [kus("Růže", "sp_zaklad"), kus("Motýl", "sp_krehke")],
    }

    expect(itemsWithoutShippingProfile(cart)).toEqual([])
  })

  /* Položka, která dopravu nepotřebuje, profil mít nemusí — Medusa ji do své
     kontroly taky nepočítá (`filter((item) => item.requires_shipping)`). */
  it("nechává být položku, která dopravu nepotřebuje", () => {
    const cart = { items: [kus("Dárkový poukaz", undefined, false)] }

    expect(itemsWithoutShippingProfile(cart)).toEqual([])
  })

  it("zvládne prázdný i chybějící košík", () => {
    expect(itemsWithoutShippingProfile({ items: [] })).toEqual([])
    expect(itemsWithoutShippingProfile(undefined)).toEqual([])
    expect(itemsWithoutShippingProfile(null)).toEqual([])
  })

  /* Bez produktu se nedá ani pojmenovat, ani spravit — ale spadnout na tom
     nesmíme; pojistka to pak jen odmítne, místo aby zkoušela nemožné. */
  it("kus bez názvu i bez produktu popíše, místo aby spadl", () => {
    const cart = { items: [{ requires_shipping: true, variant: {} }] }

    expect(itemsWithoutShippingProfile(cart)).toEqual([
      { productId: "", title: "neznámý kus" },
    ])
  })
})
