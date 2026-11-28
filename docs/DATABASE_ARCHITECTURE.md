# BAUST CSE Fest — Smart Lost & Found Management System
## PostgreSQL Architecture, ERD, Relational Schema, API & Testing Guide

---

## 1. Entity-Relationship Diagram (ERD)

```mermaid
erDiagram
    users ||--o| participants : "1:1 subtype (participant)"
    users ||--o| volunteers : "1:1 subtype (volunteer)"
    users ||--o| staff : "1:1 subtype (staff)"
    staff ||--o{ volunteers : "supervises"

    users ||--o{ user_roles : "assigned"
    roles ||--o{ user_roles : "granted via"
    roles ||--o{ role_permissions : "has"
    permissions ||--o{ role_permissions : "belongs to"

    locations ||--o{ staff : "desk_location"
    locations ||--o{ volunteers : "assigned_location"
    locations ||--o{ lost_items : "last_seen_location"
    locations ||--o{ found_items : "found_location / custody_location"
    locations ||--o{ handovers : "handover_location"

    item_categories ||--o{ item_categories : "parent_category"
    item_categories ||--o{ lost_items : "categorizes"
    item_categories ||--o{ found_items : "categorizes"

    users ||--o{ lost_items : "reports"
    users ||--o{ found_items : "finds / logs"

    lost_items ||--o{ item_matches : "candidate"
    found_items ||--o{ item_matches : "candidate"

    found_items ||--o{ claims : "claimed_via"
    lost_items ||--o{ claims : "linked_to"
    item_matches ||--o{ claims : "originates"
    users ||--o{ claims : "submits / reviews"

    claims ||--o{ verifications : "verified_by"
    users ||--o{ verifications : "verifies"

    claims ||--o| handovers : "1:1 finalized_by"
    found_items ||--o| handovers : "1:1 custody_release"
    users ||--o{ handovers : "receives / executes"

    users ||--o{ notifications : "receives"
    users ||--o{ audit_logs : "performs"
```

---

## 2. Normalized Relational Schema Summary (3NF / BCNF)

| # | Table | Primary Key | Foreign Keys & Key Constraints |
|---|---|---|---|
| 1 | `users` | `id` | `UNIQUE(public_id)`, `UNIQUE(email)`, `UNIQUE(id, user_type)`, `CHECK(user_type)`, `CHECK(account_status)` |
| 2 | `participants` | `user_id` | `FK(user_id, user_type) -> users(id, user_type)`, `UNIQUE(student_or_reg_no)`, `UNIQUE(fest_pass_code)` |
| 3 | `volunteers` | `user_id` | `FK(user_id, user_type) -> users(id, user_type)`, `FK(assigned_location_id) -> locations`, `FK(supervisor_staff_id) -> staff`, `UNIQUE(volunteer_badge_no)` |
| 4 | `staff` | `user_id` | `FK(user_id, user_type) -> users(id, user_type)`, `FK(desk_location_id) -> locations`, `UNIQUE(employee_code)` |
| 5 | `roles` | `id` | `UNIQUE(code)`, `UNIQUE(name)` |
| 6 | `permissions` | `id` | `UNIQUE(code)`, `UNIQUE(resource, action)` |
| 6b | `role_permissions` | `(role_id, permission_id)` | `FK(role_id) -> roles`, `FK(permission_id) -> permissions` |
| 7 | `user_roles` | `id` | `FK(user_id) -> users`, `FK(role_id) -> roles`, `FK(assigned_by) -> users`, `UNIQUE(user_id, role_id)` |
| 8 | `locations` | `id` | `UNIQUE(code)`, `UNIQUE(building, name)` |
| 9 | `item_categories` | `id` | `UNIQUE(code)`, `UNIQUE(name)`, `FK(parent_category_id) -> item_categories` |
| 10 | `lost_items` | `id` | `UNIQUE(reference_code)`, `FK(reporter_user_id)`, `FK(category_id)`, `FK(last_seen_location_id)`, partial `UNIQUE(reporter_user_id, dedupe_fingerprint)` |
| 11 | `found_items` | `id` | `UNIQUE(reference_code)`, `FK(finder_user_id)`, `FK(logged_by_user_id)`, `FK(category_id)`, `FK(found_location_id)`, `FK(custody_location_id)`, partial `UNIQUE(custody_location_id, dedupe_fingerprint)` |
| 12 | `item_matches` | `id` | `FK(lost_item_id)`, `FK(found_item_id)`, `UNIQUE(lost_item_id, found_item_id)`, partial `UNIQUE` for single confirmed match per lost/found item |
| 13 | `claims` | `id` | `UNIQUE(claim_code)`, `FK(found_item_id)`, `FK(lost_item_id)`, `FK(match_id)`, `FK(claimant_user_id)`, partial `UNIQUE` for 1 active claim/user/item & 1 approved/completed claim/item, FSM trigger |
| 14 | `verifications` | `id` | `FK(claim_id) -> claims`, `FK(verifier_user_id) -> users`, trigger blocks self-verification |
| 15 | `handovers` | `id` | `UNIQUE(handover_code)`, `UNIQUE(claim_id)`, `UNIQUE(found_item_id)`, `FK(recipient_user_id)`, `FK(handed_over_by_user_id)`, `FK(handover_location_id)`, atomic trigger |
| 16 | `notifications` | `id` | `FK(user_id) -> users`, `CHECK((is_read = FALSE AND read_at IS NULL) OR (is_read = TRUE AND read_at IS NOT NULL))` |
| 17 | `audit_logs` | `id` | `FK(actor_user_id) -> users`, `JSONB` snapshots, `INET`, `UUID`, append-only trigger blocking `UPDATE`/`DELETE` |

---

## 3. PostgreSQL Connection & Migration Setup

Because no PostgreSQL database is connected yet:

1. **Provision PostgreSQL 15+** (local, Docker, or managed PostgreSQL).
2. **Install the Node PostgreSQL driver**:
   ```bash
   npm install pg @types/pg
   ```
3. **Create database & least-privilege role**:
   ```sql
   CREATE USER baust_app WITH PASSWORD 'YOUR_STRONG_PASSWORD';
   CREATE DATABASE baust_cse_fest_lost_found OWNER baust_app;
   ```
4. **Run the SQL migrations in order**:
   ```bash
   psql -h localhost -U baust_app -d baust_cse_fest_lost_found -f db/migrations/001_initial_schema.sql
   psql -h localhost -U baust_app -d baust_cse_fest_lost_found -f db/migrations/002_indexes_and_views.sql
   psql -h localhost -U baust_app -d baust_cse_fest_lost_found -f db/migrations/003_triggers_and_rbac_seed.sql
   ```
5. **Configure `.env` (server-side only, never commit)**:
   ```env
   PGHOST=localhost
   PGPORT=5432
   PGDATABASE=baust_cse_fest_lost_found
   PGUSER=baust_app
   PGPASSWORD=YOUR_STRONG_PASSWORD
   PGSSLMODE=disable
   ```
6. **Start the server and verify health**:
   ```bash
   npm run dev
   curl -i http://localhost:3000/api/health
   ```

---

## 4. REST API Documentation

All protected endpoints require `Authorization: Bearer <token>` (held in memory by the frontend client).

| Method | Endpoint | Permission | Description |
|---|---|---|---|
| `GET` | `/api/health` | Public | Verifies live PostgreSQL connectivity (`SELECT version()`) and schema table count |
| `POST` | `/api/auth/register` | Public | Transactional registration of a `participant` (`users` + `participants` + `user_roles` + `audit_logs`) |
| `POST` | `/api/auth/login` | Public | Verifies `scrypt` password hash and issues HMAC-SHA256 Bearer token |
| `GET` | `/api/auth/me` | Authenticated | Returns current user profile, active roles, and effective permissions |
| `GET` | `/api/categories` | Public | Lists `item_categories` |
| `GET` | `/api/locations` | Public | Lists active BAUST campus & fest custody `locations` |
| `GET` | `/api/lost-items` | `lost_items:read` | Lists lost item reports (participants see own; staff/volunteers with `lost_items:manage` see all) |
| `POST` | `/api/lost-items` | `lost_items:create` | Creates lost item with SHA-256 `dedupe_fingerprint` |
| `GET` | `/api/found-items` | `found_items:read` | Lists found items (`hidden_identifying_detail` masked unless `found_items:inspect`) |
| `POST` | `/api/found-items` | `found_items:create` | Logs found item into custody desk |
| `GET` | `/api/matches` | `matches:read` | Lists item matches |
| `POST` | `/api/matches/suggest` | `matches:suggest` | Runs SQL heuristic + full-text match scoring and notifies lost-item owners |
| `PATCH` | `/api/matches/:id/status` | `matches:confirm` | Confirms or rejects a match inside a transaction |
| `GET` | `/api/claims` | `claims:read` | Lists claims (own or all for reviewers) |
| `POST` | `/api/claims` | `claims:create` | Submits ownership claim (enforces 1 active claim per user/item) |
| `PATCH` | `/api/claims/:id/transition` | `claims:review` (or claimant for `withdrawn`) | Enforces valid FSM transition & verification requirement |
| `POST` | `/api/claims/:id/verifications` | `verifications:create` | Records verification evidence (trigger blocks self-verification) |
| `GET` | `/api/handovers` | `claims:read` | Lists completed handovers |
| `POST` | `/api/handovers` | `handovers:execute` | Executes transaction-safe handover (`FOR UPDATE` locks, updates claim/found/lost statuses + notifications + audit log) |
| `GET` | `/api/dashboard/stats` | `dashboard:read` | Queries `v_dashboard_stats` and category/location aggregations |
| `GET` | `/api/notifications` | Authenticated | Lists user's notifications |
| `PATCH` | `/api/notifications/:id/read` | Authenticated | Marks notification as read |
| `GET` | `/api/audit-logs` | `audit_logs:read` | Inspects immutable `audit_logs` |
| `GET` | `/api/admin/roles` | `rbac:manage` | Lists RBAC roles and granted permissions |
| `POST` | `/api/admin/user-roles` | `rbac:manage` | Assigns or updates role assignment with audit logging |
