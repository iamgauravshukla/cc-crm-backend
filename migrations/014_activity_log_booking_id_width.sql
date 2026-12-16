-- booking_id was VARCHAR(20) but imported bookings have 24-character record ids
-- (bookings.record_id is VARCHAR(60)), so their activity was silently never logged.
ALTER TABLE booking_activity_log ALTER COLUMN booking_id TYPE VARCHAR(60);
