ALTER TABLE `stock_movements` ADD `unit_cost_kobo` int;
--> statement-breakpoint
UPDATE `stock_movements` sm JOIN `stock_items` si ON si.id = sm.item_id SET sm.unit_cost_kobo = si.cost_per_unit_kobo WHERE sm.unit_cost_kobo IS NULL;
