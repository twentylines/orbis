import type { AppUrn } from '@runtipi/common/types';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { DockerService } from '../docker.service';

describe('DockerService', () => {
  let dockerService: DockerService;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [DockerService],
    })
      .useMocker(mock)
      .compile();

    dockerService = moduleRef.get(DockerService);
  });

  it('should be defined', () => {
    expect(dockerService).toBeDefined();
  });
});

describe('base compose arguments', () => {
  it('respects user overrides and explicit image updates', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const crypto = await import('node:crypto');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'compose-args-'));
    try {
      const dataDir = root;
      const appUrn = 'app:store' as AppUrn;
      const imageDir = path.join(root, 'state', 'time-machine', 'image-pins');
      await fs.mkdir(imageDir, { recursive: true, mode: 0o700 });
      const tx = crypto.randomUUID();
      const guard = path.join(imageDir, `${crypto.createHash('sha256').update(appUrn).digest('hex')}.update.json`);
      await fs.writeFile(guard, JSON.stringify({ version: 1, appUrn, id: tx, phase: 'prepared' }), { mode: 0o600 });
      const files = {
        getAppEnv: async () => ({ path: '/app.env' }),
        getUserEnv: async () => ({ path: '/user.env', content: 'x' }),
        getGeneratedDockerComposeYaml: async () => ({ path: '/generated.yml' }),
        getUserComposeFile: async () => ({ path: '/user.yml', content: 'x' }),
      };
      let enabled = true;
      const service = new DockerService(
        {} as never,
        { get: () => ({ dataDir }) } as never,
        files as never,
        { getApp: async () => ({ app: { userConfigEnabled: enabled } }) } as never,
      );
      vi.spyOn(service, 'readAppImagePins').mockResolvedValue({ pins: {} as never, path: '/images.json' });
      const ordinary = await service.getBaseComposeArgsApp(appUrn, { imagePinUpdate: tx });
      expect(ordinary.args).toContain('/user.yml');
      expect(ordinary.args).toContain('/images.json');
      enabled = false;
      const update = await service.getBaseComposeArgsApp(appUrn, { imagePins: 'explicit-update', imagePinUpdate: tx });
      expect(update.args).not.toContain('/user.yml');
      expect(update.args).not.toContain('/images.json');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('an app log', () => {
  it('is cut to its newest whole lines when it is too long', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'compose-logs-'));
    try {
      const service = new DockerService({} as never, {} as never, {} as never, {} as never);
      vi.spyOn(service, 'getBaseComposeArgsApp').mockResolvedValue({ args: [] } as never);
      vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
      const answer = (script: string) => fs.writeFile(path.join(root, 'docker-compose'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      await answer('seq 1 100000');
      const long = await service.getLogsSnapshot(1000, 'app:store' as AppUrn);
      expect(long.truncated).toBe(true);
      expect(long.text.length).toBeLessThanOrEqual(256 * 1024);
      expect(long.text).toMatch(/^\d{5}\n/);
      expect(long.text.endsWith('99999\n100000\n')).toBe(true);
      await answer('echo ready');
      expect(await service.getLogsSnapshot(10, 'app:store' as AppUrn)).toEqual({ text: 'ready\n', truncated: false });
      await answer('exit 1');
      await expect(service.getLogsSnapshot(10, 'app:store' as AppUrn)).rejects.toThrow('could not be read');
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
