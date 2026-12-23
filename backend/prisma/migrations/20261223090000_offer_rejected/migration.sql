-- A rider can decline an offer (POST /api/riders/:id/offers/:offerId/reject). It is kept apart
-- from EXPIRED (no answer in time) and CANCELLED (the order was cancelled) so the history says
-- what actually happened. The partial unique index on offers only looks at PENDING and
-- ACCEPTED, so it is not affected.
ALTER TYPE "offer_status" ADD VALUE 'REJECTED';
