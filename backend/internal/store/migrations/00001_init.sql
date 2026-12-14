-- +goose Up
CREATE TABLE menu_items (
    id           BIGSERIAL PRIMARY KEY,
    name         TEXT        NOT NULL,
    price_satang BIGINT      NOT NULL CHECK (price_satang >= 0),
    is_available BOOLEAN     NOT NULL DEFAULT true,
    daily_limit  INT         CHECK (daily_limit IS NULL OR daily_limit >= 0),
    options      TEXT[]      NOT NULL DEFAULT '{}',
    sort_order   INT         NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (dish, day) for dishes with a daily_limit. Reserving stock is a
-- single conditional upsert on this row, which is what stops overselling.
CREATE TABLE menu_daily_sales (
    menu_item_id BIGINT NOT NULL REFERENCES menu_items (id),
    sale_date    DATE   NOT NULL,
    sold         INT    NOT NULL CHECK (sold >= 0),
    PRIMARY KEY (menu_item_id, sale_date)
);

-- Gives each day short order numbers: 001, 002, ...
CREATE TABLE daily_counters (
    sale_date DATE PRIMARY KEY,
    last_no   INT  NOT NULL
);

CREATE TABLE orders (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    order_no        TEXT        NOT NULL,
    sale_date       DATE        NOT NULL,
    line_user_id    TEXT        NOT NULL,
    status          TEXT        NOT NULL CHECK (status IN (
                        'PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY',
                        'PICKED_UP', 'CANCELLED', 'EXPIRED')),
    total_satang    BIGINT      NOT NULL CHECK (total_satang >= 0),
    note            TEXT        NOT NULL DEFAULT '',
    idempotency_key TEXT        NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT orders_idempotency_uniq UNIQUE (line_user_id, idempotency_key),
    CONSTRAINT orders_daily_no_uniq UNIQUE (sale_date, order_no)
);
CREATE INDEX orders_status_created_idx ON orders (status, created_at);
CREATE INDEX orders_user_created_idx ON orders (line_user_id, created_at DESC);

CREATE TABLE order_items (
    order_id       UUID   NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    line_no        INT    NOT NULL,
    menu_item_id   BIGINT NOT NULL REFERENCES menu_items (id),
    name_snapshot  TEXT   NOT NULL,
    price_snapshot BIGINT NOT NULL,
    qty            INT    NOT NULL CHECK (qty > 0),
    options        TEXT[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (order_id, line_no)
);

-- Audit trail: who moved which order to which status, and when.
CREATE TABLE order_events (
    id          BIGSERIAL   PRIMARY KEY,
    order_id    UUID        NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    from_status TEXT,
    to_status   TEXT        NOT NULL,
    actor       TEXT        NOT NULL,
    at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id);

-- Transactional outbox: a status change and "send this LINE message" are
-- written in the same transaction, and worker goroutines deliver them later.
CREATE TABLE notifications (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        UUID        REFERENCES orders (id) ON DELETE SET NULL,
    line_user_id    TEXT        NOT NULL,
    message         TEXT        NOT NULL,
    status          TEXT        NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'FAILED')),
    attempts        INT         NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_until    TIMESTAMPTZ,
    last_error      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at         TIMESTAMPTZ
);
CREATE INDEX notifications_due_idx ON notifications (next_attempt_at)
    WHERE status IN ('PENDING', 'SENDING');

-- LINE may deliver the same webhook event twice; remember the ones we handled.
CREATE TABLE processed_webhook_events (
    event_id    TEXT        PRIMARY KEY,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE processed_webhook_events;
DROP TABLE notifications;
DROP TABLE order_events;
DROP TABLE order_items;
DROP TABLE orders;
DROP TABLE daily_counters;
DROP TABLE menu_daily_sales;
DROP TABLE menu_items;
