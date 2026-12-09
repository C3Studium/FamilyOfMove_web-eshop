/**
 * Stav zásilky u pošty jednou větou — pod fází v seznamu objednávek.
 *
 * Proč (majitelka, 1. 12. 2026): v seznamu stálo u každé odeslané objednávky jen
 * „Odesláno · na cestě". Že balík leží na poště a zákaznice si ho nevyzvedla,
 * bylo vidět až po rozkliknutí objednávky — všimla si toho náhodou. Tohle
 * říká totéž co panel „Zásilka u České pošty" na detailu, jen v řádku.
 *
 * Uložená zásilka, která čeká den a déle, se zvýrazní a řekne, kolik dní:
 * pošta ji drží jen omezenou dobu a pak ji vrátí.
 */

export type ParcelSummary = {
  phase: string | null;
  stored_at?: string | Date | null;
  delivered_at?: string | Date | null;
  returned_at?: string | Date | null;
};

export type ParcelLine = {
  text: string;
  /** `warn` = čeká na poště den a déle, `bad` = vrací se / problém. */
  tone: "plain" | "good" | "warn" | "bad";
};

/** Barva věty podle tónu (třídy Medusa UI). */
export const PARCEL_TONE: Record<ParcelLine["tone"], string> = {
  plain: "text-ui-fg-subtle",
  good: "text-ui-tag-green-text",
  warn: "text-ui-tag-orange-text",
  bad: "text-ui-fg-error",
};

const DEN_MS = 24 * 60 * 60 * 1000;

const dny = (pocet: number): string =>
  pocet === 1 ? "1 den" : pocet >= 2 && pocet <= 4 ? `${pocet} dny` : `${pocet} dní`;

export const parcelLine = (
  parcel: ParcelSummary | null | undefined,
  now: Date = new Date()
): ParcelLine | null => {
  if (!parcel?.phase) return null;

  switch (parcel.phase) {
    case "handed_over":
    case "in_transit":
      return { text: "na cestě", tone: "plain" };
    case "stored": {
      const od = parcel.stored_at ? new Date(parcel.stored_at).getTime() : NaN;
      const ceka = Number.isFinite(od)
        ? Math.floor((now.getTime() - od) / DEN_MS)
        : 0;
      return ceka >= 1
        ? { text: `na poště nevyzvednuto ${dny(ceka)}`, tone: "warn" }
        : { text: "uloženo k vyzvednutí", tone: "plain" };
    }
    case "delivered":
      return { text: "převzato zákazníkem", tone: "good" };
    case "returned":
      return { text: "vrací se zpět", tone: "bad" };
    case "problem":
      return { text: "problém u pošty", tone: "bad" };
    default:
      /* „label" = štítek je, pošta balík ještě neviděla — není co hlásit. */
      return null;
  }
};
