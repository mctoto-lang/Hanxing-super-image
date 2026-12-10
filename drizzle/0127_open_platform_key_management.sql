ALTER TABLE "open_platform_connection"
  ADD COLUMN "encrypted_key" text,
  ADD COLUMN "disabled_at" timestamp with time zone,
  ADD COLUMN "deleted_at" timestamp with time zone;
