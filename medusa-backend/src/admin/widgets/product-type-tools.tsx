import { defineWidgetConfig } from "@medusajs/admin-sdk";
import { Badge, Button, Container, Text, toast } from "@medusajs/ui";
import {
  QueryClientProvider, useMutation, useQuery, useQueryClient,
} from "@tanstack/react-query";
import { ProductionProfileEditor } from "../components/production-profile-editor";
import { sdk } from "../lib/sdk";
import { adminQueryClient } from "../lib/query-client"
import { ceskaChyba } from "../lib/ceska-chyba";

/**
 * Typ produktu — right where she creates it (vývojář: the zakázka % and the
 * poškozené sale belong AT product creation, not three pages away).
 *
 * Medusa's create-modal has no injection zones, but its flow lands on this
 * detail page before anything is published — so this widget IS the creation
 * step for the two special types: set the commission terms (minimum deposit
 * = the checkout slider's floor) or mark the piece as damaged clearance,
 * whose price IS the one-off sale and which retires itself when sold out.
 */
const Inner = ({ productId }: { productId: string }) => {
  const queryClient = useQueryClient();

  const { data: profileData } = useQuery<{ product: any }>({
    queryKey: ["production-profile", productId],
    queryFn: () => sdk.client.fetch(`/admin/made-to-order/products/${productId}`),
    refetchOnWindowFocus: true,
  });
  const { data: productData } = useQuery<{ product: any }>({
    queryKey: ["product-type-tools", productId],
    queryFn: () => sdk.client.fetch(`/admin/products/${productId}?fields=id,title,status,metadata`),
    refetchOnWindowFocus: true,
  });

  const profile = profileData?.product?.profile;
  const product = productData?.product;
  const clearance = Boolean((product?.metadata as any)?.clearance);
  const priceOnRequest = (product?.metadata as any)?.price_on_request === true;
  const meta = (product?.metadata ?? {}) as Record<string, unknown>;
  // Poukaz s vlastní částkou (lib/voucher.ts) je poukaz taky — jen se nedá vypnout tady.
  const customAmountVoucher = meta.voucher_custom_amount === true || meta.voucher_custom_amount === "true";
  const giftVoucher = meta.gift_voucher === true || customAmountVoucher;

  const toggleGiftVoucher = useMutation({
    mutationFn: () =>
      sdk.client.fetch(`/admin/workbench/products/${productId}/flags`, {
        method: "POST",
        // Na koupi poukazu slevový kód neplatí (OP čl. XI) — zapnout poukaz = vyloučit ze slev.
        body: giftVoucher ? { gift_voucher: false } : { gift_voucher: true, no_promo: true },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["product-type-tools", productId] });
      await queryClient.invalidateQueries({ queryKey: ["workbench-product", productId] });
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      toast.success(
        giftVoucher
          ? "Už to není dárkový poukaz — prodává se jako běžné zboží."
          : "Dárkový poukaz — za každý zaplacený kus vznikne poukaz s kódem na stránce Poukazy."
      );
    },
    onError: (error) =>
      toast.error(ceskaChyba(error, "Změna se nepodařila.")),
  });

  const togglePublish = useMutation({
    mutationFn: () =>
      sdk.client.fetch(`/admin/products/${productId}`, {
        method: "POST",
        body: {
          status: product?.status === "published" ? "draft" : "published",
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["product-type-tools", productId] });
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      toast.success(
        product?.status === "published"
          ? "Skryto z obchodu — zákazníci produkt neuvidí."
          : "Zveřejněno — produkt je v obchodě."
      );
    },
    onError: (error) =>
      toast.error(ceskaChyba(error, "Změna se nepodařila.")),
  });

  const toggleClearance = useMutation({
    mutationFn: () =>
      // Through the workbench flags route, which merges. The native product
      // endpoint replaces metadata wholesale and would strip křehké, dobírka and
      // the packaging price off this piece.
      sdk.client.fetch(`/admin/workbench/products/${productId}/flags`, {
        method: "POST",
        body: { clearance: !clearance },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["product-type-tools", productId] });
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      toast.success(
        clearance
          ? "Vyřazeno z výprodeje poškozených."
          : "Označeno jako poškozené — cena produktu je teď jeho jednorázová sleva."
      );
    },
    onError: (error) =>
      toast.error(ceskaChyba(error, "Změna se nepodařila.")),
  });

  const togglePriceOnRequest = useMutation({
    mutationFn: () =>
      sdk.client.fetch(`/admin/workbench/products/${productId}/flags`, {
        method: "POST",
        body: { price_on_request: !priceOnRequest },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["product-type-tools", productId] });
      await queryClient.invalidateQueries({ queryKey: ["workbench-product", productId] });
      await queryClient.invalidateQueries({ queryKey: ["workbench-products"] });
      toast.success(
        priceOnRequest
          ? "Cena po domluvě vypnuta — produkt se zase prodává za cenu u variant."
          : "Cena po domluvě — kus je teď zakázka, zákazník ho objedná za 0 Kč a cenu mu pošlete z objednávky."
      );
    },
    onError: (error) =>
      toast.error(ceskaChyba(error, "Změna se nepodařila.")),
  });

  return (
    <Container className="flex flex-col gap-y-3 p-4">
      <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
        Typ produktu
      </Text>

      <div className="flex items-center justify-between gap-2">
        <div>
          <Text size="small" weight="plus">V obchodě</Text>
          <Text size="xsmall" className="text-ui-fg-subtle">
            {product?.status === "published"
              ? "Zákazníci produkt vidí a mohou koupit."
              : "Skrytý — v obchodě není."}
          </Text>
        </div>
        <Button
          size="small"
          variant="secondary"
          isLoading={togglePublish.isPending}
          onClick={() => togglePublish.mutate()}
        >
          {product?.status === "published" ? "Skrýt z obchodu" : "Zveřejnit"}
        </Button>
      </div>

      <div className="flex items-center justify-between gap-2">
        <div>
          <Text size="small" weight="plus">
            Zakázková výroba{" "}
            {profile?.enabled && (
              <Badge size="2xsmall" color="orange" className="ml-1">
                min. záloha {profile.default_deposit_percentage} %
              </Badge>
            )}
          </Text>
          <Text size="xsmall" className="text-ui-fg-subtle">
            {profile?.enabled
              ? `Výroba ${profile.production_time_min_days}–${profile.production_time_max_days} dní.`
              : "Vyrábí se až na objednávku; zákazník platí zálohu podle vašeho minima."}
          </Text>
        </div>
        <ProductionProfileEditor
          productId={productId}
          productTitle={product?.title ?? "produkt"}
          trigger={
            <Button size="small" variant="secondary">
              {profile?.enabled ? "Upravit" : "Nastavit"}
            </Button>
          }
        />
      </div>

      <div className="flex items-center justify-between gap-2">
        <div>
          <Text size="small" weight="plus">
            Poškozený kus{" "}
            {clearance && (
              <Badge size="2xsmall" color="red" className="ml-1">výprodej</Badge>
            )}
          </Text>
          <Text size="xsmall" className="text-ui-fg-subtle">
            {clearance
              ? "Cena níže JE jednorázová sleva. Po vyprodání se sám skryje a z akcí vyřadí."
              : "Jednorázový kus se slevou — cenu nastavte přímo u variant níže."}
          </Text>
        </div>
        <Button
          size="small"
          variant="secondary"
          isLoading={toggleClearance.isPending}
          onClick={() => toggleClearance.mutate()}
        >
          {clearance ? "Ukončit výprodej" : "Označit"}
        </Button>
      </div>

      {/* Dárkový poukaz (lib/gift-voucher-orders.ts): zaplacený kus = poukaz s kódem,
          kód = slevový kód v košíku (lib/gift-voucher-promotion.ts). */}
      <div className="flex items-center justify-between gap-2">
        <div>
          <Text size="small" weight="plus">
            Dárkový poukaz{" "}
            {giftVoucher && (
              <Badge size="2xsmall" color="green" className="ml-1">poukaz</Badge>
            )}
          </Text>
          <Text size="xsmall" className="text-ui-fg-subtle">
            {giftVoucher
              ? "Za každý zaplacený kus vznikne poukaz s 8místným kódem (stránka Poukazy). Hodnota = cena varianty."
              : "Prodávat jako dárkový poukaz — varianty např. 500 / 1000 / 1500 Kč."}
          </Text>
        </div>
        <Button
          size="small"
          variant="secondary"
          isLoading={toggleGiftVoucher.isPending}
          disabled={customAmountVoucher}
          onClick={() => toggleGiftVoucher.mutate()}
        >
          {giftVoucher ? "Vypnout" : "Zapnout"}
        </Button>
      </div>

      {/* „Cena po domluvě" (lib/price-on-request.ts): kus je zakázka, do košíku
          jde za 0 Kč a domluvenou cenu majitelka pošle z objednávky. */}
      <div className="flex items-center justify-between gap-2">
        <div>
          <Text size="small" weight="plus">
            Cena po domluvě{" "}
            {priceOnRequest && (
              <Badge size="2xsmall" color="orange" className="ml-1">zapnuto</Badge>
            )}
          </Text>
          <Text size="xsmall" className="text-ui-fg-subtle">
            {priceOnRequest
              ? "Zákazník objedná za 0 Kč, cenu mu po domluvě pošlete z objednávky; cena u variant se nepoužije."
              : "Cena se domlouvá až po objednávce — kus se tím stane zakázkou."}
          </Text>
        </div>
        <Button
          size="small"
          variant="secondary"
          isLoading={togglePriceOnRequest.isPending}
          onClick={() => togglePriceOnRequest.mutate()}
        >
          {priceOnRequest ? "Vypnout" : "Zapnout"}
        </Button>
      </div>
    </Container>
  );
};

const queryClient = adminQueryClient;
const Widget = ({ data }: { data: { id: string } }) => (
  <QueryClientProvider client={queryClient}>
    <Inner productId={data.id} />
  </QueryClientProvider>
);
export const config = defineWidgetConfig({ zone: "product.details.side.after" });
export default Widget;
