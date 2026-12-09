/**
 * Kolik LIDÍ začalo nakupovat a nedokončilo — ne kolik košíků leží v databázi.
 *
 * ## Proč (vývojář, 1. 12. 2026)
 *
 * Statistiky hlásily víc nedokončených košíků, než kolik měl obchod návštěv.
 * Změřeno na produkci za 30 dní: 139 „nedokončených" košíků, z toho 58 patřilo
 * čtyřem e-mailům (jeden člověk = nový košík při každé návštěvě a po každé
 * objednávce) a 39 z nich nakonec objednalo. „Dokončených" košíků bylo 33,
 * objednávek 11 — zbytek byly zkušební objednávky, které už neexistují.
 *
 * ## Jak se počítá
 *
 * - **Dokončili** = skutečné objednávky období. Košík smazané zkušební
 *   objednávky se nepočítá.
 * - **Nedokončili, známe je** = lidé (e-maily), kteří mají rozdělaný košík se
 *   zbožím a v období neobjednali. Deset košíků jednoho člověka je jeden člověk.
 * - **Nedokončili, neznáme je** = košíky se zbožím bez e-mailu. Ty sloučit
 *   nejde (není podle čeho), proto jsou zvlášť a stránka je tak i popíše.
 *
 * Košík mladší než hodina se nepočítá vůbec — ten člověk nejspíš ještě
 * nakupuje.
 */

export type FunnelCart = {
  created_at: string | Date;
  completed_at?: string | Date | null;
  email?: string | null;
  items?: unknown[] | null;
};

export type FunnelOrder = { email?: string | null };

export type CartFunnel = {
  /** Lidí a košíků dohromady, kteří začali nakupovat. */
  started: number;
  /** Skutečné objednávky. */
  completed: number;
  /** Nedokončili: známí + neznámí. */
  abandoned: number;
  /** Nedokončili a nechali e-mail (počet lidí). */
  abandoned_known: number;
  /** Košíky se zbožím bez e-mailu. */
  abandoned_anonymous: number;
  abandonment_rate: number;
};

const HODINA_MS = 60 * 60 * 1000;

const klic = (email: unknown): string => String(email ?? "").trim().toLowerCase();

export const cartFunnel = (
  carts: FunnelCart[],
  orders: FunnelOrder[],
  now: Date = new Date()
): CartFunnel => {
  const objednali = new Set(orders.map((order) => klic(order.email)).filter(Boolean));
  const hranice = now.getTime() - HODINA_MS;

  const znami = new Set<string>();
  let neznami = 0;

  for (const cart of carts) {
    if (cart.completed_at) continue;
    if (!(cart.items ?? []).length) continue;
    if (new Date(cart.created_at).getTime() > hranice) continue;

    const email = klic(cart.email);
    if (!email) {
      neznami += 1;
    } else if (!objednali.has(email)) {
      znami.add(email);
    }
  }

  const completed = orders.length;
  const abandoned = znami.size + neznami;
  const started = completed + abandoned;

  return {
    started,
    completed,
    abandoned,
    abandoned_known: znami.size,
    abandoned_anonymous: neznami,
    abandonment_rate: started ? abandoned / started : 0,
  };
};
