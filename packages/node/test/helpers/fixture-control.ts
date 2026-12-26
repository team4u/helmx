import { sleep } from '@helmx/test-kit';
import { controlEndpoint, createControlServer } from '@helmx/env-io';

export const fixtureEndpoint = (dataDir: string, instanceId: string): string =>
  controlEndpoint(dataDir, instanceId, 'helmx-node-fixture');

export async function startFixtureControl(options: {
  dataDir: string;
  instanceId: string;
  statusVersion?: string;
  slowStopMs?: number;
  upgradeResult?: Record<string, unknown> | null;
  endpointOverride?: string;
}): Promise<{ endpoint: string; stopped(): boolean; close(): Promise<void> }> {
  const endpoint = options.endpointOverride ?? fixtureEndpoint(options.dataDir, options.instanceId);
  let stoppedFlag = false;
  let state = 'registered';
  const server = createControlServer({
    endpoint, instanceId: options.instanceId,
    onStatus: () => ({ pid: process.pid, state, version: options.statusVersion }),
    async onStop() {
      await sleep(options.slowStopMs ?? 0);
      stoppedFlag = true;
    },
    async onUpgrade() {
      state = 'starting';
      return options.upgradeResult === null ? undefined : options.upgradeResult ?? { foo: 'bar' };
    },
  });
  await server.listening;
  return { endpoint, stopped: () => stoppedFlag, close: server.close };
}
