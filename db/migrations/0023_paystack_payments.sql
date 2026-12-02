CREATE TABLE `payment_intents` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`reference` varchar(64) NOT NULL,
	`idempotency_key` varchar(64) NOT NULL,
	`phone` varchar(20) NOT NULL,
	`customer_name` varchar(120) NOT NULL,
	`notes` varchar(500) NULL,
	`lines_json` text NOT NULL,
	`amount_kobo` int NOT NULL,
	`authorization_url` varchar(255) NULL,
	`status` enum('pending','paid','failed','refunded') NOT NULL DEFAULT 'pending',
	`order_id` bigint unsigned NULL,
	`sale_id` bigint unsigned NULL,
	`paid_at` timestamp NULL,
	`expires_at` timestamp NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `payment_intents_id` PRIMARY KEY(`id`),
	CONSTRAINT `payment_intents_reference_unique` UNIQUE(`reference`),
	CONSTRAINT `payment_intents_idempotency_unique` UNIQUE(`idempotency_key`),
	CONSTRAINT `payment_intents_order_id_orders_id_fk` FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON DELETE no action ON UPDATE no action,
	CONSTRAINT `payment_intents_sale_id_sales_id_fk` FOREIGN KEY (`sale_id`) REFERENCES `sales`(`id`) ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX `payment_intents_status_idx` ON `payment_intents` (`status`);
--> statement-breakpoint
CREATE INDEX `payment_intents_phone_idx` ON `payment_intents` (`phone`);
