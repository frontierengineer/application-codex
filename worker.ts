import type { WorkerRegistration } from '../application';
import { createCodexRuntime } from './src/runtime.ts';

export const registration = {
  runtime: {
    mount(context) {
      return createCodexRuntime(context);
    },
  },
} satisfies WorkerRegistration;
