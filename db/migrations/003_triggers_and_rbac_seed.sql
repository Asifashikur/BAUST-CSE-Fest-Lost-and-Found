-- =============================================================================
-- Migration 003: Integrity Triggers, FSM Guards, Immutable Audit Logs & RBAC Seed
-- System: BAUST CSE Fest Smart Lost & Found Management System
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Automatic updated_at Timestamp Trigger
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_users_updated_at ON users;
CREATE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_locations_updated_at ON locations;
CREATE TRIGGER trg_locations_updated_at
  BEFORE UPDATE ON locations FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_staff_updated_at ON staff;
CREATE TRIGGER trg_staff_updated_at
  BEFORE UPDATE ON staff FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_volunteers_updated_at ON volunteers;
CREATE TRIGGER trg_volunteers_updated_at
  BEFORE UPDATE ON volunteers FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_participants_updated_at ON participants;
CREATE TRIGGER trg_participants_updated_at
  BEFORE UPDATE ON participants FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_roles_updated_at ON roles;
CREATE TRIGGER trg_roles_updated_at
  BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_lost_items_updated_at ON lost_items;
CREATE TRIGGER trg_lost_items_updated_at
  BEFORE UPDATE ON lost_items FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_found_items_updated_at ON found_items;
CREATE TRIGGER trg_found_items_updated_at
  BEFORE UPDATE ON found_items FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

DROP TRIGGER IF EXISTS trg_item_matches_updated_at ON item_matches;
CREATE TRIGGER trg_item_matches_updated_at
  BEFORE UPDATE ON item_matches FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

-- -----------------------------------------------------------------------------
-- 2. Lost & Found Item Matching Consistency Trigger
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_validate_item_match()
RETURNS TRIGGER AS $$
DECLARE
  v_lost_status  VARCHAR(30);
  v_found_status VARCHAR(30);
  v_lost_cat     BIGINT;
  v_found_cat    BIGINT;
BEGIN
  SELECT status, category_id INTO v_lost_status, v_lost_cat
  FROM lost_items WHERE id = NEW.lost_item_id;

  SELECT status, category_id INTO v_found_status, v_found_cat
  FROM found_items WHERE id = NEW.found_item_id;

  IF v_lost_status IS NULL OR v_found_status IS NULL THEN
    RAISE EXCEPTION 'Match references non-existent lost_item or found_item';
  END IF;

  IF NEW.match_status = 'confirmed' THEN
    IF v_lost_status IN ('recovered', 'closed', 'cancelled') THEN
      RAISE EXCEPTION 'Cannot confirm match: lost_item % is already in terminal status %', NEW.lost_item_id, v_lost_status;
    END IF;
    IF v_found_status IN ('handed_over', 'disposed', 'archived') THEN
      RAISE EXCEPTION 'Cannot confirm match: found_item % is already in terminal status %', NEW.found_item_id, v_found_status;
    END IF;
    IF v_lost_cat <> v_found_cat AND (NEW.notes IS NULL OR CHAR_LENGTH(BTRIM(NEW.notes)) < 5) THEN
      RAISE EXCEPTION 'Cross-category match confirmation requires explicit review notes';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_validate_item_match ON item_matches;
CREATE TRIGGER trg_validate_item_match
  BEFORE INSERT OR UPDATE ON item_matches
  FOR EACH ROW EXECUTE FUNCTION fn_validate_item_match();

-- -----------------------------------------------------------------------------
-- 3. Claim Status Finite State Machine (FSM) Trigger
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_validate_claim_transition()
RETURNS TRIGGER AS $$
DECLARE
  v_found_status VARCHAR(30);
  v_passed_verifications INTEGER;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status INTO v_found_status FROM found_items WHERE id = NEW.found_item_id;
    IF v_found_status IN ('handed_over', 'disposed', 'archived') THEN
      RAISE EXCEPTION 'Cannot submit claim for found_item % with status %', NEW.found_item_id, v_found_status;
    END IF;
    IF NEW.claim_status <> 'submitted' THEN
      RAISE EXCEPTION 'New claims must start in submitted status, got %', NEW.claim_status;
    END IF;
    RETURN NEW;
  END IF;

  NEW.updated_at := NOW();

  IF NEW.claim_status = OLD.claim_status THEN
    RETURN NEW;
  END IF;

  IF NOT (
    (OLD.claim_status = 'submitted' AND NEW.claim_status IN ('under_review', 'withdrawn', 'rejected')) OR
    (OLD.claim_status = 'under_review' AND NEW.claim_status IN ('verification_required', 'verified', 'rejected', 'withdrawn')) OR
    (OLD.claim_status = 'verification_required' AND NEW.claim_status IN ('verified', 'rejected', 'withdrawn')) OR
    (OLD.claim_status = 'verified' AND NEW.claim_status IN ('approved', 'rejected')) OR
    (OLD.claim_status = 'approved' AND NEW.claim_status IN ('completed', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'Illegal claim_status transition from % to %', OLD.claim_status, NEW.claim_status;
  END IF;

  IF NEW.claim_status IN ('verified', 'approved') THEN
    SELECT COUNT(*) INTO v_passed_verifications
    FROM verifications
    WHERE claim_id = NEW.id AND verification_status = 'passed';

    IF v_passed_verifications < 1 THEN
      RAISE EXCEPTION 'Claim % requires at least one passed verification before transitioning to %', NEW.id, NEW.claim_status;
    END IF;
  END IF;

  IF NEW.claim_status IN ('under_review', 'verification_required', 'verified', 'approved', 'rejected')
     AND NEW.reviewed_at IS NULL THEN
    NEW.reviewed_at := NOW();
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_validate_claim_transition ON claims;
CREATE TRIGGER trg_validate_claim_transition
  BEFORE INSERT OR UPDATE ON claims
  FOR EACH ROW EXECUTE FUNCTION fn_validate_claim_transition();

-- -----------------------------------------------------------------------------
-- 4. Verification Guard (No Self-Verification)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_validate_verification()
RETURNS TRIGGER AS $$
DECLARE
  v_claimant_id BIGINT;
BEGIN
  SELECT claimant_user_id INTO v_claimant_id FROM claims WHERE id = NEW.claim_id;
  IF v_claimant_id IS NULL THEN
    RAISE EXCEPTION 'Claim % does not exist', NEW.claim_id;
  END IF;
  IF v_claimant_id = NEW.verifier_user_id THEN
    RAISE EXCEPTION 'Self-verification is strictly prohibited (user_id %)', NEW.verifier_user_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_validate_verification ON verifications;
CREATE TRIGGER trg_validate_verification
  BEFORE INSERT OR UPDATE ON verifications
  FOR EACH ROW EXECUTE FUNCTION fn_validate_verification();

-- -----------------------------------------------------------------------------
-- 5. Handover Integrity & Atomic Status Transition Trigger
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_execute_handover_integrity()
RETURNS TRIGGER AS $$
DECLARE
  v_claim RECORD;
  v_found_status VARCHAR(30);
  v_passed_verifications INTEGER;
  v_handover_user_type VARCHAR(20);
BEGIN
  SELECT id, found_item_id, lost_item_id, claimant_user_id, claim_status
  INTO v_claim
  FROM claims
  WHERE id = NEW.claim_id
  FOR UPDATE;

  IF v_claim IS NULL THEN
    RAISE EXCEPTION 'Handover references missing claim %', NEW.claim_id;
  END IF;

  IF v_claim.claim_status <> 'approved' THEN
    RAISE EXCEPTION 'Handover requires claim % to be in approved status (current: %)', NEW.claim_id, v_claim.claim_status;
  END IF;

  IF v_claim.found_item_id <> NEW.found_item_id THEN
    RAISE EXCEPTION 'Handover found_item_id % does not match claim found_item_id %', NEW.found_item_id, v_claim.found_item_id;
  END IF;

  IF v_claim.claimant_user_id <> NEW.recipient_user_id THEN
    RAISE EXCEPTION 'Handover recipient_user_id % must match approved claimant %', NEW.recipient_user_id, v_claim.claimant_user_id;
  END IF;

  SELECT status INTO v_found_status
  FROM found_items
  WHERE id = NEW.found_item_id
  FOR UPDATE;

  IF v_found_status IN ('handed_over', 'disposed', 'archived') THEN
    RAISE EXCEPTION 'Found item % cannot be handed over from status %', NEW.found_item_id, v_found_status;
  END IF;

  SELECT COUNT(*) INTO v_passed_verifications
  FROM verifications
  WHERE claim_id = NEW.claim_id AND verification_status = 'passed';

  IF v_passed_verifications < 1 THEN
    RAISE EXCEPTION 'Handover blocked: claim % lacks a passed verification record', NEW.claim_id;
  END IF;

  SELECT user_type INTO v_handover_user_type
  FROM users WHERE id = NEW.handed_over_by_user_id AND account_status = 'active';

  IF v_handover_user_type IS NULL OR v_handover_user_type NOT IN ('staff', 'volunteer') THEN
    RAISE EXCEPTION 'Handover officer % must be active staff or volunteer', NEW.handed_over_by_user_id;
  END IF;

  UPDATE claims
  SET claim_status = 'completed', updated_at = NOW()
  WHERE id = NEW.claim_id;

  UPDATE found_items
  SET status = 'handed_over', updated_at = NOW()
  WHERE id = NEW.found_item_id;

  IF v_claim.lost_item_id IS NOT NULL THEN
    UPDATE lost_items
    SET status = 'recovered', updated_at = NOW()
    WHERE id = v_claim.lost_item_id
      AND status NOT IN ('recovered', 'closed', 'cancelled');
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_execute_handover_integrity ON handovers;
CREATE TRIGGER trg_execute_handover_integrity
  BEFORE INSERT ON handovers
  FOR EACH ROW EXECUTE FUNCTION fn_execute_handover_integrity();

-- -----------------------------------------------------------------------------
-- 6. Immutable Audit Log Protection (Append-Only)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only: % operations are forbidden', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_audit_log_mutation();

-- -----------------------------------------------------------------------------
-- 7. Idempotent RBAC, Categories & Fest Locations Reference Seed
-- -----------------------------------------------------------------------------
INSERT INTO roles (code, name, description, is_system) VALUES
  ('super_admin',  'Super Administrator', 'Full BAUST CSE Fest Lost & Found governance and RBAC management', TRUE),
  ('desk_officer', 'Desk Officer (Staff)', 'Verifies claims, confirms matches, and executes physical handovers', TRUE),
  ('volunteer',    'Fest Volunteer',       'Logs found items and suggests potential matches at venue desks', TRUE),
  ('participant',  'Fest Participant',     'Submits lost item reports and ownership claims', TRUE)
ON CONFLICT (code) DO NOTHING;

INSERT INTO permissions (code, resource, action, description) VALUES
  ('lost_items:create',   'lost_items',   'create',   'Report a lost item'),
  ('lost_items:read',     'lost_items',   'read',     'View lost item reports'),
  ('lost_items:manage',   'lost_items',   'manage',   'Update or close any lost item report'),
  ('found_items:create',  'found_items',  'create',   'Intake and register a found item'),
  ('found_items:read',    'found_items',  'read',     'Browse found item catalog'),
  ('found_items:inspect', 'found_items',  'inspect',  'View hidden identifying details of found items'),
  ('matches:read',        'matches',      'read',     'View suggested and confirmed item matches'),
  ('matches:suggest',     'matches',      'suggest',  'Run or propose item matches'),
  ('matches:confirm',     'matches',      'confirm',  'Confirm or reject item matches'),
  ('claims:create',       'claims',       'create',   'Submit an ownership claim'),
  ('claims:read',         'claims',       'read',     'View claims (own or all for staff)'),
  ('claims:review',       'claims',       'review',   'Transition claim workflow statuses'),
  ('verifications:create','verifications','create',   'Record identity/ownership verification'),
  ('handovers:execute',   'handovers',    'execute',  'Execute physical item handover transaction'),
  ('dashboard:read',      'dashboard',    'read',     'View live fest dashboard statistics'),
  ('audit_logs:read',     'audit_logs',   'read',     'Inspect immutable audit trail'),
  ('rbac:manage',         'rbac',         'manage',   'Assign or revoke user roles')
ON CONFLICT (code) DO NOTHING;

-- Super Admin receives all permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
WHERE r.code = 'super_admin'
ON CONFLICT DO NOTHING;

-- Desk Officer permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN (
  'lost_items:read', 'lost_items:manage',
  'found_items:create', 'found_items:read', 'found_items:inspect',
  'matches:read', 'matches:suggest', 'matches:confirm',
  'claims:read', 'claims:review',
  'verifications:create', 'handovers:execute',
  'dashboard:read', 'audit_logs:read'
)
WHERE r.code = 'desk_officer'
ON CONFLICT DO NOTHING;

-- Volunteer permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN (
  'lost_items:read', 'found_items:create', 'found_items:read',
  'matches:read', 'matches:suggest', 'claims:read', 'dashboard:read'
)
WHERE r.code = 'volunteer'
ON CONFLICT DO NOTHING;

-- Participant permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN (
  'lost_items:create', 'lost_items:read', 'found_items:read',
  'matches:read', 'claims:create', 'claims:read', 'dashboard:read'
)
WHERE r.code = 'participant'
ON CONFLICT DO NOTHING;

-- Reference Item Categories
INSERT INTO item_categories (code, name, requires_serial_number, is_high_value, retention_days) VALUES
  ('LAPTOP',      'Laptops & Tablets',         TRUE,  TRUE,  60),
  ('PHONE',       'Smartphones & Wearables',   TRUE,  TRUE,  60),
  ('ID_BADGE',    'Student IDs & Fest Passes', FALSE, FALSE, 30),
  ('ACCESSORIES', 'Chargers, Earbuds & Powerbanks', FALSE, FALSE, 30),
  ('BAGS',        'Backpacks & Laptop Sleeves',FALSE, FALSE, 45),
  ('WALLET_KEYS', 'Wallets, Cash & Keys',      FALSE, TRUE,  60),
  ('DOCUMENTS',   'Certificates & Notebooks',  FALSE, FALSE, 30)
ON CONFLICT (code) DO NOTHING;

-- Reference BAUST Campus & CSE Fest Locations
INSERT INTO locations (code, name, building, floor_level, room_or_zone, is_custody_desk) VALUES
  ('CSE-DESK-01',  'CSE Fest Central Lost & Found Desk', 'Academic Building 1', 'Ground', 'Main Lobby',      TRUE),
  ('AUD-DESK-02',  'Auditorium Help & Custody Booth',    'BAUST Auditorium',    'Ground', 'East Entrance',   TRUE),
  ('CSE-LAB-301',  'Programming Contest Lab 301',        'Academic Building 1', '3rd',    'Room 301',        FALSE),
  ('CSE-LAB-302',  'Robotics & IoT Arena 302',           'Academic Building 1', '3rd',    'Room 302',        FALSE),
  ('CAFE-MAIN',    'Central Cafeteria & Food Court',     'Student Center',      'Ground', 'Seating Hall',    FALSE),
  ('FIELD-STAGE',  'Fest Main Stage & Pavilion',         'Central Ground',      'Outdoor','North Pavilion',  FALSE)
ON CONFLICT (code) DO NOTHING;

COMMIT;
