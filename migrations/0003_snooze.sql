-- "Push back": hide a to-do until this local day ('YYYY-MM-DD'). NULL = on the list.
ALTER TABLE items ADD COLUMN snoozed_until TEXT;
