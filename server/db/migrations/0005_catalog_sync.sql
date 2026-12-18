ALTER TABLE "marketplace_accounts" ADD COLUMN "last_product_sync_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "last_order_sync_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD COLUMN "last_sync_error" text;--> statement-breakpoint
ALTER TABLE "product_channel_listings" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "product_channel_listings" ADD COLUMN "merchant_sku" text;--> statement-breakpoint
ALTER TABLE "product_channel_listings" ADD COLUMN "list_price" numeric(12, 2);