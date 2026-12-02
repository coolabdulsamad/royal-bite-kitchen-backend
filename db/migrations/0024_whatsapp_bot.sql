CREATE TABLE `whatsapp_sessions` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`phone` varchar(20) NOT NULL,
	`state` varchar(40) NOT NULL DEFAULT 'start',
	`cart_json` text NOT NULL,
	`context_json` text NOT NULL,
	`needs_staff` boolean NOT NULL DEFAULT false,
	`expires_at` timestamp NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `whatsapp_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `whatsapp_sessions_phone_unique` UNIQUE(`phone`)
);
--> statement-breakpoint
CREATE INDEX `whatsapp_sessions_expires_idx` ON `whatsapp_sessions` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `whatsapp_sessions_needs_staff_idx` ON `whatsapp_sessions` (`needs_staff`);
--> statement-breakpoint
CREATE TABLE `whatsapp_messages` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`phone` varchar(20) NOT NULL,
	`direction` enum('in','out') NOT NULL,
	`kind` varchar(20) NOT NULL DEFAULT 'text',
	`wa_message_id` varchar(80) NULL,
	`body` text NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `whatsapp_messages_id` PRIMARY KEY(`id`),
	CONSTRAINT `whatsapp_messages_wa_id_unique` UNIQUE(`wa_message_id`)
);
--> statement-breakpoint
CREATE INDEX `whatsapp_messages_phone_idx` ON `whatsapp_messages` (`phone`);
--> statement-breakpoint
CREATE INDEX `whatsapp_messages_created_idx` ON `whatsapp_messages` (`created_at`);
--> statement-breakpoint
CREATE TABLE `whatsapp_optouts` (
	`phone` varchar(20) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `whatsapp_optouts_phone` PRIMARY KEY(`phone`)
);
