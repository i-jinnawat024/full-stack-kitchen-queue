-- +goose Up
-- Roll back to an image from before Phase 1 and it still has to take orders.
-- Migration 00002 made orders.pickup_at NOT NULL with no default, and the old
-- code does not know the column exists, so every INSERT would fail with a 500
-- while /healthz (which only pings the database) said "healthy". A default of
-- now() is what Phase 0 meant by an order: "as soon as possible". The current
-- code always sets pickup_at itself; this only matters during a rollback.
ALTER TABLE orders ALTER COLUMN pickup_at SET DEFAULT now();

-- +goose Down
ALTER TABLE orders ALTER COLUMN pickup_at DROP DEFAULT;
