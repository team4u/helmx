/**
 * Node-daemon OS startup service binding over `@helmx/env-io`'s `os-service.ts`.
 */
import { pickDefinedFields } from '@helmx/protocol'
import { join } from 'node:path';
import {
  getOsServiceStatus,
  installOsService,
  renderServiceSpec as renderOsServiceSpec,
  uninstallOsService,
  type OsServiceProfile,
  type OsServiceStatus,
  type ServiceOperationOptions,
  type ServiceOperationResult,
  type ServiceSpec,
} from '@helmx/env-io';

export type { LinuxUnitState, OsServiceProfile, ServiceExec, ServiceOperationOptions, ServiceOperationResult, ServiceSpec } from '@helmx/env-io';
export { defaultServiceExec, isLinuxUnitCrashed, readLinuxServiceLogs, readLinuxUnitState } from '@helmx/env-io';
export type NodeServiceStatus = OsServiceStatus;
export interface NodeServiceSpecOptions extends ServiceOperationOptions { hubUrl?: string; }

const nodeServiceProfile = (dataDir: string, hubUrl?: string): OsServiceProfile => ({
  darwinLabel: 'ai.helmx.node',
  linuxUnit: 'helmx-node.service',
  winTask: 'HelmxNode',
  description: 'Helmx Node Daemon',
  cliArgs: ['start', '--data-dir', dataDir, ...(hubUrl ? ['--hub', hubUrl] : [])],
  logPath: join(dataDir, 'node.log'),
});

export function renderServiceSpec(options: NodeServiceSpecOptions & { cliEntryPath: string; dataDir: string }): ServiceSpec {
  return renderOsServiceSpec({
    ...pickDefinedFields(options, 'platform', 'nodePath', 'envPath', 'serviceHome'),
    cliEntryPath: options.cliEntryPath,
    dataDir: options.dataDir,
    profile: nodeServiceProfile(options.dataDir, options.hubUrl),
  });
}

export const installNodeService = (cliEntryPath: string, dataDir: string, options: NodeServiceSpecOptions = {}): Promise<ServiceOperationResult> => {
  const { hubUrl, ...rest } = options;
  return installOsService(cliEntryPath, dataDir, nodeServiceProfile(dataDir, hubUrl), rest);
};

export const uninstallNodeService = (cliEntryPath: string, dataDir: string, options: ServiceOperationOptions = {}): Promise<ServiceOperationResult> =>
  uninstallOsService(cliEntryPath, dataDir, nodeServiceProfile(dataDir), options);

export const getNodeServiceStatus = (cliEntryPath: string, dataDir: string, options: ServiceOperationOptions = {}): Promise<NodeServiceStatus> =>
  getOsServiceStatus(cliEntryPath, dataDir, nodeServiceProfile(dataDir), options);
