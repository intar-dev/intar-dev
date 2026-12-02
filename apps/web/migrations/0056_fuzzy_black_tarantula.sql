PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_workshop_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`organization_id` text,
	`course_id` text NOT NULL,
	`scenario_id` text NOT NULL,
	`image_digest` text NOT NULL,
	`spec_digest` text NOT NULL,
	`kino_digest` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_workshop_grants`("id", "user_id", "organization_id", "course_id", "scenario_id", "image_digest", "spec_digest", "kino_digest", "expires_at", "created_at") SELECT "id", "user_id", "organization_id", "course_id", "scenario_id", "image_digest", "spec_digest", "kino_digest", "expires_at", "created_at" FROM `workshop_grants`;--> statement-breakpoint
DROP TABLE `workshop_grants`;--> statement-breakpoint
ALTER TABLE `__new_workshop_grants` RENAME TO `workshop_grants`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `workshop_grants_user_expiry_idx` ON `workshop_grants` (`user_id`,`expires_at`);--> statement-breakpoint
CREATE INDEX `workshop_grants_expiry_idx` ON `workshop_grants` (`expires_at`);