-- Enforce monotonic attempt numbers at the database level.
CREATE OR REPLACE FUNCTION enforce_monotonic_processing_attempt()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM processing_attempts
    WHERE event_id = NEW.event_id
      AND attempt_number >= NEW.attempt_number
  ) THEN
    RAISE EXCEPTION 'attempt number must be greater than existing attempts for event %', NEW.event_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER processing_attempt_monotonic_insert
BEFORE INSERT ON processing_attempts
FOR EACH ROW
EXECUTE FUNCTION enforce_monotonic_processing_attempt();
