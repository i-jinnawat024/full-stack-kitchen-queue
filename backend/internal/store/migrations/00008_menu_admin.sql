-- +goose Up

-- The owner removes a dish. The row stays because old orders point at it, and
-- so that a dish removed by mistake can come back.
ALTER TABLE menu_items ADD COLUMN deleted_at TIMESTAMPTZ;

-- +goose Down
ALTER TABLE menu_items DROP COLUMN deleted_at;
