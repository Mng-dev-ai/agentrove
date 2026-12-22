import { queryClient } from '@/lib/queryClient';
import { apiClient, disposeMachineClient } from '@/lib/api';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { getMachine, useMachineStore } from '@/store/machineStore';
import {
  checkMachine,
  dropMachineAccess,
  fetchInstanceId,
  probeOrigin,
  storeMachineAccess,
} from '@/services/machineSession';
import { MachineVaultError, machineVault } from '@/services/machineVault';
import {
  chatMachineId,
  claimRemovedMachineOrigins,
  recordRemovedMachine,
} from '@/store/machineOrigin';
import { useElicitationStore } from '@/store/elicitationStore';
import { usePermissionStore } from '@/store/permissionStore';
import { useStreamStore } from '@/store/streamStore';
import { parsePairingLink } from '@/utils/machineUrl';
import { isDesktopApp } from '@/utils/platform';
import type { Machine } from '@/types/machine.types';

export type PairFailure =
  | { kind: 'invalid_link' }
  | { kind: 'not_https' }
  | { kind: 'origin_blocked'; origin: string }
  | { kind: 'unreachable'; origin: string }
  | { kind: 'tls'; origin: string }
  | { kind: 'different_server'; origin: string }
  | { kind: 'own_server' }
  | { kind: 'duplicate'; name: string }
  | { kind: 'unpaired_duplicate'; machineId: string; name: string }
  | { kind: 'keychain'; message: string }
  | { kind: 'other'; message: string };

export class PairError extends Error {
  failure: PairFailure;

  constructor(failure: PairFailure) {
    super(failure.kind);
    this.name = 'PairError';
    this.failure = failure;
  }
}

export type PairRequest =
  | { mode: 'add'; name: string; link: string }
  | { mode: 'repair'; machineId: string; link: string };

function deviceName(): string {
  return isDesktopApp() ? 'AgentRove Desktop' : `Browser on ${window.location.host}`;
}

function vaultFailure(error: unknown, origin: string): PairFailure {
  if (!(error instanceof MachineVaultError)) {
    return { kind: 'other', message: error instanceof Error ? error.message : String(error) };
  }
  switch (error.code) {
    case 'invalid_link':
      return { kind: 'invalid_link' };
    case 'tls':
      return { kind: 'tls', origin };
    case 'unreachable':
      return { kind: 'unreachable', origin };
    case 'keychain_unavailable':
      return { kind: 'keychain', message: error.message };
    default:
      return { kind: 'other', message: error.message };
  }
}

export async function pairMachine(request: PairRequest): Promise<Machine> {
  const link = parsePairingLink(request.link);
  if (!link.ok) {
    throw new PairError({ kind: link.reason === 'not_https' ? 'not_https' : 'invalid_link' });
  }
  const { origin, secret } = link;
  const existing = request.mode === 'repair' ? getMachine(request.machineId) : undefined;
  if (request.mode === 'repair' && !existing) {
    throw new PairError({ kind: 'other', message: 'This machine was removed' });
  }

  const probe = await probeOrigin(origin);
  if (probe.kind === 'origin_blocked') throw new PairError({ kind: 'origin_blocked', origin });
  if (probe.kind === 'unreachable') {
    throw new PairError({ kind: probe.tls ? 'tls' : 'unreachable', origin });
  }

  const instanceId = await fetchInstanceId(origin);
  if (!instanceId) throw new PairError({ kind: 'unreachable', origin });
  const local = await apiClient.get<{ instance_id: string }>('/instance');
  if (local?.instance_id === instanceId) throw new PairError({ kind: 'own_server' });
  if (
    existing &&
    (existing.pairing ? existing.pairing.instanceId !== instanceId : existing.url !== origin)
  ) {
    throw new PairError({ kind: 'different_server', origin });
  }
  const duplicate = useMachineStore
    .getState()
    .machines.find(
      (machine) =>
        machine.id !== existing?.id &&
        (machine.pairing ? machine.pairing.instanceId === instanceId : machine.url === origin),
    );
  if (duplicate) {
    throw new PairError(
      duplicate.pairing
        ? { kind: 'duplicate', name: duplicate.name }
        : { kind: 'unpaired_duplicate', machineId: duplicate.id, name: duplicate.name },
    );
  }

  const machineId = existing?.id ?? crypto.randomUUID();
  let paired;
  try {
    paired = await machineVault.pair(machineId, origin, secret, deviceName());
  } catch (error) {
    throw new PairError(vaultFailure(error, origin));
  }
  if (paired.instance_id !== instanceId) {
    await machineVault.unpair(machineId, paired.device_id).catch(() => undefined);
    throw new PairError({ kind: 'different_server', origin });
  }

  storeMachineAccess(machineId, paired);
  const pairedFields = {
    url: origin,
    pairing: {
      instanceId: paired.instance_id,
      deviceId: paired.device_id,
      pairedAt: new Date().toISOString(),
    },
  };
  const store = useMachineStore.getState();
  if (existing) {
    store.updateMachine(machineId, pairedFields);
  } else if (request.mode === 'add') {
    store.addMachine({ id: machineId, name: request.name.trim(), ...pairedFields });
    claimRemovedMachineOrigins(machineId, [{ instanceId: paired.instance_id }, { url: origin }]);
  }
  void queryClient.invalidateQueries({ queryKey: queryKeys.machine.all(machineId) });
  await checkMachine(machineId);
  return getMachine(machineId)!;
}

async function releaseMachineSession(machine: Machine, revoke: boolean): Promise<boolean> {
  let revoked = !machine.pairing;
  try {
    if (machine.pairing && revoke) {
      revoked = (await machineVault.unpair(machine.id, machine.pairing.deviceId)).revoked;
    } else {
      await machineVault.forget(machine.id);
    }
  } catch {
    revoked = false;
  }
  // No status answer can settle a removed machine's running entries. Dropped before the client:
  // each removal makes the stream feed look up the clients of the chats still attached.
  const { activeStreamMetadata, removeStreamMetadata } = useStreamStore.getState();
  for (const { chatId } of activeStreamMetadata) {
    if (chatMachineId(chatId) !== machine.id) continue;
    removeStreamMetadata(chatId);
    usePermissionStore.getState().clearPermissionRequests(chatId);
    useElicitationStore.getState().clearElicitationRequests(chatId);
  }
  dropMachineAccess(machine.id);
  disposeMachineClient(machine.id);
  return revoked;
}

export async function removeMachine(machineId: string): Promise<{ revoked: boolean }> {
  const machine = getMachine(machineId);
  if (!machine) return { revoked: true };
  const online = useMachineStore.getState().connections[machineId]?.status === 'online';
  await queryClient.cancelQueries({ queryKey: queryKeys.machine.all(machineId) });

  const revoked = await releaseMachineSession(machine, online);
  recordRemovedMachine(
    machineId,
    machine.pairing ? { instanceId: machine.pairing.instanceId } : { url: machine.url },
  );
  useMachineStore.getState().removeMachine(machineId);
  queryClient.removeQueries({ queryKey: queryKeys.machine.all(machineId) });
  return { revoked };
}

async function releaseMachinesRemovedElsewhere(): Promise<void> {
  const before = useMachineStore.getState().machines;
  await useMachineStore.persist.rehydrate();
  const remaining = new Set(useMachineStore.getState().machines.map((machine) => machine.id));
  await Promise.all(
    before
      .filter((machine) => !remaining.has(machine.id))
      .map((machine) => releaseMachineSession(machine, true)),
  );
}

export function followMachinesFromOtherTabs(): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === useMachineStore.persist.getOptions().name) {
      void releaseMachinesRemovedElsewhere();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
