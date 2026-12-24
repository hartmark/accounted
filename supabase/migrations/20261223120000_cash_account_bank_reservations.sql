-- What the bank holds on an account that no statement row shows yet.
--
-- Northmill lists "Reservationer" beside the account's transactions: a
-- payment signed outside the bank's opening hours, or a card purchase, has
-- left the available balance but is not booked, so the statement's balance
-- still counts it. The Northmill sync reads that list
-- (services/northmill-browser, readReservations) and keeps the latest read
-- here, replaced by every sync:
--   {"read_at": "<timestamp>", "rows": [{"title", "date", "amount", "status"}]}
-- amount signed as on the statement (a reservation is negative). NULL: the
-- bank's list was never read for this account.
--
-- The rows are not transactions: each one is booked later as an ordinary
-- statement row with its own identity, so importing them would count the
-- money twice. The sync sets available_balance = balance + the rows' sum.
--
-- Nullable, no default, no row is changed. The table's row level security
-- covers the column. No GRANT: a column added to an existing table is covered
-- by that table's grants, and cash_accounts has no column-level privileges.
--
-- The column is a bank observation like available_balance, so it joins
-- cash_account_observation_keys(). Without that, every sync would read as a
-- configuration change: bank_configuration_token would move (a callback or
-- account selection holding the old token is refused) and
-- guard_bank_configuration_writer would take the company lock.
--
-- pg-test: tests/pg/cash-account-bank-reservations.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.cash_accounts
  ADD COLUMN IF NOT EXISTS bank_reservations jsonb;

COMMENT ON COLUMN public.cash_accounts.bank_reservations IS
  'The bank''s reserved (not yet booked) rows at the last read: {read_at, rows: [{title, date, amount, status}]}. Replaced by every sync; NULL when never read.';

CREATE OR REPLACE FUNCTION public.cash_account_observation_keys()
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT ARRAY['balance', 'available_balance', 'balance_updated_at', 'balance_reference', 'bank_reservations', 'updated_at']
$function$;

NOTIFY pgrst, 'reload schema';
