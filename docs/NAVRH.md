# Návrh webu nad drátěným modelem

Obchod má všechny funkce a žádný vzhled: bílá plocha, systémové písmo, šedé rámečky,
zástupné obrázky. Nic z něj není potřeba mazat — navrhuje se přes něj.

## Kde co je

| Co | Kde |
| --- | --- |
| Dočasný vzhled modelu | `storefront/src/styles/wireframe.scss` — při návrhu smazat |
| Barvy | `src/styles/system/_colors.scss` (vzniká z nich `palette.generated.ts` pro JS) |
| Písma a velikosti | `src/styles/system/_typography.scss` |
| Zlomy a mixiny (`h()`, `v()`, `below()`, `touch`) | `src/styles/system/` |
| Vzhled komponenty | SCSS modul vedle ní — teď jen rozvržení a stavy |
| Stránky z bloků Studia | `src/modules/wireframe/section` |
| Zástupný obrázek | `public/assets/placeholder.svg` |

`pnpm dev` a `pnpm build` spouští `sync:styles`: doplní SCSS souborům importy a přegeneruje
paletu a seznam globálních stylů. `_generated-styles.scss` a `palette.generated.ts` needitovat.

## Postup

1. Barvy a písma v `system/`, `@font-face` do `globals.scss`, soubory do `public/fonts`.
2. Kostra: `modules/layout/Navbar`, `Footer`, `CookieNotice`, `ContactDialog`.
3. Obchod: `modules/store`, `modules/products`, `modules/cart`, `modules/checkout`,
   `modules/express-checkout`, `modules/account`, `modules/order`.
4. Marketing: `app/[countryCode]/(main)/page.tsx`, `o-mne`, `vyroba`, `kurzy`, `dotazy` —
   `WireframeSection` nahradit vlastními sekcemi.
5. Smazat `wireframe.scss` a `modules/wireframe`.
6. E-maily: barvy a logo v `backend/src/modules/resend/components/email-ui.tsx` (`brand`).

## Smlouvy, které se nesmějí rozbít

- **Studio:** text upravitelný kliknutím má `{...editable(block, "pole")}`; komponenta volá
  `useEditRerender()`. Klíče bloků (`index.hero`…) jsou v `lib/valecms.config.ts`.
- **Prázdné CMS není chyba:** každá sekce má výchozí text v kódu.
- **Vybrané a zakázané stavy** čtou `aria-*` — nevyměňovat za třídy.
- **`data-testid`** používají e2e testy.
- **Zámek posunu** pod okny dělá `useScrollLock`; vlastní `overflow: hidden` na `body` rozbije `sticky`.
- **iOS:** výšku nepočítat z `innerHeight` ani `dvh`; pole aspoň 16 px, cíle 44 px.
- **Povinné texty** v pokladně (souhlasy, „Objednat a zaplatit“, předsmluvní informace) jsou v kódu
  schválně — nejdou přes CMS.
