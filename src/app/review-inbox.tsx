'use client';

import * as Popover from '@radix-ui/react-popover';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { Assessment } from '../core/assessment.ts';
import { REVIEW_STATUSES, type ReviewStatus } from '../core/listing.ts';
import { relativeDate } from './relative-date.ts';

export type { ReviewStatus } from '../core/listing.ts';
export interface ReviewListing {
  id: number;
  company: string;
  location: string;
  title: string;
  url: string;
  source: string;
  postedAt: string | null;
  foundAt: string | null;
  reviewStatus: ReviewStatus;
  processing:
    | 'waiting'
    | 'complete'
    | 'failed'
    | 'unavailable'
    | 'not_scheduled';
  assessment: Assessment | null;
  error: string | null;
}

interface ReviewInboxProps {
  listings: ReviewListing[];
  onStatusChange: (id: number, status: ReviewStatus) => Promise<void>;
  onRetry: (id: number) => Promise<void>;
  addControl?: ReactNode;
  alertContent?: ReactNode;
  now?: number;
  selectedId?: number | null;
  search: string;
  onSearchChange: (search: string) => void;
  onSelect?: (
    id: number | null,
    mode?: 'push' | 'replace',
    search?: string,
  ) => void;
}

export type ReviewLoadState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; listings: ReviewListing[] };

export function ReviewScreen({
  state,
  onStatusChange,
  onRetry,
  onReload,
  now,
  selectedId,
  search,
  onSearchChange,
  onSelect,
  addControl,
  alertContent,
}: {
  state: ReviewLoadState;
  onStatusChange: ReviewInboxProps['onStatusChange'];
  onRetry: ReviewInboxProps['onRetry'];
  onReload: () => void;
  now?: number;
  selectedId?: number | null;
  search: string;
  onSearchChange: (search: string) => void;
  onSelect?: (
    id: number | null,
    mode?: 'push' | 'replace',
    search?: string,
  ) => void;
  addControl?: ReactNode;
  alertContent?: ReactNode;
}) {
  if (state.status === 'loading')
    return (
      <main className="review">
        <h1>Job Hunter</h1>
        <p role="status">Loading listings…</p>
      </main>
    );
  if (state.status === 'error')
    return (
      <main className="review">
        <h1>Job Hunter</h1>
        <p role="alert">Could not load listings.</p>
        <button type="button" className="button" onClick={onReload}>
          Try again
        </button>
      </main>
    );
  return (
    <ReviewInbox
      listings={state.listings}
      onStatusChange={onStatusChange}
      onRetry={onRetry}
      addControl={addControl}
      alertContent={alertContent}
      now={now}
      selectedId={selectedId}
      search={search}
      onSearchChange={onSearchChange}
      onSelect={onSelect}
    />
  );
}

function label(value: string | null): string {
  return value ? value.replaceAll('_', ' ') : 'Not stated';
}

function identity(
  value: string,
  field: 'Company' | 'Title',
  processing: ReviewListing['processing'],
): string {
  return value.trim()
    ? value
    : `${field} ${processing === 'complete' ? 'unavailable' : 'pending'}`;
}

const processingLabels: Record<ReviewListing['processing'], string> = {
  waiting: 'Queued',
  complete: 'Evaluated',
  failed: 'Failed',
  unavailable: 'Unavailable',
  not_scheduled: 'Not evaluated',
};

const processingColors: Record<ReviewListing['processing'], string> = {
  waiting: 'neutral',
  complete: 'good',
  failed: 'bad',
  unavailable: 'bad',
  not_scheduled: 'neutral',
};

const assessmentColors = {
  pass: 'good',
  documented: 'good',
  conflicting: 'warning',
  transferable: 'warning',
  fail: 'bad',
  not_documented: 'warning',
  required: 'info',
  preferred: 'neutral',
  unspecified: 'neutral',
  not_stated: 'neutral',
  explicit_gap: 'neutral',
} as const;

function AssessmentBadge({ value }: { value: keyof typeof assessmentColors }) {
  return (
    <span className={`badge badge--${assessmentColors[value]}`}>
      {label(value)}
    </span>
  );
}

function sourceUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function Points({ items }: { items: string[] }) {
  if (!items.length) return <p className="report__muted">None recorded.</p>;
  return (
    <ul className="report__points">
      {items.map((item, index) => (
        <li className="report__point" key={`${index}-${item}`}>
          {item}
        </li>
      ))}
    </ul>
  );
}

function Brief({
  title,
  children,
  kind = 'confidence',
}: {
  title: string;
  children: ReactNode;
  kind?:
    | 'confidence'
    | 'verdict'
    | 'hard-stops'
    | 'questions'
    | 'concerns'
    | 'strengths';
}) {
  return (
    <section
      className={`report__section report__section--brief report__section--${kind}`}
    >
      <h3 className="report__section-title">{title}</h3>
      {children}
    </section>
  );
}

function EvaluationState({ listing }: { listing: ReviewListing }) {
  const message =
    listing.error ||
    {
      waiting: 'This evaluation is waiting to start.',
      not_scheduled: 'This evaluation has not been queued.',
      failed: 'The evaluation could not be completed.',
      unavailable: 'The evaluation could not be completed.',
      complete: 'The evaluation could not be completed.',
    }[listing.processing];
  const kind =
    listing.processing === 'failed' || listing.processing === 'unavailable'
      ? 'hard-stops'
      : 'confidence';
  return (
    <div className="report__body">
      <Brief title="Evaluation" kind={kind}>
        <p className="report__verdict">{message}</p>
      </Brief>
    </div>
  );
}

function Report({
  listing,
  onStatusChange,
  onRetry,
  now,
}: {
  listing: ReviewListing;
  onStatusChange: ReviewInboxProps['onStatusChange'];
  onRetry: ReviewInboxProps['onRetry'];
  now: number;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const report = listing.assessment;
  const url = sourceUrl(listing.url);
  async function action(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch {
      setError('Action failed. Please try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header className="report__header">
        <div className="report__identity">
          <p className="report__eyebrow">
            {identity(listing.company, 'Company', listing.processing)} ·{' '}
            {listing.location?.trim() || 'Location unknown'}
          </p>
          <h2 id="report-heading" tabIndex={-1} className="report__title">
            {identity(listing.title, 'Title', listing.processing)}
          </h2>
        </div>
        <div className="report__dates">
          <span>Source: {label(listing.source)}</span>
          <span>Posted: {relativeDate(listing.postedAt, now)}</span>
          <span>Found: {relativeDate(listing.foundAt, now)}</span>
        </div>
        <div className="report__labels">
          <span
            className={`badge badge--${processingColors[listing.processing]}`}
          >
            {processingLabels[listing.processing]}
          </span>
          {report && (
            <>
              <span className={`badge badge--${report.verdict.toLowerCase()}`}>
                Recommendation: {report.verdict}
              </span>
              <span className="badge">Evaluation score: {report.score}</span>
              <span className="badge badge--evidence">
                Confidence: {report.confidence}
              </span>
            </>
          )}
        </div>
      </header>
      <div className="report__toolbar">
        <div className="report__actions">
          {url ? (
            <a
              className="button button--primary"
              href={url}
              target="_blank"
              rel="noopener noreferrer"
            >
              View
            </a>
          ) : (
            <span>Source link unavailable</span>
          )}
          {listing.reviewStatus === 'active' ? (
            <>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() =>
                  void action(() => onStatusChange(listing.id, 'applied'))
                }
              >
                Applied
              </button>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() =>
                  void action(() => onStatusChange(listing.id, 'hidden'))
                }
              >
                Hide
              </button>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() =>
                  void action(() => onStatusChange(listing.id, 'rejected'))
                }
              >
                Reject
              </button>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() =>
                  void action(() => onStatusChange(listing.id, 'stale'))
                }
              >
                Stale
              </button>
            </>
          ) : (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() =>
                void action(() => onStatusChange(listing.id, 'active'))
              }
            >
              Restore
            </button>
          )}
          {listing.reviewStatus === 'active' &&
            listing.processing === 'failed' && (
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => void action(() => onRetry(listing.id))}
              >
                Retry
              </button>
            )}
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {!report ? (
        <EvaluationState listing={listing} />
      ) : (
        <section className="report__body" aria-label="Evaluation brief">
          <Brief title="Verdict" kind="verdict">
            <p className="report__verdict">{report.verdict_reason}</p>
          </Brief>
          <Brief title="Hard stops" kind="hard-stops">
            <Points items={report.hard_stops} />
          </Brief>
          <Brief title="Decision-changing questions" kind="questions">
            <Points items={report.decision_changing_questions} />
          </Brief>
          <div className="report__comparison">
            <Brief title="Concerns to weigh" kind="concerns">
              <Points items={report.concerns} />
            </Brief>
            <Brief title="Strengths" kind="strengths">
              <Points items={report.strengths} />
            </Brief>
          </div>
          <Brief title="Role summary">
            <div>
              <p className="report__verdict">{report.summary}</p>
              <p className="report__detail">
                Company: {label(report.company)} · Role: {label(report.role)}
              </p>
            </div>
          </Brief>
          <Brief title="Compensation">
            <div>
              <p className="report__verdict">
                {label(report.compensation.advertised)}
              </p>
              <p className="report__detail">
                Compared with profile: {label(report.compensation.vs_profile)}
              </p>
            </div>
          </Brief>
          <Brief title="Schedule">
            <p className="report__verdict">
              Manila time: {label(report.schedule_manila)}
            </p>
          </Brief>
          <details className="report__section report__disclosure" open>
            <summary className="report__section-title">
              Eligibility · {report.eligibility.length} checks
            </summary>
            <div className="report__table-scroll">
              <table className="report__table">
                <thead>
                  <tr>
                    {[
                      'Check',
                      'Result',
                      'Job description',
                      'Candidate fact',
                    ].map((name) => (
                      <th key={name} scope="col">
                        {name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.eligibility.map((item, index) => (
                    <tr key={index}>
                      <th scope="row">{item.item}</th>
                      <td>
                        <AssessmentBadge value={item.result} />
                      </td>
                      <td>{label(item.jd_quote)}</td>
                      <td>{label(item.candidate_fact)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <details className="report__section report__disclosure" open>
            <summary className="report__section-title">
              Requirements · {report.requirements.length}
            </summary>
            <div className="report__table-scroll">
              <table className="report__table">
                <thead>
                  <tr>
                    {[
                      'Requirement',
                      'Priority',
                      'Status',
                      'Job description',
                      'Candidate evidence',
                    ].map((name) => (
                      <th key={name} scope="col">
                        {name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.requirements.map((item, index) => (
                    <tr key={index}>
                      <th scope="row">{item.requirement}</th>
                      <td>
                        <AssessmentBadge value={item.priority} />
                      </td>
                      <td>
                        <AssessmentBadge value={item.status} />
                      </td>
                      <td>{label(item.jd_quote)}</td>
                      <td>{label(item.candidate_evidence)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>
      )}
    </>
  );
}

interface InboxFilters {
  query: string;
  status: ReviewStatus;
  verdicts: Assessment['verdict'][];
  minScore: string;
}

const recommendations = ['Apply', 'Maybe', 'Skip'] as const;
const FILTER_DEBOUNCE_MS = 300;
const validScore = (value: string) =>
  /^(?:[0-4](?:\.\d)?|5(?:\.0)?)$/.test(value) && Number(value) > 0;

function readFilters(
  params: URLSearchParams,
  defaultStatus: ReviewStatus,
): InboxFilters {
  const status = params.get('status');
  const score = params.get('minScore') ?? '';
  return {
    query: params.get('q') ?? '',
    status: REVIEW_STATUSES.find((value) => value === status) ?? defaultStatus,
    verdicts: recommendations.filter((value) =>
      params.getAll('recommendation').includes(value),
    ),
    minScore: validScore(score) ? score : '',
  };
}

function filterListings(
  listings: ReviewListing[],
  { query, status, verdicts, minScore }: InboxFilters,
) {
  const term = query.trim().toLocaleLowerCase();
  return listings.filter(
    (item) =>
      item.reviewStatus === status &&
      (!verdicts.length ||
        (item.assessment && verdicts.includes(item.assessment.verdict))) &&
      (!validScore(minScore) ||
        (item.assessment && item.assessment.score >= Number(minScore))) &&
      [
        item.company,
        item.title,
        item.processing,
        item.assessment?.verdict ?? '',
      ].some((value) => value.toLocaleLowerCase().includes(term)),
  );
}

function useDebouncedFilter(
  applied: string,
  resetKey: number,
  onApply: (value: string) => void,
) {
  const [value, setValue] = useState(applied);
  const timer = useRef<number | null>(null);
  const committed = useRef<string | null>(null);
  const lastResetKey = useRef(resetKey);
  const latestApplied = useRef(applied);
  latestApplied.current = applied;
  const latestOnApply = useRef(onApply);
  latestOnApply.current = onApply;
  useEffect(() => {
    if (lastResetKey.current === resetKey && committed.current === applied) {
      committed.current = null;
      return;
    }
    lastResetKey.current = resetKey;
    committed.current = null;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setValue(applied);
  }, [applied, resetKey]);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  function change(next: string) {
    setValue(next);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (next === latestApplied.current) return;
      committed.current = next;
      latestOnApply.current(next);
    }, FILTER_DEBOUNCE_MS);
  }
  return { value, change };
}

function SearchInput({
  query,
  resetKey,
  onSearch,
}: {
  query: string;
  resetKey: number;
  onSearch: (query: string) => void;
}) {
  const { value, change } = useDebouncedFilter(query, resetKey, onSearch);
  return (
    <input
      className="inbox__search"
      id="search"
      type="search"
      placeholder="Company, role or verdict"
      value={value}
      onChange={(event) => change(event.target.value)}
    />
  );
}

export function ReviewInbox({
  listings,
  onStatusChange,
  onRetry,
  now,
  selectedId,
  search,
  onSearchChange,
  onSelect,
  addControl,
  alertContent,
}: ReviewInboxProps) {
  const defaultStatus =
    listings.find((item) => item.id === selectedId)?.reviewStatus ?? 'active';
  const [searchResetKey, setSearchResetKey] = useState(0);
  const filters = readFilters(new URLSearchParams(search), defaultStatus);
  const { query, status, verdicts, minScore } = filters;
  const [localSelected, setLocalSelected] = useState<number | null>(null);
  const selected = selectedId === undefined ? localSelected : selectedId;
  const currentTime = now ?? Date.now();
  function select(id: number | null, mode: 'push' | 'replace' = 'push') {
    if (onSelect) onSelect(id, mode);
    else setLocalSelected(id);
  }
  useEffect(() => {
    function resetSearch() {
      setSearchResetKey((key) => key + 1);
    }
    window.addEventListener('popstate', resetSearch);
    return () => window.removeEventListener('popstate', resetSearch);
  }, []);
  function updateFilters(changes: Partial<InboxFilters>) {
    const url = new URL(window.location.href);
    const next = {
      ...readFilters(url.searchParams, defaultStatus),
      ...changes,
    };
    for (const key of ['q', 'status', 'recommendation', 'minScore'])
      url.searchParams.delete(key);
    if (next.query) url.searchParams.set('q', next.query);
    url.searchParams.set('status', next.status);
    for (const verdict of next.verdicts)
      url.searchParams.append('recommendation', verdict);
    if (validScore(next.minScore))
      url.searchParams.set('minScore', next.minScore);
    onSearchChange(url.search);
    if (!onSelect) setLocalSelected(null);
  }
  const score = useDebouncedFilter(minScore, searchResetKey, (value) =>
    updateFilters({ minScore: value }),
  );
  const filtered = filterListings(listings, filters);
  const current = filtered.find((item) => item.id === selected) ?? filtered[0];
  useEffect(() => {
    if (!onSelect) return;
    const currentId = current?.id ?? null;
    if (selected !== currentId) onSelect(currentId, 'replace');
  }, [current?.id, filtered, listings, onSelect, selected, status]);
  return (
    <main className="review">
      <header className="review__header">
        <h1 className="review__title">Job Hunter</h1>
        {addControl}
      </header>
      {alertContent}
      <div className="review__columns">
        <aside className="inbox" aria-label="Evaluations">
          <div className="inbox__header">
            <label className="inbox__label" htmlFor="search">
              Find an evaluation
            </label>
            <div className="search-box">
              <SearchInput
                query={query}
                resetKey={searchResetKey}
                onSearch={(value) => updateFilters({ query: value })}
              />
              <Popover.Root>
                <Popover.Trigger
                  className="filters__toggle"
                  aria-label="Filters"
                  title="Filters"
                >
                  ☰
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    className="filters__panel"
                    align="end"
                    sideOffset={8}
                    aria-labelledby="filters-heading"
                  >
                    <div id="filters-heading" className="filters__heading">
                      Filter listings
                    </div>
                    <label className="filters__field">
                      Review status{' '}
                      <select
                        className="filters__select"
                        aria-label="Review status"
                        value={status}
                        onChange={(event) => {
                          const value = event.target.value;
                          if (
                            value === 'active' ||
                            value === 'applied' ||
                            value === 'hidden' ||
                            value === 'rejected' ||
                            value === 'stale'
                          ) {
                            updateFilters({ status: value });
                          }
                        }}
                      >
                        <option value="active">Active</option>
                        <option value="applied">Applied</option>
                        <option value="hidden">Hidden</option>
                        <option value="rejected">Rejected</option>
                        <option value="stale">Stale</option>
                      </select>
                    </label>
                    <label className="filters__field">
                      Recommendation
                      <select
                        className="filters__select filters__multiple"
                        multiple
                        size={1}
                        value={verdicts}
                        aria-describedby="recommendation-help"
                        onChange={(event) => {
                          const selected = Array.from(
                            event.target.selectedOptions,
                            (option) => option.value,
                          );
                          updateFilters({
                            verdicts: recommendations.filter((verdict) =>
                              selected.includes(verdict),
                            ),
                          });
                        }}
                      >
                        {recommendations.map((verdict) => (
                          <option key={verdict} value={verdict}>
                            {verdict}
                          </option>
                        ))}
                      </select>
                      <span id="recommendation-help" className="filters__note">
                        None selected means all.
                      </span>
                    </label>
                    <label className="filters__field">
                      Minimum score: {score.value || 'No minimum'}
                      <input
                        className="filters__slider"
                        aria-label="Minimum score"
                        aria-valuetext={score.value || 'No minimum'}
                        type="range"
                        min="0"
                        max="5"
                        step="0.1"
                        value={score.value || '0'}
                        onChange={(event) =>
                          score.change(
                            event.target.value === '0'
                              ? ''
                              : event.target.value,
                          )
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="button"
                      onClick={() => {
                        setSearchResetKey((key) => key + 1);
                        updateFilters({
                          query: '',
                          status: 'active',
                          verdicts: [],
                          minScore: '',
                        });
                      }}
                    >
                      Clear filters
                    </button>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </div>
            <p className="inbox__notice" role="status">
              {filtered.length.toLocaleString('en-US')} of{' '}
              {listings
                .filter((item) => item.reviewStatus === status)
                .length.toLocaleString('en-US')}{' '}
              listings
            </p>
          </div>
          <ul className="inbox__list" aria-label="Job evaluations">
            {filtered.length ? (
              filtered.map((item) => (
                <li className="inbox__item" key={item.id}>
                  <a
                    className="report-row"
                    href={`/${item.id}${search}`}
                    aria-current={item.id === current?.id ? 'page' : undefined}
                    aria-controls="report-details"
                    onClick={(event) => {
                      if (
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      )
                        return;
                      event.preventDefault();
                      select(item.id);
                    }}
                  >
                    <span className="report-row__company">
                      {identity(item.company, 'Company', item.processing)} ·{' '}
                      {item.location?.trim() || 'Location unknown'}
                    </span>
                    <span className="report-row__role">
                      {identity(item.title, 'Title', item.processing)}
                    </span>
                    <span className="report-row__dates">
                      Posted: {relativeDate(item.postedAt, currentTime)} ·
                      Found: {relativeDate(item.foundAt, currentTime)}
                    </span>
                    <span className="report-row__badges">
                      <span
                        className={`badge badge--${processingColors[item.processing]}`}
                      >
                        {processingLabels[item.processing]}
                      </span>
                      {item.assessment && (
                        <>
                          <span
                            className={`badge badge--${item.assessment.verdict.toLowerCase()}`}
                          >
                            Recommendation: {item.assessment.verdict}
                          </span>
                          <span className="badge">
                            Score: {item.assessment.score}
                          </span>
                        </>
                      )}
                    </span>
                  </a>
                </li>
              ))
            ) : (
              <li className="empty">No listings match your search.</li>
            )}
          </ul>
        </aside>
        <section
          className="report"
          id="report-details"
          aria-label="Selected evaluation"
        >
          {current ? (
            <Report
              key={current.id}
              listing={current}
              onStatusChange={async (id, nextStatus) => {
                await onStatusChange(id, nextStatus);
                if (selected !== null) select(null, 'replace');
              }}
              onRetry={onRetry}
              now={currentTime}
            />
          ) : (
            <p className="empty">No listing selected.</p>
          )}
        </section>
      </div>
    </main>
  );
}
