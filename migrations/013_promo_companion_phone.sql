-- Promo tag (free text, e.g. "Buy1 Get1") and the companion's phone number.
-- Phone is text, not numeric, so the leading 0 of PH mobile numbers survives.
-- "Ad ID Status" and "Meta Conversion" reuse the existing is_ad_id / is_meta_conversion flags.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS promo           VARCHAR(200);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS companion_phone VARCHAR(30);
