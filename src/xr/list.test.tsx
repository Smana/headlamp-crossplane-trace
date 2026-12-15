import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { MemoryRouter, useHistory } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { createObjectCache } from '../data/cache';
import { rowOf, type CompositeResourceRow } from '../data/useCompositeResources';
import type { NodeStatus } from '../trace/status';
import type { K8sCondition, K8sObject } from '../trace/types';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import {
  CompositeResourceListView,
  ageOf,
  listFilterSearch,
  listNames,
  matchesListFilter,
  parseListFilter,
  sameListFilter,
  statusParam,
  toggleListStatus,
  traceHref,
  type ListFilter,
} from './list';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const CREATED = '2026-12-14T12:00:00Z';

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

interface RowSpec {
  kind?: string;
  namespace?: string;
  name: string;
  /** The composite's conditions, as the API returns them. */
  conditions?: K8sCondition[];
  /** Overrides the status the model evaluates, for states a listed composite cannot be in (`Missing`, `Forbidden`). */
  status?: NodeStatus;
  reason?: string;
  message?: string;
  created?: string;
}

/** A composite with the conditions given, evaluated by the data layer as the list reads it. */
function row(spec: RowSpec): CompositeResourceRow {
  const object: K8sObject = {
    apiVersion: `${spec.kind?.toLowerCase() ?? 'app'}.example.org/v1`,
    kind: spec.kind ?? 'App',
    metadata: { name: spec.name, ...(spec.namespace === undefined ? {} : { namespace: spec.namespace }), creationTimestamp: spec.created ?? CREATED },
    ...(spec.conditions === undefined ? {} : { status: { conditions: spec.conditions } }),
  };
  const evaluated = rowOf(object, NOW, createObjectCache());
  return {
    ...evaluated,
    ...(spec.status === undefined ? {} : { status: { status: spec.status, stale: false, ...(spec.reason ? { reason: spec.reason } : {}), ...(spec.message ? { message: spec.message } : {}) } }),
  };
}

const TRUE: K8sCondition = { type: 'Ready', status: 'True', reason: 'Available', lastTransitionTime: CREATED };
const SYNCED: K8sCondition = { type: 'Synced', status: 'True', reason: 'ReconcileSuccess', lastTransitionTime: CREATED };

/** Five rows over three kinds and three namespaces, one of each status a filter can select, as the hook sorts them: worst first. */
function variedRows(): CompositeResourceRow[] {
  return [
    row({ kind: 'Bucket', namespace: 'team-a', name: 'assets', status: 'Missing', reason: 'NotFound', message: 'was not found in the cluster.' }),
    row({
      kind: 'App',
      namespace: 'team-a',
      name: 'web',
      conditions: [
        { type: 'Synced', status: 'False', reason: 'ComposeResources', message: 'cannot compose resources' },
        { type: 'Ready', status: 'False', reason: 'Creating' },
      ],
    }),
    row({ kind: 'App', namespace: 'demo', name: 'root', conditions: [SYNCED, { type: 'Ready', status: 'False', reason: 'Creating', lastTransitionTime: '2026-12-15T11:55:00Z' }] }),
    row({ kind: 'App', namespace: 'demo', name: 'demo-app', conditions: [SYNCED, TRUE] }),
    row({ kind: 'PostgreSQL', namespace: 'team-b', name: 'db', conditions: [SYNCED, TRUE] }),
  ];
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

/** The list's table, and its body. */
function table() {
  const element = screen.getByRole('table', { name: 'Composite resources' });
  return { element, body: within(element.querySelector('tbody') as HTMLElement) };
}

/** The status chips of the header, as `[name, pressed]`. */
function chips(): [string, boolean][] {
  return within(screen.getByRole('group', { name: 'Composite resources by status' }))
    .getAllByRole('button')
    .map((chip) => [chip.textContent ?? '', chip.getAttribute('aria-pressed') === 'true']);
}

afterEach(cleanup);

describe('traceHref', () => {
  const target = { apiVersion: 'platform.example.io/v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };
  const trace = '/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is the trace route of the row in the cluster the list is open on', () => {
    expect(traceHref({ Utils: { getCluster: () => 'prod' } }, target)).toBe(`/c/prod${trace}`);
  });

  it('reads the cluster from the page path when the library has no Utils', () => {
    vi.stubGlobal('window', { location: { pathname: '/c/prod/crossplane' } });
    expect(traceHref({}, target)).toBe(`/c/prod${trace}`);
  });

  it('is the route without a cluster prefix when no cluster is selected', () => {
    expect(traceHref({ Utils: { getCluster: () => undefined } }, target)).toBe(trace);
    expect(traceHref({}, target)).toBe(trace);
  });
});

describe('the filter of the URL', () => {
  it('reads an empty query as no filter', () => {
    expect(parseListFilter('')).toEqual({ query: '', kind: '', namespace: '', statuses: [] });
    expect(listFilterSearch(parseListFilter(''))).toBe('');
  });

  it('round-trips through the query, with the statuses comma-separated and worst first', () => {
    const filter: ListFilter = { query: 'team a', kind: 'App', namespace: 'team-a', statuses: ['Ready', 'Failing'] };
    const search = listFilterSearch(filter);
    expect(search).toBe('?q=team+a&kind=App&namespace=team-a&status=Failing%2CReady');
    // Whatever order the statuses were selected in, the URL spells them worst first.
    expect(parseListFilter(search)).toEqual({ ...filter, statuses: ['Failing', 'Ready'] });
    expect(sameListFilter(parseListFilter(search), filter)).toBe(true);
    expect(sameListFilter(parseListFilter(search), { ...filter, statuses: ['Stuck'] })).toBe(false);
  });

  it('reads a status whatever its case, and the v0.1 status names an older bookmark may carry', () => {
    expect(statusParam('failing')).toBe('Failing');
    expect(statusParam('STUCK')).toBe('Stuck');
    expect(statusParam('not-readable')).toBe('Forbidden');
    expect(statusParam('ready')).toBe('Ready');
    expect(statusParam('nonsense')).toBeUndefined();
    expect(parseListFilter('?status=failing,not-readable,nonsense,failing').statuses).toEqual(['Failing', 'Forbidden']);
  });

  it('toggles a status of the filter', () => {
    const none: ListFilter = { query: '', kind: '', namespace: '', statuses: [] };
    expect(toggleListStatus(none, 'Stuck').statuses).toEqual(['Stuck']);
    expect(toggleListStatus(toggleListStatus(none, 'Stuck'), 'Stuck').statuses).toEqual([]);
  });

  it('matches a row on every field at once, the text case-insensitively over name, kind, namespace, reason and message', () => {
    const [assets, web, , , db] = variedRows();
    expect(matchesListFilter(assets, parseListFilter(''))).toBe(true);
    expect(matchesListFilter(assets, parseListFilter('?status=Missing'))).toBe(true);
    expect(matchesListFilter(assets, parseListFilter('?status=Ready'))).toBe(false);
    expect(matchesListFilter(web, parseListFilter('?kind=App&namespace=team-a'))).toBe(true);
    expect(matchesListFilter(web, parseListFilter('?kind=Bucket'))).toBe(false);
    expect(matchesListFilter(db, parseListFilter('?q=POSTGRESQL'))).toBe(true);
    expect(matchesListFilter(web, parseListFilter('?q=compose'))).toBe(true);
    expect(matchesListFilter(web, parseListFilter('?q=not-there'))).toBe(false);
  });

  it('spells a list of names, and an age in the units kubectl uses', () => {
    expect(listNames(['a'])).toBe('a');
    expect(listNames(['a', 'b'])).toBe('a and b');
    expect(listNames(['a', 'b', 'c'])).toBe('a, b and c');
    expect(ageOf(CREATED, NOW)).toBe('1d');
    expect(ageOf('2026-12-15T11:58:00Z', NOW)).toBe('2m');
    expect(ageOf('2026-12-15T09:00:00Z', NOW)).toBe('3h');
    expect(ageOf('2026-12-15T11:59:59Z', NOW)).toBe('1s');
    expect(ageOf('2025-01-01T00:00:00Z', NOW)).toBe('1y');
    expect(ageOf(undefined, NOW)).toBe('—');
    expect(ageOf('not a date', NOW)).toBe('—');
  });
});

describe('CompositeResourceListView', () => {
  it.each(['light', 'dark'] as const)('shows the columns, the rows worst first, and the name of each as a real link under the %s theme', (scheme) => {
    renderAt(<CompositeResourceListView rows={variedRows()} now={() => NOW} />, '/crossplane', scheme);

    const columns = within(screen.getByRole('table', { name: 'Composite resources' }))
      .getAllByRole('columnheader')
      .map((cell) => cell.textContent);
    expect(columns).toEqual(['Kind', 'Namespace', 'Name', 'Status', 'Synced / Ready', 'Message', 'Age']);
    const { body } = table();
    // Real anchors, each with an href, so middle-click and open in a new tab work.
    const links = body.getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['assets', 'web', 'root', 'demo-app', 'db']);
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/crossplane/trace/bucket.example.org/v1/Bucket/team-a/assets',
      '/crossplane/trace/app.example.org/v1/App/team-a/web',
      '/crossplane/trace/app.example.org/v1/App/demo/root',
      '/crossplane/trace/app.example.org/v1/App/demo/demo-app',
      '/crossplane/trace/postgresql.example.org/v1/PostgreSQL/team-b/db',
    ]);
    expect(links[1].getAttribute('aria-label')).toBe('Trace App web in namespace team-a');
    // The worst first; each row carries its badge, the reasons of its conditions, its message and its age.
    expect(body.getAllByRole('row').map((cells) => within(cells).getAllByRole('cell')[3].querySelector('[data-status]')?.getAttribute('data-status'))).toEqual([
      'Missing',
      'Failing',
      'Progressing',
      'Ready',
      'Ready',
    ]);
    expect(body.getByText('cannot compose resources').tagName).toBe('TD');
    expect(table().element.querySelector('[data-condition="False"]')?.textContent).toBe('Synced False · ComposeResources');
    expect(body.getAllByText('1d')).toHaveLength(5);
    // Chips: Total, then one per status the rows have, worst first.
    expect(chips()).toEqual([
      ['Total 5', true],
      ['1 Missing', false],
      ['1 Failing', false],
      ['1 Progressing', false],
      ['2 Ready', false],
    ]);
    expect(screen.getByRole('heading', { name: 'Crossplane Composite Resources' }).tagName).toBe('H2');
  });

  it.each(['light', 'dark'] as const)('shows a dash for the namespace of a Cluster composite and for a composite without conditions under the %s theme', (scheme) => {
    renderAt(<CompositeResourceListView rows={[row({ name: 'cluster-wide' })]} now={() => NOW} />, '/crossplane', scheme);
    const { body } = table();
    expect(body.getAllByRole('row')[0].textContent).toContain('—');
    expect(body.getAllByText('—')).toHaveLength(4);
    expect(body.getAllByRole('link')[0].getAttribute('href')).toBe('/crossplane/trace/app.example.org/v1/App//cluster-wide');
    expect(body.getAllByRole('cell')[3].querySelector('[data-status]')?.getAttribute('data-status')).toBe('Unknown');
  });

  it.each(['light', 'dark'] as const)('reads the filter from the URL under the %s theme', (scheme) => {
    renderAt(<CompositeResourceListView rows={variedRows()} now={() => NOW} />, '/crossplane?status=Failing&q=team', scheme);

    // Every status the rows have keeps its chip and its count; the selected one alone is pressed.
    expect(chips()).toEqual([
      ['Total 5', false],
      ['1 Missing', false],
      ['1 Failing', true],
      ['1 Progressing', false],
      ['2 Ready', false],
    ]);
    expect(table().body.getAllByRole('link').map((link) => link.textContent)).toEqual(['web']);
    expect((screen.getByLabelText('Search') as HTMLInputElement).value).toBe('team');
    expect(screen.getByText('Showing 1 of 5').textContent).toBe('Showing 1 of 5');
    expect(screen.getAllByRole('button', { name: 'Clear filters' })[0].tagName).toBe('BUTTON');
  });

  it.each(['light', 'dark'] as const)('writes a pressed chip, a kind and a namespace to the URL, and reads them again under the %s theme', (scheme) => {
    const { location } = renderAt(<CompositeResourceListView rows={variedRows()} now={() => NOW} />, '/crossplane', scheme);

    fireEvent.click(screen.getByRole('button', { name: '2 Ready' }));
    expect(location()).toBe('/crossplane?status=Ready');
    expect(chips()).toEqual([
      ['Total 5', false],
      ['1 Missing', false],
      ['1 Failing', false],
      ['1 Progressing', false],
      ['2 Ready', true],
    ]);
    fireEvent.click(screen.getByRole('button', { name: '2 Ready' }));
    expect(location()).toBe('/crossplane');

    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'App' } });
    expect(location()).toBe('/crossplane?kind=App');
    expect(table().body.getAllByRole('link').map((link) => link.textContent)).toEqual(['web', 'root', 'demo-app']);
    fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'team-b' } });
    expect(location()).toBe('/crossplane?kind=App&namespace=team-b');
    expect(screen.getByText('No composite resources match the current filters.').tagName).toBe('P');
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    expect(location()).toBe('/crossplane');
    expect(table().body.getAllByRole('link')).toHaveLength(5);
  });

  it.each(['light', 'dark'] as const)('keeps the Kind and Namespace labels shrunk while no filter is active, so they do not overlap the "All kinds" and "All namespaces" option under the %s theme', (scheme) => {
    renderAt(<CompositeResourceListView rows={variedRows()} now={() => NOW} />, '/crossplane', scheme);

    for (const name of ['Kind', 'Namespace']) {
      const control = screen.getByLabelText(name) as HTMLSelectElement;
      expect(control.value).toBe('');
      // The label MUI draws from `label=`: shrunk into the outline, not floating over the selected option.
      const label = control.ownerDocument.querySelector(`label[for="${control.id}"]`);
      expect(label?.textContent).toBe(name);
      expect(label?.getAttribute('data-shrink')).toBe('true');
    }
    expect(screen.getByText('All kinds', { selector: 'option' }).tagName).toBe('OPTION');
    expect(screen.getByText('All namespaces', { selector: 'option' }).tagName).toBe('OPTION');
  });

  it.each(['light', 'dark'] as const)('keeps the filter through Back and Forward under the %s theme', (scheme) => {
    const { location, history } = renderAt(<CompositeResourceListView rows={variedRows()} now={() => NOW} />, '/crossplane?status=Failing', scheme);

    expect(table().body.getAllByRole('link').map((link) => link.textContent)).toEqual(['web']);
    fireEvent.click(screen.getByRole('button', { name: '1 Missing' }));
    expect(location()).toBe('/crossplane?status=Missing%2CFailing');
    expect(table().body.getAllByRole('link').map((link) => link.textContent)).toEqual(['assets', 'web']);
    fireEvent.click(screen.getByRole('button', { name: '1 Failing' }));
    expect(location()).toBe('/crossplane?status=Missing');

    // Back walks the filters the user chose, and the list follows.
    act(() => history.goBack());
    expect(location()).toBe('/crossplane?status=Missing%2CFailing');
    expect(table().body.getAllByRole('link').map((link) => link.textContent)).toEqual(['assets', 'web']);
    act(() => history.goBack());
    expect(location()).toBe('/crossplane?status=Failing');
    expect(table().body.getAllByRole('link').map((link) => link.textContent)).toEqual(['web']);
    act(() => history.goForward());
    expect(location()).toBe('/crossplane?status=Missing%2CFailing');
    expect(chips()).toEqual([
      ['Total 5', false],
      ['1 Missing', true],
      ['1 Failing', true],
      ['1 Progressing', false],
      ['2 Ready', false],
    ]);
  });

  it.each(['light', 'dark'] as const)('replaces the URL entry as the user types, so Back leaves the search rather than replaying its letters under the %s theme', (scheme) => {
    const { location, history } = renderAt(<CompositeResourceListView rows={variedRows()} now={() => NOW} />, '/crossplane', scheme);

    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'App' } });
    expect(location()).toBe('/crossplane?kind=App');
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'd' } });
    expect(location()).toBe('/crossplane?q=d&kind=App');
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'db' } });
    expect(location()).toBe('/crossplane?q=db&kind=App');
    act(() => history.goBack());
    expect(location()).toBe('/crossplane');
    expect(table().body.getAllByRole('link')).toHaveLength(5);
  });

  it.each(['light', 'dark'] as const)('names the skipped LegacyCluster definitions, whether or not other composites are listed, under the %s theme', (scheme) => {
    const skipped = [
      { name: 'legacypostgresqls.example.org', group: 'example.org', kind: 'LegacyPostgreSQL' },
      { name: 'oldbuckets.example.org' },
    ];
    const first = renderAt(<CompositeResourceListView rows={[]} skippedLegacyCluster={skipped} now={() => NOW} />, '/crossplane', scheme);
    expect(screen.getByText('No composite resources found.').tagName).toBe('P');
    const notice = screen.getByRole('status');
    expect(notice.textContent).toContain('Not traced: the definitions legacypostgresqls.example.org (LegacyPostgreSQL in example.org) and oldbuckets.example.org have scope');
    expect(notice.textContent).toContain('LegacyCluster');
    expect(notice.textContent).toContain('composite resources are not listed.');
    expect(screen.queryByRole('table')).toBeNull();
    cleanup();

    renderAt(<CompositeResourceListView rows={variedRows()} skippedLegacyCluster={[skipped[0]]} now={() => NOW} />, '/crossplane', scheme);
    const withRows = screen.getByRole('status');
    expect(withRows.textContent).toContain('Not traced: the definition legacypostgresqls.example.org (LegacyPostgreSQL in example.org) has scope LegacyCluster');
    expect(withRows.textContent).toContain('so its composite resources are not listed.');
    expect(table().body.getAllByRole('link')).toHaveLength(5);
    expect(first.container).toBeDefined();
  });

  it.each(['light', 'dark'] as const)('shows a skeleton while loading, and no empty message under the %s theme', (scheme) => {
    renderAt(<CompositeResourceListView rows={[]} loading now={() => NOW} />, '/crossplane', scheme);

    expect(screen.getByRole('status').textContent).toContain('Loading composite resources…');
    const { body } = table();
    expect(body.getAllByRole('row')).toHaveLength(4);
    expect(body.getAllByRole('row')[0].querySelectorAll('.MuiSkeleton-root')).toHaveLength(7);
    expect(screen.queryByText('No composite resources found.')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each(['light', 'dark'] as const)('shows an error with a Retry button that asks again, and no empty message, under the %s theme', (scheme) => {
    const onRetry = vi.fn();
    renderAt(<CompositeResourceListView rows={[]} error="403 Forbidden: compositeresourcedefinitions.apiextensions.crossplane.io" onRetry={onRetry} now={() => NOW} />, '/crossplane', scheme);

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Could not load composite resources: 403 Forbidden: compositeresourcedefinitions.apiextensions.crossplane.io');
    expect(screen.queryByText('No composite resources found.')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('offers no Retry button when there is no way to retry', () => {
    renderAt(<CompositeResourceListView rows={[]} error="Headlamp is not running." now={() => NOW} />, '/crossplane');
    expect(screen.getByRole('alert').textContent).toContain('Headlamp is not running.');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('links to the href a story or the live wrapper gives, instead of the bare route', () => {
    renderAt(<CompositeResourceListView rows={variedRows()} rowHref={(row) => `/c/prod/crossplane/trace/${row.name}`} now={() => NOW} />, '/crossplane');
    expect(table().body.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/c/prod/crossplane/trace/assets',
      '/c/prod/crossplane/trace/web',
      '/c/prod/crossplane/trace/root',
      '/c/prod/crossplane/trace/demo-app',
      '/c/prod/crossplane/trace/db',
    ]);
  });
});

describe('src/xr/list.tsx', () => {
  it('spells no colour of its own: every colour comes from Headlamp\'s theme', () => {
    const source = readFileSync(join(import.meta.dirname, 'list.tsx'), 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/\brgba?\(/);
    expect(source).not.toMatch(/\b(white|slate|black)\b/i);
  });
});
