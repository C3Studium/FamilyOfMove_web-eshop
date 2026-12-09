# Bezpečnost: soukromé doklady a uzavřené obchodní API

Dvě ochrany, obě v kódu hotové a **vypnuté, dokud se nezapnou proměnnou**. Nasadit jde
kdykoli; zapíná se až potom, krok za krokem níž.

## S1 · Soukromé doklady

Štítky České pošty (adresa), faktury, prezenční listiny, pozvánky na kurz, poukazy
(kód = peníze), potvrzení zakázky, reklamační protokoly, listy pro dílnu, fotky
reklamací a poptávek.

| | Bez `R2_PRIVATE_BUCKET` | S `R2_PRIVATE_BUCKET` |
| --- | --- | --- |
| Kam se soubor uloží | veřejný bucket (jako fotky výrobků) | soukromý bucket bez veřejné domény |
| Co je v databázi | trvalá veřejná adresa | `…/admin/soubory?klic=<klíč>` (adresa na backend) |
| Administrace | odkaz rovnou na R2 | backend ověří přihlášení → podepsaný odkaz na 5 minut |
| Odpověď obchodu (účet, objednávka z odkazu) | trvalá adresa | podepsaný odkaz na 24 hodin |
| E-mail (příloha i odkaz v textu) | trvalá adresa | podepsaný odkaz na 7 dní |

Fotky výrobků, GIFy návodu a profilové fotky zůstávají veřejné. Fotky zadání zakázky
(brief) zatím taky — obchod je zákazníkovi vrací a ten je posílá zpátky, takže potřebují
vlastní úpravu.

Kód: `backend/src/lib/private-files.ts` (adresy a podepisování),
`modules/minio-file` (`access: "private"`), `api/admin/soubory` (otevření v adminu),
`lib/private-files-middleware.ts` (odpovědi obchodu), `modules/resend/service.ts` (e-maily).

### Zapnutí

1. Cloudflare → R2 → **Create bucket** (např. `eshop-private`, jurisdikce EU jako hlavní
   bucket). **Bez** vlastní domény a bez veřejného přístupu.
2. API token pro R2 musí smět zapisovat i do nového bucketu (Object Read & Write na oba).
   Když je stávající token omezený na jeden bucket, vytvořit nový a vyměnit
   `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`.
3. Railway › Backend › Variables: `R2_PRIVATE_BUCKET=eshop-private`. Nasazení se spustí samo.
4. Kontrola: v administraci otevřít štítek nebo fakturu nové objednávky → otevře se přes
   `admin.…/admin/soubory?klic=…`. Stejná adresa v anonymním okně → 401.

Staré doklady zůstávají ve veřejném bucketu a fungují dál. Přesun starých souborů je
samostatný krok (kopie do soukromého bucketu + přepis adres v databázi) — staré odkazy
v už odeslaných e-mailech by pak přestaly fungovat.

## S2 · Obchodní API jen pro server webu

Prohlížeč s backendem nemluví. Server webu (Next) přidává ke každému požadavku hlavičku
`x-shop-server` se společným tajemstvím; backend s `STORE_API_PRIVATE=1` bez ní odmítne
`/store/*` i přihlášení zákazníka (`/auth/customer/*`) s 403.

Pět věcí, které dřív volal prohlížeč přímo, jde přes `/api/obchod/…` na webu (odstoupení
od smlouvy, kontaktní formulář, nahlášení recenze, záznam souhlasu s cookies, klipy
návodu). Nic jiného tahle cesta nepřepošle.

Administrace (`/app`, `/admin/*`, `/auth/user/*`) a webhooky (`/hooks/*`) se nemění.

Kód: `backend/src/lib/store-gate.ts`, `storefront/src/lib/shop-server.ts`,
`storefront/src/app/api/obchod/[...path]/route.ts`.

### Zapnutí

1. Obě služby mají **stejné** `SERVICE_PAIR_SECRET` (nebo aspoň stejné
   `REVALIDATE_SECRET`, které se bere, když `SERVICE_PAIR_SECRET` chybí).
2. Nasadit novou verzi webu i backendu (hlavičku posílá už nová verze webu).
3. Railway › Backend › Variables: `STORE_API_PRIVATE=1`.
4. Kontrola: obchod, košík, přihlášení, kontaktní formulář fungují. Zvenku:
   `curl -H "x-publishable-api-key: pk_…" https://admin.…/store/regions` → 403.

Vypnutí: smazat `STORE_API_PRIVATE` (nebo dát `0`).

## S3 · Cesty bez přihlášení

13 cest (úprava objednávky z e-mailu, reklamace, odstoupení, doklady, rezervace kurzů)
pouští hosta s podepsaným odkazem. Každý token je HMAC-SHA256 id objednávky / rezervace
pod `JWT_SECRET`, 128 bitů, s vlastní předponou (token objednávky neotevře kurz),
porovnávaný v konstantním čase. Neexpiruje schválně: co jde udělat, hlídají pravidla
každé cesty.

Test `api/__tests__/unauthenticated-routes.unit.spec.ts` shodí build, když přibude cesta
bez přihlášení, která žádného z dveřníků nepoužívá.

## Co zbývá mimo kód

- **Databáze bez veřejné adresy:** Railway › Postgres › Settings › Networking → vypnout
  TCP Proxy. Zapnout jen na chvíli, když je potřeba sáhnout do databáze z počítače.
- **Backend bez veřejné adresy** až s administrací ve Studiu (plán ValeEcom); do té doby
  zůstává veřejná kvůli `/app`.
