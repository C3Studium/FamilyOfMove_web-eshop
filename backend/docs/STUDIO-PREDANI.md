# Co Rust nedělá a musí mít Studio / storefront (předání agentovi ValeCMS)

Rust backend (`backend-rs/`) nahrazuje Medusu na serveru. Některé věci ale v Rustu
záměrně **nejsou** — buď je Rust neumí dobře (React), nebo patří k obrazovkám. Ty dnes
dělá storefront (Next.js) nebo admin Medusy a nové Studio (ValeCMS) je musí mít.
Doplní se po dokončení přepisu, auditu a testu (seznam „co pořád chce Medusu“).

## 1. E-maily — storefront, už hotové
- 72 šablon React Email v `storefront/src/lib/email/` (`templates/`, `copy.ts`, `subjects.ts`).
- `POST /api/internal/email/send` (odeslání přes Resend, dry run do `storefront/.data/outbox`),
  `POST /api/internal/email/render` (náhled: předmět, HTML, text), `GET /api/internal/email/templates`.
- Volá je Rust i Medusa, `Authorization: Bearer <SERVICE_PAIR_SECRET>`.
- **Studio potřebuje:** úpravu textů e-mailů (dnes admin „E-maily / Texty e-mailů“ + `email-texty`)
  a náhled přes `/render`; přehled odeslaných a nezdařených (data jsou v tabulce `notification`).

## 2. PDF doklady — storefront, už hotové
- `POST /api/internal/pdf/render` (`storefront/src/lib/pdf/`): potvrzení objednávky / zakázky,
  list pro dílnu, prezenční listina kurzu, poukaz (+ tisk), pozvánka na kurz, protokol reklamace.
  Kreslí se pdf-lib stejně jako v Meduse (bajtově shodné); Rust posílá data, ukládá do R2.
- **Studio potřebuje:** stažení dokladů (soukromé soubory, podepsané odkazy) u objednávky /
  kurzu / poukazu.

## 3. Administrace — největší kus
- Dnešní admin = SPA Medusy (`/app`) + 195 vlastních React souborů v `backend/src/admin`
  (obrazovky: denní práce, objednávky+, produkty+, sklad, slevy, výprodeje, sezónní výběry,
  poukazy, kurzy, zakázky, reklamace, štítky ČP, newsletter, e-maily, doprava a platba,
  dovolená a oznámení, nastavení obchodu, právní údaje, statistiky, návod, …).
- Rust už odpovídá na ~99 % API, které admin volá (`backend-rs/docs/admin-pokryti.md` — seznam
  rout podle obrazovek). Bez Medusy ale **soubory adminu `/app` nikdo nevydá**.
- **Studio potřebuje:** obrazovky e-shopu (alfa `src/studio/views/shop/*` s demo daty) napojit na
  admin API Rustu — adaptér `shop-api` (demo vs HTTP), přihlášení správce přes podepsaný most
  (`ADMIN_BRIDGE_SECRET`), tvary dat z `admin-pokryti.md`. Co alfa ještě nemá (výprodeje, sezónní
  výběry, štítky ČP, newsletter, právní údaje, statistiky…) doplnit.

## 4. Nástroje v TypeScriptu (zůstávají mimo Rust)
- Právní dokumenty: `legal:build` / `legal:upload` (backend skripty) + manifest
  `storefront/src/lib/email/shared/legal-manifest.json`.
- Výchozí texty obchodu a právní fakta: zdroj `backend/src/lib/shop-texty.ts`, `legal-facts.ts`
  → `backend-rs/tools/texts-snapshot.mjs` → `backend-rs/assets/vychozi-texty.json`. Až Medusa
  zmizí, potřebují nový domov (návrh: Studio).
- Seed obchodu (`pnpm seed`) a import katalogu jsou zatím v Meduse.

## 5. Obnova obchodu a Studio most (beze změny)
- Rust po zápisu volá revalidaci storefrontu a živé obnovení (`/api/live`, SSE) stejně jako Medusa.
- Studio ↔ backend: `admin-bridge`, `studio-preview`, ukázkové stránky, `CMS_*` proměnné.

## 6. Newsletter — celý ve Studiu (rozhodnutí 6. 12.)
- Rust newsletter **nemá** (odstraněno): koncepty a editor bloků, rozesílka kampaní přes Resend,
  seznam odběratelů, statistiky kampaní, webhook Resend `/hooks/newsletter` (podpis Svix,
  události doručení / otevření / odhlášení), oznámení nové sady (`announce-bundle`), testovací e-mail.
- Studio musí mít: editor kampaní, odběratele (přihlášení s potvrzením, odhlášení, import),
  rozesílku a statistiky, webhook Resend, šablony `newsletter-signup`, `newsletter-welcome`,
  `newsletter-unsubscribe`, `promotional`, `bundle-published`.
- Storefront dnes volá `POST /store/newsletter` a `/store/newsletter/unsubscribe` — přesměrovat na Studio.
- **Rozhraní k e-shopu:** Rust čte `newsletter_subscriber` (`email`, `confirmed_at`,
  `unsubscribed_at`, `deleted_at`) kvůli souhlasu — věrnostní kódy jen potvrzeným odběratelům,
  filtr zákazníků. Odkaz na odhlášení v e-mailech e-shopu vede na
  `{BACKEND_PUBLIC_URL}/newsletter/unsubscribe?email=…&token=…` (token = HMAC
  `newsletter-unsubscribe:<email>`, 32 hex) — Studio buď tu adresu obslouží, nebo dá vědět
  novou a Rust odkaz změní. Tabulku udržuje Studio; dokud běží Medusa, píše do ní ona.
