import { bindings, defineConfig } from 'cf/config';
import * as entrypoint from './src/worker.mjs' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'railpulse',
    entrypoint,
    compatibilityDate: '2026-12-14',
    observability: {
      enabled: true,
      headSamplingRate: 1,
      traces: {
        enabled: true,
        headSamplingRate: 1,
      },
      issues: {
        enabled: true,
      },
    },
    env: {
      ASSETS: bindings.assets(),
    },
  },
});
