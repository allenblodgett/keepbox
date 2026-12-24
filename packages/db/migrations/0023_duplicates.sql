CREATE TABLE "media"."not_duplicates" (
	"space_id" uuid NOT NULL,
	"asset_a" uuid NOT NULL,
	"asset_b" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "not_duplicates_asset_a_asset_b_pk" PRIMARY KEY("asset_a","asset_b"),
	CONSTRAINT "not_duplicates_ordered" CHECK ("media"."not_duplicates"."asset_a" < "media"."not_duplicates"."asset_b")
);
--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "fingerprint" bigint;--> statement-breakpoint
ALTER TABLE "media"."not_duplicates" ADD CONSTRAINT "not_duplicates_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "authz"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."not_duplicates" ADD CONSTRAINT "not_duplicates_asset_a_assets_id_fk" FOREIGN KEY ("asset_a") REFERENCES "media"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media"."not_duplicates" ADD CONSTRAINT "not_duplicates_asset_b_assets_id_fk" FOREIGN KEY ("asset_b") REFERENCES "media"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "not_duplicates_space_idx" ON "media"."not_duplicates" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX assets_fingerprint_idx ON media.assets (space_id) WHERE fingerprint IS NOT NULL AND trashed_at IS NULL;
--> statement-breakpoint
ALTER TABLE media.not_duplicates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE media.not_duplicates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY not_duplicates_select ON media.not_duplicates FOR SELECT USING (
  authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('viewer'))::uuid[])
);
--> statement-breakpoint
CREATE POLICY not_duplicates_write ON media.not_duplicates FOR ALL
USING (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]))
WITH CHECK (authz.is_system() OR space_id = ANY ((SELECT authz.my_space_ids('editor'))::uuid[]));
