# Texty, které zůstaly z původního oboru

Šablona vznikla z obchodu s ruční výrobou. Název, osoba, adresa, kontakty, fotky i texty
stránek jsou pryč; tyhle funkční texty ale pořád mluví o dílně, zakázkách a kurzech.
Většina jde změnit v administraci nebo Studiu bez zásahu do kódu.

| Co | Kde změnit |
| --- | --- |
| Věty u výrobku, v košíku, v pokladně, u zakázky | admin › Texty obchodu (výchozí `backend/src/lib/shop-texty.ts` a `storefront/src/lib/constants/texty.ts` — musí se shodovat) |
| Texty e-mailů ve všech jazycích | admin › Emaily; výchozí `backend/src/modules/resend/emails/` |
| Předměty e-mailů | `backend/src/modules/resend/subjects.ts` |
| E-maily v první osobě a ženském rodě („posílám“, „sama“) | tamtéž, podle toho, kdo obchod vede |
| Časté dotazy (výchozí) | Studio › FAQ; `storefront/src/modules/dotazy/FAQ`, `lib/legal/faq.ts` |
| Právní dokumenty (zakázky, kurzy, poukazy) | `storefront/src/lib/legal/documents/` — projít s právníkem |
| Poučení o kurzech, pozvánka, prezenční listina | admin › Právní údaje › Kurzy; `backend/src/lib/course-*.ts` |
| Protokoly (zdravotní nezávadnost) | Studio › Certifikáty; `backend/src/lib/glaze-protocols.ts` |
| Bezpečnostní věty podle kategorií | `storefront/src/modules/products/components/safety-notice/safety.ts` — seznamy kategorií |
| Ikona a název v adminu | `backend/src/lib/admin-branding.ts` |
| Předpona kódů výrobků a poukazů `ES-` | `backend/src/lib/product-sku.ts`, modul `gift-voucher` |
| Zásady zpracování (hostitelé, Ahrefs) | admin › Právní údaje; výchozí `backend/src/lib/legal-facts.ts` |

Rychlý výpis zbytků:

```sh
grep -rniE "glazur|výpal|hlín|díln|keram" backend/src storefront/src --include=*.ts --include=*.tsx | grep -v __tests__
```

Komentáře v kódu odkazují na rozhodnutí z původního projektu (data, čísla objednávek). Vysvětlují,
proč kód vypadá, jak vypadá, proto zůstaly; osobní údaje v nich nejsou.
