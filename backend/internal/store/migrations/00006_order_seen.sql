-- +goose Up

-- When someone in the shop acknowledged the order (or first acted on it).
-- NULL = nobody has: the kitchen screen keeps ringing and the customer is told
-- the shop has not picked it up yet. Older app versions ignore the column.
ALTER TABLE orders ADD COLUMN seen_at TIMESTAMPTZ;

-- Orders from before this feature must not all start ringing at once.
UPDATE orders SET seen_at = updated_at;

-- +goose Down
ALTER TABLE orders DROP COLUMN seen_at;
