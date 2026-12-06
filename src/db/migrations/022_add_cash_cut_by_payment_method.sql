-- Same idea as by_source (see cash_cuts' own table comment in schema.sql)
-- but split by forma de pago (efectivo/débito/crédito/transferencia)
-- instead of by channel, so a cut also answers "how much cash is actually
-- in the register vs. what came in by card/transfer".
ALTER TABLE cash_cuts
  ADD COLUMN by_payment_method JSON NULL AFTER by_source;
