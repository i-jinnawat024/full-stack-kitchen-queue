-- +goose Up

-- A cart suggested from a customer's chat message. Nothing is reserved: stock
-- and kitchen slots are taken only when the customer confirms and an order is
-- created. Drafts are short-lived and hold no chat text, only the parsed cart.
CREATE TABLE order_drafts (
    id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    line_user_id TEXT        NOT NULL,
    lines        JSONB       NOT NULL,
    note         TEXT        NOT NULL DEFAULT '',
    pickup_hint  TEXT        NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX order_drafts_expires_idx ON order_drafts (expires_at);

-- +goose Down
DROP TABLE order_drafts;
