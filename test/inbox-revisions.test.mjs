import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { filteredInbox, getReviewListing } from '../src/app/review-data.ts';
import { SqliteStore } from '../src/infra/sqlite.ts';
import { assessment, result } from './fixtures/workflow.mjs';

function pair(t) {
  const root = mkdtempSync('/tmp/opencode/job-revisions-');
  const path = join(root, 'jobs.sqlite');
  const writer = new SqliteStore(path);
  const reader = new SqliteStore(path);
  t.after(() => {
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { path, writer, reader };
}

test('all inbox-visible listing writes advance revisions monotonically across independent connections', (t) => {
  const { writer, reader } = pair(t);
  const initial = reader.inboxState();
  assert.equal(initial.revision, 1);

  writer.saveResults([result(1), result(2), result(3)]);
  const afterDiscovery = reader.inboxState();
  assert.equal(afterDiscovery.epoch, initial.epoch);
  assert.equal(afterDiscovery.revision, 4);
  assert.deepEqual(reader.changedListingIds(initial.revision), [1, 2, 3]);

  // Rediscovery that only updates last_seen does not emit a redundant revision.
  writer.saveResults([result(1)]);
  assert.equal(reader.inboxState().revision, afterDiscovery.revision);

  // Rediscovery that fills a previously missing posted_at advances the listing revision.
  writer.saveResults([{ ...result(1), postedAt: '2026-01-05T00:00:00Z' }]);
  const afterPostedAt = reader.inboxState().revision;
  assert.ok(afterPostedAt > afterDiscovery.revision);
  assert.deepEqual(reader.changedListingIds(afterDiscovery.revision), [1]);

  writer.saveListingText(1, 'Saved source text', '2026-01-05T00:00:00Z', {
    company: 'Acme',
    title: 'Backend Engineer',
  });
  const afterCrawl = reader.inboxState().revision;
  assert.ok(afterCrawl > afterPostedAt);
  assert.equal(getReviewListing(reader, 1).revision, afterCrawl);

  writer.saveAssessment(1, {
    ...assessment,
    company: 'Fallback Co',
    role: 'Fallback Role',
    location: 'Remote',
  });
  const afterAssessment = reader.inboxState().revision;
  assert.ok(afterAssessment > afterCrawl);
  assert.equal(getReviewListing(reader, 1).processing, 'complete');
  assert.equal(getReviewListing(reader, 1).revision, afterAssessment);

  writer.queueReassessment(1);
  const afterReassess = reader.inboxState().revision;
  assert.ok(afterReassess > afterAssessment);
  assert.equal(
    reader.stages(1).find((s) => s.stage === 'assessment')?.state,
    'pending',
  );
  assert.equal(getReviewListing(reader, 1).revision, afterReassess);

  writer.failStage(2, 'crawl', 'Temporary network error', false);
  const afterTransientFail = reader.inboxState().revision;
  assert.ok(afterTransientFail > afterReassess);

  writer.failStage(2, 'crawl', 'Crawl exhausted', true);
  const afterExhaustedFail = reader.inboxState().revision;
  assert.ok(afterExhaustedFail > afterTransientFail);
  assert.equal(getReviewListing(reader, 2).processing, 'failed');

  writer.resetStage(2, 'crawl');
  const afterReset = reader.inboxState().revision;
  assert.ok(afterReset > afterExhaustedFail);
  assert.equal(getReviewListing(reader, 2).processing, 'waiting');

  writer.terminalCrawl(3, 'Listing 404');
  const afterTerminal = reader.inboxState().revision;
  assert.ok(afterTerminal > afterReset);
  assert.equal(getReviewListing(reader, 3).processing, 'unavailable');

  writer.setReviewStatus('1', 'applied');
  const afterStatus = reader.inboxState().revision;
  assert.ok(afterStatus > afterTerminal);
  assert.equal(getReviewListing(reader, 1).reviewStatus, 'applied');

  // Repeating the same review status is a no-op for revisions.
  writer.setReviewStatus('1', 'applied');
  assert.equal(reader.inboxState().revision, afterStatus);

  writer.staleActiveListingUrl(result(2).url);
  const afterUrlStale = reader.inboxState().revision;
  assert.ok(afterUrlStale > afterStatus);
  assert.equal(getReviewListing(reader, 2).reviewStatus, 'stale');
});

test('stale-check completion, backfill, and identity backfill record listing revisions', (t) => {
  const { path, writer, reader } = pair(t);
  writer.saveResults([
    { ...result(1), company: '', title: '' },
    { ...result(2), listingText: 'Inline listing text' },
  ]);
  writer.saveListingText(1, 'Saved source');
  writer.saveAssessment(1, {
    ...assessment,
    company: 'Recovered Co',
    role: 'Recovered Role',
  });
  // Clear assessment stage on listing 2 to exercise assessment backfill.
  writer.setReviewStatus('2', 'hidden');
  writer.setReviewStatus('2', 'active');

  const beforeSweep = reader.inboxState().revision;
  assert.equal(writer.startStaleSweep(1000), true);
  const claim = writer.claimStaleCheck(1000, 'tok-1', () => 'greenhouse');
  assert.equal(claim?.id, 1);
  assert.equal(
    writer.completeStaleCheck(claim, { kind: 'missing' }, 2000),
    true,
  );
  const afterStale = reader.inboxState().revision;
  assert.ok(afterStale > beforeSweep);
  assert.equal(getReviewListing(reader, 1).reviewStatus, 'stale');
  assert.deepEqual(reader.changedListingIds(beforeSweep), [1]);

  // Exercise historical backfill and identity backfill revision tracking.
  const legacy = new DatabaseSync(path, { timeout: 5000 });
  t.after(() => legacy.close());
  legacy.exec("DELETE FROM job_stages WHERE job_id=2 AND stage='assessment'");
  const beforeBackfill = reader.inboxState().revision;
  assert.deepEqual(writer.queueAssessmentBackfill(5, 2), [2]);
  const afterBackfill = reader.inboxState().revision;
  assert.ok(afterBackfill > beforeBackfill);
  assert.deepEqual(reader.changedListingIds(beforeBackfill), [2]);

  legacy.exec("DELETE FROM job_stages WHERE job_id=2 AND stage='assessment'");
  const beforeActivate = reader.inboxState().revision;
  assert.equal(writer.activateAssessment(2), true);
  assert.ok(reader.inboxState().revision > beforeActivate);

  legacy.exec("UPDATE jobs SET company='', title='' WHERE id=1");
  const beforeIdentity = reader.inboxState().revision;
  assert.equal(writer.backfillIdentity(true).listings, 1);
  assert.equal(reader.inboxState().revision, beforeIdentity);
  assert.equal(writer.backfillIdentity(false).listings, 1);
  assert.ok(reader.inboxState().revision > beforeIdentity);
  assert.equal(getReviewListing(reader, 1).company, 'Recovered Co');
});

test('rolled-back writes never advance revisions or expose partial changes', (t) => {
  const { writer, reader } = pair(t);
  writer.saveResults([result(1)]);
  const before = reader.inboxState();
  const listingBefore = getReviewListing(reader, 1);

  assert.throws(
    () =>
      writer.saveResults([
        result(2),
        { ...result(3), source: 'invalid-source' },
      ]),
    /CHECK constraint failed/,
  );
  assert.deepEqual(reader.inboxState(), before);
  assert.equal(reader.getJob(2), undefined);

  assert.throws(() => writer.saveListingText(1, '   '), /Invalid listing text/);
  assert.deepEqual(reader.inboxState(), before);
  assert.deepEqual(getReviewListing(reader, 1), listingBefore);

  assert.throws(() => writer.resetStage(1, 'crawl'), /Stage is not failed/);
  assert.deepEqual(reader.inboxState(), before);
});

test('notification and heartbeat revisions advance independently and track cursor boundaries', (t) => {
  const { writer, reader } = pair(t);
  const initial = reader.inboxState();

  const firstId = writer.addNotification({
    kind: 'search_failed',
    source: 'google',
    target: 'ashby',
    partial: false,
    createdAt: '2026-11-12T12:00:00.000Z',
  });
  const afterAdd = reader.inboxState();
  assert.ok(afterAdd.revision > initial.revision);
  assert.equal(afterAdd.notificationsRevision, afterAdd.revision);

  writer.markNotificationsRead(firstId);
  const afterRead = reader.inboxState();
  assert.ok(afterRead.notificationsRevision > afterAdd.notificationsRevision);

  // Marking an already-read boundary does not advance notificationsRevision.
  writer.markNotificationsRead(firstId);
  assert.deepEqual(reader.inboxState(), afterRead);

  writer.clearNotifications(firstId);
  const afterClear = reader.inboxState();
  assert.ok(afterClear.notificationsRevision > afterRead.notificationsRevision);

  writer.recordHeartbeat('workers', 5000, true, true);
  const afterHeartbeat = reader.inboxState();
  assert.equal(afterHeartbeat.revision, afterClear.revision);
  assert.ok(afterHeartbeat.heartbeatsRevision > afterClear.heartbeatsRevision);
});

test('filtered snapshots and status counts match cursor state across bulk updates', (t) => {
  const { writer, reader } = pair(t);
  writer.saveResults([1, 2, 3, 4].map(result));
  writer.setReviewStatus('3', 'hidden');
  writer.setReviewStatus('4', 'stale');

  const snapshot = filteredInbox(reader, new URLSearchParams('status=active'));
  assert.equal(snapshot.cursor.revision, reader.inboxState().revision);
  assert.equal(snapshot.total, 2);
  assert.deepEqual(
    snapshot.listings.map((item) => item.id),
    [2, 1],
  );
  assert.deepEqual(reader.statusCounts(), {
    active: 2,
    applied: 0,
    hidden: 1,
    rejected: 0,
    stale: 1,
  });
});
