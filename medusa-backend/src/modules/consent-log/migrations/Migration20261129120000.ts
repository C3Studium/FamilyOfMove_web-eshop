import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * Záznam o volbách v liště cookies (právní brief E5, 29. 11. 2026): `consent_record`.
 * Psáno ručně a idempotentně (`if not exists`), jako ostatní migrace v repu.
 */
export class Migration20261129120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "consent_record" ("id" text not null, "consent_id" text not null, "version" integer not null, "preferences" boolean not null, "analytics" boolean not null, "marketing" boolean not null, "decided_at" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "consent_record_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_consent_record_deleted_at" ON "consent_record" (deleted_at) WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_consent_record_consent_id" ON "consent_record" (consent_id) WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_consent_record_decided_at" ON "consent_record" (decided_at) WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "consent_record" cascade;`);
  }

}
