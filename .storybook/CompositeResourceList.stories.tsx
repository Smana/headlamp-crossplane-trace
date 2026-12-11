import type { Meta, StoryObj } from '@storybook/react-vite';
import failingManaged from '../fixtures/failing-managed.json';
import healthy from '../fixtures/healthy.json';
import missingRef from '../fixtures/missing-ref.json';
import { buildTrace } from '../src/trace/build';
import { rollup } from '../src/trace/rollup';
import type { K8sEvent, K8sObject } from '../src/trace/types';
import { CompositeResourceListView } from '../src/xr/list';
import { compositeRow, type CompositeRow } from '../src/xr/rows';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

/** The row of the composite of a fixture. */
function rowOf(fixture: Fixture): CompositeRow {
  const root = fixture.objects.find((object) => object.kind === 'App') ?? fixture.objects[0];
  return compositeRow(rollup(buildTrace(root, fixture.objects, fixture.events)));
}

/**
 * The same composite as the three fixtures capture it: healthy, with a failing
 * Deployment, and with a missing HTTPRoute. The scenario is added to each
 * name, since the three captures share one `demo-app`.
 */
function rowsOfAllFixtures(): CompositeRow[] {
  const scenarios: [string, Fixture][] = [
    ['healthy', healthy],
    ['failing-managed', failingManaged],
    ['missing-ref', missingRef],
  ];
  return scenarios.map(([scenario, fixture]) => {
    const row = rowOf(fixture);
    return { ...row, id: `${row.id}#${scenario}`, name: `${row.name} (${scenario})` };
  });
}

const meta = {
  title: 'Crossplane Trace/CompositeResourceList',
  component: CompositeResourceListView,
} satisfies Meta<typeof CompositeResourceListView>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { rows: rowsOfAllFixtures() },
};

export const Healthy: Story = {
  args: { rows: [rowOf(healthy)] },
};

export const FailingManaged: Story = {
  args: { rows: [rowOf(failingManaged)] },
};

export const MissingRef: Story = {
  args: { rows: [rowOf(missingRef)] },
};
