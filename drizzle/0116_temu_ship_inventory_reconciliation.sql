ALTER TABLE "temu_ship_order"
  ADD COLUMN "inventory_reconcile_state" varchar(16),
  ADD COLUMN "inventory_reconcile_error" text;
--> statement-breakpoint
CREATE INDEX "temu_ship_inventory_reconcile" ON "temu_ship_order" ("store_id", "delivery_order_sn")
  WHERE "inventory_reconcile_state" IS NOT NULL;
