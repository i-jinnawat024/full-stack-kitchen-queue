-- +goose Up

-- 'cash' = pay at pickup (Phase 0/1 behaviour); 'promptpay' = transfer by QR
-- first and wait for the shop to confirm the money arrived.
ALTER TABLE orders
    ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'cash'
        CHECK (payment_method IN ('cash', 'promptpay')),
    -- A PromptPay order expires if still unpaid at this time. NULL otherwise.
    ADD COLUMN pay_by  TIMESTAMPTZ,
    ADD COLUMN paid_at TIMESTAMPTZ,
    -- Only PromptPay orders can be waiting, and only while they are.
    ADD CONSTRAINT orders_pay_by_only_promptpay CHECK (pay_by IS NULL OR payment_method = 'promptpay');

-- The expirer looks for "waiting and past its deadline" once a minute.
CREATE INDEX orders_pending_pay_by_idx ON orders (pay_by) WHERE status = 'PENDING_PAYMENT';

-- +goose Down
DROP INDEX orders_pending_pay_by_idx;
ALTER TABLE orders
    DROP CONSTRAINT orders_pay_by_only_promptpay,
    DROP COLUMN paid_at,
    DROP COLUMN pay_by,
    DROP COLUMN payment_method;
