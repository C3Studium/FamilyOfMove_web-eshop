import type { PodobaStitku } from "../../../lib/shipping-label/blank-layout";
import { cisloZPole, type VelikostBaliku } from "../../../lib/shipping-label/sizes";

/**
 * Stránka Štítky — co je ve formuláři, co v něm chybí a co se posílá.
 * Pole drží text tak, jak ho majitelka napsala (i s čárkou). Konečnou
 * kontrolu dělá server (`lib/shipping-label/input`).
 */
export type Vydejna = { zip: string; name: string; address: string };
export type Balik = { velikost: VelikostBaliku | null; vaha: string };

export type Stav = {
  sluzba: "DR" | "NB";
  jmeno: string;
  firma: string;
  ulice: string;
  mesto: string;
  psc: string;
  telefon: string;
  email: string;
  vydejna: Vydejna | null;
  baliky: Balik[];
  krehke: boolean;
  hodnota: string;
  dobirka: string;
};

export const VYCHOZI: Stav = {
  sluzba: "DR",
  jmeno: "",
  firma: "",
  ulice: "",
  mesto: "",
  psc: "",
  telefon: "",
  email: "",
  vydejna: null,
  baliky: [{ velikost: null, vaha: "" }],
  krehke: false,
  hodnota: "",
  dobirka: "",
};

/** Pošta vezme na jednu adresu 5 balíků, do Balíkovny jeden. Prázdných štítků 20. */
export const maxBaliku = (sluzba: "DR" | "NB", prazdny: boolean): number => (prazdny ? 20 : sluzba === "NB" ? 1 : 5);

export type PoleKomu = "jmeno" | "ulice" | "mesto" | "psc" | "telefon" | "email" | "vydejna";
export type ChybyKomu = Partial<Record<PoleKomu, string>>;

const jeEmail = (text: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text.trim());

export const chybyKomu = (s: Stav): ChybyKomu => {
  const chyby: ChybyKomu = {};
  const prazdne = (text: string) => !text.trim();
  if (prazdne(s.jmeno) && prazdne(s.firma)) chyby.jmeno = "Vyplňte jméno, nebo firmu.";
  if (s.sluzba === "NB") {
    if (!s.vydejna) chyby.vydejna = "Vyberte výdejní místo.";
    if (prazdne(s.email)) chyby.email = "Balíkovna potřebuje e-mail — pošle na něj zprávu o balíku.";
  } else {
    if (prazdne(s.ulice)) chyby.ulice = "Vyplňte ulici a číslo domu.";
    else if (!/\d/.test(s.ulice)) chyby.ulice = "Chybí číslo domu.";
    if (prazdne(s.mesto)) chyby.mesto = "Vyplňte město.";
    if (!/^\d{5}$/.test(s.psc.replace(/\s+/g, ""))) chyby.psc = "PSČ má pět číslic.";
    if (prazdne(s.telefon) && prazdne(s.email)) chyby.telefon = "Vyplňte telefon, nebo e-mail — pošta na něj pošle zprávu o balíku.";
  }
  if (!prazdne(s.email) && !jeEmail(s.email)) chyby.email = "Zkontrolujte e-mail.";
  return chyby;
};

/** Chyby u jednotlivých balíků; prázdný štítek nemá nic povinné. */
export const chybyBaliku = (s: Stav): { velikost?: string; vaha?: string }[] =>
  s.baliky.map((balik) => {
    const kg = cisloZPole(balik.vaha);
    return {
      ...(balik.velikost ? {} : { velikost: "Vyberte velikost." }),
      ...(kg && kg <= 50 ? {} : { vaha: kg ? "Nejvýš 50 kg." : "Napište váhu v kg." }),
    };
  });

/** Dobírka jen na adresu; do Balíkovny se nepošle, ani když zůstala vyplněná. */
export const dobirkaNaStitek = (s: Stav): number | null => (s.sluzba === "DR" ? cisloZPole(s.dobirka) : null);

export const chybaDobirky = (s: Stav): string | undefined => {
  if (s.sluzba !== "DR" || !s.dobirka.trim()) return undefined;
  const castka = cisloZPole(s.dobirka);
  if (!castka || !Number.isInteger(castka)) return "Napište částku v celých korunách.";
  return castka > 100_000 ? "Nejvýš 100 000 Kč." : undefined;
};

export const balikyNaStitek = (s: Stav) => s.baliky.map((b) => ({ size: b.velikost, weight_kg: cisloZPole(b.vaha) }));

export const krehkeNaStitek = (s: Stav): boolean => s.krehke && s.sluzba === "DR";

export const adresatNaStitek = (s: Stav): PodobaStitku["recipient"] => ({
  name: s.firma.trim() || s.jmeno.trim(),
  person: s.firma.trim() ? s.jmeno.trim() : "",
  street: s.sluzba === "DR" ? s.ulice.trim() : "",
  city: s.sluzba === "DR" ? s.mesto.trim() : s.vydejna?.name ?? "",
  postal_code: s.sluzba === "DR" ? s.psc : s.vydejna?.zip ?? "",
});

export const pozadavek = (s: Stav, klic: string) => ({
  request_key: klic,
  recipient: {
    name: s.jmeno,
    company: s.firma,
    street: s.sluzba === "DR" ? s.ulice : "",
    city: s.sluzba === "DR" ? s.mesto : "",
    postal_code: s.sluzba === "DR" ? s.psc : "",
    phone: s.telefon,
    email: s.email,
  },
  service: s.sluzba,
  point: s.sluzba === "NB" ? s.vydejna : null,
  fragile: krehkeNaStitek(s),
  declared_value: cisloZPole(s.hodnota),
  cod_amount: dobirkaNaStitek(s),
  parcels: balikyNaStitek(s),
});

/** Nový klíč = nové vyplnění formuláře (viz `request_key` na serveru). */
export const novyKlic = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
