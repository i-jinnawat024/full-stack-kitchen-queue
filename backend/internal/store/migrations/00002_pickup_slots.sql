-- +goose Up

-- How much kitchen effort one portion takes. Drinks are 0: they never use up
-- a slot. Everything else defaults to 1.
ALTER TABLE menu_items ADD COLUMN prep_load INT NOT NULL DEFAULT 1 CHECK (prep_load >= 0);

-- One row of shop-wide rules. The CHECK on id makes a second row impossible.
CREATE TABLE shop_settings (
    id               INT         PRIMARY KEY CHECK (id = 1),
    accepting_orders BOOLEAN     NOT NULL DEFAULT true,
    slot_capacity    INT         NOT NULL DEFAULT 12 CHECK (slot_capacity >= 1),
    open_minute      INT         NOT NULL DEFAULT 600,   -- 10:00, minutes after midnight
    close_minute     INT         NOT NULL DEFAULT 1200,  -- 20:00
    min_lead_minutes INT         NOT NULL DEFAULT 10 CHECK (min_lead_minutes >= 0),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (open_minute % 15 = 0 AND close_minute % 15 = 0
           AND open_minute >= 0 AND open_minute < close_minute AND close_minute <= 1440)
);
INSERT INTO shop_settings (id) VALUES (1);

-- How much of each 15-minute slot is booked. Reserving is one conditional
-- upsert on this row (the same trick as menu_daily_sales), so customers
-- racing for the last spot take turns and nobody overbooks the kitchen.
CREATE TABLE slot_loads (
    slot_start TIMESTAMPTZ PRIMARY KEY,
    load       INT         NOT NULL CHECK (load >= 0)
);

ALTER TABLE orders
    ADD COLUMN pickup_at TIMESTAMPTZ,
    -- What this order reserved, remembered so a cancel gives back exactly that
    -- even if a dish's prep_load is edited later.
    ADD COLUMN slot_load INT NOT NULL DEFAULT 0 CHECK (slot_load >= 0);
UPDATE orders SET pickup_at = created_at; -- orders from Phase 0: "as soon as possible"
ALTER TABLE orders ALTER COLUMN pickup_at SET NOT NULL;

-- The kitchen board reads active orders sorted by pickup time.
CREATE INDEX orders_active_pickup_idx ON orders (pickup_at)
    WHERE status IN ('PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY');

-- +goose Down
DROP INDEX orders_active_pickup_idx;
ALTER TABLE orders DROP COLUMN slot_load, DROP COLUMN pickup_at;
DROP TABLE slot_loads;
DROP TABLE shop_settings;
ALTER TABLE menu_items DROP COLUMN prep_load;
