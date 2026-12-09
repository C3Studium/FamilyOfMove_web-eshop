import { defineRouteConfig } from "@medusajs/admin-sdk";
import {
  ArrowUpRightOnBox,
  BookOpen,
  ChevronDownMini,
  ChevronUpMini,
  ShoppingCart,
} from "@medusajs/icons";
import {
  Badge,
  Button,
  Container,
  Heading,
  Input,
  Select,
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
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useHref } from "react-router-dom";
import { BulkAction, BulkBar } from "../../components/bulk-bar";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { EmptyState } from "../../components/empty-state";
import {
  nextStage,
  nextStageLabel,
  type MerchantOrderStage,
} from "../../components/merchant-order-queue";
import { toastWithUndo, undoById, useLastUndo, useUndoHotkey } from "../../lib/undo";
import { CopyId, ExpertToggle, RawData, useExpertMode } from "../../lib/expert-mode";
import { ProductionDiary } from "../../components/production-diary";
import { RowLink } from "../../components/row-link";
import { RowOptionsMenu } from "../../components/row-options-menu";
import { SubTabs } from "../../components/work-tabs";
import {
  formatCzk,
  productionStageLabels,
  stageColors,
  stageLabel,
  stageLabels,
} from "../../lib/workbench";
import { PoptavkyList } from "../zakazkova-vyroba/poptavky/page";
import { formatDateTime } from "../../lib/format";
import { PARCEL_TONE, parcelLine, type ParcelSummary } from "../../lib/parcel-line";
import { useUrlState } from "../../lib/url-state";
import {
  asNumber,
  isReturnKind,
  isReturnStatus,
  KIND_META,
  reklamaceLink,
  STATUS_META,
} from "../../lib/return-requests";
import { DamageBadge } from "../../components/return-line-items";
import { otevritStitek, type StitekZasilky } from "../../lib/stitky";
import { sdk } from "../../lib/sdk";
import { adminQueryClient } from "../../lib/query-client"
import { SelectCheckbox } from "../../components/select-checkbox";
import { ceskaChyba } from "../../lib/ceska-chyba";
import { NavodTip } from "../../components/navod-tip";
import { useScrollMemory } from "../../lib/scroll-memory"

/**
 * Objednávky — the advanced order worklist (admin-advanced-plan.md).
 *
 * Přehled → Denní práce is the standard speed: the orders inside the
 * merchant workflow, one stage at a time, with one next action each. This
 * page is the escalation: *every* order, with the three systems that each
 * hold a third of the truth joined into one row — Medusa's order (money
 * asked), payments (money received, captured-minus-refunded, the same
 * quantity the ship gate checks), and the production module (stage, balance
 * owed).
 *
 * It links out rather than duplicating actions: the native order detail for
 * edits and refunds, Denní práce for the stage workflow. Two places that can
 * move an order is one too many.
 */

type WorkbenchOrder = {
  raw?: unknown;
  id: string;
  display_id: number | string;
  created_at: string;
  email: string | null;
  customer_name: string | null;
  currency_code: string;
  total: number;
  captured: number;
  refunded: number;
  paid: number;
  items_count: number;
  stage: string | null;
  stage_changed_at: string | null;
  made_to_order: boolean;
  production_stage: string | null;
  /** Domluvená cena zakázek včetně dopravy (0 = cena teprve po domluvě). */
  commission_total?: number;
  outstanding: number;
  is_personal_pickup: boolean;
  shipped: boolean;
  delivered: boolean;
  /** Stav zásilky u pošty (sledování ČP); starší server ho neposílá. */
  parcel?: ParcelSummary | null;
  /** Packed, waiting for her to physically hand it to the carrier. */
  awaiting_handover: boolean;
};

type WorkbenchOrdersResponse = {
  counts?: Record<string, number>;
  /** Počty pro přepínač druhu (Vše · Výrobky · Zakázky). */
  kinds?: { vse: number; goods: number; commission: number };
  /** Kolik objednávek má zakázku v dané fázi výroby. */
  production_counts?: Record<string, number>;
  orders: WorkbenchOrder[];
  count: number;
};

/*
 * Druh objednávky (17. 11. 2026, přání majitele): Objednávky jsou jediné
 * místo pro objednávky i zakázky. Nahoře Vše · Výrobky · Zakázky jako filtr
 * a za čárkou Poptávky — formuláře „Výroba na zakázku" z webu, ze kterých
 * se objednávka teprve zakládá. Samostatná stránka Zakázky skončila
 * a její adresy sem přesměrují.
 */
type Druh = "vse" | "vyrobky" | "zakazky" | "poptavky";
const DRUHY: Druh[] = ["vse", "vyrobky", "zakazky", "poptavky"];

/*
 * U zakázek jsou záložky fáze VÝROBY — to je u zakázky ta podstatná otázka.
 * Klik na řádek otevře objednávku; cena, záloha i zadání se řeší tam.
 */
const commissionTabs: { key: string; label: string; stages?: string[] }[] = [
  { key: "vse", label: "Vše" },
  { key: "zadani", label: "Nové zadání", stages: ["specification_pending"] },
  { key: "vyroba", label: "Ve výrobě", stages: ["confirmed", "in_production"] },
  { key: "doplatek", label: "Čeká na doplatek", stages: ["awaiting_balance"] },
  { key: "predat", label: "Hotové k předání", stages: ["ready_to_ship"] },
  { key: "dokoncene", label: "Dokončené", stages: ["completed"] },
];

const filterTabs = [
  { key: "vse", label: "Vše" },
  { key: "received", label: "Nové" },
  { key: "working", label: "Připravujeme" },
  { key: "shipping", label: "K odeslání" },
  /* Zabalené balíky, které čekají na fyzické předání — to, co dělá u přepážky
     s telefonem v ruce. Velká tlačítka, hromadné potvrzení. */
  { key: "naposta", label: "Na poštu" },
  /* Odeslané a vyzvednuté — „vyřízené objednávky pokupě" (20. 11. 2026,
     majitelka). Fáze `shipped` ze stejné tabulky stavů jako ostatní záložky. */
  { key: "shipped", label: "Vyřízené" },
  { key: "payment_problem", label: "Problém s platbou" },
  { key: "dluzi", label: "Čeká na doplatek" },
  /* §11.4 — kategorie z modulu Reklamace a vrácení: zrušené objednávky,
     vrácení peněz (vrácení zboží / odstoupení) a reklamace. Jen čtení
     a odkaz do modulu; žádné hromadné akce.

     Byly to tři samostatné záložky vedle sedmi pracovních front — jenže
     fronta a čtení z cizího modulu jsou dva různé druhy věci a lišta je
     stavěla vedle sebe, jako by byly stejné. Teď je to jedna záložka
     a trojice se rozpadá až uvnitř (spec §5). */
  { key: "zadosti", label: "Vrácení a reklamace" },
  { key: "statistiky", label: "Statistiky" },
];

/* ------------------------------- Zrušené · Vrácení peněz · Reklamace ---- */

type ClaimCategory = "cancelled" | "refunds" | "claims";

/**
 * §11.4 — poslední žádost k objednávce, jak ji nese projekce
 * `/admin/merchant-orders`. Všechno kromě `id` je volitelné: starší server
 * pole nemá a řádek se pak vykreslí bez něj, ne s chybou.
 */
type ClaimSummary = {
  id: string;
  kind?: string | null;
  status?: string | null;
  reason?: string | null;
  damage_cause?: string | null;
  refund_amount?: number | string | null;
  remaining?: number | string | null;
  suggested_amount?: number | string | null;
  created_at?: string | null;
};

/** Řádek projekce `/admin/merchant-orders` — jen pole, která tyhle záložky čtou. */
type ClaimCategoryRow = {
  id?: string;
  order_id: string;
  display_id: number | string | null;
  created_at: string | null;
  email: string | null;
  customer_name: string | null;
  stage: string;
  total: number | string | null;
  paid_total?: number | null;
  is_made_to_order?: boolean;
  claim?: ClaimSummary | null;
  /** U fáze cancelled: důvod z odstoupení, jinak poznámka z historie fáze. */
  cancel_reason?: string | null;
};

type ClaimCategoryResponse = {
  orders: ClaimCategoryRow[];
  count?: number;
  limit?: number;
  offset?: number;
};

const claimTabs: { key: string; label: string; category: ClaimCategory }[] = [
  { key: "zrusene", label: "Zrušené", category: "cancelled" },
  { key: "vraceni", label: "Vrácení peněz", category: "refunds" },
  { key: "reklamace", label: "Reklamace", category: "claims" },
];

const claimCategoryFor = (key: string): ClaimCategory | null =>
  claimTabs.find((tab) => tab.key === key)?.category ?? null;

/** `/admin/merchant-orders` stropuje `limit` na 100 — dál se jde hledáním. */
const CLAIM_PAGE_MAX = 100;

const truncate = (text: string, max = 80): string => {
  const flat = text.trim().replace(/\s+/g, " ");
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

/** Hledání nad načtenými řádky — číslo přesně, e-mail a jméno jako podřetězec. */
const matchesClaimSearch = (row: ClaimCategoryRow, needle: string): boolean => {
  const q = needle.toLowerCase().replace(/^#/, "");
  if (!q) return true;
  return (
    String(row.display_id ?? "").toLowerCase() === q ||
    (row.email ?? "").toLowerCase().includes(q) ||
    (row.customer_name ?? "").toLowerCase().includes(q)
  );
};

const claimEmptyState = (
  category: ClaimCategory,
  searching: boolean
): { title: string; description: string } => {
  if (searching) {
    return {
      title: "Nic neodpovídá hledání",
      description: "Hledá se v načtených řádcích této záložky — zkuste jiné číslo nebo e-mail.",
    };
  }
  switch (category) {
    case "cancelled":
      return {
        title: "Žádná zrušená objednávka",
        description:
          "Objednávky se sem dostanou po zrušení — z modulu Reklamace a vrácení, nebo přepnutím fáze.",
      };
    case "refunds":
      return {
        title: "Žádné vrácení peněz",
        description:
          "Objeví se tu objednávky, u kterých zákazník žádá vrácení zboží nebo odstoupil od smlouvy.",
      };
    default:
      return {
        title: "Žádná reklamace",
        description: "Objeví se tu objednávky s uplatněnou reklamací.",
      };
  }
};

/**
 * Řádek v záložkách Zrušené / Vrácení peněz / Reklamace. Klik vede na detail
 * objednávky; rozhodování o žádosti zůstává v modulu Reklamace a vrácení,
 * kam vede hluboký odkaz (správný tab + otevřený detail).
 */
const ClaimOrderRow = ({
  order,
  category,
  expert,
}: {
  order: ClaimCategoryRow;
  category: ClaimCategory;
  expert: boolean;
}) => {
  const claim = order.claim ?? null;
  const kind = claim && isReturnKind(claim.kind) ? claim.kind : null;
  const status = claim && isReturnStatus(claim.status) ? claim.status : null;
  const reason =
    category === "cancelled"
      ? order.cancel_reason || claim?.reason || ""
      : claim?.reason ?? "";
  const refunded = asNumber(claim?.refund_amount);
  const remaining =
    claim?.remaining === undefined || claim?.remaining === null
      ? null
      : asNumber(claim.remaining);
  const total = asNumber(order.total);
  // Stránka žádosti (/reklamace/<id>, §12.6) — stav už odkaz nepotřebuje.
  const link = claim ? reklamaceLink({ id: claim.id }) : null;
  const detailHref = `/orders/${order.order_id}`;

  return (
    <article className="group hover:bg-ui-bg-base-hover relative grid cursor-pointer gap-3 px-6 py-4 transition-colors lg:grid-cols-[150px_minmax(0,1.1fr)_220px_minmax(0,1.5fr)_170px_auto] lg:items-center">
      {/* Celý řádek vede na objednávku (i Ctrl+klik); odkazy nad ním mají `relative z-10`. */}
      <RowLink to={detailHref} label={`Objednávka #${order.display_id ?? ""}`} />
      <div className="min-w-0">
        <Link
          to={detailHref}
          className="txt-compact-small-plus text-ui-fg-base relative z-10 rounded-sm outline-none group-hover:underline focus-visible:shadow-borders-focus"
        >
          #{order.display_id ?? "—"}
        </Link>
        <Text size="xsmall" className="text-ui-fg-subtle mt-1 whitespace-nowrap">
          {formatDateTime(order.created_at)}
        </Text>
        {expert && (
          <span className="relative z-10 block">
            <CopyId value={order.order_id} />
          </span>
        )}
      </div>

      <div className="min-w-0">
        <Text size="small" className="truncate">
          {order.customer_name || order.email || "—"}
        </Text>
        <Text size="xsmall" className="text-ui-fg-subtle mt-1 truncate">
          {order.customer_name && order.email ? order.email : ""}
          {order.is_made_to_order ? (order.customer_name && order.email ? " · " : "") + "zakázka" : ""}
        </Text>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {category === "cancelled" && (
          <Badge size="2xsmall" color={stageColors[order.stage] ?? "grey"}>
            {stageLabels[order.stage] ?? order.stage}
          </Badge>
        )}
        {kind && (
          <Badge size="2xsmall" color={KIND_META[kind].color}>
            {KIND_META[kind].label}
          </Badge>
        )}
        {status && (
          <Badge size="2xsmall" color={STATUS_META[status].color}>
            {STATUS_META[status].label}
          </Badge>
        )}
        <DamageBadge cause={claim?.damage_cause} />
        {!claim && category !== "cancelled" && (
          <Text size="xsmall" className="text-ui-fg-muted">
            bez žádosti
          </Text>
        )}
      </div>

      <div className="min-w-0">
        {reason ? (
          <Text size="xsmall" className="text-ui-fg-subtle" title={reason}>
            {truncate(reason, 80)}
          </Text>
        ) : (
          <Text size="xsmall" className="text-ui-fg-muted">
            {category === "cancelled" ? "bez uvedeného důvodu" : "—"}
          </Text>
        )}
        {claim?.created_at && (
          <Text size="xsmall" className="text-ui-fg-muted mt-1">
            žádost {formatDateTime(claim.created_at)}
          </Text>
        )}
      </div>

      <div>
        {claim ? (
          <>
            <Text size="small" weight="plus">
              {refunded > 0 ? `vráceno ${formatCzk(refunded)}` : "zatím nevráceno"}
            </Text>
            <Text size="xsmall" className={`mt-1 ${remaining !== null && remaining > 0 ? "text-ui-fg-error" : "text-ui-fg-subtle"}`}>
              {remaining !== null
                ? remaining > 0
                  ? `zbývá vrátit ${formatCzk(remaining)}`
                  : "nic nezbývá"
                : total > 0
                  ? `z ${formatCzk(total)}`
                  : ""}
            </Text>
          </>
        ) : (
          <Text size="xsmall" className="text-ui-fg-subtle">
            {total > 0 ? formatCzk(total) : "—"}
          </Text>
        )}
      </div>

      <div className="flex flex-wrap justify-start gap-x-3 gap-y-1 lg:justify-end">
        {/* Detail otevírá celý řádek; tady jen cesta k rozhodnutí o žádosti. */}
        {link && (
          <Link
            to={link}
            className="text-ui-fg-interactive txt-small relative z-10 hover:underline"
          >
            Otevřít v Reklamace a vrácení
          </Link>
        )}
      </div>
    </article>
  );
};

/** Objednávky+ → Statistiky: 12 months, AOV, providers, lead time, refunds. */
const OrderStats = () => {
  const { data, isLoading, error } = useQuery<any>({
    queryKey: ["workbench-order-statistics"],
    queryFn: () => sdk.client.fetch("/admin/workbench/orders/statistics"),
    refetchOnWindowFocus: true,
    retry: 1,
  });
  if (error) {
    return (
      <div className="px-6 py-5">
        <Text size="small" className="text-ui-fg-error">
          Statistiky se nepodařilo načíst:{" "}
          {ceskaChyba(error, "neznámá chyba")}
        </Text>
      </div>
    );
  }
  if (isLoading || !data) {
    return (
      <div className="px-6 py-5">
        <Skeleton className="h-24 rounded-lg" />
      </div>
    );
  }
  const maxRevenue = Math.max(1, ...data.months.map((m: any) => m.revenue));
  return (
    <div className="flex flex-col gap-y-5 px-6 py-5">
      <div>
        <Text size="small" weight="plus">
          Posledních 12 měsíců: {data.orders_365d} objednávek ·{" "}
          {formatCzk(data.revenue_365d)}
        </Text>
        <Text size="xsmall" className="text-ui-fg-subtle mt-1">
          Průměrná objednávka {formatCzk(data.average_order ?? 0)}
          {data.pickup_share !== null
            ? ` · osobní odběr ${data.pickup_share} %`
            : ""}
          {data.lead_time_days_median !== null
            ? ` · od přijetí k odeslání obvykle ${data.lead_time_days_median} dní (z ${data.lead_times_measured} měřených)`
            : ""}
          {data.refunded_365d > 0
            ? ` · vráceno ${formatCzk(data.refunded_365d)}`
            : ""}
        </Text>
      </div>
      <div className="flex items-end gap-1.5" aria-hidden="true">
        {data.months.map((entry: any) => (
          <div key={entry.month} className="flex flex-col items-center gap-1">
            <div
              className="bg-ui-fg-interactive w-6 rounded-sm"
              style={{
                height: `${8 + (entry.revenue / maxRevenue) * 56}px`,
                opacity: entry.revenue ? 1 : 0.25,
              }}
              title={`${entry.month}: ${entry.orders} obj., ${entry.revenue}`}
            />
            <Text size="xsmall" className="text-ui-fg-muted">
              {entry.orders}
            </Text>
          </div>
        ))}
      </div>
      <div>
        <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
          Jak zákazníci platí
        </Text>
        {data.payment_providers.map((provider: any) => (
          <Text key={provider.provider} size="small" className="mt-1">
            {provider.count}× {provider.provider}
          </Text>
        ))}
      </div>
    </div>
  );
};

/**
 * The legal batch moves. `cancelled` is deliberately not offered in bulk —
 * cancelling is a decision about one order, not a firing-day sweep.
 */
const batchTargets = [
  { value: "working", label: "Připravujeme" },
  { value: "shipping", label: "K odeslání" },
  { value: "shipped", label: "Odesláno" },
] as const;

type OrderDetail = {
  customer: {
    id: string | null;
    email: string | null;
    previous_orders: number;
    history: {
      id: string;
      display_id: number | string;
      created_at: string;
      total: number;
      stage: string | null;
    }[];
  };
  shipping: {
    name: string | null;
    address: string | null;
    method: string | null;
  };
  items: {
    id: string;
    title: string;
    variant_title: string | null;
    thumbnail: string | null;
    quantity: number;
    unit_price: number;
    total: number;
    specification: string | null;
  }[];
  ledger: {
    id: string;
    provider_id: string;
    amount: number;
    created_at: string;
    captured_at: string | null;
    refunded: number;
  }[];
  timeline: {
    from: string | null;
    to: string;
    at: string;
    by: string | null;
    note: string | null;
    reconciled: boolean;
  }[];
  emails: { template: string; status: string; created_at: string }[];
  internal_note: string | null;
};

/**
 * Podací lístek — one click per parcel. A mixed order offers the split:
 * stock items ship now, the zakázka ships when the kiln says so. Without ČP
 * credentials the route answers with the honest reason; the buttons exist
 * today so the day the account arrives nothing changes but the outcome.
 */
type LabelResult = {
  available: boolean;
  reason?: string;
  labels: StitekZasilky[];
  destination?: {
    type: "balikovna";
    zip: string | null;
    name: string | null;
    address: string | null;
    address_line: string | null;
  } | null;
  warnings?: string[];
};

const LabelButtons = ({ orderId, madeToOrder }: { orderId: string; madeToOrder: boolean }) => {
  /* Poslední odpověď zůstává vidět pod tlačítky — toast zmizí, tohle ne.
     Přesně kvůli testování Balíkovny: ať je vidět, kam by zásilka jela,
     co chybí a proč štítek (ještě) není. */
  const [last, setLast] = useState<LabelResult | null>(null);

  const request = useMutation({
    mutationFn: (parcel: "all" | "stock" | "zakazka") =>
      sdk.client.fetch(
        `/admin/merchant-orders/${orderId}/label${parcel === "all" ? "" : `?parcel=${parcel}`}`
      ) as Promise<LabelResult>,
    onSuccess: (result) => {
      setLast(result);
      for (const warning of result.warnings ?? []) {
        toast.warning(warning);
      }
      if (!result.available || !result.labels?.length) {
        toast.info(result.reason ?? "Lístek zatím není k dispozici.");
        return;
      }
      toast.success("Štítek je připravený — otevírám PDF.");
      /* Only the FIRST window.open survives on a phone — browsers block every
         popup after the one tied to the tap. The rest render as links below. */
      if (result.labels[0]) {
        otevritStitek(result.labels[0]);
      }
      if (result.labels.length > 1) {
        toast.info("Další štítky otevřete z odkazů pod tlačítky.");
      }
    },
    onError: (error) => {
      setLast(null);
      toast.error(ceskaChyba(error, "Lístek se nepodařilo vytvořit."));
    },
  });

  return (
    <div className="mt-3 flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button
          size="small"
          variant="secondary"
          isLoading={request.isPending}
          onClick={() => request.mutate("all")}
        >
          Podací lístek
        </Button>
        {madeToOrder && (
          <>
            <Button size="small" variant="secondary" onClick={() => request.mutate("stock")}>
              Jen skladové zboží
            </Button>
            <Button size="small" variant="secondary" onClick={() => request.mutate("zakazka")}>
              Jen zakázku
            </Button>
          </>
        )}
      </div>
      {last && (
        <div className="flex flex-col gap-1">
          {last.destination?.type === "balikovna" && (
            <Text size="xsmall" className="text-ui-fg-subtle">
              {last.destination.address_line
                ? `Adresa na štítku: ${last.destination.address_line}`
                : "Do Balíkovny — výdejní místo zatím chybí."}
              {last.destination.address ? ` · ${last.destination.address}` : ""}
            </Text>
          )}
          {(last.warnings ?? []).map((warning) => (
            <Text key={warning} size="xsmall" className="text-ui-tag-orange-text">
              ⚠ {warning}
            </Text>
          ))}
          {last.available ? (
            <>
              <Text size="xsmall" className="text-ui-tag-green-text">
                Štítek od dopravce je k dispozici.
              </Text>
              {(last.labels ?? []).length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {(last.labels ?? []).map((label, index) => (
                    <button
                      key={label.tracking_number ?? label.url ?? index}
                      type="button"
                      onClick={() => otevritStitek(label)}
                      className="text-ui-fg-interactive text-xs underline"
                    >
                      Štítek {index + 1}
                      {label.tracking_number ? ` · ${label.tracking_number}` : ""}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            last.reason && (
              <Text size="xsmall" className="text-ui-fg-muted">
                {last.reason}
              </Text>
            )
          )}
        </div>
      )}
    </div>
  );
};

/** Row expansion: the ledger, the timeline, the e-mails — the phone-call view. */
const OrderExpansion = ({ orderId, madeToOrder }: { orderId: string; madeToOrder: boolean }) => {
  const { data, isLoading } = useQuery<OrderDetail>({
    queryKey: ["workbench-order", orderId],
    queryFn: () => sdk.client.fetch(`/admin/workbench/orders/${orderId}`),
  });

  if (isLoading) {
    return (
      <div className="px-6 pb-4">
        <Skeleton className="h-16 rounded-lg" />
      </div>
    );
  }
  if (!data) return null;

  return (
    <div className="bg-ui-bg-subtle px-6 py-4">
      {/* Level 2a — what was ordered and where it goes */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div>
          <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
            Položky
          </Text>
          {data.items.map((item) => (
            <div key={item.id} className="mt-1.5 flex items-start gap-2">
              {item.thumbnail ? (
                <img
                  src={item.thumbnail}
                  alt=""
                  className="mt-0.5 h-7 w-7 rounded object-cover"
                />
              ) : (
                <div className="bg-ui-bg-component mt-0.5 h-7 w-7 rounded" />
              )}
              <div className="min-w-0">
                <Text size="xsmall">
                  {item.quantity}× {item.title}
                  {item.variant_title ? ` — ${item.variant_title}` : ""}{" "}
                  <span className="text-ui-fg-muted">
                    {formatCzk(item.total, (data as any).currency_code)}
                  </span>
                </Text>
                {item.specification && (
                  <Text size="xsmall" className="text-ui-fg-subtle">
                    Zadání: {item.specification}
                  </Text>
                )}
              </div>
            </div>
          ))}
        </div>

        <div>
          <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
            Zákazník
          </Text>
          <Text size="xsmall" className="mt-1.5">
            {data.customer.previous_orders === 0
              ? "První objednávka u vás."
              : data.customer.previous_orders === 1
                ? "Už u vás jednou nakoupili."
                : `Nakoupili u vás už ${data.customer.previous_orders}×.`}
          </Text>
          {data.customer.history.map((previous) => (
            <Text key={previous.id} size="xsmall" className="text-ui-fg-subtle mt-1">
              #{previous.display_id} · {formatCzk(previous.total)} ·{" "}
              {formatDateTime(previous.created_at)}
              {previous.stage
                ? ` · ${stageLabels[previous.stage] ?? previous.stage}`
                : ""}
            </Text>
          ))}
          {data.shipping.address && (
            <Text size="xsmall" className="text-ui-fg-subtle mt-2">
              Doručení: {data.shipping.name} — {data.shipping.address}
              {data.shipping.method ? ` (${data.shipping.method})` : ""}
            </Text>
          )}
        </div>
      </div>

      {/* Level 2b — money, movement, mail */}
      <div className="border-ui-border-base mt-4 grid gap-4 border-t pt-4 lg:grid-cols-3">
      <div>
        <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
          Platby
        </Text>
        {data.ledger.length === 0 && (
          <Text size="xsmall" className="text-ui-fg-subtle mt-1">
            Zatím žádná platba.
          </Text>
        )}
        {data.ledger.map((payment) => (
          <Text key={payment.id} size="xsmall" className="mt-1">
            {formatCzk(payment.amount, (data as any).currency_code)} ·{" "}
            {payment.captured_at
              ? "přijato"
              : "přislíbeno"}
            {payment.refunded > 0
              ? ` · vráceno ${formatCzk(payment.refunded, (data as any).currency_code)}`
              : ""}{" "}
            <span className="text-ui-fg-muted">
              {formatDateTime(payment.captured_at ?? payment.created_at)}
            </span>
          </Text>
        ))}
      </div>

      <div>
        <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
          Průběh
        </Text>
        {data.timeline.length === 0 && (
          <Text size="xsmall" className="text-ui-fg-subtle mt-1">
            Zatím beze změn stavu.
          </Text>
        )}
        {data.timeline.map((entry, index) => (
          <Text key={index} size="xsmall" className="mt-1">
            {stageLabels[entry.to] ?? entry.to}
            {entry.reconciled ? " (automaticky)" : ""}{" "}
            <span className="text-ui-fg-muted">{formatDateTime(entry.at)}</span>
            {entry.note ? ` — ${entry.note}` : ""}
          </Text>
        ))}
        {data.internal_note && (
          <Text size="xsmall" className="text-ui-fg-subtle mt-2">
            Poznámka: {data.internal_note}
          </Text>
        )}
      </div>

      <div>
        <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
          E-maily zákazníkovi
        </Text>
        {data.emails.length === 0 && (
          <Text size="xsmall" className="text-ui-fg-subtle mt-1">
            Nic neodešlo.
          </Text>
        )}
        {data.emails.slice(0, 6).map((email, index) => (
          <Text key={index} size="xsmall" className="mt-1">
            {email.template}
            {email.status === "failure" ? " · NEDORUČENO" : ""}{" "}
            <span className="text-ui-fg-muted">
              {formatDateTime(email.created_at)}
            </span>
          </Text>
        ))}
      </div>
      </div>
      <LabelButtons orderId={orderId} madeToOrder={madeToOrder} />
      <RawData data={data} />
    </div>
  );
};

/* ------------------------------------------------------- tisk lístků ---- */

const escapeHtml = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        ch
      ]!
  );

type PrintableOrder = {
  display_id: number | string;
  created_at: string;
  email: string | null;
  currency_code: string;
  total: number;
  shipping_address: {
    first_name: string | null;
    last_name: string | null;
    company: string | null;
    address_1: string | null;
    address_2: string | null;
    postal_code: string | null;
    city: string | null;
    country_code: string | null;
    phone: string | null;
  } | null;
  items: {
    quantity: number;
    title: string | null;
    product_title: string | null;
    variant_title: string | null;
  }[];
  shipping_methods: { name: string | null }[];
  payment_collections: {
    payments: { provider_id: string | null }[] | null;
  }[] | null;
};

/**
 * One A4 sheet per order: the address block sized to work as a podací lístek
 * (she copies or cuts it for ČP), the item list underneath as the balicí
 * list for the box. Dobírka orders get the COD amount in a heavy box because
 * that number must land on the post form — forgetting it means the parcel
 * travels for free.
 */
const buildPrintDocument = (orders: PrintableOrder[]) => {
  const sheets = orders
    .map((order) => {
      const addr = order.shipping_address;
      const money = new Intl.NumberFormat("cs-CZ", {
        style: "currency",
        currency: order.currency_code?.toUpperCase() || "CZK",
        maximumFractionDigits: 2,
      });
      const isDobirka = (order.payment_collections ?? []).some((collection) =>
        (collection.payments ?? []).some((payment) =>
          (payment.provider_id ?? "").startsWith("pp_dobirka")
        )
      );
      const itemRows = order.items
        .map((item) => {
          const name = item.product_title || item.title || "";
          const variant =
            item.variant_title && item.variant_title !== "Default variant"
              ? ` — ${item.variant_title}`
              : "";
          return `<tr><td>${escapeHtml(name)}${escapeHtml(variant)}</td><td class="qty">${item.quantity}&nbsp;ks</td></tr>`;
        })
        .join("");
      const addressLines = addr
        ? [
            `${addr.first_name ?? ""} ${addr.last_name ?? ""}`.trim(),
            addr.company,
            addr.address_1,
            addr.address_2,
            `${addr.postal_code ?? ""} ${addr.city ?? ""}`.trim(),
            (addr.country_code ?? "").toUpperCase() === "CZ"
              ? null
              : (addr.country_code ?? "").toUpperCase(),
          ]
            .filter(Boolean)
            .map((line) => `<div>${escapeHtml(line)}</div>`)
            .join("")
        : "<div>Bez doručovací adresy (osobní odběr?)</div>";
      return `
  <section class="sheet">
    <header>
      <div>
        <div class="shop">Demo Shop · Alex Novak</div>
        <div class="doc">Balicí list</div>
      </div>
      <div class="order-no">
        <div>Objednávka č. ${escapeHtml(order.display_id)}</div>
        <div class="muted">${escapeHtml(
          new Date(order.created_at).toLocaleDateString("cs-CZ")
        )}</div>
      </div>
    </header>
    <div class="address">
      <div class="label">Adresát</div>
      ${addressLines}
      ${addr?.phone ? `<div class="muted">Tel.: ${escapeHtml(addr.phone)}</div>` : ""}
    </div>
    ${
      isDobirka
        ? `<div class="cod">DOBÍRKA — vybrat ${escapeHtml(money.format(order.total))}</div>`
        : ""
    }
    <div class="meta">
      ${order.shipping_methods?.[0]?.name ? `Doprava: ${escapeHtml(order.shipping_methods[0].name)} · ` : ""}${escapeHtml(order.email ?? "")}
    </div>
    <table>
      <thead><tr><th>Položka</th><th class="qty">Množství</th></tr></thead>
      <tbody>${itemRows}</tbody>
    </table>
    <footer>Děkujeme za objednávku. Křehké — výrobky!</footer>
  </section>`;
    })
    .join("");
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8">
<title>Balicí listy</title>
<style>
  * { box-sizing: border-box; margin: 0; }
  body { font: 13px/1.5 -apple-system, "Segoe UI", sans-serif; color: #111; }
  @page { size: A4; margin: 14mm; }
  .sheet { page-break-after: always; padding: 8px 0; }
  .sheet:last-child { page-break-after: auto; }
  header { display: flex; justify-content: space-between; align-items: flex-start;
           border-bottom: 2px solid #111; padding-bottom: 8px; }
  .shop { font-weight: 700; }
  .doc { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #555; }
  .order-no { text-align: right; font-weight: 700; }
  .muted { color: #555; font-weight: 400; font-size: 12px; }
  .address { border: 1.5px solid #111; padding: 12px 16px; margin: 16px 0 0;
             font-size: 16px; line-height: 1.45; max-width: 420px; }
  .address .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em;
                    color: #555; margin-bottom: 4px; }
  .cod { border: 3px double #111; display: inline-block; padding: 8px 14px;
         margin-top: 12px; font-size: 15px; font-weight: 700; }
  .meta { margin: 14px 0 6px; color: #555; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; margin-top: 4px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #ccc; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #555; }
  .qty { text-align: right; white-space: nowrap; width: 90px; }
  footer { margin-top: 18px; font-size: 11px; color: #555; }
</style></head><body>${sheets}</body></html>`;
};

/* --------------------------------------------------- řádek objednávky ---- */

/*
 * Jedna mřížka pro hlavičku i řádky (17. 11. 2026) — dřív měl každý řádek
 * sloupce „auto", a stav i částka tak skákaly podle délky jména. Šířky jsou
 * pevné, pružný je jen Zákazník. Pod 1024 px se řádek skládá do tří řádků:
 * číslo + stav nahoře, zákazník, částka; „…" vpravo nahoře.
 *
 * Na poště je pod stavem ještě tlačítko předání — v mřížce má vlastní místo
 * (`btn`), ať se sloupce kvůli němu nerozjedou.
 */
const ORDER_COLS_LG =
  "lg:grid-cols-[28px_140px_minmax(0,1fr)_160px_190px_40px]";
const ORDER_AREAS_LG = "lg:[grid-template-areas:'sel_num_cust_stav_amt_act']";
const ORDER_AREAS_LG_POSTA =
  "lg:[grid-template-areas:'sel_num_cust_stav_amt_act'_'sel_num_cust_btn_amt_act']";
const ORDER_GRID_SM =
  "grid-cols-[auto_minmax(0,1fr)_auto_auto] [grid-template-areas:'sel_num_stav_act'_'sel_cust_cust_cust'_'sel_amt_amt_amt']";
const ORDER_GRID_SM_POSTA =
  "grid-cols-[auto_minmax(0,1fr)_auto_auto] [grid-template-areas:'sel_num_stav_act'_'sel_cust_cust_cust'_'sel_amt_amt_amt'_'sel_btn_btn_btn']";

const pocetPolozek = (count: number) =>
  `${count} ${count === 1 ? "položka" : count >= 2 && count <= 4 ? "položky" : "položek"}`;

/**
 * Jak je to s penězi, jednou klidnou větou. Čísla jdou z řádku tak, jak je
 * spočítal server (`paid`, `outstanding`); červeně jen skutečný problém
 * s platbou — záloha se zbytkem je běžný stav zakázky, ne chyba.
 */
const PaymentLine = ({ order }: { order: WorkbenchOrder }) => {
  const unpaid = order.total - order.paid > 0.009;
  const problem = order.stage === "payment_problem";
  const tone = (calm: string) => (problem ? "text-ui-fg-error" : calm);

  let text: ReactNode;
  let className: string;
  /* Zakázka za 0 Kč (z poptávky / cena po domluvě): peníze jdou přes
     platební žádosti zakázky, ne přes objednávku. */
  const priceLater =
    order.made_to_order && order.total < 0.01 && !(order.commission_total ?? 0);
  if (priceLater) {
    text = "Cena po domluvě";
    className = "text-ui-fg-subtle";
  } else if (order.made_to_order && order.outstanding > 0 && order.paid <= 0) {
    text = "Čeká na zálohu";
    className = tone("text-ui-tag-orange-text");
  } else if (order.outstanding > 0 && order.paid > 0) {
    text = `${order.made_to_order ? "Záloha" : "Zaplaceno"} ${formatCzk(order.paid, order.currency_code)} · zbývá ${formatCzk(order.outstanding, order.currency_code)}`;
    className = tone("text-ui-tag-orange-text");
  } else if (order.outstanding > 0 || unpaid) {
    if (order.is_personal_pickup && order.paid <= 0) {
      text = "Platí při vyzvednutí";
      className = tone("text-ui-fg-subtle");
    } else if (order.paid > 0) {
      text = `Zaplaceno ${formatCzk(order.paid, order.currency_code)} · zbývá ${formatCzk(Math.max(0, order.total - order.paid), order.currency_code)}`;
      className = tone("text-ui-tag-orange-text");
    } else {
      text = "Nezaplaceno";
      className = tone("text-ui-fg-subtle");
    }
  } else {
    // Zaplacené je zaplacené i ve frontě „Problém s platbou" — červená by lhala.
    text = "Zaplaceno";
    className = "text-ui-tag-green-text";
  }

  return (
    <>
      <Text size="xsmall" className={`mt-0.5 ${className}`}>
        {text}
      </Text>
      {order.refunded > 0 && (
        <Text size="xsmall" className="text-ui-fg-subtle mt-0.5">
          vráceno {formatCzk(order.refunded, order.currency_code)}
        </Text>
      )}
    </>
  );
};

/**
 * Řádek seznamu objednávek. Celý řádek je odkaz na detail (`RowLink`, takže
 * funguje i Ctrl+klik a prostřední tlačítko); z klávesnice se jde přes číslo
 * objednávky, které je skutečný odkaz. Vedlejší věci (podrobnosti, deník,
 * nové okno) jsou v „…", v řádku zůstává nanejvýš jedno tlačítko kroku.
 */
const OrderListRow = ({
  order,
  posta,
  expert,
  selected,
  onSelect,
  expanded,
  onToggleExpanded,
  handoverPending,
  onHandover,
}: {
  order: WorkbenchOrder;
  /** Záložka „Na poštu" — v řádku je tlačítko předání. */
  posta: boolean;
  expert: boolean;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  expanded: boolean;
  onToggleExpanded: () => void;
  handoverPending: boolean;
  onHandover: () => void;
}) => {
  const detail = `/orders/${order.id}`;
  /* Plná adresa i s předponou adminu (/app) — pro „Otevřít v novém okně". */
  const detailHref = useHref(detail);
  /* Deník je šuplík, který umí otevřít jen svůj spouštěč — ten je skrytý
     a „…" na něj klikne. */
  const diaryTrigger = useRef<HTMLButtonElement>(null);
  const cislo = `#${order.display_id}`;
  /* Osobní odběr poštou nejde — sledování se ho netýká. */
  const zasilka = order.is_personal_pickup ? null : parcelLine(order.parcel);

  return (
    <article
      className={`group relative grid cursor-pointer items-start gap-x-3 gap-y-1.5 px-6 py-3 transition-colors lg:items-center lg:gap-y-2 ${
        expanded ? "bg-ui-bg-subtle" : "hover:bg-ui-bg-base-hover"
      } ${posta ? ORDER_GRID_SM_POSTA : ORDER_GRID_SM} ${ORDER_COLS_LG} ${
        posta ? ORDER_AREAS_LG_POSTA : ORDER_AREAS_LG
      }`}
    >
      {/* Celý řádek vede na objednávku; prvky nad ním musí mít `relative z-10`. */}
      <RowLink to={detail} label={`Objednávka ${cislo}`} />

      <div className="[grid-area:sel] relative z-10 flex h-10 items-center lg:h-auto">
        <SelectCheckbox
          checked={selected}
          label={`Vybrat objednávku ${cislo}`}
          onChange={onSelect}
        />
      </div>

      <div className="[grid-area:num] min-w-0">
        <Link
          to={detail}
          className="txt-compact-small-plus text-ui-fg-base relative z-10 rounded-sm outline-none group-hover:underline focus-visible:shadow-borders-focus"
        >
          {cislo}
        </Link>
        <Text size="xsmall" className="text-ui-fg-subtle mt-0.5 whitespace-nowrap">
          {formatDateTime(order.created_at)}
        </Text>
        {expert && (
          <span className="relative z-10 block">
            <CopyId value={order.id} />
          </span>
        )}
      </div>

      <div className="[grid-area:cust] min-w-0">
        <Text size="small" className="truncate">
          {order.customer_name || order.email || "—"}
        </Text>
        <div className="text-ui-fg-subtle mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <Text size="xsmall">{pocetPolozek(order.items_count)}</Text>
          {order.made_to_order && (
            /* Zakázka nese i fázi výroby — v seznamu je hned vidět, kde je. */
            <Badge size="2xsmall" color="purple">
              {order.production_stage &&
              productionStageLabels[order.production_stage]
                ? `zakázka · ${productionStageLabels[order.production_stage]}`
                : "zakázka"}
            </Badge>
          )}
          {order.is_personal_pickup && (
            <Text size="xsmall">· osobní odběr</Text>
          )}
        </div>
      </div>

      <div className="[grid-area:stav] min-w-0 justify-self-end text-right lg:justify-self-start lg:text-left">
        {order.stage ? (
          <Badge size="2xsmall" color={stageColors[order.stage] ?? "grey"}>
            {/* Odběr nic neodesílá — „K odeslání" je tam
                „Připraveno k vyzvednutí" (admin/lib/stage-words). */}
            {stageLabel(order.stage, order.is_personal_pickup)}
          </Badge>
        ) : (
          <Text size="xsmall" className="text-ui-fg-muted">
            mimo dílnu
          </Text>
        )}
        {/* Co o zásilce ví pošta (sledování ČP) — totéž co panel na detailu.
            Nevyzvednutá den a déle se zvýrazní (admin/lib/parcel-line). */}
        {zasilka ? (
          <Text
            size="xsmall"
            weight={zasilka.tone === "warn" || zasilka.tone === "bad" ? "plus" : "regular"}
            className={`mt-0.5 ${PARCEL_TONE[zasilka.tone]}`}
          >
            {zasilka.text}
          </Text>
        ) : (
          <>
            {/* „Na cestě" jen u zásilky — osobní odběr nikam nejede. */}
            {order.shipped && !order.delivered && !order.is_personal_pickup && (
              <Text size="xsmall" className="text-ui-fg-subtle mt-0.5">
                na cestě
              </Text>
            )}
            {order.delivered && (
              <Text size="xsmall" className="text-ui-fg-subtle mt-0.5">
                doručeno
              </Text>
            )}
          </>
        )}
      </div>

      <div className="[grid-area:amt] min-w-0">
        {/* Nejdřív kolik objednávka dělá, pod tím jedna věta o penězích. */}
        <Text size="small" weight="plus">
          {formatCzk(
            order.made_to_order && order.total < 0.01
              ? (order.commission_total ?? 0)
              : order.total,
            order.currency_code
          )}
        </Text>
        <PaymentLine order={order} />
      </div>

      {/* Jediné viditelné tlačítko kroku — jen na poště, kde je taška v ruce. */}
      {posta && (
        <div className="[grid-area:btn] relative z-10">
          <Button size="small" isLoading={handoverPending} onClick={onHandover}>
            Předala jsem dopravci
          </Button>
        </div>
      )}

      <div className="[grid-area:act] relative z-10 -my-1 flex justify-end lg:my-0">
        <RowOptionsMenu
          label={`Možnosti objednávky ${cislo}`}
          items={[
            {
              label: expanded ? "Skrýt podrobnosti" : "Ukázat podrobnosti",
              icon: expanded ? <ChevronUpMini /> : <ChevronDownMini />,
              onSelect: onToggleExpanded,
            },
            ...(order.made_to_order
              ? [
                  {
                    label: "Deník zakázky",
                    icon: <BookOpen />,
                    onSelect: () => diaryTrigger.current?.click(),
                  },
                ]
              : []),
            {
              label: "Otevřít v novém okně",
              icon: <ArrowUpRightOnBox />,
              // Nové okno jen přímo z kliknutí, jinak ho Safari zablokuje.
              sync: true,
              onSelect: () => {
                window.open(detailHref, "_blank", "noopener");
              },
            },
          ]}
        />
        {order.made_to_order && (
          <ProductionDiary
            orderId={order.id}
            label={cislo}
            trigger={
              <button
                ref={diaryTrigger}
                type="button"
                hidden
                tabIndex={-1}
                aria-hidden="true"
              />
            }
          />
        )}
      </div>
    </article>
  );
};

const OrdersInner = () => {
  /* Návrat z detailu vrátí i tam, kde ve výpisu byla — ne nahoru
     (8. 11. 2026, viz lib/scroll-memory). */
  useScrollMemory("objednavky");
  /* Záložka i hledání v ADRESE, ne v paměti — jinak je odchod na detail
     objednávky zahodí a člověk se vrací na začátek seznamu (8. 11. 2026,
     viz lib/url-state). */
  const [active, setActive] = useUrlState<string>("zalozka", "vse");
  const [druhRaw, setDruh] = useUrlState<string>("druh", "vse");
  const druh: Druh = DRUHY.includes(druhRaw as Druh) ? (druhRaw as Druh) : "vse";
  const isCommissionView = druh === "zakazky";
  /* Záložky stavu podle druhu: u zakázek fáze výroby, u výrobků bez
     doplatku (ten mají jen zakázky), reklamací a statistik. */
  const stageTabs = isCommissionView
    ? commissionTabs
    : druh === "vyrobky"
      ? filterTabs.filter(
          (tab) => !["dluzi", "zadosti", "statistiky"].includes(tab.key)
        )
      : filterTabs;
  const commissionTab = isCommissionView
    ? commissionTabs.find((tab) => tab.key === active)
    : undefined;
  const [search, setSearch] = useUrlState<string>("hledat", "");
  /* The input updates instantly; the QUERY fires 350 ms after she stops
     typing — one request per thought, not one per keystroke. Výchozí hodnota
     z adresy, ať po návratu políčko ukazuje to, podle čeho se filtruje. */
  const [searchInput, setSearchInput] = useState(search);
  const [pageLimit, setPageLimit] = useState(50);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(searchInput.trim());
      setPageLimit(50);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [searchInput]);
  const expert = useExpertMode();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  const [batchStage, setBatchStage] = useState<string>("");
  /** „Přesunout jinam…" je výjimka — otevře se až na kliknutí. */
  const [presunOpen, setPresunOpen] = useState(false);
  const queryClient = useQueryClient();
  useUndoHotkey();
  const lastUndo = useLastUndo();

  /*
   * Další krok fronty, ve které právě stojím (`nextStage` z merchant-order-queue
   * — tatáž mapa, ze které bere větu tlačítko na řádku i panel na detailu
   * objednávky). U „Vše", „Na poštu", „Problém s platbou" a „Čeká na doplatek"
   * žádný jediný další krok neexistuje, a tam se tlačítko prostě nenabídne.
   */
  const dalsiKrok = nextStage[active as MerchantOrderStage];
  const dalsiKrokLabel = nextStageLabel[active as MerchantOrderStage];

  /**
   * Hromadný přesun do stavu.
   *
   * Cíl chodí parametrem, ne přes stav komponenty: tlačítko „další krok"
   * ho zná v okamžiku kliknutí a `setBatchStage(…)` následované `mutate()`
   * by poslalo ještě tu starou hodnotu.
   */
  const presunDo = async (ids: string[], stage: string) =>
    sdk.client.fetch(`/admin/workbench/orders/batch-stage`, {
      method: "POST",
      body: { order_ids: ids, stage },
    }) as Promise<{
      moved: number;
      failed: number;
      results: { order_id: string; ok: boolean; error: string | null }[];
    }>;

  const batchMove = useMutation({
    mutationFn: async (stage: string) => {
      const ids = [...selected];
      /* Kam se každá objednávka vrací, kdyby to byl omyl — čte se PŘED
         přesunem, protože potom už je stav nový. */
      const odkud = new Map(
        allRows
          .filter((order) => selected.has(order.id) && order.stage)
          .map((order) => [order.id, order.stage as string])
      );
      const result = await presunDo(ids, stage);
      return { result, odkud };
    },
    onSuccess: async ({ result, odkud }) => {
      await queryClient.invalidateQueries({ queryKey: ["workbench-orders"] });
      setSelected(new Set());
      if (result.failed === 0) {
        const vratitelne = result.results
          .filter((entry) => entry.ok && odkud.has(entry.order_id))
          .map((entry) => ({ id: entry.order_id, stage: odkud.get(entry.order_id)! }));

        toastWithUndo(
          `Přesunuto ${result.moved} objednávek.`,
          `Přesun ${result.moved} objednávek`,
          async () => {
            /* Vrací se po skupinách podle původního stavu — endpoint bere
               jeden cíl na volání. */
            const podleStavu = new Map<string, string[]>();
            for (const entry of vratitelne) {
              podleStavu.set(entry.stage, [
                ...(podleStavu.get(entry.stage) ?? []),
                entry.id,
              ]);
            }
            for (const [stav, ids] of podleStavu) {
              await presunDo(ids, stav);
            }
            await queryClient.invalidateQueries({ queryKey: ["workbench-orders"] });
          }
        );
      } else {
        // The failures ARE the feature: name each one rather than a count.
        for (const failure of result.results.filter((r) => !r.ok)) {
          toast.error(`Objednávka se nepřesunula: ${failure.error}`);
        }
        if (result.moved > 0) {
          toast.success(`${result.moved} se přesunulo, ${result.failed} ne.`);
        }
      }
    },
    onError: (error) =>
      toast.error(
        ceskaChyba(error, "Přesun se nepodařil.")
      ),
  });

  const params = new URLSearchParams();
  if (druh === "vyrobky") params.set("kind", "goods");
  if (isCommissionView) {
    params.set("kind", "commission");
    if (commissionTab?.stages) params.set("production", commissionTab.stages.join(","));
  } else if (active === "dluzi") {
    params.set("owing", "true");
  } else if (active === "naposta") {
    // „Na poštu" is the handover subset of the shipping stage.
    params.set("stage", "shipping");
  } else if (active !== "vse") {
    params.set("stage", active);
  }
  if (search) {
    params.set("q", search);
  }
  params.set("limit", String(pageLimit));
  if (expert) {
    params.set("expert", "1");
  }

  /* Záložky Zrušené / Vrácení peněz / Reklamace čtou projekci
     /admin/merchant-orders s ?category= (§11.4) — ta nese `claim` a
     `cancel_reason`, pracovní seznam /admin/workbench/orders ne. */
  /* Uvnitř „Vrácení a reklamace" se vybírá druh žádosti; mimo tu záložku
     se nečte vůbec. */
  const [claimSub, setClaimSub] = useState<string>(claimTabs[0].key);
  const claimCategory = active === "zadosti" ? claimCategoryFor(claimSub) : null;
  const isClaimTab = active === "zadosti";

  const { data, isLoading, isError } = useQuery<WorkbenchOrdersResponse>({
    queryKey: ["workbench-orders", druh, active, search, expert, pageLimit],
    enabled: active !== "statistiky" && !isClaimTab,
    /* Na Poptávkách se seznam nekreslí — stačí jeden řádek kvůli počtům
       v přepínači Vše · Výrobky · Zakázky. */
    queryFn: () =>
      sdk.client.fetch(
        druh === "poptavky"
          ? `/admin/workbench/orders?limit=1`
          : `/admin/workbench/orders?${params.toString()}`
      ),
    refetchOnWindowFocus: true,
  });

  /* Počty druhů drží poslední známou hodnotu — na Poptávkách se seznam
     objednávek nenačítá, ale čísla v přepínači mají zůstat. */
  const [kinds, setKinds] = useState<WorkbenchOrdersResponse["kinds"]>();
  useEffect(() => {
    if (data?.kinds) setKinds(data.kinds);
  }, [data?.kinds]);
  /* Tentýž dotaz (a klíč) jako seznam poptávek — sdílí mezipaměť. */
  const inquiriesQuery = useQuery<{ counts?: { new: number; answered: number } }>({
    queryKey: ["commission-inquiries"],
    queryFn: () => sdk.client.fetch("/admin/commission-inquiries"),
    refetchOnWindowFocus: true,
  });
  const inquiryCounts = inquiriesQuery.data?.counts;
  const openInquiries = inquiryCounts
    ? inquiryCounts.new + inquiryCounts.answered
    : undefined;
  const commissionCount = (key: string) => {
    if (key === "vse") return data?.kinds?.commission;
    const stages = commissionTabs.find((tab) => tab.key === key)?.stages ?? [];
    return stages.reduce(
      (sum, stage) => sum + (data?.production_counts?.[stage] ?? 0),
      0
    );
  };

  const allRows = data?.orders ?? [];
  const rows =
    active === "naposta"
      ? allRows.filter((order) => order.awaiting_handover)
      : allRows;

  const claimLimit = Math.min(pageLimit, CLAIM_PAGE_MAX);
  const claimsQuery = useQuery<ClaimCategoryResponse>({
    queryKey: ["merchant-orders", "category", claimCategory, claimLimit],
    enabled: isClaimTab,
    queryFn: () =>
      sdk.client.fetch(`/admin/merchant-orders`, {
        query: { category: claimCategory, limit: claimLimit, offset: 0 },
      }),
    refetchOnWindowFocus: true,
  });
  const claimRowsAll = claimsQuery.data?.orders ?? [];
  /* Hledání nad touto projekcí server neumí — filtruje se, co je načtené. */
  const claimRows = search
    ? claimRowsAll.filter((row) => matchesClaimSearch(row, search))
    : claimRowsAll;

  /* Počet v záložce = `count` z poslední odpovědi; po návštěvě záložky
     zůstává vidět, dokud se nenačte znovu. Žádné tři dotazy navíc při každém
     otevření stránky. */
  const [claimCounts, setClaimCounts] = useState<Record<string, number>>({});
  const claimCount = claimsQuery.data?.count;
  useEffect(() => {
    if (!isClaimTab || typeof claimCount !== "number") return;
    setClaimCounts((current) =>
      current[active] === claimCount ? current : { ...current, [active]: claimCount }
    );
  }, [active, isClaimTab, claimCount]);

  const listLoading = isClaimTab ? claimsQuery.isLoading : isLoading;
  const listError = isClaimTab ? claimsQuery.isError : isError;

  /* Hromadné předání celé tašky u přepážky — jeden klik místo N. Sequential
     on purpose: each confirm sends the customer's shipment e-mail. */
  const bulkHandover = useMutation({
    mutationFn: async () => {
      const results: { id: string | number; ok: boolean; error?: string }[] = [];
      for (const order of rows) {
        try {
          await sdk.client.fetch(`/admin/merchant-orders/${order.id}`, {
            method: "PATCH",
            body: { stage: "handover_confirmed" },
          });
          results.push({ id: order.display_id, ok: true });
        } catch (error) {
          results.push({
            id: order.display_id,
            ok: false,
            error: ceskaChyba(error, "neznámá chyba"),
          });
        }
      }
      return results;
    },
    onSuccess: async (results) => {
      await queryClient.invalidateQueries({ queryKey: ["workbench-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      const failed = results.filter((result) => !result.ok);
      const okCount = results.length - failed.length;
      if (okCount > 0) {
        toast.success(
          `Předáno dopravci: ${okCount} ${okCount === 1 ? "zásilka" : okCount <= 4 ? "zásilky" : "zásilek"}. Zákazníkům odešel e-mail.`
        );
      }
      for (const failure of failed) {
        toast.error(`#${failure.id} se nepodařilo předat: ${failure.error}`);
      }
    },
    onError: (error) =>
      toast.error(ceskaChyba(error, "Předání se nepodařilo.")),
  });

  /* Tisk balicích/podacích lístků: fetch the full detail of each chosen
     order (the worklist rows deliberately don't carry addresses), render one
     printable HTML document, one sheet per order, and hand it to the
     browser's print dialog in a new window — no PDF library, no server. */
  const printSheets = useMutation({
    mutationFn: async (orderIds: string[]) => {
      const fields = [
        "display_id",
        "created_at",
        "email",
        "currency_code",
        "total",
        "*shipping_address",
        "items.quantity",
        "items.title",
        "items.product_title",
        "items.variant_title",
        "shipping_methods.name",
        "payment_collections.payments.provider_id",
      ].join(",");
      const detailed: PrintableOrder[] = [];
      for (const id of orderIds) {
        const { order } = await sdk.client.fetch<{ order: PrintableOrder }>(
          `/admin/orders/${id}?fields=${encodeURIComponent(fields)}`
        );
        detailed.push(order);
      }
      return detailed;
    },
    onSuccess: (detailed) => {
      const win = window.open("", "_blank");
      if (!win) {
        toast.error(
          "Prohlížeč zablokoval nové okno — povolte vyskakovací okna a zkuste to znovu."
        );
        return;
      }
      win.document.write(buildPrintDocument(detailed));
      win.document.close();
      win.focus();
      // Let the new window lay out before opening the print dialog.
      win.setTimeout(() => win.print(), 300);
    },
    onError: (error) =>
      toast.error(
        ceskaChyba(error, "Tisk se nepodařilo připravit.")
      ),
  });

  const rowHandover = useMutation({
    mutationFn: (orderId: string) =>
      sdk.client.fetch(`/admin/merchant-orders/${orderId}`, {
        method: "PATCH",
        body: { stage: "handover_confirmed" },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["workbench-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      toast.success("Zásilka předána dopravci — zákazník dostal e-mail.");
    },
    onError: (error) =>
      toast.error(ceskaChyba(error, "Předání se nepodařilo.")),
  });

  /* Hromadné „Označit jako odeslané" — lehká akce: posune stav na „Odesláno"
     a pošle zákazníkovi e-mail. Nezakládá zásilku ani štítek. Backend vrací
     u každé objednávky, jestli se povedla, a případný důvod, proč ji přeskočil
     (např. nedoplacená zakázka) — ty vypíšeme, ať je vidět, co se nestalo. */
  const markShipped = useMutation({
    mutationFn: (orderIds: string[]) =>
      sdk.client.fetch(`/admin/merchant-orders/mark-shipped`, {
        method: "POST",
        body: { order_ids: orderIds },
      }) as Promise<{
        shipped: number;
        total: number;
        results: { order_id: string; shipped: boolean; reason?: string }[];
      }>,
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["workbench-orders"] });
      await queryClient.invalidateQueries({ queryKey: ["merchant-orders"] });
      const labelFor = new Map(allRows.map((order) => [order.id, order.display_id]));
      if (result.shipped > 0) {
        toast.success(
          `Označeno jako odeslané: ${result.shipped} z ${result.total}. Zákazníkům odešel e-mail.`
        );
      }
      for (const entry of result.results.filter((item) => !item.shipped)) {
        toast.warning(
          `#${labelFor.get(entry.order_id) ?? entry.order_id} přeskočeno${
            entry.reason ? `: ${entry.reason}` : "."
          }`
        );
      }
      setSelected(new Set());
    },
    onError: (error) =>
      toast.error(
        ceskaChyba(error, "Označení se nepodařilo.")
      ),
  });

  /* „Vybrat vše na stránce": tri-state podle toho, kolik z načtených řádků je
     vybráno. Pracuje jen s tím, co je právě vidět (aktivní filtr/stránka). */
  const pageAllSelected =
    rows.length > 0 && rows.every((order) => selected.has(order.id));
  const pageSomeSelected = rows.some((order) => selected.has(order.id));
  const toggleSelectAllOnPage = (checked: boolean) => {
    const next = new Set(selected);
    for (const order of rows) {
      if (checked) {
        next.add(order.id);
      } else {
        next.delete(order.id);
      }
    }
    setSelected(next);
  };

  return (
    <Container className="divide-y p-0">
      {/* Co nejnižší záhlaví (17. 11. 2026): nadpis a hledání v jednom
          řádku, popis jedna věta. */}
      <header className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
          <div className="flex items-center gap-1">
            <Heading>Objednávky</Heading>
            <NavodTip tema="objednavky.seznam" />
          </div>
          <SubTabs
            bare
            tabs={[
              { key: "vse", label: "Vše", count: kinds?.vse },
              { key: "vyrobky", label: "Výrobky", count: kinds?.goods },
              { key: "zakazky", label: "Zakázky", count: kinds?.commission },
              {
                key: "poptavky",
                label: "Poptávky",
                count: openInquiries,
                separated: true,
              },
            ]}
            active={druh}
            onSelect={(key) => {
              if (key === druh) return;
              setDruh(key);
              // Záložka stavu z jiného druhu tu nemusí existovat.
              setActive("vse");
              setSelected(new Set());
            }}
          />
        </div>
        {druh !== "poptavky" && (
        <div className="flex flex-wrap items-center gap-3">
        {/* Vrácení posledního hromadného přesunu. Totéž umí Ctrl+Z. */}
        {lastUndo && (
          <Button
            size="small"
            variant="secondary"
            title={`${lastUndo.label} — vrátit zpět (Ctrl+Z)`}
            onClick={() => void undoById(lastUndo.id)}
          >
            Vrátit zpět
          </Button>
        )}
        <ExpertToggle />
        <Input
          size="small"
          type="search"
          placeholder="Hledat e-mail, číslo nebo výrobek…"
          value={searchInput}
          onChange={(event) => setSearchInput(event.target.value)}
          className="w-64 max-w-full"
        />
        </div>
        )}
      </header>

      {druh === "poptavky" ? (
        <PoptavkyList embedded />
      ) : (
      <>
      <SubTabs
        tabs={stageTabs.map((tab) => ({
          ...tab,
          count:
            tab.key === "statistiky"
              ? undefined
              : tab.key === "zadosti"
                ? // Jedna záložka za tři kategorie nese jejich součet.
                  claimTabs.reduce(
                    (sum, claim) => sum + (claimCounts[claim.key] ?? 0),
                    0
                  ) || undefined
                : isCommissionView
                  ? commissionCount(tab.key)
                  : data?.counts?.[tab.key],
        }))}
        active={active}
        onSelect={(key) => {
          setActive(key);
          // V žádostech se nic hromadně nedělá — výběr z jiné záložky by tu
          // jen strašil s tlačítky, která sem nepatří.
          if (key === "zadosti") {
            setSelected(new Set());
          }
        }}
      />

      {/* Druh žádosti — uvnitř záložky, ne vedle pracovních front. */}
      {active === "zadosti" && (
        <div className="border-ui-border-base border-b">
          <SubTabs
            tabs={claimTabs.map((tab) => ({
              key: tab.key,
              label: tab.label,
              count: claimCounts[tab.key],
            }))}
            active={claimSub}
            onSelect={setClaimSub}
          />
        </div>
      )}

      {active === "statistiky" && <OrderStats />}

      {active !== "statistiky" && listLoading && (
        <div className="flex flex-col gap-y-3 px-6 py-5">
          <Skeleton className="h-12 rounded-lg" />
          <Skeleton className="h-12 rounded-lg" />
          <Skeleton className="h-12 rounded-lg" />
        </div>
      )}

      {active !== "statistiky" && listError && (
        <EmptyState
          title="Objednávky se nepodařilo načíst"
          description={
            isClaimTab
              ? ceskaChyba(claimsQuery.error, "Zkuste stránku obnovit.")
              : "Zkuste stránku obnovit."
          }
        />
      )}

      {active !== "statistiky" &&
        !isClaimTab &&
        !isLoading &&
        !isError &&
        rows.length === 0 && (
          <EmptyState
            title={active === "naposta" ? "Nic nečeká na předání" : "Nic tu není"}
            description={
              active === "naposta"
                ? "Všechny zabalené zásilky už jsou u dopravce."
                : "Žádná objednávka neodpovídá zvolenému filtru."
            }
          />
        )}

      {claimCategory &&
        !claimsQuery.isLoading &&
        !claimsQuery.isError &&
        claimRows.length === 0 && (
          <EmptyState {...claimEmptyState(claimCategory, Boolean(search))} />
        )}

      {/* „Na poštu": jedna taška, jedno tlačítko. */}
      {active === "naposta" && !isLoading && rows.length > 0 && (
        <div className="bg-ui-bg-subtle flex flex-wrap items-center justify-between gap-3 px-6 py-4">
          <Text size="small" weight="plus">
            {rows.length === 1
              ? "1 zásilka čeká na předání dopravci."
              : `${rows.length} ${rows.length <= 4 ? "zásilky čekají" : "zásilek čeká"} na předání dopravci.`}
          </Text>
          <div className="flex items-center gap-2">
            <Button
              size="base"
              variant="secondary"
              isLoading={printSheets.isPending}
              onClick={() => printSheets.mutate(rows.map((order) => order.id))}
            >
              Vytisknout lístky
            </Button>
            <Button
              size="base"
              isLoading={bulkHandover.isPending}
              onClick={() => bulkHandover.mutate()}
            >
              Předala jsem dopravci vše ({rows.length})
            </Button>
          </div>
        </div>
      )}

      {selected.size > 0 && !isClaimTab && (
        <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
          {/*
            Jeden další krok místo dvou tlačítek, která slibovala totéž.

            Dřív tu stálo rozbalovátko „Přesunout do stavu…" (s cílem
            „Odesláno") a hned vedle „Označit jako odeslané" — dvě tlačítka
            se stejným slibem, která ale šla na dva různé endpointy.
            Hlavní tlačítko teď nese DALŠÍ KROK TÉ FRONTY, ve které stojím —
            tutéž větu, jakou má tlačítko na řádku (`nextStageLabel`) — a samo
            se trefí do správného endpointu.
          */}
          {dalsiKrok === "shipped" ? (
            /* Odeslání rozesílá zákazníkům e-maily, a ty se odvolat nedají.
               Proto se tu ptáme (§12), místo abychom nabízeli vrácení. */
            <ConfirmDialog
              trigger={
                <Button size="small" className="shrink-0">
                  {dalsiKrokLabel} ({selected.size})
                </Button>
              }
              destructive={false}
              title={
                selected.size === 1
                  ? "Označit objednávku jako odeslanou?"
                  : `Označit ${selected.size} objednávek jako odeslané?`
              }
              description="Každému zákazníkovi odejde e-mail, že zásilka je na cestě."
              items={allRows
                .filter((order) => selected.has(order.id))
                .map(
                  (order) =>
                    `#${order.display_id}${order.customer_name ? ` · ${order.customer_name}` : ""}`
                )}
              consequence="Odeslané e-maily už nejde vzít zpět."
              confirmLabel={`Odeslat a oznámit (${selected.size})`}
              isPending={markShipped.isPending}
              onConfirm={() => markShipped.mutate([...selected])}
            />
          ) : dalsiKrok ? (
            <Button
              size="small"
              className="shrink-0"
              isLoading={batchMove.isPending}
              onClick={() => batchMove.mutate(dalsiKrok)}
            >
              {dalsiKrokLabel} ({selected.size})
            </Button>
          ) : null}

          <BulkAction
            onClick={() => printSheets.mutate([...selected])}
            isLoading={printSheets.isPending}
          >
            Vytisknout lístky
          </BulkAction>

          {/* Přesun jinam zůstává pro výjimky — otevře se až na kliknutí,
              takže nesoupeří s tím krokem, který je na řadě. */}
          {presunOpen ? (
            <span className="flex shrink-0 items-center gap-2">
              <Select size="small" value={batchStage} onValueChange={setBatchStage}>
                <Select.Trigger className="w-48">
                  <Select.Value placeholder="Kam?" />
                </Select.Trigger>
                <Select.Content className="z-50">
                  {batchTargets
                    .filter((target) => target.value !== dalsiKrok)
                    .map((target) => (
                      <Select.Item key={target.value} value={target.value}>
                        {target.label}
                      </Select.Item>
                    ))}
                </Select.Content>
              </Select>
              <Button
                size="small"
                variant="secondary"
                disabled={!batchStage}
                isLoading={batchMove.isPending}
                onClick={() => batchMove.mutate(batchStage)}
              >
                Přesunout
              </Button>
            </span>
          ) : (
            <Button
              size="small"
              variant="transparent"
              className="shrink-0"
              onClick={() => setPresunOpen(true)}
            >
              Přesunout jinam…
            </Button>
          )}
        </BulkBar>
      )}

      {active !== "statistiky" && !isClaimTab && !isLoading && !isError && rows.length > 0 && (
        <div className="divide-y">
          {/* Hlavička tabulky — stejná mřížka jako řádky, ať sloupce sedí.
              Na úzké obrazovce jen „Vybrat vše na stránce". */}
          <div
            className={`bg-ui-bg-subtle flex items-center gap-3 px-6 py-2 lg:grid lg:gap-x-3 ${ORDER_COLS_LG} ${ORDER_AREAS_LG}`}
          >
            <div className="[grid-area:sel] flex items-center">
              <SelectCheckbox
                checked={pageAllSelected}
                indeterminate={pageSomeSelected}
                label="Vybrat vše na stránce"
                onChange={(checked) => toggleSelectAllOnPage(checked)}
              />
            </div>
            <Text size="xsmall" weight="plus" className="text-ui-fg-subtle lg:hidden">
              Vybrat vše na stránce
            </Text>
            {(
              [
                ["num", "Objednávka"],
                ["cust", "Zákazník"],
                ["stav", "Stav"],
                ["amt", "Částka"],
              ] as const
            ).map(([area, nazev]) => (
              <Text
                key={area}
                size="xsmall"
                weight="plus"
                className="text-ui-fg-subtle hidden lg:block"
                style={{ gridArea: area }}
              >
                {nazev}
              </Text>
            ))}
          </div>
          {rows.map((order) => (
            <Fragment key={order.id}>
              <OrderListRow
                order={order}
                posta={active === "naposta"}
                expert={expert}
                selected={selected.has(order.id)}
                onSelect={(checked) => {
                  const next = new Set(selected);
                  if (checked) {
                    next.add(order.id);
                  } else {
                    next.delete(order.id);
                  }
                  setSelected(next);
                }}
                expanded={expanded === order.id}
                onToggleExpanded={() =>
                  setExpanded(expanded === order.id ? null : order.id)
                }
                handoverPending={
                  rowHandover.isPending && rowHandover.variables === order.id
                }
                onHandover={() => rowHandover.mutate(order.id)}
              />
              {expanded === order.id && (
                <OrderExpansion orderId={order.id} madeToOrder={order.made_to_order} />
              )}
            </Fragment>
          ))}
        </div>
      )}

      {claimCategory &&
        !claimsQuery.isLoading &&
        !claimsQuery.isError &&
        claimRows.length > 0 && (
          <div className="divide-y">
            <div className="bg-ui-bg-subtle px-6 py-2">
              <Text size="xsmall" className="text-ui-fg-subtle">
                {claimCategory === "cancelled"
                  ? "Zrušené objednávky s důvodem. Rozhodnutí o vrácení peněz se dělá v modulu Reklamace a vrácení."
                  : "Jen čtení — schválit, přijmout zboží nebo vrátit peníze jde v modulu Reklamace a vrácení (odkaz v řádku)."}
              </Text>
            </div>
            {claimRows.map((order) => (
              <ClaimOrderRow
                key={order.id ?? order.order_id}
                order={order}
                category={claimCategory}
                expert={expert}
              />
            ))}
          </div>
        )}

      {isClaimTab &&
        !claimsQuery.isLoading &&
        !claimsQuery.isError &&
        (claimsQuery.data?.count ?? 0) > claimRowsAll.length && (
          <div className="flex items-center justify-center gap-3 px-6 py-4">
            {claimLimit >= CLAIM_PAGE_MAX ? (
              <Text size="small" className="text-ui-fg-subtle">
                Zobrazeno prvních {CLAIM_PAGE_MAX} — starší najdete v modulu Reklamace a vrácení.
              </Text>
            ) : (
              <Button
                size="small"
                variant="secondary"
                onClick={() =>
                  setPageLimit((current) => Math.min(current + 50, CLAIM_PAGE_MAX))
                }
              >
                Načíst další ({claimRowsAll.length} z {claimsQuery.data?.count})
              </Button>
            )}
          </div>
        )}

      {/* Stránkování: server teď posílá skutečný počet pro aktivní filtr. */}
      {active !== "statistiky" &&
        active !== "naposta" &&
        !isClaimTab &&
        !isLoading &&
        (data?.count ?? 0) > allRows.length && (
          <div className="flex items-center justify-center gap-3 px-6 py-4">
            {pageLimit >= 200 ? (
              <Text size="small" className="text-ui-fg-subtle">
                Zobrazeno prvních 200 — zúžte výběr hledáním.
              </Text>
            ) : (
              <Button
                size="small"
                variant="secondary"
                onClick={() => setPageLimit((current) => Math.min(current + 50, 200))}
              >
                Načíst další ({allRows.length} z {data?.count})
              </Button>
            )}
          </div>
        )}
      </>
      )}
    </Container>
  );
};

const queryClient = adminQueryClient;

const OrdersWorkbenchPage = () => (
  <QueryClientProvider client={queryClient}>
    <OrdersInner />
  </QueryClientProvider>
);

export const config = defineRouteConfig({
  label: "Objednávky",
  icon: ShoppingCart,
  // Hlavní, denní: hned za Přehledem (0), před Reklamacemi a vrácením (15).
  rank: 10,
});

export default OrdersWorkbenchPage;
