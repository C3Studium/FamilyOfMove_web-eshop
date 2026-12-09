# backend-rs — plán přepisu a jak se počítají procenta

Medusa backend dnes: 243 vlastních rout (store 88, admin 143, hooks 5, ostatní 7)
nad standardním API Medusy, 37 jobů, 67 workflow, 32 modulů, 247 souborů v `lib/`.
Admin UI Medusy volá standardní `/admin/*` API — bez něj se Medusa vypnout nedá.

Procenta = váha dílu × kolik z něj je hotové **a ověřené srovnáním s Medusou**
(stejná odpověď na stejný požadavek, nebo test, který projde proti oběma).

| # | Díl | Váha | Stav |
|---|---|---|---|
| 1 | Základ: konfigurace, DB jen pro čtení, schéma + migrace, `fields`, chyby, klíč, proxy, `/store/regions` | 5 % | hotovo (smoke 10/10) |
| 2 | Katalog pro obchod: výrobky s cenami (ceníky, výprodeje, slevy), sklad, kategorie, kolekce, hledání + vlastní čtecí routy (sady, varianty, historie cen, texty, právní, recenze, shop-status) | 10 % | běží |
| 3 | Přihlášení a zákazníci: emailpass, JWT/relace (zaměnitelné s Medusou), registrace, obnova hesla, účet, adresy, vlastní routy zákazníka | 8 % | běží |
| 4 | E-maily ve storefrontu: šablony + odesílání + náhledy, jedna služba pro Medusu i Rust | 7 % | běží |
| 5 | Košík: položky, ceny, akce/kódy, doprava (ČP, Balíkovna, Zásilkovna, osobní odběr), daně, balné, poukazy | 15 % | hotovo v `rs/cart` (cart-check 248/248; balíčky, počítaná cena dopravy a doprava do zahraničí zatím Medusa) |
| 6 | Pokladna a platby: ComGate, dobírka, platba na místě, zálohy zakázek, dokončení objednávky, notifikace plateb | 15 % | Rust výchozí (bez `CHECKOUT_RUST`): kolekce, relace, poskytovatelé, dokončení, oznámení ComGate i mimo košík, všichni odběratelé objednávky a platby, zachycení a vrácení peněz z adminu; vratky reklamací s dobropisem a zrušení zakázky s vrácením Medusa |
| 7 | Objednávky zákazníka: detail, úpravy, reklamace, odstoupení, zakázky, kurzy (store část) | 10 % | čtení hotovo (orders-check 270/270), zápisy Medusa |
| 8 | Admin API: standardní `/admin/*` pro admin UI + 143 vlastních rout | 20 % | |
| 9 | Joby a integrace: 37 jobů, iDoklad, ČP/Balíkovna, Zásilkovna, sledování zásilek, webhooky, hlídka | 10 % | běží: plánovač + 14/37 jobů (13 shodně s Medusou v `tools/jobs-check`), klienti ComGate/ČNB/iDoklad/ČP/Zásilkovna/Svix |
| | **Celkem** | **100 %** | |

Další kolo (po 1–4) = **30 %**. Medusa jde vypnout až po 8 a 9.

## Pravidla kola

- Každý díl ve vlastní větvi a worktree (`../ValeEcom-v2-wt/<díl>`), slučuje se do `main` až po ověření.
- Sdílená DB: Rust bez `ENGINE_WRITE=1` nezapisuje; zápisové routy jinak jdou přes proxy Meduse.
- Žádné skutečné e-maily (`EMAIL_DRY_RUN` / prázdný `RESEND_API_KEY`), nic do produkce, nic se nepushuje.
