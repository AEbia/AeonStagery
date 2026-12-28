/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePerformancePackageEditor } from '../ui/live2d/resources/usePerformancePackageEditor';
import type { PerformancePackageDraftEntry } from '../services/live2d/PerformancePackageAuthoring';

vi.mock('../ui/context/AppContext', () => ({ useOptionalApp: () => app }));
const session = { state: { schemaVersion: 1, packages: [], modelOwners: {} }, manifests: [], diagnostics: [] };
const app = { services: { performancePackages: { subscribe: () => () => {}, getRevision: () => 0, createReadSession: async () => session } } };
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([{ packageCount: 1, entryCount: 7000 }, { packageCount: 10, entryCount: 7000 }, { packageCount: 1, entryCount: 70000 }])
('does not read unchanged resource payloads while typing with $packageCount open $entryCount-entry drafts', async ({ packageCount, entryCount }) => {
  const { result } = renderHook(() => usePerformancePackageEditor());
  await waitFor(() => expect(result.current.current).toBeDefined());
  const payloadReads = Array.from({ length: packageCount }, () => 0);
  for (let pkg = 0; pkg < packageCount; pkg++) {
    if (pkg) act(() => result.current.create());
    const entries: PerformancePackageDraftEntry[] = Array.from({ length: entryCount }, (_, i) => ({
      id: `entry.${i}`, kind: 'motion', sourceKey: `cast/haru/motion${i}`, owner: 'haru',
      get description() { payloadReads[pkg]++; return '挥手打招呼，适合日常对话。'.repeat(8); },
      source: { kind: 'model', model: '/models/haru/model.model3.json', resourceId: `motion-${i}` },
    }));
    act(() => result.current.update({ ...result.current.current!, name: `Package ${pkg}`, roles: [{ name: 'haru' }], entries }));
  }
  payloadReads.fill(0);
  const times: number[] = [];
  for (let i = 0; i < 50; i++) {
    const current = result.current.current!;
    const start = performance.now();
    act(() => result.current.update({ ...current, entries: current.entries.map((entry, index) => index === entryCount - 1 ? { ...entry, description: `用途 ${i}` } : entry) }, `description:entry.${entryCount - 1}`));
    times.push(performance.now() - start);
  }
  const sorted = times.slice().sort((a, b) => a - b);
  if (process.env.AEON_PACKAGE_HISTORY_BENCH === '1') process.stdout.write(JSON.stringify({ packageCount, entriesPerPackage: entryCount, edits: 50, meanMs: times.reduce((a, b) => a + b, 0) / times.length, p95Ms: sorted[47], payloadReads }) + '\n');
  expect(payloadReads.slice(0, -1).every(count => count === 0)).toBe(true);
  expect(payloadReads.at(-1)!).toBeLessThanOrEqual(50 * 10);
});
