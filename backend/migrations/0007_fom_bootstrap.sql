-- Základ obchodu FOM pro prázdnou databázi (9. 12. 2026): obchod, měny, prodejní kanál, klíč webu,
-- oblasti, platby, sklad, doprava, daně. Bez zboží, zákazníků a objednávek. Bezpečné opakovaně (ON CONFLICT DO NOTHING).
-- Vygenerováno z místní FOM DB skriptem gen-bootstrap.cjs; dopravu a ceny upravit ve Studiu.

-- store: 1
INSERT INTO "store" ("id", "name", "default_sales_channel_id", "default_region_id", "default_location_id", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('store_01M91VPT45SA0AG032RQ86AB9Y', 'Demo Shop', 'sc_01M91VPT37AS3ZDTF3RF9CW6DG', NULL, NULL, NULL, '2026-12-05T01:04:45.186Z', '2026-12-05T01:04:45.293Z', NULL) ON CONFLICT DO NOTHING;

-- store_currency: 2
INSERT INTO "store_currency" ("id", "currency_code", "is_default", "store_id", "created_at", "updated_at", "deleted_at") VALUES ('stocur_01M91VPT7ENP27SBBQZPDB19Y8', 'czk', true, 'store_01M91VPT45SA0AG032RQ86AB9Y', '2026-12-05T01:04:45.291Z', '2026-12-05T01:04:45.291Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "store_currency" ("id", "currency_code", "is_default", "store_id", "created_at", "updated_at", "deleted_at") VALUES ('stocur_01M91VPT7ERVMP9F6N3P2A21H0', 'eur', false, 'store_01M91VPT45SA0AG032RQ86AB9Y', '2026-12-05T01:04:45.291Z', '2026-12-05T01:04:45.291Z', NULL) ON CONFLICT DO NOTHING;

-- sales_channel: 1
INSERT INTO "sales_channel" ("id", "name", "description", "is_disabled", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('sc_01M91VPT37AS3ZDTF3RF9CW6DG', 'Default Sales Channel', 'Created by Medusa', false, NULL, '2026-12-05T01:04:45.160Z', '2026-12-05T01:04:45.160Z', NULL) ON CONFLICT DO NOTHING;

-- api_key: Webshop (nový token)
INSERT INTO "api_key" ("id", "token", "salt", "redacted", "title", "type", "last_used_at", "created_by", "created_at", "revoked_by", "revoked_at", "updated_at", "deleted_at") VALUES ('apk_01M91VPT805T6092WR2EE8KFJ6', 'pk_32cdee71656109e6ebb7cc60ce14ed8df3b7982fd2e01d44529f4f75ed406d8b', '', 'pk_32c***d8b', 'Webshop', 'publishable', NULL, 'seed', '2026-12-05T01:04:45.312Z', NULL, NULL, '2026-12-05T01:04:45.312Z', NULL) ON CONFLICT DO NOTHING;

-- publishable_api_key_sales_channel: 1
INSERT INTO "publishable_api_key_sales_channel" ("publishable_key_id", "sales_channel_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('apk_01M91VPT805T6092WR2EE8KFJ6', 'sc_01M91VPT37AS3ZDTF3RF9CW6DG', 'pksc_01M91VPT88A0ZDYSS8DJSE30ZM', '2026-12-05T01:04:45.320Z', '2026-12-05T01:04:45.320Z', NULL) ON CONFLICT DO NOTHING;

-- region: 2
INSERT INTO "region" ("id", "name", "currency_code", "metadata", "created_at", "updated_at", "deleted_at", "automatic_taxes") VALUES ('reg_01M91VPT8SHJN94P8JR2S8NTJD', 'Česká republika', 'czk', NULL, '2026-12-05T01:04:45.348Z', '2026-12-05T01:04:45.348Z', NULL, true) ON CONFLICT DO NOTHING;
INSERT INTO "region" ("id", "name", "currency_code", "metadata", "created_at", "updated_at", "deleted_at", "automatic_taxes") VALUES ('reg_01M91VPTABB5AEM0TK0RK7CH8G', 'Slovensko', 'eur', NULL, '2026-12-05T01:04:45.396Z', '2026-12-05T01:04:45.396Z', NULL, true) ON CONFLICT DO NOTHING;

-- region_country: 2 zemí do oblastí
UPDATE "region_country" SET "region_id" = 'reg_01M91VPT8SHJN94P8JR2S8NTJD' WHERE "iso_2" = 'cz' AND "region_id" IS NULL;
UPDATE "region_country" SET "region_id" = 'reg_01M91VPTABB5AEM0TK0RK7CH8G' WHERE "iso_2" = 'sk' AND "region_id" IS NULL;

-- payment_provider: 4
INSERT INTO "payment_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('pp_dobirka_ceska-posta', true, '2026-12-05T01:03:56.737Z', '2026-12-05T01:03:56.737Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "payment_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('pp_osobni-odber_pickup', true, '2026-12-05T01:03:56.737Z', '2026-12-05T01:03:56.737Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "payment_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('pp_system_default', true, '2026-12-05T01:03:56.737Z', '2026-12-05T01:03:56.737Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "payment_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('pp_comgate_comgate', true, '2026-12-07T18:52:23.235Z', '2026-12-07T18:52:23.235Z', NULL) ON CONFLICT DO NOTHING;

-- region_payment_provider: 6
INSERT INTO "region_payment_provider" ("region_id", "payment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('reg_01M91VPT8SHJN94P8JR2S8NTJD', 'pp_comgate_comgate', 'regpp_01M98XMGEMMSCEZMSYKH0EVG7S', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "region_payment_provider" ("region_id", "payment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('reg_01M91VPT8SHJN94P8JR2S8NTJD', 'pp_dobirka_ceska-posta', 'regpp_01M91VPT9S0K208WXZBJ449B29', '2026-12-05T01:04:45.369Z', '2026-12-05T01:04:45.369Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "region_payment_provider" ("region_id", "payment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('reg_01M91VPT8SHJN94P8JR2S8NTJD', 'pp_osobni-odber_pickup', 'regpp_01M91VPT9SH9NVQJ63BJG8T64J', '2026-12-05T01:04:45.369Z', '2026-12-05T01:04:45.369Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "region_payment_provider" ("region_id", "payment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('reg_01M91VPTABB5AEM0TK0RK7CH8G', 'pp_osobni-odber_pickup', 'regpp_01M91VPTB7JYB5EGME0P67XGVC', '2026-12-05T01:04:45.415Z', '2026-12-05T01:04:45.415Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "region_payment_provider" ("region_id", "payment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('reg_01M91VPT8SHJN94P8JR2S8NTJD', 'pp_system_default', 'regpp_01M91VPT9RFDK4JPGCF06Y8QJ7', '2026-12-05T01:04:45.369Z', '2026-12-05T01:04:45.369Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "region_payment_provider" ("region_id", "payment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('reg_01M91VPTABB5AEM0TK0RK7CH8G', 'pp_system_default', 'regpp_01M91VPTB7T3ZTE7EYPQX6H7D2', '2026-12-05T01:04:45.415Z', '2026-12-05T01:04:45.415Z', NULL) ON CONFLICT DO NOTHING;

-- stock_location_address: 1
INSERT INTO "stock_location_address" ("id", "created_at", "updated_at", "deleted_at", "address_1", "address_2", "company", "city", "country_code", "phone", "province", "postal_code", "metadata") VALUES ('laddr_01M91VPTCQBM5NSWSXXAG4P906', '2026-12-05T01:04:45.464Z', '2026-12-05T01:04:45.464Z', NULL, 'Ulice 1', NULL, NULL, 'Praha', 'CZ', NULL, NULL, '100 00', NULL) ON CONFLICT DO NOTHING;

-- stock_location: 1
INSERT INTO "stock_location" ("id", "created_at", "updated_at", "deleted_at", "name", "address_id", "metadata") VALUES ('sloc_01M91VPTCQWG14VT3CJ6E95VKE', '2026-12-05T01:04:45.464Z', '2026-12-05T01:04:45.464Z', NULL, 'Provozovna Město', 'laddr_01M91VPTCQBM5NSWSXXAG4P906', NULL) ON CONFLICT DO NOTHING;

-- sales_channel_stock_location: 1
INSERT INTO "sales_channel_stock_location" ("sales_channel_id", "stock_location_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('sc_01M91VPT37AS3ZDTF3RF9CW6DG', 'sloc_01M91VPTCQWG14VT3CJ6E95VKE', 'scloc_01M91VPTD5R4R07RN8HP5A1A9T', '2026-12-05T01:04:45.478Z', '2026-12-05T01:04:45.478Z', NULL) ON CONFLICT DO NOTHING;

-- shipping_profile: 1
INSERT INTO "shipping_profile" ("id", "name", "type", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('sp_01M91VP2FZG5WBZ669KD8F6SPA', 'Default Shipping Profile', 'default', NULL, '2026-12-05T01:04:20.992Z', '2026-12-05T01:04:20.992Z', NULL) ON CONFLICT DO NOTHING;

-- fulfillment_provider: 3
INSERT INTO "fulfillment_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('packeta_packeta', true, '2026-12-05T01:03:56.735Z', '2026-12-05T01:03:56.735Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "fulfillment_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('pickup_osobni-odber', true, '2026-12-05T01:03:56.735Z', '2026-12-05T01:03:56.735Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "fulfillment_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('ceska-posta-fulfillment_balikovna', true, '2026-12-05T01:03:56.735Z', '2026-12-05T01:03:56.735Z', NULL) ON CONFLICT DO NOTHING;

-- fulfillment_set: 2
INSERT INTO "fulfillment_set" ("id", "name", "type", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('fuset_01M91VPTEGE2CJT86DA3EBY0RN', 'Provozovna Město — osobní odběr', 'pickup', NULL, '2026-12-05T01:04:45.520Z', '2026-12-05T01:04:45.520Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "fulfillment_set" ("id", "name", "type", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('fuset_01M91VPTFKGW68V5KNMMKN392V', 'Provozovna Město — doprava', 'shipping', NULL, '2026-12-05T01:04:45.556Z', '2026-12-05T01:04:45.556Z', NULL) ON CONFLICT DO NOTHING;

-- service_zone: 3
INSERT INTO "service_zone" ("id", "name", "metadata", "fulfillment_set_id", "created_at", "updated_at", "deleted_at") VALUES ('serzo_01M91VPTEGCWD5X0RCYMY2WMSC', 'Osobní odběr (CZ + SK)', NULL, 'fuset_01M91VPTEGE2CJT86DA3EBY0RN', '2026-12-05T01:04:45.520Z', '2026-12-05T01:04:45.520Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "service_zone" ("id", "name", "metadata", "fulfillment_set_id", "created_at", "updated_at", "deleted_at") VALUES ('serzo_01M91VPTFK6AN5NP5JSRMXCXHA', 'Česko', NULL, 'fuset_01M91VPTFKGW68V5KNMMKN392V', '2026-12-05T01:04:45.556Z', '2026-12-05T01:04:45.556Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "service_zone" ("id", "name", "metadata", "fulfillment_set_id", "created_at", "updated_at", "deleted_at") VALUES ('serzo_01M91VPTFKWFZVEYFZ890S8DVQ', 'Slovensko', NULL, 'fuset_01M91VPTFKGW68V5KNMMKN392V', '2026-12-05T01:04:45.556Z', '2026-12-05T01:04:45.556Z', NULL) ON CONFLICT DO NOTHING;

-- geo_zone: 4
INSERT INTO "geo_zone" ("id", "type", "country_code", "province_code", "city", "service_zone_id", "postal_expression", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('fgz_01M91VPTEFPPDG0H77EBSW9KJR', 'country', 'cz', NULL, NULL, 'serzo_01M91VPTEGCWD5X0RCYMY2WMSC', NULL, NULL, '2026-12-05T01:04:45.521Z', '2026-12-05T01:04:45.521Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "geo_zone" ("id", "type", "country_code", "province_code", "city", "service_zone_id", "postal_expression", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('fgz_01M91VPTEFKB45PT7XACE0D42A', 'country', 'sk', NULL, NULL, 'serzo_01M91VPTEGCWD5X0RCYMY2WMSC', NULL, NULL, '2026-12-05T01:04:45.521Z', '2026-12-05T01:04:45.521Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "geo_zone" ("id", "type", "country_code", "province_code", "city", "service_zone_id", "postal_expression", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('fgz_01M91VPTFKS40YVAJ8PV1X3H23', 'country', 'cz', NULL, NULL, 'serzo_01M91VPTFK6AN5NP5JSRMXCXHA', NULL, NULL, '2026-12-05T01:04:45.556Z', '2026-12-05T01:04:45.556Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "geo_zone" ("id", "type", "country_code", "province_code", "city", "service_zone_id", "postal_expression", "metadata", "created_at", "updated_at", "deleted_at") VALUES ('fgz_01M91VPTFK86X2082NX77Q3966', 'country', 'sk', NULL, NULL, 'serzo_01M91VPTFKWFZVEYFZ890S8DVQ', NULL, NULL, '2026-12-05T01:04:45.556Z', '2026-12-05T01:04:45.556Z', NULL) ON CONFLICT DO NOTHING;

-- location_fulfillment_set: 2
INSERT INTO "location_fulfillment_set" ("stock_location_id", "fulfillment_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('sloc_01M91VPTCQWG14VT3CJ6E95VKE', 'fuset_01M91VPTEGE2CJT86DA3EBY0RN', 'locfs_01M91VPTFCE2A9K1SPZ4MZ77KX', '2026-12-05T01:04:45.548Z', '2026-12-05T01:04:45.548Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "location_fulfillment_set" ("stock_location_id", "fulfillment_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('sloc_01M91VPTCQWG14VT3CJ6E95VKE', 'fuset_01M91VPTFKGW68V5KNMMKN392V', 'locfs_01M91VPTFY3F4E7FAJZTJNEP66', '2026-12-05T01:04:45.566Z', '2026-12-05T01:04:45.566Z', NULL) ON CONFLICT DO NOTHING;

-- location_fulfillment_provider: 3
INSERT INTO "location_fulfillment_provider" ("stock_location_id", "fulfillment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('sloc_01M91VPTCQWG14VT3CJ6E95VKE', 'ceska-posta-fulfillment_balikovna', 'locfp_01M91VPTDH5NVEGR17XJZSH169', '2026-12-05T01:04:45.490Z', '2026-12-05T01:04:45.490Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "location_fulfillment_provider" ("stock_location_id", "fulfillment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('sloc_01M91VPTCQWG14VT3CJ6E95VKE', 'packeta_packeta', 'locfp_01M98XMGEP0Q18C86ESPCGCFYE', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "location_fulfillment_provider" ("stock_location_id", "fulfillment_provider_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('sloc_01M91VPTCQWG14VT3CJ6E95VKE', 'pickup_osobni-odber', 'locfp_01M91VPTDW6ZG6J86AFA6KVG4X', '2026-12-05T01:04:45.501Z', '2026-12-05T01:04:45.501Z', NULL) ON CONFLICT DO NOTHING;

-- shipping_option_type: 7
INSERT INTO "shipping_option_type" ("id", "label", "description", "code", "created_at", "updated_at", "deleted_at") VALUES ('sotype_01M91VPTH7G6AKW9K7YWCMG8ZD', 'Osobní odběr', 'Vyzvednutí v provozovně', 'personal-pickup', '2026-12-05T01:04:45.608Z', '2026-12-05T01:04:45.608Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_type" ("id", "label", "description", "code", "created_at", "updated_at", "deleted_at") VALUES ('sotype_01M91VPTKHEP8XE9EMD7XMK2Z8', 'Česká pošta', 'Doručení na adresu', 'cp-address', '2026-12-05T01:04:45.681Z', '2026-12-05T01:04:45.681Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_type" ("id", "label", "description", "code", "created_at", "updated_at", "deleted_at") VALUES ('sotype_01M91VPTMRX8KHYDTKGEFSF8CJ', 'Balíkovna', 'Výdejní místo Balíkovna', 'balikovna', '2026-12-05T01:04:45.721Z', '2026-12-05T01:04:45.721Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_type" ("id", "label", "description", "code", "created_at", "updated_at", "deleted_at") VALUES ('sotype_01M91VPTP3KRD1Z9CTDBAJ7502', 'Česká pošta — křehké', 'Křehké zboží na adresu', 'cp-fragile', '2026-12-05T01:04:45.764Z', '2026-12-05T01:04:45.764Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_type" ("id", "label", "description", "code", "created_at", "updated_at", "deleted_at") VALUES ('sotype_01M91VPTQ9Y2HMGSBF9YDKZF4R', 'Česká pošta', 'Doručení na adresu (SK)', 'cp-address-sk', '2026-12-05T01:04:45.801Z', '2026-12-05T01:04:45.801Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_type" ("id", "label", "description", "code", "created_at", "updated_at", "deleted_at") VALUES ('sotype_01M91VPTRFQEG8Q1TZK96WHD3T', 'Česká pošta — křehké', 'Křehké zboží (SK)', 'cp-fragile-sk', '2026-12-05T01:04:45.840Z', '2026-12-05T01:04:45.840Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_type" ("id", "label", "description", "code", "created_at", "updated_at", "deleted_at") VALUES ('sotype_01M98XMGESC63MD2MBAQXZE6QB', 'Zásilkovna', 'Výdejní místo Zásilkovny', 'packeta', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;

-- shipping_option: 7
INSERT INTO "shipping_option" ("id", "name", "price_type", "service_zone_id", "shipping_profile_id", "provider_id", "data", "metadata", "shipping_option_type_id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTH7VGCWAEY3D0VSZ855', 'Osobní odběr v provozovně', 'flat', 'serzo_01M91VPTEGCWD5X0RCYMY2WMSC', 'sp_01M91VP2FZG5WBZ669KD8F6SPA', 'pickup_osobni-odber', '{"id":"personal-pickup","service_code":"PICKUP","personal_pickup":true}', NULL, 'sotype_01M91VPTH7G6AKW9K7YWCMG8ZD', '2026-12-05T01:04:45.608Z', '2026-12-05T01:04:45.608Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option" ("id", "name", "price_type", "service_zone_id", "shipping_profile_id", "provider_id", "data", "metadata", "shipping_option_type_id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTKH2GT75CJPZ0P8YFEG', 'Česká pošta — na adresu', 'flat', 'serzo_01M91VPTFK6AN5NP5JSRMXCXHA', 'sp_01M91VP2FZG5WBZ669KD8F6SPA', 'ceska-posta-fulfillment_balikovna', '{"id":"cp-address","service_code":"DR"}', NULL, 'sotype_01M91VPTKHEP8XE9EMD7XMK2Z8', '2026-12-05T01:04:45.681Z', '2026-12-05T01:04:45.681Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option" ("id", "name", "price_type", "service_zone_id", "shipping_profile_id", "provider_id", "data", "metadata", "shipping_option_type_id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTMRDQRQAF9S7CYXEQDE', 'Balíkovna', 'flat', 'serzo_01M91VPTFK6AN5NP5JSRMXCXHA', 'sp_01M91VP2FZG5WBZ669KD8F6SPA', 'ceska-posta-fulfillment_balikovna', '{"id":"balikovna","service_code":"NB"}', NULL, 'sotype_01M91VPTMRX8KHYDTKGEFSF8CJ', '2026-12-05T01:04:45.721Z', '2026-12-05T01:04:45.721Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option" ("id", "name", "price_type", "service_zone_id", "shipping_profile_id", "provider_id", "data", "metadata", "shipping_option_type_id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTP4FGD8945K7Q7W1T2P', 'Česká pošta — křehké zboží na adresu', 'flat', 'serzo_01M91VPTFK6AN5NP5JSRMXCXHA', 'sp_01M91VP2FZG5WBZ669KD8F6SPA', 'ceska-posta-fulfillment_balikovna', '{"id":"cp-fragile","fragile":true,"service_code":"DR"}', NULL, 'sotype_01M91VPTP3KRD1Z9CTDBAJ7502', '2026-12-05T01:04:45.764Z', '2026-12-05T01:04:45.764Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option" ("id", "name", "price_type", "service_zone_id", "shipping_profile_id", "provider_id", "data", "metadata", "shipping_option_type_id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTQ9QB8V85YF2B3C0WTV', 'Česká pošta — na adresu (Slovensko)', 'flat', 'serzo_01M91VPTFKWFZVEYFZ890S8DVQ', 'sp_01M91VP2FZG5WBZ669KD8F6SPA', 'ceska-posta-fulfillment_balikovna', '{"id":"cp-address","service_code":"DR"}', NULL, 'sotype_01M91VPTQ9Y2HMGSBF9YDKZF4R', '2026-12-05T01:04:45.801Z', '2026-12-05T01:04:45.801Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option" ("id", "name", "price_type", "service_zone_id", "shipping_profile_id", "provider_id", "data", "metadata", "shipping_option_type_id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTRGZBGN3H5YEH0KD2R9', 'Česká pošta — křehké zboží (Slovensko)', 'flat', 'serzo_01M91VPTFKWFZVEYFZ890S8DVQ', 'sp_01M91VP2FZG5WBZ669KD8F6SPA', 'ceska-posta-fulfillment_balikovna', '{"id":"cp-fragile","fragile":true,"service_code":"DR"}', NULL, 'sotype_01M91VPTRFQEG8Q1TZK96WHD3T', '2026-12-05T01:04:45.840Z', '2026-12-05T01:04:45.840Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option" ("id", "name", "price_type", "service_zone_id", "shipping_profile_id", "provider_id", "data", "metadata", "shipping_option_type_id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M98XMGESYKTVQHFJ835FWY9G', 'Zásilkovna — výdejní místo', 'flat', 'serzo_01M91VPTFK6AN5NP5JSRMXCXHA', 'sp_01M91VP2FZG5WBZ669KD8F6SPA', 'packeta_packeta', '{"id":"packeta_pickup"}', NULL, 'sotype_01M98XMGESC63MD2MBAQXZE6QB', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;

-- shipping_option_rule: 14
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTH7AK7P848NXCB358C5', 'enabled_in_store', 'eq', 'true', 'so_01M91VPTH7VGCWAEY3D0VSZ855', '2026-12-05T01:04:45.608Z', '2026-12-05T01:04:45.608Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTH7HHA2NE6D1J0MJK3R', 'is_return', 'eq', 'false', 'so_01M91VPTH7VGCWAEY3D0VSZ855', '2026-12-05T01:04:45.608Z', '2026-12-05T01:04:45.608Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTKH2EHNNSE5CP4YD0GK', 'enabled_in_store', 'eq', 'true', 'so_01M91VPTKH2GT75CJPZ0P8YFEG', '2026-12-05T01:04:45.681Z', '2026-12-05T01:04:45.681Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTKHN8W85TN9RRHTNBD9', 'is_return', 'eq', 'false', 'so_01M91VPTKH2GT75CJPZ0P8YFEG', '2026-12-05T01:04:45.681Z', '2026-12-05T01:04:45.681Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTMR52Q1TQT2VNXKR3PP', 'enabled_in_store', 'eq', 'true', 'so_01M91VPTMRDQRQAF9S7CYXEQDE', '2026-12-05T01:04:45.721Z', '2026-12-05T01:04:45.721Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTMRK6WZ11TNRZDXBWY6', 'is_return', 'eq', 'false', 'so_01M91VPTMRDQRQAF9S7CYXEQDE', '2026-12-05T01:04:45.721Z', '2026-12-05T01:04:45.721Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTP4XHF4SF9J4DQM0M7Q', 'enabled_in_store', 'eq', 'true', 'so_01M91VPTP4FGD8945K7Q7W1T2P', '2026-12-05T01:04:45.764Z', '2026-12-05T01:04:45.764Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTP4NYGGVPMQ7Q4HZ2K0', 'is_return', 'eq', 'false', 'so_01M91VPTP4FGD8945K7Q7W1T2P', '2026-12-05T01:04:45.764Z', '2026-12-05T01:04:45.764Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTQ9YHJ8M5M5S0MWMF2Q', 'enabled_in_store', 'eq', 'true', 'so_01M91VPTQ9QB8V85YF2B3C0WTV', '2026-12-05T01:04:45.801Z', '2026-12-05T01:04:45.801Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTQ90CFQXQVN52YSJPPK', 'is_return', 'eq', 'false', 'so_01M91VPTQ9QB8V85YF2B3C0WTV', '2026-12-05T01:04:45.801Z', '2026-12-05T01:04:45.801Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTRGYSJ2W1ABCY7ND3YK', 'enabled_in_store', 'eq', 'true', 'so_01M91VPTRGZBGN3H5YEH0KD2R9', '2026-12-05T01:04:45.840Z', '2026-12-05T01:04:45.840Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M91VPTRGF453N4W2XAXA4QEN', 'is_return', 'eq', 'false', 'so_01M91VPTRGZBGN3H5YEH0KD2R9', '2026-12-05T01:04:45.840Z', '2026-12-05T01:04:45.840Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M98XMGF1P8EGAM58H6RVGBTT', 'enabled_in_store', 'eq', 'true', 'so_01M98XMGESYKTVQHFJ835FWY9G', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_rule" ("id", "attribute", "operator", "value", "shipping_option_id", "created_at", "updated_at", "deleted_at") VALUES ('sorul_01M98XMGF1SC7C9AE0HM2ZD0HB', 'is_return', 'eq', 'false', 'so_01M98XMGESYKTVQHFJ835FWY9G', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;

-- shipping_option_price_set: 7
INSERT INTO "shipping_option_price_set" ("shipping_option_id", "price_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTH7VGCWAEY3D0VSZ855', 'pset_01M91VPTHPPPBF732N17VQAGXQ', 'sops_01M91VPTJSV1JE0SYF550ZENWP', '2026-12-05T01:04:45.658Z', '2026-12-05T01:04:45.658Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_price_set" ("shipping_option_id", "price_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTKH2GT75CJPZ0P8YFEG', 'pset_01M91VPTKQWGPJYDDWYX9JBC3Z', 'sops_01M91VPTM4SD2CVVX9M7MJNPHS', '2026-12-05T01:04:45.701Z', '2026-12-05T01:04:45.701Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_price_set" ("shipping_option_id", "price_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTMRDQRQAF9S7CYXEQDE', 'pset_01M91VPTMZQ0CFZMHFVCSCJ7GQ', 'sops_01M91VPTNDE5HJ3STWN0RZ9VST', '2026-12-05T01:04:45.741Z', '2026-12-05T01:04:45.741Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_price_set" ("shipping_option_id", "price_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTP4FGD8945K7Q7W1T2P', 'pset_01M91VPTPB5V44NGJKV3BFS57W', 'sops_01M91VPTPN1K9D7CEASNMZ8XRK', '2026-12-05T01:04:45.782Z', '2026-12-05T01:04:45.782Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_price_set" ("shipping_option_id", "price_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTQ9QB8V85YF2B3C0WTV', 'pset_01M91VPTQF7Z0R52CZ1ZVEH6D4', 'sops_01M91VPTQWE71E6MQAE82R8KFV', '2026-12-05T01:04:45.820Z', '2026-12-05T01:04:45.820Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_price_set" ("shipping_option_id", "price_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M91VPTRGZBGN3H5YEH0KD2R9', 'pset_01M91VPTRMCFDJTVKRZJ0DBS96', 'sops_01M91VPTRY53V1QTC1CGWF1P7W', '2026-12-05T01:04:45.854Z', '2026-12-05T01:04:45.854Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "shipping_option_price_set" ("shipping_option_id", "price_set_id", "id", "created_at", "updated_at", "deleted_at") VALUES ('so_01M98XMGESYKTVQHFJ835FWY9G', 'pset_01M98XMGESA1JCP474BEYVVVTY', 'sops_01M98XMGF405BQ674TZM21ED4M', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;

-- price_set: 7
INSERT INTO "price_set" ("id", "created_at", "updated_at", "deleted_at") VALUES ('pset_01M91VPTHPPPBF732N17VQAGXQ', '2026-12-05T01:04:45.622Z', '2026-12-05T01:04:45.622Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price_set" ("id", "created_at", "updated_at", "deleted_at") VALUES ('pset_01M91VPTKQWGPJYDDWYX9JBC3Z', '2026-12-05T01:04:45.688Z', '2026-12-05T01:04:45.688Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price_set" ("id", "created_at", "updated_at", "deleted_at") VALUES ('pset_01M91VPTMZQ0CFZMHFVCSCJ7GQ', '2026-12-05T01:04:45.727Z', '2026-12-05T01:04:45.727Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price_set" ("id", "created_at", "updated_at", "deleted_at") VALUES ('pset_01M91VPTPB5V44NGJKV3BFS57W', '2026-12-05T01:04:45.771Z', '2026-12-05T01:04:45.771Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price_set" ("id", "created_at", "updated_at", "deleted_at") VALUES ('pset_01M91VPTQF7Z0R52CZ1ZVEH6D4', '2026-12-05T01:04:45.807Z', '2026-12-05T01:04:45.807Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price_set" ("id", "created_at", "updated_at", "deleted_at") VALUES ('pset_01M91VPTRMCFDJTVKRZJ0DBS96', '2026-12-05T01:04:45.844Z', '2026-12-05T01:04:45.844Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price_set" ("id", "created_at", "updated_at", "deleted_at") VALUES ('pset_01M98XMGESA1JCP474BEYVVVTY', '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL) ON CONFLICT DO NOTHING;

-- price: 8
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M91VPTHPYFXFR2M4HZZS68HA', NULL, 'pset_01M91VPTHPPPBF732N17VQAGXQ', 'czk', '{"value":"0","precision":20}', 0, '2026-12-05T01:04:45.622Z', '2026-12-05T01:04:45.622Z', NULL, NULL, '0', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M91VPTHP8845WC40GYVFB8KN', NULL, 'pset_01M91VPTHPPPBF732N17VQAGXQ', 'eur', '{"value":"0","precision":20}', 0, '2026-12-05T01:04:45.623Z', '2026-12-05T01:04:45.623Z', NULL, NULL, '0', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M91VPTKQ9N9471NRAJ3YMCMF', NULL, 'pset_01M91VPTKQWGPJYDDWYX9JBC3Z', 'czk', '{"value":"150","precision":20}', 0, '2026-12-05T01:04:45.688Z', '2026-12-05T01:04:45.688Z', NULL, NULL, '150', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M91VPTMYFCYNWZMTEG4AFQ8Y', NULL, 'pset_01M91VPTMZQ0CFZMHFVCSCJ7GQ', 'czk', '{"value":"90","precision":20}', 0, '2026-12-05T01:04:45.727Z', '2026-12-05T01:04:45.727Z', NULL, NULL, '90', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M91VPTPA881DGEC2CXNV5NFS', NULL, 'pset_01M91VPTPB5V44NGJKV3BFS57W', 'czk', '{"value":"250","precision":20}', 0, '2026-12-05T01:04:45.771Z', '2026-12-05T01:04:45.771Z', NULL, NULL, '250', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M91VPTQF8BS3D8366HF29RQV', NULL, 'pset_01M91VPTQF7Z0R52CZ1ZVEH6D4', 'eur', '{"value":"12","precision":20}', 0, '2026-12-05T01:04:45.807Z', '2026-12-05T01:04:45.807Z', NULL, NULL, '12', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M91VPTRMDW628ECCEGPKXNWG', NULL, 'pset_01M91VPTRMCFDJTVKRZJ0DBS96', 'eur', '{"value":"18","precision":20}', 0, '2026-12-05T01:04:45.844Z', '2026-12-05T01:04:45.844Z', NULL, NULL, '18', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "price" ("id", "title", "price_set_id", "currency_code", "raw_amount", "rules_count", "created_at", "updated_at", "deleted_at", "price_list_id", "amount", "min_quantity", "max_quantity", "raw_min_quantity", "raw_max_quantity") VALUES ('price_01M98XMGF2H715DHF37NY0Q1YB', NULL, 'pset_01M98XMGESA1JCP474BEYVVVTY', 'czk', '{"value":"79","precision":20}', 0, '2026-12-07T18:53:07.921Z', '2026-12-07T18:53:07.921Z', NULL, NULL, '79', NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING;

-- tax_provider: 1
INSERT INTO "tax_provider" ("id", "is_enabled", "created_at", "updated_at", "deleted_at") VALUES ('tp_system', true, '2026-12-05T01:03:56.726Z', '2026-12-05T01:03:56.726Z', NULL) ON CONFLICT DO NOTHING;

-- tax_region: 2
INSERT INTO "tax_region" ("id", "provider_id", "country_code", "province_code", "parent_id", "metadata", "created_at", "updated_at", "created_by", "deleted_at") VALUES ('txreg_01M91VPTBRBPZEFX7CX42E532Z', 'tp_system', 'cz', NULL, NULL, NULL, '2026-12-05T01:04:45.432Z', '2026-12-05T01:04:45.432Z', NULL, NULL) ON CONFLICT DO NOTHING;
INSERT INTO "tax_region" ("id", "provider_id", "country_code", "province_code", "parent_id", "metadata", "created_at", "updated_at", "created_by", "deleted_at") VALUES ('txreg_01M91VPTCB07K5D2TMJ83K34RA', 'tp_system', 'sk', NULL, NULL, NULL, '2026-12-05T01:04:45.451Z', '2026-12-05T01:04:45.451Z', NULL, NULL) ON CONFLICT DO NOTHING;

-- notification_provider: 2
INSERT INTO "notification_provider" ("id", "handle", "name", "is_enabled", "channels", "created_at", "updated_at", "deleted_at") VALUES ('local', 'local', 'local', true, ARRAY['feed']::text[], '2026-12-05T01:03:56.730Z', '2026-12-05T01:03:56.730Z', NULL) ON CONFLICT DO NOTHING;
INSERT INTO "notification_provider" ("id", "handle", "name", "is_enabled", "channels", "created_at", "updated_at", "deleted_at") VALUES ('resend', 'resend', 'resend', true, ARRAY['email']::text[], '2026-12-07T21:08:40.553Z', '2026-12-07T21:08:40.553Z', NULL) ON CONFLICT DO NOTHING;

-- E-shop FOM: prodávající je Radek Keclík (OSVČ), NE spolek. Aktivity mají vlastní údaje
-- (act_settings: Family of move, z.s., IČO 06262112) — přijdou importem fom-web-setup.json.
-- Zdroj: eshop.familyofmove.cz/obchodni-podminky + /kontakt (9. 12. 2026). Měnit ve Studiu → Právní údaje.
UPDATE "store" SET "name" = 'Family of move — e-shop' WHERE "id" = 'store_01M91VPT45SA0AG032RQ86AB9Y' AND "name" = 'Demo Shop';
UPDATE "store" SET "metadata" = jsonb_set(
  coalesce("metadata", '{}'::jsonb),
  '{merchant_settings}',
  coalesce("metadata"->'merchant_settings', '{}'::jsonb) || jsonb_build_object(
    'legal_facts', coalesce("metadata"->'merchant_settings'->'legal_facts', '{}'::jsonb) || '{
      "seller.name": "Radek Keclík",
      "seller.address": "Mírové náměstí 1396, 397 01 Písek",
      "seller.ico": "04495233",
      "seller.register": "Podnikatel zapsaný v živnostenském rejstříku, Městský úřad Písek",
      "seller.email": "eshop@familyofmove.cz",
      "seller.phone": "+420 728 181 288",
      "seller.web": "familyofmove.cz",
      "seller.webUrl": "https://familyofmove.cz",
      "bank.account": "2601260173/2010"
    }'::jsonb,
    'legal_facts_updated_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
) WHERE "id" = 'store_01M91VPT45SA0AG032RQ86AB9Y'
  AND coalesce("metadata"->'merchant_settings'->'legal_facts'->>'seller.ico', '') = '';
