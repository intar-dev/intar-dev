CREATE TABLE `workshop_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`organization_id` text NOT NULL,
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
CREATE INDEX `workshop_grants_user_expiry_idx` ON `workshop_grants` (`user_id`,`expires_at`);--> statement-breakpoint
CREATE INDEX `workshop_grants_expiry_idx` ON `workshop_grants` (`expires_at`);