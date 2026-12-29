ALTER TABLE "orders" ADD COLUMN "stock_applied" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "stock_push_due" boolean DEFAULT false NOT NULL;