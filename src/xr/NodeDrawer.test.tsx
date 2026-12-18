import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useRef, useState, type ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RULES, diagnose, type Diagnosis } from '../diagnose';
import { buildTrace } from '../trace/build';
import { rollup, type RolledUpNode, type TraceRollup } from '../trace/rollup';
import type { K8sCondition, K8sEvent, K8sObject } from '../trace/types';
import { renderWithTheme, type ColorScheme } from '../testing/headlamp-fakes';
import { STALE_TITLE } from '../ui/StatusBadge';
import { NodeDrawer } from './NodeDrawer';

/**
 * The node drawer against the cluster objects of the fixtures: what it shows
 * of a node's diagnoses, conditions and events, and how the keyboard opens
 * and closes it, under Headlamp's light and dark MUI themes.
 */

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures/', file), 'utf8')) as Fixture;
}

/** The clock the drawer reads: a fixed time, so that every age is the same on every run. */
const NOW = Date.parse('2026-12-18T12:00:00Z');
const at = () => NOW;

/** The rolled-up trace of the objects of a fixture, above `events`, read at `NOW`. */
function traceOf(objects: K8sObject[], events: K8sEvent[] = []): TraceRollup {
  const root = objects.find((object) => object.kind === 'App') ?? objects[0];
  return rollup(buildTrace(root, objects, events), { now: NOW });
}

/** The node of a trace of `objects` and `events` whose kind is `kind`: the root, or a child of it, with its cluster object. */
function nodeOfKind(objects: K8sObject[], events: K8sEvent[], kind: string): { node: RolledUpNode; object?: K8sObject } {
  const trace = traceOf(objects, events);
  const node = kind === trace.root.kind ? trace.root : trace.root.children.find((child) => child.kind === kind);
  if (!node) {
    throw new Error(`the trace has no ${kind} node`);
  }
  // Absent for a resource the cluster does not have, whose node the drawer then explains.
  return { node, object: objects.find((candidate) => candidate.kind === kind) };
}

/** The cluster object of kind `kind` among the objects of `fixture`; an absent kind is an error here. */
function objectOf(fixture: Fixture, kind: string): K8sObject {
  const object = fixture.objects.find((candidate) => candidate.kind === kind);
  if (!object) {
    throw new Error(`the fixture has no ${kind} object`);
  }
  return object;
}

/**
 * The composite of failing-managed.json whose status describes an older
 * spec: its `metadata.generation` is 5, its `Ready` condition observed 4 and
 * every other condition 5. The `Responsive` condition changed two minutes
 * before `NOW`.
 */
function staleComposite(): K8sObject {
  const fixture = loadFixture('failing-managed.json');
  const composite = fixture.objects[0];
  const conditions = (composite.status?.conditions ?? []).map((condition: K8sCondition) => {
    if (condition.type === 'Ready') {
      return { ...condition, observedGeneration: 4 };
    }
    if (condition.type === 'Responsive') {
      return { ...condition, observedGeneration: 5, lastTransitionTime: '2026-12-18T11:58:00Z' };
    }
    return { ...condition, observedGeneration: 5 };
  });
  return { ...composite, metadata: { ...composite.metadata, generation: 5 }, status: { ...composite.status, conditions } };
}

/** The failing fixture with its composite made stale. */
function staleTrace(): { node: RolledUpNode; object: K8sObject } {
  const object = staleComposite();
  const fixture = loadFixture('failing-managed.json');
  const { node } = nodeOfKind([object, ...fixture.objects.slice(1)], fixture.events, object.kind);
  return { node, object };
}

/** An event about the Deployment of the fixtures, last seen at `lastTimestamp`. */
function deploymentEvent(type: 'Normal' | 'Warning', reason: string, message: string, lastTimestamp: string, count?: number): K8sEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name: `demo-app-${reason.toLowerCase()}-${lastTimestamp}`, namespace: 'demo' },
    involvedObject: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app', namespace: 'demo' },
    type,
    reason,
    message,
    lastTimestamp,
    ...(count === undefined ? {} : { count }),
  };
}

/** Two Normal events and a Warning one on the Deployment, the Warning first in time. */
const DEPLOYMENT_EVENTS: K8sEvent[] = [
  deploymentEvent('Warning', 'Failed', 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found', '2026-12-15T10:00:00Z', 3),
  deploymentEvent('Normal', 'Pulled', 'Successfully pulled image "ghcr.io/example/demo-app:v1.0.0"', '2026-12-15T10:05:00Z'),
  deploymentEvent('Normal', 'ScalingReplicaSet', 'Scaled up replica set demo-app-6d9f to 2', '2026-12-15T10:10:00Z'),
];

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

type Rendered = ReturnType<typeof renderWithTheme>;

/** Renders `ui` under Headlamp's `scheme` theme, for a test to read with Testing Library's queries. */
function renderThemed(ui: ReactElement, scheme: ColorScheme): Rendered {
  return renderWithTheme(<ThemeProvider theme={headlampTheme(scheme)}>{ui}</ThemeProvider>, scheme);
}

/** Renders `ui` in place of what `page` rendered, under Headlamp's `scheme` theme. */
function rerenderThemed(page: Rendered, ui: ReactElement, scheme: ColorScheme) {
  page.rerender(<ThemeProvider theme={headlampTheme(scheme)}>{ui}</ThemeProvider>);
}

const SCHEMES: ColorScheme[] = ['light', 'dark'];

/** The drawer of `selected`, open, as a page renders it: the node with its cluster object. */
function drawerOf(selected: { node: RolledUpNode; object?: K8sObject }, diagnoses: readonly Diagnosis[] = [], onClose = () => {}) {
  return <NodeDrawer node={selected.node} object={selected.object} diagnoses={diagnoses} open onClose={onClose} now={at} />;
}

describe('NodeDrawer', () => {
  afterEach(cleanup);

  it.each(SCHEMES)('names the drawer after the node and shows its status and stale marker in %s mode', (scheme) => {
    const selected = staleTrace();
    renderThemed(drawerOf(selected), scheme);

    const dialog = screen.getByRole('dialog', { name: 'App/demo-app' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.querySelector('[data-status]')?.getAttribute('data-status')).toBe(selected.node.nodeStatus);
    expect(dialog.querySelector('[data-stale="true"]')).not.toBeNull();
    expect(within(dialog).getByText('platform.example.io/v1alpha1')).not.toBeNull();
    expect(within(dialog).queryByTitle('A cluster-scoped resource')).toBeNull();
    expect(within(dialog).getByText(/namespace demo/)).not.toBeNull();
  });

  it('says so when no node is selected', () => {
    renderThemed(<NodeDrawer node={null} diagnoses={[]} open onClose={() => {}} now={at} />, 'light');

    const dialog = screen.getByRole('dialog', { name: 'No resource selected' });
    expect(within(dialog).queryByRole('tablist')).toBeNull();
    expect(within(dialog).queryByRole('region', { name: 'Diagnoses' })).toBeNull();
  });

  it('renders nothing while it is closed', () => {
    const healthy = loadFixture('healthy.json');
    renderThemed(
      <NodeDrawer node={traceOf(healthy.objects).root} object={healthy.objects[0]} diagnoses={[]} open={false} onClose={() => {}} now={at} />,
      'light'
    );

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(SCHEMES)('shows the diagnoses at the top of the drawer, above the tabs, in %s mode', (scheme) => {
    const fixture = loadFixture('failing-managed.json');
    const selected = nodeOfKind(fixture.objects, fixture.events, 'App');
    const { node } = selected;
    const diagnoses = diagnose(node, DEFAULT_RULES);
    expect(diagnoses.map((diagnosis) => diagnosis.code)).toEqual(['RootCause']);

    renderThemed(drawerOf(selected, diagnoses), scheme);

    const region = screen.getByRole('region', { name: 'Diagnoses' });
    expect(within(region).getByText(/Not Ready\./)).not.toBeNull();
    expect(within(region).getByText(/The deepest resource that is not ready is Deployment\/demo-app in namespace demo\./)).not.toBeNull();
    // The facts the finding rests on follow the explanation, one line each.
    const evidence = within(region).getByRole('list', { name: 'Evidence' });
    expect(within(evidence).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Status: Failing',
      'Reason: Failed',
      'Message: Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
      `Path: ${node.id} > apps/v1/Deployment/demo/demo-app`,
    ]);
    // The diagnoses come first: the header, the diagnoses, then the tabs.
    const header = screen.getByRole('heading', { level: 2, name: 'App/demo-app' }).closest('header');
    const tabs = screen.getByRole('tablist', { name: 'Details of App demo-app' });
    // `compareDocumentPosition` sets that bit when its argument comes after the element it is called on.
    expect(header?.compareDocumentPosition(region)).toBeTruthy();
    expect(header && header.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(region.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(SCHEMES)('lists several diagnoses in the order they were given, each with the severity of its icon in %s mode', (scheme) => {
    const selected = nodeOfKind(loadFixture('healthy.json').objects, [], 'App');
    const diagnoses: Diagnosis[] = [
      { code: 'First', severity: 'error', title: 'Broken.', detail: 'The first finding.', evidence: [] },
      { code: 'Second', severity: 'warn', title: 'Careful.', detail: 'The second finding.', evidence: ['Fact: one'] },
      { code: 'Third', severity: 'info', title: 'For your information.', detail: 'The third finding.', evidence: [] },
    ];
    renderThemed(drawerOf(selected, diagnoses), scheme);

    const items = within(screen.getByRole('region', { name: 'Diagnoses' }))
      .getAllByRole('listitem')
      .filter((item) => item.querySelector('.MuiAlert-root'));
    expect(items.map((item) => item?.textContent)).toEqual([
      'Broken. The first finding.',
      'Careful. The second finding.Fact: one',
      'For your information. The third finding.',
    ]);
    expect(within(items[0]).getByRole('alert').className).toContain('MuiAlert-standardError');
    expect(within(items[1]).getByRole('alert').className).toContain('MuiAlert-standardWarning');
    expect(within(items[2]).getByRole('alert').className).toContain('MuiAlert-standardInfo');
  });

  it('says when a node has no diagnosis', () => {
    const selected = nodeOfKind(loadFixture('healthy.json').objects, [], 'App');
    expect(diagnose(selected.node, DEFAULT_RULES)).toEqual([]);
    renderThemed(drawerOf(selected, diagnose(selected.node, DEFAULT_RULES)), 'light');

    expect(screen.getByRole('region', { name: 'Diagnoses' }).textContent).toContain('Nothing to report');
  });

  it.each(SCHEMES)('shows the conditions of the node on the Status tab, with their status, reason, message, age and observed generation in %s mode', (scheme) => {
    const selected = staleTrace();
    renderThemed(drawerOf(selected), scheme);

    // Status is the tab the drawer opens on.
    expect(screen.getByRole('tab', { name: 'Status' }).getAttribute('aria-selected')).toBe('true');
    const table = screen.getByRole('table', { name: 'Conditions' });
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
      'Type',
      'Status',
      'Reason',
      'Message',
      'Age',
      'observedGeneration',
    ]);
    const rows = within(table).getAllByRole('row');
    expect(rows.slice(1).map((row) => row.getAttribute('data-condition-type'))).toEqual(['Synced', 'Ready', 'Responsive']);

    // Nine days after the transition of the conditions: 7d, rounded as kubectl does.
    const synced = rowOf(table, 'Synced');
    expect(within(synced).getByText('Synced')).not.toBeNull();
    expect(within(synced).getByText('True')).not.toBeNull();
    expect(within(synced).getByText('ReconcileSuccess')).not.toBeNull();
    expect(within(synced).getByText('—')).not.toBeNull();
    expect(within(synced).getByText('7d')).not.toBeNull();
    expect(within(synced).getByText('5')).not.toBeNull();
    expect(within(synced).queryByText('stale')).toBeNull();
  });

  it('marks a condition whose observedGeneration differs from the object\'s generation as stale, and no other', () => {
    renderThemed(drawerOf(staleTrace()), 'light');

    const table = screen.getByRole('table', { name: 'Conditions' });
    expect(screen.getByText(/metadata\.generation is 5/)).not.toBeNull();

    const ready = rowOf(table, 'Ready');
    expect(ready.getAttribute('data-stale')).toBe('true');
    expect(within(ready).getByText('False')).not.toBeNull();
    expect(within(ready).getByText('Creating')).not.toBeNull();
    expect(within(ready).getByText('Unready resources: deployment')).not.toBeNull();
    expect(within(ready).getByText('7d')).not.toBeNull();
    expect(within(ready).getByText('4')).not.toBeNull();
    // The marker is text as well as colour, and explains itself on hover.
    const marker = within(ready).getByText('stale');
    expect(marker.closest('[title]')?.getAttribute('title')).toBe(STALE_TITLE);

    // Responsive changed two minutes ago: its age is in minutes, and it observed the current generation.
    const responsive = rowOf(table, 'Responsive');
    expect(within(responsive).getByText('2m')).not.toBeNull();
    expect(within(responsive).getByText('WatchCircuitClosed')).not.toBeNull();
    expect(within(responsive).queryByText('stale')).toBeNull();
    expect(responsive.getAttribute('data-stale')).toBeNull();
    expect(rowOf(table, 'Synced').getAttribute('data-stale')).toBeNull();
  });

  it('shows no stale marker on an object without a generation, and says why', () => {
    const fixture = loadFixture('healthy.json');
    const selected = nodeOfKind(fixture.objects, [], 'App');
    expect(objectOf(fixture, 'App').metadata.generation).toBeUndefined();
    renderThemed(drawerOf(selected), 'light');

    expect(screen.getByText(/has no metadata\.generation, so its conditions cannot be stale/)).not.toBeNull();
    expect(screen.queryByText('stale')).toBeNull();
    // A condition without an observedGeneration shows a dash rather than a number.
    expect(within(screen.getByRole('table', { name: 'Conditions' })).getAllByText('—').length).toBeGreaterThan(0);
  });

  it('says when a node reports no conditions', () => {
    const fixture = loadFixture('healthy.json');
    renderThemed(drawerOf(nodeOfKind(fixture.objects, [], 'Service')), 'light');

    expect(screen.queryByRole('table', { name: 'Conditions' })).toBeNull();
    expect(within(screen.getByRole('tabpanel', { name: 'Status' })).getByRole('status').textContent).toBe('Service/demo-app reports no conditions.');
  });

  it('explains a missing object on the Status tab instead of a table of conditions', () => {
    const fixture = loadFixture('missing-ref.json');
    renderThemed(drawerOf(nodeOfKind(fixture.objects, fixture.events, 'HTTPRoute')), 'light');

    expect(screen.queryByRole('table', { name: 'Conditions' })).toBeNull();
    expect(within(screen.getByRole('tabpanel', { name: 'Status' })).getByRole('status').textContent).toContain(
      'HTTPRoute "demo-app" in namespace "demo" was not found in the cluster.'
    );
  });

  it.each(SCHEMES)('shows every event on the Events tab, the most recent first, in %s mode', (scheme) => {
    const fixture = loadFixture('healthy.json');
    renderThemed(drawerOf(nodeOfKind(fixture.objects, DEPLOYMENT_EVENTS, 'Deployment')), scheme);

    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));
    expect(screen.getByRole('tab', { name: 'Events' }).getAttribute('aria-selected')).toBe('true');
    // The Status panel is hidden, not gone: its table stays out of the accessibility tree.
    expect(screen.queryByRole('table', { name: 'Conditions' })).toBeNull();

    const list = screen.getByRole('list', { name: 'Events of Deployment demo-app' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^NormalScalingReplicaSet: Scaled up replica set demo-app-6d9f to 2\s*3d ago$/),
      expect.stringMatching(/^NormalPulled: Successfully pulled image "ghcr\.io\/example\/demo-app:v1\.0\.0"\s*3d ago$/),
      expect.stringMatching(/^WarningFailed: Failed to pull image "ghcr\.io\/example\/demo-app:v9\.9\.9": not found\s*×3\s*3d ago$/),
    ]);
    // The full timestamp is on the element, for a reader who wants the exact time.
    expect(items[0].querySelector('time')?.getAttribute('datetime')).toBe('2026-12-15T10:10:00Z');
  });

  it.each(SCHEMES)('hides the Normal events when only warnings are asked for, and shows them again on All, in %s mode', (scheme) => {
    const fixture = loadFixture('healthy.json');
    renderThemed(drawerOf(nodeOfKind(fixture.objects, DEPLOYMENT_EVENTS, 'Deployment')), scheme);
    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));

    const all = screen.getByRole('button', { name: 'All (3)' });
    const warningsOnly = screen.getByRole('button', { name: 'Warning only (1)' });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(warningsOnly.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(warningsOnly);
    expect(warningsOnly.getAttribute('aria-pressed')).toBe('true');
    expect(all.getAttribute('aria-pressed')).toBe('false');
    const filtered = within(screen.getByRole('list', { name: 'Events of Deployment demo-app' })).getAllByRole('listitem');
    expect(filtered).toHaveLength(1);
    expect(filtered[0].textContent).toContain('Failed to pull image');
    expect(screen.queryByText(/ScalingReplicaSet/)).toBeNull();
    expect(screen.queryByText(/Pulled/)).toBeNull();

    fireEvent.click(all);
    expect(within(screen.getByRole('list', { name: 'Events of Deployment demo-app' })).getAllByRole('listitem')).toHaveLength(3);
  });

  it('says when a node has no events, and when it has no Warning events', () => {
    const fixture = loadFixture('healthy.json');
    const page = renderThemed(drawerOf(nodeOfKind(fixture.objects, [], 'Service')), 'light');
    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));

    expect(within(screen.getByRole('tabpanel', { name: 'Events' })).getByRole('status').textContent).toBe('Service/demo-app has no events.');
    expect(screen.getByRole('button', { name: 'Warning only (0)' })).not.toBeNull();

    // A node with Normal events alone has no Warning to show under the warning filter. Another node starts on its Status tab.
    const deployment = nodeOfKind(fixture.objects, DEPLOYMENT_EVENTS.slice(1), 'Deployment');
    rerenderThemed(page, drawerOf(deployment), 'light');
    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));
    fireEvent.click(screen.getByRole('button', { name: 'Warning only (0)' }));
    expect(within(screen.getByRole('tabpanel', { name: 'Events' })).getByRole('status').textContent).toBe('Deployment/demo-app has no Warning events.');
  });

  it('starts another node from its Status tab with every event shown', () => {
    const fixture = loadFixture('healthy.json');
    const service = nodeOfKind(fixture.objects, [], 'Service');
    const page = renderThemed(drawerOf(nodeOfKind(fixture.objects, DEPLOYMENT_EVENTS, 'Deployment')), 'light');
    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));
    fireEvent.click(screen.getByRole('button', { name: 'Warning only (1)' }));

    rerenderThemed(page, drawerOf(service), 'light');
    expect(screen.getByRole('dialog', { name: 'Service/demo-app' })).not.toBeNull();
    expect(screen.getByRole('tab', { name: 'Status' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Events' }));
    expect(screen.getByRole('button', { name: 'All (0)' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('closes from its Close button and from Escape', () => {
    const onClose = vi.fn();
    renderThemed(drawerOf(nodeOfKind(loadFixture('healthy.json').objects, [], 'App'), [], onClose), 'light');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    // Another key closes nothing.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

interface HarnessProps {
  selected: { node: RolledUpNode; object?: K8sObject };
  /** Whether the drawer is given the trigger as `triggerRef`; otherwise focus returns to the element that had it. */
  triggerRef: boolean;
  triggerRefCallback?: (element: HTMLButtonElement | null) => void;
}

/** A trigger that opens the drawer with a click or with Enter or Space, as a button does on a page, beside the drawer. */
function Harness({ selected, triggerRef, triggerRefCallback }: HarnessProps) {
  const { node } = selected;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        ref={(element) => {
          ref.current = element;
          triggerRefCallback?.(element);
        }}
        type="button"
        onClick={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        Inspect {node.kind} {node.name}
      </button>
      <NodeDrawer node={node} object={selected.object} diagnoses={[]} open={open} onClose={() => setOpen(false)} triggerRef={triggerRef ? ref : undefined} now={at} />
    </>
  );
}

describe('NodeDrawer keyboard handling', () => {
  afterEach(cleanup);

  it.each(SCHEMES)('opens from the keyboard, moves focus into the drawer, closes on Escape and returns focus to the trigger in %s mode', async (scheme) => {
    const holder: { trigger: HTMLButtonElement | null } = { trigger: null };
    renderThemed(
      <Harness selected={nodeOfKind(loadFixture('healthy.json').objects, [], 'App')} triggerRef triggerRefCallback={(element) => (holder.trigger = element)} />,
      scheme
    );
    const trigger = holder.trigger;
    if (!trigger) {
      throw new Error('the trigger was not rendered');
    }

    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    fireEvent.keyDown(trigger, { key: 'Enter' });

    const dialog = screen.getByRole('dialog', { name: 'App/demo-app' });
    // Focus moved into the drawer, onto the element that announces itself as its dialog.
    expect(document.activeElement).toBe(dialog);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    // The modal leaves with its slide's transition; the focus returns as soon as the drawer closes.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it.each(SCHEMES)('returns focus to the element that had it when no trigger is given, in %s mode', async (scheme) => {
    const holder: { trigger: HTMLButtonElement | null } = { trigger: null };
    renderThemed(
      <Harness selected={nodeOfKind(loadFixture('healthy.json').objects, [], 'App')} triggerRef={false} triggerRefCallback={(element) => (holder.trigger = element)} />,
      scheme
    );
    const trigger = holder.trigger;
    if (!trigger) {
      throw new Error('the trigger was not rendered');
    }

    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'App/demo-app' });
    expect(document.activeElement).toBe(dialog);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('spells no colour of its own: every colour comes from the theme', () => {
    const source = readFileSync(join(import.meta.dirname, 'NodeDrawer.tsx'), 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/rgba?\(/);
  });
});

/** The row of `table` whose condition is of type `type`. */
function rowOf(table: HTMLElement, type: string): HTMLElement {
  const row = table.querySelector<HTMLElement>(`tr[data-condition-type="${type}"]`);
  if (!row) {
    throw new Error(`the table has no ${type} row`);
  }
  return row;
}
