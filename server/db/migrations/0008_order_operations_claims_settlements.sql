CREATE TABLE "deduction_expectations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"marketplace" text NOT NULL,
	"commission_rate" numeric(6, 2),
	"cargo_fee" numeric(12, 2),
	"tolerance" numeric(12, 2) DEFAULT '1' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "marketplace_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"marketplace" text NOT NULL,
	"external_id" text NOT NULL,
	"order_number" text NOT NULL,
	"status" text NOT NULL,
	"raw_status" text NOT NULL,
	"reason" text,
	"lines" jsonb NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	"pending_action_id" uuid,
	"restocked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settlement_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"marketplace" text NOT NULL,
	"external_id" text NOT NULL,
	"kind" text NOT NULL,
	"raw_type" text NOT NULL,
	"order_number" text,
	"package_external_id" text,
	"barcode" text,
	"description" text,
	"amount" numeric(12, 2) NOT NULL,
	"commission_rate" numeric(6, 2),
	"commission_amount" numeric(12, 2),
	"seller_revenue" numeric(12, 2),
	"occurred_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "commission_rate" numeric(6, 2);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "invoice_link" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "deduction_expectations" ADD CONSTRAINT "deduction_expectations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketplace_claims" ADD CONSTRAINT "marketplace_claims_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketplace_claims" ADD CONSTRAINT "marketplace_claims_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketplace_claims" ADD CONSTRAINT "marketplace_claims_pending_action_id_pending_actions_id_fk" FOREIGN KEY ("pending_action_id") REFERENCES "public"."pending_actions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_entries" ADD CONSTRAINT "settlement_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_entries" ADD CONSTRAINT "settlement_entries_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "expectations_tenant_marketplace_uq" ON "deduction_expectations" USING btree ("tenant_id","marketplace");--> statement-breakpoint
CREATE UNIQUE INDEX "claims_account_external_uq" ON "marketplace_claims" USING btree ("account_id","external_id");--> statement-breakpoint
CREATE INDEX "claims_tenant_status_idx" ON "marketplace_claims" USING btree ("tenant_id","status","claimed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "settlements_account_kind_external_uq" ON "settlement_entries" USING btree ("account_id","kind","external_id");--> statement-breakpoint
CREATE INDEX "settlements_tenant_order_idx" ON "settlement_entries" USING btree ("tenant_id","order_number");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE set null ON UPDATE no action;