-- =============================================================================
-- Migration 001: Initial Normalized PostgreSQL Schema (3NF / BCNF)
-- System: BAUST CSE Fest Smart Lost & Found Management System
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. Core Identity & Subtype Tables: users, staff, volunteers, participants
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id       UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  email           VARCHAR(255) NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  full_name       VARCHAR(150) NOT NULL,
  phone           VARCHAR(25),
  user_type       VARCHAR(20) NOT NULL,
  account_status  VARCHAR(20) NOT NULL DEFAULT 'active',
  email_verified  BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_users_email_normalized CHECK (
    email = LOWER(BTRIM(email))
    AND email ~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
  ),
  CONSTRAINT chk_users_full_name_len CHECK (CHAR_LENGTH(BTRIM(full_name)) >= 2),
  CONSTRAINT chk_users_phone_format CHECK (
    phone IS NULL OR phone ~ '^\+?[0-9\-\s]{7,20}$'
  ),
  CONSTRAINT chk_users_type CHECK (user_type IN ('participant', 'volunteer', 'staff')),
  CONSTRAINT chk_users_status CHECK (account_status IN ('active', 'suspended', 'deactivated')),
  CONSTRAINT uq_users_id_type UNIQUE (id, user_type)
);

-- -----------------------------------------------------------------------------
-- 2. Locations (BAUST Campus & Fest Custody Desks)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS locations (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code            VARCHAR(40) NOT NULL UNIQUE,
  name            VARCHAR(150) NOT NULL,
  building        VARCHAR(120) NOT NULL,
  floor_level     VARCHAR(40),
  room_or_zone    VARCHAR(80),
  is_custody_desk BOOLEAN NOT NULL DEFAULT FALSE,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_locations_code_upper CHECK (code = UPPER(BTRIM(code))),
  CONSTRAINT uq_locations_building_name UNIQUE (building, name)
);

-- -----------------------------------------------------------------------------
-- 3. Staff (1:1 disjoint subtype of users where user_type = 'staff')
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staff (
  user_id               BIGINT PRIMARY KEY,
  user_type             VARCHAR(20) NOT NULL DEFAULT 'staff',
  employee_code         VARCHAR(50) NOT NULL UNIQUE,
  designation           VARCHAR(100) NOT NULL,
  department            VARCHAR(100) NOT NULL DEFAULT 'CSE',
  desk_location_id      BIGINT REFERENCES locations(id) ON DELETE SET NULL,
  can_approve_handover  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_staff_user_type CHECK (user_type = 'staff'),
  CONSTRAINT fk_staff_user_typed FOREIGN KEY (user_id, user_type)
    REFERENCES users(id, user_type) ON DELETE CASCADE
);

-- -----------------------------------------------------------------------------
-- 4. Volunteers (1:1 disjoint subtype of users where user_type = 'volunteer')
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS volunteers (
  user_id               BIGINT PRIMARY KEY,
  user_type             VARCHAR(20) NOT NULL DEFAULT 'volunteer',
  volunteer_badge_no    VARCHAR(50) NOT NULL UNIQUE,
  department            VARCHAR(100) NOT NULL DEFAULT 'CSE',
  assigned_location_id  BIGINT REFERENCES locations(id) ON DELETE SET NULL,
  supervisor_staff_id   BIGINT REFERENCES staff(user_id) ON DELETE SET NULL,
  shift_label           VARCHAR(60),
  is_on_duty            BOOLEAN NOT NULL DEFAULT FALSE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_volunteers_user_type CHECK (user_type = 'volunteer'),
  CONSTRAINT fk_volunteers_user_typed FOREIGN KEY (user_id, user_type)
    REFERENCES users(id, user_type) ON DELETE CASCADE
);

-- -----------------------------------------------------------------------------
-- 5. Participants (1:1 disjoint subtype of users where user_type = 'participant')
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS participants (
  user_id             BIGINT PRIMARY KEY,
  user_type           VARCHAR(20) NOT NULL DEFAULT 'participant',
  student_or_reg_no   VARCHAR(50) NOT NULL UNIQUE,
  institution         VARCHAR(150) NOT NULL DEFAULT 'BAUST',
  department          VARCHAR(100),
  batch_or_year       VARCHAR(30),
  team_name           VARCHAR(100),
  fest_pass_code      VARCHAR(60) UNIQUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_participants_user_type CHECK (user_type = 'participant'),
  CONSTRAINT fk_participants_user_typed FOREIGN KEY (user_id, user_type)
    REFERENCES users(id, user_type) ON DELETE CASCADE
);

-- -----------------------------------------------------------------------------
-- 6. RBAC: roles, permissions, role_permissions, user_roles
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS roles (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code        VARCHAR(50) NOT NULL UNIQUE,
  name        VARCHAR(100) NOT NULL UNIQUE,
  description TEXT,
  is_system   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_roles_code_format CHECK (code ~ '^[a-z][a-z0-9_]{1,49}$')
);

CREATE TABLE IF NOT EXISTS permissions (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code        VARCHAR(100) NOT NULL UNIQUE,
  resource    VARCHAR(60) NOT NULL,
  action      VARCHAR(40) NOT NULL,
  description TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_permissions_resource_action UNIQUE (resource, action),
  CONSTRAINT chk_permissions_code_format CHECK (code = resource || ':' || action)
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id       BIGINT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id BIGINT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  granted_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS user_roles (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id     BIGINT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  assigned_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT uq_user_roles_user_role UNIQUE (user_id, role_id),
  CONSTRAINT chk_user_roles_expiry CHECK (expires_at IS NULL OR expires_at > assigned_at)
);

-- -----------------------------------------------------------------------------
-- 7. Item Categories
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS item_categories (
  id                      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code                    VARCHAR(50) NOT NULL UNIQUE,
  name                    VARCHAR(100) NOT NULL UNIQUE,
  parent_category_id      BIGINT REFERENCES item_categories(id) ON DELETE SET NULL,
  requires_serial_number  BOOLEAN NOT NULL DEFAULT FALSE,
  is_high_value           BOOLEAN NOT NULL DEFAULT FALSE,
  retention_days          INTEGER NOT NULL DEFAULT 30,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_categories_retention CHECK (retention_days BETWEEN 1 AND 365),
  CONSTRAINT chk_categories_no_self_parent CHECK (parent_category_id IS NULL OR parent_category_id <> id)
);

-- -----------------------------------------------------------------------------
-- 8. Lost Items & Found Items
-- -----------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS seq_lost_item_ref START 1001;
CREATE SEQUENCE IF NOT EXISTS seq_found_item_ref START 1001;
CREATE SEQUENCE IF NOT EXISTS seq_claim_ref START 1001;
CREATE SEQUENCE IF NOT EXISTS seq_handover_ref START 1001;

CREATE TABLE IF NOT EXISTS lost_items (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference_code        VARCHAR(30) NOT NULL UNIQUE
    DEFAULT ('LOST-' || TO_CHAR(NOW(), 'YYYY') || '-' || LPAD(nextval('seq_lost_item_ref')::TEXT, 5, '0')),
  reporter_user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  category_id           BIGINT NOT NULL REFERENCES item_categories(id) ON DELETE RESTRICT,
  last_seen_location_id BIGINT NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  title                 VARCHAR(180) NOT NULL,
  description           TEXT NOT NULL,
  brand                 VARCHAR(80),
  color                 VARCHAR(60),
  serial_number_hash    VARCHAR(128),
  distinctive_marks     TEXT,
  lost_at               TIMESTAMPTZ NOT NULL,
  status                VARCHAR(30) NOT NULL DEFAULT 'open',
  dedupe_fingerprint    CHAR(64) NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_lost_items_title CHECK (CHAR_LENGTH(BTRIM(title)) >= 3),
  CONSTRAINT chk_lost_items_desc CHECK (CHAR_LENGTH(BTRIM(description)) >= 10),
  CONSTRAINT chk_lost_items_lost_at CHECK (lost_at >= TIMESTAMPTZ '2020-01-01 00:00:00+00'),
  CONSTRAINT chk_lost_items_status CHECK (
    status IN ('open', 'matched', 'claim_in_progress', 'recovered', 'closed', 'cancelled')
  )
);

CREATE TABLE IF NOT EXISTS found_items (
  id                        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference_code            VARCHAR(30) NOT NULL UNIQUE
    DEFAULT ('FND-' || TO_CHAR(NOW(), 'YYYY') || '-' || LPAD(nextval('seq_found_item_ref')::TEXT, 5, '0')),
  finder_user_id            BIGINT REFERENCES users(id) ON DELETE SET NULL,
  logged_by_user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  category_id               BIGINT NOT NULL REFERENCES item_categories(id) ON DELETE RESTRICT,
  found_location_id         BIGINT NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  custody_location_id       BIGINT NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  title                     VARCHAR(180) NOT NULL,
  description               TEXT NOT NULL,
  brand                     VARCHAR(80),
  color                     VARCHAR(60),
  serial_number_hash        VARCHAR(128),
  hidden_identifying_detail TEXT,
  found_at                  TIMESTAMPTZ NOT NULL,
  status                    VARCHAR(30) NOT NULL DEFAULT 'in_custody',
  dedupe_fingerprint        CHAR(64) NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_found_items_title CHECK (CHAR_LENGTH(BTRIM(title)) >= 3),
  CONSTRAINT chk_found_items_desc CHECK (CHAR_LENGTH(BTRIM(description)) >= 10),
  CONSTRAINT chk_found_items_found_at CHECK (found_at >= TIMESTAMPTZ '2020-01-01 00:00:00+00'),
  CONSTRAINT chk_found_items_status CHECK (
    status IN ('in_custody', 'matched', 'claim_pending', 'handed_over', 'disposed', 'archived')
  )
);

-- -----------------------------------------------------------------------------
-- 9. Item Matches (Lost <-> Found linkage)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS item_matches (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lost_item_id        BIGINT NOT NULL REFERENCES lost_items(id) ON DELETE CASCADE,
  found_item_id       BIGINT NOT NULL REFERENCES found_items(id) ON DELETE CASCADE,
  match_score         NUMERIC(5,2) NOT NULL,
  match_method        VARCHAR(30) NOT NULL,
  match_status        VARCHAR(30) NOT NULL DEFAULT 'suggested',
  matched_by_user_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  notes               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_item_matches_pair UNIQUE (lost_item_id, found_item_id),
  CONSTRAINT chk_item_matches_score CHECK (match_score >= 0 AND match_score <= 100),
  CONSTRAINT chk_item_matches_method CHECK (
    match_method IN ('auto_heuristic', 'manual_staff', 'volunteer_suggested', 'claim_linked')
  ),
  CONSTRAINT chk_item_matches_status CHECK (
    match_status IN ('suggested', 'confirmed', 'rejected', 'expired')
  )
);

-- -----------------------------------------------------------------------------
-- 10. Claims, Verifications & Handovers
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS claims (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  claim_code           VARCHAR(30) NOT NULL UNIQUE
    DEFAULT ('CLM-' || TO_CHAR(NOW(), 'YYYY') || '-' || LPAD(nextval('seq_claim_ref')::TEXT, 5, '0')),
  found_item_id        BIGINT NOT NULL REFERENCES found_items(id) ON DELETE RESTRICT,
  lost_item_id         BIGINT REFERENCES lost_items(id) ON DELETE SET NULL,
  match_id             BIGINT REFERENCES item_matches(id) ON DELETE SET NULL,
  claimant_user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_by_user_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  claim_status         VARCHAR(30) NOT NULL DEFAULT 'submitted',
  ownership_statement  TEXT NOT NULL,
  rejection_reason     TEXT,
  submitted_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at          TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_claims_statement_len CHECK (CHAR_LENGTH(BTRIM(ownership_statement)) >= 15),
  CONSTRAINT chk_claims_status CHECK (
    claim_status IN (
      'submitted',
      'under_review',
      'verification_required',
      'verified',
      'approved',
      'rejected',
      'withdrawn',
      'completed'
    )
  ),
  CONSTRAINT chk_claims_rejection_reason CHECK (
    claim_status <> 'rejected' OR (rejection_reason IS NOT NULL AND CHAR_LENGTH(BTRIM(rejection_reason)) >= 5)
  )
);

CREATE TABLE IF NOT EXISTS verifications (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  claim_id             BIGINT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  verifier_user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  verification_method  VARCHAR(40) NOT NULL,
  verification_status  VARCHAR(20) NOT NULL,
  evidence_summary     TEXT NOT NULL,
  confidence_score     SMALLINT,
  verified_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_verifications_method CHECK (
    verification_method IN (
      'student_id_check',
      'serial_number_match',
      'unlock_demonstration',
      'secret_detail_qa',
      'purchase_receipt',
      'witness_confirmation'
    )
  ),
  CONSTRAINT chk_verifications_status CHECK (verification_status IN ('pending', 'passed', 'failed')),
  CONSTRAINT chk_verifications_confidence CHECK (
    confidence_score IS NULL OR (confidence_score >= 0 AND confidence_score <= 100)
  ),
  CONSTRAINT chk_verifications_evidence CHECK (CHAR_LENGTH(BTRIM(evidence_summary)) >= 5)
);

CREATE TABLE IF NOT EXISTS handovers (
  id                         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  handover_code              VARCHAR(30) NOT NULL UNIQUE
    DEFAULT ('HND-' || TO_CHAR(NOW(), 'YYYY') || '-' || LPAD(nextval('seq_handover_ref')::TEXT, 5, '0')),
  claim_id                   BIGINT NOT NULL UNIQUE REFERENCES claims(id) ON DELETE RESTRICT,
  found_item_id              BIGINT NOT NULL UNIQUE REFERENCES found_items(id) ON DELETE RESTRICT,
  recipient_user_id          BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  handed_over_by_user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  handover_location_id       BIGINT NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  recipient_id_document_type VARCHAR(40) NOT NULL,
  recipient_id_last4         VARCHAR(10) NOT NULL,
  handover_otp_verified      BOOLEAN NOT NULL DEFAULT FALSE,
  notes                      TEXT,
  handed_over_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_handovers_doc_type CHECK (
    recipient_id_document_type IN ('student_id', 'national_id', 'fest_pass', 'staff_id')
  ),
  CONSTRAINT chk_handovers_last4 CHECK (CHAR_LENGTH(BTRIM(recipient_id_last4)) >= 2)
);

-- -----------------------------------------------------------------------------
-- 11. Notifications & Immutable Audit Logs
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notifications (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id             BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notification_type   VARCHAR(50) NOT NULL,
  title               VARCHAR(180) NOT NULL,
  message             TEXT NOT NULL,
  related_entity_type VARCHAR(40),
  related_entity_id   BIGINT,
  is_read             BOOLEAN NOT NULL DEFAULT FALSE,
  read_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_notifications_type CHECK (
    notification_type IN (
      'match_found',
      'claim_submitted',
      'claim_status_changed',
      'verification_requested',
      'handover_completed',
      'system_alert'
    )
  ),
  CONSTRAINT chk_notifications_read_consistency CHECK (
    (is_read = FALSE AND read_at IS NULL)
    OR (is_read = TRUE AND read_at IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id       BIGINT REFERENCES users(id) ON DELETE SET NULL,
  actor_role_snapshot VARCHAR(60),
  action              VARCHAR(80) NOT NULL,
  entity_type         VARCHAR(60) NOT NULL,
  entity_id           BIGINT,
  old_values          JSONB,
  new_values          JSONB,
  ip_address          INET,
  user_agent          TEXT,
  request_id          UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
