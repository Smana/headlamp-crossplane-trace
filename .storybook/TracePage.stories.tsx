import type { Meta, StoryObj } from '@storybook/react-vite';
import failingManaged from '../fixtures/failing-managed.json';
import healthy from '../fixtures/healthy.json';
import missingRef from '../fixtures/missing-ref.json';
import { buildTrace } from '../src/trace/build';
import { rollup, type TraceRollup } from '../src/trace/rollup';
import type { K8sEvent, K8sObject } from '../src/trace/types';
import { TraceView } from '../src/xr/trace';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

/** The rolled-up trace of the composite of a fixture. */
function traceOf(fixture: Fixture): TraceRollup {
  const root = fixture.objects.find((object) => object.kind === 'App') ?? fixture.objects[0];
  return rollup(buildTrace(root, fixture.objects, fixture.events));
}

const meta = {
  title: 'Crossplane Trace/TracePage',
  component: TraceView,
  parameters: {
    layout: 'padded',
  },
  argTypes: {
    onBack: { table: { disable: true } },
  },
} satisfies Meta<typeof TraceView>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Healthy: Story = {
  args: { trace: traceOf(healthy) },
};

export const FailingManaged: Story = {
  args: { trace: traceOf(failingManaged) },
};

export const MissingRef: Story = {
  args: { trace: traceOf(missingRef) },
};
