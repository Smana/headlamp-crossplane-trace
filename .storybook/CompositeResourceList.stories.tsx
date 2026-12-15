import type { Decorator, Meta, StoryObj } from '@storybook/react-vite';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { MemoryRouter } from 'react-router-dom';
import failingManaged from '../fixtures/failing-managed.json';
import healthy from '../fixtures/healthy.json';
import missingRef from '../fixtures/missing-ref.json';
import { createObjectCache } from '../src/data/cache';
import { rowOf, type CompositeResourceRow } from '../src/data/useCompositeResources';
import type { NodeStatus } from '../src/trace/status';
import type { K8sCondition, K8sObject } from '../src/trace/types';
import type { SkippedDefinition } from '../src/trace/discover';
import { CompositeResourceListView } from '../src/xr/list';

/** A fixed clock, so the ages and the `Stuck` threshold of a story never change. */
const NOW = Date.parse('2026-12-15T12:00:00Z');

interface Fixture {
  description: string;
  objects: K8sObject[];
}

/** The composite of a fixture, evaluated as the list's data layer evaluates it. */
function fixtureRow(fixture: Fixture, name = fixture.objects.find((object) => object.kind === 'App')?.metadata.name ?? ''): CompositeResourceRow {
  const root = fixture.objects.find((object) => object.kind === 'App') ?? fixture.objects[0];
  return rowOf({ ...root, metadata: { ...root.metadata, name } }, NOW, createObjectCache());
}

interface CompositeSpec {
  kind?: string;
  name: string;
  /** `undefined` for a `Cluster` composite. */
  namespace?: string;
  conditions?: K8sCondition[];
  paused?: boolean;
  deleting?: boolean;
  created?: string;
}

/** A composite resource with the conditions given, as the API returns it. */
function composite(spec: CompositeSpec): K8sObject {
  const kind = spec.kind ?? 'App';
  return {
    apiVersion: `${kind.toLowerCase()}.example.org/v1`,
    kind,
    metadata: {
      name: spec.name,
      ...(spec.namespace === undefined ? {} : { namespace: spec.namespace }),
      creationTimestamp: spec.created ?? '2026-12-15T09:00:00Z',
      ...(spec.paused ? { annotations: { 'crossplane.io/paused': 'true' } } : {}),
      ...(spec.deleting ? { deletionTimestamp: '2026-12-15T11:59:00Z' } : {}),
    },
    ...(spec.conditions === undefined ? {} : { status: { conditions: spec.conditions } }),
  };
}

/** A row whose status is set directly, for the states a listed composite is never in: `Missing` and `Forbidden`. */
function absent(kind: string, namespace: string, name: string, status: NodeStatus): CompositeResourceRow {
  const row = rowOf(composite({ kind, name, namespace }), NOW, createObjectCache());
  return { ...row, status: { status, stale: false, reason: status === 'Missing' ? 'NotFound' : 'Forbidden', message: status === 'Missing' ? `was not found in the cluster.` : `could not be read: the current user is probably not allowed to get it (RBAC).` } };
}

const READY: K8sCondition = { type: 'Ready', status: 'True', reason: 'Available', lastTransitionTime: '2026-12-15T09:05:00Z' };
const SYNCED: K8sCondition = { type: 'Synced', status: 'True', reason: 'ReconcileSuccess', lastTransitionTime: '2026-12-15T09:05:00Z' };

/** Nine composites in nine states, over three kinds, with a `Cluster` composite among them. */
function everyState(): CompositeResourceRow[] {
  return [
    absent('Bucket', 'team-a', 'assets', 'Missing'),
    absent('Bucket', 'team-b', 'logs', 'Forbidden'),
    rowOf(composite({ name: 'web', namespace: 'team-a', conditions: [{ type: 'Synced', status: 'False', reason: 'ComposeResources', message: 'cannot compose resources: select failure' }, { type: 'Ready', status: 'False', reason: 'Creating' }] }), NOW, createObjectCache()),
    rowOf(composite({ name: 'queue', namespace: 'team-a', conditions: [{ ...SYNCED, observedGeneration: 1 }, { ...READY, observedGeneration: 1 }], created: '2026-12-15T10:00:00Z' }), NOW, createObjectCache()),
    rowOf(composite({ name: 'paused', namespace: 'demo', paused: true }), NOW, createObjectCache()),
    rowOf(composite({ name: 'retired', namespace: 'demo', deleting: true, conditions: [SYNCED, READY] }), NOW, createObjectCache()),
    rowOf(composite({ name: 'root', namespace: 'demo', conditions: [SYNCED, { type: 'Ready', status: 'False', reason: 'Creating', lastTransitionTime: '2026-12-15T11:55:00Z' }] }), NOW, createObjectCache()),
    rowOf(composite({ name: 'demo-app', namespace: 'demo', conditions: [SYNCED, READY] }), NOW, createObjectCache()),
    rowOf(composite({ kind: 'ClusterNetwork', name: 'platform', conditions: [SYNCED, READY] }), NOW, createObjectCache()),
  ];
}

/** Renders the story on its route: the filters of the list live in the URL. */
const withRouter: Decorator = (Story, context) => (
  <MemoryRouter initialEntries={[context.parameters.router?.initialEntry ?? '/crossplane']}>
    <Story />
  </MemoryRouter>
);

/** Renders the story under Headlamp's own MUI theme, as its page does. */
const withHeadlampTheme: Decorator = (Story, context) => {
  const scheme = context.parameters.theme?.scheme ?? 'light';
  return <ThemeProvider theme={createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme)}>{Story()}</ThemeProvider>;
};

const meta = {
  title: 'Crossplane Trace/CompositeResourceList',
  component: CompositeResourceListView,
  decorators: [withRouter, withHeadlampTheme],
  args: { now: () => NOW },
} satisfies Meta<typeof CompositeResourceListView>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The three fixtures as the list shows their composites. */
const fixtures: CompositeResourceRow[] = [fixtureRow(healthy), fixtureRow(failingManaged, 'demo-app-failing'), fixtureRow(missingRef, 'demo-app-missing')];

export const EveryState: Story = {
  args: { rows: everyState() },
};

export const EveryStateDark: Story = {
  ...EveryState,
  parameters: { theme: { scheme: 'dark' } },
};

export const Fixtures: Story = {
  args: { rows: fixtures },
};

/** The filters at work, read from the URL: the Failing and Stuck chips pressed, and the kind narrowed. */
export const Filtered: Story = {
  args: { rows: everyState() },
  parameters: { router: { initialEntry: '/crossplane?status=Stuck%2CFailing&kind=App' } },
};

/** A filter no row satisfies: the list says so instead of reporting an empty cluster. */
export const FilteredToNothing: Story = {
  args: { rows: everyState() },
  parameters: { router: { initialEntry: '/crossplane?q=no-such-thing' } },
};

/** The list before the first answer: a skeleton under a loading message. */
export const Loading: Story = {
  args: { rows: [], loading: true },
};

/** A list the API refused: the error, and the button that asks again. */
export const Error: Story = {
  args: { rows: [], error: 'Could not list apiextensions.crossplane.io/v1 CompositeResourceDefinitions: 403 Forbidden' },
};

/** A cluster whose only definitions are `LegacyCluster` ones: nothing to list, and the reason named. */
export const EmptyWithSkippedLegacyCluster: Story = {
  args: {
    rows: [],
    skippedLegacyCluster: [
      { name: 'legacypostgresqls.example.org', group: 'example.org', kind: 'LegacyPostgreSQL' },
      { name: 'oldbuckets.example.org' },
    ] satisfies SkippedDefinition[],
  },
};

/** A cluster with no composite resource definition at all. */
export const Empty: Story = {
  args: { rows: [] },
};
