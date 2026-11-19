# Database Schema (`jobs.sqlite`)

Use this folder for generated or derived artifacts that agents should be able
to inspect without reverse-engineering them from code.

## Source

- **Derived from:** `src/infra/sqlite.ts` (`SqliteStore` constructor and migrations)
- **Last refreshed:** `2026-11-19`

## Notes

- `SqliteStore` applies schema creation and idempotent migrations automatically on startup inside an `IMMEDIATE` transaction with `PRAGMA busy_timeout = 5000` and `PRAGMA foreign_keys = ON`.
- Update this file whenever tables, columns, triggers, or indexes in `src/infra/sqlite.ts` change.

## Tables

### `autom_payment_state`

Durable Autom payment-required condition and request generation fence.

```sql
CREATE TABLE autom_payment_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  required INTEGER NOT NULL CHECK(required IN (0,1)),
  generation INTEGER NOT NULL
);
```

### `assessment_gate`

Persistence for the assessment worker's provider gate and recovery probe.
Queue coordination and recovery remain under development.

```sql
CREATE TABLE assessment_gate (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  provider TEXT NOT NULL CHECK(provider IN ('chatgpt','gemini','groq')),
  state TEXT NOT NULL CHECK(state IN ('running','cooling_down','paused')),
  failures INTEGER NOT NULL DEFAULT 0,
  entered_at INTEGER NOT NULL,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER,
  resume_requested INTEGER NOT NULL DEFAULT 0 CHECK(resume_requested IN (0,1)),
  probe_token TEXT,
  probe_lease_until INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  last_classification TEXT
);
```

### `jobs`

Authoritative record for each discovered or manually submitted job listing.

```sql
CREATE TABLE jobs (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  eligibility TEXT NOT NULL DEFAULT 'pending'
    CHECK (eligibility IN ('pending','eligible','ineligible','unclear','error')),
  reason TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','applied','hidden','rejected','stale')),
  reviewed_at TEXT,
  last_attempt TEXT,
  batch TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  listing_text TEXT,
  stack_status TEXT NOT NULL DEFAULT 'not_checked'
    CHECK (stack_status IN ('not_checked','pending','match','partial_match','potential_match','unclear','error')),
  stack_reason TEXT NOT NULL DEFAULT '',
  stack_evidence TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'google'
    CHECK (source IN ('google','freehire','user')),
  posted_at TEXT
);
```

### `job_stages`

Tracks per-listing pipeline stage checkpoints and retry generations. Active workflow stages are `'crawl'` and `'assessment'` (`'location'` and `'stack'` are retained in the `CHECK` constraint for historical upgrade compatibility).

```sql
CREATE TABLE job_stages (
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  stage TEXT NOT NULL CHECK(stage IN ('crawl','location','stack','assessment')),
  state TEXT NOT NULL CHECK(state IN ('pending','complete','failed','terminal','blocked')),
  error TEXT NOT NULL DEFAULT '',
  generation INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(job_id,stage)
);
```

### `job_assessments`

Stores the validated holistic LLM assessment JSON payload (`ASSESSMENT_VERSION = 1`).

```sql
CREATE TABLE job_assessments (
  job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
  version INTEGER NOT NULL,
  report TEXT NOT NULL
);
```

### `inbox_revision_state` & `job_revisions`

Monotonic revision counters updated transactionally with inbox-visible writes to drive the `/api/inbox/stream` SSE hub and client-side per-listing reconciliation.

```sql
CREATE TABLE inbox_revision_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  epoch TEXT NOT NULL,
  revision INTEGER NOT NULL,
  notifications_revision INTEGER NOT NULL,
  heartbeats_revision INTEGER NOT NULL
);

CREATE TABLE job_revisions (
  job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
  revision INTEGER NOT NULL
);

CREATE INDEX job_revisions_by_revision ON job_revisions(revision, job_id);
```

### `operational_heartbeats` & `operational_notifications`

Best-effort operational liveness/readiness signals and durable failure notifications surfaced in the inbox header and alert banners.

```sql
CREATE TABLE operational_heartbeats (
  role TEXT PRIMARY KEY CHECK(role IN ('workers','scheduler')),
  updated_at INTEGER NOT NULL,
  ready INTEGER NOT NULL CHECK(ready IN (0,1)),
  redis_ready INTEGER NOT NULL CHECK(redis_ready IN (0,1))
);

CREATE TABLE operational_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('search_failed','scheduler_enqueue_failed')),
  source TEXT NOT NULL CHECK(source IN ('google','freehire')),
  target TEXT NOT NULL,
  partial INTEGER NOT NULL CHECK(partial IN (0,1)),
  created_at TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1))
);
```

### Stale-Check Sweep & Fencing Tables

Coordinates daily availability sweeps, 5-second request pacing, per-provider rate-limit cooldowns, and status-version fencing so late stale checks never overwrite newer review status changes.

```sql
CREATE TABLE stale_sweep (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  started_at INTEGER NOT NULL
);

CREATE TABLE stale_sweep_items (
  job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
  position INTEGER NOT NULL UNIQUE
);

CREATE TABLE stale_delivery (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  last_started INTEGER NOT NULL,
  token TEXT,
  lease_until INTEGER NOT NULL
);

CREATE TABLE stale_provider_backoff (
  provider TEXT PRIMARY KEY,
  consecutive INTEGER NOT NULL,
  until_at INTEGER NOT NULL
);

CREATE TABLE job_status_versions (
  job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
  version INTEGER NOT NULL
);

CREATE TRIGGER job_status_version_changed
AFTER UPDATE OF status ON jobs WHEN OLD.status IS NOT NEW.status
BEGIN
  INSERT INTO job_status_versions(job_id,version) VALUES(NEW.id,1)
  ON CONFLICT(job_id) DO UPDATE SET version=version+1;
END;
```
