import type { StorybookConfig } from '@storybook/react-vite';

const config: StorybookConfig = {
  // Paths are relative to this directory.
  stories: ['*.stories.@(ts|tsx)'],
  framework: {
    name: '@storybook/react-vite',
    options: {},
  },
};

export default config;
