-- 0010 (10. 12. 2026): historie obchodu pro Studio (Historie → E-shop).
--
-- Každý úspěšný zápis adminu obchodu = jeden řádek: kdo, kdy, co (entita + čitelný název),
-- stav před a po. U výrobku, varianty a ceny, kategorie, textů a slev se dá stav „před“ vrátit
-- (`target` říká, kde stav číst a kam ho zapsat); objednávky, platby a sklad jsou jen záznam.
-- Vrácení je samo nový řádek (`restored_from`), takže jde vrátit i to.

create table if not exists shop_audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor_id text not null default '',
  actor_name text not null default '',
  action text not null,
  entity text not null,
  entity_id text not null default '',
  title text not null default '',
  before jsonb,
  after jsonb,
  target jsonb,
  restorable boolean not null default false,
  restored_from bigint,
  method text not null default '',
  path text not null default ''
);
create index if not exists shop_audit_at on shop_audit (at desc);
create index if not exists shop_audit_entity on shop_audit (entity, entity_id);
