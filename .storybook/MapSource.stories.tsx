import type { Meta, StoryObj } from '@storybook/react-vite';
import failingManaged from '../fixtures/failing-managed.json';
import healthy from '../fixtures/healthy.json';
import missingRef from '../fixtures/missing-ref.json';
import { buildTrace } from '../src/trace/build';
import { rollup } from '../src/trace/rollup';
import type { K8sEvent, K8sObject } from '../src/trace/types';
import { MapGraphOverview } from '../src/map/overview';
import { buildMapGraph, type CrossplaneMapGraph } from '../src/map/source';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

/** The map graph of the composite of a fixture. */
function graphOf(fixture: Fixture): CrossplaneMapGraph {
  const root = fixture.objects.find((object) => object.kind === 'App') ?? fixture.objects[0];
  return buildMapGraph([rollup(buildTrace(root, fixture.objects, fixture.events))]);
}

/** The graph as the map source builds it for Headlamp, drawn as a topology diagram. */
const meta = {
  title: 'Crossplane Trace/MapSource',
  component: MapGraphOverview,
} satisfies Meta<typeof MapGraphOverview>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Healthy: Story = {
  args: { graph: graphOf(healthy) },
};

export const FailingManaged: Story = {
  args: { graph: graphOf(failingManaged) },
};

export const MissingRef: Story = {
  args: { graph: graphOf(missingRef) },
};
