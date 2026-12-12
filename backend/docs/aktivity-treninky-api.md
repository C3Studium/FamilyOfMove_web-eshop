# Aktivity → Tréninky, kroužek a děti (API pro Studio, 9. 12. 2026)

Rozšíření stávajícího API aktivit (`/admin/activities/*`, Studio volá přes `/api/cms/activities/*`).
Konvence jako dosud: částky v Kč bez přípony, data `YYYY-MM-DD`, časy `HH:MM`,
**den v týdnu 0 = neděle … 6 = sobota** (stejně jako `slots[].weekday` u skupin).
Správce (owner/admin) smí vše; trenér (member s `act_staff`) jen čte a jen své skupiny
(jinak 403), docházku a checklist svých tréninků zapisuje jako dosud.

## Pracovní postup (zadání Matěje)

1. **Kalendář** na měsíc, každý trénink je položka (barva podle skupiny, stav). Seznam netřeba.
2. **Nový trénink / řada** v jednom kroku (okno nebo stránka): skupina, dny v týdnu (jeden
   i víc, např. út + čt), od–do, platnost od–do (výchozí do konce sezóny), místo, trenér,
   poznámka. Vznikne **řada** (opakování se pamatuje) a všechny její tréninky najednou;
   dny volna (`act_closure`) se vytvoří jako zrušené s důvodem.
3. **Úprava z kalendáře**: klik na trénink → „jen tento“ (`PATCH sessions/{id}`) nebo
   „tento a další v řadě“ (`PATCH series/{id}` s `apply_from` = datum tréninku).
4. **Stránka tréninku** (vlastní adresa ve Studiu): datum, čas, skupina, místo, trenér,
   poznámka, **seznam dětí, které mají přijít** (přihlášené + náhrady + zkušební), docházka
   zaškrtávátky, checklist, Uzavřít, PDF docházky a PDF checklistu — vše už existuje
   (`GET sessions/{id}`, `PUT …/attendance`, `PUT …/checklist`, `POST …/close`,
   `POST …/attendance-sheet`, `POST …/checklist-pdf`).
5. **Stránka kroužku** s lištou **Přehled · Kalendář · Děti**: přehled čísel, kalendář jen
   toho kroužku, děti s rodičem a jejich účty (i vlastní účet staršího dítěte).

## Nové a změněné endpointy

### Kalendář
`GET /admin/activities/calendar?from=2026-12-01&to=2026-12-31[&club_id=][&group_id=]`
```json
{ "items": [ {
  "id": "ases_…", "date": "2026-12-03", "from": "16:00", "to": "17:00",
  "state": "scheduled|held|cancelled", "cancel_reason": null, "closed": false,
  "series_id": "aser_…", "overridden": false,
  "group": { "id": "agrp_…", "name": "Začátečníci", "color": "#2F6FEB" },
  "club": { "id": "aclub_…", "title": "Parkourový kroužek v Písku" },
  "venue": "Písek · ZŠ E. Beneše", "coach": { "id": "astf_…", "name": "Radek Keclík" } ,
  "expected": 12, "present": null, "note": null
} ] }
```
`present` je číslo až po zapsání docházky. Trenér dostane jen své skupiny.

### Řady (opakované tréninky)
`GET /admin/activities/series?group_id=…` → `{ "items": [Series] }`

`POST /admin/activities/series`
```json
{ "group_id": "agrp_…", "weekdays": [2, 4], "from": "16:00", "to": "17:00",
  "starts_on": "2027-01-05", "ends_on": null,
  "venue": "Písek · ZŠ E. Beneše", "coach_id": "astf_…", "note": null }
```
→ `201 { "series": Series, "created": 34, "cancelled_by_closures": 3 }`.
`starts_on` výchozí dnes (ne dřív než začátek výuky sezóny), `ends_on` výchozí konec sezóny.
Chyby česky (400): chybí den, `to` <= `from`, mimo sezónu, skupina archivovaná.

`Series = { id, group_id, weekdays: [2,4], from, to, starts_on, ends_on, venue, coach: {id,name}|null, note, upcoming: 30, held: 4 }`

`PATCH /admin/activities/series/{id}` — cokoli z `weekdays, from, to, ends_on, venue, coach_id, note`
+ `apply_from` (výchozí dnes). Budoucí tréninky řady od `apply_from`, které jsou naplánované,
neuzavřené, bez docházky a **neupravené samostatně** (`overridden = false`), se přegenerují;
ostatní zůstanou. → `{ "series": Series, "removed": 10, "created": 10, "kept": 2 }`.
Rodičům přihlášených dětí odejde e-mail o změně (jen když se mění den nebo čas).

`DELETE /admin/activities/series/{id}?from=2027-02-01` — řada končí den před `from`
(výchozí dnes); budoucí tréninky bez docházky od `from` zmizí, s docházkou zůstanou.
→ `{ "removed": 18, "kept": 1 }`.

### Jednotlivý trénink
`POST /admin/activities/sessions` (beze změny: jednorázový trénink bez řady)
`{ group_id, on_date, from, to, venue?, coach_id?, note? }`

`PATCH /admin/activities/sessions/{id}` — `{ on_date?, from?, to?, venue?, coach_id?, note? }`.
Označí trénink `overridden: true` (úprava řady ho pak nepřepíše). Změna dne/času → e-mail
rodičům. Uzavřený trénink nejde (409).

`DELETE /admin/activities/sessions/{id}` — i upravený („jen tento“); brání jen uzavření (409
„Trénink je uzavřený — smazat ho nejde.“) nebo docházka, zkušební dítě či náhrada (409
„Trénink má docházku — zrušte ho místo smazání.“). Zrušení s oznámením rodičům zůstává
`POST /sessions/{id}/cancel`.

`GET /admin/activities/sessions/{id}` (a odpověď `POST`/`PATCH sessions`) má tvar
`{ session, children, checklist }`; `session` navíc nese `series_id` (null u „Jen jednou“),
`overridden`, `venue` (místo tréninku, jinak místo skupiny), `coach: {id, name} | null`
(trenér tréninku, jinak první trenér skupiny), `color`, `club_id`, `club`, `note` (poznámka
tréninku, jinak poznámka řady — totéž v položce kalendáře).
Původní `place` zůstává.

### Chyby
`400`/`403`/`409` → `{ "type": "…", "message": "česká věta pro formulář" }`. Studio ukáže `message`.

### Trenér (role `member` se záznamem v `act_staff`)
`GET /admin/activities/me` → `{ "role": "coach", "staff": {id, name}, "groups": [...], "camps": [...] }`
(správce: `"role": "manager"`, `staff: null`). Trenér smí `GET calendar` (jen své skupiny;
cizí `group_id` vrátí prázdný seznam), `GET series?group_id=` a `GET sessions/{id}` jen
u svých skupin (jinak 403), docházku, checklist, uzavření a (dosavadní chování)
`POST sessions/{id}/cancel` u své skupiny. Zakládání, úpravy a mazání tréninků i řad
vrací 403 „Tohle smí jen správce spolku.“ Studio u trenéra tlačítka správy skryje podle
`me.role === "coach"`.

### Kroužek
`children` = potvrzené přihlášky, `pending` = podané / čekací listina / předběžné. Seznam dětí vrací
obojí (`registration.state`), takže `children + pending` = počet řádků seznamu.

Po změně řady („tento a další“) se den, kde už trénink téže řady zůstal (upravený, s docházkou),
ani den smazaný z řady znovu nevygeneruje.

`GET /admin/activities/clubs/{id}/summary`
```json
{ "club": { "id", "title" }, "groups": [ { "id", "name", "color", "children": 14, "pending": 1, "capacity": null } ],
  "children": 26, "pending": 1, "sessions_month": 16, "attendance_rate": 0.86,
  "unpaid": { "count": 3, "amount": 6000 }, "next_session": { "id", "date", "from", "group" } }
```
`GET /admin/activities/clubs/{id}/children[?group_id=][&q=]`
```json
{ "items": [ {
  "child": { "id": "achd_…", "first": "Jan", "last": "Novák", "born": "2014-03-02", "age": 12, "health": null },
  "group": { "id", "name" }, "registration": { "id", "no", "state": "active", "since": "2026-09-23" },
  "paid": "paid|due|overdue|none", "attendance_rate": 0.9,
  "parent": { "customer_id": "cus_…", "name": "Petra Nováková", "email": "…", "phone": "…" },
  "child_account": { "customer_id": "cus_…", "email": "jan@…", "state": "active|invited" } | null
} ] }
```

## Vlastní účet staršího dítěte (obchod, ne Studio)
Rodič v účtu na webu pozve dítě e-mailem (`POST /store/activities/children/{id}/account`
`{ email }`); dítě se zaregistruje na webu s tím e-mailem a jeho účet se s dítětem spojí.
Dítě pak ve svém účtu vidí jen sebe: rozvrh, docházku, omluvy, akce — bez plateb a bez
ostatních dětí. Studio to jen ukazuje (`child_account` výše); správce může pozvánku zrušit
`DELETE /admin/activities/children/{id}/account`.

## Studio (ValeCMS alpha.4)
- Aktivity → **Tréninky**: měsíční kalendář (filtr kroužek/skupina, trenér vidí své),
  tlačítko „Nový trénink“ → okno/stránka pro řadu (dny jako přepínače Po–Ne), klik na
  trénink → **stránka tréninku** (`/studio/activities/treninky/{id}`) s docházkou,
  checklistem, PDF a „Upravit jen tento / tento a další“.
- Aktivity → **Kroužky** → kroužek: lišta **Přehled · Kalendář · Děti** (`summary`,
  `calendar?club_id=`, `clubs/{id}/children`).
- Docházka na telefonu trenéra zůstává (Dnes / Týden).

## Doplněno 9. 12. odpoledne (alpha.4 — kroužky, skupiny, ruční přihláška, omluvy)

### Omluva rodiče (migrace 0009)
Řádek dítěte v `GET sessions/{id}` → `children[]` nese `status` (`present|absent|excused|excused_late|null`),
`parent_excuse` (`"excused"` včas = náhrada, `"excused_late"` po lhůtě `makeup_hours_before`, nebo `null`)
a `excused_by_parent` (= `parent_excuse != null`). Značka trenéra omluvu nepřepíše: „omluvený, ale přišel“ =
`status: "present"` + `parent_excuse: "excused"`. `PUT …/attendance` bere `present|absent|excused|excused_late|null`:
`excused`/`excused_late` vrátí omluvu rodiče (kredit na náhradu zůstává), `null` u omluveného vrátí omluvu, jinak
značku smaže. Uzavření doplní neoznačené děti jako `absent`, omluvené zůstávají `excused`.

### Sloty skupiny = živé řady
Řada si sloty zakládá sama (i ve skupině bez rozvrhu). Při „tento a další“ si den se stejným časem nechá svůj slot
(žádný duplikát); slot, který nikdy neplatil (řada smazaná/změněná před začátkem), zmizí i z přihlášek, jakmile na
něj neukazuje žádný trénink. `GET /groups` ukazuje jen platné sloty. Nová řada se přidá přihláškám „na celou skupinu“.

### Kroužky a skupiny
`POST/PATCH /clubs` — `prices: { term, year, term_two, year_two }` v Kč (stejný tvar jako GET; řetězec „4 600“ projde);
odpověď ve stejném tvaru. `DELETE /clubs/{id}` → 409 „Kroužek má skupiny — nejdřív smažte je.“
`POST/PATCH /groups` — prázdný `venue_name` se doplní z `venue_short`. `DELETE /groups/{id}` → 409, jsou-li v ní
přihlášky; prázdná skupina: budoucí tréninky bez docházky zmizí, řady skončí, skupina se skryje (soft delete).

### Ruční přihláška
`POST /admin/activities/registrations` (správce) `{ kind: "club", child_id, group_id, period: "h1"|"h2"|"year",
state: "confirmed"|"waitlist", notify: bool, note_internal? }` → řádek jako v `GET /registrations` (200).
Potvrzená projde stejnými kroky jako `/confirm` (předpis kurzovného), náhradník dostane pořadí na konci.
E-mail rodiči jen s `notify: true`. Chyby (`message` česky): 404 „Dítě nenalezeno.“ / „Skupina nenalezena.“,
409 „Dítě už ve skupině je.“, 422 „Skupina je plná, přidejte dítě jako náhradníka.“, 422 „Kroužek nemá vyplněnou
cenu pro toto období — doplňte ceník kroužku.“ Při chybě nezůstane nic (ani přihláška, ani předpis).

`GET /admin/activities/children?q=&limit=` (správce) → `{ items: [{ id, name, born, age,
parent: { customer_id, name, email }, groups: [{ id, name, state }] }], count }` — i děti bez přihlášky; `q` hledá
jméno dítěte i rodiče (jméno, e-mail, telefon).

### Kdo chodí na trénink (rozhodnutí Matěje 9. 12.: obě možnosti)
V rozhraní se slovo „řada“ nepoužívá (Matěj 10. 12.: zní jako špatný překlad) — „pravidelný trénink“,
„tento a všechny další“, „Kdo chodí na trénink“. V API zůstává `series`.
`POST /series` navíc `{ whole_group?: bool (výchozí true), child_ids?: [achd_…] }` — zaškrtávátko „celá skupina“
a/nebo ručně vybrané děti (obojí jde spolu). Vybrané dítě musí mít ve skupině přihlášku, jinak 422
„Ve skupině není: Jméno — nejdřív je přidejte do skupiny („Přidat dítě“).“
`GET /series/{id}/children` → `{ series_id, items: [{ child_id, name, registration_id, state, in_series }], in_series, whole_group }`.
`PUT /series/{id}/children` `{ whole_group: true }` = všechny děti skupiny, nebo `{ child_ids: [...] }` = přesně tyto
(ostatním se řada odebere). Odpověď jako GET.
Ruční přihláška (`POST /registrations`) dává dítěti všechny živé řady skupiny, pokud nepošle `slot_ids` (níž).

### Dítě chodí jen na zaplacené dny (pravidlo Matěje 10. 12., ValeCMS alpha.5)
`POST /registrations` navíc `slot_ids?: [aslot_…]` — dny, které rodič platí. Bez pole = všechny živé dny skupiny
(jako dřív). S polem musí být neprázdné a každý den musí být živý slot té skupiny, jinak 422
„Vyberte aspoň jeden den skupiny.“ Kurzovné podle počtu dnů (1 = 1× týdně, 2 = 2× týdně), docházka jen na trénincích
těch dnů (`expected` v kalendáři sedí). Stejná kontrola platí pro `PATCH /registrations/{id}` a `/confirm`
se `slot_ids`. Náhradník, kterému se nabídne místo, si dny nechá. Přesun do jiné skupiny (`group_id`) bez `slot_ids`
dá všechny dny nové skupiny — staré sloty patří jiné skupině. Přihláška z webu ukládá dny, které vybral rodič,
a cenu počítá stejně podle jejich počtu.

### Cena za 3× týdně (pravidlo Matěje 10. 12., ValeCMS alpha.6)

Ceník kroužku má třetí řádek: Studio posílá a dostává `term_three` / `year_three` v Kč vedle `term`/`year`
a `term_two`/`year_two`, úložiště `prices` má klíč `"3"` (haléře). Cena přihlášky se bere podle počtu dnů:
1 → `"1"`, 2 → `"2"`, 3 a víc → `"3"` (`money::club_price` / `price_key`). **Levnější ceník se nikdy nepoužije:**
chybí-li cena pro daný počet dnů, potvrzení vrátí 422 `no_price` („… pro 3× týdně — doplňte ceník kroužku.“).
Nabídka pro web (`/store/activities/offer`) vrací `prices["3"]` v Kč, formulář na webu bere cenu podle
`min(počet dnů, 3)` a „od … / pololetí“ počítá i z ceny za 3×.
