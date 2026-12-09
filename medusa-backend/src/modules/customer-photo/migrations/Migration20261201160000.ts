import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * Profilová fotka zákazníka: `customer_photo` — zákazník (unikátní), klíč
 * souboru v úložišti a jeho adresa.
 *
 * Psáno ručně a idempotentně (`if not exists`), jako ostatní migrace v repu.
 */
export class Migration20261201160000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "customer_photo" ("id" text not null, "customer_id" text not null, "file_id" text not null, "url" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "customer_photo_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_customer_photo_deleted_at" ON "customer_photo" (deleted_at) WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_customer_photo_customer_id_unique" ON "customer_photo" (customer_id) WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "customer_photo" cascade;`);
  }

}
