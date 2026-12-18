import { normaliseMessage } from '../diagnose/normalise';
import type { StatusResult } from '../trace/status';

/**
 * The Top causes panel's model: the failing composite resources of the list,
 * grouped by the normal form of the message that says why they fail.
 *
 * Pure: no React or Headlamp code is involved. The panel is `./TopCausesPanel`.
 */

/** What the grouping reads of a row: the status the data layer evaluated for the composite. A `CompositeResourceRow` of `../data/useCompositeResources` has it. */
export interface TopCauseRow {
  status: StatusResult;
}

/** One group of failing composite resources: those whose failure message has the same normal form. */
export interface TopCause {
  /**
   * What identifies the group: the normal form of the message, and the value
   * the `cause` query parameter of the URL carries. Two rows share a group
   * when their keys are equal.
   */
  key: string;
  /** What the panel shows for the group: its key. */
  label: string;
  /** How many failing composite resources are in the group. */
  count: number;
}

/** The group of a failing composite whose failing condition carries neither a message nor a reason. */
export const NO_MESSAGE_CAUSE = 'Failing without a message';

/**
 * The message a failing composite is grouped by.
 *
 * The status model takes the message of the condition that made the composite
 * `Failing`: its `Synced` condition when that is `False`, else its `Ready`
 * condition (a Warning event outranks both in a trace, but the list reads the
 * composite's conditions alone). A failing condition without a message is
 * grouped by its reason, and one without either by `NO_MESSAGE_CAUSE`.
 */
export function failureMessage(row: TopCauseRow): string {
  return row.status.message ?? row.status.reason ?? NO_MESSAGE_CAUSE;
}

/**
 * The failing composite resources of `rows`, grouped by `normaliseMessage` of
 * their failure message, the largest group first and ties broken by key in
 * code point order, so the order never depends on the input or on a locale.
 * Rows that are not `Failing` are left out; the input is not mutated.
 */
export function groupTopCauses(rows: readonly TopCauseRow[]): TopCause[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.status.status !== 'Failing') {
      continue;
    }
    const key = normaliseMessage(failureMessage(row));
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .map(([key, count]) => ({ key, label: key, count }))
    .sort((a, b) => b.count - a.count || compareText(a.key, b.key));
}

/** Whether `row` is in the group `cause` names, as `groupTopCauses` would group it. */
export function matchesCause(row: TopCauseRow, cause: string): boolean {
  return cause === '' || (row.status.status === 'Failing' && normaliseMessage(failureMessage(row)) === cause);
}

/** The name of the query parameter that carries the selected cause. */
export const CAUSE_PARAM = 'cause';

/** The cause a URL query selects: the value of its `cause` parameter, or empty for none. */
export function parseCauseParam(search: string): string {
  return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).get(CAUSE_PARAM) ?? '';
}

/**
 * The query of `search` with its `cause` parameter set to `cause`, or removed
 * when `cause` is empty. Every other parameter is kept as spelled. The result
 * has no leading `?` when nothing is left in it.
 */
export function withCauseParam(search: string, cause: string): string {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (cause === '') {
    params.delete(CAUSE_PARAM);
  } else {
    params.set(CAUSE_PARAM, cause);
  }
  const result = params.toString();
  return result === '' ? '' : `?${result}`;
}

/** The query of `search` after the cause `cause` was clicked: selected when it was not, and cleared when it was. */
export function toggleCauseParam(search: string, cause: string): string {
  return withCauseParam(search, parseCauseParam(search) === cause ? '' : cause);
}

/** Code point order, so the result does not depend on a locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
