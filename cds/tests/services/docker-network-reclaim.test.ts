import { describe, expect, it, vi } from 'vitest';
import type { IShellExecutor } from '../../src/types.js';
import { ObservationExecutionError } from '../../src/services/isolated-shell-executor.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import {
  cleanupUnusedBranchNetworks,
  ensureDockerNetworkWithReclaim,
  isDockerNetworkAddressPoolExhausted,
} from '../../src/services/docker-network-reclaim.js';

describe('docker network reclaim', () => {
  it('rechecks an existing network without acquiring an operation slot or creating a network', async () => {
    vi.useFakeTimers();
    try {
      const exec = vi.fn<IShellExecutor['exec']>()
        .mockRejectedValueOnce(new ObservationExecutionError('capacity'))
        .mockResolvedValue({ stdout: '[]', stderr: '', exitCode: 0 });
      const result = ensureDockerNetworkWithReclaim({ exec }, 'cds-proj-prd-agent', {
        inspectTimeoutMs: 700, deploymentCheck: true,
      });
      const completed = expect(result).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(500);
      await completed;
      expect(exec.mock.calls).toEqual(Array.from({ length: 2 }, () => [
        'docker network inspect cds-proj-prd-agent',
        { timeout: 700, executionLane: 'observation', executionPurpose: 'deployment-check' },
      ]));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not create a network when the Docker daemon did not confirm its absence', async () => {
    const exec = vi.fn<IShellExecutor['exec']>()
      .mockResolvedValue({ stdout: '', stderr: 'Cannot connect to the Docker daemon', exitCode: 1 });
    await expect(ensureDockerNetworkWithReclaim({ exec }, 'cds-proj-prd-agent', { deploymentCheck: true }))
      .rejects.toThrow('部署所需的网络状态暂未确认，请稍后重新部署。');
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('creates a network when the deployment check confirms it is missing', async () => {
    const exec = vi.fn<IShellExecutor['exec']>()
      .mockResolvedValueOnce({ stdout: '[]', stderr: 'Error response from daemon: network cds-proj-prd-agent not found', exitCode: 1 })
      .mockResolvedValueOnce({ stdout: 'network-id', stderr: '', exitCode: 0 });
    await ensureDockerNetworkWithReclaim({ exec }, 'cds-proj-prd-agent', { deploymentCheck: true });
    expect(exec).toHaveBeenNthCalledWith(1, 'docker network inspect cds-proj-prd-agent',
      { executionLane: 'observation', executionPurpose: 'deployment-check' });
    expect(exec).toHaveBeenNthCalledWith(2, 'docker network create cds-proj-prd-agent', undefined);
  });

  it('detects Docker default address pool exhaustion', () => {
    expect(isDockerNetworkAddressPoolExhausted({
      stdout: '',
      stderr: 'Error response from daemon: all predefined address pools have been fully subnetted',
      exitCode: 1,
    })).toBe(true);
    expect(isDockerNetworkAddressPoolExhausted({ stdout: '', stderr: 'No such network', exitCode: 1 })).toBe(false);
  });

  it('reclaims unused branch networks and retries project network creation', async () => {
    const shell = new MockShellExecutor();
    let createAttempts = 0;

    shell.addResponsePattern(/^docker network inspect cds-proj-prd-agent$/, () => ({
      stdout: '',
      stderr: 'No such network',
      exitCode: 1,
    }));
    shell.addResponsePattern(/^docker network create cds-proj-prd-agent$/, () => {
      createAttempts += 1;
      if (createAttempts === 1) {
        return {
          stdout: '',
          stderr: 'Error response from daemon: all predefined address pools have been fully subnetted',
          exitCode: 1,
        };
      }
      return { stdout: 'network-id', stderr: '', exitCode: 0 };
    });
    shell.addResponsePattern(/docker network ls --format '\{\{\.Name\}\}'/, () => ({
      stdout: [
        'cds-br-empty',
        'cds-br-stopped',
        'cds-br-running',
        'cds-proj-empty',
        'cds-proj-busy',
        'cds-proj-prd-agent',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-br-empty'/, () => ({
      stdout: '{}',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-br-stopped'/, () => ({
      stdout: JSON.stringify({ stoppedcid: { Name: 'stopped' } }),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-br-running'/, () => ({
      stdout: JSON.stringify({ runningcid: { Name: 'running' } }),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-proj-empty'/, () => ({
      stdout: '{}',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-proj-busy'/, () => ({
      stdout: JSON.stringify({ projectcid: { Name: 'project-busy' } }),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker inspect --format='\{\{\.Id\}\} \{\{\.State\.Running\}\}' 'stoppedcid'/, () => ({
      stdout: 'stoppedcid false\n',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker inspect --format='\{\{\.Id\}\} \{\{\.State\.Running\}\}' 'runningcid'/, () => ({
      stdout: 'runningcid true\n',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network disconnect -f 'cds-br-stopped' 'stoppedcid'/, () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network rm 'cds-br-empty'/, () => ({ stdout: 'cds-br-empty', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/docker network rm 'cds-br-stopped'/, () => ({ stdout: 'cds-br-stopped', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/docker network rm 'cds-proj-empty'/, () => ({ stdout: 'cds-proj-empty', stderr: '', exitCode: 0 }));

    await ensureDockerNetworkWithReclaim(shell, 'cds-proj-prd-agent');

    expect(createAttempts).toBe(2);
    expect(shell.commands.some((cmd) => cmd.includes("docker network rm 'cds-br-empty'"))).toBe(true);
    expect(shell.commands.some((cmd) => cmd.includes("docker network disconnect -f 'cds-br-stopped' 'stoppedcid'"))).toBe(true);
    expect(shell.commands.some((cmd) => cmd.includes("docker network rm 'cds-br-stopped'"))).toBe(true);
    expect(shell.commands.some((cmd) => cmd.includes("docker network rm 'cds-br-running'"))).toBe(false);
    expect(shell.commands.some((cmd) => cmd.includes("docker network rm 'cds-proj-empty'"))).toBe(true);
    expect(shell.commands.some((cmd) => cmd.includes("docker network rm 'cds-proj-busy'"))).toBe(false);
    expect(shell.commands.some((cmd) => cmd.includes('docker network rm cds-proj-prd-agent'))).toBe(false);
  });

  it('reports cleanup counts for empty and stopped-only CDS networks', async () => {
    const shell = new MockShellExecutor();
    shell.addResponsePattern(/docker network ls --format '\{\{\.Name\}\}'/, () => ({
      stdout: ['bridge', 'cds-br-empty', 'cds-br-stopped', 'cds-br-running', 'cds-proj-empty', 'cds-proj-busy'].join('\n'),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-br-empty'/, () => ({
      stdout: '{}',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-br-stopped'/, () => ({
      stdout: JSON.stringify({ stoppedcid: { Name: 'stopped' } }),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-br-running'/, () => ({
      stdout: JSON.stringify({ runningcid: { Name: 'running' } }),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-proj-empty'/, () => ({
      stdout: '{}',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network inspect --format='\{\{json \.Containers\}\}' 'cds-proj-busy'/, () => ({
      stdout: JSON.stringify({ projectcid: { Name: 'project-busy' } }),
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker inspect --format='\{\{\.Id\}\} \{\{\.State\.Running\}\}' 'stoppedcid'/, () => ({
      stdout: 'stoppedcid false\n',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker inspect --format='\{\{\.Id\}\} \{\{\.State\.Running\}\}' 'runningcid'/, () => ({
      stdout: 'runningcid true\n',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network disconnect -f 'cds-br-stopped' 'stoppedcid'/, () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }));
    shell.addResponsePattern(/docker network rm 'cds-br-empty'/, () => ({ stdout: 'cds-br-empty', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/docker network rm 'cds-br-stopped'/, () => ({ stdout: 'cds-br-stopped', stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/docker network rm 'cds-proj-empty'/, () => ({ stdout: 'cds-proj-empty', stderr: '', exitCode: 0 }));

    await expect(cleanupUnusedBranchNetworks(shell)).resolves.toEqual({
      inspected: 5,
      removed: 3,
      detached: 1,
    });
    expect(shell.commands.some((cmd) => cmd.includes("docker network rm 'cds-proj-busy'"))).toBe(false);
  });
});
