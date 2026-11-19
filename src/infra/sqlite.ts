import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as v from 'valibot';

import {
  ASSESSMENT_VERSION,
  type Assessment,
  AssessmentSchema,
  parseAssessment,
} from '../core/assessment.ts';
import {
  type AssessmentGateEvent,
  type AssessmentGatePolicy,
  type AssessmentProvider,
  transitionAssessmentGate,
} from '../core/assessment-gate.ts';
import {
  type DiscoveredListing,
  type Listing,
  REVIEW_STATUSES,
  type ReviewStatus,
} from '../core/listing.ts';
import { STAGES, type StageState, type StoredStage } from '../core/stages.ts';
import {
  type Availability,
  rateLimitDelay,
  type StaleCheckClaim,
} from '../core/stale-check.ts';

const AssessmentGateRowSchema = v.object({
  provider: v.picklist(['chatgpt', 'gemini', 'groq']),
  state: v.picklist(['running', 'cooling_down', 'paused']),
  failures: v.number(),
  enteredAt: v.number(),
  cooldownUntil: v.number(),
  resetAt: v.nullable(v.number()),
  resumeRequested: v.picklist([0, 1]),
  probeToken: v.nullable(v.string()),
  probeLeaseUntil: v.number(),
  lastError: v.string(),
  lastClassification: v.nullable(
    v.picklist(['TRANSIENT', 'HARD_LIMIT', 'UNKNOWN']),
  ),
});
export type StoredAssessmentGate = v.InferOutput<
  typeof AssessmentGateRowSchema
>;

const NotificationInputSchema = v.object({
  kind: v.picklist(['search_failed', 'scheduler_enqueue_failed']),
  source: v.picklist(['google', 'freehire']),
  target: v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,40}$/)),
  partial: v.boolean(),
  createdAt: v.pipe(v.string(), v.isoTimestamp()),
});
type NotificationInput = v.InferOutput<typeof NotificationInputSchema>;
const NotificationRowSchema = v.object({
  id: v.number(),
  kind: NotificationInputSchema.entries.kind,
  source: NotificationInputSchema.entries.source,
  target: NotificationInputSchema.entries.target,
  partial: v.picklist([0, 1]),
  createdAt: NotificationInputSchema.entries.createdAt,
  read: v.picklist([0, 1]),
});

function needsJobsMigration(schema: string): boolean {
  const eligibility = schema.match(/\beligibility\s+IN\s*\(([^)]+)\)/i)?.[1];
  const status = schema.match(/\bstatus\s+IN\s*\(([^)]+)\)/i)?.[1];
  const source = schema.match(/\bsource\s+IN\s*\(([^)]+)\)/i)?.[1];
  return (
    !eligibility?.includes("'error'") ||
    !status?.includes("'stale'") ||
    !status?.includes("'applied'") ||
    (source !== undefined && !source.includes("'user'"))
  );
}

const ASSESSMENT_BACKFILL_CANDIDATES = `
  SELECT jobs.id, COALESCE(jobs.posted_at, jobs.first_seen) AS freshness, CASE
    WHEN crawl.state='terminal' THEN 'terminalCrawl'
    WHEN jobs.listing_text IS NULL OR length(trim(jobs.listing_text))=0 THEN 'missingText'
    WHEN crawl.state IS NOT 'complete' THEN 'crawlNotComplete'
    ELSE 'eligible' END AS category
  FROM jobs LEFT JOIN job_stages crawl ON crawl.job_id=jobs.id AND crawl.stage='crawl'
  WHERE jobs.status='active'
    AND NOT EXISTS (SELECT 1 FROM job_stages assessment WHERE assessment.job_id=jobs.id AND assessment.stage='assessment')
    AND NOT EXISTS (SELECT 1 FROM job_assessments WHERE job_assessments.job_id=jobs.id)`;

function validateBackfillLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error('Invalid backfill limit');
}

function postingDate(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !v.safeParse(v.pipe(v.string(), v.isoTimestamp()), value).success
  )
    return null;
  const day = value.slice(0, 10);
  if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day)
    return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export class SqliteStore {
  private db: DatabaseSync;
  private inTx = false;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jobs (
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
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','applied','hidden','rejected','stale')),
        reviewed_at TEXT,
        last_attempt TEXT,
        batch TEXT
      );
    `);
    this.db.exec('PRAGMA foreign_keys = OFF');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns = this.db
        .prepare('PRAGMA table_info(jobs)')
        .all()
        .map((row) => row.name);
      for (const [name, definition] of Object.entries({
        // Retain legacy columns so existing indexes and historical values survive upgrades.
        attempts: 'INTEGER NOT NULL DEFAULT 0',
        next_retry_at: 'INTEGER NOT NULL DEFAULT 0',
        last_error: "TEXT NOT NULL DEFAULT ''",
        listing_text: 'TEXT',
        stack_status:
          "TEXT NOT NULL DEFAULT 'not_checked' CHECK (stack_status IN ('not_checked','pending','match','partial_match','potential_match','unclear','error'))",
        stack_reason: "TEXT NOT NULL DEFAULT ''",
        stack_evidence: "TEXT NOT NULL DEFAULT ''",
        source:
          "TEXT NOT NULL DEFAULT 'google' CHECK (source IN ('google','freehire','user'))",
        posted_at: 'TEXT',
      })) {
        if (!columns.includes(name))
          this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${definition}`);
      }
      if (!columns.includes('source'))
        this.db.exec(
          "UPDATE jobs SET source='freehire' WHERE query='freehire'",
        );
      if (!columns.includes('posted_at')) this.backfillPostingDates();
      const table = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'",
        )
        .get();
      if (!table) throw new Error('Jobs table is missing');
      const schema = String(table.sql);
      const needsMigration = needsJobsMigration(schema);
      if (needsMigration) {
        const objects = this.db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE tbl_name='jobs' AND type IN ('index','trigger') AND sql IS NOT NULL",
          )
          .all();
        const updatedSchema = schema
          .slice(schema.indexOf('('))
          .replace(
            /(eligibility\s+IN\s*\()([^)]+)(\))/i,
            (_match, start: string, values: string, end: string) =>
              `${start}${values}${values.includes("'error'") ? '' : ",'error'"}${end}`,
          )
          .replace(
            /(status\s+IN\s*\()([^)]+)(\))/i,
            (_match, start: string, values: string, end: string) =>
              `${start}${values}${values.includes("'stale'") ? '' : ",'stale'"}${values.includes("'applied'") ? '' : ",'applied'"}${end}`,
          )
          .replace(
            /(source\s+IN\s*\()([^)]+)(\))/i,
            (_match, start: string, values: string, end: string) =>
              `${start}${values}${values.includes("'user'") ? '' : ",'user'"}${end}`,
          );
        this.db.exec(`CREATE TABLE jobs_with_error ${updatedSchema}`);
        this.db.exec(
          'INSERT INTO jobs_with_error SELECT * FROM jobs; DROP TABLE jobs; ALTER TABLE jobs_with_error RENAME TO jobs',
        );
        for (const object of objects) this.db.exec(String(object.sql));
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS job_stages (
          job_id INTEGER NOT NULL REFERENCES jobs(id),
          stage TEXT NOT NULL CHECK(stage IN ('crawl','location','stack','assessment')),
          state TEXT NOT NULL CHECK(state IN ('pending','complete','failed','terminal','blocked')),
          error TEXT NOT NULL DEFAULT '',
          generation INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(job_id,stage)
        );
        INSERT OR IGNORE INTO job_stages(job_id,stage,state)
          SELECT id,'crawl',CASE WHEN listing_text IS NOT NULL THEN 'complete'
            WHEN eligibility='pending' OR (eligibility IN ('eligible','unclear') AND stack_status='pending') THEN 'pending'
            ELSE 'complete' END FROM jobs;
        INSERT OR IGNORE INTO job_stages(job_id,stage,state)
          SELECT id,'location',CASE WHEN eligibility='pending' THEN 'pending' ELSE 'complete' END FROM jobs
          WHERE NOT EXISTS (SELECT 1 FROM job_stages WHERE job_id=jobs.id AND stage='assessment');
        INSERT OR IGNORE INTO job_stages(job_id,stage,state)
          SELECT id,'stack',CASE WHEN stack_status='pending' AND eligibility IN ('pending','eligible','unclear')
            THEN 'pending' ELSE 'complete' END FROM jobs
          WHERE NOT EXISTS (SELECT 1 FROM job_stages WHERE job_id=jobs.id AND stage='assessment');
      `);
      if (
        !this.db
          .prepare('PRAGMA table_info(job_stages)')
          .all()
          .some((column) => column.name === 'generation')
      )
        this.db.exec(
          'ALTER TABLE job_stages ADD COLUMN generation INTEGER NOT NULL DEFAULT 0',
        );
      const stagesTable = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type='table' AND name='job_stages'",
        )
        .get();
      if (!stagesTable) throw new Error('Stages table is missing');
      if (!String(stagesTable.sql).includes("'assessment'")) {
        const objects = this.db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE tbl_name='job_stages' AND type IN ('index','trigger') AND sql IS NOT NULL",
          )
          .all();
        this.db.exec(`CREATE TABLE job_stages_with_assessment (
          job_id INTEGER NOT NULL REFERENCES jobs(id),
          stage TEXT NOT NULL CHECK(stage IN ('crawl','location','stack','assessment')),
          state TEXT NOT NULL CHECK(state IN ('pending','complete','failed','terminal','blocked')),
          error TEXT NOT NULL DEFAULT '', generation INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(job_id,stage));
          INSERT INTO job_stages_with_assessment(job_id,stage,state,error,generation)
            SELECT job_id,stage,state,error,generation FROM job_stages;
          DROP TABLE job_stages;
          ALTER TABLE job_stages_with_assessment RENAME TO job_stages;`);
        for (const object of objects) this.db.exec(String(object.sql));
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS job_assessments (
        job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
        version INTEGER NOT NULL,
        report TEXT NOT NULL
      )`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS operational_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK(kind IN ('search_failed','scheduler_enqueue_failed')),
        source TEXT NOT NULL CHECK(source IN ('google','freehire')),
        target TEXT NOT NULL,
        partial INTEGER NOT NULL CHECK(partial IN (0,1)),
        created_at TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1))
      )`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS operational_heartbeats (
        role TEXT PRIMARY KEY CHECK(role IN ('workers','scheduler')),
        updated_at INTEGER NOT NULL,
        ready INTEGER NOT NULL CHECK(ready IN (0,1)),
        redis_ready INTEGER NOT NULL CHECK(redis_ready IN (0,1))
      )`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS autom_payment_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        required INTEGER NOT NULL CHECK(required IN (0,1)),
        generation INTEGER NOT NULL
      )`);
      this.db.exec('INSERT OR IGNORE INTO autom_payment_state VALUES(1,0,0)');
      this.migrateHeartbeatReadiness();
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS assessment_gate (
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
        CREATE TABLE IF NOT EXISTS stale_sweep (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          started_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS stale_sweep_items (
          job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
          position INTEGER NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS stale_delivery (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          last_started INTEGER NOT NULL,
          token TEXT,
          lease_until INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS stale_provider_backoff (
          provider TEXT PRIMARY KEY,
          consecutive INTEGER NOT NULL,
          until_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS job_status_versions (
          job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
          version INTEGER NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS job_status_version_changed
        AFTER UPDATE OF status ON jobs WHEN OLD.status IS NOT NEW.status
        BEGIN
          INSERT INTO job_status_versions(job_id,version) VALUES(NEW.id,1)
          ON CONFLICT(job_id) DO UPDATE SET version=version+1;
        END;
        CREATE TABLE IF NOT EXISTS inbox_revision_state (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          epoch TEXT NOT NULL,
          revision INTEGER NOT NULL,
          notifications_revision INTEGER NOT NULL,
          heartbeats_revision INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS job_revisions (
          job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
          revision INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS job_revisions_by_revision ON job_revisions(revision, job_id);
      `);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO inbox_revision_state(singleton,epoch,revision,notifications_revision,heartbeats_revision)
          VALUES(1,?,1,1,1)`,
        )
        .run(randomUUID());
      this.db.exec(
        'INSERT OR IGNORE INTO job_revisions(job_id,revision) SELECT id,1 FROM jobs',
      );
      this.db.exec('COMMIT');
      this.db.exec('PRAGMA foreign_keys = ON');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
  }

  private migrateHeartbeatReadiness(): void {
    if (
      this.db
        .prepare('PRAGMA table_info(operational_heartbeats)')
        .all()
        .some((column) => column.name === 'ready')
    )
      return;
    this.db.exec(
      'ALTER TABLE operational_heartbeats ADD COLUMN ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1))',
    );
  }

  private backfillPostingDates(): void {
    const rows = this.db
      .prepare(
        'SELECT id,listing_text FROM jobs WHERE listing_text IS NOT NULL',
      )
      .iterate();
    const update = this.db.prepare('UPDATE jobs SET posted_at=? WHERE id=?');
    for (const row of rows) {
      const metadata = String(row.listing_text).match(
        /^(Ashby|Greenhouse|Freehire) listing metadata:\n([\s\S]*?)\n\n/,
      );
      if (!metadata) continue;
      let saved: unknown;
      try {
        saved = JSON.parse(metadata[2]);
      } catch {
        continue;
      }
      if (!saved || typeof saved !== 'object') continue;
      const field =
        metadata[1] === 'Ashby'
          ? 'publishedAt'
          : metadata[1] === 'Greenhouse'
            ? 'first_published'
            : 'posted_at';
      const date = postingDate(Reflect.get(saved, field));
      if (date) update.run(date, row.id);
    }
  }

  private inTransaction<T>(work: () => T): T {
    if (this.inTx) return work();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const outcome = work();
      this.db.exec('COMMIT');
      return outcome;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inTx = false;
    }
  }

  readSnapshot<T>(work: () => T): T {
    if (this.inTx) return work();
    this.db.exec('BEGIN');
    this.inTx = true;
    try {
      const outcome = work();
      this.db.exec('COMMIT');
      return outcome;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inTx = false;
    }
  }

  private touchJobRevision(id: number): number {
    const row = this.db
      .prepare(
        'UPDATE inbox_revision_state SET revision=revision+1 WHERE singleton=1 RETURNING revision',
      )
      .get();
    const revision = Number(row?.revision);
    this.db
      .prepare(
        'INSERT INTO job_revisions(job_id,revision) VALUES(?,?) ON CONFLICT(job_id) DO UPDATE SET revision=excluded.revision',
      )
      .run(id, revision);
    return revision;
  }

  private touchNotificationsRevision(): void {
    this.db
      .prepare(
        'UPDATE inbox_revision_state SET revision=revision+1,notifications_revision=revision+1 WHERE singleton=1',
      )
      .run();
  }

  private touchHeartbeatsRevision(): void {
    this.db
      .prepare(
        'UPDATE inbox_revision_state SET heartbeats_revision=heartbeats_revision+1 WHERE singleton=1',
      )
      .run();
  }

  findAssessmentGate(): StoredAssessmentGate | null {
    const row = this.db
      .prepare(`SELECT provider,state,failures,entered_at AS enteredAt,
      cooldown_until AS cooldownUntil,reset_at AS resetAt,resume_requested AS resumeRequested,
      probe_token AS probeToken,probe_lease_until AS probeLeaseUntil,last_error AS lastError,
      last_classification AS lastClassification FROM assessment_gate WHERE singleton=1`)
      .get();
    return row ? v.parse(AssessmentGateRowSchema, row) : null;
  }

  assessmentGate(): StoredAssessmentGate {
    const gate = this.findAssessmentGate();
    if (!gate) throw new Error('Assessment gate is not initialized');
    return gate;
  }

  initializeAssessmentGate(provider: AssessmentProvider, now: number): void {
    this.inTransaction(() => {
      const current = this.db
        .prepare('SELECT provider FROM assessment_gate WHERE singleton=1')
        .get();
      if (current?.provider === provider) return;
      this.db
        .prepare(`INSERT INTO assessment_gate(singleton,provider,state,entered_at) VALUES(1,?,'running',?)
        ON CONFLICT(singleton) DO UPDATE SET provider=excluded.provider,state='running',
        failures=0,entered_at=excluded.entered_at,cooldown_until=0,reset_at=NULL,
        resume_requested=0,probe_token=NULL,probe_lease_until=0,last_error='',last_classification=NULL`)
        .run(provider, now);
      this.touchHeartbeatsRevision();
    });
  }

  transitionAssessmentGate(
    event: AssessmentGateEvent,
    policy: AssessmentGatePolicy,
  ): void {
    this.inTransaction(() => {
      const next = transitionAssessmentGate(
        this.assessmentGate(),
        event,
        policy,
      );
      this.db
        .prepare(`UPDATE assessment_gate SET state=?,failures=?,entered_at=?,cooldown_until=?,
        reset_at=?,resume_requested=0,probe_token=NULL,probe_lease_until=0,last_error=?,last_classification=?
        WHERE singleton=1`)
        .run(
          next.state,
          next.failures,
          next.enteredAt,
          next.cooldownUntil,
          next.resetAt,
          next.lastError,
          next.lastClassification,
        );
      this.touchHeartbeatsRevision();
    });
  }

  requestAssessmentResume(): void {
    this.inTransaction(() => {
      const gate = this.assessmentGate();
      if (gate.state === 'cooling_down')
        throw new Error(
          'Assessment cooldown is active; automatic probe scheduled',
        );
      if (gate.state !== 'paused' || gate.resumeRequested || gate.probeToken)
        return;
      this.db
        .prepare(
          'UPDATE assessment_gate SET resume_requested=1 WHERE singleton=1',
        )
        .run();
      this.touchHeartbeatsRevision();
    });
  }

  cancelAssessmentResume(): void {
    this.inTransaction(() => {
      const result = this.db
        .prepare(
          'UPDATE assessment_gate SET resume_requested=0 WHERE singleton=1 AND probe_token IS NULL AND resume_requested=1',
        )
        .run();
      if (result.changes) this.touchHeartbeatsRevision();
    });
  }

  acquireAssessmentSlot(
    provider: AssessmentProvider,
    now: number,
    token: string,
  ):
    | { action: 'run_normal' }
    | { action: 'run_probe'; token: string }
    | { action: 'defer_cooldown'; waitMs: number }
    | { action: 'defer_paused' } {
    return this.inTransaction(() => {
      const gate = this.assessmentGate();
      if (gate.provider !== provider) return { action: 'defer_paused' };
      if (gate.state === 'running') return { action: 'run_normal' };
      if (gate.probeToken && gate.probeLeaseUntil > now)
        return { action: 'defer_paused' };
      if (gate.state === 'cooling_down' && now < gate.cooldownUntil)
        return { action: 'defer_cooldown', waitMs: gate.cooldownUntil - now };
      if (gate.state === 'paused' && !gate.resumeRequested)
        return { action: 'defer_paused' };
      this.db
        .prepare(
          'UPDATE assessment_gate SET probe_token=?,probe_lease_until=?,resume_requested=0 WHERE singleton=1',
        )
        .run(token, now + 180_000);
      this.touchHeartbeatsRevision();
      return { action: 'run_probe', token };
    });
  }

  finishAssessmentProbe(
    token: string,
    now: number,
    event: AssessmentGateEvent,
    policy: AssessmentGatePolicy,
  ): boolean {
    return this.inTransaction(() => {
      const gate = this.assessmentGate();
      if (gate.probeToken !== token || gate.probeLeaseUntil <= now)
        return false;
      this.transitionAssessmentGate(event, policy);
      return true;
    });
  }

  renewAssessmentProbe(token: string, now: number): boolean {
    return Boolean(
      this.db
        .prepare(`UPDATE assessment_gate SET probe_lease_until=?
      WHERE singleton=1 AND probe_token=? AND probe_lease_until>?`)
        .run(now + 180_000, token, now).changes,
    );
  }

  expireAssessmentProbe(now: number, policy: AssessmentGatePolicy): boolean {
    return this.inTransaction(() => {
      const gate = this.assessmentGate();
      if (!gate.probeToken || gate.probeLeaseUntil > now) return false;
      const error = 'Recovery test timed out; click Resume to try again';
      this.transitionAssessmentGate(
        gate.state === 'paused'
          ? { type: 'pause', now, error, resetAt: gate.resetAt }
          : { type: 'probe_error', now, error },
        policy,
      );
      return true;
    });
  }

  inboxState(): {
    epoch: string;
    revision: number;
    notificationsRevision: number;
    heartbeatsRevision: number;
  } {
    const row = this.db
      .prepare(
        `SELECT epoch,revision,notifications_revision AS notificationsRevision,
        heartbeats_revision AS heartbeatsRevision
        FROM inbox_revision_state WHERE singleton=1`,
      )
      .get();
    if (!row) throw new Error('Inbox revision state is missing');
    return {
      epoch: String(row.epoch),
      revision: Number(row.revision),
      notificationsRevision: Number(row.notificationsRevision),
      heartbeatsRevision: Number(row.heartbeatsRevision),
    };
  }

  listingRevision(id: number): number {
    const row = this.db
      .prepare('SELECT revision FROM job_revisions WHERE job_id=?')
      .get(id);
    return row ? Number(row.revision) : 1;
  }

  changedListingIds(afterRevision: number): number[] {
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0)
      throw new Error('Invalid revision cursor');
    return this.db
      .prepare(
        'SELECT job_id FROM job_revisions WHERE revision>? ORDER BY revision ASC, job_id ASC',
      )
      .all(afterRevision)
      .map((row) => Number(row.job_id));
  }

  statusCounts(): Record<ReviewStatus, number> {
    const counts: Record<ReviewStatus, number> = {
      active: 0,
      applied: 0,
      hidden: 0,
      rejected: 0,
      stale: 0,
    };
    for (const row of this.db
      .prepare('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status')
      .all()) {
      const status = row.status;
      if (
        status === 'active' ||
        status === 'applied' ||
        status === 'hidden' ||
        status === 'rejected' ||
        status === 'stale'
      )
        counts[status] = Number(row.count);
    }
    return counts;
  }

  private saveDiscoveredListing(
    result: DiscoveredListing,
    now: string,
    changedIds: Set<number>,
  ): boolean {
    const url = result.url;
    const posted = postingDate(result.postedAt);
    const exists = this.db
      .prepare('SELECT id,posted_at FROM jobs WHERE url=?')
      .get(url);
    this.db
      .prepare(`INSERT INTO jobs(url,title,company,snippet,query,source,first_seen,last_seen,posted_at,stack_status)
      VALUES (?,?,?,?,?,?,?,?,?,'pending') ON CONFLICT(url) DO UPDATE SET last_seen=excluded.last_seen,
      posted_at=COALESCE(jobs.posted_at,excluded.posted_at)`)
      .run(
        url,
        (result.title?.trim() ?? '').slice(0, 1000),
        (result.company?.trim() ?? '').slice(0, 1000),
        (result.snippet ?? '').slice(0, 5000),
        result.query,
        result.source,
        now,
        now,
        posted,
      );
    const row =
      exists ?? this.db.prepare('SELECT id FROM jobs WHERE url=?').get(url);
    const jobId = Number(row?.id);
    if (!exists) {
      for (const stage of STAGES)
        this.db
          .prepare(
            "INSERT INTO job_stages(job_id,stage,state) VALUES (?,?,'pending')",
          )
          .run(jobId, stage);
      changedIds.add(jobId);
    } else if (exists.posted_at === null && posted !== null) {
      changedIds.add(jobId);
    }
    if (result.listingText !== undefined) {
      this.validateListingText(result.listingText);
      const updated = this.db
        .prepare(`UPDATE jobs SET listing_text=?
        WHERE url=? AND status='active' AND listing_text IS NULL
        AND id IN (SELECT job_id FROM job_stages WHERE stage='crawl' AND state='pending') RETURNING id`)
        .get(result.listingText, url);
      if (updated) {
        this.db
          .prepare(
            "UPDATE job_stages SET state='complete',error='' WHERE job_id=? AND stage='crawl'",
          )
          .run(updated.id);
        changedIds.add(Number(updated.id));
      }
    }
    return !exists;
  }

  saveResults(results: DiscoveredListing[]): number {
    let added = 0;
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changedIds = new Set<number>();
      for (const result of results) {
        if (this.saveDiscoveredListing(result, now, changedIds)) added++;
      }
      for (const id of changedIds) this.touchJobRevision(id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return added;
  }

  listingIdForUrl(url: string): number | undefined {
    const row = this.db.prepare('SELECT id FROM jobs WHERE url=?').get(url);
    return row ? Number(row.id) : undefined;
  }

  startStaleSweep(now: number): boolean {
    if (!Number.isSafeInteger(now) || now < 0)
      throw new Error('Invalid stale sweep time');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.db
        .prepare('SELECT started_at FROM stale_sweep WHERE singleton=1')
        .get();
      const pending = this.db
        .prepare('SELECT 1 FROM stale_sweep_items LIMIT 1')
        .get();
      if (
        pending ||
        (previous && now - Number(previous.started_at) < 86_400_000)
      ) {
        this.db.exec('COMMIT');
        return false;
      }
      this.db
        .prepare(
          'INSERT INTO stale_sweep(singleton,started_at) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET started_at=excluded.started_at',
        )
        .run(now);
      this.db.exec(`INSERT INTO stale_sweep_items(job_id,position)
        SELECT id,ROW_NUMBER() OVER (ORDER BY julianday(COALESCE(posted_at,first_seen)),id)
        FROM jobs WHERE status='active'`);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  pendingStaleSweep(): number[] {
    return this.db
      .prepare('SELECT job_id FROM stale_sweep_items ORDER BY position')
      .all()
      .map((row) => Number(row.job_id));
  }

  private hasStaleSweepItem(id: number, startedAt: number): boolean {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM stale_sweep_items WHERE job_id=? AND EXISTS
      (SELECT 1 FROM stale_sweep WHERE singleton=1 AND started_at=?)`)
        .get(id, startedAt),
    );
  }

  claimStaleCheck(
    now: number,
    token: string,
    providerForUrl: (url: string) => string,
  ): StaleCheckClaim | null {
    if (!Number.isSafeInteger(now) || now < 0 || !token)
      throw new Error('Invalid stale delivery claim');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delivery = this.db
        .prepare(
          'SELECT last_started,token,lease_until FROM stale_delivery WHERE singleton=1',
        )
        .get();
      if (
        delivery &&
        (now - Number(delivery.last_started) < 5_000 ||
          (delivery.token !== null && Number(delivery.lease_until) > now))
      ) {
        this.db.exec('COMMIT');
        return null;
      }
      this.db.exec(
        "DELETE FROM stale_sweep_items WHERE job_id IN (SELECT id FROM jobs WHERE status<>'active')",
      );
      const rows = this.db
        .prepare(`SELECT jobs.id,jobs.url,COALESCE(job_status_versions.version,0) AS version,stale_sweep.started_at
        FROM stale_sweep_items JOIN jobs ON jobs.id=stale_sweep_items.job_id
        JOIN stale_sweep ON stale_sweep.singleton=1
        LEFT JOIN job_status_versions ON job_status_versions.job_id=jobs.id ORDER BY stale_sweep_items.position`)
        .all();
      for (const row of rows) {
        const url = String(row.url);
        const provider = providerForUrl(url);
        if (!provider) throw new Error('Invalid stale check provider');
        const backoff = this.db
          .prepare(
            'SELECT until_at FROM stale_provider_backoff WHERE provider=?',
          )
          .get(provider);
        if (backoff && Number(backoff.until_at) > now) continue;
        this.db
          .prepare(`INSERT INTO stale_delivery(singleton,last_started,token,lease_until) VALUES(1,?,?,?)
          ON CONFLICT(singleton) DO UPDATE SET last_started=excluded.last_started,token=excluded.token,lease_until=excluded.lease_until`)
          .run(now, token, now + 120_000);
        this.db.exec('COMMIT');
        return {
          id: Number(row.id),
          url,
          startedAt: Number(row.started_at),
          version: Number(row.version),
          provider,
          token,
        };
      }
      this.db.exec('COMMIT');
      return null;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completeStaleCheck(
    claim: StaleCheckClaim,
    outcome: Availability,
    now: number,
  ): boolean {
    if (!Number.isSafeInteger(now) || now < 0)
      throw new Error('Invalid stale completion time');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delivery = this.db
        .prepare(
          'SELECT token,lease_until FROM stale_delivery WHERE singleton=1',
        )
        .get();
      if (
        !delivery ||
        delivery.token !== claim.token ||
        Number(delivery.lease_until) <= now ||
        !this.hasStaleSweepItem(claim.id, claim.startedAt)
      ) {
        this.db.exec('COMMIT');
        return false;
      }
      if (outcome.kind === 'rate-limited') {
        const previous = this.db
          .prepare(
            'SELECT consecutive FROM stale_provider_backoff WHERE provider=?',
          )
          .get(claim.provider);
        const consecutive = Number(previous?.consecutive ?? 0) + 1;
        const until =
          now + rateLimitDelay(outcome.retryAfter, consecutive, now);
        this.db
          .prepare(`INSERT INTO stale_provider_backoff(provider,consecutive,until_at) VALUES(?,?,?)
          ON CONFLICT(provider) DO UPDATE SET consecutive=excluded.consecutive,until_at=excluded.until_at`)
          .run(claim.provider, consecutive, until);
      } else {
        this.db
          .prepare('DELETE FROM stale_provider_backoff WHERE provider=?')
          .run(claim.provider);
        if (outcome.kind === 'missing') {
          const updated = this.db
            .prepare(`UPDATE jobs SET status='stale' WHERE id=? AND status='active'
          AND COALESCE((SELECT version FROM job_status_versions WHERE job_id=jobs.id),0)=?`)
            .run(claim.id, claim.version);
          if (updated.changes) this.touchJobRevision(claim.id);
        }
        this.db
          .prepare('DELETE FROM stale_sweep_items WHERE job_id=?')
          .run(claim.id);
      }
      this.db
        .prepare(
          'UPDATE stale_delivery SET token=NULL,lease_until=0 WHERE singleton=1',
        )
        .run();
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getJob(id: number): Listing | undefined {
    return this.db
      .prepare('SELECT * FROM jobs WHERE id=?')
      .get(id) as unknown as Listing | undefined;
  }

  hasListingUrl(url: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM jobs WHERE url=?').get(url));
  }

  staleActiveListingUrl(url: string): boolean {
    return this.inTransaction(() => {
      const row = this.db
        .prepare(
          "UPDATE jobs SET status='stale' WHERE url=? AND status='active' RETURNING id",
        )
        .get(url);
      if (!row) return false;
      this.touchJobRevision(Number(row.id));
      return true;
    });
  }

  deliveryListing(id: number): Pick<Listing, 'url' | 'status'> | undefined {
    return this.db.prepare('SELECT url,status FROM jobs WHERE id=?').get(id) as
      | Pick<Listing, 'url' | 'status'>
      | undefined;
  }

  stages(id: number): StageState[] {
    return this.db
      .prepare(
        'SELECT stage,state,error,generation FROM job_stages WHERE job_id=? ORDER BY stage',
      )
      .all(id) as unknown as StageState[];
  }

  unfinished(limit?: number): Pick<Listing, 'id' | 'url'>[] {
    return this.db
      .prepare(`SELECT id,url FROM jobs WHERE status='active' AND id IN
      (SELECT job_id FROM job_stages WHERE stage IN ('crawl','assessment') AND state IN ('pending','failed')) ORDER BY id LIMIT ?`)
      .all(limit ?? -1) as unknown as Pick<Listing, 'id' | 'url'>[];
  }

  needsStage(id: number, stage: StoredStage): boolean {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM jobs JOIN job_stages ON job_stages.job_id=jobs.id
        WHERE jobs.id=? AND jobs.status='active' AND job_stages.stage=?
        AND job_stages.state='pending' AND (?='crawl' OR jobs.listing_text IS NOT NULL)`)
        .get(id, stage, stage),
    );
  }

  failStage(
    id: number,
    stage: StoredStage,
    error: string,
    exhausted: boolean,
    generation: number | null = null,
  ): void {
    this.inTransaction(() => {
      const nextState = exhausted ? 'failed' : 'pending';
      const nextError = error.slice(0, 5000);
      const before = this.db
        .prepare(
          'SELECT state,error FROM job_stages WHERE job_id=? AND stage=?',
        )
        .get(id, stage);
      const result = this.db
        .prepare(
          `UPDATE job_stages SET state=?,error=? WHERE job_id=? AND stage=? AND state='pending'
          AND (? IS NULL OR generation=?)`,
        )
        .run(nextState, nextError, id, stage, generation, generation);
      if (
        result.changes &&
        (before?.state !== nextState || before?.error !== nextError)
      )
        this.touchJobRevision(id);
    });
  }

  resetStage(id: number, stage: StoredStage): void {
    this.inTransaction(() => {
      const changed = this.db
        .prepare(
          `UPDATE job_stages SET state='pending',error='',generation=generation+1 WHERE job_id=? AND stage=? AND state='failed'`,
        )
        .run(id, stage).changes;
      if (!changed) throw new Error('Stage is not failed');
      this.touchJobRevision(id);
    });
  }

  private completeStage(
    id: number,
    stage: StoredStage,
    save: () => void,
    expectedGeneration: number | null = null,
  ): boolean {
    return this.inTransaction(() => {
      const changed = this.db
        .prepare(
          `UPDATE job_stages SET state='complete',error='' WHERE job_id=? AND stage=? AND state='pending'
          AND (? IS NULL OR generation=?)`,
        )
        .run(id, stage, expectedGeneration, expectedGeneration).changes;
      if (!changed && expectedGeneration !== null) return false;
      if (!changed) throw new Error('Stage is not pending');
      save();
      this.touchJobRevision(id);
      return true;
    });
  }

  activateAssessment(id: number): boolean {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error('Invalid listing ID');
    return this.inTransaction(() => {
      const changed = Boolean(
        this.db
          .prepare(`INSERT OR IGNORE INTO job_stages(job_id,stage,state)
        SELECT jobs.id,'assessment','pending' FROM jobs JOIN job_stages crawl
        ON crawl.job_id=jobs.id AND crawl.stage='crawl' AND crawl.state='complete'
        WHERE jobs.id=? AND jobs.status='active' AND jobs.listing_text IS NOT NULL
        AND length(trim(jobs.listing_text))>0`)
          .run(id).changes,
      );
      if (changed) this.touchJobRevision(id);
      return changed;
    });
  }

  previewAssessmentBackfill(
    limit: number,
    id?: number,
  ): {
    eligible: number;
    missingText: number;
    terminalCrawl: number;
    crawlNotComplete: number;
    selectedIds: number[];
  } {
    validateBackfillLimit(limit);
    if (id !== undefined && (!Number.isSafeInteger(id) || id < 1))
      throw new Error('Invalid listing ID');
    const counts = {
      eligible: 0,
      missingText: 0,
      terminalCrawl: 0,
      crawlNotComplete: 0,
    };
    for (const row of this.db
      .prepare(`WITH candidates AS (${ASSESSMENT_BACKFILL_CANDIDATES})
      SELECT category,count(*) AS count FROM candidates WHERE (? IS NULL OR id=?) GROUP BY category`)
      .all(id ?? null, id ?? null)) {
      const category = row.category;
      if (
        category === 'eligible' ||
        category === 'missingText' ||
        category === 'terminalCrawl' ||
        category === 'crawlNotComplete'
      )
        counts[category] = Number(row.count);
    }
    const selectedIds = this.db
      .prepare(`WITH candidates AS (${ASSESSMENT_BACKFILL_CANDIDATES})
      SELECT id FROM candidates WHERE category='eligible' AND (? IS NULL OR id=?)
      ORDER BY julianday(freshness) DESC, id LIMIT ?`)
      .all(id ?? null, id ?? null, limit)
      .map((row) => Number(row.id));
    return { ...counts, selectedIds };
  }

  queueAssessmentBackfill(limit: number, id?: number): number[] {
    validateBackfillLimit(limit);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { selectedIds } = this.previewAssessmentBackfill(limit, id);
      if (id !== undefined && selectedIds.length === 0)
        throw new Error(
          `Listing ${id} is not eligible for assessment backfill`,
        );
      const insert = this.db.prepare(
        "INSERT INTO job_stages(job_id,stage,state) VALUES (?,'assessment','pending')",
      );
      for (const selectedId of selectedIds) {
        insert.run(selectedId);
        this.touchJobRevision(selectedId);
      }
      this.db.exec('COMMIT');
      return selectedIds;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  queueReassessment(id: number): void {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error('Invalid listing ID');
    this.inTransaction(() => {
      const changed = this.db
        .prepare(`UPDATE job_stages SET state='pending',error='',generation=generation+1
        WHERE job_id=? AND stage='assessment' AND state='complete'
        AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='active'
          AND listing_text IS NOT NULL AND length(trim(listing_text))>0)
        AND EXISTS (SELECT 1 FROM job_stages WHERE job_id=? AND stage='crawl' AND state='complete')
        AND EXISTS (SELECT 1 FROM job_assessments WHERE job_id=?)`)
        .run(id, id, id, id).changes;
      if (!changed)
        throw new Error(`Listing ${id} is not eligible for re-evaluation`);
      this.touchJobRevision(id);
    });
  }

  saveAssessment(
    id: number,
    assessment: Assessment,
    expectedGeneration: number | null = null,
    probe?: { token: string; now: number; policy: AssessmentGatePolicy },
  ): boolean {
    const validated = v.safeParse(AssessmentSchema, assessment);
    if (!Number.isSafeInteger(id) || id < 1 || !validated.success)
      throw new Error('Invalid assessment');
    return this.completeStage(
      id,
      'assessment',
      () => {
        this.db
          .prepare(
            'INSERT INTO job_assessments(job_id,version,report) VALUES (?,?,?) ON CONFLICT(job_id) DO UPDATE SET version=excluded.version,report=excluded.report',
          )
          .run(id, ASSESSMENT_VERSION, JSON.stringify(validated.output));
        this.fillIdentity(id, validated.output.company, validated.output.role);
        const location = validated.output.location?.trim();
        if (location)
          this.db
            .prepare('UPDATE jobs SET location=? WHERE id=?')
            .run(location, id);
        if (probe)
          this.finishAssessmentProbe(
            probe.token,
            probe.now,
            { type: 'success', now: probe.now },
            probe.policy,
          );
      },
      expectedGeneration,
    );
  }

  getAssessment(
    id: number,
  ): { version: number; assessment: Assessment } | undefined {
    const row = this.db
      .prepare('SELECT version,report FROM job_assessments WHERE job_id=?')
      .get(id);
    if (!row) return undefined;
    if (row.version !== ASSESSMENT_VERSION || typeof row.report !== 'string')
      throw new Error('Unsupported saved assessment');
    return {
      version: ASSESSMENT_VERSION,
      assessment: parseAssessment(row.report),
    };
  }

  terminalCrawl(id: number, error: string): void {
    this.completeStage(id, 'crawl', () => {
      this.db
        .prepare(
          "UPDATE job_stages SET state='terminal',error=? WHERE job_id=? AND stage='crawl'",
        )
        .run(error.slice(0, 5000), id);
      this.db
        .prepare(
          "UPDATE job_stages SET state='blocked' WHERE job_id=? AND stage!='crawl' AND state IN ('pending','failed')",
        )
        .run(id);
      this.db
        .prepare(
          "UPDATE jobs SET eligibility='error',reason=? WHERE id=? AND eligibility='pending'",
        )
        .run(error.slice(0, 5000), id);
      this.db
        .prepare(
          "UPDATE jobs SET stack_status='not_checked' WHERE id=? AND stack_status='pending'",
        )
        .run(id);
    });
  }

  saveListingText(
    id: number,
    text: string,
    postedAt?: string | null,
    identity?: { company?: string | null; title?: string | null },
  ): void {
    this.validateListingText(text);
    this.completeStage(id, 'crawl', () => {
      const result = this.db
        .prepare(`UPDATE jobs SET listing_text=?,posted_at=COALESCE(posted_at,?)
      WHERE id=? AND listing_text IS NULL`)
        .run(text, postingDate(postedAt), id);
      if (!result.changes) throw new Error('Listing already has text');
      const job = this.getJob(id);
      if (job?.source !== 'freehire')
        this.fillIdentity(id, identity?.company, identity?.title);
    });
  }

  private fillIdentity(
    id: number,
    company?: string | null,
    title?: string | null,
  ): void {
    const job = this.getJob(id);
    if (!job) return;
    for (const [field, current, value] of [
      ['company', job.company, company],
      ['title', job.title, title],
    ] as const) {
      const candidate = value?.trim();
      if (!candidate || current?.trim()) continue;
      this.db
        .prepare(`UPDATE jobs SET ${field}=? WHERE id=? AND ${field} IS ?`)
        .run(candidate.slice(0, 1000), id, current);
    }
  }

  backfillIdentity(preview: boolean): {
    listings: number;
    companies: number;
    titles: number;
  } {
    const counts = { listings: 0, companies: 0, titles: 0 };
    this.db.exec(preview ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare('SELECT job_id FROM job_assessments ORDER BY job_id')
        .all();
      for (const row of rows) {
        const changed = this.backfillIdentityForListing(
          Number(row.job_id),
          preview,
        );
        counts.listings += Number(changed.company || changed.title);
        counts.companies += Number(changed.company);
        counts.titles += Number(changed.title);
      }
      this.db.exec('COMMIT');
      return counts;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private backfillIdentityForListing(
    id: number,
    preview: boolean,
  ): { company: boolean; title: boolean } {
    const job = this.getJob(id);
    if (!job || (job.company?.trim() && job.title?.trim()))
      return { company: false, title: false };
    let report: Assessment;
    try {
      const saved = this.getAssessment(id);
      if (!saved) throw new Error('Assessment is missing');
      report = saved.assessment;
    } catch (cause) {
      throw new Error(`Invalid saved assessment for listing ${id}`, { cause });
    }
    const company = !job.company?.trim() && Boolean(report.company?.trim());
    const title = !job.title?.trim() && Boolean(report.role?.trim());
    if (!preview && (company || title)) {
      this.fillIdentity(id, report.company, report.role);
      this.touchJobRevision(id);
    }
    return { company, title };
  }

  private validateListingText(text: string): void {
    if (typeof text !== 'string' || !text.trim())
      throw new Error('Invalid listing text');
  }

  pendingCount(): number {
    return Number(
      this.db
        .prepare(`SELECT COUNT(*) AS count FROM jobs
      WHERE status='active' AND id IN
      (SELECT job_id FROM job_stages WHERE stage IN ('crawl','assessment') AND state IN ('pending','failed'))`)
        .get()?.count,
    );
  }

  reviewJob(id: number) {
    const row = this.db
      .prepare(`SELECT id,url,title,snippet,query,source,first_seen,last_seen,posted_at,
        eligibility,reason,evidence,company,location,status,reviewed_at,last_attempt,
        attempts,next_retry_at,last_error,stack_status,stack_reason,stack_evidence
        FROM jobs WHERE id=?`)
      .get(id) as unknown as
      | Omit<Listing, 'listing_text' | 'batch'>
      | undefined;
    if (!row) return undefined;
    return {
      ...row,
      stages: this.stages(row.id),
      reviewKey: String(row.id),
    };
  }

  listReviewJobs(status: ReviewStatus) {
    return (
      this.db
        .prepare(`SELECT id,url,title,snippet,query,source,first_seen,last_seen,posted_at,
          eligibility,reason,evidence,company,location,status,reviewed_at,last_attempt,
          attempts,next_retry_at,last_error,stack_status,stack_reason,stack_evidence
          FROM jobs WHERE status=? ORDER BY id DESC`)
        .all(status) as unknown as Omit<Listing, 'listing_text' | 'batch'>[]
    ).map((row) => ({
      ...row,
      stages: this.stages(row.id),
      reviewKey: String(row.id),
    }));
  }

  setReviewStatus(key: string, status: ReviewStatus): boolean {
    if (!REVIEW_STATUSES.includes(status) || !/^[1-9]\d*$/.test(key))
      return false;
    const id = Number(key);
    return this.inTransaction(() => {
      const existing = this.db
        .prepare('SELECT status FROM jobs WHERE id=?')
        .get(id);
      if (!existing) return false;
      if (existing.status !== status) {
        this.db.prepare('UPDATE jobs SET status=? WHERE id=?').run(status, id);
        this.touchJobRevision(id);
      }
      return true;
    });
  }

  recordHeartbeat(
    role: 'workers' | 'scheduler',
    now: number,
    ready: boolean,
    redisReady: boolean,
  ): void {
    if (
      !['workers', 'scheduler'].includes(role) ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      typeof ready !== 'boolean' ||
      typeof redisReady !== 'boolean'
    )
      throw new Error('Invalid operational heartbeat');
    this.inTransaction(() => {
      this.db
        .prepare(`INSERT INTO operational_heartbeats(role,updated_at,ready,redis_ready)
        VALUES(?,?,?,?) ON CONFLICT(role) DO UPDATE SET
        updated_at=excluded.updated_at,ready=excluded.ready,redis_ready=excluded.redis_ready`)
        .run(role, now, Number(ready), Number(redisReady));
      this.touchHeartbeatsRevision();
    });
  }

  heartbeats() {
    const schema = v.object({
      role: v.picklist(['workers', 'scheduler']),
      updatedAt: v.number(),
      ready: v.picklist([0, 1]),
      redisReady: v.picklist([0, 1]),
    });
    return this.db
      .prepare(`SELECT role,updated_at AS updatedAt,ready,redis_ready AS redisReady
      FROM operational_heartbeats ORDER BY role`)
      .all()
      .map((row) => {
        const heartbeat = v.parse(schema, row);
        return {
          ...heartbeat,
          ready: Boolean(heartbeat.ready),
          redisReady: Boolean(heartbeat.redisReady),
        };
      });
  }

  addNotification(input: NotificationInput): number {
    const notification = v.parse(NotificationInputSchema, input);
    return this.inTransaction(() => {
      const result = this.db
        .prepare(`INSERT INTO operational_notifications
        (kind,source,target,partial,created_at) VALUES (?,?,?,?,?)`)
        .run(
          notification.kind,
          notification.source,
          notification.target,
          Number(notification.partial),
          notification.createdAt,
        );
      this.touchNotificationsRevision();
      return Number(result.lastInsertRowid);
    });
  }

  automPaymentRequired(): boolean {
    const row = this.db
      .prepare('SELECT required FROM autom_payment_state WHERE singleton=1')
      .get();
    return Number(row?.required) === 1;
  }

  automPaymentGeneration(): number {
    const row = this.db
      .prepare('SELECT generation FROM autom_payment_state WHERE singleton=1')
      .get();
    if (!row) throw new Error('Autom payment state is missing');
    return Number(row.generation);
  }

  recordAutomPaymentResult(
    result: 'payment_required' | 'success',
    generation: number,
  ): void {
    this.inTransaction(() => {
      if (result === 'payment_required') {
        const wasRequired = this.automPaymentRequired();
        this.db
          .prepare(
            'UPDATE autom_payment_state SET required=1,generation=generation+1 WHERE singleton=1',
          )
          .run();
        if (!wasRequired) this.touchHeartbeatsRevision();
        return;
      }
      const changed = this.db
        .prepare(
          'UPDATE autom_payment_state SET required=0 WHERE singleton=1 AND required=1 AND generation=?',
        )
        .run(generation).changes;
      if (changed) this.touchHeartbeatsRevision();
    });
  }

  notifications() {
    return this.db
      .prepare(`SELECT id,kind,source,target,partial,created_at AS createdAt,
      is_read AS read FROM operational_notifications ORDER BY id DESC`)
      .all()
      .map((row) => {
        const notification = v.parse(NotificationRowSchema, row);
        return {
          ...notification,
          partial: Boolean(notification.partial),
          read: Boolean(notification.read),
        };
      });
  }

  markNotificationsRead(boundary: number): void {
    if (!Number.isSafeInteger(boundary) || boundary < 0)
      throw new Error('Invalid notification boundary');
    this.inTransaction(() => {
      const changed = this.db
        .prepare(
          'UPDATE operational_notifications SET is_read=1 WHERE id<=? AND is_read=0',
        )
        .run(boundary).changes;
      if (changed) this.touchNotificationsRevision();
    });
  }

  clearNotifications(boundary: number): void {
    if (!Number.isSafeInteger(boundary) || boundary < 0)
      throw new Error('Invalid notification boundary');
    this.inTransaction(() => {
      const changed = this.db
        .prepare('DELETE FROM operational_notifications WHERE id<=?')
        .run(boundary).changes;
      if (changed) this.touchNotificationsRevision();
    });
  }

  close(): void {
    this.db.close();
  }
}
