import type { Meta, StoryObj } from '@storybook/react-vite';

/** Stands in for the composite resource list until the UI in src/xr/ lands. */
function Placeholder() {
  return <p>Crossplane Trace: the UI arrives in a later slice.</p>;
}

const meta = {
  title: 'Crossplane Trace/Placeholder',
  component: Placeholder,
} satisfies Meta<typeof Placeholder>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};
