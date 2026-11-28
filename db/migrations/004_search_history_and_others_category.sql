-- =============================================================================
-- Migration 004: Per-User Persistent Search History & "Others" Custom Category
-- System: BAUST CSE Fest Smart Lost & Found Management System
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Persistent Per-User Search History
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_search_history (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  query_text       VARCHAR(160) NOT NULL,
  normalized_query VARCHAR(160) NOT NULL,
  search_count     INTEGER NOT NULL DEFAULT 1,
  last_searched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_search_history_query_len CHECK (CHAR_LENGTH(BTRIM(query_text)) >= 1),
  CONSTRAINT chk_search_history_norm CHECK (normalized_query = LOWER(BTRIM(query_text))),
  CONSTRAINT uq_user_search_history_user_norm UNIQUE (user_id, normalized_query)
);

CREATE INDEX IF NOT EXISTS idx_user_search_history_user_recent
  ON user_search_history (user_id, last_searched_at DESC);

-- -----------------------------------------------------------------------------
-- 2. "Others" Item Category & Custom Category Columns
-- -----------------------------------------------------------------------------
INSERT INTO item_categories (code, name, requires_serial_number, is_high_value, retention_days)
VALUES ('OTHERS', 'Others', FALSE, FALSE, 30)
ON CONFLICT (code) DO NOTHING;

ALTER TABLE lost_items
  ADD COLUMN IF NOT EXISTS custom_category VARCHAR(100);

ALTER TABLE found_items
  ADD COLUMN IF NOT EXISTS custom_category VARCHAR(100);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_lost_items_custom_category'
  ) THEN
    ALTER TABLE lost_items
      ADD CONSTRAINT chk_lost_items_custom_category
      CHECK (custom_category IS NULL OR CHAR_LENGTH(BTRIM(custom_category)) >= 2);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_found_items_custom_category'
  ) THEN
    ALTER TABLE found_items
      ADD CONSTRAINT chk_found_items_custom_category
      CHECK (custom_category IS NULL OR CHAR_LENGTH(BTRIM(custom_category)) >= 2);
  END IF;
END $$;

COMMIT;
