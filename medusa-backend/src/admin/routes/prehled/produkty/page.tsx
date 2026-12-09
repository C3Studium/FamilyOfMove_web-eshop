import {
  Badge,
  Button,
  Container,
  Heading,
  Input,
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
import { Link, useSearchParams } from "react-router-dom";
import { ConfirmDialog } from "../../../components/confirm-dialog";
import { EmptyState } from "../../../components/empty-state";
import { SubTabs, WorkTabs } from "../../../components/work-tabs";
import { VisibilityEye } from "../../../components/visibility-eye";
import { sdk } from "../../../lib/sdk";
import { ViewSwitcher, gridClassName, useViewMode } from "../../../lib/view-mode";
import {
  CatalogFilterBar,
  EMPTY_CATALOG_FILTER,
  applyCatalogFilter,
  type CatalogFilter,
} from "../../../components/catalog-filter";
import { adminQueryClient } from "../../../lib/query-client"
import { ceskaChyba } from "../../../lib/ceska-chyba";
import { useScrollMemory } from "../../../lib/scroll-memory"
import { useUrlState } from "../../../lib/url-state"

/**
 * Produkty — the catalogue, sorted the way she thinks about it.
 *
 * ## What this is and is not
 *
 * It is a **list**: search, the four kinds she actually distinguishes, and the
 * two facts that are otherwise two clicks deep — which collection and which
 * categories a product sits in. Those are what she checks when something is not
 * selling.
 *
 * It is **not a second product editor**. Editing opens the native one, which
 * handles variants, options, prices and media properly; a worse copy of it
 * would be weeks of work that makes the admin less capable, not more. Creating
 * goes through the launcher, which sets the defaults per kind.
 *
 * Deleting lives here because it is a list operation — you delete the thing you
 * just found, and making her open a product to remove it is a step for nothing.
 */

type ProductRow = {
  id: string;
  title: string;
  handle: string;
  status: string;
  stock_state?: "ok" | "low" | "out" | null;
  thumbnail: string | null;
  kind: string;
  collection: string | null;
  categories: string[];
  variant_count: number;
};

type ProductsResponse = {
  products: ProductRow[];
  count: number;
  counts: Record<string, number>;
};

/**
 * The first four filter the catalogue; the last two are management screens that
 * used to be their own sidebar entries. They sit here because they answer
 * questions about the same thing — what am I selling, and how is it arranged —
 * and a separate sidebar item for each made them look like separate jobs.
 *
 * „Na zakázku" is the *product setting*, not the commissions queue. That lives
 * on the Zakázky tab, and the two are deliberately named differently.
 */
const tabs = [
  { key: "standard", label: "Produkty", empty: "Zatím žádné produkty" },
  { key: "made-to-order", label: "Na zakázku", empty: "Žádný produkt na zakázku" },
  { key: "bundle", label: "Balíčky", empty: "Žádné balíčky" },
  { key: "clearance", label: "Poškozené", empty: "Žádné poškozené kusy" },
];

/** Reached from the sub-bar but rendered as their own screens. */
const managedTabs = [
  { key: "balicky", label: "Spravovat balíčky", to: "/bundled-products" },
  { key: "kolekce", label: "Údaje kolekcí pro web", to: "/merchant-catalog" },
  { key: "profily", label: "Nastavení zakázkové výroby", to: "/zakazkova-vyroba" },
];

const emptyWhy: Record<string, string> = {
  standard: "Nový produkt založíte tlačítkem vpravo nahoře.",
  "made-to-order":
    "Zakázku založíte tlačítkem Nový produkt, nebo tak označíte existující produkt v Nastavení zakázkové výroby.",
  bundle:
    "Balíček spojí více produktů do jedné nabídky — založíte ho tlačítkem Nový produkt.",
  clearance:
    "Poškozený kus založíte tlačítkem Nový produkt, nebo ho označíte v seznamu produktů pod „…“ (Poškozený kus).",
};

const DeleteProduct = ({ product }: { product: ProductRow }) => {
  const queryClient = useQueryClient();

  const remove = useMutation({
    mutationFn: () => sdk.admin.product.delete(product.id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["catalog-products"] });
      toast.success(`„${product.title}" byl smazán`);
    },
    onError: (error) =>
      toast.error(
        ceskaChyba(error, "Produkt se nepodařilo smazat")
      ),
  });

  return (
    <ConfirmDialog
      trigger={
        <Button size="small" variant="transparent">
          Smazat
        </Button>
      }
      title={`Smazat „${product.title}"?`}
      description="Produkt zmizí z e-shopu i z administrace. Objednávek, ve kterých už je, se to nedotkne."
      consequence="Vrátit to nejde — pokud ho chcete jen dočasně skrýt, přepněte ho v editaci na koncept."
      confirmLabel="Smazat"
      isPending={remove.isPending}
      onConfirm={() => remove.mutate()}
    />
  );
};

const ProduktyInner = () => {
  /* Návrat z detailu vrátí i tam, kde ve výpisu byla — ne nahoru
     (8. 11. 2026, viz lib/scroll-memory). */
  useScrollMemory("prehled-produkty");
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /* Tři styly seznamu — sdílený přepínač, volba se pamatuje per stránka. */
  const [view, changeView] = useViewMode("shop-view-prehled-produkty");
  /* Sekundární filtr podle zařazení — kolekce a kategorie z načtených řádků. */
  const [catalog, setCatalog] = useState<CatalogFilter>(EMPTY_CATALOG_FILTER);
  const bulkArchive = useMutation({
    mutationFn: async () => {
      for (const id of selected) {
        await sdk.client.fetch(`/admin/workbench/products/${id}/flags`, {
          method: "POST", body: { archived: true },
        });
      }
    },
    onSuccess: async () => {
      const count = selected.size; setSelected(new Set());
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
      toast.success(`Archivováno ${count} — z obchodu pryč, historie zůstává.`);
    },
    onError: (e) => toast.error(ceskaChyba(e, "Archivace se nepodařila.")),
  });
  const bulkHide = useMutation({
    mutationFn: async () => {
      for (const id of selected) {
        await sdk.client.fetch(`/admin/products/${id}`, {
          method: "POST", body: { status: "draft" },
        });
      }
    },
    onSuccess: async () => {
      const count = selected.size; setSelected(new Set());
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
      toast.success(`Skryto ${count} produktů — v obchodě nejsou, tady zůstávají.`);
    },
    onError: (e) => toast.error(ceskaChyba(e, "Skrytí se nepodařilo.")),
  });
  const [searchParams, setSearchParams] = useSearchParams();
  const activeKey = searchParams.get("druh") ?? tabs[0].key;
  const active = tabs.find((tab) => tab.key === activeKey) ?? tabs[0];
  /* `?q=` se dřív z adresy opsalo jen při prvním vykreslení, takže napsané
     hledání návrat z produktu zahodil. Teď je adresa jediný zdroj pravdy. */
  const [search, setSearch] = useUrlState<string>("q", "");

  const { data, isLoading, isError } = useQuery<ProductsResponse>({
    queryKey: ["catalog-products", active.key, search],
    queryFn: () =>
      sdk.client.fetch("/admin/operations/products", {
        query: { kind: active.key, q: search, limit: 5000 },
      }),
  });

  const allProducts = data?.products ?? [];
  const products = applyCatalogFilter(allProducts, catalog);

  return (
    <Container className="divide-y p-0">
      <WorkTabs active="produkty" />
      {selected.size > 0 && (
        <div className="bg-ui-bg-subtle flex flex-wrap items-center gap-2 px-6 py-3">
          <Text size="small" weight="plus">Vybráno: {selected.size}</Text>
          <Button size="small" variant="secondary" isLoading={bulkArchive.isPending}
            onClick={() => bulkArchive.mutate()}>Archivovat</Button>
          <Button size="small" variant="secondary" isLoading={bulkHide.isPending}
            onClick={() => bulkHide.mutate()}>Skrýt z obchodu</Button>
          <Button size="small" variant="transparent"
            onClick={() => setSelected(new Set())}>Zrušit výběr</Button>
        </div>
      )}

      <header className="flex flex-wrap items-start justify-between gap-3 px-6 pb-2 pt-6">
        <div className="min-w-0">
          <Heading>Produkty</Heading>
          <Text size="small" className="text-ui-fg-subtle mt-2 max-w-2xl">
            Co máte v nabídce, kde to zákazník najde a jestli je to zveřejněné.
            Úpravy se otevřou v editoru produktu.
          </Text>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <ViewSwitcher value={view} onChange={changeView} />
          <Button size="small" variant="secondary" asChild>
            <Link to="/novy-produkt">Nový produkt</Link>
          </Button>
        </div>
      </header>

      <SubTabs
        active={active.key}
        onSelect={(key) => {
          const next = new URLSearchParams(searchParams);
          if (key === tabs[0].key) {
            next.delete("druh");
          } else {
            next.set("druh", key);
          }
          setSearchParams(next, { replace: true });
        }}
        tabs={tabs.map((tab) => ({
          key: tab.key,
          label: tab.label,
          count: data?.counts?.[tab.key],
        }))}
      />

      <div className="flex flex-wrap items-center gap-2 px-6 pb-2">
        {managedTabs.map((tab) => (
          <Button key={tab.key} size="small" variant="transparent" asChild>
            <Link to={tab.to}>{tab.label}</Link>
          </Button>
        ))}
      </div>

      <div className="px-6 pb-4">
        <Input
          type="search"
          placeholder="Hledat podle názvu nebo kódu…"
          aria-label="Hledat produkt"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="max-w-sm"
        />
      </div>

      <CatalogFilterBar
        products={allProducts}
        value={catalog}
        onChange={setCatalog}
      />

      {isLoading && (
        <div className="flex flex-col gap-y-3 px-6 py-5">
          <Skeleton className="h-12 rounded-lg" />
          <Skeleton className="h-12 rounded-lg" />
        </div>
      )}

      {isError && (
        <EmptyState
          title="Produkty se nepodařilo načíst"
          description="Zkuste stránku obnovit."
        />
      )}

      {!isLoading && !isError && products.length === 0 && (
        <EmptyState
          title={search ? "Nic nenalezeno" : active.empty}
          description={
            search
              ? "Zkuste jiný název nebo kód."
              : emptyWhy[active.key] ?? ""
          }
        />
      )}

      {/* Mřížka — fotky vedle sebe, 2 sloupce na telefonu. */}
      {!isLoading && !isError && products.length > 0 && view === "mrizka" && (
        <div className={gridClassName}>
          {products.map((product) => (
            <figure
              key={product.id}
              className="border-ui-border-base overflow-hidden rounded-lg border"
            >
              <Link to={`/produkt/${product.id}`} className="block">
                {product.thumbnail ? (
                  <img
                    src={product.thumbnail}
                    alt=""
                    loading="lazy"
                    className="bg-ui-bg-subtle aspect-square w-full object-cover"
                  />
                ) : (
                  <div className="bg-ui-bg-subtle text-ui-fg-muted flex aspect-square w-full items-center justify-center">
                    <Text size="xsmall">—</Text>
                  </div>
                )}
              </Link>
              <figcaption className="flex flex-col gap-1 p-2">
                <Link
                  to={`/produkt/${product.id}`}
                  className="block hover:underline"
                >
                  <Text size="small" weight="plus" className="truncate">
                    {product.title}
                  </Text>
                </Link>
                <div className="flex items-center justify-between gap-1">
                  <div className="flex flex-wrap gap-1">
                    {product.status !== "published" && (
                      <Badge size="2xsmall" color="grey">Koncept</Badge>
                    )}
                    {product.stock_state === "low" && (
                      <Badge size="2xsmall" color="orange">Dochází</Badge>
                    )}
                    {product.stock_state === "out" && (
                      <Badge size="2xsmall" color="red">Vyprodáno</Badge>
                    )}
                  </div>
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
                    onDone={async () => {
                      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
                      await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
                    }}
                  />
                </div>
              </figcaption>
            </figure>
          ))}
        </div>
      )}

      {/* Kompaktní — hustý seznam pro telefon a rychlou kontrolu. */}
      {!isLoading && !isError && products.length > 0 && view === "kompakt" && (
        <div className="divide-y">
          {products.map((product) => (
            <div key={product.id} className="flex items-center gap-2 px-6 py-1.5">
              {product.thumbnail ? (
                <img
                  src={product.thumbnail}
                  alt=""
                  loading="lazy"
                  className="h-6 w-6 shrink-0 rounded object-cover"
                />
              ) : (
                <div className="bg-ui-bg-subtle h-6 w-6 shrink-0 rounded" />
              )}
              <Link
                to={`/produkt/${product.id}`}
                className="min-w-0 flex-1 hover:underline"
              >
                <Text size="small" className="truncate">
                  {product.title}
                </Text>
              </Link>
              {product.status !== "published" && (
                <Badge size="2xsmall" color="grey">Koncept</Badge>
              )}
              {product.stock_state === "low" && (
                <Badge size="2xsmall" color="orange">Dochází</Badge>
              )}
              {product.stock_state === "out" && (
                <Badge size="2xsmall" color="red">Vyprodáno</Badge>
              )}
            </div>
          ))}
        </div>
      )}

      {!isLoading && !isError && products.length > 0 && view === "radky" && (
        <div className="divide-y">
          {products.map((product) => (
            <article
              key={product.id}
              className="grid gap-3 px-6 py-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_120px_auto] lg:items-center"
            >
              <div className="flex min-w-0 items-center gap-3">
                {product.thumbnail ? (
                  <img
                    src={product.thumbnail}
                    alt=""
                    className="h-10 w-10 shrink-0 rounded-md object-cover"
                  />
                ) : (
                  <div className="bg-ui-bg-subtle h-10 w-10 shrink-0 rounded-md" />
                )}
                <div className="min-w-0">
                  <Link
                    to={`/produkt/${product.id}`}
                    className="block w-fit max-w-full hover:underline"
                    title="Otevřít detail produktu"
                  >
                    <Text size="small" weight="plus" className="truncate">
                      {product.title}
                    </Text>
                  </Link>
                  <Text size="xsmall" className="text-ui-fg-muted">
                    {product.variant_count === 1
                      ? "1 provedení"
                      : `${product.variant_count} provedení`}
                  </Text>
                </div>
              </div>

              <div className="min-w-0">
                <Text size="small" className="text-ui-fg-subtle truncate">
                  {product.collection ?? "Bez kolekce"}
                </Text>
                <Text size="xsmall" className="text-ui-fg-muted truncate">
                  {product.categories.length
                    ? product.categories.join(", ")
                    : "Bez kategorie"}
                </Text>
              </div>

              <div className="flex flex-wrap gap-1">
                <Badge
                  size="2xsmall"
                  color={product.status === "published" ? "green" : "grey"}
                >
                  {product.status === "published" ? "Zveřejněno" : "Koncept"}
                </Badge>
                {product.stock_state === "ok" && (
                  <Badge size="2xsmall" color="green">Skladem</Badge>
                )}
                {product.stock_state === "low" && (
                  <Badge size="2xsmall" color="orange">Dochází</Badge>
                )}
                {product.stock_state === "out" && (
                  <Badge size="2xsmall" color="red">Vyprodáno</Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 lg:justify-end">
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
                  onDone={async () => {
                    await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
                    await queryClient.invalidateQueries({ queryKey: ["operations-products"] });
                  }}
                />
                <Button size="small" variant="secondary" asChild>
                  <Link to={`/produkt/${product.id}`}>Upravit</Link>
                </Button>
                <DeleteProduct product={product} />
              </div>
            </article>
          ))}
        </div>
      )}

    </Container>
  );
};

const queryClient = adminQueryClient;

const ProduktyPage = () => (
  <QueryClientProvider client={queryClient}>
    <ProduktyInner />
  </QueryClientProvider>
);

export default ProduktyPage;
