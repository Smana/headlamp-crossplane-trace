import { describe, expect, it } from 'vitest';
import type { StatusResult } from '../trace/status';
import { CAUSE_PARAM, NO_MESSAGE_CAUSE, failureMessage, groupTopCauses, matchesCause, parseCauseParam, toggleCauseParam, withCauseParam, type TopCauseRow } from './top-causes';

/** A row with the status given, as the data layer evaluates a composite. */
function row(status: StatusResult): TopCauseRow {
  return { status };
}

const PULL = 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found';
const OTHER_PULL = 'Failed to pull image "ghcr.io/other/web:v1.0.0": not found';
const DIAL = 'dial tcp 10.0.0.1:8080: connection refused';
const OTHER_DIAL = 'dial tcp 192.168.1.10:53: connection refused';

/** Seven failing composites: five that could not pull an image and two that could not connect, each pair with a different quoted name, address or number. */
function sevenFailing(): TopCauseRow[] {
  return [
    row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: PULL }),
    row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: OTHER_PULL }),
    row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: PULL.replace('v9.9.9', 'v2') }),
    row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: PULL.replace('demo-app', 'api') }),
    row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: `  ${PULL}  ` }),
    row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: DIAL }),
    row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: OTHER_DIAL }),
  ];
}

/** Rows of every other status, which the panel leaves out. */
function notFailing(): TopCauseRow[] {
  return [
    row({ status: 'Ready', stale: false }),
    row({ status: 'Ready', stale: true }),
    row({ status: 'Progressing', stale: false, reason: 'Creating', message: 'Unnamed resource with kind ./v1.Deployment is waiting.' }),
    row({ status: 'Stuck', stale: false, reason: 'Creating', message: PULL }),
    row({ status: 'Unknown', stale: false, message: PULL }),
    row({ status: 'Paused', stale: false, reason: 'ReconcilePaused', message: 'Reconciliation is paused.' }),
    row({ status: 'Deleting', stale: false, reason: 'Deleting', message: 'is being deleted.' }),
    row({ status: 'Missing', stale: false, reason: 'NotFound', message: 'was not found in the cluster.' }),
    row({ status: 'Forbidden', stale: false, reason: 'Forbidden', message: 'could not be read.' }),
  ];
}

describe('groupTopCauses', () => {
  it('groups seven failing composites with two distinct normalised messages into two groups, with exact counts, the largest first', () => {
    expect(groupTopCauses(sevenFailing())).toEqual([
      { key: 'Failed to pull image <name>: not found', label: 'Failed to pull image <name>: not found', count: 5 },
      { key: 'dial tcp <ip>: connection refused', label: 'dial tcp <ip>: connection refused', count: 2 },
    ]);
  });

  it('leaves out every composite that is not failing, whatever its message', () => {
    expect(groupTopCauses(notFailing())).toEqual([]);
    expect(groupTopCauses([...sevenFailing(), ...notFailing()])).toEqual(groupTopCauses(sevenFailing()));
  });

  it('breaks a tie by key in code point order, so the order never depends on the input', () => {
    const pull = sevenFailing()[0];
    const dial = sevenFailing()[5];
    const forward = groupTopCauses([pull, dial]);
    expect(forward.map((cause) => cause.key)).toEqual(['Failed to pull image <name>: not found', 'dial tcp <ip>: connection refused']);
    expect(groupTopCauses([dial, pull])).toEqual(forward);
  });

  it('groups by the reason when the failing condition has no message, and under one name when it has neither', () => {
    const groups = groupTopCauses([
      row({ status: 'Failing', stale: false, reason: 'ReconcileError' }),
      row({ status: 'Failing', stale: false, reason: 'ReconcileError' }),
      row({ status: 'Failing', stale: false }),
    ]);
    expect(groups).toEqual([
      { key: 'ReconcileError', label: 'ReconcileError', count: 2 },
      { key: NO_MESSAGE_CAUSE, label: NO_MESSAGE_CAUSE, count: 1 },
    ]);
    expect(failureMessage(row({ status: 'Failing', stale: false, reason: 'ReconcileError', message: DIAL }))).toBe(DIAL);
  });

  it('cuts a long message to the normaliser\'s cap, so the key of a group stays short', () => {
    const groups = groupTopCauses([row({ status: 'Failing', stale: false, message: 'x'.repeat(300) })]);
    expect(groups[0].key).toHaveLength(120);
  });

  it('does not mutate its input', () => {
    const rows = [...sevenFailing(), ...notFailing()];
    const before = JSON.stringify(rows);
    groupTopCauses(rows);
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe('matchesCause', () => {
  it('matches every row without a cause, and only the failing rows of the cause otherwise', () => {
    const [pull, , , , , dial] = sevenFailing();
    const ready = notFailing()[0];
    expect(matchesCause(ready, '')).toBe(true);
    expect(matchesCause(pull, 'Failed to pull image <name>: not found')).toBe(true);
    expect(matchesCause(dial, 'Failed to pull image <name>: not found')).toBe(false);
    expect(matchesCause(dial, 'dial tcp <ip>: connection refused')).toBe(true);
    // A stuck composite that says the same thing is not failing, so it is not in the group.
    expect(matchesCause(notFailing()[3], 'Failed to pull image <name>: not found')).toBe(false);
  });
});

describe('the cause query parameter', () => {
  it('reads the cause of a query, and empty when there is none', () => {
    expect(parseCauseParam('')).toBe('');
    expect(parseCauseParam('?status=Failing')).toBe('');
    expect(parseCauseParam('?status=Failing&cause=dial+tcp+%3Cip%3E%3A+connection+refused')).toBe('dial tcp <ip>: connection refused');
    expect(parseCauseParam('cause=' + encodeURIComponent(PULL))).toBe(PULL);
  });

  it('sets the cause beside the other parameters, and replaces the cause that was there', () => {
    expect(withCauseParam('', 'a cause')).toBe(`?${CAUSE_PARAM}=a+cause`);
    expect(withCauseParam('?status=Failing&q=web', 'a cause')).toBe(`?status=Failing&q=web&${CAUSE_PARAM}=a+cause`);
    expect(withCauseParam('?cause=old&kind=App', 'a "quoted" cause')).toBe(`?cause=a+%22quoted%22+cause&kind=App`);
  });

  it('removes the cause, and nothing else, when the cause is empty', () => {
    expect(withCauseParam('?cause=a+cause&kind=App', '')).toBe('?kind=App');
    expect(withCauseParam('?cause=a+cause', '')).toBe('');
    expect(withCauseParam('', '')).toBe('');
  });

  it('round-trips through the query', () => {
    const cause = 'Failed to pull image <name>: not found';
    expect(parseCauseParam(withCauseParam('?status=Failing', cause))).toBe(cause);
  });

  it('selects a cause that is not selected, and clears one that is', () => {
    expect(toggleCauseParam('', 'a')).toBe('?cause=a');
    expect(toggleCauseParam('?cause=a', 'b')).toBe('?cause=b');
    expect(toggleCauseParam('?cause=a&kind=App', 'a')).toBe('?kind=App');
    expect(toggleCauseParam('?cause=', '')).toBe('');
  });
});
