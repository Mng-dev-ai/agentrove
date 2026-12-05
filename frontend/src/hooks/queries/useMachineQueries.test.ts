import { describe, expect, it } from 'vitest';
import { MACHINE_CAPABILITY_KEYS } from '@/test/fixtures';
import machineCapabilities from '@/test/machineCapabilities.json';

describe('backend machine capability fixture', () => {
  it('lists exactly the names in the MachineCapability union, once each', () => {
    expect(new Set(machineCapabilities).size).toBe(machineCapabilities.length);
    expect([...machineCapabilities].sort()).toEqual(Object.keys(MACHINE_CAPABILITY_KEYS).sort());
  });
});
