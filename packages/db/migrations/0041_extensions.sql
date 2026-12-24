CREATE TABLE "identity"."extensions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"extension_id" text NOT NULL,
	"manifest_url" text NOT NULL,
	"origin" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"version" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"allow_private" boolean DEFAULT false NOT NULL,
	"oauth_client_id" uuid NOT NULL,
	"installed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "identity"."extensions" ADD CONSTRAINT "extensions_oauth_client_id_oauth_clients_id_fk" FOREIGN KEY ("oauth_client_id") REFERENCES "identity"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."extensions" ADD CONSTRAINT "extensions_installed_by_users_id_fk" FOREIGN KEY ("installed_by") REFERENCES "identity"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "extensions_extension_id_unique" ON "identity"."extensions" USING btree ("extension_id");