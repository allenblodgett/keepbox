CREATE TABLE "identity"."directories" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"start_tls" boolean DEFAULT false NOT NULL,
	"ca_cert" text,
	"bind_dn" text NOT NULL,
	"bind_password" text NOT NULL,
	"user_base_dn" text NOT NULL,
	"user_filter" text DEFAULT '(objectClass=inetOrgPerson)' NOT NULL,
	"login_attribute" text DEFAULT 'uid' NOT NULL,
	"id_attribute" text DEFAULT 'entryUUID' NOT NULL,
	"email_attribute" text DEFAULT 'mail' NOT NULL,
	"name_attribute" text DEFAULT 'cn' NOT NULL,
	"group_base_dn" text,
	"group_filter" text DEFAULT '(objectClass=groupOfNames)' NOT NULL,
	"group_member_attribute" text DEFAULT 'member' NOT NULL,
	"group_name_attribute" text DEFAULT 'cn' NOT NULL,
	"group_sync" text DEFAULT 'off' NOT NULL,
	"admin_group" text,
	"auto_create" boolean DEFAULT true NOT NULL,
	"link_by_email" boolean DEFAULT false NOT NULL,
	"deprovision" text DEFAULT 'disable' NOT NULL,
	"sync_interval_minutes" integer DEFAULT 60 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_sync_at" timestamp with time zone,
	"last_sync_result" text,
	"last_sync_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "directories_group_sync_valid" CHECK ("identity"."directories"."group_sync" in ('off', 'existing', 'create')),
	CONSTRAINT "directories_deprovision_valid" CHECK ("identity"."directories"."deprovision" in ('disable', 'none')),
	CONSTRAINT "directories_interval_valid" CHECK ("identity"."directories"."sync_interval_minutes" between 5 and 10080)
);
--> statement-breakpoint
CREATE TABLE "identity"."directory_accounts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"directory_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"dn" text NOT NULL,
	"username" text,
	"email" text,
	"admin_from_directory" boolean DEFAULT false NOT NULL,
	"disabled_by_sync" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_sign_in_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "identity"."directory_group_memberships" (
	"user_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"directory_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "identity"."directory_accounts" ADD CONSTRAINT "directory_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."directory_accounts" ADD CONSTRAINT "directory_accounts_directory_id_directories_id_fk" FOREIGN KEY ("directory_id") REFERENCES "identity"."directories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."directory_group_memberships" ADD CONSTRAINT "directory_group_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity"."directory_group_memberships" ADD CONSTRAINT "directory_group_memberships_directory_id_directories_id_fk" FOREIGN KEY ("directory_id") REFERENCES "identity"."directories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "directory_accounts_external_unique" ON "identity"."directory_accounts" USING btree ("directory_id","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "directory_accounts_user_unique" ON "identity"."directory_accounts" USING btree ("user_id","directory_id");--> statement-breakpoint
CREATE UNIQUE INDEX "directory_group_memberships_unique" ON "identity"."directory_group_memberships" USING btree ("user_id","group_id","directory_id");