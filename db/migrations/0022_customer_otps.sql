CREATE TABLE `customer_otps` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`phone` varchar(20) NOT NULL,
	`code_hash` varchar(64) NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`expires_at` timestamp NOT NULL,
	`consumed_at` timestamp NULL,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `customer_otps_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `customer_otps_phone_idx` ON `customer_otps` (`phone`);
--> statement-breakpoint
CREATE INDEX `customer_otps_expires_idx` ON `customer_otps` (`expires_at`);
