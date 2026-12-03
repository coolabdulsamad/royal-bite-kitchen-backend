-- v45 / Phase 6: own delivery — zones, fees, rider hand-off, saved addresses.
CREATE TABLE IF NOT EXISTS `customer_addresses` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `customer_id` bigint unsigned NOT NULL,
  `label` varchar(40) NOT NULL DEFAULT 'Home',
  `address` varchar(255) NOT NULL,
  `area` varchar(80),
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `customer_addresses_customer_idx` (`customer_id`),
  CONSTRAINT `customer_addresses_customer_id_customers_id_fk`
    FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
--> statement-breakpoint
ALTER TABLE `orders`
  ADD COLUMN `fulfillment` enum('pickup','delivery') NOT NULL DEFAULT 'pickup',
  ADD COLUMN `delivery_zone` varchar(60),
  ADD COLUMN `delivery_fee_kobo` int NOT NULL DEFAULT 0,
  ADD COLUMN `delivery_address_id` bigint unsigned,
  ADD COLUMN `rider_id` bigint unsigned;
--> statement-breakpoint
ALTER TABLE `orders` ADD KEY `orders_rider_idx` (`rider_id`);
--> statement-breakpoint
ALTER TABLE `orders`
  ADD CONSTRAINT `orders_delivery_address_id_customer_addresses_id_fk`
    FOREIGN KEY (`delivery_address_id`) REFERENCES `customer_addresses` (`id`),
  ADD CONSTRAINT `orders_rider_id_users_id_fk`
    FOREIGN KEY (`rider_id`) REFERENCES `users` (`id`);
--> statement-breakpoint
ALTER TABLE `orders`
  MODIFY COLUMN `status` enum('placed','preparing','ready','delivering','delivered','served','completed','cancelled')
  NOT NULL DEFAULT 'placed';
--> statement-breakpoint
-- Rider accounts: extend the staff role enum (STAFF_ROLES in contracts/roles.ts).
ALTER TABLE `users`
  MODIFY COLUMN `role` enum('sales','ordering-sales','rider','accountant','auditor','manager','admin','superadmin')
  NOT NULL DEFAULT 'sales';
--> statement-breakpoint
UPDATE `orders`
SET `fulfillment` = 'delivery'
WHERE `source` IN ('glovo','chowdeck') AND `fulfillment` = 'pickup';
--> statement-breakpoint
ALTER TABLE `sales`
  ADD COLUMN `delivery_fee_kobo` int NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `payment_intents`
  ADD COLUMN `delivery_json` text;
