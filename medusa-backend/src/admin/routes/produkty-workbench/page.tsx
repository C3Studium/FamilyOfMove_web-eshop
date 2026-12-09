import { defineRouteConfig } from "@medusajs/admin-sdk";
import {
  ArchiveBox,
  Photo,
  ReceiptPercent,
  TagSolid,
  Trash,
} from "@medusajs/icons";
import {
  Badge,
  Button,
  Container,
  Heading,
  Skeleton,
  Text,
  clx,
  toast,
} from "@medusajs/ui";
import {
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ProductLightbox, Thumb } from "../../components/product-thumb";
import { ProductSortingGuide } from "../../components/product-sorting-guide";
import { VisibilityEye } from "../../components/visibility-eye";
import { EmptyState } from "../../components/empty-state";
import { RowLink } from "../../components/row-link";
import {
  BulkAction,
  BulkBar,
  BulkGroup,
  BulkNumber,
  BulkSegmented,
  sharedNumberOf,
  sharedValueOf,
  triStateOf,
} from "../../components/bulk-bar";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { ProductBulkDrawer } from "../../components/product-bulk-drawer";
import { CopyId, ExpertToggle, RawData, useExpertMode } from "../../lib/expert-mode";
import {
  toastWithUndo,
  useLastUndo,
  useUndoHotkey,
  undoById,
} from "../../lib/undo";
import { ViewSwitcher, gridClassName, useViewMode } from "../../lib/view-mode";
import { useCatalogFilterUrl } from "../../components/catalog-filter";
import {
  ProductFilterToolbar,
  applyProductFilters,
  stockOf,
  type DopravaFiltr,
  type StavFiltr,
} from "../../components/product-filter-toolbar";
import { ProductShippingCell } from "../../components/product-shipping-cell";
import { RowOptionsMenu, type RowOption } from "../../components/row-options-menu";
import { formatCzk, productionStageLabels } from "../../lib/workbench";
import { sdk } from "../../lib/sdk";
import { SelectCheckbox } from "../../components/select-checkbox";
import {
  ProductRowMore,
  SHIPPING_CLASS_OPTIONS,
} from "../../components/product-row-more";
import type { ShippingClass } from "../../../lib/shipping-rates";
import { adminQueryClient } from "../../lib/query-client"
import { ceskaChyba } from "../../lib/ceska-chyba";
import { useScrollMemory } from "../../lib/scroll-memory"
import { ulozSeznam } from "../../lib/seznam-kontext"
import { useUrlPatch, useUrlState } from "../../lib/url-state"
import { NavodTip } from "../../components/navod-tip"

/**
 * Produkty+ — the catalog workbench, one tab per kind of thing she sells
 * (vývojář's brief, 2026-08-06).
 *
 * The flat list treated a mug, a commission, a bundle and a damaged piece
 * as the same kind of row, which meant the controls each kind needs were
 * either missing or shown where they made no sense — the deposit editor on
 * ordinary products being the reported example. Each kind now has its tab,
 * its own columns, and only its own actions:
 *
 * - **Produkty** — plain catalog; no commission controls.
 * - **Zakázky** — the deposit floor (the slider minimum) and lead times,
 *   editable here and only here.
 * - **Balíčky** — what is inside, and how the price relates to components.
 * - **Poškozené** — clearance pieces with their one-off sale price and the
 *   sold-out-auto-hide state; marking and unmarking happens here.
 * - **Oblíbené** — the catalog ranked by wishlist demand.
 * - **Statistiky** — the whole domain measured, from the same sources the
 *   tabs read, so a number can never disagree with the rows it summarises.
 */

type WorkbenchVariant = {
  id: string;
  title: string | null;
  sku: string | null;
  price_czk: number | null;
  available: number | null;
  stock_state: "low" | "out" | "ok" | null;
  wishlist_count: number;
};

type WorkbenchProduct = {
  raw?: unknown;
  store_url?: string | null;
  id: string;
  title: string;
  handle: string;
  status: string;
  kind: "bezne" | "zakazka" | "balicek" | "poskozene";
  /** Whether the carrier may collect cash for this piece. Opt-in, per product. */
  cod_allowed: boolean;
  /** Declared by her; forces the whole basket onto the fragile carriage. */
  fragile: boolean;
  /** Retired: kept for its order history, gone from the shop and these lists. */
  archived: boolean;
  /** What wrapping this piece costs. Null = shop default. */
  packaging_price: number | null;
  bundle: { id: string; title: string } | null;
  clearance: boolean;
  /** Ručně vyloučený ze slevových kódů (přepínač „Bez slev. kódů"). */
  no_promo: boolean;
  /** Velikost zásilky pro poštovné; server už dosadil výchozí (malé / poukaz). */
  shipping_class: ShippingClass;
  thumbnail: string | null;
  collection: string | null;
  collection_id?: string | null;
  category_refs?: { id: string; name: string }[];
  frost_resistant?: boolean;
  /** Všechny kolekce — vlastní + kolekce kategorií (filtr ho ukáže pod každou). */
  collections?: string[];
  /** Kategorie → kolekce, ke které patří. */
  category_collections?: Record<string, string | null>;
  categories: string[];
  variants: WorkbenchVariant[];
  sold_30d: number;
  wishlist_count: number;
  review_count: number;
  review_average: number | null;
  production: {
    enabled: boolean;
    deposit_floor_percentage: number;
    allow_full_prepayment: boolean;
    production_time_min_days: number;
    production_time_max_days: number;
    specification_required: boolean;
  } | null;
};

type WorkbenchProductsResponse = {
  products: WorkbenchProduct[];
  count: number;
  /** Set when the server returned fewer rows than matched — never silently. */
  truncated?: boolean;
  kinds: { bezne: number; zakazka: number; balicek: number; poskozene: number };
  archived_count?: number;
};

type ProductDetail = {
  variants: {
    id: string;
    title: string | null;
    sku: string | null;
    price_czk: number | null;
    available: number | null;
    reserved: number | null;
    stock_state: "low" | "out" | "ok" | null;
    threshold: number | null;
    waiting_customers: number;
    wishlist_count: number;
  }[];
  sales_by_month: { month: string; sold: number }[];
  reviews: {
    count: number;
    average: number | null;
    latest: { rating: number; title: string | null; content: string; created_at: string }[];
  };
  memberships: {
    bundles: { id: string; title: string }[];
    seasonal_selections: { id: string; title: string; status: string }[];
  };
};

/*
 * Stav kusu stejnými slovy v řádcích, mřížce i kompaktním seznamu
 * (17. 11. 2026). Dřív byl sloupec Stav u běžného zveřejněného kusu prázdný
 * a jinde stálo „skryto" malými písmeny — majitelka nevěděla, jestli prázdno
 * znamená „v pořádku", nebo „nevím". Teď má každý kus štítek a pod ním sklad.
 */
const StavBadge = ({
  product,
  size = "xsmall",
}: {
  product: Pick<WorkbenchProduct, "status" | "archived">;
  size?: "2xsmall" | "xsmall";
}) =>
  product.archived ? (
    <Badge size={size} color="grey" title="Archivovaný — z obchodu i ze seznamů pryč, historie zůstává.">
      Archiv
    </Badge>
  ) : product.status === "published" ? (
    <Badge size={size} color="green" title="Zákazníci ho v obchodě vidí a mohou koupit.">
      V obchodě
    </Badge>
  ) : (
    /* Oranžově (19. 11. 2026) — šedé „Skryto" splývalo s archivem. */
    <Badge size={size} color="orange" title="Zákazníci ho v obchodě nevidí. Zobrazíte ho pod „…“.">
      Skryto
    </Badge>
  );

/** Druhý řádek Stavu: kolik kusů, nebo proč žádný. */
const StockLine = ({ variants }: { variants: WorkbenchVariant[] }) => {
  const stock = stockOf(variants);
  if (stock.kind === "vyprodano") {
    return (
      <Text size="xsmall" weight="plus" className="text-ui-tag-orange-text">
        Vyprodáno
      </Text>
    );
  }
  if (stock.kind === "na-objednavku") {
    return (
      <Text
        size="xsmall"
        className="text-ui-fg-subtle"
        title="Kusy se u něj nepočítají — koupit jde kdykoli."
      >
        Bez skladu
      </Text>
    );
  }
  return (
    <Text
      size="xsmall"
      className={stock.low ? "text-ui-tag-orange-text" : "text-ui-fg-subtle"}
      title={stock.low ? "Dochází — zbývá málo kusů." : undefined}
    >
      {stock.count} ks{stock.low ? " · dochází" : ""}
    </Text>
  );
};

/** „Rozbalit" — the level under the row; shared by every kind's tab. */
const ProductExpansion = ({
  productId,
  onClose,
}: {
  productId: string;
  /** Rozbaluje se z „…" — sbalit jde rovnou tady, bez cesty zpátky do okna. */
  onClose: () => void;
}) => {
  const { data, isLoading } = useQuery<ProductDetail>({
    queryKey: ["workbench-product", productId],
    queryFn: () =>
      sdk.client.fetch(`/admin/workbench/products/${productId}`),
  });

  if (isLoading) {
    return (
      <div className="px-6 pb-4">
        <Skeleton className="h-16 rounded-lg" />
      </div>
    );
  }
  if (!data) return null;

  const maxSold = Math.max(1, ...data.sales_by_month.map((entry) => entry.sold));

  return (
    <div className="bg-ui-bg-subtle px-6 py-4">
      <div className="mb-2 flex items-center justify-between gap-3">
        <Text size="small" weight="plus">
          Prodeje a hodnocení
        </Text>
        <Button size="small" variant="secondary" onClick={onClose}>
          Sbalit
        </Button>
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div>
          <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
            Varianty
          </Text>
          {data.variants.map((variant) => (
            <Text key={variant.id} size="xsmall" className="mt-1.5">
              {variant.title || variant.sku || "—"} ·{" "}
              {variant.price_czk !== null ? formatCzk(variant.price_czk) : "bez ceny"} ·{" "}
              {variant.available !== null
                ? `${variant.available} skladem`
                : "mimo sklad"}
              {variant.stock_state === "out" ? " · vyprodáno" : ""}
              {variant.stock_state === "low" ? " · dochází" : ""}
              {variant.waiting_customers > 0
                ? ` · ${variant.waiting_customers} čeká`
                : ""}
              {variant.wishlist_count > 0
                ? ` · ${variant.wishlist_count}× v oblíbených`
                : ""}
            </Text>
          ))}

          <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase mt-4">
            Prodeje po měsících
          </Text>
          <div className="mt-2 flex items-end gap-1.5" aria-hidden="true">
            {data.sales_by_month.map((entry) => (
              <div key={entry.month} className="flex flex-col items-center gap-1">
                <div
                  className="bg-ui-fg-interactive w-7 rounded-sm"
                  style={{ height: `${8 + (entry.sold / maxSold) * 40}px`, opacity: entry.sold ? 1 : 0.25 }}
                  title={`${entry.month}: ${entry.sold}`}
                />
                <Text size="xsmall" className="text-ui-fg-muted">
                  {entry.sold}
                </Text>
              </div>
            ))}
          </div>
        </div>

        <div>
          <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
            Poslední hodnocení
          </Text>
          {data.reviews.latest.length === 0 && (
            <Text size="xsmall" className="text-ui-fg-subtle mt-1.5">
              Zatím bez hodnocení.
            </Text>
          )}
          {data.reviews.latest.map((review, index) => (
            <Text key={index} size="xsmall" className="text-ui-fg-subtle mt-1.5">
              {"★".repeat(review.rating)} — {review.content.slice(0, 90)}
              {review.content.length > 90 ? "…" : ""}
            </Text>
          ))}

          {(data.memberships.bundles.length > 0 ||
            data.memberships.seasonal_selections.length > 0) && (
            <>
              <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase mt-4">
                Kde je zapojený
              </Text>
              {data.memberships.bundles.map((bundle) => (
                <Text key={bundle.id} size="xsmall" className="text-ui-fg-subtle mt-1">
                  Balíček: {bundle.title}
                </Text>
              ))}
              {data.memberships.seasonal_selections.map((selection) => (
                <Text key={selection.id} size="xsmall" className="text-ui-fg-subtle mt-1">
                  Sezónní akce: {selection.title}
                  {selection.status === "published" ? " (běží)" : ""}
                </Text>
              ))}
            </>
          )}
        </div>
      </div>
      <RawData data={data} />
    </div>
  );
};

/** Row-level show/hide on the storefront — the shared eye with its warning. */
const PublishToggle = ({ product }: { product: WorkbenchProduct }) => {
  const queryClient = useQueryClient();
  return (
    <VisibilityEye
      visible={product.status === "published"}
      label={`produkt ${product.title}`}
      hideText="Zákazníci ho v obchodě neuvidí a nekoupí, dokud ho zase nezveřejníte."
      showText="Produkt se vrátí do obchodu a půjde koupit."
      onToggle={(next) =>
        sdk.client.fetch(`/admin/products/${product.id}`, {
          method: "POST",
          body: { status: next ? "published" : "draft" },
        })
      }
      onDone={() =>
        queryClient.invalidateQueries({ queryKey: ["workbench-products"] })
      }
    />
  );
};

/*
 * Seznam jako TABULKA (vývojář 12. 10. 2026: „mít 2 řádky je o ničem, když to
 * má být list"). Od 1200 px jeden řádek na produkt se sloupci a hlavičkou;
 * užší displej skládá údaje pod název.
 *
 * Celý řádek otevírá produkt (majitelka 17. 11. 2026: klikala kamkoli na řádek
 * a čekala detail). Vpravo je jen „…" s vedlejšími akcemi.
 *
 * Sloupec „Doprava" (17. 11. 2026, vývojář: „možnosti ať tam jsou, ale
 * jednodušeji"): místo čtyř ovladačů pod sebou jeden řádek štítků, klik na
 * ně otevře okénko s ovladači (components/product-shipping-cell). Řádek tak
 * klesl ze 165 px na zhruba 72 px a seznam jde přehlédnout. Dobírka zůstává
 * po kusech, protože riziko je po kusech: odmítnutý balík stojí poštovné
 * tam i zpět — u hrnku přežitelné, u zakázky ne.
 */
const ROW_GRID =
  "min-[1200px]:grid-cols-[minmax(0,1fr)_120px_112px_120px_264px_40px]";

const RowHeader = ({
  settings,
  selectAll,
}: {
  settings: boolean;
  /** Zaškrtávátko „vybrat vše" v místě, kde mají řádky svoje. */
  selectAll: React.ReactNode;
}) => (
  <div
    className={`bg-ui-bg-subtle text-ui-fg-subtle hidden items-center gap-x-3 px-6 py-2 min-[1200px]:grid ${ROW_GRID}`}
  >
    <div className="flex items-center gap-3">
      {selectAll}
      <Text size="xsmall" weight="plus" className="pl-[52px]">
        Produkt
      </Text>
    </div>
    {["Stav", "Cena", "Prodeje 30 dní", settings ? "Doprava" : ""].map((label, index) => (
      <Text key={index} size="xsmall" weight="plus">
        {label}
      </Text>
    ))}
    {/* „?“ přímo nad „…“ — co je v nastavení jednoho výrobku (19. 11. 2026). */}
    <div className="flex justify-center">
      <NavodTip tema="produkty.nastaveni" />
    </div>
  </div>
);

const StatsView = () => {
  const { data, isLoading } = useQuery<any>({
    queryKey: ["workbench-product-statistics"],
    queryFn: () =>
      sdk.client.fetch("/admin/workbench/products/statistics"),
    refetchOnWindowFocus: true,
  });

  if (isLoading || !data) {
    return (
      <div className="flex flex-col gap-y-3 px-6 py-5">
        <Skeleton className="h-16 rounded-lg" />
        <Skeleton className="h-16 rounded-lg" />
      </div>
    );
  }

  const block = (title: string, children: React.ReactNode) => (
    <div className="border-ui-border-base rounded-lg border p-4">
      <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
        {title}
      </Text>
      <div className="mt-2">{children}</div>
    </div>
  );

  return (
    <div className="grid gap-4 px-6 py-5 lg:grid-cols-2">
      {block(
        "Katalog",
        <Text size="small">
          {data.kinds.bezne} běžných · {data.kinds.zakazka} zakázkových ·{" "}
          {data.kinds.balicek} balíčků · {data.kinds.poskozene} poškozených
          <br />
          <span className="text-ui-fg-subtle">
            Sklad: {data.stock.out} vyprodáno · {data.stock.low} dochází ·{" "}
            {data.stock.ok} v pořádku
          </span>
        </Text>
      )}

      {block(
        "Zakázky",
        <Text size="small">
          {data.zakazky.total} celkem
          {Object.entries(data.zakazky.by_stage as Record<string, number>)
            .map(
              ([stage, count]) =>
                ` · ${productionStageLabels[stage] ?? stage}: ${count}`
            )
            .join("")}
          <br />
          <span className="text-ui-fg-subtle">
            Zaplacené zálohy {formatCzk(data.zakazky.deposits_paid)} · čeká na
            doplacení {formatCzk(data.zakazky.outstanding_total)}
            {data.zakazky.average_floor_percentage !== null
              ? ` · průměrná min. záloha ${data.zakazky.average_floor_percentage} %`
              : ""}
          </span>
        </Text>
      )}

      {block(
        "Nejprodávanější — 30 dní",
        <>
          {data.top_sellers_30d.length === 0 && (
            <Text size="small" className="text-ui-fg-subtle">
              Za posledních 30 dní se nic neprodalo.
            </Text>
          )}
          {data.top_sellers_30d.map((seller: any) => (
            <Text key={seller.product_id} size="small" className="mt-1">
              {seller.qty}× {seller.title}{" "}
              <span className="text-ui-fg-subtle">
                {formatCzk(seller.revenue)}
              </span>
            </Text>
          ))}
        </>
      )}

      {block(
        "Nejprodávanější — rok",
        <>
          {data.top_sellers_365d.length === 0 && (
            <Text size="small" className="text-ui-fg-subtle">
              Zatím bez prodejů.
            </Text>
          )}
          {data.top_sellers_365d.map((seller: any) => (
            <Text key={seller.product_id} size="small" className="mt-1">
              {seller.qty}× {seller.title}{" "}
              <span className="text-ui-fg-subtle">
                {formatCzk(seller.revenue)}
              </span>
            </Text>
          ))}
        </>
      )}

      {block(
        "Balíčky",
        <>
          {data.bundles.length === 0 && (
            <Text size="small" className="text-ui-fg-subtle">
              Žádný balíček se zatím neprodal.
            </Text>
          )}
          {data.bundles.map((bundle: any) => (
            <Text key={bundle.id} size="small" className="mt-1">
              {bundle.qty}× {bundle.title}{" "}
              <span className="text-ui-fg-subtle">
                {formatCzk(bundle.revenue)}
              </span>
            </Text>
          ))}
        </>
      )}

      {block(
        "Nejvíc v oblíbených",
        <>
          {data.wishlist_top.length === 0 && (
            <Text size="small" className="text-ui-fg-subtle">
              Zákazníci si zatím nic neuložili.
            </Text>
          )}
          {data.wishlist_top.map((entry: any) => (
            <Text key={entry.product_id} size="small" className="mt-1">
              {entry.count}× {entry.title}
            </Text>
          ))}
        </>
      )}

      {block(
        "Poškozené a hodnocení",
        <Text size="small">
          Poškozené kusy: {data.clearance.total}
          {data.clearance.sold_out_awaiting_removal > 0
            ? ` (${data.clearance.sold_out_awaiting_removal} vyprodáno — zmizí samy)`
            : ""}
          <br />
          <span className="text-ui-fg-subtle">
            Hodnocení: {data.reviews.approved} schválených z {data.reviews.total}
            {data.reviews.average !== null
              ? ` · průměr ${data.reviews.average} ★`
              : ""}
          </span>
        </Text>
      )}

      <Text size="xsmall" className="text-ui-fg-muted lg:col-span-2">
        Počítáno z posledních {data.orders_scanned} objednávek.
      </Text>
    </div>
  );
};

/** Narrowed so the create button can be keyed off the tab without a cast. */
type TabKey =
  | "produkty"
  | "trideni"
  | "zakazky"
  | "balicky"
  | "poskozene"
  | "oblibene"
  | "archivovane"
  | "statistiky";

const tabs: { key: TabKey; label: string }[] = [
  { key: "produkty", label: "Produkty" },
  { key: "trideni", label: "Třídění" },
  { key: "zakazky", label: "Zakázky" },
  { key: "balicky", label: "Balíčky" },
  { key: "poskozene", label: "Poškozené" },
  { key: "oblibene", label: "Oblíbené" },
  { key: "archivovane", label: "Archivované" },
  { key: "statistiky", label: "Statistiky" },
];

const ProductsInner = () => {
  /* Návrat z detailu vrátí i tam, kde ve výpisu byla — ne nahoru
     (8. 11. 2026, viz lib/scroll-memory). */
  useScrollMemory("produkty");
  /* Záložka a hledání patří do adresy, ne do paměti komponenty: odchodem na
     detail by se zahodily a návrat by začínal od Produktů s prázdným polem
     (změřeno v ostré administraci 11. 11. 2026, viz lib/url-state). */
  const [active, setActive] = useUrlState<TabKey>("zalozka", "produkty");
  /* Input je okamžitý, DOTAZ letí až 350 ms po dopsání — katalogový endpoint
     je nejtěžší v adminu a pálit ho na každé písmeno bolí hlavně na mobilu.
     V adrese stojí až ta uklidněná hodnota; psaní po písmenech nemá co dělat
     v historii prohlížeče. */
  const [search, setSearch] = useUrlState<string>("hledat", "");
  const [searchInput, setSearchInput] = useState(search);
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput.trim()), 350);
    return () => window.clearTimeout(timer);
  }, [searchInput, setSearch]);
  const [expanded, setExpanded] = useState<string | null>(null);
  /* Tři styly seznamu — sdílený přepínač, volba se pamatuje per stránka. */
  const [view, changeView] = useViewMode("shop-view-produkty");
  /* Sekundární filtr podle zařazení — kolekce a kategorie z řádků záložky.
     Taky v adrese, ze stejného důvodu jako záložka výš. */
  const [catalog] = useCatalogFilterUrl();
  /* Stav a Doprava — taky v adrese (lišta filtrů, 17. 11. 2026). Zápis
     všech filtrů jde jedním `zapisAdresu`, ať se klíče nepřepíšou navzájem. */
  const [stav] = useUrlState<StavFiltr>("stav");
  const [doprava] = useUrlState<DopravaFiltr>("doprava");
  /* Který řádek má otevřené okénko „Balné a doprava" — otevírá ho klik na
     štítky i položka v „…", proto žije tady a ne v řádku. */
  const [shippingEditorFor, setShippingEditorFor] = useState<string | null>(null);
  /* Klik na miniaturu otevře fotky v plné velikosti (sdílený ProductLightbox). */
  const [lightbox, setLightbox] = useState<{ id: string; title: string } | null>(null);
  /* Klik na kartu v mřížce vede na detail produktu (fotky mají vlastní ikonu). */
  const navigate = useNavigate();
  /* Rozpracované přepínače (Rozdělení pattern): flip nezapisuje, jen se drží
     tady. Uloží se až Potvrdit (řádek) / Potvrdit vše (lišta), nebo zahodí.
     Když je označeno víc produktů checkboxem, flip na označeném řádku
     rozpracuje tutéž hodnotu pro všechny označené. */
  const [pendingFlags, setPendingFlags] = useState<
    Record<
      string,
      {
        cod_allowed?: boolean;
        clearance?: boolean;
        no_promo?: boolean;
        fragile?: boolean;
        /** Cena balení v Kč; null = smazat (= „Balné 0,-"). */
        packaging_price?: number | null;
        /** Velikost zásilky — rozpracovaná z lišty výběru. */
        shipping_class?: ShippingClass;
      }
    >
  >({});

  /* Deep link z Rozdělení: ?produkt=<id>&druh=<kind> přepne na správnou
     záložku a rovnou řádek rozbalí — rychlé akce bez hledání. Parametry se
     hned smažou, aby další klikání po stránce nic nehijacklo.

     Záložka i úklid jdou do adresy JEDNÍM zápisem. Od chvíle, co `zalozka`
     žije v adrese, by dvě volání za sebou znamenala, že druhé počítá novou
     adresu z té před prvním — a záložku by smazalo dřív, než se stihne
     projevit (tatáž past je rozepsaná v lib/url-state). */
  const [searchParams] = useSearchParams();
  const zapisAdresu = useUrlPatch();
  const scrollTarget = useRef<string | null>(null);
  useEffect(() => {
    const targetId = searchParams.get("produkt");
    if (!targetId) return;
    const kind = searchParams.get("druh");
    const zalozka: TabKey =
      kind === "zakazka"
        ? "zakazky"
        : kind === "balicek"
          ? "balicky"
          : kind === "poskozene"
            ? "poskozene"
            : "produkty";
    setExpanded(targetId);
    scrollTarget.current = targetId;
    zapisAdresu({
      /* „produkty" je výchozí záložka, a ta se do adresy nepíše. */
      zalozka: zalozka === "produkty" ? null : zalozka,
      produkt: null,
      druh: null,
    });
  }, [searchParams, zapisAdresu]);
  const expert = useExpertMode();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /* Hromadné akce a jejich vrácení žijí níž, pod `rows` — potřebují vědět,
     jaká hodnota u kusu platila před zápisem, aby šla vrátit. */
  useUndoHotkey();
  const lastUndo = useLastUndo();


  /*
   * The kind goes to the server, and this is load-bearing rather than an optimisation.
   *
   * The route counts `kinds` across the whole catalogue but returns only `limit` rows —
   * default 50. Asking without a kind therefore got the first 50 products of 86 and left
   * this page to filter them locally, so a tab whose products sort late came back empty
   * while its badge confidently showed the real number. Bundles are created after the
   * pieces they contain, so Balíčky was the tab that emptied first.
   *
   * Filtering server-side means the slice applies to the kind being looked at. `oblibene`
   * ranks the whole catalogue by wishlist demand, so it deliberately sends no kind — and
   * the raised limit is what keeps that one honest.
   */
  const kindForTab: Partial<Record<TabKey, WorkbenchProduct["kind"]>> = {
    produkty: "bezne",
    zakazky: "zakazka",
    balicky: "balicek",
    poskozene: "poskozene",
  };

  const { data, isLoading, isError } = useQuery<WorkbenchProductsResponse>({
    queryKey: ["workbench-products", search, expert, active],
    queryFn: () =>
      sdk.client.fetch(
        `/admin/workbench/products?${new URLSearchParams({
          /* Celý katalog — seznam nemá stránkování (19. 11. 2026: při 200
             chybělo 57 výrobků). Server to i tak ohlásí v `truncated`. */
          limit: "5000",
          ...(active === "archivovane" ? { archived: "1" } : {}),
          ...(kindForTab[active] ? { kind: kindForTab[active] as string } : {}),
          ...(search.trim() ? { q: search.trim() } : {}),
          ...(expert ? { expert: "1" } : {}),
        }).toString()}`
      ),
    refetchOnWindowFocus: true,
  });

  /* Scroll na deep-linknutý řádek až ve chvíli, kdy je vykreslený. Ruční
     Rozbalit neskroluje — jen příchod z Rozdělení. */
  useEffect(() => {
    if (!scrollTarget.current || isLoading) return;
    const el = document.getElementById(`workbench-row-${scrollTarget.current}`);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      scrollTarget.current = null;
    }
  }, [isLoading, data]);

  const all = data?.products ?? [];
  const byKind = (kind: WorkbenchProduct["kind"]) =>
    all.filter((product) => product.kind === kind);
  // The route already returned only archived rows for this tab; kind is irrelevant here
  // because an archived piece keeps whatever kind it had.
  const archivedRows = all;

  const tabRows =
    active === "produkty"
      ? byKind("bezne")
      : active === "zakazky"
        ? byKind("zakazka")
        : active === "balicky"
          ? byKind("balicek")
          : active === "poskozene"
            ? byKind("poskozene")
            : active === "oblibene"
              ? [...all]
                  .filter((product) => product.wishlist_count > 0)
                  .sort((a, b) => b.wishlist_count - a.wishlist_count)
              : active === "archivovane"
                ? archivedRows
                : [];
  /* Stav nemá v Archivovaných smysl (všechno je tam skryté) a Doprava se
     v Oblíbených a Archivovaných neukazuje. Filtr, jehož rozbalovačka na
     záložce není, se nesmí uplatnit potichu — seznam by byl záhadně kratší. */
  const settingsTab = active !== "oblibene" && active !== "archivovane";
  const stavShown = active !== "archivovane";
  const filters = {
    catalog,
    stav: stavShown ? stav : null,
    doprava: settingsTab ? doprava : null,
  };
  const rows = applyProductFilters(tabRows, filters);
  /*
   * Ohlásit pořadí, v jakém výpis právě stojí — detail z něj skládá
   * „Další" a cestu zpět (8. 11. 2026, lib/seznam-kontext). Posílá se
   * i adresa s filtry, aby se šlo vrátit přesně sem.
   *
   * Závislostí je složený řetězec, ne pole: pole vzniká při každém
   * překreslení nové a ukládalo by se pořád dokola.
   */
  const poradiIds = rows.map((polozka: { id: string }) => polozka.id).join(",");
  useEffect(() => {
    ulozSeznam(
      "produkty",
      poradiIds ? poradiIds.split(",") : [],
      window.location.pathname + window.location.search
    );
  }, [poradiIds]);

  /* Výběr drží jen kusy, které jsou vidět. Jinak by po změně filtru zůstaly
     vybrané i schované řádky a hromadná akce by sáhla na něco, co majitelka
     zrovna nevidí („Vybráno: 5" a na obrazovce dva). */
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(poradiIds ? poradiIds.split(",") : []);
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [poradiIds]);

  type PendingEntry = {
    cod_allowed?: boolean;
    clearance?: boolean;
    no_promo?: boolean;
    fragile?: boolean;
    packaging_price?: number | null;
    shipping_class?: ShippingClass;
  };
  /**
   * Rozpracuje jednu vlastnost u daných kusů. Kde nová hodnota sedí
   * s uloženou, rozpracovaná změna zmizí — vrátit přepínač zpátky není
   * „neuložená změna".
   */
  const stageValue = <K extends keyof PendingEntry>(
    targets: WorkbenchProduct[],
    key: K,
    value: PendingEntry[K],
    saved: (row: WorkbenchProduct) => PendingEntry[K]
  ) => {
    setPendingFlags((prev) => {
      const next = { ...prev };
      for (const row of targets) {
        const entry: PendingEntry = { ...(next[row.id] ?? {}) };
        if (saved(row) === value) delete entry[key];
        else entry[key] = value;
        if (Object.keys(entry).length === 0) delete next[row.id];
        else next[row.id] = entry;
      }
      return next;
    });
  };

  type FlagKey = "cod_allowed" | "clearance" | "no_promo" | "fragile";
  const savedFlag = (product: WorkbenchProduct, key: FlagKey) =>
    key === "cod_allowed"
      ? product.cod_allowed
      : key === "no_promo"
        ? product.no_promo
        : key === "fragile"
          ? product.fragile
          : product.clearance;
  const effectiveFlag = (product: WorkbenchProduct, key: FlagKey) =>
    pendingFlags[product.id]?.[key] ?? savedFlag(product, key);

  /*
   * Okénko „Balné a doprava" v řádku rozpracovává jen SVŮJ kus. Dřív
   * přepínač na zaškrtnutém řádku tiše rozpracoval totéž celému výběru —
   * dávalo to smysl, dokud hromadné nastavení neumělo všechno. Teď má lišta
   * výběru dole každou vlastnost, takže řádek dělá jen to, co je na něm vidět.
   */
  const stageFlag = (product: WorkbenchProduct, key: FlagKey) =>
    stageValue([product], key, !effectiveFlag(product, key), (row) => savedFlag(row, key));

  /* Balení: prázdné pole = null (balné 0,-). */
  const savedPackaging = (product: WorkbenchProduct) => product.packaging_price ?? null;
  const effectivePackaging = (product: WorkbenchProduct): number | null =>
    pendingFlags[product.id] && "packaging_price" in pendingFlags[product.id]
      ? (pendingFlags[product.id].packaging_price ?? null)
      : savedPackaging(product);
  const stagePackaging = (product: WorkbenchProduct, value: number | null) =>
    stageValue([product], "packaging_price", value, savedPackaging);

  /* Velikost zásilky — v okénku Doprava i v liště výběru se rozpracuje
     a uloží Potvrdit jako ostatní vlastnosti. */
  const effectiveShippingClass = (product: WorkbenchProduct): ShippingClass =>
    pendingFlags[product.id]?.shipping_class ?? product.shipping_class;
  const stageShippingClass = (product: WorkbenchProduct, value: ShippingClass) =>
    stageValue([product], "shipping_class", value, (row) => row.shipping_class);

  /* „…" uložilo příznak rovnou — jeho rozpracovaná hodnota v řádku
     (např. z lišty výběru) by jinak visela jako neuložená změna. */
  const dropPendingKey = (productId: string, key: FlagKey | "shipping_class") => {
    setPendingFlags((prev) => {
      const entry = prev[productId];
      if (!entry || !(key in entry)) return prev;
      const next = { ...prev };
      const rest = { ...entry };
      delete rest[key];
      if (Object.keys(rest).length === 0) delete next[productId];
      else next[productId] = rest;
      return next;
    });
  };

  /* Zahodí všechny rozpracované změny jednoho řádku. */
  const discardRow = (productId: string) =>
    setPendingFlags((prev) => {
      if (!prev[productId]) return prev;
      const next = { ...prev };
      delete next[productId];
      return next;
    });

  /*
   * Lišta výběru (components/bulk-bar.tsx).
   *
   * Dřív tu byl druhý způsob ukládání: dvojice tlačítek „zapnout"/„vypnout"
   * na každou vlastnost, které zapisovaly okamžitě — vedle rozpracovaných
   * změn v řádku, které se potvrzují. Dva modely v jednom okně. Lišta teď
   * zapisuje do týchž rozpracovaných změn jako řádek, takže potvrzení je
   * jedno a vede přes `applyFlags`.
   */
  const selectedRows = rows.filter((row) => selected.has(row.id));

  /** Nastaví vlastnost celému výběru na konkrétní hodnotu (ne přepnutí). */
  const stageFlagForSelection = (key: FlagKey, value: boolean) =>
    stageValue(selectedRows, key, value, (row) => savedFlag(row, key));
  const stagePackagingForSelection = (value: number | null) =>
    stageValue(selectedRows, "packaging_price", value, savedPackaging);
  const stageShippingClassForSelection = (value: ShippingClass) =>
    stageValue(selectedRows, "shipping_class", value, (row) => row.shipping_class);
  const bulkShippingClass = sharedValueOf(selectedRows, effectiveShippingClass);
  const bulkShippingClassDirty = selectedRows.some(
    (row) => pendingFlags[row.id]?.shipping_class !== undefined
  );

  /* Stav přepínače v liště čteme z rozpracovaných hodnot, ne z uložených —
     lišta má ukazovat to, co je vidět v řádcích. */
  const bulkState = (key: FlagKey) =>
    triStateOf(selectedRows, (row) => effectiveFlag(row, key));
  const bulkDirty = (key: FlagKey) =>
    selectedRows.some((row) => pendingFlags[row.id]?.[key] !== undefined);
  const bulkPackaging = sharedNumberOf(selectedRows, effectivePackaging);
  const bulkPackagingDirty = selectedRows.some(
    (row) => pendingFlags[row.id]?.packaging_price !== undefined
  );

  /** Vybrané kusy s rozpracovanou změnou — to je to, co Potvrdit odešle. */
  const selectedPendingIds = selectedRows
    .filter((row) => pendingFlags[row.id])
    .map((row) => row.id);

  const discardSelectedPending = () => {
    setPendingFlags((prev) => {
      const next = { ...prev };
      for (const id of selectedPendingIds) delete next[id];
      return next;
    });
  };

  /*
   * Archivace a skrytí zapisují rovnou — rozpracovat „archivovat" nedává
   * smysl, kus buď v obchodě je, nebo není. Vratné ale být musí, a proto se
   * před zápisem schová předchozí stav každého kusu.
   *
   * Cyklus po jednom kuse zůstává (dávkový endpoint pro produkty teprve
   * vznikne, viz spec §12), takže se počítá s tím, že část projde a část
   * ne: hotové se vrátit dají, neúspěšné zůstanou vybrané k opakování.
   */
  const zapisPoJednom = async <T,>(
    ids: string[],
    zapis: (id: string) => Promise<unknown>,
    pamet: (id: string) => T | null
  ) => {
    const hotove: T[] = [];
    const neuspesne: string[] = [];
    for (const id of ids) {
      const predchozi = pamet(id);
      try {
        await zapis(id);
        if (predchozi !== null) hotove.push(predchozi);
      } catch {
        neuspesne.push(id);
      }
    }
    return { hotove, neuspesne };
  };

  const poHromadneAkci = async (
    neuspesne: string[],
    hotovychPocet: number,
    hlaska: string,
    popisUndo: string,
    vratit: () => Promise<unknown>
  ) => {
    await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
    await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
    setSelected(new Set(neuspesne));
    if (hotovychPocet > 0) {
      toastWithUndo(hlaska, popisUndo, vratit);
    }
    if (neuspesne.length > 0) {
      toast.error(
        `U ${neuspesne.length} kusů se to nepodařilo — zůstaly vybrané, zkuste to znovu.`
      );
    }
  };

  const bulkArchive = useMutation({
    mutationFn: () =>
      zapisPoJednom(
        [...selected],
        (id) =>
          sdk.client.fetch(`/admin/workbench/products/${id}/flags`, {
            method: "POST",
            body: { archived: true },
          }),
        (id) => id
      ),
    onSuccess: ({ hotove, neuspesne }) =>
      poHromadneAkci(
        neuspesne,
        hotove.length,
        `Archivováno ${hotove.length} — z obchodu pryč, historie zůstává.`,
        `Archivace ${hotove.length} kusů`,
        async () => {
          for (const id of hotove) {
            await sdk.client.fetch(`/admin/workbench/products/${id}/flags`, {
              method: "POST",
              body: { archived: false },
            });
          }
          await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
          await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
        }
      ),
    onError: (e) => toast.error(ceskaChyba(e, "Archivace se nepodařila.")),
  });

  /*
   * Mazání vedle archivace, ne místo ní (9. 11. 2026). Archiv kus schová
   * a drží; tohle ho odstraní. Žádné „Vrátit zpět" — vracet není co, a toast
   * s tlačítkem, které nic neumí, je horší než žádný.
   */
  const bulkDelete = useMutation({
    mutationFn: () =>
      zapisPoJednom(
        [...selected],
        (id) => sdk.client.fetch(`/admin/products/${id}`, { method: "DELETE" }),
        (id) => id
      ),
    onSuccess: async ({ hotove, neuspesne }) => {
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
      setSelected(new Set(neuspesne));
      if (hotove.length > 0) {
        toast.success(
          hotove.length === 1 ? "Kus smazán." : `Smazáno ${hotove.length} kusů.`
        );
      }
      if (neuspesne.length > 0) {
        toast.error(
          `U ${neuspesne.length} kusů se to nepodařilo — zůstaly vybrané, zkuste to znovu.`
        );
      }
    },
    onError: (e) => toast.error(ceskaChyba(e, "Mazání se nepodařilo.")),
  });

  const bulkHide = useMutation({
    mutationFn: () =>
      zapisPoJednom(
        [...selected],
        (id) =>
          sdk.client.fetch(`/admin/products/${id}`, {
            method: "POST",
            body: { status: "draft" },
          }),
        (id) => {
          const row = rows.find((item) => item.id === id);
          return row ? { id, status: row.status } : null;
        }
      ),
    onSuccess: ({ hotove, neuspesne }) =>
      poHromadneAkci(
        neuspesne,
        hotove.length,
        `Skryto ${hotove.length} produktů — v obchodě nejsou, tady zůstávají.`,
        `Skrytí ${hotove.length} kusů`,
        async () => {
          for (const item of hotove) {
            await sdk.client.fetch(`/admin/products/${item.id}`, {
              method: "POST",
              body: { status: item.status },
            });
          }
          await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
          await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
        }
      ),
    onError: (e) => toast.error(ceskaChyba(e, "Skrytí se nepodařilo.")),
  });

  /* Opak skrytí — tatáž cesta (stav produktu), tatáž paměť pro vrácení.
     Lišta uměla jen skrýt, takže vrátit deset kusů do obchodu znamenalo
     deset návštěv „…" (17. 11. 2026). */
  const bulkShow = useMutation({
    mutationFn: () =>
      zapisPoJednom(
        [...selected],
        (id) =>
          sdk.client.fetch(`/admin/products/${id}`, {
            method: "POST",
            body: { status: "published" },
          }),
        (id) => {
          const row = rows.find((item) => item.id === id);
          return row ? { id, status: row.status } : null;
        }
      ),
    onSuccess: ({ hotove, neuspesne }) =>
      poHromadneAkci(
        neuspesne,
        hotove.length,
        `Zobrazeno ${hotove.length} produktů — zákazníci je teď v obchodě uvidí.`,
        `Zobrazení ${hotove.length} kusů`,
        async () => {
          for (const item of hotove) {
            await sdk.client.fetch(`/admin/products/${item.id}`, {
              method: "POST",
              body: { status: item.status },
            });
          }
          await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
          await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
        }
      ),
    onError: (e) => toast.error(ceskaChyba(e, "Zobrazení se nepodařilo.")),
  });

  /* Archivace a mazání z „…" v liště — dialogy řízené odsud, protože
     nabídka se po kliknutí zavře i se svým obsahem. */
  const [bulkArchiveOpen, setBulkArchiveOpen] = useState(false);
  /* Pravý panel Hromadné změny (components/product-bulk-drawer). */
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

  const applyFlags = useMutation({
    mutationFn: async (ids: string[]) => {
      /* Co u kusu platilo před zápisem — jen u klíčů, kterých se změna
         doopravdy týká. Vrácení pak nepřepíše nic, na co se nesáhlo. */
      const pamet: { id: string; body: Record<string, unknown> }[] = [];
      for (const id of ids) {
        const draft = pendingFlags[id];
        if (!draft || Object.keys(draft).length === 0) continue;
        const row = rows.find((item) => item.id === id);
        if (row) {
          const predchozi: Record<string, unknown> = {};
          for (const key of Object.keys(draft)) {
            predchozi[key] =
              key === "packaging_price"
                ? savedPackaging(row)
                : key === "shipping_class"
                  ? row.shipping_class
                  : savedFlag(row, key as FlagKey);
          }
          pamet.push({ id, body: predchozi });
        }
        await sdk.client.fetch(`/admin/workbench/products/${id}/flags`, {
          method: "POST",
          body: draft,
        });
      }
      return pamet;
    },
    onSuccess: async (pamet, ids) => {
      setPendingFlags((prev) => {
        const next = { ...prev };
        for (const id of ids) delete next[id];
        return next;
      });
      setSelected(new Set());
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      toastWithUndo(
        ids.length === 1 ? "Změna uložena." : `Uloženo změn: ${ids.length}.`,
        ids.length === 1 ? "Změna nastavení" : `Nastavení u ${ids.length} kusů`,
        async () => {
          for (const item of pamet) {
            await sdk.client.fetch(`/admin/workbench/products/${item.id}/flags`, {
              method: "POST",
              body: item.body,
            });
          }
          await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
        }
      );
    },
    onError: (e) =>
      toast.error(ceskaChyba(e, "Uložení se nepodařilo.")),
  });
  const pendingCount = Object.keys(pendingFlags).length;

  /* „Vybrat vše" = všechny řádky, které jsou právě vidět (po filtrech). */
  const allSelected = rows.length > 0 && rows.every((row) => selected.has(row.id));
  const someSelected = rows.some((row) => selected.has(row.id));
  const selectAllBox = (
    <SelectCheckbox
      checked={allSelected}
      indeterminate={someSelected}
      label={allSelected ? "Zrušit výběr všech" : "Vybrat všechny zobrazené"}
      onChange={(checked) =>
        setSelected(checked ? new Set(rows.map((row) => row.id)) : new Set())
      }
    />
  );

  const toggleSelected = (productId: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(productId);
    else next.delete(productId);
    setSelected(next);
  };

  /* Mřížka — fotky vedle sebe, 2 sloupce na telefonu. Rychlé akce a rozbalení
     patří řádkům; tady je vizuální kontrola, výběr a cesta na detail. */
  const renderGridCard = (product: WorkbenchProduct) => {
    /* Celá karta vede na detail; fotky mají vlastní ikonu (viz níž) — majitelka
       klikala na kartu a čekala detail, místo toho jí vyskakoval lightbox. */
    const openDetail = () => navigate(`/produkt/${product.id}`);
    return (
      <figure
        key={product.id}
        role="link"
        tabIndex={0}
        title="Otevřít detail produktu"
        onClick={openDetail}
        onKeyDown={(e) => {
          // Jen když je zaměřená samotná karta — ne checkbox/tlačítko uvnitř
          // (jejich keydown sem bublá a mezerník by jinak navigoval).
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openDetail();
          }
        }}
        className="border-ui-border-base hover:border-ui-border-strong focus-visible:shadow-borders-focus group block cursor-pointer overflow-hidden rounded-lg border outline-none transition-colors"
      >
        <div className="relative">
          <div className="bg-ui-bg-subtle block aspect-square w-full">
            {product.thumbnail ? (
              <img
                src={product.thumbnail}
                alt=""
                loading="lazy"
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="text-ui-fg-muted flex h-full w-full items-center justify-center">
                <Text size="xsmall">—</Text>
              </div>
            )}
          </div>
          {/* Výběr pro hromadné akce — nesmí spustit přechod na detail. */}
          <span className="bg-ui-bg-base/80 absolute left-2 top-2 rounded-md">
            <SelectCheckbox
              className="m-0"
              checked={selected.has(product.id)}
              label={`Vybrat ${product.title}`}
              onChange={(checked) => toggleSelected(product.id, checked)}
            />
          </span>
        </div>
        <figcaption className="flex flex-col gap-1 p-2">
          <Text
            size="small"
            weight="plus"
            className="truncate group-hover:underline"
          >
            {product.title}
          </Text>
          <div className="flex items-center justify-between gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <StavBadge product={product} size="2xsmall" />
              <StockLine variants={product.variants} />
            </div>
            {/* Vlastní ovládání — klik nesmí propadnout do přechodu na detail. */}
            <div
              className="flex items-center gap-1"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                title="Zobrazit fotky"
                aria-label="Zobrazit fotky"
                className="text-ui-fg-subtle hover:text-ui-fg-base hover:bg-ui-bg-base-hover flex size-6 items-center justify-center rounded-md transition-colors"
                onClick={() =>
                  setLightbox({ id: product.id, title: product.title })
                }
              >
                <Photo />
              </button>
              <PublishToggle product={product} />
            </div>
          </div>
        </figcaption>
      </figure>
    );
  };

  /* Kompaktní — hustý seznam pro dlouhé záložky a telefon. */
  const renderCompactRow = (product: WorkbenchProduct) => {
    return (
      <div key={product.id} className="flex items-center gap-2 px-6 py-1.5">
        <SelectCheckbox
          checked={selected.has(product.id)}
          label={`Vybrat ${product.title}`}
          onChange={(checked) => toggleSelected(product.id, checked)}
        />
        <Thumb
          src={product.thumbnail}
          title={product.title}
          sizeClassName="size-6"
          onZoom={() => setLightbox({ id: product.id, title: product.title })}
        />
        <Link
          to={`/produkt/${product.id}`}
          className="min-w-0 flex-1 hover:underline"
        >
          <Text size="small" className="truncate">
            {product.title}
          </Text>
        </Link>
        <span className="shrink-0">
          <StockLine variants={product.variants} />
        </span>
        <StavBadge product={product} size="2xsmall" />
      </div>
    );
  };

  const renderRow = (product: WorkbenchProduct) => {
    const priced = product.variants.filter(
      (variant) => variant.price_czk !== null
    );
    const priceMin = priced.length
      ? Math.min(...priced.map((variant) => variant.price_czk!))
      : null;
    const priceMax = priced.length
      ? Math.max(...priced.map((variant) => variant.price_czk!))
      : null;

    const pending = pendingFlags[product.id];
    const isExpanded = expanded === product.id;
    const detailUrl = `/produkt/${product.id}`;
    const isSaving =
      applyFlags.isPending && (applyFlags.variables ?? []).includes(product.id);

    return (
      <Fragment key={product.id}>
        {/*
          Celý řádek je odkaz na produkt: opravdový <a> přes celou plochu
          (components/row-link), takže funguje i prostřední tlačítko a Ctrl+klik.
          Všechno klikací v řádku je `relative z-10`, aby ho překryv nespolkl.
          Klávesnice jde přes název — překryv je mimo tabulátor.
        */}
        <article
          id={`workbench-row-${product.id}`}
          className={`group relative grid gap-x-3 gap-y-2 px-6 py-3 transition-colors hover:bg-ui-bg-base-hover min-[1200px]:min-h-[72px] min-[1200px]:items-center ${isExpanded ? "bg-ui-bg-subtle" : ""} ${ROW_GRID}`}
        >
          <RowLink to={detailUrl} label={`Otevřít produkt ${product.title}`} />

          {/* 1) Produkt: výběr, fotka, název, zařazení */}
          <div className="flex min-w-0 items-center gap-3 pr-12 min-[1200px]:pr-0">
            <SelectCheckbox
              className="relative z-10"
              checked={selected.has(product.id)}
              label={`Vybrat ${product.title}`}
              onChange={(checked) => toggleSelected(product.id, checked)}
            />
            {/* Bez zvětšení: klik na fotku otevře produkt jako zbytek řádku.
                Fotky v plné velikosti jsou v mřížce a v kompaktním seznamu. */}
            <Thumb
              src={product.thumbnail}
              title={product.title}
              sizeClassName="size-10"
            />
            <div className="min-w-0">
              <Link
                to={detailUrl}
                className="relative z-10 block w-fit max-w-full rounded-sm outline-none focus-visible:shadow-borders-focus"
              >
                <Text
                  size="small"
                  weight="plus"
                  className="truncate group-hover:underline"
                >
                  {product.title}
                </Text>
              </Link>
              <div className="flex min-w-0 items-center gap-2">
                <Text size="xsmall" className="text-ui-fg-subtle truncate">
                  {[product.collection, ...product.categories].filter(Boolean).join(" · ") ||
                    "bez zařazení"}
                  {product.kind === "zakazka" && product.production
                    ? ` · záloha min. ${product.production.deposit_floor_percentage} %, ${product.production.production_time_min_days}–${product.production.production_time_max_days} dní`
                    : product.kind === "balicek" && product.bundle
                      ? ` · balíček ${product.bundle.title}`
                      : product.kind === "poskozene"
                        ? " · jednorázový kus"
                        : ""}
                </Text>
                {expert && (
                  <span className="relative z-10 shrink-0">
                    <CopyId value={product.id} />
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 2–5) Stav, cena, prodeje, doprava — na užším displeji pod názvem */}
          <div className="flex flex-wrap items-start gap-x-6 gap-y-2 sm:pl-[84px] min-[1200px]:contents">
            <div className="flex flex-col items-start gap-0.5">
              <StavBadge product={product} />
              <StockLine variants={product.variants} />
            </div>
            <div>
              <Text size="small">
                {priceMin === null
                  ? "—"
                  : priceMin === priceMax
                    ? formatCzk(priceMin)
                    : `${formatCzk(priceMin)} – ${formatCzk(priceMax)}`}
              </Text>
              <Text size="xsmall" className="text-ui-fg-subtle">
                {active === "poskozene"
                  ? "cena se slevou"
                  : `${product.variants.length} ${
                      product.variants.length === 1
                        ? "varianta"
                        : product.variants.length <= 4
                          ? "varianty"
                          : "variant"
                    }`}
              </Text>
            </div>
            <div>
              <Text size="small">{product.sold_30d}× prodáno</Text>
              <Text
                size="xsmall"
                className={product.wishlist_count > 0 ? "text-ui-fg-subtle" : "text-ui-fg-muted"}
              >
                {product.wishlist_count}× v oblíbených
                {product.review_average !== null ? ` · ${product.review_average} ★` : ""}
              </Text>
            </div>
            {/*
              5) Doprava — štítky, klik otevře okénko s ovladači. Okénko
              rozpracovává jako dřív řádek; uloží se v něm, pod řádkem nebo
              „Potvrdit vše" nahoře.
            */}
            {settingsTab ? (
              <div className="min-w-0">
                <ProductShippingCell
                  productTitle={product.title}
                  values={{
                    packaging: effectivePackaging(product),
                    codAllowed: effectiveFlag(product, "cod_allowed"),
                    fragile: effectiveFlag(product, "fragile"),
                    shippingClass: effectiveShippingClass(product),
                  }}
                  dirty={{
                    packaging: pending?.packaging_price !== undefined,
                    codAllowed: pending?.cod_allowed !== undefined,
                    fragile: pending?.fragile !== undefined,
                    shippingClass: pending?.shipping_class !== undefined,
                  }}
                  open={shippingEditorFor === product.id}
                  onOpenChange={(open) => setShippingEditorFor(open ? product.id : null)}
                  onPackaging={(value) => stagePackaging(product, value)}
                  onFlip={(key) => stageFlag(product, key)}
                  onShippingClass={(value) => stageShippingClass(product, value)}
                  hasPending={Boolean(pending)}
                  isSaving={isSaving}
                  onSave={() =>
                    applyFlags.mutate([product.id], {
                      onSuccess: () => setShippingEditorFor(null),
                    })
                  }
                  onDiscard={() => discardRow(product.id)}
                />
              </div>
            ) : (
              <div className="hidden min-[1200px]:block" />
            )}
          </div>

          {/*
            6) Jediná akce vpravo: „…" (úpravy, viditelnost, vzácná
            nastavení). Na užším displeji sedí v pravém horním rohu řádku.
            „…" je nastavení JEDNOHO kusu — při výběru více kusů zmizí
            a slouží lišta dole „Hromadné změny" (19. 11. 2026, vývojář).
          */}
          <div
            aria-hidden={listTab && selected.size > 1 ? true : undefined}
            className={`absolute right-3 top-2 z-10 min-[1200px]:relative min-[1200px]:right-auto min-[1200px]:top-auto min-[1200px]:flex min-[1200px]:justify-end ${listTab && selected.size > 1 ? "invisible" : ""}`}
          >
            <ProductRowMore
              product={product}
              flags={
                settingsTab
                  ? {
                      ...(active === "produkty" || active === "poskozene"
                        ? { clearance: effectiveFlag(product, "clearance") }
                        : {}),
                      no_promo: effectiveFlag(product, "no_promo"),
                    }
                  : {}
              }
              onFlagSaved={(key) => dropPendingKey(product.id, key)}
              onEditShipping={
                settingsTab ? () => setShippingEditorFor(product.id) : undefined
              }
              commission={
                active === "zakazky" ? "terms" : active === "produkty" ? "make" : null
              }
              bundleId={active === "balicky" ? (product.bundle?.id ?? null) : null}
              /* Oblíbené jsou přehled poptávky — tam jen viditelnost,
                 podrobnosti a odkaz do obchodu, žádné zásahy do kusu. */
              showVariants={active !== "oblibene"}
              showShipping={active !== "oblibene"}
              showArchive={active !== "oblibene"}
              showDelete={active !== "oblibene"}
              showVisibility={active !== "archivovane"}
              expanded={isExpanded}
              onToggleExpand={() => setExpanded(isExpanded ? null : product.id)}
              storeUrl={product.store_url}
            />
          </div>

          {/* Rozpracované změny řádku — potvrzení na celou šířku, jen když jsou. */}
          {pending && (
            <div className="bg-ui-bg-subtle relative z-10 col-span-full flex cursor-default flex-wrap items-center justify-end gap-2 rounded-md px-2 py-1 sm:pl-[84px]">
              <Text size="xsmall" className="text-ui-fg-subtle mr-auto">
                Neuložené změny v tomto řádku
              </Text>
              <Button
                size="small"
                isLoading={isSaving}
                onClick={() => applyFlags.mutate([product.id])}
              >
                Potvrdit
              </Button>
              <Button
                size="small"
                variant="transparent"
                disabled={applyFlags.isPending}
                onClick={() => discardRow(product.id)}
              >
                Zrušit
              </Button>
            </div>
          )}
        </article>
        {isExpanded && (
          <ProductExpansion productId={product.id} onClose={() => setExpanded(null)} />
        )}
      </Fragment>
    );
  };

  /* Nahoře jedno hlavní tlačítko: Přidat produkt, nebo Potvrdit vše, když
     něco čeká na uložení — dvě modrá tlačítka vedle sebe by si konkurovala. */
  const canCreate =
    active === "produkty" ||
    active === "zakazky" ||
    active === "balicky" ||
    active === "poskozene";
  const listTab = active !== "statistiky" && active !== "trideni";

  /* Bulk „…": slevové kódy a vzácné kroky s potvrzením. */
  const noPromoState = triStateOf(selectedRows, (row) => effectiveFlag(row, "no_promo"));
  const bulkMoreItems: RowOption[] = [
    ...(active !== "archivovane"
      ? [
          {
            label: "Archivovat…",
            icon: <ArchiveBox />,
            takesFocus: true,
            onSelect: () => setBulkArchiveOpen(true),
          },
        ]
      : []),
    {
      label: "Smazat…",
      icon: <Trash />,
      destructive: true,
      takesFocus: true,
      onSelect: () => setBulkDeleteOpen(true),
    },
  ];
  const anyHidden = selectedRows.some((row) => row.status !== "published");
  const anyVisible = selectedRows.some((row) => row.status === "published");
  const anyVoucher = selectedRows.some((row) => effectiveShippingClass(row) === "poukaz");
  const codState = bulkState("cod_allowed");
  const fragileState = bulkState("fragile");

  return (
    <Container className="divide-y p-0">
      <ProductLightbox product={lightbox} onClose={() => setLightbox(null)} />
      <header className="flex flex-col gap-4 px-6 pb-4 pt-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1">
              <Heading>Produkty — pracovní přehled</Heading>
              <NavodTip tema="produkty.seznam" />
            </div>
            <Text size="small" className="text-ui-fg-subtle mt-1 max-w-2xl">
              Klik na řádek otevře produkt. Balné a dopravu změníte klikem na
              štítky ve sloupci Doprava, ostatní pod „…“.
            </Text>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {/* Vrácení posledního úkonu. Totéž umí Ctrl+Z, ale zkratku nikdo
                nehledá — tlačítko je tu pro ruku na myši. */}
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
            <ViewSwitcher value={view} onChange={changeView} />
            <ExpertToggle />
            {pendingCount > 0 && (
              <>
                <Button
                  size="small"
                  variant="secondary"
                  disabled={applyFlags.isPending}
                  onClick={() => setPendingFlags({})}
                >
                  Zrušit vše
                </Button>
                <Button
                  size="small"
                  isLoading={applyFlags.isPending}
                  onClick={() => applyFlags.mutate(Object.keys(pendingFlags))}
                >
                  Potvrdit vše ({pendingCount})
                </Button>
              </>
            )}
            {/* Každý druh začíná v jednom panelu Nový produkt — tlačítko jen
                nese druh záložky. Oblíbené, Archivované a Statistiky jsou
                přehledy toho, co existuje, tlačítko nemají. */}
            {canCreate && (
              <Button size="small" variant={pendingCount > 0 ? "secondary" : "primary"} asChild>
                <Link
                  to={`/novy-produkt?druh=${
                    { produkty: "produkt", zakazky: "zakazka", balicky: "balicek", poskozene: "poskozeny" }[active]
                  }`}
                >
                  Přidat produkt
                </Link>
              </Button>
            )}
          </div>
        </div>

        {/*
          Záložky jako přepínač v jednom kusu (17. 11. 2026): dřív osm
          samostatných orámovaných tlačítek, která vypadala jako akce a vizuálně
          přebíjela seznam. Na telefonu se dají posunout do strany.
        */}
        <nav aria-label="Druhy produktů" className="-mx-6 overflow-x-auto px-6">
          <div className="bg-ui-bg-subtle inline-flex gap-0.5 rounded-lg p-0.5">
            {tabs.map((tab) => {
              const isActive = tab.key === active;
              const count =
                tab.key === "produkty"
                  ? data?.kinds.bezne
                  : tab.key === "zakazky"
                    ? data?.kinds.zakazka
                    : tab.key === "balicky"
                      ? data?.kinds.balicek
                      : tab.key === "poskozene"
                        ? data?.kinds.poskozene
                        : tab.key === "archivovane"
                          ? data?.archived_count
                          : undefined;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setActive(tab.key)}
                  aria-current={isActive ? "page" : undefined}
                  className={clx(
                    "txt-compact-small flex h-8 shrink-0 items-center gap-x-1.5 whitespace-nowrap rounded-md px-3 outline-none transition-fg focus-visible:shadow-borders-focus",
                    isActive
                      ? "bg-ui-bg-base text-ui-fg-base shadow-elevation-card-rest font-medium"
                      : "text-ui-fg-subtle hover:text-ui-fg-base"
                  )}
                >
                  {tab.label}
                  {typeof count === "number" && count > 0 && (
                    <span className="text-ui-fg-muted txt-compact-xsmall">{count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>
      </header>

      {active === "statistiky" ? (
        <StatsView />
      ) : active === "trideni" ? (
        /* Guided pass over the imported catalogue — one piece at a time,
           pre-filled from what the old shop knew. */
        <ProductSortingGuide />
      ) : (
        <>
          <ProductFilterToolbar
            products={tabRows}
            search={searchInput}
            onSearch={setSearchInput}
            filters={filters}
            onChange={(next) =>
              zapisAdresu({
                ...(next.catalog
                  ? { kolekce: next.catalog.collection, kategorie: next.catalog.category }
                  : {}),
                ...("stav" in next ? { stav: next.stav ?? null } : {}),
                ...("doprava" in next ? { doprava: next.doprava ?? null } : {}),
              })
            }
            onClearAll={() => {
              setSearchInput("");
              zapisAdresu({
                hledat: null,
                kolekce: null,
                kategorie: null,
                stav: null,
                doprava: null,
              });
            }}
            shownCount={rows.length}
            showStav={stavShown}
            showDoprava={settingsTab}
            selectAll={
              rows.length > 0 ? (
                /* V tabulce je „vybrat vše" v hlavičce; jinde (mřížka,
                   kompaktní, úzký displej) tady. */
                <span className={view === "radky" ? "min-[1200px]:hidden" : undefined}>
                  {selectAllBox}
                </span>
              ) : null
            }
          />
          {isLoading && (
            <div className="flex flex-col gap-y-3 px-6 py-5">
              <Skeleton className="h-14 rounded-lg" />
              <Skeleton className="h-14 rounded-lg" />
            </div>
          )}

          {isError && (
            <EmptyState
              title="Produkty se nepodařilo načíst"
              description="Zkuste stránku obnovit."
            />
          )}

          {!isLoading && !isError && rows.length === 0 && (
            <EmptyState
              title={
                tabRows.length > 0
                  ? "Filtrům nic neodpovídá"
                  : active === "zakazky"
                    ? "Žádné zakázkové produkty"
                    : active === "balicky"
                      ? "Žádné balíčky"
                      : active === "poskozene"
                        ? "Žádné poškozené kusy"
                        : active === "oblibene"
                          ? "Zákazníci si zatím nic neuložili"
                          : active === "archivovane"
                            ? "Archiv je prázdný"
                            : "Nic nenalezeno"
              }
              description={
                tabRows.length > 0
                  ? "Zkuste jiný filtr, nebo filtry zrušte odkazem nahoře."
                  : active === "poskozene"
                    ? "Poškozený kus založíte tlačítkem Přidat produkt nahoře, nebo existující označíte v záložce Produkty pod „…“."
                    : active === "balicky"
                      ? "Balíček sestavíte tlačítkem Přidat produkt nahoře."
                      : active === "zakazky"
                        ? "Zakázku založíte tlačítkem Přidat produkt nahoře, nebo existující produkt nastavíte v záložce Produkty pod „…“ → Nastavit jako zakázku."
                        : active === "archivovane"
                          ? "Archivované kusy zmizí z obchodu i ze seznamů, ale zůstanou v historii objednávek."
                          : "Zkuste jiné hledání."
              }
            />
          )}

          {!isLoading && !isError && rows.length > 0 && (
            view === "mrizka" ? (
              <div className={gridClassName}>{rows.map(renderGridCard)}</div>
            ) : (
              <div className="divide-y">
                {view !== "kompakt" && (
                  <RowHeader settings={settingsTab} selectAll={selectAllBox} />
                )}
                {rows.map(view === "kompakt" ? renderCompactRow : renderRow)}
              </div>
            )
          )}

          {data?.truncated && (
            <div className="px-6 py-3">
              <Text size="xsmall" className="text-ui-fg-muted">
                Zobrazeno {data.products.length} z {data.count} — zbytek se sem
                nevešel. Zkuste hledání.
              </Text>
            </div>
          )}
        </>
      )}

      {/*
        Lišta vybraných kusů (spec §2). Je až tady, protože se drží u dolní
        hrany okna — `sticky bottom` funguje jen tehdy, když je prvek na konci
        obsahu, který roluje.

        Hromadně jde totéž co v okénku Doprava u řádku (balné, dobírka,
        křehké, velikost zásilky) — rozpracuje se a uloží jedním Potvrdit
        s „Vrátit zpět". Zobrazit / skrýt zapisuje hned a vrací se z hlášky.
        Vzácné kroky (slevové kódy, archiv, mazání) jsou pod „…".
      */}
      {/*
        Výběr (19. 11. 2026, vývojář): od 2 vybraných jen úzký řádek s tlačítkem
        „Hromadné změny" — panel zprava (components/product-bulk-drawer) se
        otevře až na klik, takže nepřekryje názvy ani zaškrtávátka. Archivace
        a mazání zůstávají pod „…".
      */}
      {listTab && selected.size > 1 && (
        <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
          <Button size="small" onClick={() => setBulkOpen(true)}>
            Hromadné změny
          </Button>
          <NavodTip tema="produkty.hromadne" />
          {/* Rychlé a vratné rovnou z lišty (19. 11. 2026) — vrácení nabídne hláška. */}
          {anyHidden && (
            <Button size="small" variant="secondary" isLoading={bulkShow.isPending} onClick={() => bulkShow.mutate()}>
              Zobrazit v obchodě
            </Button>
          )}
          {anyVisible && (
            <Button size="small" variant="secondary" isLoading={bulkHide.isPending} onClick={() => bulkHide.mutate()}>
              Skrýt z obchodu
            </Button>
          )}
          <RowOptionsMenu label="Další hromadné akce" items={bulkMoreItems} />
        </BulkBar>
      )}
      <ProductBulkDrawer
        products={selectedRows.map((row) => ({
          id: row.id,
          title: row.title,
          status: row.status,
          cod_allowed: row.cod_allowed,
          fragile: row.fragile,
          packaging_price: row.packaging_price ?? null,
          clearance: row.clearance,
          no_promo: row.no_promo,
          frost_resistant: Boolean(row.frost_resistant),
          shipping_class: row.shipping_class,
          collection_id: row.collection_id ?? null,
          category_refs: row.category_refs ?? [],
        }))}
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        onSaved={() => setSelected(new Set())}
      />

      {/* Archivace sáhne na celý výběr a kus pak zmizí ze všech seznamů —
          na to se ptáme jmény (§12). */}
      <ConfirmDialog
        open={bulkArchiveOpen}
        onOpenChange={setBulkArchiveOpen}
        title={
          selected.size === 1
            ? "Archivovat tenhle kus?"
            : `Archivovat ${selected.size < 5 ? `tyhle ${selected.size} kusy` : `těchhle ${selected.size} kusů`}?`
        }
        description="Z obchodu i ze seznamů zmizí; historie objednávek zůstává. Najdete je v záložce Archivované."
        items={selectedRows.map((row) => row.title)}
        consequence="Vrátit zpět to půjde deset minut (Ctrl+Z), potom už jen ručně v Archivovaných."
        confirmLabel={
          selected.size === 1 ? "Archivovat kus" : `Archivovat ${selected.size} kusů`
        }
        isPending={bulkArchive.isPending}
        onConfirm={() => bulkArchive.mutate()}
      />
      {/* Mazání vedle archivace: v Archivovaných je to jediná cesta, jak se
          zkušebních kusů opravdu zbavit (9. 11. 2026). */}
      <ConfirmDialog
        open={bulkDeleteOpen}
        onOpenChange={setBulkDeleteOpen}
        title={
          selected.size === 1
            ? "Smazat tenhle kus?"
            : `Smazat ${selected.size < 5 ? `tyhle ${selected.size} kusy` : `těchhle ${selected.size} kusů`}?`
        }
        description="Zmizí z obchodu i ze všech seznamů včetně archivu. Když je chcete jen stáhnout z obchodu a nechat si je, použijte Archivovat."
        items={selectedRows.map((row) => row.title)}
        consequence="Smazané kusy se nevrátí ani přes Ctrl+Z. Objednávky, ve kterých už jsou, si svůj záznam nechají — faktury zůstanou celé."
        confirmLabel={selected.size === 1 ? "Smazat kus" : `Smazat ${selected.size} kusů`}
        isPending={bulkDelete.isPending}
        onConfirm={() => bulkDelete.mutate()}
      />
    </Container>
  );
};

const queryClient = adminQueryClient;

const ProductsWorkbenchPage = () => (
  <QueryClientProvider client={queryClient}>
    <ProductsInner />
  </QueryClientProvider>
);

export const config = defineRouteConfig({
  label: "Produkty",
  icon: TagSolid,
  rank: 20,
});

export default ProductsWorkbenchPage;
