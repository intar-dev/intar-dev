CREATE TABLE `course_badges` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`course_id` text NOT NULL,
	`course_title` text NOT NULL,
	`issued_at` integer NOT NULL,
	`credential_json` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `course_badges_course_uidx` ON `course_badges` (`user_id`,`scope_key`,`course_id`);