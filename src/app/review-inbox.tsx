'use client';

import * as Popover from '@radix-ui/react-popover';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { Assessment } from '../core/assessment.ts';
import type { ReviewStatus } from '../core/listing.ts';
import {
  type InboxFilters,
  matchesInboxFilters,
  readFilters,
  recommendations,
  validScore,
} from './inbox-filters.ts';
import { relativeDate } from './relative-date.ts';

export type { ReviewStatus } from '../core/listing.ts';
export interface ReviewListing {
  id: number;
  revision: number;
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
  total?: number;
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
  | {
      status: 'ready';
      listings: ReviewListing[];
      total?: number;
      cursor?: { epoch: string; revision: number };
    };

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
        <header className="review__header">
          <h1 className="review__title">Job Hunter</h1>
        </header>
        <div className="review__state">
          <p role="status">Loading listings…</p>
        </div>
      </main>
    );
  if (state.status === 'error')
    return (
      <main className="review">
        <header className="review__header">
          <h1 className="review__title">Job Hunter</h1>
        </header>
        <div className="review__state">
          <p role="alert">Could not load listings.</p>
          <button type="button" className="button" onClick={onReload}>
            Try again
          </button>
        </div>
      </main>
    );
  return (
    <ReviewInbox
      listings={state.listings}
      total={state.total}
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
  explicit_gap: 'bad',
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

const statusActions: ReadonlyArray<{
  status: ReviewStatus;
  label: string;
}> = [
  { status: 'active', label: 'Restore' },
  { status: 'applied', label: 'Applied' },
  { status: 'hidden', label: 'Hide' },
  { status: 'rejected', label: 'Reject' },
  { status: 'stale', label: 'Stale' },
];

function Brief({
  title,
  children,
  kind = 'confidence',
  verdict,
}: {
  title: string;
  children: ReactNode;
  kind?: 'confidence' | 'verdict' | 'hard-stops' | 'questions';
  verdict?: Assessment['verdict'];
}) {
  const verdictClass = verdict
    ? ` report__section--verdict-${verdict.toLowerCase()}`
    : '';
  return (
    <section
      className={`report__section report__section--brief report__section--${kind}${verdictClass}`}
    >
      <h3 className="report__section-title">{title}</h3>
      {children}
    </section>
  );
}

function ReportSummaryBadge({ listing }: { listing: ReviewListing }) {
  const report = listing.assessment;
  if (!report) {
    return (
      <span className={`badge badge--${processingColors[listing.processing]}`}>
        {processingLabels[listing.processing]}
      </span>
    );
  }
  const confidence = `${report.confidence[0].toUpperCase()}${report.confidence.slice(1)}`;
  return (
    <span className={`badge badge--${report.verdict.toLowerCase()}`}>
      {`${report.verdict} · Score ${report.score} · ${confidence} confidence`}
    </span>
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
          <ReportSummaryBadge listing={listing} />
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
            <span className="report__unavailable">Source link unavailable</span>
          )}
          {statusActions
            .filter((item) => item.status !== listing.reviewStatus)
            .map((item) => (
              <button
                key={item.status}
                type="button"
                className="button"
                disabled={busy}
                onClick={() =>
                  void action(() => onStatusChange(listing.id, item.status))
                }
              >
                {item.label}
              </button>
            ))}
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
      {error && (
        <p className="report__error" role="alert">
          {error}
        </p>
      )}
      {!report ? (
        <EvaluationState listing={listing} />
      ) : (
        <section className="report__body" aria-label="Evaluation brief">
          <div className="report__section report__brief-grid">
            <div className="report__decision-stream">
              <Brief
                title={`Verdict — ${report.verdict} (${report.score}/5)`}
                kind="verdict"
                verdict={report.verdict}
              >
                <p className="report__verdict">{report.verdict_reason}</p>
              </Brief>
              {report.hard_stops.length > 0 && (
                <Brief title="Hard stops" kind="hard-stops">
                  <Points items={report.hard_stops} />
                </Brief>
              )}
              {report.decision_changing_questions.length > 0 && (
                <Brief title="Decision-changing questions" kind="questions">
                  <Points items={report.decision_changing_questions} />
                </Brief>
              )}
              {report.strengths.length > 0 && (
                <section className="report__fit-group report__fit-group--strengths">
                  <h3 className="report__section-title report__fit-title">
                    Strengths
                  </h3>
                  <Points items={report.strengths} />
                </section>
              )}
              {report.concerns.length > 0 && (
                <section className="report__fit-group report__fit-group--concerns">
                  <h3 className="report__section-title report__fit-title">
                    Concerns to weigh
                  </h3>
                  <Points items={report.concerns} />
                </section>
              )}
            </div>
            <div className="report__vitals">
              <section className="report__vital">
                <h3 className="report__section-title report__vital-title">
                  Compensation
                </h3>
                <p className="report__verdict">
                  {label(report.compensation.advertised)}
                </p>
                <p className="report__detail">
                  Compared with profile: {label(report.compensation.vs_profile)}
                </p>
              </section>
              <section className="report__vital">
                <h3 className="report__section-title report__vital-title">
                  Schedule
                </h3>
                <p className="report__verdict">
                  Manila time: {label(report.schedule_manila)}
                </p>
              </section>
              <section className="report__vital">
                <h3 className="report__section-title report__vital-title">
                  Role summary
                </h3>
                <p className="report__verdict">{report.summary}</p>
                <p className="report__detail">
                  Company: {label(report.company)} · Role: {label(report.role)}
                </p>
              </section>
            </div>
          </div>
          <details className="report__section report__disclosure" open>
            <summary className="report__section-title">
              Eligibility · {report.eligibility.length}{' '}
              {report.eligibility.length === 1 ? 'check' : 'checks'}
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

const FILTER_DEBOUNCE_MS = 300;

function filterListings(listings: ReviewListing[], filters: InboxFilters) {
  return listings.filter((item) => matchesInboxFilters(item, filters));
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

function statusForSelected(
  listings: ReviewListing[],
  selected: number | null,
): ReviewStatus {
  return (
    listings.find((item) => item.id === selected)?.reviewStatus ?? 'active'
  );
}

function initialRetainedId(
  listings: ReviewListing[],
  selected: number | null,
  status: ReviewStatus,
): number | null {
  if (selected === null) return null;
  const item = listings.find((entry) => entry.id === selected);
  return item && item.reviewStatus !== status ? selected : null;
}

function resolveCurrentListing(
  listings: ReviewListing[],
  filtered: ReviewListing[],
  filters: InboxFilters,
  selected: number | null,
  retainedId: number | null,
): ReviewListing | undefined {
  const inFiltered = filtered.find((item) => item.id === selected);
  if (inFiltered) return inFiltered;
  if (retainedId !== null && retainedId === selected) {
    const retained = listings.find(
      (item) =>
        item.id === retainedId &&
        matchesInboxFilters(item, {
          ...filters,
          status: item.reviewStatus,
        }),
    );
    if (retained) return retained;
  }
  return filtered[0];
}

function emptyInboxMessage(
  status: ReviewStatus,
  query: string,
  verdicts: Assessment['verdict'][],
  minScore: string,
): string {
  const hasCriteriaFilters =
    Boolean(query.trim()) || verdicts.length > 0 || validScore(minScore);
  if (hasCriteriaFilters) return 'No listings match your search.';
  return status === 'active'
    ? 'No active listings yet.'
    : 'No listings in this view.';
}

export function ReviewInbox({
  listings,
  total,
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
  const [localSelected, setLocalSelected] = useState<number | null>(null);
  const selected = selectedId === undefined ? localSelected : selectedId;
  const defaultStatusRef = useRef<{
    id: number | null;
    status: ReviewStatus;
  }>({
    id: selected,
    status: statusForSelected(listings, selected),
  });
  if (defaultStatusRef.current.id !== selected) {
    defaultStatusRef.current = {
      id: selected,
      status: statusForSelected(listings, selected),
    };
  }
  const defaultStatus = defaultStatusRef.current.status;
  const [searchResetKey, setSearchResetKey] = useState(0);
  const filters = readFilters(new URLSearchParams(search), defaultStatus);
  const { query, status, verdicts, minScore } = filters;
  const [retainedId, setRetainedId] = useState<number | null>(() =>
    initialRetainedId(listings, selected, status),
  );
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
    setRetainedId(null);
    onSearchChange(url.search);
    if (!onSelect) setLocalSelected(null);
  }
  const score = useDebouncedFilter(minScore, searchResetKey, (value) =>
    updateFilters({ minScore: value }),
  );
  const filtered = filterListings(listings, filters);
  const current = resolveCurrentListing(
    listings,
    filtered,
    filters,
    selected,
    retainedId,
  );
  const emptyCopy = emptyInboxMessage(status, query, verdicts, minScore);
  useEffect(() => {
    if (!onSelect) return;
    const currentId = current?.id ?? null;
    if (selected !== currentId) onSelect(currentId, 'replace');
  }, [current?.id, filtered, listings, onSelect, selected, status]);
  const hasActivePopoverFilters =
    status !== 'active' || verdicts.length > 0 || validScore(minScore);
  return (
    <main className="review">
      <a className="skip-link" href="#report-details">
        Skip to job report
      </a>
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
                  data-active={hasActivePopoverFilters ? '' : undefined}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                  >
                    <path d="M3 5h14M6 10h8M9 15h2" />
                  </svg>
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
              {(
                total ??
                listings.filter((item) => item.reviewStatus === status).length
              ).toLocaleString('en-US')}{' '}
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
                      setRetainedId(null);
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
              <li className="empty">{emptyCopy}</li>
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
                defaultStatusRef.current = { id, status };
                setRetainedId(id);
                if (selected !== id) select(id, 'replace');
                await onStatusChange(id, nextStatus);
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
