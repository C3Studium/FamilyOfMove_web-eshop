-- Medusa 2.18 schéma, snímek 2026-12-04 (Postgres 17.10).
-- Vygenerováno: node backend-rs/tools/schema-snapshot.mjs — ručně neupravovat.
-- Pouští se JEN na prázdnou databázi (backend-rs migrate). Sdílenou databázi spravuje Medusa.

CREATE TYPE "claim_reason_enum" AS ENUM ('missing_item', 'wrong_item', 'production_failure', 'other');
CREATE TYPE "order_claim_type_enum" AS ENUM ('refund', 'replace');
CREATE TYPE "order_status_enum" AS ENUM ('pending', 'completed', 'draft', 'archived', 'canceled', 'requires_action');
CREATE TYPE "return_status_enum" AS ENUM ('open', 'requested', 'received', 'partially_received', 'canceled');

CREATE SEQUENCE IF NOT EXISTS "link_module_migrations_id_seq";
CREATE SEQUENCE IF NOT EXISTS "mikro_orm_migrations_id_seq";
CREATE SEQUENCE IF NOT EXISTS "order_change_action_ordering_seq";
CREATE SEQUENCE IF NOT EXISTS "order_claim_display_id_seq";
CREATE SEQUENCE IF NOT EXISTS "order_display_id_seq";
CREATE SEQUENCE IF NOT EXISTS "order_exchange_display_id_seq";
CREATE SEQUENCE IF NOT EXISTS "return_display_id_seq";
CREATE SEQUENCE IF NOT EXISTS "script_migrations_id_seq";

CREATE TABLE "account_holder" (
  "id" text NOT NULL,
  "provider_id" text NOT NULL,
  "external_id" text NOT NULL,
  "email" text,
  "data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "account_holder_pkey" PRIMARY KEY (id)
);
CREATE TABLE "activity_event" (
  "id" text NOT NULL,
  "kind" text NOT NULL,
  "action" text NOT NULL,
  "status" text NOT NULL,
  "actor" text,
  "ref_type" text,
  "ref_id" text,
  "summary" text,
  "detail" jsonb,
  "duration_ms" integer,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "activity_event_pkey" PRIMARY KEY (id)
);
CREATE TABLE "api_key" (
  "id" text NOT NULL,
  "token" text NOT NULL,
  "salt" text NOT NULL,
  "redacted" text NOT NULL,
  "title" text NOT NULL,
  "type" text NOT NULL,
  "last_used_at" timestamptz,
  "created_by" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "revoked_by" text,
  "revoked_at" timestamptz,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "api_key_pkey" PRIMARY KEY (id),
  CONSTRAINT "api_key_type_check" CHECK ((type = ANY (ARRAY['publishable'::text, 'secret'::text])))
);
CREATE TABLE "application_method_buy_rules" (
  "application_method_id" text NOT NULL,
  "promotion_rule_id" text NOT NULL,
  CONSTRAINT "application_method_buy_rules_pkey" PRIMARY KEY (application_method_id, promotion_rule_id)
);
CREATE TABLE "application_method_target_rules" (
  "application_method_id" text NOT NULL,
  "promotion_rule_id" text NOT NULL,
  CONSTRAINT "application_method_target_rules_pkey" PRIMARY KEY (application_method_id, promotion_rule_id)
);
CREATE TABLE "auth_identity" (
  "id" text NOT NULL,
  "app_metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "auth_identity_pkey" PRIMARY KEY (id)
);
CREATE TABLE "auth_mfa_factor" (
  "id" text NOT NULL,
  "auth_identity_id" text NOT NULL,
  "provider" text NOT NULL,
  "status" text NOT NULL,
  "provider_metadata" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "auth_mfa_factor_pkey" PRIMARY KEY (id)
);
CREATE TABLE "auth_mfa_recovery_code" (
  "id" text NOT NULL,
  "auth_identity_id" text NOT NULL,
  "code_hash" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "auth_mfa_recovery_code_pkey" PRIMARY KEY (id)
);
CREATE TABLE "auth_password_reset_token" (
  "id" text NOT NULL,
  "auth_identity_id" text NOT NULL,
  "provider_identity_id" text NOT NULL,
  "entity_id" text NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "auth_password_reset_token_pkey" PRIMARY KEY (id)
);
CREATE TABLE "auth_verification" (
  "id" text NOT NULL,
  "auth_identity_id" text NOT NULL,
  "entity_id" text NOT NULL,
  "entity_type" text NOT NULL,
  "code_provider" text NOT NULL,
  "verified_at" timestamptz,
  "requested_at" timestamptz NOT NULL,
  "provider_metadata" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "auth_verification_pkey" PRIMARY KEY (id)
);
CREATE TABLE "bundle" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "pricing_mode" text DEFAULT 'component_sum'::text NOT NULL,
  "discount_percentage" integer,
  CONSTRAINT "bundle_pkey" PRIMARY KEY (id),
  CONSTRAINT "bundle_discount_percentage_check" CHECK (((discount_percentage IS NULL) OR ((discount_percentage >= 0) AND (discount_percentage <= 100)))),
  CONSTRAINT "bundle_pricing_mode_check" CHECK ((pricing_mode = ANY (ARRAY['component_sum'::text, 'component_sum_discount'::text, 'fixed_price'::text])))
);
CREATE TABLE "bundle_item" (
  "id" text NOT NULL,
  "quantity" integer DEFAULT 1 NOT NULL,
  "bundle_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "display_order" integer DEFAULT 0 NOT NULL,
  "variant_mode" text DEFAULT 'customer_selects'::text NOT NULL,
  CONSTRAINT "bundle_item_pkey" PRIMARY KEY (id),
  CONSTRAINT "bundle_item_variant_mode_check" CHECK ((variant_mode = ANY (ARRAY['customer_selects'::text, 'fixed_variant'::text])))
);
CREATE TABLE "bundledproduct_bundle_item_product_product" (
  "bundle_item_id" varchar(255) NOT NULL,
  "product_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "bundledproduct_bundle_item_product_product_pkey" PRIMARY KEY (bundle_item_id, product_id)
);
CREATE TABLE "bundledproduct_bundle_item_product_product_variant" (
  "bundle_item_id" varchar(255) NOT NULL,
  "product_variant_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "bundledproduct_bundle_item_product_product_variant_pkey" PRIMARY KEY (bundle_item_id, product_variant_id)
);
CREATE TABLE "bundledproduct_bundle_product_product" (
  "bundle_id" varchar(255) NOT NULL,
  "product_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "bundledproduct_bundle_product_product_pkey" PRIMARY KEY (bundle_id, product_id)
);
CREATE TABLE "capture" (
  "id" text NOT NULL,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "payment_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "created_by" text,
  "metadata" jsonb,
  CONSTRAINT "capture_pkey" PRIMARY KEY (id)
);
CREATE TABLE "cart" (
  "id" text NOT NULL,
  "region_id" text,
  "customer_id" text,
  "sales_channel_id" text,
  "email" text,
  "currency_code" text NOT NULL,
  "shipping_address_id" text,
  "billing_address_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "completed_at" timestamptz,
  "locale" text,
  CONSTRAINT "cart_pkey" PRIMARY KEY (id)
);
CREATE TABLE "cart_address" (
  "id" text NOT NULL,
  "customer_id" text,
  "company" text,
  "first_name" text,
  "last_name" text,
  "address_1" text,
  "address_2" text,
  "city" text,
  "country_code" text,
  "province" text,
  "postal_code" text,
  "phone" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "cart_address_pkey" PRIMARY KEY (id)
);
CREATE TABLE "cart_line_item" (
  "id" text NOT NULL,
  "cart_id" text NOT NULL,
  "title" text NOT NULL,
  "subtitle" text,
  "thumbnail" text,
  "quantity" integer NOT NULL,
  "variant_id" text,
  "product_id" text,
  "product_title" text,
  "product_description" text,
  "product_subtitle" text,
  "product_type" text,
  "product_collection" text,
  "product_handle" text,
  "variant_sku" text,
  "variant_barcode" text,
  "variant_title" text,
  "variant_option_values" jsonb,
  "requires_shipping" boolean DEFAULT true NOT NULL,
  "is_discountable" boolean DEFAULT true NOT NULL,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  "compare_at_unit_price" numeric,
  "raw_compare_at_unit_price" jsonb,
  "unit_price" numeric NOT NULL,
  "raw_unit_price" jsonb NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "product_type_id" text,
  "is_custom_price" boolean DEFAULT false NOT NULL,
  "is_giftcard" boolean DEFAULT false NOT NULL,
  CONSTRAINT "cart_line_item_pkey" PRIMARY KEY (id),
  CONSTRAINT "cart_line_item_unit_price_check" CHECK ((unit_price >= (0)::numeric))
);
CREATE TABLE "cart_line_item_adjustment" (
  "id" text NOT NULL,
  "description" text,
  "promotion_id" text,
  "code" text,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "provider_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "item_id" text,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  CONSTRAINT "cart_line_item_adjustment_pkey" PRIMARY KEY (id),
  CONSTRAINT "cart_line_item_adjustment_check" CHECK ((amount >= (0)::numeric))
);
CREATE TABLE "cart_line_item_tax_line" (
  "id" text NOT NULL,
  "description" text,
  "tax_rate_id" text,
  "code" text NOT NULL,
  "rate" real NOT NULL,
  "provider_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "item_id" text,
  "data" jsonb,
  CONSTRAINT "cart_line_item_tax_line_pkey" PRIMARY KEY (id)
);
CREATE TABLE "cart_payment_collection" (
  "cart_id" varchar(255) NOT NULL,
  "payment_collection_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "cart_payment_collection_pkey" PRIMARY KEY (cart_id, payment_collection_id)
);
CREATE TABLE "cart_promotion" (
  "cart_id" varchar(255) NOT NULL,
  "promotion_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "cart_promotion_pkey" PRIMARY KEY (cart_id, promotion_id)
);
CREATE TABLE "cart_shipping_method" (
  "id" text NOT NULL,
  "cart_id" text NOT NULL,
  "name" text NOT NULL,
  "description" jsonb,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  "shipping_option_id" text,
  "data" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "cart_shipping_method_pkey" PRIMARY KEY (id),
  CONSTRAINT "cart_shipping_method_check" CHECK ((amount >= (0)::numeric))
);
CREATE TABLE "cart_shipping_method_adjustment" (
  "id" text NOT NULL,
  "description" text,
  "promotion_id" text,
  "code" text,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "provider_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "shipping_method_id" text,
  CONSTRAINT "cart_shipping_method_adjustment_pkey" PRIMARY KEY (id)
);
CREATE TABLE "cart_shipping_method_tax_line" (
  "id" text NOT NULL,
  "description" text,
  "tax_rate_id" text,
  "code" text NOT NULL,
  "rate" real NOT NULL,
  "provider_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "shipping_method_id" text,
  "data" jsonb,
  CONSTRAINT "cart_shipping_method_tax_line_pkey" PRIMARY KEY (id)
);
CREATE TABLE "collection_category_assignment" (
  "id" text NOT NULL,
  "collection_id" text NOT NULL,
  "category_id" text NOT NULL,
  "display_order" integer DEFAULT 0 NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "collection_category_assignment_pkey" PRIMARY KEY (id)
);
CREATE TABLE "collection_profile" (
  "id" text NOT NULL,
  "collection_id" text NOT NULL,
  "description" text,
  "cover_image_url" text,
  "mobile_image_url" text,
  "storefront_visible" boolean DEFAULT true NOT NULL,
  "display_order" integer DEFAULT 0 NOT NULL,
  "seo_title" text,
  "seo_description" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "collection_profile_pkey" PRIMARY KEY (id)
);
CREATE TABLE "consent_record" (
  "id" text NOT NULL,
  "consent_id" text NOT NULL,
  "version" integer NOT NULL,
  "preferences" boolean NOT NULL,
  "analytics" boolean NOT NULL,
  "marketing" boolean NOT NULL,
  "decided_at" timestamptz NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "consent_record_pkey" PRIMARY KEY (id)
);
CREATE TABLE "course_payment_request" (
  "id" text NOT NULL,
  "reservation_id" text NOT NULL,
  "type" text NOT NULL,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "party_size" integer NOT NULL,
  "total_price" numeric NOT NULL,
  "raw_total_price" jsonb NOT NULL,
  "payment_collection_id" text,
  "payment_session_id" text,
  "payment_url" text,
  "paid_at" timestamptz,
  "note" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "idoklad_invoice_id" integer,
  "idoklad_invoice_number" text,
  "idoklad_pdf_url" text,
  CONSTRAINT "course_payment_request_pkey" PRIMARY KEY (id),
  CONSTRAINT "course_payment_request_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'paid'::text, 'cancelled'::text, 'refunded'::text, 'failed'::text]))),
  CONSTRAINT "course_payment_request_type_check" CHECK ((type = ANY (ARRAY['supplement'::text, 'refund'::text])))
);
CREATE TABLE "course_reservation" (
  "id" text NOT NULL,
  "term_id" text NOT NULL,
  "customer_id" text,
  "name" text NOT NULL,
  "email" text,
  "phone" text,
  "party_size" integer NOT NULL,
  "pricing_tier" text NOT NULL,
  "total_price" numeric NOT NULL,
  "payment_method" text NOT NULL,
  "payment_status" text DEFAULT 'pending'::text NOT NULL,
  "paid_at" timestamptz,
  "status" text DEFAULT 'active'::text NOT NULL,
  "cancelled_at" timestamptz,
  "source" text DEFAULT 'web'::text NOT NULL,
  "note" text,
  "payment_collection_id" text,
  "payment_session_id" text,
  "provider_transaction_id" text,
  "payment_url" text,
  "idoklad_invoice_id" integer,
  "idoklad_invoice_number" text,
  "idoklad_pdf_url" text,
  "raw_total_price" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "cancel_reason" text,
  "refunded_at" timestamptz,
  "consents" jsonb,
  "cancel_request_status" text,
  "cancel_requested_at" timestamptz,
  "cancel_request_note" text,
  "cancel_decided_at" timestamptz,
  "cancel_decision_note" text,
  "paid_amount" numeric DEFAULT 0 NOT NULL,
  "raw_paid_amount" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "amount_due" numeric DEFAULT 0 NOT NULL,
  "raw_amount_due" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "payment_choice_pending" boolean DEFAULT false NOT NULL,
  "children" integer DEFAULT 0 NOT NULL,
  CONSTRAINT "course_reservation_pkey" PRIMARY KEY (id),
  CONSTRAINT "course_reservation_cancel_reason_check" CHECK (((cancel_reason IS NULL) OR (cancel_reason = ANY (ARRAY['auto_expired'::text, 'manual'::text, 'term_cancelled'::text, 'customer'::text])))),
  CONSTRAINT "course_reservation_party_size_check" CHECK ((party_size >= 1)),
  CONSTRAINT "course_reservation_payment_method_check" CHECK ((payment_method = ANY (ARRAY['online'::text, 'on_site'::text]))),
  CONSTRAINT "course_reservation_payment_status_check" CHECK ((payment_status = ANY (ARRAY['pending'::text, 'paid'::text, 'on_site'::text]))),
  CONSTRAINT "course_reservation_pricing_tier_check" CHECK ((pricing_tier = ANY (ARRAY['single'::text, 'pair'::text, 'group'::text]))),
  CONSTRAINT "course_reservation_source_check" CHECK ((source = ANY (ARRAY['web'::text, 'manual'::text]))),
  CONSTRAINT "course_reservation_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'cancelled'::text]))),
  CONSTRAINT "course_reservation_total_price_check" CHECK ((total_price >= (0)::numeric))
);
CREATE TABLE "course_term" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "location" text NOT NULL,
  "starts_at" timestamptz NOT NULL,
  "duration_minutes" integer,
  "capacity" integer NOT NULL,
  "price_single" numeric NOT NULL,
  "price_two" numeric,
  "group_min" integer,
  "price_group_per_person" numeric,
  "status" text DEFAULT 'draft'::text NOT NULL,
  "note" text,
  "raw_price_single" jsonb NOT NULL,
  "raw_price_two" jsonb,
  "raw_price_group_per_person" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "volume_pricing_enabled" boolean DEFAULT true NOT NULL,
  "price_child" numeric,
  "child_max_age" integer,
  "raw_price_child" jsonb,
  CONSTRAINT "course_term_pkey" PRIMARY KEY (id),
  CONSTRAINT "course_term_capacity_check" CHECK ((capacity >= 1)),
  CONSTRAINT "course_term_group_min_check" CHECK (((group_min IS NULL) OR (group_min >= 2))),
  CONSTRAINT "course_term_price_single_check" CHECK ((price_single >= (0)::numeric)),
  CONSTRAINT "course_term_status_check" CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text, 'cancelled'::text, 'finished'::text])))
);
CREATE TABLE "course_waitlist" (
  "id" text NOT NULL,
  "term_id" text NOT NULL,
  "name" text NOT NULL,
  "email" text NOT NULL,
  "party_size" integer NOT NULL,
  "notified_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "phone" text,
  "note" text,
  "status" text DEFAULT 'waiting'::text NOT NULL,
  "decided_at" timestamptz,
  "decision_note" text,
  "reservation_id" text,
  CONSTRAINT "course_waitlist_pkey" PRIMARY KEY (id),
  CONSTRAINT "course_waitlist_party_size_check" CHECK ((party_size >= 1)),
  CONSTRAINT "course_waitlist_status_check" CHECK ((status = ANY (ARRAY['waiting'::text, 'approved'::text, 'denied'::text])))
);
CREATE TABLE "credit_line" (
  "id" text NOT NULL,
  "cart_id" text NOT NULL,
  "reference" text,
  "reference_id" text,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "credit_line_pkey" PRIMARY KEY (id)
);
CREATE TABLE "currency" (
  "code" text NOT NULL,
  "symbol" text NOT NULL,
  "symbol_native" text NOT NULL,
  "decimal_digits" integer DEFAULT 0 NOT NULL,
  "rounding" numeric DEFAULT 0 NOT NULL,
  "raw_rounding" jsonb NOT NULL,
  "name" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "currency_pkey" PRIMARY KEY (code)
);
CREATE TABLE "customer" (
  "id" text NOT NULL,
  "company_name" text,
  "first_name" text,
  "last_name" text,
  "email" text,
  "phone" text,
  "has_account" boolean DEFAULT false NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "created_by" text,
  CONSTRAINT "customer_pkey" PRIMARY KEY (id)
);
CREATE TABLE "customer_account_holder" (
  "customer_id" varchar(255) NOT NULL,
  "account_holder_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "customer_account_holder_pkey" PRIMARY KEY (customer_id, account_holder_id)
);
CREATE TABLE "customer_address" (
  "id" text NOT NULL,
  "customer_id" text NOT NULL,
  "address_name" text,
  "is_default_shipping" boolean DEFAULT false NOT NULL,
  "is_default_billing" boolean DEFAULT false NOT NULL,
  "company" text,
  "first_name" text,
  "last_name" text,
  "address_1" text,
  "address_2" text,
  "city" text,
  "country_code" text,
  "province" text,
  "postal_code" text,
  "phone" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "customer_address_pkey" PRIMARY KEY (id)
);
CREATE TABLE "customer_group" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "metadata" jsonb,
  "created_by" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "customer_group_pkey" PRIMARY KEY (id)
);
CREATE TABLE "customer_group_customer" (
  "id" text NOT NULL,
  "customer_id" text NOT NULL,
  "customer_group_id" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "created_by" text,
  "deleted_at" timestamptz,
  CONSTRAINT "customer_group_customer_pkey" PRIMARY KEY (id)
);
CREATE TABLE "customer_photo" (
  "id" text NOT NULL,
  "customer_id" text NOT NULL,
  "file_id" text NOT NULL,
  "url" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "customer_photo_pkey" PRIMARY KEY (id)
);
CREATE TABLE "email_opt_out" (
  "id" text NOT NULL,
  "email" text NOT NULL,
  "kind" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "email_opt_out_pkey" PRIMARY KEY (id)
);
CREATE TABLE "fulfillment" (
  "id" text NOT NULL,
  "location_id" text NOT NULL,
  "packed_at" timestamptz,
  "shipped_at" timestamptz,
  "delivered_at" timestamptz,
  "canceled_at" timestamptz,
  "data" jsonb,
  "provider_id" text,
  "shipping_option_id" text,
  "metadata" jsonb,
  "delivery_address_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "marked_shipped_by" text,
  "created_by" text,
  "requires_shipping" boolean DEFAULT true NOT NULL,
  CONSTRAINT "fulfillment_pkey" PRIMARY KEY (id)
);
CREATE TABLE "fulfillment_address" (
  "id" text NOT NULL,
  "company" text,
  "first_name" text,
  "last_name" text,
  "address_1" text,
  "address_2" text,
  "city" text,
  "country_code" text,
  "province" text,
  "postal_code" text,
  "phone" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "fulfillment_address_pkey" PRIMARY KEY (id)
);
CREATE TABLE "fulfillment_item" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "sku" text NOT NULL,
  "barcode" text NOT NULL,
  "quantity" numeric NOT NULL,
  "raw_quantity" jsonb NOT NULL,
  "line_item_id" text,
  "inventory_item_id" text,
  "fulfillment_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "fulfillment_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "fulfillment_label" (
  "id" text NOT NULL,
  "tracking_number" text NOT NULL,
  "tracking_url" text NOT NULL,
  "label_url" text NOT NULL,
  "fulfillment_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "fulfillment_label_pkey" PRIMARY KEY (id)
);
CREATE TABLE "fulfillment_provider" (
  "id" text NOT NULL,
  "is_enabled" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "fulfillment_provider_pkey" PRIMARY KEY (id)
);
CREATE TABLE "fulfillment_set" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "type" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "fulfillment_set_pkey" PRIMARY KEY (id)
);
CREATE TABLE "geo_zone" (
  "id" text NOT NULL,
  "type" text DEFAULT 'country'::text NOT NULL,
  "country_code" text NOT NULL,
  "province_code" text,
  "city" text,
  "service_zone_id" text NOT NULL,
  "postal_expression" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "geo_zone_pkey" PRIMARY KEY (id),
  CONSTRAINT "geo_zone_type_check" CHECK ((type = ANY (ARRAY['country'::text, 'province'::text, 'city'::text, 'zip'::text])))
);
CREATE TABLE "gift_voucher" (
  "id" text NOT NULL,
  "code" text NOT NULL,
  "kind" text DEFAULT 'physical'::text NOT NULL,
  "initial_value" integer NOT NULL,
  "balance" integer NOT NULL,
  "currency_code" text DEFAULT 'czk'::text NOT NULL,
  "valid_until" timestamptz NOT NULL,
  "recipient_name" text,
  "recipient_email" text,
  "dedication" text,
  "buyer_name" text NOT NULL,
  "buyer_email" text,
  "buyer_phone" text,
  "note" text,
  "payment_method" text NOT NULL,
  "payment_status" text DEFAULT 'pending'::text NOT NULL,
  "paid_at" timestamptz,
  "payment_collection_id" text,
  "payment_session_id" text,
  "payment_url" text,
  "order_id" text,
  "status" text DEFAULT 'active'::text NOT NULL,
  "cancelled_at" timestamptz,
  "sent_at" timestamptz,
  "sent_to" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "order_line_item_id" text,
  "promotion_id" text,
  "refunded_at" timestamptz,
  "refund_note" text,
  CONSTRAINT "gift_voucher_pkey" PRIMARY KEY (id),
  CONSTRAINT "gift_voucher_kind_check" CHECK ((kind = ANY (ARRAY['physical'::text, 'electronic'::text]))),
  CONSTRAINT "gift_voucher_payment_method_check" CHECK ((payment_method = ANY (ARRAY['cash'::text, 'transfer'::text, 'comgate'::text, 'order'::text]))),
  CONSTRAINT "gift_voucher_payment_status_check" CHECK ((payment_status = ANY (ARRAY['pending'::text, 'paid'::text]))),
  CONSTRAINT "gift_voucher_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'cancelled'::text])))
);
CREATE TABLE "gift_voucher_redemption" (
  "id" text NOT NULL,
  "voucher_id" text NOT NULL,
  "amount" integer NOT NULL,
  "order_id" text,
  "note" text,
  "reversed_at" timestamptz,
  "reverse_note" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "gift_voucher_redemption_pkey" PRIMARY KEY (id)
);
CREATE TABLE "image" (
  "id" text NOT NULL,
  "url" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "rank" integer DEFAULT 0 NOT NULL,
  "product_id" text NOT NULL,
  CONSTRAINT "image_pkey" PRIMARY KEY (id)
);
CREATE TABLE "inventory_item" (
  "id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "sku" text,
  "origin_country" text,
  "hs_code" text,
  "mid_code" text,
  "material" text,
  "weight" integer,
  "length" integer,
  "height" integer,
  "width" integer,
  "requires_shipping" boolean DEFAULT true NOT NULL,
  "description" text,
  "title" text,
  "thumbnail" text,
  "metadata" jsonb,
  CONSTRAINT "inventory_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "inventory_level" (
  "id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "inventory_item_id" text NOT NULL,
  "location_id" text NOT NULL,
  "stocked_quantity" numeric DEFAULT 0 NOT NULL,
  "reserved_quantity" numeric DEFAULT 0 NOT NULL,
  "incoming_quantity" numeric DEFAULT 0 NOT NULL,
  "metadata" jsonb,
  "raw_stocked_quantity" jsonb,
  "raw_reserved_quantity" jsonb,
  "raw_incoming_quantity" jsonb,
  CONSTRAINT "inventory_level_pkey" PRIMARY KEY (id)
);
CREATE TABLE "invite" (
  "id" text NOT NULL,
  "email" text NOT NULL,
  "accepted" boolean DEFAULT false NOT NULL,
  "token" text NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "invite_pkey" PRIMARY KEY (id)
);
CREATE TABLE "invite_rbac_role" (
  "invite_id" varchar(255) NOT NULL,
  "rbac_role_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "invite_rbac_role_pkey" PRIMARY KEY (invite_id, rbac_role_id)
);
CREATE TABLE "layout_configuration" (
  "id" text NOT NULL,
  "zone" text NOT NULL,
  "user_id" text,
  "is_system_default" boolean DEFAULT false NOT NULL,
  "configuration" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "layout_configuration_pkey" PRIMARY KEY (id)
);
CREATE TABLE "link_module_migrations" (
  "id" integer DEFAULT nextval('link_module_migrations_id_seq'::regclass) NOT NULL,
  "table_name" varchar(255) NOT NULL,
  "link_descriptor" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "link_module_migrations_table_name_key" UNIQUE (table_name),
  CONSTRAINT "link_module_migrations_pkey" PRIMARY KEY (id)
);
CREATE TABLE "location_fulfillment_provider" (
  "stock_location_id" varchar(255) NOT NULL,
  "fulfillment_provider_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "location_fulfillment_provider_pkey" PRIMARY KEY (stock_location_id, fulfillment_provider_id)
);
CREATE TABLE "location_fulfillment_set" (
  "stock_location_id" varchar(255) NOT NULL,
  "fulfillment_set_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "location_fulfillment_set_pkey" PRIMARY KEY (stock_location_id, fulfillment_set_id)
);
CREATE TABLE "merchant_order_state" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "stage" text DEFAULT 'received'::text NOT NULL,
  "requires_attention" boolean DEFAULT false NOT NULL,
  "attention_reason" text,
  "stage_changed_at" timestamptz,
  "stage_changed_by" text,
  "internal_note" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "stage_history" jsonb DEFAULT '[]'::jsonb NOT NULL,
  CONSTRAINT "merchant_order_state_pkey" PRIMARY KEY (id),
  CONSTRAINT "merchant_order_state_stage_check" CHECK ((stage = ANY (ARRAY['received'::text, 'working'::text, 'shipping'::text, 'shipped'::text, 'payment_problem'::text, 'cancelled'::text])))
);
CREATE TABLE "mikro_orm_migrations" (
  "id" integer DEFAULT nextval('mikro_orm_migrations_id_seq'::regclass) NOT NULL,
  "name" varchar(255),
  "executed_at" timestamptz DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mikro_orm_migrations_pkey" PRIMARY KEY (id)
);
CREATE TABLE "navod_klip" (
  "id" text NOT NULL,
  "key" text NOT NULL,
  "area" text NOT NULL,
  "url" text NOT NULL,
  "file_id" text,
  "width" integer,
  "height" integer,
  "bytes" integer,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "navod_klip_pkey" PRIMARY KEY (id)
);
CREATE TABLE "newsletter_campaign" (
  "id" text NOT NULL,
  "subject" text NOT NULL,
  "preheader" text,
  "blocks" jsonb,
  "campaign_key" text NOT NULL,
  "recipients" integer DEFAULT 0,
  "sent_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "status" text DEFAULT 'sent'::text NOT NULL,
  "tag" text,
  CONSTRAINT "newsletter_campaign_pkey" PRIMARY KEY (id)
);
CREATE TABLE "newsletter_event" (
  "id" text NOT NULL,
  "campaign_key" text,
  "email" text NOT NULL,
  "type" text NOT NULL,
  "url" text,
  "dedupe_key" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "newsletter_event_pkey" PRIMARY KEY (id)
);
CREATE TABLE "newsletter_subscriber" (
  "id" text NOT NULL,
  "email" text NOT NULL,
  "source" text,
  "subscribed_at" timestamptz NOT NULL,
  "unsubscribed_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "confirmed_at" timestamptz,
  "suppressed_reason" text,
  CONSTRAINT "newsletter_subscriber_pkey" PRIMARY KEY (id)
);
CREATE TABLE "notification" (
  "id" text NOT NULL,
  "to" text NOT NULL,
  "channel" text NOT NULL,
  "template" text,
  "data" jsonb,
  "trigger_type" text,
  "resource_id" text,
  "resource_type" text,
  "receiver_id" text,
  "original_notification_id" text,
  "idempotency_key" text,
  "external_id" text,
  "provider_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "from" text,
  "provider_data" jsonb,
  CONSTRAINT "notification_pkey" PRIMARY KEY (id),
  CONSTRAINT "notification_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'success'::text, 'failure'::text])))
);
CREATE TABLE "notification_provider" (
  "id" text NOT NULL,
  "handle" text NOT NULL,
  "name" text NOT NULL,
  "is_enabled" boolean DEFAULT true NOT NULL,
  "channels" text[] DEFAULT '{}'::text[] NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "notification_provider_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order" (
  "id" text NOT NULL,
  "region_id" text,
  "display_id" integer DEFAULT nextval('order_display_id_seq'::regclass),
  "customer_id" text,
  "version" integer DEFAULT 1 NOT NULL,
  "sales_channel_id" text,
  "status" "order_status_enum" DEFAULT 'pending'::order_status_enum NOT NULL,
  "is_draft_order" boolean DEFAULT false NOT NULL,
  "email" text,
  "currency_code" text NOT NULL,
  "shipping_address_id" text,
  "billing_address_id" text,
  "no_notification" boolean,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "canceled_at" timestamptz,
  "custom_display_id" text,
  "locale" text,
  CONSTRAINT "order_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_address" (
  "id" text NOT NULL,
  "customer_id" text,
  "company" text,
  "first_name" text,
  "last_name" text,
  "address_1" text,
  "address_2" text,
  "city" text,
  "country_code" text,
  "province" text,
  "postal_code" text,
  "phone" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_address_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_cart" (
  "order_id" varchar(255) NOT NULL,
  "cart_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_cart_pkey" PRIMARY KEY (order_id, cart_id)
);
CREATE TABLE "order_change" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "version" integer NOT NULL,
  "description" text,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "internal_note" text,
  "created_by" text,
  "requested_by" text,
  "requested_at" timestamptz,
  "confirmed_by" text,
  "confirmed_at" timestamptz,
  "declined_by" text,
  "declined_reason" text,
  "metadata" jsonb,
  "declined_at" timestamptz,
  "canceled_by" text,
  "canceled_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "change_type" text,
  "deleted_at" timestamptz,
  "return_id" text,
  "claim_id" text,
  "exchange_id" text,
  "carry_over_promotions" boolean,
  CONSTRAINT "order_change_pkey" PRIMARY KEY (id),
  CONSTRAINT "order_change_status_check" CHECK ((status = ANY (ARRAY['confirmed'::text, 'declined'::text, 'requested'::text, 'pending'::text, 'canceled'::text])))
);
CREATE TABLE "order_change_action" (
  "id" text NOT NULL,
  "order_id" text,
  "version" integer,
  "ordering" bigint DEFAULT nextval('order_change_action_ordering_seq'::regclass) NOT NULL,
  "order_change_id" text,
  "reference" text,
  "reference_id" text,
  "action" text NOT NULL,
  "details" jsonb,
  "amount" numeric,
  "raw_amount" jsonb,
  "internal_note" text,
  "applied" boolean DEFAULT false NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "return_id" text,
  "claim_id" text,
  "exchange_id" text,
  CONSTRAINT "order_change_action_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_claim" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "return_id" text,
  "order_version" integer NOT NULL,
  "display_id" integer DEFAULT nextval('order_claim_display_id_seq'::regclass) NOT NULL,
  "type" "order_claim_type_enum" NOT NULL,
  "no_notification" boolean,
  "refund_amount" numeric,
  "raw_refund_amount" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "canceled_at" timestamptz,
  "created_by" text,
  CONSTRAINT "order_claim_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_claim_item" (
  "id" text NOT NULL,
  "claim_id" text NOT NULL,
  "item_id" text NOT NULL,
  "is_additional_item" boolean DEFAULT false NOT NULL,
  "reason" "claim_reason_enum",
  "quantity" numeric NOT NULL,
  "raw_quantity" jsonb NOT NULL,
  "note" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_claim_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_claim_item_image" (
  "id" text NOT NULL,
  "claim_item_id" text NOT NULL,
  "url" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_claim_item_image_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_credit_line" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "reference" text,
  "reference_id" text,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "order_credit_line_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_exchange" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "return_id" text,
  "order_version" integer NOT NULL,
  "display_id" integer DEFAULT nextval('order_exchange_display_id_seq'::regclass) NOT NULL,
  "no_notification" boolean,
  "allow_backorder" boolean DEFAULT false NOT NULL,
  "difference_due" numeric,
  "raw_difference_due" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "canceled_at" timestamptz,
  "created_by" text,
  CONSTRAINT "order_exchange_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_exchange_item" (
  "id" text NOT NULL,
  "exchange_id" text NOT NULL,
  "item_id" text NOT NULL,
  "quantity" numeric NOT NULL,
  "raw_quantity" jsonb NOT NULL,
  "note" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_exchange_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_fulfillment" (
  "order_id" varchar(255) NOT NULL,
  "fulfillment_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_fulfillment_pkey" PRIMARY KEY (order_id, fulfillment_id)
);
CREATE TABLE "order_item" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "version" integer NOT NULL,
  "item_id" text NOT NULL,
  "quantity" numeric NOT NULL,
  "raw_quantity" jsonb NOT NULL,
  "fulfilled_quantity" numeric NOT NULL,
  "raw_fulfilled_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "shipped_quantity" numeric NOT NULL,
  "raw_shipped_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "return_requested_quantity" numeric NOT NULL,
  "raw_return_requested_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "return_received_quantity" numeric NOT NULL,
  "raw_return_received_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "return_dismissed_quantity" numeric NOT NULL,
  "raw_return_dismissed_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "written_off_quantity" numeric NOT NULL,
  "raw_written_off_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "delivered_quantity" numeric DEFAULT 0 NOT NULL,
  "raw_delivered_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "unit_price" numeric,
  "raw_unit_price" jsonb,
  "compare_at_unit_price" numeric,
  "raw_compare_at_unit_price" jsonb,
  CONSTRAINT "order_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_line_item" (
  "id" text NOT NULL,
  "totals_id" text,
  "title" text NOT NULL,
  "subtitle" text,
  "thumbnail" text,
  "variant_id" text,
  "product_id" text,
  "product_title" text,
  "product_description" text,
  "product_subtitle" text,
  "product_type" text,
  "product_collection" text,
  "product_handle" text,
  "variant_sku" text,
  "variant_barcode" text,
  "variant_title" text,
  "variant_option_values" jsonb,
  "requires_shipping" boolean DEFAULT true NOT NULL,
  "is_discountable" boolean DEFAULT true NOT NULL,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  "compare_at_unit_price" numeric,
  "raw_compare_at_unit_price" jsonb,
  "unit_price" numeric NOT NULL,
  "raw_unit_price" jsonb NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "is_custom_price" boolean DEFAULT false NOT NULL,
  "product_type_id" text,
  "is_giftcard" boolean DEFAULT false NOT NULL,
  CONSTRAINT "order_line_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_line_item_adjustment" (
  "id" text NOT NULL,
  "description" text,
  "promotion_id" text,
  "code" text,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "provider_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "item_id" text NOT NULL,
  "deleted_at" timestamptz,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "order_line_item_adjustment_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_line_item_tax_line" (
  "id" text NOT NULL,
  "description" text,
  "tax_rate_id" text,
  "code" text NOT NULL,
  "rate" numeric NOT NULL,
  "raw_rate" jsonb NOT NULL,
  "provider_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "item_id" text NOT NULL,
  "deleted_at" timestamptz,
  "metadata" jsonb,
  "data" jsonb,
  CONSTRAINT "order_line_item_tax_line_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_payment_collection" (
  "order_id" varchar(255) NOT NULL,
  "payment_collection_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_payment_collection_pkey" PRIMARY KEY (order_id, payment_collection_id)
);
CREATE TABLE "order_promotion" (
  "order_id" varchar(255) NOT NULL,
  "promotion_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_promotion_pkey" PRIMARY KEY (order_id, promotion_id)
);
CREATE TABLE "order_shipping" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "version" integer NOT NULL,
  "shipping_method_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "return_id" text,
  "claim_id" text,
  "exchange_id" text,
  CONSTRAINT "order_shipping_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_shipping_method" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "description" jsonb,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  "shipping_option_id" text,
  "data" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "is_custom_amount" boolean DEFAULT false NOT NULL,
  CONSTRAINT "order_shipping_method_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_shipping_method_adjustment" (
  "id" text NOT NULL,
  "description" text,
  "promotion_id" text,
  "code" text,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "provider_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "shipping_method_id" text NOT NULL,
  "deleted_at" timestamptz,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "order_shipping_method_adjustment_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_shipping_method_tax_line" (
  "id" text NOT NULL,
  "description" text,
  "tax_rate_id" text,
  "code" text NOT NULL,
  "rate" numeric NOT NULL,
  "raw_rate" jsonb NOT NULL,
  "provider_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "shipping_method_id" text NOT NULL,
  "deleted_at" timestamptz,
  "metadata" jsonb,
  "data" jsonb,
  CONSTRAINT "order_shipping_method_tax_line_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_summary" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "totals" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "order_summary_pkey" PRIMARY KEY (id)
);
CREATE TABLE "order_transaction" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "currency_code" text NOT NULL,
  "reference" text,
  "reference_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "return_id" text,
  "claim_id" text,
  "exchange_id" text,
  CONSTRAINT "order_transaction_pkey" PRIMARY KEY (id)
);
CREATE TABLE "parcel_tracking" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "carrier" text DEFAULT 'ceska-posta'::text NOT NULL,
  "parcel_code" text NOT NULL,
  "service_code" text,
  "phase" text DEFAULT 'label'::text NOT NULL,
  "events" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "handed_over_at" timestamptz,
  "stored_at" timestamptz,
  "delivered_at" timestamptz,
  "returned_at" timestamptz,
  "last_state_id" text,
  "last_state_text" text,
  "last_checked_at" timestamptz,
  "check_count" integer DEFAULT 0 NOT NULL,
  "done" boolean DEFAULT false NOT NULL,
  "note" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "parcel_tracking_pkey" PRIMARY KEY (id),
  CONSTRAINT "parcel_tracking_phase_check" CHECK ((phase = ANY (ARRAY['label'::text, 'handed_over'::text, 'in_transit'::text, 'stored'::text, 'delivered'::text, 'returned'::text, 'problem'::text])))
);
CREATE TABLE "payment" (
  "id" text NOT NULL,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "currency_code" text NOT NULL,
  "provider_id" text NOT NULL,
  "data" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "captured_at" timestamptz,
  "canceled_at" timestamptz,
  "payment_collection_id" text NOT NULL,
  "payment_session_id" text NOT NULL,
  "metadata" jsonb,
  CONSTRAINT "payment_pkey" PRIMARY KEY (id)
);
CREATE TABLE "payment_collection" (
  "id" text NOT NULL,
  "currency_code" text NOT NULL,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "authorized_amount" numeric,
  "raw_authorized_amount" jsonb,
  "captured_amount" numeric,
  "raw_captured_amount" jsonb,
  "refunded_amount" numeric,
  "raw_refunded_amount" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "completed_at" timestamptz,
  "status" text DEFAULT 'not_paid'::text NOT NULL,
  "metadata" jsonb,
  CONSTRAINT "payment_collection_pkey" PRIMARY KEY (id),
  CONSTRAINT "payment_collection_status_check" CHECK ((status = ANY (ARRAY['not_paid'::text, 'awaiting'::text, 'authorized'::text, 'partially_authorized'::text, 'canceled'::text, 'failed'::text, 'partially_captured'::text, 'completed'::text])))
);
CREATE TABLE "payment_collection_payment_providers" (
  "payment_collection_id" text NOT NULL,
  "payment_provider_id" text NOT NULL,
  CONSTRAINT "payment_collection_payment_providers_pkey" PRIMARY KEY (payment_collection_id, payment_provider_id)
);
CREATE TABLE "payment_provider" (
  "id" text NOT NULL,
  "is_enabled" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "payment_provider_pkey" PRIMARY KEY (id)
);
CREATE TABLE "payment_session" (
  "id" text NOT NULL,
  "currency_code" text NOT NULL,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "provider_id" text NOT NULL,
  "data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "context" jsonb,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "authorized_at" timestamptz,
  "payment_collection_id" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "payment_session_pkey" PRIMARY KEY (id),
  CONSTRAINT "payment_session_status_check" CHECK ((status = ANY (ARRAY['authorized'::text, 'captured'::text, 'pending'::text, 'requires_more'::text, 'error'::text, 'canceled'::text, 'pending_authorization'::text])))
);
CREATE TABLE "price" (
  "id" text NOT NULL,
  "title" text,
  "price_set_id" text NOT NULL,
  "currency_code" text NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "rules_count" integer DEFAULT 0,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "price_list_id" text,
  "amount" numeric NOT NULL,
  "min_quantity" numeric,
  "max_quantity" numeric,
  "raw_min_quantity" jsonb,
  "raw_max_quantity" jsonb,
  CONSTRAINT "price_pkey" PRIMARY KEY (id)
);
CREATE TABLE "price_history_entry" (
  "id" text NOT NULL,
  "variant_id" text NOT NULL,
  "currency_code" text NOT NULL,
  "kind" text NOT NULL,
  "amount" numeric NOT NULL,
  "price_list_id" text,
  "recorded_on" text NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "price_history_entry_pkey" PRIMARY KEY (id),
  CONSTRAINT "price_history_entry_kind_check" CHECK ((kind = ANY (ARRAY['base'::text, 'sale'::text])))
);
CREATE TABLE "price_list" (
  "id" text NOT NULL,
  "status" text DEFAULT 'draft'::text NOT NULL,
  "starts_at" timestamptz,
  "ends_at" timestamptz,
  "rules_count" integer DEFAULT 0,
  "title" text NOT NULL,
  "description" text NOT NULL,
  "type" text DEFAULT 'sale'::text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "metadata" jsonb,
  CONSTRAINT "price_list_pkey" PRIMARY KEY (id),
  CONSTRAINT "price_list_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'draft'::text]))),
  CONSTRAINT "price_list_type_check" CHECK ((type = ANY (ARRAY['sale'::text, 'override'::text])))
);
CREATE TABLE "price_list_rule" (
  "id" text NOT NULL,
  "price_list_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "value" jsonb,
  "attribute" text DEFAULT ''::text NOT NULL,
  CONSTRAINT "price_list_rule_pkey" PRIMARY KEY (id)
);
CREATE TABLE "price_preference" (
  "id" text NOT NULL,
  "attribute" text NOT NULL,
  "value" text,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "price_preference_pkey" PRIMARY KEY (id)
);
CREATE TABLE "price_rule" (
  "id" text NOT NULL,
  "value" text NOT NULL,
  "priority" integer DEFAULT 0 NOT NULL,
  "price_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "attribute" text DEFAULT ''::text NOT NULL,
  "operator" text DEFAULT 'eq'::text NOT NULL,
  CONSTRAINT "price_rule_pkey" PRIMARY KEY (id),
  CONSTRAINT "price_rule_operator_check" CHECK ((operator = ANY (ARRAY['gte'::text, 'lte'::text, 'gt'::text, 'lt'::text, 'eq'::text])))
);
CREATE TABLE "price_set" (
  "id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "price_set_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "handle" text NOT NULL,
  "subtitle" text,
  "description" text,
  "is_giftcard" boolean DEFAULT false NOT NULL,
  "status" text DEFAULT 'draft'::text NOT NULL,
  "thumbnail" text,
  "weight" real,
  "length" real,
  "height" real,
  "width" real,
  "origin_country" text,
  "hs_code" text,
  "mid_code" text,
  "material" text,
  "collection_id" text,
  "type_id" text,
  "discountable" boolean DEFAULT true NOT NULL,
  "external_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "metadata" jsonb,
  CONSTRAINT "product_pkey" PRIMARY KEY (id),
  CONSTRAINT "product_status_check" CHECK ((status = ANY (ARRAY['draft'::text, 'proposed'::text, 'published'::text, 'rejected'::text])))
);
CREATE TABLE "product_category" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "description" text DEFAULT ''::text NOT NULL,
  "handle" text NOT NULL,
  "mpath" text NOT NULL,
  "is_active" boolean DEFAULT false NOT NULL,
  "is_internal" boolean DEFAULT false NOT NULL,
  "rank" integer DEFAULT 0 NOT NULL,
  "parent_category_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "metadata" jsonb,
  "external_id" text,
  CONSTRAINT "product_category_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_category_product" (
  "product_id" text NOT NULL,
  "product_category_id" text NOT NULL,
  CONSTRAINT "product_category_product_pkey" PRIMARY KEY (product_id, product_category_id)
);
CREATE TABLE "product_collection" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "handle" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "external_id" text,
  CONSTRAINT "product_collection_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_option" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "is_exclusive" boolean DEFAULT false NOT NULL,
  CONSTRAINT "product_option_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_option_value" (
  "id" text NOT NULL,
  "value" text NOT NULL,
  "option_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "rank" integer,
  CONSTRAINT "product_option_value_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_product_option" (
  "id" text NOT NULL,
  "product_id" text NOT NULL,
  "product_option_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "product_product_option_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_product_option_value" (
  "id" text NOT NULL,
  "product_product_option_id" text NOT NULL,
  "product_option_value_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "product_product_option_value_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_production_profile" (
  "id" text NOT NULL,
  "product_id" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "specification_required" boolean DEFAULT true NOT NULL,
  "specification_prompt" text,
  "production_time_min_days" integer DEFAULT 14 NOT NULL,
  "production_time_max_days" integer DEFAULT 42 NOT NULL,
  "default_deposit_percentage" integer DEFAULT 25 NOT NULL,
  "contact_customer_after_order" boolean DEFAULT true NOT NULL,
  "allow_final_price_adjustment" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "allow_full_prepayment" boolean DEFAULT true NOT NULL,
  CONSTRAINT "product_production_profile_pkey" PRIMARY KEY (id),
  CONSTRAINT "product_production_profile_days_check" CHECK (((production_time_min_days >= 0) AND (production_time_max_days >= production_time_min_days))),
  CONSTRAINT "product_production_profile_default_deposit_percentage_check" CHECK (((default_deposit_percentage >= 1) AND (default_deposit_percentage <= 50))),
  CONSTRAINT "product_production_profile_deposit_check" CHECK (((default_deposit_percentage >= 0) AND (default_deposit_percentage <= 100)))
);
CREATE TABLE "product_sales_channel" (
  "product_id" varchar(255) NOT NULL,
  "sales_channel_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "product_sales_channel_pkey" PRIMARY KEY (product_id, sales_channel_id)
);
CREATE TABLE "product_shipping_profile" (
  "product_id" varchar(255) NOT NULL,
  "shipping_profile_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "product_shipping_profile_pkey" PRIMARY KEY (product_id, shipping_profile_id)
);
CREATE TABLE "product_tag" (
  "id" text NOT NULL,
  "value" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "external_id" text,
  CONSTRAINT "product_tag_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_tags" (
  "product_id" text NOT NULL,
  "product_tag_id" text NOT NULL,
  CONSTRAINT "product_tags_pkey" PRIMARY KEY (product_id, product_tag_id)
);
CREATE TABLE "product_type" (
  "id" text NOT NULL,
  "value" text NOT NULL,
  "metadata" json,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "external_id" text,
  CONSTRAINT "product_type_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_variant" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "sku" text,
  "barcode" text,
  "ean" text,
  "upc" text,
  "allow_backorder" boolean DEFAULT false NOT NULL,
  "manage_inventory" boolean DEFAULT true NOT NULL,
  "hs_code" text,
  "origin_country" text,
  "mid_code" text,
  "material" text,
  "weight" real,
  "length" real,
  "height" real,
  "width" real,
  "metadata" jsonb,
  "variant_rank" integer DEFAULT 0,
  "product_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "thumbnail" text,
  CONSTRAINT "product_variant_pkey" PRIMARY KEY (id)
);
CREATE TABLE "product_variant_inventory_item" (
  "variant_id" varchar(255) NOT NULL,
  "inventory_item_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "required_quantity" integer DEFAULT 1 NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "product_variant_inventory_item_pkey" PRIMARY KEY (variant_id, inventory_item_id)
);
CREATE TABLE "product_variant_option" (
  "variant_id" text NOT NULL,
  "option_value_id" text NOT NULL,
  CONSTRAINT "product_variant_option_pkey" PRIMARY KEY (variant_id, option_value_id)
);
CREATE TABLE "product_variant_price_set" (
  "variant_id" varchar(255) NOT NULL,
  "price_set_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "product_variant_price_set_pkey" PRIMARY KEY (variant_id, price_set_id)
);
CREATE TABLE "product_variant_product_image" (
  "id" text NOT NULL,
  "variant_id" text NOT NULL,
  "image_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "product_variant_product_image_pkey" PRIMARY KEY (id)
);
CREATE TABLE "production_note" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "text" text,
  "image_url" text,
  "visible_to_customer" boolean DEFAULT false NOT NULL,
  "created_by" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "batch_id" text,
  "images" jsonb,
  "production_order_id" text,
  CONSTRAINT "production_note_pkey" PRIMARY KEY (id)
);
CREATE TABLE "production_order" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "stage" text DEFAULT 'specification_pending'::text NOT NULL,
  "deposit_percentage" integer NOT NULL,
  "agreed_total" numeric,
  "currency_code" text NOT NULL,
  "estimated_completion_at" timestamptz,
  "specification_confirmed_at" timestamptz,
  "production_started_at" timestamptz,
  "production_completed_at" timestamptz,
  "balance_requested_at" timestamptz,
  "customer_note" text,
  "internal_note" text,
  "raw_agreed_total" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "original_total" numeric DEFAULT 0 NOT NULL,
  "raw_original_total" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "final_total_confirmed_at" timestamptz,
  "ready_to_ship_at" timestamptz,
  "completed_at" timestamptz,
  "surcharge" numeric,
  "raw_surcharge" jsonb,
  "deposit_refunded" numeric,
  "raw_deposit_refunded" jsonb,
  "deposit_refunded_at" timestamptz,
  "cancelled_at" timestamptz,
  "production_start_notified_at" timestamptz,
  "production_start_email_id" text,
  "cancelled_by" text,
  "cancellation_phase" text,
  "cancellation_refund_amount" numeric,
  "raw_cancellation_refund_amount" jsonb,
  "deposit_amount" numeric,
  "raw_deposit_amount" jsonb,
  "confirmation_pdf_key" text,
  "confirmation_pdf_sha256" text,
  "confirmation_pdf_url" text,
  "confirmation_sent_at" timestamptz,
  "confirmation_terms_version" text,
  "line_item_id" text,
  "line_title" text,
  "line_quantity" numeric,
  "raw_line_quantity" jsonb,
  "line_total" numeric,
  "raw_line_total" jsonb,
  "order_extras_paid" numeric,
  "raw_order_extras_paid" jsonb,
  "shipping_total" numeric,
  "raw_shipping_total" jsonb,
  "packaging_total" numeric,
  "raw_packaging_total" jsonb,
  CONSTRAINT "production_order_pkey" PRIMARY KEY (id),
  CONSTRAINT "production_order_cancellation_phase_check" CHECK (((cancellation_phase IS NULL) OR (cancellation_phase = ANY (ARRAY['before_production'::text, 'after_production'::text])))),
  CONSTRAINT "production_order_cancelled_by_check" CHECK (((cancelled_by IS NULL) OR (cancelled_by = ANY (ARRAY['customer'::text, 'seller'::text])))),
  CONSTRAINT "production_order_deposit_check" CHECK (((deposit_percentage >= 0) AND (deposit_percentage <= 100))),
  CONSTRAINT "production_order_deposit_percentage_check" CHECK (((deposit_percentage >= 1) AND (deposit_percentage <= 50))),
  CONSTRAINT "production_order_stage_check" CHECK ((stage = ANY (ARRAY['specification_pending'::text, 'confirmed'::text, 'in_production'::text, 'awaiting_balance'::text, 'ready_to_ship'::text, 'completed'::text, 'cancelled'::text])))
);
CREATE TABLE "production_payment_request" (
  "id" text NOT NULL,
  "type" text NOT NULL,
  "status" text DEFAULT 'draft'::text NOT NULL,
  "amount" numeric NOT NULL,
  "currency_code" text NOT NULL,
  "payment_collection_id" text,
  "payment_session_id" text,
  "idempotency_key" text NOT NULL,
  "sent_at" timestamptz,
  "paid_at" timestamptz,
  "expires_at" timestamptz,
  "production_order_id" text NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "provider_transaction_id" text,
  "payment_url" text,
  "selected_method" text,
  "provider_status" text,
  "provider_error_reason" text,
  "create_state" text DEFAULT 'not_started'::text NOT NULL,
  "notification_sent_at" timestamptz,
  "last_checked_at" timestamptz,
  CONSTRAINT "production_payment_request_pkey" PRIMARY KEY (id),
  CONSTRAINT "production_payment_request_amount_check" CHECK ((amount > (0)::numeric)),
  CONSTRAINT "production_payment_request_create_state_check" CHECK ((create_state = ANY (ARRAY['not_started'::text, 'creating'::text, 'created'::text, 'unknown'::text, 'failed'::text]))),
  CONSTRAINT "production_payment_request_status_check" CHECK ((status = ANY (ARRAY['draft'::text, 'pending'::text, 'sent'::text, 'paid'::text, 'failed'::text, 'expired'::text, 'cancelled'::text]))),
  CONSTRAINT "production_payment_request_type_check" CHECK ((type = ANY (ARRAY['deposit'::text, 'balance'::text])))
);
CREATE TABLE "promotion" (
  "id" text NOT NULL,
  "code" text NOT NULL,
  "campaign_id" text,
  "is_automatic" boolean DEFAULT false NOT NULL,
  "type" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "status" text DEFAULT 'draft'::text NOT NULL,
  "is_tax_inclusive" boolean DEFAULT false NOT NULL,
  "limit" integer,
  "used" integer DEFAULT 0 NOT NULL,
  "metadata" jsonb,
  CONSTRAINT "promotion_pkey" PRIMARY KEY (id),
  CONSTRAINT "promotion_status_check" CHECK ((status = ANY (ARRAY['draft'::text, 'active'::text, 'inactive'::text]))),
  CONSTRAINT "promotion_type_check" CHECK ((type = ANY (ARRAY['standard'::text, 'buyget'::text])))
);
CREATE TABLE "promotion_application_method" (
  "id" text NOT NULL,
  "value" numeric,
  "raw_value" jsonb,
  "max_quantity" integer,
  "apply_to_quantity" integer,
  "buy_rules_min_quantity" integer,
  "type" text NOT NULL,
  "target_type" text NOT NULL,
  "allocation" text,
  "promotion_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "currency_code" text,
  CONSTRAINT "promotion_application_method_pkey" PRIMARY KEY (id),
  CONSTRAINT "promotion_application_method_allocation_check" CHECK ((allocation = ANY (ARRAY['each'::text, 'across'::text, 'once'::text]))),
  CONSTRAINT "promotion_application_method_target_type_check" CHECK ((target_type = ANY (ARRAY['order'::text, 'shipping_methods'::text, 'items'::text]))),
  CONSTRAINT "promotion_application_method_type_check" CHECK ((type = ANY (ARRAY['fixed'::text, 'percentage'::text])))
);
CREATE TABLE "promotion_campaign" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "campaign_identifier" text NOT NULL,
  "starts_at" timestamptz,
  "ends_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "promotion_campaign_pkey" PRIMARY KEY (id)
);
CREATE TABLE "promotion_campaign_budget" (
  "id" text NOT NULL,
  "type" text NOT NULL,
  "campaign_id" text NOT NULL,
  "limit" numeric,
  "raw_limit" jsonb,
  "used" numeric DEFAULT 0 NOT NULL,
  "raw_used" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "currency_code" text,
  "attribute" text,
  CONSTRAINT "promotion_campaign_budget_pkey" PRIMARY KEY (id),
  CONSTRAINT "promotion_campaign_budget_type_check" CHECK ((type = ANY (ARRAY['spend'::text, 'usage'::text, 'use_by_attribute'::text, 'spend_by_attribute'::text])))
);
CREATE TABLE "promotion_campaign_budget_usage" (
  "id" text NOT NULL,
  "attribute_value" text NOT NULL,
  "used" numeric DEFAULT 0 NOT NULL,
  "budget_id" text NOT NULL,
  "raw_used" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "promotion_campaign_budget_usage_pkey" PRIMARY KEY (id)
);
CREATE TABLE "promotion_promotion_rule" (
  "promotion_id" text NOT NULL,
  "promotion_rule_id" text NOT NULL,
  CONSTRAINT "promotion_promotion_rule_pkey" PRIMARY KEY (promotion_id, promotion_rule_id)
);
CREATE TABLE "promotion_rule" (
  "id" text NOT NULL,
  "description" text,
  "attribute" text NOT NULL,
  "operator" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "promotion_rule_pkey" PRIMARY KEY (id),
  CONSTRAINT "promotion_rule_operator_check" CHECK ((operator = ANY (ARRAY['gte'::text, 'lte'::text, 'gt'::text, 'lt'::text, 'eq'::text, 'ne'::text, 'in'::text])))
);
CREATE TABLE "promotion_rule_value" (
  "id" text NOT NULL,
  "promotion_rule_id" text NOT NULL,
  "value" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "promotion_rule_value_pkey" PRIMARY KEY (id)
);
CREATE TABLE "property_label" (
  "id" text NOT NULL,
  "entity" text NOT NULL,
  "property" text NOT NULL,
  "label" text NOT NULL,
  "description" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "property_label_pkey" PRIMARY KEY (id)
);
CREATE TABLE "provider_identity" (
  "id" text NOT NULL,
  "entity_id" text NOT NULL,
  "provider" text NOT NULL,
  "auth_identity_id" text NOT NULL,
  "user_metadata" jsonb,
  "provider_metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "provider_identity_pkey" PRIMARY KEY (id)
);
CREATE TABLE "publishable_api_key_sales_channel" (
  "publishable_key_id" varchar(255) NOT NULL,
  "sales_channel_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "publishable_api_key_sales_channel_pkey" PRIMARY KEY (publishable_key_id, sales_channel_id)
);
CREATE TABLE "refund" (
  "id" text NOT NULL,
  "amount" numeric NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "payment_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "created_by" text,
  "metadata" jsonb,
  "refund_reason_id" text,
  "note" text,
  CONSTRAINT "refund_pkey" PRIMARY KEY (id)
);
CREATE TABLE "refund_reason" (
  "id" text NOT NULL,
  "label" text NOT NULL,
  "description" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "code" text NOT NULL,
  CONSTRAINT "refund_reason_pkey" PRIMARY KEY (id)
);
CREATE TABLE "region" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "currency_code" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "automatic_taxes" boolean DEFAULT true NOT NULL,
  CONSTRAINT "region_pkey" PRIMARY KEY (id)
);
CREATE TABLE "region_country" (
  "iso_2" text NOT NULL,
  "iso_3" text NOT NULL,
  "num_code" text NOT NULL,
  "name" text NOT NULL,
  "display_name" text NOT NULL,
  "region_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "region_country_pkey" PRIMARY KEY (iso_2)
);
CREATE TABLE "region_payment_provider" (
  "region_id" varchar(255) NOT NULL,
  "payment_provider_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "region_payment_provider_pkey" PRIMARY KEY (region_id, payment_provider_id)
);
CREATE TABLE "reservation_item" (
  "id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "line_item_id" text,
  "location_id" text NOT NULL,
  "quantity" numeric NOT NULL,
  "external_id" text,
  "description" text,
  "created_by" text,
  "metadata" jsonb,
  "inventory_item_id" text NOT NULL,
  "allow_backorder" boolean DEFAULT false,
  "raw_quantity" jsonb,
  CONSTRAINT "reservation_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "restock_subscription" (
  "id" text NOT NULL,
  "variant_id" text NOT NULL,
  "sales_channel_id" text NOT NULL,
  "email" text NOT NULL,
  "customer_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "restock_subscription_pkey" PRIMARY KEY (id)
);
CREATE TABLE "return" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "claim_id" text,
  "exchange_id" text,
  "order_version" integer NOT NULL,
  "display_id" integer DEFAULT nextval('return_display_id_seq'::regclass) NOT NULL,
  "status" "return_status_enum" DEFAULT 'open'::return_status_enum NOT NULL,
  "no_notification" boolean,
  "refund_amount" numeric,
  "raw_refund_amount" jsonb,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "received_at" timestamptz,
  "canceled_at" timestamptz,
  "location_id" text,
  "requested_at" timestamptz,
  "created_by" text,
  CONSTRAINT "return_pkey" PRIMARY KEY (id)
);
CREATE TABLE "return_fulfillment" (
  "return_id" varchar(255) NOT NULL,
  "fulfillment_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "return_fulfillment_pkey" PRIMARY KEY (return_id, fulfillment_id)
);
CREATE TABLE "return_item" (
  "id" text NOT NULL,
  "return_id" text NOT NULL,
  "reason_id" text,
  "item_id" text NOT NULL,
  "quantity" numeric NOT NULL,
  "raw_quantity" jsonb NOT NULL,
  "received_quantity" numeric DEFAULT 0 NOT NULL,
  "raw_received_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  "note" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "damaged_quantity" numeric DEFAULT 0 NOT NULL,
  "raw_damaged_quantity" jsonb DEFAULT '{"value": "0", "precision": 20}'::jsonb NOT NULL,
  CONSTRAINT "return_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "return_reason" (
  "id" varchar NOT NULL,
  "value" varchar NOT NULL,
  "label" varchar NOT NULL,
  "description" varchar,
  "metadata" jsonb,
  "parent_return_reason_id" varchar,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "return_reason_pkey" PRIMARY KEY (id)
);
CREATE TABLE "return_request" (
  "id" text NOT NULL,
  "order_id" text NOT NULL,
  "order_display_id" text NOT NULL,
  "email" text NOT NULL,
  "customer_name" text,
  "reason" text NOT NULL,
  "items" jsonb,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "decision_note" text,
  "decided_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "photos" jsonb,
  "kind" text,
  "resolve_by" timestamptz,
  "refund_amount" numeric,
  "refund_method" text,
  "refunded_at" timestamptz,
  "protocol_url" text,
  "protocol_number" text,
  "requested_resolution" text,
  "resolution" text,
  "goods_received_at" timestamptz,
  "goods_tracking" text,
  "resolved_at" timestamptz,
  "resolution_note" text,
  "refunds" jsonb,
  "withdrawal_deadline" timestamptz,
  "line_items" jsonb,
  "damage_cause" text,
  "refund_account" text,
  "submitted_at" timestamptz,
  "channel" text,
  "takeover_at" timestamptz,
  CONSTRAINT "return_request_pkey" PRIMARY KEY (id),
  CONSTRAINT "return_request_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'received'::text, 'resolved'::text, 'rejected'::text, 'cancelled'::text])))
);
CREATE TABLE "review" (
  "id" text NOT NULL,
  "title" text,
  "content" text NOT NULL,
  "rating" real NOT NULL,
  "first_name" text NOT NULL,
  "last_name" text NOT NULL,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "product_id" text NOT NULL,
  "customer_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "verified_purchase" boolean DEFAULT false NOT NULL,
  CONSTRAINT "review_pkey" PRIMARY KEY (id),
  CONSTRAINT "rating_range" CHECK (((rating >= (1)::double precision) AND (rating <= (5)::double precision))),
  CONSTRAINT "review_status_check" CHECK ((status = ANY (ARRAY['čeká na schválení'::text, 'schváleno'::text, 'zamítnuto'::text, 'archivováno'::text])))
);
CREATE TABLE "sales_channel" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "is_disabled" boolean DEFAULT false NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "sales_channel_pkey" PRIMARY KEY (id)
);
CREATE TABLE "sales_channel_stock_location" (
  "sales_channel_id" varchar(255) NOT NULL,
  "stock_location_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "sales_channel_stock_location_pkey" PRIMARY KEY (sales_channel_id, stock_location_id)
);
CREATE TABLE "script_migrations" (
  "id" integer DEFAULT nextval('script_migrations_id_seq'::regclass) NOT NULL,
  "script_name" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP,
  "finished_at" timestamptz,
  CONSTRAINT "script_migrations_pkey" PRIMARY KEY (id)
);
CREATE TABLE "seasonal_selection" (
  "id" text NOT NULL,
  "title" text NOT NULL,
  "handle" text NOT NULL,
  "description" text,
  "cover_image_url" text,
  "mobile_image_url" text,
  "publication_status" text DEFAULT 'draft'::text NOT NULL,
  "starts_at" timestamptz,
  "ends_at" timestamptz,
  "linked_price_list_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "on_end" text DEFAULT 'keep_selling'::text NOT NULL,
  CONSTRAINT "seasonal_selection_pkey" PRIMARY KEY (id),
  CONSTRAINT "seasonal_selection_date_range_check" CHECK (((starts_at IS NULL) OR (ends_at IS NULL) OR (ends_at > starts_at))),
  CONSTRAINT "seasonal_selection_publication_status_check" CHECK ((publication_status = ANY (ARRAY['draft'::text, 'published'::text, 'archived'::text])))
);
CREATE TABLE "seasonal_selection_item" (
  "id" text NOT NULL,
  "product_id" text NOT NULL,
  "display_order" integer DEFAULT 0 NOT NULL,
  "selection_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "seasonal_selection_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "service_zone" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "metadata" jsonb,
  "fulfillment_set_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "service_zone_pkey" PRIMARY KEY (id)
);
CREATE TABLE "shipping_label" (
  "id" text NOT NULL,
  "kind" text NOT NULL,
  "state" text DEFAULT 'sending'::text NOT NULL,
  "request_key" text NOT NULL,
  "order_id" text,
  "title" text NOT NULL,
  "data" jsonb NOT NULL,
  "parcel_codes" jsonb,
  "label_pdf_base64" text,
  "error" text,
  "created_by" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "shipping_label_pkey" PRIMARY KEY (id),
  CONSTRAINT "shipping_label_kind_check" CHECK ((kind = ANY (ARRAY['post'::text, 'address'::text]))),
  CONSTRAINT "shipping_label_state_check" CHECK ((state = ANY (ARRAY['sending'::text, 'done'::text, 'failed'::text, 'unknown'::text])))
);
CREATE TABLE "shipping_option" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "price_type" text DEFAULT 'flat'::text NOT NULL,
  "service_zone_id" text NOT NULL,
  "shipping_profile_id" text,
  "provider_id" text,
  "data" jsonb,
  "metadata" jsonb,
  "shipping_option_type_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "shipping_option_pkey" PRIMARY KEY (id),
  CONSTRAINT "shipping_option_price_type_check" CHECK ((price_type = ANY (ARRAY['calculated'::text, 'flat'::text])))
);
CREATE TABLE "shipping_option_price_set" (
  "shipping_option_id" varchar(255) NOT NULL,
  "price_set_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "shipping_option_price_set_pkey" PRIMARY KEY (shipping_option_id, price_set_id)
);
CREATE TABLE "shipping_option_rule" (
  "id" text NOT NULL,
  "attribute" text NOT NULL,
  "operator" text NOT NULL,
  "value" jsonb,
  "shipping_option_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "shipping_option_rule_pkey" PRIMARY KEY (id),
  CONSTRAINT "shipping_option_rule_operator_check" CHECK ((operator = ANY (ARRAY['in'::text, 'eq'::text, 'ne'::text, 'gt'::text, 'gte'::text, 'lt'::text, 'lte'::text, 'nin'::text])))
);
CREATE TABLE "shipping_option_type" (
  "id" text NOT NULL,
  "label" text NOT NULL,
  "description" text,
  "code" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "shipping_option_type_pkey" PRIMARY KEY (id)
);
CREATE TABLE "shipping_profile" (
  "id" text NOT NULL,
  "name" text NOT NULL,
  "type" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "shipping_profile_pkey" PRIMARY KEY (id)
);
CREATE TABLE "site_document" (
  "id" text NOT NULL,
  "key" text NOT NULL,
  "title" text NOT NULL,
  "file_url" text NOT NULL,
  "file_name" text,
  "mime_type" text,
  "size" integer,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "site_document_pkey" PRIMARY KEY (id)
);
CREATE TABLE "stock_location" (
  "id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "name" text NOT NULL,
  "address_id" text,
  "metadata" jsonb,
  CONSTRAINT "stock_location_pkey" PRIMARY KEY (id)
);
CREATE TABLE "stock_location_address" (
  "id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  "address_1" text NOT NULL,
  "address_2" text,
  "company" text,
  "city" text,
  "country_code" text NOT NULL,
  "phone" text,
  "province" text,
  "postal_code" text,
  "metadata" jsonb,
  CONSTRAINT "stock_location_address_pkey" PRIMARY KEY (id)
);
CREATE TABLE "store" (
  "id" text NOT NULL,
  "name" text DEFAULT 'Medusa Store'::text NOT NULL,
  "default_sales_channel_id" text,
  "default_region_id" text,
  "default_location_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "store_pkey" PRIMARY KEY (id)
);
CREATE TABLE "store_currency" (
  "id" text NOT NULL,
  "currency_code" text NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "store_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "store_currency_pkey" PRIMARY KEY (id)
);
CREATE TABLE "store_locale" (
  "id" text NOT NULL,
  "locale_code" text NOT NULL,
  "store_id" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "store_locale_pkey" PRIMARY KEY (id)
);
CREATE TABLE "tax_provider" (
  "id" text NOT NULL,
  "is_enabled" boolean DEFAULT true NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "tax_provider_pkey" PRIMARY KEY (id)
);
CREATE TABLE "tax_rate" (
  "id" text NOT NULL,
  "rate" real,
  "code" text NOT NULL,
  "name" text NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "is_combinable" boolean DEFAULT false NOT NULL,
  "tax_region_id" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "created_by" text,
  "deleted_at" timestamptz,
  CONSTRAINT "tax_rate_pkey" PRIMARY KEY (id)
);
CREATE TABLE "tax_rate_rule" (
  "id" text NOT NULL,
  "tax_rate_id" text NOT NULL,
  "reference_id" text NOT NULL,
  "reference" text NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "created_by" text,
  "deleted_at" timestamptz,
  CONSTRAINT "tax_rate_rule_pkey" PRIMARY KEY (id)
);
CREATE TABLE "tax_region" (
  "id" text NOT NULL,
  "provider_id" text,
  "country_code" text NOT NULL,
  "province_code" text,
  "parent_id" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "created_by" text,
  "deleted_at" timestamptz,
  CONSTRAINT "tax_region_pkey" PRIMARY KEY (id),
  CONSTRAINT "CK_tax_region_country_top_level" CHECK (((parent_id IS NULL) OR (province_code IS NOT NULL))),
  CONSTRAINT "CK_tax_region_provider_top_level" CHECK (((parent_id IS NULL) OR (provider_id IS NULL)))
);
CREATE TABLE "user" (
  "id" text NOT NULL,
  "first_name" text,
  "last_name" text,
  "email" text NOT NULL,
  "avatar_url" text,
  "metadata" jsonb,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "user_pkey" PRIMARY KEY (id)
);
CREATE TABLE "user_preference" (
  "id" text NOT NULL,
  "user_id" text NOT NULL,
  "key" text NOT NULL,
  "value" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "user_preference_pkey" PRIMARY KEY (id)
);
CREATE TABLE "user_rbac_role" (
  "user_id" varchar(255) NOT NULL,
  "rbac_role_id" varchar(255) NOT NULL,
  "id" varchar(255) NOT NULL,
  "created_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updated_at" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "user_rbac_role_pkey" PRIMARY KEY (user_id, rbac_role_id)
);
CREATE TABLE "variant_price_snapshot" (
  "id" text NOT NULL,
  "variant_id" text NOT NULL,
  "currency_code" text NOT NULL,
  "amount" numeric NOT NULL,
  "product_title" text,
  "captured_at" timestamptz NOT NULL,
  "raw_amount" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "variant_price_snapshot_pkey" PRIMARY KEY (id)
);
CREATE TABLE "variant_production_profile" (
  "id" text NOT NULL,
  "variant_id" text NOT NULL,
  "deposit_percentage_override" integer,
  "production_time_min_days_override" integer,
  "production_time_max_days_override" integer,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "variant_production_profile_pkey" PRIMARY KEY (id),
  CONSTRAINT "variant_production_profile_days_check" CHECK (((production_time_min_days_override IS NULL) OR (production_time_max_days_override IS NULL) OR ((production_time_min_days_override >= 0) AND (production_time_max_days_override >= production_time_min_days_override)))),
  CONSTRAINT "variant_production_profile_deposit_check" CHECK (((deposit_percentage_override IS NULL) OR ((deposit_percentage_override >= 0) AND (deposit_percentage_override <= 100)))),
  CONSTRAINT "variant_production_profile_deposit_percentage_override_check" CHECK (((deposit_percentage_override IS NULL) OR ((deposit_percentage_override >= 1) AND (deposit_percentage_override <= 50))))
);
CREATE TABLE "view_configuration" (
  "id" text NOT NULL,
  "entity" text NOT NULL,
  "name" text,
  "user_id" text,
  "is_system_default" boolean DEFAULT false NOT NULL,
  "configuration" jsonb NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "view_configuration_pkey" PRIMARY KEY (id)
);
CREATE TABLE "wishlist" (
  "id" text NOT NULL,
  "customer_id" text NOT NULL,
  "sales_channel_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "wishlist_pkey" PRIMARY KEY (id)
);
CREATE TABLE "wishlist_item" (
  "id" text NOT NULL,
  "product_variant_id" text NOT NULL,
  "wishlist_id" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  "deleted_at" timestamptz,
  CONSTRAINT "wishlist_item_pkey" PRIMARY KEY (id)
);
CREATE TABLE "workflow_execution" (
  "id" varchar NOT NULL,
  "workflow_id" varchar NOT NULL,
  "transaction_id" varchar NOT NULL,
  "execution" jsonb,
  "context" jsonb,
  "state" varchar NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  "deleted_at" timestamp,
  "retention_time" integer,
  "run_id" text DEFAULT '01M915E27PPK43YDNPSVSKTFMT'::text NOT NULL,
  CONSTRAINT "workflow_execution_pkey" PRIMARY KEY (workflow_id, transaction_id, run_id)
);

ALTER SEQUENCE "link_module_migrations_id_seq" OWNED BY "link_module_migrations"."id";
ALTER SEQUENCE "mikro_orm_migrations_id_seq" OWNED BY "mikro_orm_migrations"."id";
ALTER SEQUENCE "order_change_action_ordering_seq" OWNED BY "order_change_action"."ordering";
ALTER SEQUENCE "order_claim_display_id_seq" OWNED BY "order_claim"."display_id";
ALTER SEQUENCE "order_display_id_seq" OWNED BY "order"."display_id";
ALTER SEQUENCE "order_exchange_display_id_seq" OWNED BY "order_exchange"."display_id";
ALTER SEQUENCE "return_display_id_seq" OWNED BY "return"."display_id";
ALTER SEQUENCE "script_migrations_id_seq" OWNED BY "script_migrations"."id";

ALTER TABLE "application_method_buy_rules" ADD CONSTRAINT "application_method_buy_rules_application_method_id_foreign" FOREIGN KEY (application_method_id) REFERENCES promotion_application_method(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "application_method_buy_rules" ADD CONSTRAINT "application_method_buy_rules_promotion_rule_id_foreign" FOREIGN KEY (promotion_rule_id) REFERENCES promotion_rule(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "application_method_target_rules" ADD CONSTRAINT "application_method_target_rules_application_method_id_foreign" FOREIGN KEY (application_method_id) REFERENCES promotion_application_method(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "application_method_target_rules" ADD CONSTRAINT "application_method_target_rules_promotion_rule_id_foreign" FOREIGN KEY (promotion_rule_id) REFERENCES promotion_rule(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "auth_mfa_factor" ADD CONSTRAINT "auth_mfa_factor_auth_identity_id_foreign" FOREIGN KEY (auth_identity_id) REFERENCES auth_identity(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "auth_mfa_recovery_code" ADD CONSTRAINT "auth_mfa_recovery_code_auth_identity_id_foreign" FOREIGN KEY (auth_identity_id) REFERENCES auth_identity(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "auth_password_reset_token" ADD CONSTRAINT "auth_password_reset_token_auth_identity_id_foreign" FOREIGN KEY (auth_identity_id) REFERENCES auth_identity(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "auth_password_reset_token" ADD CONSTRAINT "auth_password_reset_token_provider_identity_id_foreign" FOREIGN KEY (provider_identity_id) REFERENCES provider_identity(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "auth_verification" ADD CONSTRAINT "auth_verification_auth_identity_id_foreign" FOREIGN KEY (auth_identity_id) REFERENCES auth_identity(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "bundle_item" ADD CONSTRAINT "bundle_item_bundle_id_foreign" FOREIGN KEY (bundle_id) REFERENCES bundle(id) ON UPDATE CASCADE;
ALTER TABLE "capture" ADD CONSTRAINT "capture_payment_id_foreign" FOREIGN KEY (payment_id) REFERENCES payment(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "cart" ADD CONSTRAINT "cart_billing_address_id_foreign" FOREIGN KEY (billing_address_id) REFERENCES cart_address(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "cart" ADD CONSTRAINT "cart_shipping_address_id_foreign" FOREIGN KEY (shipping_address_id) REFERENCES cart_address(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "cart_line_item" ADD CONSTRAINT "cart_line_item_cart_id_foreign" FOREIGN KEY (cart_id) REFERENCES cart(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "cart_line_item_adjustment" ADD CONSTRAINT "cart_line_item_adjustment_item_id_foreign" FOREIGN KEY (item_id) REFERENCES cart_line_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "cart_line_item_tax_line" ADD CONSTRAINT "cart_line_item_tax_line_item_id_foreign" FOREIGN KEY (item_id) REFERENCES cart_line_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "cart_shipping_method" ADD CONSTRAINT "cart_shipping_method_cart_id_foreign" FOREIGN KEY (cart_id) REFERENCES cart(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "cart_shipping_method_adjustment" ADD CONSTRAINT "cart_shipping_method_adjustment_shipping_method_id_foreign" FOREIGN KEY (shipping_method_id) REFERENCES cart_shipping_method(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "cart_shipping_method_tax_line" ADD CONSTRAINT "cart_shipping_method_tax_line_shipping_method_id_foreign" FOREIGN KEY (shipping_method_id) REFERENCES cart_shipping_method(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "course_payment_request" ADD CONSTRAINT "course_payment_request_reservation_id_foreign" FOREIGN KEY (reservation_id) REFERENCES course_reservation(id) ON UPDATE CASCADE;
ALTER TABLE "course_reservation" ADD CONSTRAINT "course_reservation_term_id_foreign" FOREIGN KEY (term_id) REFERENCES course_term(id) ON UPDATE CASCADE;
ALTER TABLE "course_waitlist" ADD CONSTRAINT "course_waitlist_term_id_foreign" FOREIGN KEY (term_id) REFERENCES course_term(id) ON UPDATE CASCADE;
ALTER TABLE "credit_line" ADD CONSTRAINT "credit_line_cart_id_foreign" FOREIGN KEY (cart_id) REFERENCES cart(id) ON UPDATE CASCADE;
ALTER TABLE "customer_address" ADD CONSTRAINT "customer_address_customer_id_foreign" FOREIGN KEY (customer_id) REFERENCES customer(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "customer_group_customer" ADD CONSTRAINT "customer_group_customer_customer_group_id_foreign" FOREIGN KEY (customer_group_id) REFERENCES customer_group(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "customer_group_customer" ADD CONSTRAINT "customer_group_customer_customer_id_foreign" FOREIGN KEY (customer_id) REFERENCES customer(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "fulfillment" ADD CONSTRAINT "fulfillment_delivery_address_id_foreign" FOREIGN KEY (delivery_address_id) REFERENCES fulfillment_address(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "fulfillment" ADD CONSTRAINT "fulfillment_provider_id_foreign" FOREIGN KEY (provider_id) REFERENCES fulfillment_provider(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "fulfillment" ADD CONSTRAINT "fulfillment_shipping_option_id_foreign" FOREIGN KEY (shipping_option_id) REFERENCES shipping_option(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "fulfillment_item" ADD CONSTRAINT "fulfillment_item_fulfillment_id_foreign" FOREIGN KEY (fulfillment_id) REFERENCES fulfillment(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "fulfillment_label" ADD CONSTRAINT "fulfillment_label_fulfillment_id_foreign" FOREIGN KEY (fulfillment_id) REFERENCES fulfillment(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "geo_zone" ADD CONSTRAINT "geo_zone_service_zone_id_foreign" FOREIGN KEY (service_zone_id) REFERENCES service_zone(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "gift_voucher_redemption" ADD CONSTRAINT "gift_voucher_redemption_voucher_id_foreign" FOREIGN KEY (voucher_id) REFERENCES gift_voucher(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "image" ADD CONSTRAINT "image_product_id_foreign" FOREIGN KEY (product_id) REFERENCES product(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "inventory_level" ADD CONSTRAINT "inventory_level_inventory_item_id_foreign" FOREIGN KEY (inventory_item_id) REFERENCES inventory_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "notification" ADD CONSTRAINT "notification_provider_id_foreign" FOREIGN KEY (provider_id) REFERENCES notification_provider(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "order" ADD CONSTRAINT "order_billing_address_id_foreign" FOREIGN KEY (billing_address_id) REFERENCES order_address(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "order" ADD CONSTRAINT "order_shipping_address_id_foreign" FOREIGN KEY (shipping_address_id) REFERENCES order_address(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "order_change" ADD CONSTRAINT "order_change_order_id_foreign" FOREIGN KEY (order_id) REFERENCES "order"(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_change_action" ADD CONSTRAINT "order_change_action_order_change_id_foreign" FOREIGN KEY (order_change_id) REFERENCES order_change(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_credit_line" ADD CONSTRAINT "order_credit_line_order_id_foreign" FOREIGN KEY (order_id) REFERENCES "order"(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_item" ADD CONSTRAINT "order_item_item_id_foreign" FOREIGN KEY (item_id) REFERENCES order_line_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_item" ADD CONSTRAINT "order_item_order_id_foreign" FOREIGN KEY (order_id) REFERENCES "order"(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_line_item" ADD CONSTRAINT "order_line_item_totals_id_foreign" FOREIGN KEY (totals_id) REFERENCES order_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_line_item_adjustment" ADD CONSTRAINT "order_line_item_adjustment_item_id_foreign" FOREIGN KEY (item_id) REFERENCES order_line_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_line_item_tax_line" ADD CONSTRAINT "order_line_item_tax_line_item_id_foreign" FOREIGN KEY (item_id) REFERENCES order_line_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_shipping" ADD CONSTRAINT "order_shipping_order_id_foreign" FOREIGN KEY (order_id) REFERENCES "order"(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_shipping_method_adjustment" ADD CONSTRAINT "order_shipping_method_adjustment_shipping_method_id_foreign" FOREIGN KEY (shipping_method_id) REFERENCES order_shipping_method(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_shipping_method_tax_line" ADD CONSTRAINT "order_shipping_method_tax_line_shipping_method_id_foreign" FOREIGN KEY (shipping_method_id) REFERENCES order_shipping_method(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_summary" ADD CONSTRAINT "order_summary_order_id_foreign" FOREIGN KEY (order_id) REFERENCES "order"(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "order_transaction" ADD CONSTRAINT "order_transaction_order_id_foreign" FOREIGN KEY (order_id) REFERENCES "order"(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "payment" ADD CONSTRAINT "payment_payment_collection_id_foreign" FOREIGN KEY (payment_collection_id) REFERENCES payment_collection(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "payment_collection_payment_providers" ADD CONSTRAINT "payment_collection_payment_providers_payment_col_aa276_foreign" FOREIGN KEY (payment_collection_id) REFERENCES payment_collection(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "payment_collection_payment_providers" ADD CONSTRAINT "payment_collection_payment_providers_payment_pro_2d555_foreign" FOREIGN KEY (payment_provider_id) REFERENCES payment_provider(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "payment_session" ADD CONSTRAINT "payment_session_payment_collection_id_foreign" FOREIGN KEY (payment_collection_id) REFERENCES payment_collection(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "price" ADD CONSTRAINT "price_price_list_id_foreign" FOREIGN KEY (price_list_id) REFERENCES price_list(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "price" ADD CONSTRAINT "price_price_set_id_foreign" FOREIGN KEY (price_set_id) REFERENCES price_set(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "price_list_rule" ADD CONSTRAINT "price_list_rule_price_list_id_foreign" FOREIGN KEY (price_list_id) REFERENCES price_list(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "price_rule" ADD CONSTRAINT "price_rule_price_id_foreign" FOREIGN KEY (price_id) REFERENCES price(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product" ADD CONSTRAINT "product_collection_id_foreign" FOREIGN KEY (collection_id) REFERENCES product_collection(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "product" ADD CONSTRAINT "product_type_id_foreign" FOREIGN KEY (type_id) REFERENCES product_type(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "product_category" ADD CONSTRAINT "product_category_parent_category_id_foreign" FOREIGN KEY (parent_category_id) REFERENCES product_category(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_category_product" ADD CONSTRAINT "product_category_product_product_category_id_foreign" FOREIGN KEY (product_category_id) REFERENCES product_category(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_category_product" ADD CONSTRAINT "product_category_product_product_id_foreign" FOREIGN KEY (product_id) REFERENCES product(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_option_value" ADD CONSTRAINT "product_option_value_option_id_foreign" FOREIGN KEY (option_id) REFERENCES product_option(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_product_option" ADD CONSTRAINT "product_product_option_product_id_foreign" FOREIGN KEY (product_id) REFERENCES product(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_product_option" ADD CONSTRAINT "product_product_option_product_option_id_foreign" FOREIGN KEY (product_option_id) REFERENCES product_option(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_product_option_value" ADD CONSTRAINT "product_product_option_value_product_option_value_id_foreign" FOREIGN KEY (product_option_value_id) REFERENCES product_option_value(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_product_option_value" ADD CONSTRAINT "product_product_option_value_product_product_option_id_foreign" FOREIGN KEY (product_product_option_id) REFERENCES product_product_option(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_tags" ADD CONSTRAINT "product_tags_product_id_foreign" FOREIGN KEY (product_id) REFERENCES product(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_tags" ADD CONSTRAINT "product_tags_product_tag_id_foreign" FOREIGN KEY (product_tag_id) REFERENCES product_tag(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_variant" ADD CONSTRAINT "product_variant_product_id_foreign" FOREIGN KEY (product_id) REFERENCES product(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_variant_option" ADD CONSTRAINT "product_variant_option_option_value_id_foreign" FOREIGN KEY (option_value_id) REFERENCES product_option_value(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_variant_option" ADD CONSTRAINT "product_variant_option_variant_id_foreign" FOREIGN KEY (variant_id) REFERENCES product_variant(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "product_variant_product_image" ADD CONSTRAINT "product_variant_product_image_image_id_foreign" FOREIGN KEY (image_id) REFERENCES image(id) ON DELETE CASCADE;
ALTER TABLE "production_payment_request" ADD CONSTRAINT "production_payment_request_production_order_id_foreign" FOREIGN KEY (production_order_id) REFERENCES production_order(id) ON UPDATE CASCADE;
ALTER TABLE "promotion" ADD CONSTRAINT "promotion_campaign_id_foreign" FOREIGN KEY (campaign_id) REFERENCES promotion_campaign(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "promotion_application_method" ADD CONSTRAINT "promotion_application_method_promotion_id_foreign" FOREIGN KEY (promotion_id) REFERENCES promotion(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "promotion_campaign_budget" ADD CONSTRAINT "promotion_campaign_budget_campaign_id_foreign" FOREIGN KEY (campaign_id) REFERENCES promotion_campaign(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "promotion_campaign_budget_usage" ADD CONSTRAINT "promotion_campaign_budget_usage_budget_id_foreign" FOREIGN KEY (budget_id) REFERENCES promotion_campaign_budget(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "promotion_promotion_rule" ADD CONSTRAINT "promotion_promotion_rule_promotion_id_foreign" FOREIGN KEY (promotion_id) REFERENCES promotion(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "promotion_promotion_rule" ADD CONSTRAINT "promotion_promotion_rule_promotion_rule_id_foreign" FOREIGN KEY (promotion_rule_id) REFERENCES promotion_rule(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "promotion_rule_value" ADD CONSTRAINT "promotion_rule_value_promotion_rule_id_foreign" FOREIGN KEY (promotion_rule_id) REFERENCES promotion_rule(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "provider_identity" ADD CONSTRAINT "provider_identity_auth_identity_id_foreign" FOREIGN KEY (auth_identity_id) REFERENCES auth_identity(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "refund" ADD CONSTRAINT "refund_payment_id_foreign" FOREIGN KEY (payment_id) REFERENCES payment(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "region_country" ADD CONSTRAINT "region_country_region_id_foreign" FOREIGN KEY (region_id) REFERENCES region(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "reservation_item" ADD CONSTRAINT "reservation_item_inventory_item_id_foreign" FOREIGN KEY (inventory_item_id) REFERENCES inventory_item(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "return_reason" ADD CONSTRAINT "return_reason_parent_return_reason_id_foreign" FOREIGN KEY (parent_return_reason_id) REFERENCES return_reason(id);
ALTER TABLE "seasonal_selection_item" ADD CONSTRAINT "seasonal_selection_item_selection_id_foreign" FOREIGN KEY (selection_id) REFERENCES seasonal_selection(id) ON UPDATE CASCADE;
ALTER TABLE "service_zone" ADD CONSTRAINT "service_zone_fulfillment_set_id_foreign" FOREIGN KEY (fulfillment_set_id) REFERENCES fulfillment_set(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "shipping_option" ADD CONSTRAINT "shipping_option_provider_id_foreign" FOREIGN KEY (provider_id) REFERENCES fulfillment_provider(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "shipping_option" ADD CONSTRAINT "shipping_option_service_zone_id_foreign" FOREIGN KEY (service_zone_id) REFERENCES service_zone(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "shipping_option" ADD CONSTRAINT "shipping_option_shipping_option_type_id_foreign" FOREIGN KEY (shipping_option_type_id) REFERENCES shipping_option_type(id) ON UPDATE CASCADE;
ALTER TABLE "shipping_option" ADD CONSTRAINT "shipping_option_shipping_profile_id_foreign" FOREIGN KEY (shipping_profile_id) REFERENCES shipping_profile(id) ON UPDATE CASCADE ON DELETE SET NULL;
ALTER TABLE "shipping_option_rule" ADD CONSTRAINT "shipping_option_rule_shipping_option_id_foreign" FOREIGN KEY (shipping_option_id) REFERENCES shipping_option(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "stock_location" ADD CONSTRAINT "stock_location_address_id_foreign" FOREIGN KEY (address_id) REFERENCES stock_location_address(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "store_currency" ADD CONSTRAINT "store_currency_store_id_foreign" FOREIGN KEY (store_id) REFERENCES store(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "store_locale" ADD CONSTRAINT "store_locale_store_id_foreign" FOREIGN KEY (store_id) REFERENCES store(id) ON UPDATE CASCADE ON DELETE CASCADE;
ALTER TABLE "tax_rate" ADD CONSTRAINT "FK_tax_rate_tax_region_id" FOREIGN KEY (tax_region_id) REFERENCES tax_region(id) ON DELETE CASCADE;
ALTER TABLE "tax_rate_rule" ADD CONSTRAINT "FK_tax_rate_rule_tax_rate_id" FOREIGN KEY (tax_rate_id) REFERENCES tax_rate(id) ON DELETE CASCADE;
ALTER TABLE "tax_region" ADD CONSTRAINT "FK_tax_region_parent_id" FOREIGN KEY (parent_id) REFERENCES tax_region(id) ON DELETE CASCADE;
ALTER TABLE "tax_region" ADD CONSTRAINT "FK_tax_region_provider_id" FOREIGN KEY (provider_id) REFERENCES tax_provider(id) ON DELETE SET NULL;
ALTER TABLE "wishlist_item" ADD CONSTRAINT "wishlist_item_wishlist_id_foreign" FOREIGN KEY (wishlist_id) REFERENCES wishlist(id) ON UPDATE CASCADE;

CREATE INDEX "IDX_account_holder_deleted_at" ON public.account_holder USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_account_holder_provider_id_external_id_unique" ON public.account_holder USING btree (provider_id, external_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_activity_event_chyby" ON public.activity_event USING btree (created_at) WHERE ((deleted_at IS NULL) AND (status = 'chyba'::text));
CREATE INDEX "IDX_activity_event_created_at" ON public.activity_event USING btree (created_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_activity_event_deleted_at" ON public.activity_event USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_activity_event_kind_created_at" ON public.activity_event USING btree (kind, created_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_activity_event_ref" ON public.activity_event USING btree (ref_type, ref_id) WHERE ((deleted_at IS NULL) AND (ref_id IS NOT NULL));
CREATE INDEX "IDX_api_key_deleted_at" ON public.api_key USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_api_key_redacted" ON public.api_key USING btree (redacted) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_api_key_revoked_at" ON public.api_key USING btree (revoked_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_api_key_token_unique" ON public.api_key USING btree (token);
CREATE INDEX "IDX_api_key_type" ON public.api_key USING btree (type);
CREATE INDEX "IDX_auth_identity_deleted_at" ON public.auth_identity USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_mfa_factor_auth_identity_id" ON public.auth_mfa_factor USING btree (auth_identity_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_auth_mfa_factor_auth_identity_provider_active" ON public.auth_mfa_factor USING btree (auth_identity_id, provider) WHERE ((deleted_at IS NULL) AND (status = ANY (ARRAY['pending'::text, 'enabled'::text])));
CREATE INDEX "IDX_auth_mfa_factor_deleted_at" ON public.auth_mfa_factor USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_auth_mfa_recovery_code_auth_identity_code_hash" ON public.auth_mfa_recovery_code USING btree (auth_identity_id, code_hash) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_mfa_recovery_code_auth_identity_id" ON public.auth_mfa_recovery_code USING btree (auth_identity_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_mfa_recovery_code_deleted_at" ON public.auth_mfa_recovery_code USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_password_reset_token_auth_identity_id" ON public.auth_password_reset_token USING btree (auth_identity_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_password_reset_token_deleted_at" ON public.auth_password_reset_token USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_password_reset_token_expires_at" ON public.auth_password_reset_token USING btree (expires_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_password_reset_token_provider_identity_id" ON public.auth_password_reset_token USING btree (provider_identity_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_password_reset_token_token_hash" ON public.auth_password_reset_token USING btree (token_hash) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_verification_auth_identity_id" ON public.auth_verification USING btree (auth_identity_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_auth_verification_deleted_at" ON public.auth_verification USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_auth_verification_unique_auth_identity_entity_id_entity_typ" ON public.auth_verification USING btree (auth_identity_id, entity_id, entity_type) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_bundle_deleted_at" ON public.bundle USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_bundle_item_bundle_id" ON public.bundle_item USING btree (bundle_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_bundle_item_deleted_at" ON public.bundle_item USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_bundle_item_id_-fd0a78f5" ON public.bundledproduct_bundle_item_product_product USING btree (bundle_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-fd0a78f5" ON public.bundledproduct_bundle_item_product_product USING btree (deleted_at);
CREATE INDEX "IDX_id_-fd0a78f5" ON public.bundledproduct_bundle_item_product_product USING btree (id);
CREATE INDEX "IDX_product_id_-fd0a78f5" ON public.bundledproduct_bundle_item_product_product USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_bundle_item_id_-124c61001" ON public.bundledproduct_bundle_item_product_product_variant USING btree (bundle_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-124c61001" ON public.bundledproduct_bundle_item_product_product_variant USING btree (deleted_at);
CREATE INDEX "IDX_id_-124c61001" ON public.bundledproduct_bundle_item_product_product_variant USING btree (id);
CREATE INDEX "IDX_product_variant_id_-124c61001" ON public.bundledproduct_bundle_item_product_product_variant USING btree (product_variant_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_bundle_id_-1059e05a3" ON public.bundledproduct_bundle_product_product USING btree (bundle_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-1059e05a3" ON public.bundledproduct_bundle_product_product USING btree (deleted_at);
CREATE INDEX "IDX_id_-1059e05a3" ON public.bundledproduct_bundle_product_product USING btree (id);
CREATE INDEX "IDX_product_id_-1059e05a3" ON public.bundledproduct_bundle_product_product USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_capture_deleted_at" ON public.capture USING btree (deleted_at);
CREATE INDEX "IDX_capture_payment_id" ON public.capture USING btree (payment_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_cart_billing_address_id" ON public.cart USING btree (billing_address_id) WHERE ((deleted_at IS NULL) AND (billing_address_id IS NOT NULL));
CREATE INDEX "IDX_cart_currency_code" ON public.cart USING btree (currency_code);
CREATE INDEX "IDX_cart_customer_id" ON public.cart USING btree (customer_id) WHERE ((deleted_at IS NULL) AND (customer_id IS NOT NULL));
CREATE INDEX "IDX_cart_deleted_at" ON public.cart USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_cart_region_id" ON public.cart USING btree (region_id) WHERE ((deleted_at IS NULL) AND (region_id IS NOT NULL));
CREATE INDEX "IDX_cart_sales_channel_id" ON public.cart USING btree (sales_channel_id) WHERE ((deleted_at IS NULL) AND (sales_channel_id IS NOT NULL));
CREATE INDEX "IDX_cart_shipping_address_id" ON public.cart USING btree (shipping_address_id) WHERE ((deleted_at IS NULL) AND (shipping_address_id IS NOT NULL));
CREATE INDEX "IDX_cart_address_deleted_at" ON public.cart_address USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_cart_line_item_cart_id" ON public.cart_line_item USING btree (cart_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_cart_line_item_deleted_at" ON public.cart_line_item USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_line_item_product_id" ON public.cart_line_item USING btree (product_id) WHERE ((deleted_at IS NULL) AND (product_id IS NOT NULL));
CREATE INDEX "IDX_line_item_variant_id" ON public.cart_line_item USING btree (variant_id) WHERE ((deleted_at IS NULL) AND (variant_id IS NOT NULL));
CREATE INDEX "IDX_cart_line_item_adjustment_deleted_at" ON public.cart_line_item_adjustment USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_cart_line_item_adjustment_item_id" ON public.cart_line_item_adjustment USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_line_item_adjustment_promotion_id" ON public.cart_line_item_adjustment USING btree (promotion_id) WHERE ((deleted_at IS NULL) AND (promotion_id IS NOT NULL));
CREATE INDEX "IDX_cart_line_item_tax_line_deleted_at" ON public.cart_line_item_tax_line USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_cart_line_item_tax_line_item_id" ON public.cart_line_item_tax_line USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_line_item_tax_line_tax_rate_id" ON public.cart_line_item_tax_line USING btree (tax_rate_id) WHERE ((deleted_at IS NULL) AND (tax_rate_id IS NOT NULL));
CREATE INDEX "IDX_cart_id_-4a39f6c9" ON public.cart_payment_collection USING btree (cart_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-4a39f6c9" ON public.cart_payment_collection USING btree (deleted_at);
CREATE INDEX "IDX_id_-4a39f6c9" ON public.cart_payment_collection USING btree (id);
CREATE INDEX "IDX_payment_collection_id_-4a39f6c9" ON public.cart_payment_collection USING btree (payment_collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_cart_id_-a9d4a70b" ON public.cart_promotion USING btree (cart_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-a9d4a70b" ON public.cart_promotion USING btree (deleted_at);
CREATE INDEX "IDX_id_-a9d4a70b" ON public.cart_promotion USING btree (id);
CREATE INDEX "IDX_promotion_id_-a9d4a70b" ON public.cart_promotion USING btree (promotion_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_cart_shipping_method_cart_id" ON public.cart_shipping_method USING btree (cart_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_cart_shipping_method_deleted_at" ON public.cart_shipping_method USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_shipping_method_option_id" ON public.cart_shipping_method USING btree (shipping_option_id) WHERE ((deleted_at IS NULL) AND (shipping_option_id IS NOT NULL));
CREATE INDEX "IDX_cart_shipping_method_adjustment_deleted_at" ON public.cart_shipping_method_adjustment USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_cart_shipping_method_adjustment_shipping_method_id" ON public.cart_shipping_method_adjustment USING btree (shipping_method_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_method_adjustment_promotion_id" ON public.cart_shipping_method_adjustment USING btree (promotion_id) WHERE ((deleted_at IS NULL) AND (promotion_id IS NOT NULL));
CREATE INDEX "IDX_cart_shipping_method_tax_line_deleted_at" ON public.cart_shipping_method_tax_line USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_cart_shipping_method_tax_line_shipping_method_id" ON public.cart_shipping_method_tax_line USING btree (shipping_method_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_method_tax_line_tax_rate_id" ON public.cart_shipping_method_tax_line USING btree (tax_rate_id) WHERE ((deleted_at IS NULL) AND (tax_rate_id IS NOT NULL));
CREATE UNIQUE INDEX "IDX_collection_category_assignment_category_id_unique" ON public.collection_category_assignment USING btree (category_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_collection_category_assignment_collection_id" ON public.collection_category_assignment USING btree (collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_collection_category_assignment_deleted_at" ON public.collection_category_assignment USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_collection_profile_collection_id_unique" ON public.collection_profile USING btree (collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_collection_profile_deleted_at" ON public.collection_profile USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_consent_record_consent_id" ON public.consent_record USING btree (consent_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_consent_record_decided_at" ON public.consent_record USING btree (decided_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_consent_record_deleted_at" ON public.consent_record USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_payment_request_deleted_at" ON public.course_payment_request USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_payment_request_payment_collection_id" ON public.course_payment_request USING btree (payment_collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_payment_request_payment_session_id" ON public.course_payment_request USING btree (payment_session_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_payment_request_reservation_id" ON public.course_payment_request USING btree (reservation_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_payment_request_status" ON public.course_payment_request USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_reservation_cancel_request_status" ON public.course_reservation USING btree (cancel_request_status);
CREATE INDEX "IDX_course_reservation_customer_id" ON public.course_reservation USING btree (customer_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_reservation_deleted_at" ON public.course_reservation USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_reservation_payment_collection_id" ON public.course_reservation USING btree (payment_collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_reservation_payment_session_id" ON public.course_reservation USING btree (payment_session_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_reservation_payment_status" ON public.course_reservation USING btree (payment_status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_reservation_status" ON public.course_reservation USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_reservation_term_id" ON public.course_reservation USING btree (term_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_term_deleted_at" ON public.course_term USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_term_starts_at" ON public.course_term USING btree (starts_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_term_status" ON public.course_term USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_waitlist_deleted_at" ON public.course_waitlist USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_waitlist_status" ON public.course_waitlist USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_waitlist_term_id" ON public.course_waitlist USING btree (term_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_course_waitlist_term_id_created_at" ON public.course_waitlist USING btree (term_id, created_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_cart_credit_line_reference_reference_id" ON public.credit_line USING btree (reference, reference_id) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_credit_line_cart_id" ON public.credit_line USING btree (cart_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_credit_line_deleted_at" ON public.credit_line USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_customer_deleted_at" ON public.customer USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_customer_email_has_account_unique" ON public.customer USING btree (email, has_account) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_account_holder_id_5cb3a0c0" ON public.customer_account_holder USING btree (account_holder_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_customer_id_5cb3a0c0" ON public.customer_account_holder USING btree (customer_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_5cb3a0c0" ON public.customer_account_holder USING btree (deleted_at);
CREATE INDEX "IDX_id_5cb3a0c0" ON public.customer_account_holder USING btree (id);
CREATE INDEX "IDX_customer_address_customer_id" ON public.customer_address USING btree (customer_id);
CREATE INDEX "IDX_customer_address_deleted_at" ON public.customer_address USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_customer_address_unique_customer_billing" ON public.customer_address USING btree (customer_id) WHERE (is_default_billing = true);
CREATE UNIQUE INDEX "IDX_customer_address_unique_customer_shipping" ON public.customer_address USING btree (customer_id) WHERE (is_default_shipping = true);
CREATE INDEX "IDX_customer_group_deleted_at" ON public.customer_group USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_customer_group_name_unique" ON public.customer_group USING btree (name) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_customer_group_customer_customer_group_id" ON public.customer_group_customer USING btree (customer_group_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_customer_group_customer_customer_id" ON public.customer_group_customer USING btree (customer_id);
CREATE INDEX "IDX_customer_group_customer_deleted_at" ON public.customer_group_customer USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_customer_photo_customer_id_unique" ON public.customer_photo USING btree (customer_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_customer_photo_deleted_at" ON public.customer_photo USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_email_opt_out_deleted_at" ON public.email_opt_out USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_email_opt_out_email" ON public.email_opt_out USING btree (email) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_email_opt_out_email_kind_unique" ON public.email_opt_out USING btree (email, kind) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_deleted_at" ON public.fulfillment USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_fulfillment_location_id" ON public.fulfillment USING btree (location_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_shipping_option_id" ON public.fulfillment USING btree (shipping_option_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_address_deleted_at" ON public.fulfillment_address USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_fulfillment_item_deleted_at" ON public.fulfillment_item USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_fulfillment_item_fulfillment_id" ON public.fulfillment_item USING btree (fulfillment_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_item_inventory_item_id" ON public.fulfillment_item USING btree (inventory_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_item_line_item_id" ON public.fulfillment_item USING btree (line_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_label_deleted_at" ON public.fulfillment_label USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_fulfillment_label_fulfillment_id" ON public.fulfillment_label USING btree (fulfillment_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_provider_deleted_at" ON public.fulfillment_provider USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_fulfillment_set_deleted_at" ON public.fulfillment_set USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE UNIQUE INDEX "IDX_fulfillment_set_name_unique" ON public.fulfillment_set USING btree (name) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_geo_zone_city" ON public.geo_zone USING btree (city) WHERE ((deleted_at IS NULL) AND (city IS NOT NULL));
CREATE INDEX "IDX_geo_zone_country_code" ON public.geo_zone USING btree (country_code) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_geo_zone_deleted_at" ON public.geo_zone USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_geo_zone_province_code" ON public.geo_zone USING btree (province_code) WHERE ((deleted_at IS NULL) AND (province_code IS NOT NULL));
CREATE INDEX "IDX_geo_zone_service_zone_id" ON public.geo_zone USING btree (service_zone_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_gift_voucher_code_unique" ON public.gift_voucher USING btree (code) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_gift_voucher_deleted_at" ON public.gift_voucher USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_gift_voucher_order_id" ON public.gift_voucher USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_gift_voucher_order_line_item_id" ON public.gift_voucher USING btree (order_line_item_id) WHERE ((deleted_at IS NULL) AND (order_line_item_id IS NOT NULL));
CREATE INDEX "IDX_gift_voucher_payment_session_id" ON public.gift_voucher USING btree (payment_session_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_gift_voucher_payment_status" ON public.gift_voucher USING btree (payment_status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_gift_voucher_status" ON public.gift_voucher USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_gift_voucher_redemption_deleted_at" ON public.gift_voucher_redemption USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_gift_voucher_redemption_voucher_id" ON public.gift_voucher_redemption USING btree (voucher_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_image_deleted_at" ON public.image USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_image_product_id" ON public.image USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_image_rank" ON public.image USING btree (rank) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_image_rank_product_id" ON public.image USING btree (rank, product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_image_url" ON public.image USING btree (url) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_image_url_rank_product_id" ON public.image USING btree (url, rank, product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_inventory_item_deleted_at" ON public.inventory_item USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE UNIQUE INDEX "IDX_inventory_item_sku" ON public.inventory_item USING btree (sku) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_inventory_level_deleted_at" ON public.inventory_level USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_inventory_level_inventory_item_id" ON public.inventory_level USING btree (inventory_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_inventory_level_location_id" ON public.inventory_level USING btree (location_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_inventory_level_location_id_inventory_item_id" ON public.inventory_level USING btree (inventory_item_id, location_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_invite_deleted_at" ON public.invite USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE UNIQUE INDEX "IDX_invite_email_unique" ON public.invite USING btree (email) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_invite_token" ON public.invite USING btree (token) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-85069d44" ON public.invite_rbac_role USING btree (deleted_at);
CREATE INDEX "IDX_id_-85069d44" ON public.invite_rbac_role USING btree (id);
CREATE INDEX "IDX_invite_id_-85069d44" ON public.invite_rbac_role USING btree (invite_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_rbac_role_id_-85069d44" ON public.invite_rbac_role USING btree (rbac_role_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_layout_configuration_deleted_at" ON public.layout_configuration USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_layout_configuration_zone_unique" ON public.layout_configuration USING btree (zone) WHERE ((is_system_default = true) AND (deleted_at IS NULL));
CREATE UNIQUE INDEX "IDX_layout_configuration_zone_user_id_unique" ON public.layout_configuration USING btree (zone, user_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-1e5992737" ON public.location_fulfillment_provider USING btree (deleted_at);
CREATE INDEX "IDX_fulfillment_provider_id_-1e5992737" ON public.location_fulfillment_provider USING btree (fulfillment_provider_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_id_-1e5992737" ON public.location_fulfillment_provider USING btree (id);
CREATE INDEX "IDX_stock_location_id_-1e5992737" ON public.location_fulfillment_provider USING btree (stock_location_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-e88adb96" ON public.location_fulfillment_set USING btree (deleted_at);
CREATE INDEX "IDX_fulfillment_set_id_-e88adb96" ON public.location_fulfillment_set USING btree (fulfillment_set_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_id_-e88adb96" ON public.location_fulfillment_set USING btree (id);
CREATE INDEX "IDX_stock_location_id_-e88adb96" ON public.location_fulfillment_set USING btree (stock_location_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_merchant_order_state_deleted_at" ON public.merchant_order_state USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_merchant_order_state_order_id_unique" ON public.merchant_order_state USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_merchant_order_state_stage" ON public.merchant_order_state USING btree (stage) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_navod_klip_area" ON public.navod_klip USING btree (area) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_navod_klip_deleted_at" ON public.navod_klip USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_navod_klip_key_unique" ON public.navod_klip USING btree (key) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_newsletter_campaign_campaign_key_unique" ON public.newsletter_campaign USING btree (campaign_key) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_newsletter_campaign_deleted_at" ON public.newsletter_campaign USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_newsletter_campaign_status" ON public.newsletter_campaign USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_newsletter_campaign_tag" ON public.newsletter_campaign USING btree (tag) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_newsletter_event_campaign_key" ON public.newsletter_event USING btree (campaign_key) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_newsletter_event_dedupe_key_unique" ON public.newsletter_event USING btree (dedupe_key) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_newsletter_event_deleted_at" ON public.newsletter_event USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_newsletter_subscriber_deleted_at" ON public.newsletter_subscriber USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_newsletter_subscriber_email_unique" ON public.newsletter_subscriber USING btree (email) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_notification_deleted_at" ON public.notification USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_notification_idempotency_key_unique" ON public.notification USING btree (idempotency_key) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_notification_provider_id" ON public.notification USING btree (provider_id);
CREATE INDEX "IDX_notification_receiver_id" ON public.notification USING btree (receiver_id);
CREATE INDEX "IDX_notification_provider_deleted_at" ON public.notification_provider USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_billing_address_id" ON public."order" USING btree (billing_address_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_currency_code" ON public."order" USING btree (currency_code) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_order_custom_display_id" ON public."order" USING btree (custom_display_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_customer_id" ON public."order" USING btree (customer_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_deleted_at" ON public."order" USING btree (deleted_at);
CREATE INDEX "IDX_order_display_id" ON public."order" USING btree (display_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_is_draft_order" ON public."order" USING btree (is_draft_order) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_region_id" ON public."order" USING btree (region_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_sales_channel_id" ON public."order" USING btree (sales_channel_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_address_id" ON public."order" USING btree (shipping_address_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_address_customer_id" ON public.order_address USING btree (customer_id);
CREATE INDEX "IDX_order_address_deleted_at" ON public.order_address USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_cart_id_-71069c16" ON public.order_cart USING btree (cart_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-71069c16" ON public.order_cart USING btree (deleted_at);
CREATE INDEX "IDX_id_-71069c16" ON public.order_cart USING btree (id);
CREATE INDEX "IDX_order_id_-71069c16" ON public.order_cart USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_change_change_type" ON public.order_change USING btree (change_type);
CREATE INDEX "IDX_order_change_claim_id" ON public.order_change USING btree (claim_id) WHERE ((claim_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_change_deleted_at" ON public.order_change USING btree (deleted_at);
CREATE INDEX "IDX_order_change_exchange_id" ON public.order_change USING btree (exchange_id) WHERE ((exchange_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_change_order_id" ON public.order_change USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_change_order_id_version" ON public.order_change USING btree (order_id, version);
CREATE INDEX "IDX_order_change_return_id" ON public.order_change USING btree (return_id) WHERE ((return_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_change_status" ON public.order_change USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_change_version" ON public.order_change USING btree (order_id, version) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_change_action_claim_id" ON public.order_change_action USING btree (claim_id) WHERE ((claim_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_change_action_deleted_at" ON public.order_change_action USING btree (deleted_at);
CREATE INDEX "IDX_order_change_action_exchange_id" ON public.order_change_action USING btree (exchange_id) WHERE ((exchange_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_change_action_order_change_id" ON public.order_change_action USING btree (order_change_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_change_action_order_id" ON public.order_change_action USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_change_action_ordering" ON public.order_change_action USING btree (ordering) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_change_action_return_id" ON public.order_change_action USING btree (return_id) WHERE ((return_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_claim_deleted_at" ON public.order_claim USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_claim_display_id" ON public.order_claim USING btree (display_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_claim_order_id" ON public.order_claim USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_claim_return_id" ON public.order_claim USING btree (return_id) WHERE ((return_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_claim_item_claim_id" ON public.order_claim_item USING btree (claim_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_claim_item_deleted_at" ON public.order_claim_item USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_claim_item_item_id" ON public.order_claim_item USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_claim_item_image_claim_item_id" ON public.order_claim_item_image USING btree (claim_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_claim_item_image_deleted_at" ON public.order_claim_item_image USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_order_credit_line_deleted_at" ON public.order_credit_line USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_order_credit_line_order_id" ON public.order_credit_line USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_credit_line_order_id_version" ON public.order_credit_line USING btree (order_id, version) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_exchange_deleted_at" ON public.order_exchange USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_exchange_display_id" ON public.order_exchange USING btree (display_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_exchange_order_id" ON public.order_exchange USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_exchange_return_id" ON public.order_exchange USING btree (return_id) WHERE ((return_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_exchange_item_deleted_at" ON public.order_exchange_item USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_exchange_item_exchange_id" ON public.order_exchange_item USING btree (exchange_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_exchange_item_item_id" ON public.order_exchange_item USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-e8d2543e" ON public.order_fulfillment USING btree (deleted_at);
CREATE INDEX "IDX_fulfillment_id_-e8d2543e" ON public.order_fulfillment USING btree (fulfillment_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_id_-e8d2543e" ON public.order_fulfillment USING btree (id);
CREATE INDEX "IDX_order_id_-e8d2543e" ON public.order_fulfillment USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_item_deleted_at" ON public.order_item USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_order_item_item_id" ON public.order_item USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_item_order_id" ON public.order_item USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_item_order_id_version" ON public.order_item USING btree (order_id, version) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_line_item_product_type_id" ON public.order_line_item USING btree (product_type_id) WHERE ((deleted_at IS NULL) AND (product_type_id IS NOT NULL));
CREATE INDEX "IDX_order_line_item_product_id" ON public.order_line_item USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_line_item_variant_id" ON public.order_line_item USING btree (variant_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_line_item_adjustment_item_id" ON public.order_line_item_adjustment USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_line_item_tax_line_item_id" ON public.order_line_item_tax_line USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_f42b9949" ON public.order_payment_collection USING btree (deleted_at);
CREATE INDEX "IDX_id_f42b9949" ON public.order_payment_collection USING btree (id);
CREATE INDEX "IDX_order_id_f42b9949" ON public.order_payment_collection USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_payment_collection_id_f42b9949" ON public.order_payment_collection USING btree (payment_collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-71518339" ON public.order_promotion USING btree (deleted_at);
CREATE INDEX "IDX_id_-71518339" ON public.order_promotion USING btree (id);
CREATE INDEX "IDX_order_id_-71518339" ON public.order_promotion USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_id_-71518339" ON public.order_promotion USING btree (promotion_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_claim_id" ON public.order_shipping USING btree (claim_id) WHERE ((claim_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_shipping_deleted_at" ON public.order_shipping USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_order_shipping_exchange_id" ON public.order_shipping USING btree (exchange_id) WHERE ((exchange_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_shipping_item_id" ON public.order_shipping USING btree (shipping_method_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_order_id" ON public.order_shipping USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_order_id_version" ON public.order_shipping USING btree (order_id, version) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_return_id" ON public.order_shipping USING btree (return_id) WHERE ((return_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_shipping_shipping_method_id" ON public.order_shipping USING btree (shipping_method_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_method_shipping_option_id" ON public.order_shipping_method USING btree (shipping_option_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_method_adjustment_shipping_method_id" ON public.order_shipping_method_adjustment USING btree (shipping_method_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_order_shipping_method_adjustment_version_shipping_method" ON public.order_shipping_method_adjustment USING btree (version, shipping_method_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_shipping_method_tax_line_shipping_method_id" ON public.order_shipping_method_tax_line USING btree (shipping_method_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_summary_deleted_at" ON public.order_summary USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_order_summary_order_id_version" ON public.order_summary USING btree (order_id, version) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_transaction_claim_id" ON public.order_transaction USING btree (claim_id) WHERE ((claim_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_transaction_currency_code" ON public.order_transaction USING btree (currency_code) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_transaction_exchange_id" ON public.order_transaction USING btree (exchange_id) WHERE ((exchange_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_order_transaction_order_id" ON public.order_transaction USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_transaction_order_id_version" ON public.order_transaction USING btree (order_id, version) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_transaction_reference_id" ON public.order_transaction USING btree (reference_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_order_transaction_return_id" ON public.order_transaction USING btree (return_id) WHERE ((return_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_parcel_tracking_deleted_at" ON public.parcel_tracking USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_parcel_tracking_done" ON public.parcel_tracking USING btree (done) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_parcel_tracking_order_id_unique" ON public.parcel_tracking USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_payment_deleted_at" ON public.payment USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_payment_payment_collection_id" ON public.payment USING btree (payment_collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_payment_payment_session_id" ON public.payment USING btree (payment_session_id);
CREATE UNIQUE INDEX "IDX_payment_payment_session_id_unique" ON public.payment USING btree (payment_session_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_payment_provider_id" ON public.payment USING btree (provider_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_payment_collection_deleted_at" ON public.payment_collection USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_payment_provider_deleted_at" ON public.payment_provider USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_payment_session_deleted_at" ON public.payment_session USING btree (deleted_at);
CREATE INDEX "IDX_payment_session_payment_collection_id" ON public.payment_session USING btree (payment_collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_currency_code" ON public.price USING btree (currency_code) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_deleted_at" ON public.price USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_price_price_list_id" ON public.price USING btree (price_list_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_price_set_id" ON public.price USING btree (price_set_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_history_entry_deleted_at" ON public.price_history_entry USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_history_entry_recorded_on" ON public.price_history_entry USING btree (recorded_on) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_price_history_entry_unique_day" ON public.price_history_entry USING btree (variant_id, currency_code, kind, recorded_on) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_list_deleted_at" ON public.price_list USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_price_list_id_status_starts_at_ends_at" ON public.price_list USING btree (id, status, starts_at, ends_at) WHERE ((deleted_at IS NULL) AND (status = 'active'::text));
CREATE INDEX "IDX_price_list_rule_attribute" ON public.price_list_rule USING btree (attribute) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_list_rule_deleted_at" ON public.price_list_rule USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_price_list_rule_price_list_id" ON public.price_list_rule USING btree (price_list_id) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_price_list_rule_value" ON public.price_list_rule USING gin (value) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_price_preference_attribute_value" ON public.price_preference USING btree (attribute, value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_preference_deleted_at" ON public.price_preference USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_price_rule_attribute" ON public.price_rule USING btree (attribute) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_rule_attribute_value" ON public.price_rule USING btree (attribute, value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_rule_attribute_value_price_id" ON public.price_rule USING btree (attribute, value, price_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_rule_deleted_at" ON public.price_rule USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_price_rule_operator" ON public.price_rule USING btree (operator);
CREATE INDEX "IDX_price_rule_operator_value" ON public.price_rule USING btree (operator, value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_rule_price_id" ON public.price_rule USING btree (price_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_price_rule_price_id_attribute_operator_unique" ON public.price_rule USING btree (price_id, attribute, operator) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_price_set_deleted_at" ON public.price_set USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_product_collection_id" ON public.product USING btree (collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_deleted_at" ON public.product USING btree (deleted_at);
CREATE UNIQUE INDEX "IDX_product_handle_unique" ON public.product USING btree (handle) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_status" ON public.product USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_type_id" ON public.product USING btree (type_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_category_handle_unique" ON public.product_category USING btree (handle) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_category_parent_category_id" ON public.product_category USING btree (parent_category_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_category_path" ON public.product_category USING btree (mpath) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_collection_handle_unique" ON public.product_collection USING btree (handle) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_collection_deleted_at" ON public.product_collection USING btree (deleted_at);
CREATE INDEX "IDX_product_option_deleted_at" ON public.product_option USING btree (deleted_at);
CREATE UNIQUE INDEX "IDX_product_option_global_title_unique" ON public.product_option USING btree (title) WHERE ((deleted_at IS NULL) AND (is_exclusive = false));
CREATE UNIQUE INDEX "IDX_option_value_option_id_unique" ON public.product_option_value USING btree (option_id, value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_option_value_deleted_at" ON public.product_option_value USING btree (deleted_at);
CREATE INDEX "IDX_product_option_value_option_id" ON public.product_option_value USING btree (option_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_product_option_deleted_at" ON public.product_product_option USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_product_option_product_id" ON public.product_product_option USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_product_option_product_option_id" ON public.product_product_option USING btree (product_option_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_product_option_value_deleted_at" ON public.product_product_option_value USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_product_option_value_product_option_value_id" ON public.product_product_option_value USING btree (product_option_value_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_product_option_value_product_product_option_id" ON public.product_product_option_value USING btree (product_product_option_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_production_profile_deleted_at" ON public.product_production_profile USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_product_production_profile_product_id_unique" ON public.product_production_profile USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_20b454295" ON public.product_sales_channel USING btree (deleted_at);
CREATE INDEX "IDX_id_20b454295" ON public.product_sales_channel USING btree (id);
CREATE INDEX "IDX_product_id_20b454295" ON public.product_sales_channel USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_sales_channel_id_20b454295" ON public.product_sales_channel USING btree (sales_channel_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_17a262437" ON public.product_shipping_profile USING btree (deleted_at);
CREATE INDEX "IDX_id_17a262437" ON public.product_shipping_profile USING btree (id);
CREATE INDEX "IDX_product_id_17a262437" ON public.product_shipping_profile USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_profile_id_17a262437" ON public.product_shipping_profile USING btree (shipping_profile_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_tag_deleted_at" ON public.product_tag USING btree (deleted_at);
CREATE UNIQUE INDEX "IDX_tag_value_unique" ON public.product_tag USING btree (value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_type_deleted_at" ON public.product_type USING btree (deleted_at);
CREATE UNIQUE INDEX "IDX_type_value_unique" ON public.product_type USING btree (value) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_product_variant_barcode_unique" ON public.product_variant USING btree (barcode) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_variant_deleted_at" ON public.product_variant USING btree (deleted_at);
CREATE UNIQUE INDEX "IDX_product_variant_ean_unique" ON public.product_variant USING btree (ean) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_variant_id_product_id" ON public.product_variant USING btree (id, product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_variant_product_id" ON public.product_variant USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_product_variant_sku_unique" ON public.product_variant USING btree (sku) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_product_variant_upc_unique" ON public.product_variant USING btree (upc) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_17b4c4e35" ON public.product_variant_inventory_item USING btree (deleted_at);
CREATE INDEX "IDX_id_17b4c4e35" ON public.product_variant_inventory_item USING btree (id);
CREATE INDEX "IDX_inventory_item_id_17b4c4e35" ON public.product_variant_inventory_item USING btree (inventory_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_variant_id_17b4c4e35" ON public.product_variant_inventory_item USING btree (variant_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_52b23597" ON public.product_variant_price_set USING btree (deleted_at);
CREATE INDEX "IDX_id_52b23597" ON public.product_variant_price_set USING btree (id);
CREATE INDEX "IDX_price_set_id_52b23597" ON public.product_variant_price_set USING btree (price_set_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_variant_id_52b23597" ON public.product_variant_price_set USING btree (variant_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_variant_product_image_deleted_at" ON public.product_variant_product_image USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_variant_product_image_image_id" ON public.product_variant_product_image USING btree (image_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_product_variant_product_image_variant_id" ON public.product_variant_product_image USING btree (variant_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_note_order_id" ON public.production_note USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_note_production_order_id" ON public.production_note USING btree (production_order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_order_deleted_at" ON public.production_order USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_order_line_item_id" ON public.production_order USING btree (line_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_order_order_id" ON public.production_order USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_production_order_order_id_line_item_id_unique" ON public.production_order USING btree (order_id, line_item_id) WHERE ((deleted_at IS NULL) AND (line_item_id IS NOT NULL));
CREATE INDEX "IDX_production_order_stage" ON public.production_order USING btree (stage) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_payment_request_deleted_at" ON public.production_payment_request USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_production_payment_request_idempotency_key_unique" ON public.production_payment_request USING btree (idempotency_key) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_payment_request_payment_collection_id" ON public.production_payment_request USING btree (payment_collection_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_payment_request_payment_session_id" ON public.production_payment_request USING btree (payment_session_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_payment_request_production_order_id" ON public.production_payment_request USING btree (production_order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_production_payment_request_provider_status" ON public.production_payment_request USING btree (provider_status) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_production_payment_request_provider_transaction_id_unique" ON public.production_payment_request USING btree (provider_transaction_id) WHERE ((deleted_at IS NULL) AND (provider_transaction_id IS NOT NULL));
CREATE INDEX "IDX_production_payment_request_status" ON public.production_payment_request USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_campaign_id" ON public.promotion USING btree (campaign_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_deleted_at" ON public.promotion USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_is_automatic" ON public.promotion USING btree (is_automatic) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_status" ON public.promotion USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_type" ON public.promotion USING btree (type);
CREATE UNIQUE INDEX "IDX_unique_promotion_code" ON public.promotion USING btree (code) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_application_method_allocation" ON public.promotion_application_method USING btree (allocation);
CREATE INDEX "IDX_application_method_target_type" ON public.promotion_application_method USING btree (target_type);
CREATE INDEX "IDX_application_method_type" ON public.promotion_application_method USING btree (type);
CREATE INDEX "IDX_promotion_application_method_currency_code" ON public.promotion_application_method USING btree (currency_code) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_promotion_application_method_deleted_at" ON public.promotion_application_method USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_promotion_application_method_promotion_id_unique" ON public.promotion_application_method USING btree (promotion_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_promotion_campaign_campaign_identifier_unique" ON public.promotion_campaign USING btree (campaign_identifier) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_campaign_deleted_at" ON public.promotion_campaign USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_campaign_budget_type" ON public.promotion_campaign_budget USING btree (type);
CREATE UNIQUE INDEX "IDX_promotion_campaign_budget_campaign_id_unique" ON public.promotion_campaign_budget USING btree (campaign_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_campaign_budget_deleted_at" ON public.promotion_campaign_budget USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_promotion_campaign_budget_usage_attribute_value_budget_id_u" ON public.promotion_campaign_budget_usage USING btree (attribute_value, budget_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_campaign_budget_usage_budget_id" ON public.promotion_campaign_budget_usage USING btree (budget_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_campaign_budget_usage_deleted_at" ON public.promotion_campaign_budget_usage USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_rule_attribute" ON public.promotion_rule USING btree (attribute);
CREATE INDEX "IDX_promotion_rule_attribute_operator" ON public.promotion_rule USING btree (attribute, operator) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_rule_attribute_operator_id" ON public.promotion_rule USING btree (operator, attribute, id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_rule_deleted_at" ON public.promotion_rule USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_rule_operator" ON public.promotion_rule USING btree (operator);
CREATE INDEX "IDX_promotion_rule_value_deleted_at" ON public.promotion_rule_value USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_rule_value_promotion_rule_id" ON public.promotion_rule_value USING btree (promotion_rule_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_rule_value_rule_id_value" ON public.promotion_rule_value USING btree (promotion_rule_id, value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_promotion_rule_value_value" ON public.promotion_rule_value USING btree (value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_property_label_deleted_at" ON public.property_label USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_property_label_entity" ON public.property_label USING btree (entity) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_property_label_entity_property_unique" ON public.property_label USING btree (entity, property) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_provider_identity_auth_identity_id" ON public.provider_identity USING btree (auth_identity_id);
CREATE INDEX "IDX_provider_identity_deleted_at" ON public.provider_identity USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_provider_identity_provider_entity_id" ON public.provider_identity USING btree (entity_id, provider);
CREATE INDEX "IDX_deleted_at_-1d67bae40" ON public.publishable_api_key_sales_channel USING btree (deleted_at);
CREATE INDEX "IDX_id_-1d67bae40" ON public.publishable_api_key_sales_channel USING btree (id);
CREATE INDEX "IDX_publishable_key_id_-1d67bae40" ON public.publishable_api_key_sales_channel USING btree (publishable_key_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_sales_channel_id_-1d67bae40" ON public.publishable_api_key_sales_channel USING btree (sales_channel_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_refund_deleted_at" ON public.refund USING btree (deleted_at);
CREATE INDEX "IDX_refund_payment_id" ON public.refund USING btree (payment_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_refund_refund_reason_id" ON public.refund USING btree (refund_reason_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_refund_reason_deleted_at" ON public.refund_reason USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_region_deleted_at" ON public.region USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_region_country_deleted_at" ON public.region_country USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_region_country_region_id" ON public.region_country USING btree (region_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_region_country_region_id_iso_2_unique" ON public.region_country USING btree (region_id, iso_2);
CREATE INDEX "IDX_deleted_at_1c934dab0" ON public.region_payment_provider USING btree (deleted_at);
CREATE INDEX "IDX_id_1c934dab0" ON public.region_payment_provider USING btree (id);
CREATE INDEX "IDX_payment_provider_id_1c934dab0" ON public.region_payment_provider USING btree (payment_provider_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_region_id_1c934dab0" ON public.region_payment_provider USING btree (region_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_reservation_item_deleted_at" ON public.reservation_item USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_reservation_item_inventory_item_id" ON public.reservation_item USING btree (inventory_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_reservation_item_line_item_id" ON public.reservation_item USING btree (line_item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_reservation_item_location_id" ON public.reservation_item USING btree (location_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_restock_subscription_deleted_at" ON public.restock_subscription USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_restock_subscription_variant_id_sales_channel_id_email_uniq" ON public.restock_subscription USING btree (variant_id, sales_channel_id, email) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_claim_id" ON public.return USING btree (claim_id) WHERE ((claim_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_return_display_id" ON public.return USING btree (display_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_exchange_id" ON public.return USING btree (exchange_id) WHERE ((exchange_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX "IDX_return_order_id" ON public.return USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_-31ea43a" ON public.return_fulfillment USING btree (deleted_at);
CREATE INDEX "IDX_fulfillment_id_-31ea43a" ON public.return_fulfillment USING btree (fulfillment_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_id_-31ea43a" ON public.return_fulfillment USING btree (id);
CREATE INDEX "IDX_return_id_-31ea43a" ON public.return_fulfillment USING btree (return_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_item_deleted_at" ON public.return_item USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_item_item_id" ON public.return_item USING btree (item_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_item_reason_id" ON public.return_item USING btree (reason_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_item_return_id" ON public.return_item USING btree (return_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_reason_parent_return_reason_id" ON public.return_reason USING btree (parent_return_reason_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_reason_value" ON public.return_reason USING btree (value) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_request_deleted_at" ON public.return_request USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_request_order_id" ON public.return_request USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_return_request_status" ON public.return_request USING btree (status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_REVIEW_PRODUCT_ID" ON public.review USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_review_deleted_at" ON public.review USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_sales_channel_deleted_at" ON public.sales_channel USING btree (deleted_at);
CREATE INDEX "IDX_deleted_at_26d06f470" ON public.sales_channel_stock_location USING btree (deleted_at);
CREATE INDEX "IDX_id_26d06f470" ON public.sales_channel_stock_location USING btree (id);
CREATE INDEX "IDX_sales_channel_id_26d06f470" ON public.sales_channel_stock_location USING btree (sales_channel_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_stock_location_id_26d06f470" ON public.sales_channel_stock_location USING btree (stock_location_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX idx_script_name_unique ON public.script_migrations USING btree (script_name);
CREATE INDEX "IDX_seasonal_selection_deleted_at" ON public.seasonal_selection USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_seasonal_selection_ends_at" ON public.seasonal_selection USING btree (ends_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_seasonal_selection_handle_unique" ON public.seasonal_selection USING btree (handle) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_seasonal_selection_linked_price_list_id" ON public.seasonal_selection USING btree (linked_price_list_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_seasonal_selection_publication_status" ON public.seasonal_selection USING btree (publication_status) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_seasonal_selection_starts_at" ON public.seasonal_selection USING btree (starts_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_seasonal_selection_item_deleted_at" ON public.seasonal_selection_item USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_seasonal_selection_item_product_id" ON public.seasonal_selection_item USING btree (product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_seasonal_selection_item_selection_id" ON public.seasonal_selection_item USING btree (selection_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_seasonal_selection_item_selection_product_unique" ON public.seasonal_selection_item USING btree (selection_id, product_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_service_zone_deleted_at" ON public.service_zone USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_service_zone_fulfillment_set_id" ON public.service_zone USING btree (fulfillment_set_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_service_zone_name_unique" ON public.service_zone USING btree (name) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_label_deleted_at" ON public.shipping_label USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_label_order_id" ON public.shipping_label USING btree (order_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_shipping_label_request_key_unique" ON public.shipping_label USING btree (request_key) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_option_deleted_at" ON public.shipping_option USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_shipping_option_provider_id" ON public.shipping_option USING btree (provider_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_option_service_zone_id" ON public.shipping_option USING btree (service_zone_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_option_shipping_option_type_id" ON public.shipping_option USING btree (shipping_option_type_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_option_shipping_profile_id" ON public.shipping_option USING btree (shipping_profile_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_ba32fa9c" ON public.shipping_option_price_set USING btree (deleted_at);
CREATE INDEX "IDX_id_ba32fa9c" ON public.shipping_option_price_set USING btree (id);
CREATE INDEX "IDX_price_set_id_ba32fa9c" ON public.shipping_option_price_set USING btree (price_set_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_option_id_ba32fa9c" ON public.shipping_option_price_set USING btree (shipping_option_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_option_rule_deleted_at" ON public.shipping_option_rule USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_shipping_option_rule_shipping_option_id" ON public.shipping_option_rule USING btree (shipping_option_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_shipping_option_type_deleted_at" ON public.shipping_option_type USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_shipping_profile_deleted_at" ON public.shipping_profile USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE UNIQUE INDEX "IDX_shipping_profile_name_unique" ON public.shipping_profile USING btree (name) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_site_document_deleted_at" ON public.site_document USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_site_document_key_unique" ON public.site_document USING btree (key) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_stock_location_address_id_unique" ON public.stock_location USING btree (address_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_stock_location_deleted_at" ON public.stock_location USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_stock_location_address_deleted_at" ON public.stock_location_address USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_store_deleted_at" ON public.store USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_store_currency_deleted_at" ON public.store_currency USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_store_currency_store_id" ON public.store_currency USING btree (store_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_store_locale_deleted_at" ON public.store_locale USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_store_locale_store_id" ON public.store_locale USING btree (store_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_tax_provider_deleted_at" ON public.tax_provider USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_single_default_region" ON public.tax_rate USING btree (tax_region_id) WHERE ((is_default = true) AND (deleted_at IS NULL));
CREATE INDEX "IDX_tax_rate_deleted_at" ON public.tax_rate USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_tax_rate_tax_region_id" ON public.tax_rate USING btree (tax_region_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_tax_rate_rule_deleted_at" ON public.tax_rate_rule USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_tax_rate_rule_reference_id" ON public.tax_rate_rule USING btree (reference_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_tax_rate_rule_tax_rate_id" ON public.tax_rate_rule USING btree (tax_rate_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_tax_rate_rule_unique_rate_reference" ON public.tax_rate_rule USING btree (tax_rate_id, reference_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_tax_region_deleted_at" ON public.tax_region USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX "IDX_tax_region_parent_id" ON public.tax_region USING btree (parent_id);
CREATE INDEX "IDX_tax_region_provider_id" ON public.tax_region USING btree (provider_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_tax_region_unique_country_nullable_province" ON public.tax_region USING btree (country_code) WHERE ((province_code IS NULL) AND (deleted_at IS NULL));
CREATE UNIQUE INDEX "IDX_tax_region_unique_country_province" ON public.tax_region USING btree (country_code, province_code) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_user_deleted_at" ON public."user" USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE UNIQUE INDEX "IDX_user_email_unique" ON public."user" USING btree (email) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_user_preference_deleted_at" ON public.user_preference USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_user_preference_user_id" ON public.user_preference USING btree (user_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_user_preference_user_id_key_unique" ON public.user_preference USING btree (user_id, key) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_deleted_at_64ff0c4c" ON public.user_rbac_role USING btree (deleted_at);
CREATE INDEX "IDX_id_64ff0c4c" ON public.user_rbac_role USING btree (id);
CREATE INDEX "IDX_rbac_role_id_64ff0c4c" ON public.user_rbac_role USING btree (rbac_role_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_user_id_64ff0c4c" ON public.user_rbac_role USING btree (user_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_variant_price_snapshot_deleted_at" ON public.variant_price_snapshot USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_variant_price_snapshot_variant_id_unique" ON public.variant_price_snapshot USING btree (variant_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_variant_production_profile_deleted_at" ON public.variant_production_profile USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_variant_production_profile_variant_id_unique" ON public.variant_production_profile USING btree (variant_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_view_configuration_deleted_at" ON public.view_configuration USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_view_configuration_entity_is_system_default" ON public.view_configuration USING btree (entity, is_system_default) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_view_configuration_entity_user_id" ON public.view_configuration USING btree (entity, user_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_view_configuration_user_id" ON public.view_configuration USING btree (user_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_wishlist_customer_id_sales_channel_id_unique" ON public.wishlist USING btree (customer_id, sales_channel_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_wishlist_deleted_at" ON public.wishlist USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_wishlist_item_deleted_at" ON public.wishlist_item USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_wishlist_item_product_variant_id_wishlist_id_unique" ON public.wishlist_item USING btree (product_variant_id, wishlist_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_wishlist_item_wishlist_id" ON public.wishlist_item USING btree (wishlist_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_deleted_at" ON public.workflow_execution USING btree (deleted_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_id" ON public.workflow_execution USING btree (id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_retention_time_updated_at_state" ON public.workflow_execution USING btree (retention_time, updated_at, state) WHERE ((deleted_at IS NULL) AND (retention_time IS NOT NULL));
CREATE INDEX "IDX_workflow_execution_run_id" ON public.workflow_execution USING btree (run_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_state" ON public.workflow_execution USING btree (state) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_state_updated_at" ON public.workflow_execution USING btree (state, updated_at) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_transaction_id" ON public.workflow_execution USING btree (transaction_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_updated_at_retention_time" ON public.workflow_execution USING btree (updated_at, retention_time) WHERE ((deleted_at IS NULL) AND (retention_time IS NOT NULL) AND (state IN ('done', 'failed', 'reverted')));
CREATE INDEX "IDX_workflow_execution_workflow_id" ON public.workflow_execution USING btree (workflow_id) WHERE (deleted_at IS NULL);
CREATE INDEX "IDX_workflow_execution_workflow_id_transaction_id" ON public.workflow_execution USING btree (workflow_id, transaction_id) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX "IDX_workflow_execution_workflow_id_transaction_id_run_id_unique" ON public.workflow_execution USING btree (workflow_id, transaction_id, run_id) WHERE (deleted_at IS NULL);

-- Záznamy migrací Medusy, které tohle schéma obsahuje (aby je Medusa nepouštěla znovu).
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240307161216', '2026-12-04T18:35:07.895Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241210073813', '2026-12-04T18:35:07.895Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250106142624', '2026-12-04T18:35:07.895Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250120110820', '2026-12-04T18:35:07.895Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240307132720', '2026-12-04T18:35:08.500Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240719123015', '2026-12-04T18:35:08.500Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241213063611', '2026-12-04T18:35:08.500Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251010131115', '2026-12-04T18:35:08.500Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('InitialSetup20240401153642', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240601111544', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration202408271511', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241122120331', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241125090957', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250411073236', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250516081326', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250910154539', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250911092221', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250929204438', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251008132218', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251011090511', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251022153442', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251029150809', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251110180907', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251113183352', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260224120000', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260301002050', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260306120000', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260623180000', '2026-12-04T18:35:16.487Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20230929122253', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240322094407', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240322113359', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240322120125', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240626133555', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240704094505', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241127114534', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241127223829', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241128055359', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241212190401', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250408145122', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250409122219', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251009110625', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251112192723', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260429163502', '2026-12-04T18:35:17.671Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240227120221', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240617102917', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240624153824', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241211061114', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250113094144', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250120110700', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250226130616', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250508081510', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250828075407', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250909083125', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250916120552', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250917143818', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250919122137', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251006000000', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251015113934', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251107050148', '2026-12-04T18:35:18.538Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240124154000', '2026-12-04T18:35:19.438Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240524123112', '2026-12-04T18:35:19.438Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240602110946', '2026-12-04T18:35:19.438Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241211074630', '2026-12-04T18:35:19.438Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251010130829', '2026-12-04T18:35:19.438Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240115152146', '2026-12-04T18:35:19.773Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240222170223', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240831125857', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241106085918', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241205095237', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241216183049', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241218091938', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250120115059', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250212131240', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250326151602', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250508081553', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251017153909', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251208130704', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260626000000', '2026-12-04T18:35:19.949Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240205173216', '2026-12-04T18:35:20.591Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240624200006', '2026-12-04T18:35:20.591Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250120110744', '2026-12-04T18:35:20.591Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('InitialSetup20240221144943', '2026-12-04T18:35:20.858Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240604080145', '2026-12-04T18:35:20.858Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241205122700', '2026-12-04T18:35:20.858Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251015123842', '2026-12-04T18:35:20.858Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('InitialSetup20240227075933', '2026-12-04T18:35:21.117Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240621145944', '2026-12-04T18:35:21.117Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241206083313', '2026-12-04T18:35:21.117Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251202184737', '2026-12-04T18:35:21.117Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251212161429', '2026-12-04T18:35:21.117Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240227090331', '2026-12-04T18:35:21.678Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240710135844', '2026-12-04T18:35:21.678Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240924114005', '2026-12-04T18:35:21.678Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241212052837', '2026-12-04T18:35:21.678Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('InitialSetup20240228133303', '2026-12-04T18:35:21.995Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240624082354', '2026-12-04T18:35:21.995Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240225134525', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240806072619', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241211151053', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250115160517', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250120110552', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250123122334', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250206105639', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250207132723', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250625084134', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250924135437', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250929124701', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260411223700', '2026-12-04T18:35:22.204Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240219102530', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240604100512', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240715102100', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240715174100', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240716081800', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240801085921', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240821164505', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240821170920', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240827133639', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240902195921', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240913092514', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240930122627', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241014142943', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241106085223', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241129124827', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241217162224', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250326151554', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250522181137', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250702095353', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250704120229', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250910130000', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251016160403', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251016182939', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251017155709', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251114100559', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251125164002', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251210112909', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251210112924', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251225120947', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260106185528', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260625000000', '2026-12-04T18:35:23.677Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250717162007', '2026-12-04T18:35:25.154Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260127081758', '2026-12-04T18:35:25.154Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260615151246', '2026-12-04T18:35:25.154Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240205025928', '2026-12-04T18:35:25.425Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240529080336', '2026-12-04T18:35:25.425Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241202100304', '2026-12-04T18:35:25.425Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260514083900', '2026-12-04T18:35:25.425Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260525090000', '2026-12-04T18:35:25.425Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260604120000', '2026-12-04T18:35:25.425Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260616075929', '2026-12-04T18:35:25.425Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240214033943', '2026-12-04T18:35:26.421Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240703095850', '2026-12-04T18:35:26.421Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241202103352', '2026-12-04T18:35:26.421Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240311145700_InitialSetupMigration', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240821170957', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240917161003', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241217110416', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250113122235', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250120115002', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250822130931', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250825132614', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251114133146', '2026-12-04T18:35:27.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240509083918_InitialSetupMigration', '2026-12-04T18:35:28.894Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240628075401', '2026-12-04T18:35:28.894Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20240830094712', '2026-12-04T18:35:28.894Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250120110514', '2026-12-04T18:35:28.894Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251028172715', '2026-12-04T18:35:28.894Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251121123942', '2026-12-04T18:35:28.894Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20251121150408', '2026-12-04T18:35:28.894Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20231228143900', '2026-12-04T18:35:29.647Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241206101446', '2026-12-04T18:35:29.647Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250128174331', '2026-12-04T18:35:29.647Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250505092459', '2026-12-04T18:35:29.647Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250819104213', '2026-12-04T18:35:29.647Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250819110924', '2026-12-04T18:35:29.647Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250908080305', '2026-12-04T18:35:29.647Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250123095853', '2026-12-04T18:35:30.394Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250312151153', '2026-12-04T18:35:30.824Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250313081542', '2026-12-04T18:35:30.824Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250801UpdateReviewStatusEnum', '2026-12-04T18:35:30.824Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260805090000', '2026-12-04T18:35:30.824Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261014153743', '2026-12-04T18:35:30.824Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20241203150813', '2026-12-04T18:35:31.054Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260805090001', '2026-12-04T18:35:31.203Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260818090000', '2026-12-04T18:35:31.203Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260819132145', '2026-12-04T18:35:31.203Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260805100000', '2026-12-04T18:35:31.652Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261006180000', '2026-12-04T18:35:31.652Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261006190000', '2026-12-04T18:35:31.652Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261007100000', '2026-12-04T18:35:31.652Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261009180000', '2026-12-04T18:35:31.652Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261011200000', '2026-12-04T18:35:31.652Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261014200000', '2026-12-04T18:35:31.652Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261009100000', '2026-12-04T18:35:31.865Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260805073000', '2026-12-04T18:35:32.020Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261014153217', '2026-12-04T18:35:32.183Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261015120000', '2026-12-04T18:35:32.354Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261129120000', '2026-12-04T18:35:32.536Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261201160000', '2026-12-04T18:35:32.706Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261130160000', '2026-12-04T18:35:32.878Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261119120000', '2026-12-04T18:35:33.047Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20250807214216', '2026-12-04T18:35:33.219Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260801221509', '2026-12-04T18:35:33.219Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260801221505', '2026-12-04T18:35:33.412Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260801221725', '2026-12-04T18:35:33.412Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260804180000', '2026-12-04T18:35:33.412Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260801221507', '2026-12-04T18:35:33.649Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260801221726', '2026-12-04T18:35:33.649Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260806120000', '2026-12-04T18:35:33.649Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260801221508', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260801221727', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260802000001', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260804120000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260806150000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261003120000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261006000000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261006170000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261010120000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261020120000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261020180000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261030120000', '2026-12-04T18:35:33.834Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260907090000', '2026-12-04T18:35:34.324Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260818093000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260819110000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20260820110000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261014120000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261024120000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261028120000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261028180000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261028200000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261108120000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261108130000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261109120000', '2026-12-04T18:35:34.481Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261024150000', '2026-12-04T18:35:34.846Z');
INSERT INTO "mikro_orm_migrations" ("name", "executed_at") VALUES ('Migration20261103180000', '2026-12-04T18:35:35.040Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('cart_payment_collection', '{"toModel":"payment_collection","toModule":"payment","fromModel":"cart","fromModule":"cart"}', '2026-12-04T18:35:35.954Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('cart_promotion', '{"toModel":"promotions","toModule":"promotion","fromModel":"cart","fromModule":"cart"}', '2026-12-04T18:35:35.979Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('customer_account_holder', '{"toModel":"account_holder","toModule":"payment","fromModel":"customer","fromModule":"customer"}', '2026-12-04T18:35:35.991Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('location_fulfillment_provider', '{"toModel":"fulfillment_provider","toModule":"fulfillment","fromModel":"location","fromModule":"stock_location"}', '2026-12-04T18:35:36.003Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('location_fulfillment_set', '{"toModel":"fulfillment_set","toModule":"fulfillment","fromModel":"location","fromModule":"stock_location"}', '2026-12-04T18:35:36.012Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('invite_rbac_role', '{"toModel":"rbac_role","toModule":"rbac","fromModel":"invite","fromModule":"user"}', '2026-12-04T18:35:36.024Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('order_cart', '{"toModel":"cart","toModule":"cart","fromModel":"order","fromModule":"order"}', '2026-12-04T18:35:36.037Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('order_fulfillment', '{"toModel":"fulfillments","toModule":"fulfillment","fromModel":"order","fromModule":"order"}', '2026-12-04T18:35:36.050Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('order_payment_collection', '{"toModel":"payment_collection","toModule":"payment","fromModel":"order","fromModule":"order"}', '2026-12-04T18:35:36.063Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('order_promotion', '{"toModel":"promotions","toModule":"promotion","fromModel":"order","fromModule":"order"}', '2026-12-04T18:35:36.076Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('return_fulfillment', '{"toModel":"fulfillments","toModule":"fulfillment","fromModel":"return","fromModule":"order"}', '2026-12-04T18:35:36.086Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('product_sales_channel', '{"toModel":"sales_channel","toModule":"sales_channel","fromModel":"product","fromModule":"product"}', '2026-12-04T18:35:36.099Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('product_shipping_profile', '{"toModel":"shipping_profile","toModule":"fulfillment","fromModel":"product","fromModule":"product"}', '2026-12-04T18:35:36.113Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('product_variant_inventory_item', '{"toModel":"inventory","toModule":"inventory","fromModel":"variant","fromModule":"product"}', '2026-12-04T18:35:36.124Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('product_variant_price_set', '{"toModel":"price_set","toModule":"pricing","fromModel":"variant","fromModule":"product"}', '2026-12-04T18:35:36.134Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('publishable_api_key_sales_channel', '{"toModel":"sales_channel","toModule":"sales_channel","fromModel":"api_key","fromModule":"api_key"}', '2026-12-04T18:35:36.144Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('region_payment_provider', '{"toModel":"payment_provider","toModule":"payment","fromModel":"region","fromModule":"region"}', '2026-12-04T18:35:36.153Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('sales_channel_stock_location', '{"toModel":"location","toModule":"stock_location","fromModel":"sales_channel","fromModule":"sales_channel"}', '2026-12-04T18:35:36.165Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('shipping_option_price_set', '{"toModel":"price_set","toModule":"pricing","fromModel":"shipping_option","fromModule":"fulfillment"}', '2026-12-04T18:35:36.174Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('user_rbac_role', '{"toModel":"rbac_role","toModule":"rbac","fromModel":"user","fromModule":"user"}', '2026-12-04T18:35:36.183Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('bundledproduct_bundle_item_product_product_variant', '{"toModel":"product_variant","toModule":"product","fromModel":"bundle_item","fromModule":"bundledProduct"}', '2026-12-04T18:35:36.192Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('bundledproduct_bundle_item_product_product', '{"toModel":"product","toModule":"product","fromModel":"bundle_item","fromModule":"bundledProduct"}', '2026-12-04T18:35:36.204Z');
INSERT INTO "link_module_migrations" ("table_name", "link_descriptor", "created_at") VALUES ('bundledproduct_bundle_product_product', '{"toModel":"product","toModule":"product","fromModel":"bundle","fromModule":"bundledProduct"}', '2026-12-04T18:35:36.215Z');
INSERT INTO "script_migrations" ("script_name", "created_at", "finished_at") VALUES ('migrate-normalize-currency-codes-normalization.js', '2026-12-04T18:36:28.298Z', '2026-12-04T18:36:28.448Z');
INSERT INTO "script_migrations" ("script_name", "created_at", "finished_at") VALUES ('migrate-product-option-link-ids.js', '2026-12-04T18:36:28.481Z', '2026-12-04T18:36:28.501Z');
INSERT INTO "script_migrations" ("script_name", "created_at", "finished_at") VALUES ('migrate-product-shipping-profile.js', '2026-12-04T18:36:28.539Z', '2026-12-04T18:36:28.583Z');
INSERT INTO "script_migrations" ("script_name", "created_at", "finished_at") VALUES ('migrate-tax-region-provider.js', '2026-12-04T18:36:28.619Z', '2026-12-04T18:36:28.645Z');
INSERT INTO "script_migrations" ("script_name", "created_at", "finished_at") VALUES ('reconcile-inventory-reserved-quantity.js', '2026-12-04T18:36:28.678Z', '2026-12-04T18:36:28.704Z');
SELECT setval('mikro_orm_migrations_id_seq', (SELECT coalesce(max(id), 1) FROM "mikro_orm_migrations"));
SELECT setval('link_module_migrations_id_seq', (SELECT coalesce(max(id), 1) FROM "link_module_migrations"));
SELECT setval('script_migrations_id_seq', (SELECT coalesce(max(id), 1) FROM "script_migrations"));
