import {
  Badge,
  Button,
  Container,
  Heading,
  Skeleton,
  Text,
  toast,
} from "@medusajs/ui";
import {
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { formatAmount, formatDateTime } from "../lib/format";
import { otevritStitek, type StitekZasilky } from "../lib/stitky";
import { sdk } from "../lib/sdk";
import { adminQueryClient } from "../lib/query-client"
import { ceskaChyba, ceskyText } from "../lib/ceska-chyba";
import { useOdlozenaAkce } from "../lib/odlozena-akce";
import { RowLink } from "./row-link";
import {
  NEXT_STEP_LABELS,
  STAGE_LABELS,
  nextStepLabel,
  stageLabel,
} from "../lib/stage-words";

export type MerchantOrderStage =
  | "received"
  | "working"
  | "shipping"
  | "shipped"
  | "payment_problem"
  | "cancelled";

/** Mirrors `MerchantOrderRow` in `api/admin/merchant-orders/projection.ts`. */
export type MerchantOrder = {
  id?: string;
  order_id: string;
  stage: MerchantOrderStage;
  requires_attention: boolean;
  attention_reason: string | null;
  internal_note: string | null;
  stage_changed_at: string | null;

  display_id: number | string | null;
  created_at: string | null;
  email: string | null;
  customer_name: string | null;
  currency_code: string;
  total: number | string | null;
  /** Kolik už reálně došlo (captured). U zakázky = záloha, dokud se nedoplatí. */
  paid_total: number | null;
  item_count: number;
  /** Až tři náhledy výrobků (projection.ts). */
  thumbnails?: string[];
  shipping_method: string | null;

  payment_status: string | null;
  fulfillment_status: string | null;
  has_fulfillment: boolean;

  is_made_to_order: boolean;
  production_stage: string | null;
  /** Co na zakázce ještě zbývá doplatit (vč. příplatku); null u běžné objednávky. */
  production_outstanding: number | null;

  /** Czech reason dispatch is blocked (A2), or null when it is not. */
  ship_block_reason: string | null;

  /** Packed, but nobody has handed it to a carrier yet (A1, §5.4). */
  awaiting_handover: boolean;

  /** Collected in person at the workshop, paid at the counter. */
  is_personal_pickup: boolean;

  /** Osobní odběr, u kterého peníze z pultu ještě nikdo nezapsal. */
  pickup_payment_due: boolean;

  /** Dobírka whose parcel left and whose money hasn't been recorded yet. */
  dobirka_waiting: boolean;

  /** Money owed back after a customer edit — the „Vrátit rozdíl" button. */
  refund_due: { amount: number; currency_code: string; reason?: string } | null;

  /** Zákazník si objednávku upravil sám — kolikrát a o kolik naposledy. */
  customer_edit?: { count: number; last_at: string | null; last_difference: number } | null;
};

export type MerchantOrdersResponse = {
  /**
   * Rows arrive flat and fully resolved. The browser never recomputes a total or a
   * status — see `api/admin/merchant-orders/projection.ts`.
   */
  orders: MerchantOrder[];
  count?: number;
  summary?: Partial<Record<MerchantOrderStage, number>>;
};

/**
 * Barva fáze; slovo si každé místo bere přes `stageLabel(stage, pickup)` —
 * u osobního odběru zní „K odeslání" jinak (`admin/lib/stage-words`).
 */
export const stageMeta: Record<
  MerchantOrderStage,
  { label: string; color: "blue" | "orange" | "green" | "red" | "grey" }
> = {
  received: { label: STAGE_LABELS.received, color: "blue" },
  working: { label: STAGE_LABELS.working, color: "orange" },
  shipping: { label: STAGE_LABELS.shipping, color: "orange" },
  shipped: { label: STAGE_LABELS.shipped, color: "green" },
  payment_problem: { label: STAGE_LABELS.payment_problem, color: "red" },
  cancelled: { label: STAGE_LABELS.cancelled, color: "grey" },
};

/** Sidebar order and route slug for every queue that has its own page. */
export const stageRoutes: Array<{
  stage: MerchantOrderStage;
  slug: string;
  description: string;
}> = [
  {
    stage: "received",
    slug: "nove",
    description: "Zaplacené objednávky, které ještě nikdo nevzal do ruky.",
  },
  {
    stage: "working",
    slug: "pripravujeme",
    description: "Objednávky, na kterých se právě pracuje.",
  },
  {
    stage: "shipping",
    slug: "k-odeslani",
    description: "Zabalené objednávky čekající na předání dopravci.",
  },
  {
    stage: "shipped",
    slug: "odeslano",
    description: "Odeslané objednávky. Nic dalšího po vás nechtějí.",
  },
  {
    stage: "payment_problem",
    slug: "problem-s-platbou",
    description: "Objednávky, u kterých platba neproběhla nebo vyžaduje kontrolu.",
  },
];

/**
 * The single next step for each stage. Exported so the order-detail widget offers the
 * exact same action as the queue — one order, one obvious next action, wherever the
 * merchant happens to be looking.
 */
export const nextStage: Partial<
  Record<MerchantOrderStage, MerchantOrderStage>
> = {
  received: "working",
  working: "shipping",
  shipping: "shipped",
};

export const nextStageLabel: Partial<Record<MerchantOrderStage, string>> =
  NEXT_STEP_LABELS;

/**
 * Medusa's native payment statuses, in Czech. The value is always computed server-side by
 * `getLastPaymentStatus()`; this map only translates it for display.
 */
export const paymentStatusMeta: Record<
  string,
  { label: string; color: "green" | "orange" | "red" | "grey" }
> = {
  captured: { label: "Zaplaceno", color: "green" },
  partially_captured: { label: "Zaplaceno částečně", color: "orange" },
  authorized: { label: "Autorizováno", color: "orange" },
  partially_authorized: { label: "Autorizováno částečně", color: "orange" },
  awaiting: { label: "Čeká na platbu", color: "orange" },
  requires_action: { label: "Vyžaduje zásah", color: "red" },
  not_paid: { label: "Nezaplaceno", color: "red" },
  canceled: { label: "Platba zrušena", color: "grey" },
  refunded: { label: "Vráceno", color: "grey" },
  partially_refunded: { label: "Vráceno částečně", color: "orange" },
};

/**
 * Fáze zakázkové výroby v češtině, s barvou. Syrový klíč (`specification_pending`)
 * se nikdy nezobrazuje. Stejné popisky jako widget na detailu objednávky
 * (`admin/widgets/made-to-order-order.tsx`) — ať badge ve frontě a stav na
 * detailu mluví stejně. Neznámý klíč se vypíše tak, jak přišel (šedě), ať se
 * nová fáze neztratí potichu.
 */
export const productionStageMeta: Record<
  string,
  { label: string; color: "blue" | "orange" | "green" | "red" | "grey" }
> = {
  specification_pending: { label: "Čeká na potvrzení zadání", color: "orange" },
  confirmed: { label: "Zadání potvrzeno", color: "blue" },
  in_production: { label: "Ve výrobě", color: "orange" },
  awaiting_balance: { label: "Hotová — čeká na doplatek", color: "orange" },
  ready_to_ship: { label: "Hotová a zaplacená", color: "green" },
  completed: { label: "Dokončeno", color: "green" },
  cancelled: { label: "Zrušeno", color: "grey" },
};

/** One page of a queue. 50 keeps a page scannable without endless scrolling. */
export const QUEUE_PAGE_SIZE = 50;

export const queueQueryKey = (stage: MerchantOrderStage, page = 0) => [
  "merchant-orders",
  stage,
  page,
];

export const fetchQueue = (stage: MerchantOrderStage, page = 0) =>
  sdk.client.fetch<MerchantOrdersResponse>("/admin/merchant-orders", {
    query: {
      stage,
      limit: QUEUE_PAGE_SIZE,
      offset: page * QUEUE_PAGE_SIZE,
    },
  });

type BackfillStatus = { scanned: number; missing: number; truncated: boolean };

/**
 * „Some older orders are not in the queues" — with the button that fixes it.
 *
 * Orders placed before the merchant-order module existed have no stage row, so
 * they are silently absent from every queue. That is safe but indistinguishable
 * from having no work, which is exactly the ambiguity the queues exist to
 * remove. The banner only appears when something is actually missing.
 */
export const BackfillBanner = () => {
  const queryClient = useQueryClient();

  const status = useQuery<BackfillStatus>({
    queryKey: ["merchant-orders", "backfill-status"],
    queryFn: () => sdk.client.fetch("/admin/merchant-orders/backfill"),
    // The scan walks the order history, and the answer only changes when
    // someone runs the backfill — no reason to repeat it on every visit.
    staleTime: 5 * 60_000,
  });

  const run = useMutation<{ created: number }>({
    mutationFn: () =>
      sdk.client.fetch("/admin/merchant-orders/backfill", { method: "POST" }),
    onSuccess: async (result) => {
      toast.success(
        result.created === 1
          ? "1 objednávka byla doplněna do front"
          : `${result.created} objednávek bylo doplněno do front`
      );
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
    },
    onError: (error) => {
      toast.error(
        ceskaChyba(error, "Objednávky se nepodařilo doplnit")
      );
    },
  });

  if (!status.data?.missing) {
    return null;
  }

  return (
    <div className="bg-ui-bg-subtle flex flex-wrap items-center justify-between gap-3 px-6 py-4">
      <div>
        <Text size="small" weight="plus">
          {status.data.missing === 1
            ? "1 starší objednávka není ve frontách"
            : `${status.data.missing} starších objednávek není ve frontách`}
        </Text>
        <Text size="small" className="text-ui-fg-subtle mt-1">
          Jsou to objednávky z doby před zavedením Denní práce. Načtením je
          zařadíme do správného kroku.
        </Text>
      </div>
      <Button
        size="small"
        variant="secondary"
        isLoading={run.isPending}
        onClick={() => run.mutate()}
      >
        Načíst
      </Button>
    </div>
  );
};

/**
 * The one order card. Přehled's „Na řadě" list renders the same component, so a
 * card cannot start looking or behaving differently depending on which page it
 * is on — including which action it offers.
 */
export const OrderRow = ({
  order,
  stage,
}: {
  order: MerchantOrder;
  stage: MerchantOrderStage;
}) => {
  const queryClient = useQueryClient();
  /* Stav jde jen dopředu a zákazník hned dostane e-mail — 5 s na „Vrátit". */
  const { odlozit, ceka } = useOdlozenaAkce();
  const cislo = `#${order.display_id ?? ""}`;
  const transition = useMutation({
    mutationFn: (target: MerchantOrderStage) =>
      sdk.client.fetch(`/admin/merchant-orders/${order.order_id}`, {
        method: "PATCH",
        body: { stage: target },
      }),
    onSuccess: async () => {
      // Every queue's count changes when an order moves, so refresh them all.
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      toast.success(
        stage === "shipping"
          ? "Objednávka je označená jako odeslaná a zákazník dostal e-mail."
          : "Stav objednávky byl změněn"
      );
    },
    onError: (error) => {
      const message =
        ceskaChyba(error, "Stav se nepodařilo změnit");
      setLastFailure(message);
      toast.error(message);
    },
  });

  // §5.1: a dispatch that failed leaves the stage untouched, which is right —
  // but then nothing on the row says so, and the only trace is in the bell. If
  // she looks away after a failure she has no way to know it happened.
  const [lastFailure, setLastFailure] = useState<string | null>(null);

  // §5.1 „stage before shipping": the label is what she prints and sticks on
  // the box, so the button belongs where the packing happens. It downloads
  // whatever the carrier issued — it never draws one, because a home-made
  // barcode is a parcel the post office refuses after the box is taped shut.
  const label = useMutation<{
    available: boolean;
    reason?: string;
    labels: Array<StitekZasilky>;
  }>({
    mutationFn: () =>
      sdk.client.fetch(`/admin/merchant-orders/${order.order_id}/label`),
    onSuccess: (result) => {
      if (!result.available) {
        toast.info(result.reason ?? "Štítek zatím není k dispozici");
        return;
      }
      const otevrene = result.labels.filter(otevritStitek).length;
      if (!otevrene) {
        toast.info("Štítek se nepodařilo otevřít — zkuste to znovu.");
        return;
      }
      toast.success(
        otevrene === 1
          ? "Štítek se otevřel v novém okně"
          : `${otevrene} štítků se otevřelo v nových oknech`
      );
    },
    onError: (error) => {
      toast.error(
        ceskaChyba(error, "Štítek se nepodařilo načíst")
      );
    },
  });

  // The one click the customer-edit flow promised: card money goes back via
  // ComGate, cash flows get recorded for a manual return — either way the debt
  // clears and the customer gets the e-mail.
  const refundDifference = useMutation<{ message?: string }>({
    mutationFn: () =>
      sdk.client.fetch(
        `/admin/merchant-orders/${order.order_id}/refund-difference`,
        { method: "POST" }
      ),
    onSuccess: async (result) => {
      setLastFailure(null);
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      toast.success(ceskyText(result?.message, "Rozdíl byl vrácen."));
    },
    onError: (error) => {
      const message =
        ceskaChyba(error, "Vrácení se nepodařilo");
      setLastFailure(message);
      toast.error(message);
    },
  });

  /*
   * „Peníze přišly (dobírka)" — she writes down that Česká pošta settled the
   * collected money. The backend records the payment through the native
   * payment flow, so the paid badge, statistics and the invoice in iDokladu
   * all follow from this one click. A second click is a friendly no-op.
   */
  const dobirkaPaid = useMutation<{ captured: boolean; message?: string }>({
    mutationFn: () =>
      sdk.client.fetch(`/admin/merchant-orders/${order.order_id}/dobirka-paid`, {
        method: "POST",
      }),
    onSuccess: async (result) => {
      setLastFailure(null);
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      if (result?.captured) {
        toast.success("Peníze z dobírky jsou zapsané. Objednávka je zaplacená.");
      } else {
        toast.info(ceskyText(result?.message, "Peníze u této objednávky už jsou zapsané."));
      }
    },
    onError: (error) => {
      const message =
        ceskaChyba(error, "Platbu se nepodařilo zapsat");
      setLastFailure(message);
      toast.error(message);
    },
  });

  const pickup = useMutation({
    mutationFn: () =>
      sdk.client.fetch(`/admin/merchant-orders/${order.order_id}`, {
        method: "PATCH",
        body: { stage: "pickup_collected" },
      }),
    onSuccess: async () => {
      setLastFailure(null);
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      toast.success("Vyzvednutí a platba zaznamenány");
    },
    onError: (error) => {
      const message =
        ceskaChyba(error, "Akci se nepodařilo dokončit");
      setLastFailure(message);
      toast.error(message);
    },
  });

  // Osobní odběr: „připraveno k vyzvednutí" — přesune objednávku do fáze
  // „K odeslání" (tu u odběru čteme jako „připraveno") a zákazník dostane
  // e-mail, že si může přijít. Samotné vyzvednutí pak potvrdí „Vyzvednuto
  // a zaplaceno".
  const pickupReady = useMutation({
    mutationFn: () =>
      sdk.client.fetch(`/admin/merchant-orders/${order.order_id}`, {
        method: "PATCH",
        body: { stage: "shipping" },
      }),
    onSuccess: async () => {
      setLastFailure(null);
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      toast.success(
        "Zákazník dostal e-mail, že si může přijít pro objednávku."
      );
    },
    onError: (error) => {
      const message =
        ceskaChyba(error, "Akci se nepodařilo dokončit");
      setLastFailure(message);
      toast.error(message);
    },
  });

  /*
   * „Objednávka zaplacena" — peníze z pultu (hotovost, převod, karta v
   * provozovny) zapsané zvlášť od výdeje zboží. Zachytí autorizovanou platbu
   * „zaplatíte při vyzvednutí", takže na ni navazuje všechno ostatní samo:
   * stav platby, statistiky i faktura z iDokladu, kterou zákazník dostane
   * e-mailem. Přání majitelky 30. 10. 2026 — platí se často dřív, než si
   * zákazník zboží odnese, a do té doby nebylo kam to zapsat.
   */
  const pickupPaid = useMutation<{ captured: boolean; message?: string }>({
    mutationFn: () =>
      sdk.client.fetch(`/admin/merchant-orders/${order.order_id}/pickup-paid`, {
        method: "POST",
      }),
    onSuccess: async (result) => {
      setLastFailure(null);
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      if (result?.captured) {
        toast.success(
          "Platba na místě je zapsaná. Fakturu posíláme zákazníkovi e-mailem."
        );
      } else {
        toast.info(
          ceskyText(result?.message, "Tahle objednávka už je zaplacená.")
        );
      }
    },
    onError: (error) => {
      const message = ceskaChyba(error, "Platbu se nepodařilo zapsat");
      setLastFailure(message);
      toast.error(message);
    },
  });

  const targetStage = nextStage[order.stage];
  // The reason comes from the server, computed by the same rules the ship
  // workflow enforces — so the button is hidden for exactly the orders the
  // backend would reject, and the merchant is told why instead of being left
  // to guess at a rejection toast.
  const blockedFromShipping =
    order.stage === "shipping" && Boolean(order.ship_block_reason);

  return (
    /* Sloupec akcí má strop: dlouhá hláška (např. „Zbývá doplatek…") ho dřív
       roztáhla přes celý řádek a zákazník/stav se slily do sloupce o pár písmenech. */
    <article className="bg-ui-bg-base hover:bg-ui-bg-base-hover transition-fg relative grid gap-4 px-6 py-5 lg:grid-cols-[150px_minmax(9rem,1.3fr)_minmax(8rem,1fr)_160px_minmax(0,20rem)] lg:items-center">
      {/* Celý řádek vede na objednávku; tlačítka nad ním musí mít `z-10`. */}
      <RowLink
        to={`/orders/${order.order_id}`}
        label={`Objednávka #${order.display_id ?? order.order_id.slice(-6)}`}
      />
      <div>
        <Text size="xsmall" className="text-ui-fg-muted uppercase">
          Objednávka
        </Text>
        <Heading level="h2" className="mt-1">
          #{order.display_id ?? order.order_id.slice(-6)}
        </Heading>
        <Text size="xsmall" className="text-ui-fg-muted mt-1">
          {formatDateTime(order.created_at)}
        </Text>
      </div>

      <div className="min-w-0">
        <Text size="small" weight="plus" className="truncate">
          {order.customer_name || order.email || "Zákazník bez jména"}
        </Text>
        <Text size="small" className="text-ui-fg-subtle mt-1">
          {order.item_count}{" "}
          {order.item_count === 1 ? "položka" : order.item_count >= 2 && order.item_count <= 4 ? "položky" : "položek"}{" "}
          ·{" "}
          {order.shipping_method || "Doprava není zvolena"}
        </Text>
        {/* Náhledy kusů (14. 11. 2026): objednávka se pozná podle toho, co
            v ní je, dřív než podle čísla. */}
        {(order.thumbnails?.length ?? 0) > 0 && (
          <div className="mt-2 flex items-center gap-1.5" aria-hidden="true">
            {order.thumbnails!.map((src) => (
              <img
                key={src}
                src={src}
                alt=""
                loading="lazy"
                className="h-10 w-10 rounded-md border border-ui-border-base object-cover"
              />
            ))}
          </div>
        )}
        {order.is_made_to_order && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Badge color="purple">Zakázková výroba</Badge>
            {order.production_stage && (
              <Badge
                color={
                  productionStageMeta[order.production_stage]?.color ?? "grey"
                }
              >
                {productionStageMeta[order.production_stage]?.label ??
                  order.production_stage}
              </Badge>
            )}
          </div>
        )}
      </div>

      <div>
        <Badge color={stageMeta[order.stage].color}>
          {stageLabel(order.stage, order.is_personal_pickup)}
        </Badge>
        <Text size="small" className="text-ui-fg-subtle mt-2">
          {targetStage
            ? `Další krok: ${nextStepLabel(order.stage, order.is_personal_pickup)}`
            : "Bez dalšího kroku"}
        </Text>
        {(order.requires_attention || order.attention_reason) && (
          <Text size="small" className="text-ui-fg-error mt-1">
            {order.attention_reason || "Objednávka vyžaduje kontrolu"}
          </Text>
        )}
        {blockedFromShipping && (
          <Text size="small" className="text-ui-fg-error mt-1">
            {order.ship_block_reason}
          </Text>
        )}
        {order.customer_edit && (
          // Zákazník si objednávku upravil sám — ať je vidět dřív, než se
          // začne balit podle starého obsahu.
          <Text size="small" className="text-ui-tag-blue-text mt-1">
            Zákazník upravil
            {order.customer_edit.count > 1 ? ` ${order.customer_edit.count}×` : ""}
            {Math.abs(order.customer_edit.last_difference) > 0.005
              ? ` · naposledy ${order.customer_edit.last_difference > 0 ? "+" : "−"}${Math.abs(
                  Math.round(order.customer_edit.last_difference)
                )} Kč`
              : " · beze změny ceny"}
          </Text>
        )}
        {order.refund_due && (
          <div className="relative z-10 mt-2 flex flex-wrap items-center gap-2">
            <Text size="small" className="text-ui-tag-orange-text">
              K vrácení: {order.refund_due.amount}{" "}
              {order.refund_due.currency_code === "czk"
                ? "Kč"
                : order.refund_due.currency_code.toUpperCase()}
            </Text>
            <Button
              size="small"
              variant="secondary"
              isLoading={refundDifference.isPending}
              onClick={() => refundDifference.mutate()}
            >
              Vrátit rozdíl
            </Button>
          </div>
        )}
        {lastFailure && (
          <Text size="small" className="text-ui-fg-error mt-1">
            Nepodařilo se — zkusit znovu. {lastFailure}
          </Text>
        )}
      </div>

      <div>
        <Text size="xsmall" className="text-ui-fg-muted uppercase">
          Celkem
        </Text>
        <Text size="large" weight="plus" className="mt-1">
          {formatAmount(order.total, order.currency_code)}
        </Text>
        {/*
          U zakázky se platí zálohou, takže „Celkem" je plná cena, ale reálně
          došla jen záloha. Nativní stav platby přitom může hlásit „Zaplaceno"
          (kolekce zálohy je plně zachycená) — to by u plné částky klamalo. Když
          tedy došlo míň, než je celek, ukážeme vlastní stav „Zaplaceno zčásti"
          a kolik zbývá; jinak necháme nativní stav beze změny.
        */}
        {order.is_made_to_order &&
        order.paid_total !== null &&
        order.paid_total > 0.005 &&
        order.paid_total < Number(order.total) - 0.005 ? (
          <div className="mt-1">
            <Badge size="2xsmall" color="orange">
              Zaplaceno zčásti
            </Badge>
            <Text size="xsmall" className="text-ui-fg-subtle mt-1">
              {formatAmount(order.paid_total, order.currency_code)} z{" "}
              {formatAmount(order.total, order.currency_code)} · zbývá{" "}
              {formatAmount(
                Number(order.total) - order.paid_total,
                order.currency_code
              )}
            </Text>
          </div>
        ) : (
          <div className="mt-1">
            {order.payment_status ? (
              <Badge
                size="2xsmall"
                color={paymentStatusMeta[order.payment_status]?.color ?? "grey"}
              >
                {paymentStatusMeta[order.payment_status]?.label ??
                  order.payment_status}
              </Badge>
            ) : (
              <Text size="xsmall" className="text-ui-fg-muted">
                Stav platby neznámý
              </Text>
            )}
          </div>
        )}
      </div>

      <div className="relative z-10 flex flex-wrap items-center justify-start gap-2 lg:justify-end">
        {/*
          `Link` keeps this inside the dashboard's router, so opening an order is an
          instant client-side transition rather than a full page reload. Tlačítko
          zůstává i jako cesta pro klávesnici — překryv `RowLink` je mimo tabulátor.
        */}
        {/* Tiše (14. 11. 2026): celý řádek už objednávku otevírá; černé
            tlačítko patří jen dalšímu kroku. */}
        <Button variant="transparent" size="small" asChild>
          <Link to={`/orders/${order.order_id}`}>Otevřít objednávku</Link>
        </Button>

        {/*
          §5.3 item 6. A plain mailto with the subject already written: she
          writes to customers from her own inbox, and retyping the order number
          every time is exactly the friction this admin exists to remove.
          Contacting is never a stage change — an order does not stop moving
          because somebody asked a question.
        */}
        {order.email && (
          <Button variant="transparent" size="small" asChild>
            <a
              href={`mailto:${order.email}?subject=${encodeURIComponent(
                `Vaše objednávka #${order.display_id ?? ""} z Demo Shop`
              )}`}
            >
              Kontaktovat
            </a>
          </Button>
        )}
        {/* Only where packing happens, and never for a personal collection —
            nothing is posted, so there is nothing to label. */}
        {order.stage === "shipping" && !order.is_personal_pickup && (
          <Button
            variant="secondary"
            size="small"
            isLoading={label.isPending}
            onClick={() => label.mutate()}
          >
            Štítek na balík
          </Button>
        )}

        {/*
          Osobní odběr: nejdřív „připraveno k vyzvednutí" (dá zákazníkovi vědět,
          ať si přijde), teprve pak „Vyzvednuto a zaplaceno". Tlačítko „připraveno"
          je vidět, dokud objednávka nedošla do fáze „K odeslání".
        */}
        {order.is_personal_pickup &&
          ["received", "working"].includes(order.stage) && (
            <Button
              variant="primary"
              size="small"
              isLoading={pickupReady.isPending}
              disabled={ceka}
              onClick={() => odlozit(`Připraveno k vyzvednutí — ${cislo}`, () => pickupReady.mutate())}
            >
              Připraveno k vyzvednutí
            </Button>
          )}

        {/*
          Peníze u pultu dřív než zboží z ruky: zapíše se platba, zákazník
          dostane fakturu e-mailem a výdej se pak potvrzuje už jen jako
          „Vyzvednuto".
        */}
        {order.is_personal_pickup &&
          order.pickup_payment_due &&
          !["cancelled"].includes(order.stage) && (
            <Button
              variant="secondary"
              size="small"
              isLoading={pickupPaid.isPending}
              disabled={ceka}
              onClick={() => odlozit(`Objednávka zaplacena — ${cislo}`, () => pickupPaid.mutate())}
            >
              Objednávka zaplacena
            </Button>
          )}

        {/*
          Personal collection never ships: the customer arrives, pays and
          leaves with it. One action records both facts — see
          `complete-personal-pickup.ts` for why the money is taken first.
          Zaplacenou objednávku už tlačítko jen vydává.
        */}
        {order.is_personal_pickup &&
          !["shipped", "cancelled"].includes(order.stage) && (
            <Button
              /* Dokud se připravuje, je dalším krokem „Připraveno k vyzvednutí"
                 (černé); „Vyzvednuto" zůstává po ruce, ale ve druhém plánu —
                 dřív bylo černé hned u nové objednávky a řádek si protiřečil
                 s „Další krok: Začít připravovat" (14. 11. 2026). */
              variant={["received", "working"].includes(order.stage) ? "secondary" : "primary"}
              size="small"
              isLoading={pickup.isPending}
              disabled={ceka}
              onClick={() => odlozit(`${order.pickup_payment_due ? "Vyzvednuto a zaplaceno" : "Vyzvednuto"} — ${cislo}`, () => pickup.mutate())}
            >
              {order.pickup_payment_due ? "Vyzvednuto a zaplaceno" : "Vyzvednuto"}
            </Button>
          )}

        {/*
          Zakázka s osobním odběrem a nezaplaceným doplatkem: „Vyzvednuto a
          zaplaceno" nemá co zachytit (doplatek je kolekce bez platby) a server
          ji zamítne — #31. Hotovost z pultu se zapisuje v panelu zakázky
          tlačítkem „Zaplaceno na místě"; tady jen nápověda, proč tlačítko
          výš zatím neprojde. Chyba serveru se po kliknutí ukáže toastem.
        */}
        {order.is_personal_pickup &&
          !["shipped", "cancelled"].includes(order.stage) &&
          (order.production_outstanding ?? 0) > 0.005 && (
            <Text size="xsmall" className="text-ui-fg-error basis-full lg:text-right">
              Zbývá doplatek{" "}
              {formatAmount(order.production_outstanding, order.currency_code)} —
              zaznamenejte ho v panelu zakázky („Zaplaceno na místě" v detailu
              objednávky), teprve pak jde potvrdit vyzvednutí.
            </Text>
          )}

        {/*
          Only an unpaid dobírka whose parcel already left: earlier the
          carrier holds nothing, later the money is already recorded — either
          way the server-derived flag hides the button.
        */}
        {order.dobirka_waiting && (
          <Button
            variant="primary"
            size="small"
            isLoading={dobirkaPaid.isPending}
            disabled={ceka}
            onClick={() => odlozit(`Peníze z dobírky přišly — ${cislo}`, () => dobirkaPaid.mutate())}
          >
            Peníze přišly (dobírka)
          </Button>
        )}

        {targetStage &&
          order.stage !== "payment_problem" &&
          !blockedFromShipping &&
          !order.is_personal_pickup && (
            <Button
              variant="primary"
              size="small"
              isLoading={transition.isPending}
              disabled={ceka}
              onClick={() => odlozit(`${nextStageLabel[order.stage]} — ${cislo}`, () => transition.mutate(targetStage))}
            >
              {nextStageLabel[order.stage]}
            </Button>
          )}
      </div>
    </article>
  );
};

const QueueInner = ({
  stage,
  description,
}: {
  stage: MerchantOrderStage;
  description: string;
}) => {
  const [page, setPage] = useState(0);

  const ordersQuery = useQuery<MerchantOrdersResponse>({
    queryKey: queueQueryKey(stage, page),
    queryFn: () => fetchQueue(stage, page),
    // Two people can work the same shop, and an order also moves on its own
    // (a payment lands, a fulfilment is created on the native page). A stale
    // queue would send her to pack something that is already packed.
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    // Keeping the previous page mounted stops the list collapsing to skeletons
    // every time she pages.
    placeholderData: (previous) => previous,
  });
  const orders = ordersQuery.data?.orders ?? [];
  const total = ordersQuery.data?.count ?? orders.length;
  const pageCount = Math.max(1, Math.ceil(total / QUEUE_PAGE_SIZE));
  const firstOnPage = total === 0 ? 0 : page * QUEUE_PAGE_SIZE + 1;
  const lastOnPage = Math.min(total, page * QUEUE_PAGE_SIZE + orders.length);

  return (
    <Container className="divide-y p-0">
      <header className="px-6 py-5">
        <Heading>
          {stageMeta[stage].label}
          {total > 0 ? ` (${total})` : ""}
        </Heading>
        <Text size="small" className="text-ui-fg-subtle mt-1 max-w-2xl">
          {description}
        </Text>
      </header>

      <div className="divide-y">
        {ordersQuery.isLoading && (
          <div className="flex flex-col gap-y-2 p-6">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton key={index} className="h-28 rounded-lg" />
            ))}
          </div>
        )}

        {ordersQuery.isError && (
          <div className="flex min-h-48 flex-col items-center justify-center px-6 text-center">
            <Heading level="h2">Objednávky se nepodařilo načíst</Heading>
            <Text size="small" className="text-ui-fg-error mt-1">
              Obnovte stránku a zkuste to znovu.
            </Text>
          </div>
        )}

        {!ordersQuery.isLoading && !ordersQuery.isError && !orders.length && (
          <div className="flex min-h-48 flex-col items-center justify-center px-6 text-center">
            <Heading level="h2">V tomto kroku nic nečeká</Heading>
            <Text size="small" className="text-ui-fg-muted mt-1">
              Jakmile objednávka vyžaduje akci, objeví se zde.
            </Text>
          </div>
        )}

        {!ordersQuery.isLoading &&
          !ordersQuery.isError &&
          orders.map((order) => (
            <OrderRow key={order.order_id} order={order} stage={stage} />
          ))}
      </div>

      {pageCount > 1 && (
        <div className="flex items-center justify-between gap-3 px-6 py-4">
          <Text size="small" className="text-ui-fg-subtle">
            {firstOnPage}–{lastOnPage} z {total}
          </Text>
          <div className="flex items-center gap-2">
            <Button
              size="small"
              variant="secondary"
              disabled={page === 0 || ordersQuery.isFetching}
              onClick={() => setPage((current) => Math.max(0, current - 1))}
            >
              Předchozí
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={page >= pageCount - 1 || ordersQuery.isFetching}
              onClick={() =>
                setPage((current) => Math.min(pageCount - 1, current + 1))
              }
            >
              Další
            </Button>
          </div>
        </div>
      )}
    </Container>
  );
};

/**
 * Each stage is its own admin route, so this component is mounted once per page with a
 * fixed stage. The stage is never a client-side filter over a shared list — the queue a
 * merchant is looking at is addressable, bookmarkable and refresh-safe.
 *
 * Its own `QueryClientProvider` is required: admin extensions are mounted outside the
 * dashboard's provider tree, and `@tanstack/react-query` is an external in the build so
 * there is exactly one copy of the library.
 */
const queryClient = adminQueryClient;

export const MerchantOrderQueue = ({
  stage,
  description,
}: {
  stage: MerchantOrderStage;
  description: string;
}) => (
  <QueryClientProvider client={queryClient}>
    <QueueInner stage={stage} description={description} />
  </QueryClientProvider>
);

export { queryClient as merchantOrderQueryClient };
