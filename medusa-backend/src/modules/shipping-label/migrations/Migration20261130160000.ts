import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * Štítky bez objednávky (stránka Štítky, 30. 11. 2026): `shipping_label`.
 * Psáno ručně a idempotentně (`if not exists`), jako ostatní migrace v repu.
 */
export class Migration20261130160000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "shipping_label" ("id" text not null, "kind" text check ("kind" in ('post', 'address')) not null, "state" text check ("state" in ('sending', 'done', 'failed', 'unknown')) not null default 'sending', "request_key" text not null, "order_id" text null, "title" text not null, "data" jsonb not null, "parcel_codes" jsonb null, "label_pdf_base64" text null, "error" text null, "created_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "shipping_label_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_shipping_label_request_key_unique" ON "shipping_label" (request_key) WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_shipping_label_order_id" ON "shipping_label" (order_id) WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_shipping_label_deleted_at" ON "shipping_label" (deleted_at) WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "shipping_label" cascade;`);
  }

}
