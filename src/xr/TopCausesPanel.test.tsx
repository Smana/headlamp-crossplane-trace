import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { MemoryRouter, useHistory, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReactElement } from 'react';
import { createObjectCache } from '../data/cache';
import { rowOf, type CompositeResourceRow } from '../data/useCompositeResources';
import type { K8sCondition, K8sObject } from '../trace/types';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import { TopCausesPanel } from './TopCausesPanel';
import { matchesCause, parseCauseParam } from './top-causes';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const CREATED = '2026-12-14T12:00:00Z';

const PULL_CAUSE = 'Failed to pull image <name>: not found';
const DIAL_CAUSE = 'dial tcp <ip>: connection refused';

/** How the URL spells the value of `cause`: as `URLSearchParams` writes it, with a space as `+`. */
function causeParam(cause: string): string {
  return new URLSearchParams({ cause }).toString().slice('cause='.length);
}

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

/** A composite with the conditions given, evaluated by the data layer as the list reads it. */
function row(name: string, conditions: K8sCondition[]): CompositeResourceRow {
  const object: K8sObject = {
    apiVersion: 'app.example.org/v1',
    kind: 'App',
    metadata: { name, namespace: 'demo', creationTimestamp: CREATED },
    status: { conditions },
  };
  return rowOf(object, NOW, createObjectCache());
}

const SYNCED: K8sCondition = { type: 'Synced', status: 'True', reason: 'ReconcileSuccess', lastTransitionTime: CREATED };

/** A composite whose `Synced` condition is `False` with `message`. */
function notSynced(name: string, message: string): CompositeResourceRow {
  return row(name, [
    { type: 'Synced', status: 'False', reason: 'ReconcileError', message, lastTransitionTime: CREATED },
    { type: 'Ready', status: 'False', reason: 'Creating', lastTransitionTime: CREATED },
  ]);
}

/** A composite whose `Synced` condition is `True` and whose `Ready` condition is `False` with `message`. */
function notReady(name: string, message: string): CompositeResourceRow {
  return row(name, [
    SYNCED,
    { type: 'Ready', status: 'False', reason: 'TileHealthCheckFailed', message, lastTransitionTime: CREATED },
  ]);
}

/** Nine composites: seven failing over two causes (five by `Synced`, two by `Ready`), one still creating and one Ready. */
function nineRows(): CompositeResourceRow[] {
  return [
    notSynced('web-1', 'Failed to pull image "ghcr.io/example/web-1:v9.9.9": not found'),
    notSynced('web-2', 'Failed to pull image "ghcr.io/example/web-2:v1.0.0": not found'),
    notSynced('api-1', 'Failed to pull image "ghcr.io/example/api:v2.3.4": not found'),
    notSynced('api-2', 'Failed to pull image "ghcr.io/example/api:v2.3.5": not found'),
    notSynced('worker', 'Failed to pull image "registry.local/worker:2026": not found'),
    notReady('db-1', 'dial tcp 10.0.0.1:8080: connection refused'),
    notReady('db-2', 'dial tcp 192.168.1.10:53: connection refused'),
    row('creating', [SYNCED, { type: 'Ready', status: 'False', reason: 'Creating', lastTransitionTime: CREATED }]),
    row('healthy', [SYNCED, { type: 'Ready', status: 'True', reason: 'Available', lastTransitionTime: CREATED }]),
  ];
}

/** The list the panel filters: the rows the URL's `cause` selects, by `matchesCause`, as the composite resources list will apply it. */
function ShownRows({ rows }: { rows: readonly CompositeResourceRow[] }) {
  const location = useLocation();
  const cause = parseCauseParam(location.search);
  return (
    <ul aria-label="Shown composite resources">
      {rows.filter((candidate) => matchesCause(candidate, cause)).map((candidate) => (
        <li key={candidate.id}>{candidate.name}</li>
      ))}
    </ul>
  );
}

/** Renders `ui` at `path` of a memory router, under Headlamp's `scheme` theme, and hands back the router's history. */
function renderAt(ui: ReactElement, path: string, scheme: ColorScheme = 'light') {
  const holder: { history?: ReturnType<typeof useHistory> } = {};
  function HistoryProbe() {
    holder.history = useHistory();
    return null;
  }
  const rendered = renderWithTheme(
    <MemoryRouter initialEntries={[path]}>
      <HistoryProbe />
      <ThemeProvider theme={headlampTheme(scheme)}>{ui}</ThemeProvider>
    </MemoryRouter>,
    scheme
  );
  if (!holder.history) {
    throw new Error('The router handed no history.');
  }
  const history = holder.history;
  return { ...rendered, history, location: () => `${history.location.pathname}${history.location.search}` };
}

/** The panel, and the names of the composite resources the filtered list shows. */
function panel() {
  return screen.getByRole('region', { name: 'Top causes' });
}

/** The cause toggles of the panel, in order; the Clear button is not one of them. */
function causeButtons(): HTMLElement[] {
  return within(panel().querySelector('ul') as HTMLElement).getAllByRole('button');
}

function shownNames(): string[] {
  return within(screen.getByRole('list', { name: 'Shown composite resources' }))
    .getAllByRole('listitem')
    .map((item) => item.textContent);
}

afterEach(cleanup);

describe('TopCausesPanel', () => {
  it.each(['light', 'dark'] as const)('groups seven failing composites with two distinct normalised messages into two groups with exact counts, under the %s theme', (scheme) => {
    renderAt(<TopCausesPanel rows={nineRows()} />, '/crossplane', scheme);

    expect(screen.getByRole('heading', { level: 3, name: 'Top causes' }).tagName).toBe('H3');
    const subtitle = panel().querySelector('p');
    expect(subtitle?.textContent).toBe('7 are failing, by the message of the Synced or Ready condition that says why');
    expect(subtitle?.querySelectorAll('code')).toHaveLength(2);
    // Largest group first; the quoted names, addresses and ports are gone from the labels, which is what makes them one cause.
    expect(causeButtons().map((button) => button.textContent)).toEqual([`5 ${PULL_CAUSE}`, `2 ${DIAL_CAUSE}`]);
    // Nothing is pressed, and there is nothing to clear, before a cause is chosen.
    expect(causeButtons().map((button) => button.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
    expect(screen.queryByRole('button', { name: 'Clear cause filter' })).toBeNull();
    expect(within(panel().querySelector('ul') as HTMLElement).getAllByRole('listitem')).toHaveLength(2);
  });

  it.each(['light', 'dark'] as const)('selects a cause on click, writes it to the URL and filters the list; a second click clears it, under the %s theme', (scheme) => {
    const rows = nineRows();
    const { location } = renderAt(
      <>
        <TopCausesPanel rows={rows} />
        <ShownRows rows={rows} />
      </>,
      '/crossplane',
      scheme
    );

    expect(shownNames()).toEqual(['web-1', 'web-2', 'api-1', 'api-2', 'worker', 'db-1', 'db-2', 'creating', 'healthy']);

    fireEvent.click(within(panel()).getByRole('button', { name: `5 ${PULL_CAUSE}` }));
    expect(location()).toBe(`/crossplane?cause=${causeParam(PULL_CAUSE)}`);
    expect(causeButtons().map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(shownNames()).toEqual(['web-1', 'web-2', 'api-1', 'api-2', 'worker']);

    // The other cause replaces the first instead of adding to it: one cause is selected at a time.
    fireEvent.click(within(panel()).getByRole('button', { name: `2 ${DIAL_CAUSE}` }));
    expect(location()).toBe(`/crossplane?cause=${causeParam(DIAL_CAUSE)}`);
    expect(shownNames()).toEqual(['db-1', 'db-2']);

    // Clicking the selected cause again clears it, and the list shows everything again.
    fireEvent.click(within(panel()).getByRole('button', { name: `2 ${DIAL_CAUSE}` }));
    expect(location()).toBe('/crossplane');
    expect(shownNames()).toHaveLength(9);
    expect(screen.queryByRole('button', { name: 'Clear cause filter' })).toBeNull();
  });

  it('keeps the other parameters of the URL, offers Clear, and follows Back and Forward', () => {
    const rows = nineRows();
    const { location, history } = renderAt(
      <>
        <TopCausesPanel rows={rows} />
        <ShownRows rows={rows} />
      </>,
      '/crossplane?status=Failing&q=web'
    );

    fireEvent.click(within(panel()).getByRole('button', { name: `5 ${PULL_CAUSE}` }));
    expect(location()).toBe(`/crossplane?status=Failing&q=web&cause=${causeParam(PULL_CAUSE)}`);

    fireEvent.click(screen.getByRole('button', { name: 'Clear cause filter' }));
    expect(location()).toBe('/crossplane?status=Failing&q=web');
    expect(screen.queryByRole('button', { name: 'Clear cause filter' })).toBeNull();

    act(() => history.goBack());
    expect(location()).toBe(`/crossplane?status=Failing&q=web&cause=${causeParam(PULL_CAUSE)}`);
    expect(within(panel()).getByRole('button', { name: `5 ${PULL_CAUSE}` }).getAttribute('aria-pressed')).toBe('true');
    act(() => history.goForward());
    expect(location()).toBe('/crossplane?status=Failing&q=web');
  });

  it('reads a cause the URL already carries', () => {
    const rows = nineRows();
    renderAt(
      <>
        <TopCausesPanel rows={rows} />
        <ShownRows rows={rows} />
      </>,
      `/crossplane?cause=${causeParam(DIAL_CAUSE)}`
    );

    expect(within(panel()).getByRole('button', { name: `2 ${DIAL_CAUSE}` }).getAttribute('aria-pressed')).toBe('true');
    expect(shownNames()).toEqual(['db-1', 'db-2']);
  });

  it('keeps a selected cause visible, at zero, after its last composite recovered, so it can be cleared', () => {
    renderAt(<TopCausesPanel rows={nineRows().slice(5)} />, `/crossplane?cause=${causeParam(PULL_CAUSE)}`);

    expect(causeButtons().map((button) => button.textContent)).toEqual([`2 ${DIAL_CAUSE}`, `0 ${PULL_CAUSE}`]);
    expect(within(panel()).getByRole('button', { name: `0 ${PULL_CAUSE}` }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Clear cause filter' }));
    expect(causeButtons().map((button) => button.textContent)).toEqual([`2 ${DIAL_CAUSE}`]);
  });

  it.each([
    ['no rows at all', []],
    ['only composites that are not failing', nineRows().slice(7)],
    ['a Ready and a still-creating composite', nineRows().slice(7, 9)],
  ])('renders nothing when %s', (_description, rows) => {
    const { container } = renderAt(<TopCausesPanel rows={rows} />, '/crossplane');

    expect(screen.queryByRole('heading', { name: 'Top causes' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Top causes' })).toBeNull();
    expect(container.querySelector('[aria-labelledby="crossplane-top-causes"]')).toBeNull();
  });

  it('renders nothing when nothing is failing, even when the URL still names a cause', () => {
    renderAt(<TopCausesPanel rows={nineRows().slice(7)} />, `/crossplane?cause=${causeParam(PULL_CAUSE)}`);

    expect(screen.queryByRole('region', { name: 'Top causes' })).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('gives each cause a share of the failing composites', () => {
    renderAt(<TopCausesPanel rows={nineRows()} />, '/crossplane');

    expect(within(panel()).getAllByText('71%')).toHaveLength(1);
    expect(within(panel()).getAllByText('29%')).toHaveLength(1);
  });
});

describe('src/xr/TopCausesPanel.tsx', () => {
  it('spells no colour of its own: every colour comes from Headlamp\'s theme', () => {
    const source = readFileSync(join(import.meta.dirname, 'TopCausesPanel.tsx'), 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/\brgba?\(/);
    expect(source).not.toMatch(/\b(white|slate|black)\b/i);
  });
});

describe('src/xr/top-causes.ts', () => {
  it('imports no React and no Headlamp', () => {
    const source = readFileSync(join(import.meta.dirname, 'top-causes.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"](react|react-dom|@kinvolk\/headlamp-plugin|@headlamp-k8s|@mui)/);
  });
});
