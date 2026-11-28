-- =============================================================================
-- Migration 002: Performance Indexes, Duplicate-Prevention Constraints & Views
-- System: BAUST CSE Fest Smart Lost & Found Management System
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- Duplicate Prevention Partial Unique Indexes
-- -----------------------------------------------------------------------------
-- Prevent duplicate active lost item submissions by the same user
CREATE UNIQUE INDEX IF NOT EXISTS uq_lost_items_active_dedupe
  ON lost_items (reporter_user_id, dedupe_fingerprint)
  WHERE status IN ('open', 'matched', 'claim_in_progress');

-- Prevent duplicate active found item intakes at the same custody desk
CREATE UNIQUE INDEX IF NOT EXISTS uq_found_items_active_dedupe
  ON found_items (custody_location_id, dedupe_fingerprint)
  WHERE status IN ('in_custody', 'matched', 'claim_pending');

-- Enforce at most ONE confirmed match per found item and per lost item
CREATE UNIQUE INDEX IF NOT EXISTS uq_item_matches_one_confirmed_found
  ON item_matches (found_item_id)
  WHERE match_status = 'confirmed';

CREATE UNIQUE INDEX IF NOT EXISTS uq_item_matches_one_confirmed_lost
  ON item_matches (lost_item_id)
  WHERE match_status = 'confirmed';

-- Prevent a claimant from opening duplicate active claims on the same found item
CREATE UNIQUE INDEX IF NOT EXISTS uq_claims_active_user_found
  ON claims (found_item_id, claimant_user_id)
  WHERE claim_status IN ('submitted', 'under_review', 'verification_required', 'verified', 'approved');

-- Guarantee only ONE approved or completed claim can exist per found item
CREATE UNIQUE INDEX IF NOT EXISTS uq_claims_one_approved_per_found
  ON claims (found_item_id)
  WHERE claim_status IN ('approved', 'completed');

-- -----------------------------------------------------------------------------
-- Query, Join & Filter Indexes
-- -----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_users_type_status ON users (user_type, account_status);
CREATE INDEX IF NOT EXISTS idx_user_roles_user_active ON user_roles (user_id, is_active);
CREATE INDEX IF NOT EXISTS idx_user_roles_role_id ON user_roles (role_id);

CREATE INDEX IF NOT EXISTS idx_lost_items_status_cat ON lost_items (status, category_id, lost_at DESC);
CREATE INDEX IF NOT EXISTS idx_lost_items_reporter ON lost_items (reporter_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lost_items_location ON lost_items (last_seen_location_id);
CREATE INDEX IF NOT EXISTS idx_lost_items_serial_hash ON lost_items (serial_number_hash) WHERE serial_number_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lost_items_fts ON lost_items USING GIN (
  to_tsvector('english', COALESCE(title, '') || ' ' || COALESCE(brand, '') || ' ' || COALESCE(color, '') || ' ' || COALESCE(description, ''))
);

CREATE INDEX IF NOT EXISTS idx_found_items_status_cat ON found_items (status, category_id, found_at DESC);
CREATE INDEX IF NOT EXISTS idx_found_items_custody ON found_items (custody_location_id, status);
CREATE INDEX IF NOT EXISTS idx_found_items_finder ON found_items (finder_user_id) WHERE finder_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_found_items_serial_hash ON found_items (serial_number_hash) WHERE serial_number_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_found_items_fts ON found_items USING GIN (
  to_tsvector('english', COALESCE(title, '') || ' ' || COALESCE(brand, '') || ' ' || COALESCE(color, '') || ' ' || COALESCE(description, ''))
);

CREATE INDEX IF NOT EXISTS idx_item_matches_lost ON item_matches (lost_item_id, match_status, match_score DESC);
CREATE INDEX IF NOT EXISTS idx_item_matches_found ON item_matches (found_item_id, match_status, match_score DESC);

CREATE INDEX IF NOT EXISTS idx_claims_found_status ON claims (found_item_id, claim_status);
CREATE INDEX IF NOT EXISTS idx_claims_claimant ON claims (claimant_user_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_status_submitted ON claims (claim_status, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_verifications_claim ON verifications (claim_id, verification_status);
CREATE INDEX IF NOT EXISTS idx_handovers_recipient ON handovers (recipient_user_id, handed_over_at DESC);
CREATE INDEX IF NOT EXISTS idx_handovers_staff ON handovers (handed_over_by_user_id, handed_over_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON notifications (user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs (entity_type, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);

-- -----------------------------------------------------------------------------
-- Authoritative Views for RBAC & Dashboard Statistics
-- -----------------------------------------------------------------------------
CREATE OR REPLACE VIEW v_active_user_permissions AS
SELECT DISTINCT
  ur.user_id,
  r.code AS role_code,
  p.code AS permission_code,
  p.resource,
  p.action
FROM user_roles ur
JOIN roles r ON r.id = ur.role_id
JOIN role_permissions rp ON rp.role_id = r.id
JOIN permissions p ON p.id = rp.permission_id
JOIN users u ON u.id = ur.user_id
WHERE ur.is_active = TRUE
  AND u.account_status = 'active'
  AND (ur.expires_at IS NULL OR ur.expires_at > NOW());

CREATE OR REPLACE VIEW v_dashboard_stats AS
SELECT
  (SELECT COUNT(*) FROM lost_items)::BIGINT AS total_lost_items,
  (SELECT COUNT(*) FROM lost_items WHERE status = 'open')::BIGINT AS open_lost_items,
  (SELECT COUNT(*) FROM lost_items WHERE status = 'recovered')::BIGINT AS recovered_lost_items,
  (SELECT COUNT(*) FROM found_items)::BIGINT AS total_found_items,
  (SELECT COUNT(*) FROM found_items WHERE status = 'in_custody')::BIGINT AS in_custody_found_items,
  (SELECT COUNT(*) FROM found_items WHERE status = 'handed_over')::BIGINT AS handed_over_found_items,
  (SELECT COUNT(*) FROM item_matches WHERE match_status = 'suggested')::BIGINT AS suggested_matches,
  (SELECT COUNT(*) FROM item_matches WHERE match_status = 'confirmed')::BIGINT AS confirmed_matches,
  (SELECT COUNT(*) FROM claims)::BIGINT AS total_claims,
  (SELECT COUNT(*) FROM claims WHERE claim_status IN ('submitted', 'under_review', 'verification_required', 'verified'))::BIGINT AS pending_claims,
  (SELECT COUNT(*) FROM claims WHERE claim_status = 'approved')::BIGINT AS approved_claims,
  (SELECT COUNT(*) FROM handovers)::BIGINT AS total_handovers,
  ROUND(
    COALESCE(
      (SELECT COUNT(*)::NUMERIC FROM found_items WHERE status = 'handed_over')
      / NULLIF((SELECT COUNT(*)::NUMERIC FROM found_items WHERE status NOT IN ('disposed', 'archived')), 0) * 100,
      0
    ),
    2
  ) AS recovery_rate_pct;

COMMIT;
