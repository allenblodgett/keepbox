CREATE TABLE "identity"."sso_group_memberships" (
	"user_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity"."sso_providers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"issuer" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret" text,
	"scopes" text DEFAULT 'openid email profile' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"auto_create" boolean DEFAULT true NOT NULL,
	"allowed_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"link_by_email" boolean DEFAULT false NOT NULL,
	"groups_claim" text DEFAULT 'groups' NOT NULL,
	"group_sync" text DEFAULT 'off' NOT NULL,
	"admin_group" text,
	"end_session" boolean DEFAULT true NOT NULL,
	"last_check_at" timestamp with time zone,
	"last_check_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sso_providers_slug_valid" CHECK ("identity"."sso_providers"."slug" ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
	CONSTRAINT "sso_providers_group_sync_valid" CHECK ("identity"."sso_providers"."group_sync" in ('off', 'existing', 'create'))
);
--> statement-breakpoint
CREATE TABLE "identity"."sso_states" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"provider_id" uuid NOT NULL,
	"code_verifier" text NOT NULL,
	"nonce" text NOT NULL,
	"return_to" text DEFAULT '/files' NOT NULL,
	"link_user_id" uuid,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity"."user_identities" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"email" text,
	"admin_from_provider" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_sign_in_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD COLUMN "sso_provider_id" uuid;--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD COLUMN "sso_id_token" text;--> statement-breakpoint
ALTER TABLE "identity"."sso_group_memberships" ADD CONSTRAINT "sso_group_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."sso_group_memberships" ADD CONSTRAINT "sso_group_memberships_provider_id_sso_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "identity"."sso_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."sso_states" ADD CONSTRAINT "sso_states_provider_id_sso_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "identity"."sso_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."sso_states" ADD CONSTRAINT "sso_states_link_user_id_users_id_fk" FOREIGN KEY ("link_user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."user_identities" ADD CONSTRAINT "user_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."user_identities" ADD CONSTRAINT "user_identities_provider_id_sso_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "identity"."sso_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sso_group_memberships_unique" ON "identity"."sso_group_memberships" USING btree ("user_id","group_id","provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sso_providers_slug_unique" ON "identity"."sso_providers" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "user_identities_subject_unique" ON "identity"."user_identities" USING btree ("provider_id","subject");--> statement-breakpoint
CREATE UNIQUE INDEX "user_identities_user_provider_unique" ON "identity"."user_identities" USING btree ("user_id","provider_id");--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD CONSTRAINT "sessions_sso_provider_id_sso_providers_id_fk" FOREIGN KEY ("sso_provider_id") REFERENCES "identity"."sso_providers"("id") ON DELETE set null ON UPDATE no action;