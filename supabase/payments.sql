-- =============================================================================
-- MODERN LAW — Payments noted on Clio Grow matters (lib/payments.ts)
-- Run this in Supabase SQL Editor (Project: wxgjachpperfpuggqssu)
-- =============================================================================
-- A payment usually arrives before its booking, so it waits here until the
-- booking and its Grow matter exist. Nothing runs until this table is there.

CREATE TABLE IF NOT EXISTS public.payments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source       text NOT NULL CHECK (source IN ('clio', 'stripe')),
  reference    text NOT NULL,               -- Clio confirmation number / Stripe payment id
  payer        text,                        -- name on the payment (Acuity gives none for Stripe)
  payer_email  text,
  amount       numeric(12,2) NOT NULL,
  description  text,
  account      text,                        -- Clio: 'Operating' or 'Trust'
  card         text,                        -- 'Visa ending in 1234', never the full number
  paid_at      timestamptz NOT NULL,
  lead_id      uuid REFERENCES public.intake_leads(id) ON DELETE SET NULL,
  matched_by   text,                        -- 'description', 'payer', 'booking' or 'acuity'
  claimed_at   timestamptz,                 -- a sync is posting the note right now
  noted_at     timestamptz,                 -- the Grow note is on the matter
  asked_at     timestamptz,                 -- asked in Slack whose payment it is
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, reference)
);
CREATE INDEX IF NOT EXISTS payments_open_idx ON public.payments (paid_at) WHERE noted_at IS NULL;

-- Service role only: no policies, so nobody reads payer details from the browser.
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
