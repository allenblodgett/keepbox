ALTER TABLE "media"."assets" ADD COLUMN "taken_tz" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "orientation" smallint;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "camera_make" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "camera_model" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "lens_model" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "iso" integer;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "f_number" real;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "exposure_time" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "focal_length" real;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "latitude" double precision;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "longitude" double precision;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "altitude" real;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "city" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "color_profile" text;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "metadata" jsonb;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "metadata_extracted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media"."assets" ADD COLUMN "metadata_error" text;--> statement-breakpoint
CREATE INDEX "assets_location_idx" ON "media"."assets" USING btree ("space_id","latitude","longitude") WHERE "media"."assets"."latitude" is not null;