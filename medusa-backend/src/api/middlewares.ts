import {
  defineMiddlewares,
  validateAndTransformBody,
  validateAndTransformQuery,
  authenticate,
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";
import { PostCustomPriceSchema } from "./store/variants/[id]/price/route";
import { PostStoreReviewSchema } from "./store/reviews/route";
import { PostStoreRestockSubscriptionSchema } from "./store/restock-subscriptions/route";
import { PostWorkbenchBatchStageSchema } from "./admin/workbench/orders/batch-stage/route";
import { GetStoreReviewsSchema } from "./store/products/[id]/reviews/route";
import { GetStoreCustomerReviewsSchema } from "./store/customers/me/reviews/route";
import { GetAdminReviewsSchema } from "./admin/reviews/route";
import { PostAdminUpdateReviewsStatusSchema } from "./admin/reviews/status/route";
import { PostAddCustomLineItemSchema } from "./store/carts/[id]/line-items-custom/route";
import { PostGiftVoucherLineSchema } from "./store/carts/[id]/line-items/[line_id]/gift-voucher/route";
import { PostCommissionBriefSchema } from "./store/carts/[id]/line-items/[line_id]/brief/route";
import { PostVoucherLimitsSchema } from "./admin/gift-vouchers/limits/route";
import { PostBundledProductsSchema } from "./admin/bundled-products/route";
import { PostDamagedProductSchema } from "./admin/damaged-products/route";
import { PatchBundledProductsSchema } from "./admin/bundled-products/[id]/route";
import { PostCartsBundledLineItemsSchema } from "./store/carts/[id]/line-item-bundles/route";
import {
  GetMerchantCollectionsSchema,
  PostMerchantCollectionSchema,
} from "./admin/merchant-catalog/collections/route";
import { PatchMerchantCollectionSchema } from "./admin/merchant-catalog/collections/[id]/route";
import { GetMerchantCategoriesSchema } from "./admin/merchant-catalog/categories/route";
import {
  GetSeasonalSelectionsSchema,
  PostSeasonalSelectionSchema,
} from "./admin/merchant-catalog/seasonal-selections/route";
import { PatchSeasonalSelectionSchema } from "./admin/merchant-catalog/seasonal-selections/[id]/route";
import { PostSeasonalDiscountSchema } from "./admin/merchant-catalog/seasonal-selections/[id]/discount/route";
import { GetStoreMerchantCatalogSchema } from "./store/merchant-catalog/route";
import {
  applyDobirkaFeeOnPaymentSession,
  protectDobirkaFeeLine,
} from "../lib/dobirka-fee";
import {
  packagingUnderProductsInAdminOrder,
  syncPackagingOnCartRead,
  syncPackagingOnPaymentSession,
} from "../lib/packaging";
import { requireShipGate } from "../lib/require-ship-gate";
import { rejectPriceOnRequestLine } from "../lib/price-on-request";
import { requireZeroAmountForSystemProvider } from "../lib/zero-payment-guard";
import { requireShippableCart } from "../lib/require-shippable-cart";
import { stampCustomerLastSeen } from "../lib/customer-last-seen";
import {
  hideSwitchedOffRegions,
  refuseSwitchedOffRegionCart,
  requireDeliveryCountry,
} from "../lib/delivery-countries";
import { requireStockableCart } from "../lib/require-stockable-cart";
import { throttleResetPassword } from "../lib/reset-password-throttle";
import { overitEmailPoObnoveMiddleware } from "../lib/reset-overi-email";
import { PostOsireleUctySchema } from "./admin/osirele-ucty/route";
import { PostAdminDocumentSchema } from "./admin/dokumenty/route";
import {
  blockEmptyingConfirm,
  blockMtoLineEdits,
  blockMtoVariantAdds,
} from "../lib/native-order-edit-guard";
import { PostPaymentChoiceSchema } from "./store/carts/[id]/payment-choice/route";
import { PostProductionPaymentModeSchema } from "./store/carts/[id]/production-payment-mode/route";
import { PostStoreNewsletterSchema } from "./store/newsletter/validators";
import { PostNewsletterCampaignSchema } from "./admin/newsletter/campaigns/route";
import { PostAnnounceBundleSchema } from "./admin/newsletter/announce-bundle/route";
import { PostNewsletterPreviewSchema } from "./admin/newsletter/preview/route";
import { PostNewsletterTestSchema } from "./admin/newsletter/test/route";
import { PostNewsletterDraftSchema } from "./admin/newsletter/drafts/route";
import { requireRefundedBeforeCancel } from "../lib/claims/money";
import { zapisovacProvozu } from "../lib/provozni-hlidka/sber";
import { obnovaObchoduPoZapisu } from "../lib/storefront-refresh";
import { signPrivateFilesInStoreResponses } from "../lib/private-files-middleware";
import { onlyFromShopServer } from "../lib/store-gate";

export default defineMiddlewares({
  routes: [
    /*
     * S2: obchodní API a přihlášení zákazníka jen přes server webu (hlavička
     * x-shop-server). Zapíná STORE_API_PRIVATE=1, bez toho nic nedělá.
     */
    { matcher: "/store/*", middlewares: [onlyFromShopServer()] },
    { matcher: "/auth/customer/*", middlewares: [onlyFromShopServer()] },
    /*
     * Soukromé doklady: obchod vrací jen podepsané odkazy s platností 24 h,
     * nikdy trvalou adresu (lib/private-files.ts). Bez R2_PRIVATE_BUCKET nic nedělá.
     */
    {
      matcher: "/store/*",
      middlewares: [signPrivateFilesInStoreResponses],
    },
    /*
     * Provozní deník — PRVNÍ v seznamu, aby viděl i požadavky, které
     * některé pozdější pravidlo odmítne. Zapisuje se až po odeslání
     * odpovědi, takže nic nezdrží a nic neshodí (lib/provozni-hlidka/sber.ts).
     */
    {
      matcher: "/admin/*",
      // Druhý: po každém úspěšném uložení klepne obchod (lib/storefront-refresh).
      middlewares: [zapisovacProvozu(), obnovaObchoduPoZapisu()],
    },
    {
      matcher: "/store/*",
      middlewares: [zapisovacProvozu()],
    },
    {
      matcher: "/hooks/*",
      middlewares: [zapisovacProvozu()],
    },
    // The customer-route order-edit rules, on the native admin endpoints too —
    // a rule enforced on one door only gets walked around (see the guard file).
    {
      matcher: "/admin/order-edits/:id/items/item/:item_id",
      methods: ["POST", "DELETE"],
      middlewares: [blockMtoLineEdits()],
    },
    {
      matcher: "/admin/order-edits/:id/items",
      methods: ["POST"],
      middlewares: [blockMtoVariantAdds()],
    },
    {
      matcher: "/admin/order-edits/:id/request",
      methods: ["POST"],
      middlewares: [blockEmptyingConfirm()],
    },
    {
      matcher: "/admin/order-edits/:id/confirm",
      methods: ["POST"],
      middlewares: [blockEmptyingConfirm()],
    },
    // The A2 payment invariant on the *native* fulfilment routes.
    //
    // The queue already refuses to dispatch an unpaid order, but it is not the
    // only door: the native order page creates fulfilments and shipments
    // directly, and so does anything holding an admin token. Enforcing a money
    // rule on one screen only means it will eventually be walked around.
    //
    // Middleware is the only option — `createOrderFulfillmentWorkflow` exposes
    // just a post-hoc `fulfillmentCreated` hook, which runs after inventory has
    // already moved. The rules are the shared ones from `lib/ship-gate`, so
    // this cannot drift from what the queue enforces.
    {
      matcher: "/admin/orders/:id/fulfillments",
      methods: ["POST"],
      middlewares: [requireShipGate()],
    },
    {
      matcher: "/admin/orders/:id/fulfillments/:fulfillment_id/shipments",
      methods: ["POST"],
      middlewares: [requireShipGate()],
    },
    // Pojistka proti skryté refundaci (docs/reklamace-a-zruseni.md §3): nativní
    // zrušení objednávky vrací zachycené platby SAMO a potichu. Dokud má
    // objednávka zachyceno − vráceno > 0, zrušení se odmítne s odkazem na modul
    // Reklamace a zrušení. Stejná kontrola sedí i v „Zrušit zakázku".
    {
      matcher: "/admin/orders/:id/cancel",
      methods: ["POST"],
      middlewares: [requireRefundedBeforeCancel()],
    },
    {
      matcher: "/admin/bundled-products",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostBundledProductsSchema),
      ],
    },
    {
      matcher: "/admin/bundled-products",
      methods: ["GET"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      // Poškozený kus z existujícího produktu — viz admin/damaged-products/route.ts.
      matcher: "/admin/damaged-products",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostDamagedProductSchema),
      ],
    },
    {
      matcher: "/admin/bundled-products/:id",
      methods: ["PATCH"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PatchBundledProductsSchema),
      ],
    },
    {
      matcher: "/admin/bundled-products/:id",
      methods: ["GET", "DELETE"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/merchant-catalog/collections",
      methods: ["GET"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformQuery(GetMerchantCollectionsSchema, {
          isList: true,
          defaults: [],
        }),
      ],
    },
    {
      matcher: "/admin/merchant-catalog/collections",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostMerchantCollectionSchema),
      ],
    },
    {
      matcher: "/admin/merchant-catalog/collections/:id",
      methods: ["GET", "DELETE"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/merchant-catalog/collections/:id",
      methods: ["PATCH"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PatchMerchantCollectionSchema),
      ],
    },
    {
      matcher: "/admin/merchant-catalog/categories",
      methods: ["GET"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformQuery(GetMerchantCategoriesSchema, {
          isList: true,
          defaults: [],
        }),
      ],
    },
    {
      matcher: "/admin/merchant-catalog/seasonal-selections",
      methods: ["GET"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformQuery(GetSeasonalSelectionsSchema, {
          isList: true,
          defaults: [],
        }),
      ],
    },
    {
      matcher: "/admin/merchant-catalog/seasonal-selections",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostSeasonalSelectionSchema),
      ],
    },
    {
      matcher: "/admin/merchant-catalog/seasonal-selections/:id",
      methods: ["GET", "DELETE"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/merchant-catalog/seasonal-selections/:id",
      methods: ["PATCH"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PatchSeasonalSelectionSchema),
      ],
    },
    {
      matcher: "/admin/merchant-catalog/seasonal-selections/:id/discount",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostSeasonalDiscountSchema)],
    },
    {
      matcher: "/store/merchant-catalog",
      methods: ["GET"],
      middlewares: [
        validateAndTransformQuery(GetStoreMerchantCatalogSchema, {
          isList: false,
          defaults: [],
        }),
      ],
    },
    {
      matcher: "/store/carts/:id/production-payment-mode",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostProductionPaymentModeSchema)],
    },
    // Fotky k zakázce jdou jako base64 v JSON — jedna fotka klidně přes 8 MB.
    // Výchozí limit těla je malý, takže i jediná fotka padala na 413. Klient je
    // posílá po jedné (lib/data/made-to-order.ts), tenhle strop nese jednu fotku
    // (max 6 MB → ~8 MB base64) s rezervou.
    {
      matcher: "/store/made-to-order/media",
      methods: ["POST"],
      bodyParser: { sizeLimit: "12mb" },
    },
    // Profilová fotka jako base64 v JSON — nejvýš 1 MB (lib/customer-photo).
    {
      matcher: "/store/customers/me/photo",
      methods: ["GET", "POST", "DELETE"],
      bodyParser: { sizeLimit: "2mb" },
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    // Návod: GIF klipu jako base64 v JSON (tools/navod) — klip má do ~6 MB.
    {
      matcher: "/admin/navod/klipy",
      methods: ["POST"],
      bodyParser: { sizeLimit: "12mb" },
    },
    // Žádost o reklamaci/vrácení nese fotky vady jako base64 v JSON (jako fotky
    // zakázky výš) — výchozí limit těla by je shodil na 413.
    {
      matcher: "/store/return-requests",
      methods: ["POST"],
      bodyParser: { sizeLimit: "12mb" },
    },
    // Poptávka zakázky ze stránky Výroba nese fotky místa jako base64 v JSON
    // (až 6 fotek, dohromady max 9 MB → ~12 MB base64). Výchozí limit těla
    // by poptávku s fotkami shodil na 413.
    {
      matcher: "/store/commission-inquiries",
      methods: ["POST"],
      bodyParser: { sizeLimit: "14mb" },
    },
    /*
     * Výběr dopravy je poslední společné hrdlo před penězi. Kus bez profilu
     * dopravy se tu odmítne, protože po zaplacení už by bylo pozdě — Medusa
     * ho odmítne až při dokončení košíku. Viz `lib/require-shippable-cart`.
     */
    {
      matcher: "/store/carts/:id/shipping-methods",
      methods: ["POST"],
      middlewares: [requireShippableCart()],
    },
    /*
     * Prodej bez skladu musí jít dokončit. Klientka si přála objednávku i mimo
     * sklad (`allow_backorder`), jenže Medusa při dokončení zakládá rezervaci a
     * položka bez úrovně zásoby na skladu ji shodí na „is not stocked at
     * location" — až po zaplacení. Middleware běží PŘED nativním /complete a
     * chybějící úroveň doplní nulou, takže rezervace má kam dosednout. Pokrývá
     * i kus, který subscriber ani startovní sweep ještě nestihly. Viz
     * `lib/require-stockable-cart.ts`.
     */
    {
      matcher: "/store/carts/:id/complete",
      methods: ["POST"],
      /* Srovnání košíku i těsně před dokončením (19. 11. 2026): úprava košíku
         (souhlasy, adresa) vrátí dopravě název volby — doprava do zahraničí
         musí do objednávky odejít s názvem vybrané služby ČP. */
      middlewares: [requireDeliveryCountry("cart"), syncPackagingOnCartRead(), requireStockableCart()],
    },
    /*
     * Doručujeme jen do zemí zapnutých regionů (právní brief A2/A3, 29. 11. 2026).
     * Vypnutý region (metadata `sales_disabled`) se v obchodě nenabízí a košík do
     * něj nejde založit ani přepnout. Doručovací země se hlídá před platbou i při
     * dokončení — fakturační adresa ne. Viz `lib/delivery-countries.ts`.
     */
    {
      matcher: "/store/regions",
      methods: ["GET"],
      middlewares: [hideSwitchedOffRegions()],
    },
    // Poslední návštěva účtu — podle ní se nepoužívané účty po 3 letech ruší (F2).
    {
      matcher: "/store/customers/me",
      methods: ["GET"],
      middlewares: [stampCustomerLastSeen()],
    },
    {
      matcher: "/store/regions/:id",
      methods: ["GET"],
      middlewares: [hideSwitchedOffRegions()],
    },
    {
      matcher: "/store/carts",
      methods: ["POST"],
      middlewares: [refuseSwitchedOffRegionCart()],
    },
    {
      matcher: "/store/carts/:id",
      methods: ["POST"],
      middlewares: [refuseSwitchedOffRegionCart()],
    },
    /*
     * Doběrečné. Výběr platby je jediné hrdlo, kterým si KAŽDÁ pokladna
     * (běžná, expresní i ručně psaný klient) volí poskytovatele — objednávka
     * bez platební relace nejde dokončit a relace nevzniká nikde jinde.
     * Middleware běží PŘED nativní routou: srovná položku doběrečného v
     * košíku a částku platební kolekce, takže vznikající relace už počítá
     * se správným součtem. Viz `lib/dobirka-fee.ts`.
     */
    {
      matcher: "/store/payment-collections/:id/payment-sessions",
      methods: ["POST"],
      // Balné napřed (lib/packaging.ts), pak doběrečné — relace vzniká až
      // na košíku, kde sedí obojí.
      // Systémová platba (bez peněz) jen u objednávky za 0 Kč — až po srovnání částky.
      middlewares: [
        // Doručovací země dřív než cokoli jiného — po zaplacení už je pozdě.
        requireDeliveryCountry("payment_collection"),
        syncPackagingOnPaymentSession(),
        applyDobirkaFeeOnPaymentSession(),
        requireZeroAmountForSystemProvider(),
      ],
    },
    /*
     * Balné u každého výrobku (lib/packaging.ts). Storefront po každé změně
     * košík znovu čte — srovnání před vrácením košíku znamená, že zákazník
     * balné vidí hned (přidání, počet kusů, odebrání, změna měny).
     */
    {
      matcher: "/store/carts/:id",
      methods: ["GET"],
      middlewares: [syncPackagingOnCartRead()],
    },
    // Nativní detail objednávky v adminu: balné hned pod svým výrobkem
    // jako „↳ Balné" (jen pořadí a název v odpovědi, data beze změny).
    {
      matcher: "/admin/orders/:id",
      methods: ["GET"],
      middlewares: [packagingUnderProductsInAdminOrder()],
    },
    // Položka doběrečného není zákazníkova — přidává a odebírá ji výběr
    // platby. Přímé smazání či úprava množství by dobírku podúčtovaly.
    {
      matcher: "/store/carts/:id/line-items/:line_id",
      methods: ["POST", "DELETE"],
      middlewares: [protectDobirkaFeeLine()],
    },
    // Zobrazovací synchronizace doběrečného (rekapitulace před platbou kartou,
    // kde relace vzniká až z posledního tlačítka). Vynucení zůstává jinde.
    {
      matcher: "/store/carts/:id/payment-choice",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostPaymentChoiceSchema)],
    },
    // Nepřihlášený endpoint, který na cizí příkaz odesílá e-mail — bez stropu
    // je z něj nástroj na zaplavení cizí schránky. Podrobnosti v souboru.
    {
      matcher: "/auth/customer/emailpass/reset-password",
      methods: ["POST"],
      /* Obnova hesla jen pro účty (14. 11. 2026) — host si účet založí
         a objednávky se připojí po potvrzení e-mailu. */
      middlewares: [throttleResetPassword()],
    },
    // Nové heslo z odkazu v e-mailu = e-mail je ověřený (lib/reset-overi-email,
    // 14. 11. 2026) — jinak účet po obnově hesla chtěl ještě jeden e-mail.
    {
      matcher: "/auth/customer/emailpass/update",
      methods: ["POST"],
      middlewares: [overitEmailPoObnoveMiddleware()],
    },
    // Obnova hesla s poctivou odpovědí (viz api/store/password-reset) — týž strop.
    {
      matcher: "/store/password-reset",
      methods: ["POST"],
      middlewares: [throttleResetPassword()],
    },
    {
      matcher: "/admin/dokumenty",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostAdminDocumentSchema)],
    },
    {
      matcher: "/admin/osirele-ucty",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostOsireleUctySchema)],
    },
    // Newsletter. Note that the unsubscribe link in e-mails points at the
    // top-level GET /newsletter/unsubscribe, *not* /store/... — the framework
    // demands a publishable key on the whole /store namespace with no
    // per-route exemption, and a mail client sends no headers. That route
    // needs no entry here: it is token-gated in the handler itself.
    {
      matcher: "/store/newsletter",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostStoreNewsletterSchema)],
    },
    {
      matcher: "/admin/newsletter/campaigns",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostNewsletterCampaignSchema),
      ],
    },
    {
      matcher: "/admin/newsletter/campaigns",
      methods: ["GET"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/newsletter/preview",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostNewsletterPreviewSchema),
      ],
    },
    {
      matcher: "/admin/newsletter/test",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostNewsletterTestSchema),
      ],
    },
    {
      matcher: "/admin/newsletter/announce-bundle",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostAnnounceBundleSchema),
      ],
    },
    {
      matcher: "/admin/newsletter/subscribers",
      methods: ["GET"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // Delivery reports from the mail service. Public and token-free by
    // design — the handler authenticates every request itself via the
    // signature over the *raw* body, and that raw body only exists when this
    // entry asks the body parser to keep it (same mechanism Medusa core uses
    // for /hooks/payment/:provider).
    {
      matcher: "/hooks/newsletter-events",
      methods: ["POST"],
      bodyParser: { preserveRawBody: true },
      middlewares: [],
    },
    // Hlášení o úhradách z iDokladu — podpis `X-idoklad-signature` (HMAC nad
    // surovým tělem) jde ověřit jen nad původními bajty, viz
    // lib/idoklad-webhook.ts.
    {
      matcher: "/hooks/idoklad",
      methods: ["POST"],
      bodyParser: { preserveRawBody: true },
      middlewares: [],
    },
    // Composer drafts (autosave).
    {
      matcher: "/admin/newsletter/drafts",
      methods: ["GET"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/newsletter/drafts",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostNewsletterDraftSchema),
      ],
    },
    {
      matcher: "/admin/newsletter/drafts/:id",
      methods: ["DELETE"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/newsletter/campaigns/:key/stats",
      methods: ["GET"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // iDoklad invoicing — custom admin routes, explicitly authenticated like
    // the other admin actions here. No body schemas: the handlers take no
    // input beyond the order id in the path.
    {
      matcher: "/admin/idoklad/orders/:orderId",
      methods: ["GET"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/idoklad/orders/:orderId/issue",
      methods: ["POST"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/admin/idoklad/orders/:orderId/mark-paid",
      methods: ["POST"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // Napojení webhooku iDokladu (stav, přihlášení agendy, zkušební doručení).
    {
      matcher: "/admin/idoklad/webhooks",
      methods: ["GET", "POST"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // „Peníze přišly (dobírka)" — explicitly authenticated like the other
    // custom admin money actions above. No body schema: full amount only.
    {
      matcher: "/admin/merchant-orders/:orderId/dobirka-paid",
      methods: ["POST"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // „Objednávka zaplacena" u osobního odběru — peníze z pultu. Stejně jako
    // dobírka výš: výslovné přihlášení, bez těla, celá částka.
    {
      matcher: "/admin/merchant-orders/:orderId/pickup-paid",
      methods: ["POST"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // Meze poukazu s vlastní částkou („od kolika do kolika") — zapisují se
    // do metadat produktu, takže ověřený tvar a přihlášení.
    {
      matcher: "/admin/gift-vouchers/limits",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostVoucherLimitsSchema)],
    },
    // Odkazy zákaznické samoobsluhy (úprava / reklamace) — jen pro admina.
    {
      matcher: "/admin/merchant-orders/:orderId/self-service",
      methods: ["GET"],
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    {
      matcher: "/store/carts/:id/line-item-bundles",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostCartsBundledLineItemsSchema)],
    },
    {
      matcher: "/store/variants/:id/price",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostCustomPriceSchema)],
    },
    {
      // The handler reads `req.validatedBody`, which does not exist until this
      // runs. Without this entry every request 500s on the first property
      // access — which is exactly what it did.
      matcher: "/store/restock-subscriptions",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostStoreRestockSubscriptionSchema)],
    },
    {
      matcher: "/store/reviews",
      methods: ["POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"]),
        validateAndTransformBody(PostStoreReviewSchema),
      ],
    },
    {
      matcher: "/store/products/:id/reviews",
      methods: ["GET"],
      middlewares: [
        validateAndTransformQuery(GetStoreReviewsSchema, {
          isList: true,
          defaults: [
            "id",
            "title",
            "content",
            "rating",
            "first_name",
            "last_name",
            "status",
            "product_id",
            "created_at",
          ],
        }),
      ],
    },
    {
      matcher: "/admin/reviews",
      methods: ["GET"],
      middlewares: [
        validateAndTransformQuery(GetAdminReviewsSchema, {
          isList: true,
          defaults: [
            "id",
            "title",
            "content",
            "rating",
            "first_name",
            "last_name",
            "product_id",
            "customer_id",
            "status",
            "created_at",
            "updated_at",
            "product.*",
          ],
        }),
      ],
    },
    {
      matcher: "/admin/reviews/status",
      methods: ["POST"],
      middlewares: [
        validateAndTransformBody(PostAdminUpdateReviewsStatusSchema),
      ],
    },
    {
      matcher: "/store/customers/delete-account",
      methods: ["POST"],
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    {
      matcher: "/store/carts/:id/line-items-custom",
      methods: ["POST"],
      // Cenu po domluvě (0 Kč) nastaví krok get-custom-price — tahle cesta ji pustí.
      middlewares: [validateAndTransformBody(PostAddCustomLineItemSchema)],
    },
    // Nastavení dárkového poukazu až v košíku (hodnota, podoba, obdarovaný).
    {
      matcher: "/store/carts/:id/line-items/:line_id/gift-voucher",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostGiftVoucherLineSchema)],
    },
    // Zadání zakázky („co si představujete") — vlastní cesta, protože
    // nativní úprava položky ověřuje cenu varianty a kus s cenou po domluvě
    // žádnou nemá. Viz hlavička route.
    {
      matcher: "/store/carts/:id/line-items/:line_id/brief",
      methods: ["POST"],
      middlewares: [validateAndTransformBody(PostCommissionBriefSchema)],
    },
    // „Cena po domluvě" (lib/price-on-request.ts) — i nativní přidání do
    // košíku, které storefront nepoužívá, ale API ano.
    {
      matcher: "/store/carts/:id/line-items",
      methods: ["POST"],
      middlewares: [rejectPriceOnRequestLine()],
    },
    // Wishlist routes rely on Medusa's internal auth for /store/customers/me/*.
    {
      // Batch moves read validatedBody — without this entry the handler
      // throws on first access, the restock lesson.
      matcher: "/admin/workbench/orders/batch-stage",
      methods: ["POST"],
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        validateAndTransformBody(PostWorkbenchBatchStageSchema),
      ],
    },
    // An order's progress is private to whoever placed it. Custom store routes
    // are not authenticated by default, so without this the merchant stage and
    // the outstanding balance of any order id would be readable by anyone.
    {
      matcher: "/store/orders/:id/request-tweak",
      methods: ["POST"],
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    {
      // Stav objednávky: přihlášený zákazník, NEBO host s podepsaným tokenem
      // (`?token=`, ověřuje handler) — jinak stránka objednávky hostovi
      // ukazovala napořád „Přijato" (14. 10. 2026).
      matcher: "/store/orders/:id/progress",
      methods: ["GET"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Dokumenty objednávky ke stažení (19. 11. 2026) — stejný přístup jako
    // stav: přihlášený majitel, nebo host s podepsaným tokenem (handler).
    {
      matcher: "/store/orders/:id/documents",
      methods: ["GET"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Hostovská self-service objednávky z e-mailu (editace, reklamace/vrácení):
    // podepsaný token v query/body je důkaz sám o sobě, přihlášený zákazník
    // dorazí i bez něj. Volitelná auth pustí HOSTA bez session k handleru
    // (jinak by ho default /store/orders autorizace odmítla dřív, než se k
    // tokenu dostane — fungovalo by to přihlášenému, ne hostovi). Handler pak
    // ověří token sám. Stejný vzor jako self-service kurzů níž.
    {
      matcher: "/store/orders/:id/guest-edit",
      methods: ["GET", "POST", "DELETE"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Mini obchod úpravy objednávky — stejný dveřník (token) jako guest-edit.
    {
      matcher: "/store/orders/:id/guest-edit/catalog",
      methods: ["GET"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Změna doručení (adresa / výdejna) v úpravě objednávky — podepsaný token,
    // takže i host bez přihlášení. Handler token ověří sám; stejný vzor jako
    // guest-edit (jinak by default /store/orders autorizace hosta odmítla).
    {
      matcher: "/store/orders/:id/delivery",
      methods: ["POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    {
      matcher: "/store/orders/:id/guest-refund",
      methods: ["GET", "POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Zrušení zakázky zákazníkem (LEGAL_AUDIT.md § 0, Z4/Z5): přihlášený
    // vlastník NEBO host s podepsaným tokenem — volitelná auth plní
    // `auth_context`, vlastnictví / token ověřuje handler
    // (`lib/made-to-order/customer-access`). Stejný vzor jako guest-refund.
    {
      matcher: "/store/made-to-order/:orderId/cancellation",
      methods: ["GET"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    {
      matcher: "/store/made-to-order/:orderId/cancel",
      methods: ["POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Modul „Reklamace a zrušení" (docs/reklamace-a-zruseni.md §4): kontext +
    // založení žádosti + číslo vrácené zásilky, vše přes podepsaný token
    // (stejný vzor jako guest-edit). POST nese fotky vady jako base64 v JSON —
    // stejný strop těla jako záložní /store/return-requests.
    {
      matcher: "/store/orders/:id/claims",
      methods: ["GET"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    {
      matcher: "/store/orders/:id/claims",
      methods: ["POST"],
      bodyParser: { sizeLimit: "12mb" },
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    {
      matcher: "/store/orders/:id/claims/:claimId/tracking",
      methods: ["POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Course reservations: auth is *optional* — a logged-in booker gets
    // linked to their account (customer_id lands on the reservation), a guest
    // passes through untouched. Validation is inline in the handler.
    {
      matcher: "/store/courses/reservations",
      methods: ["POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Self-service on one reservation (cancel, party-size edit): the signed
    // token in the query is proof enough on its own, but a logged-in customer
    // acting from their account may arrive without it — optional auth lets
    // the handler accept either proof (see the routes' self-service helper).
    {
      matcher: "/store/courses/reservations/:id/cancel",
      methods: ["POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    {
      matcher: "/store/courses/reservations/:id/edit",
      methods: ["POST"],
      middlewares: [
        authenticate("customer", ["bearer", "session"], {
          allowUnauthenticated: true,
        }),
      ],
    },
    // Customer reviews are explicitly authenticated because this is a custom
    // route and its query contains private, customer-scoped review records.
    {
      matcher: "/store/customers/me/reviews",
      methods: ["GET"],
      middlewares: [
        authenticate("customer", ["bearer", "session"]),
        validateAndTransformQuery(GetStoreCustomerReviewsSchema, {
          isList: true,
          defaults: [
            "id",
            "title",
            "content",
            "rating",
            "first_name",
            "last_name",
            "status",
            "product_id",
            "created_at",
            "updated_at",
          ],
        }),
      ],
    },
  ],
});
