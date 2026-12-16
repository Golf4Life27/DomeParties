-- PartyDesk moved to its own app and database (Dec 15). Its pilot table here
-- was never used. Drop it only if it is still empty, so no row can be lost;
-- if any row exists the table is left in place and nothing else changes.
DO $$
DECLARE
  n bigint;
BEGIN
  IF to_regclass('"VenuePartyRequest"') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM "VenuePartyRequest"' INTO n;
    IF n = 0 THEN
      EXECUTE 'DROP TABLE "VenuePartyRequest"';
    END IF;
  END IF;
END $$;
