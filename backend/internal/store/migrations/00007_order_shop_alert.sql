-- +goose Up

-- When the owner was messaged because nobody acknowledged the order.
-- Set once per order, so one missed order costs at most one alert.
ALTER TABLE orders ADD COLUMN shop_alerted_at TIMESTAMPTZ;

-- The alerter looks for "nobody has seen it, owner not told yet" every 30 s.
CREATE INDEX orders_unseen_idx ON orders (created_at)
    WHERE seen_at IS NULL AND shop_alerted_at IS NULL;

-- +goose Down
DROP INDEX orders_unseen_idx;
ALTER TABLE orders DROP COLUMN shop_alerted_at;
