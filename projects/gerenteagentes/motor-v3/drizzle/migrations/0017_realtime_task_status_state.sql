
CREATE TABLE IF NOT EXISTS `realtime_task_status_state` (
	`task_id` bigint unsigned NOT NULL,
	`last_status` varchar(40) NULL,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	PRIMARY KEY (`task_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
