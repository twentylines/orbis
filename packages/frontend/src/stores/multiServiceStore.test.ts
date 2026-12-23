import { convertLegacyToYaml } from '@runtipi/common/schemas/utils/convert-legacy-schema';
import { parse, stringify } from 'yaml';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMultiServiceStore } from './multiServiceStore';

vi.mock('react-hot-toast', () => ({
  default: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

describe('multiServiceStore', () => {
  let store = createMultiServiceStore();
  beforeEach(() => {
    store = createMultiServiceStore();
  });

  const snapshot = () => {
    const { services, composeExtras, activeService, isDirty } = store.getState();
    return structuredClone({ services, composeExtras, activeService, isDirty });
  };

  it('keeps the selected service and the saved options while services are added and removed', () => {
    store.setState({
      services: [
        { _id: 'web-stable', name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80 },
        { _id: 'worker-stable', name: 'worker', image: 'alpine:3.22', isMain: false },
      ],
      composeExtras: { volumes: { saved_data: null } },
    });
    const { services, composeExtras } = snapshot();
    const actions = store.getState();

    actions.addService();
    expect(snapshot()).toMatchObject({ activeService: 2, isDirty: false, composeExtras });
    expect(snapshot().services.slice(0, 2)).toEqual(services);
    expect(snapshot().services[2]).toMatchObject({ name: 'service-3', image: '', isMain: false });
    expect(snapshot().services[2]?._id).toMatch(/^service-/);

    actions.removeService(1);
    expect(snapshot().activeService).toBe(1);
    actions.setActiveService(0);
    actions.removeService(1);
    expect(snapshot()).toMatchObject({ activeService: 0, services: [services[0]], composeExtras });
    actions.removeService(0);
    expect(snapshot().services).toHaveLength(1);
  });

  it('preserves root-level volumes when YAML is saved and rebuilt from store state', () => {
    store.getState().updateFromYaml(
      parse(`x-runtipi:
  schema_version: 2
services:
  dockhand:
    image: fnsys/dockhand:latest
    restart: unless-stopped
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - dockhand_data:/app/data
    x-runtipi:
      internal_port: "3000"
      is_main: true
volumes:
  dockhand_data:
`),
    );

    const { services, composeExtras } = store.getState();
    const rebuiltYaml = {
      ...convertLegacyToYaml({
        schemaVersion: 2,
        services: services.map(({ _id, ...service }) => service),
      }),
      ...composeExtras,
    };

    expect(rebuiltYaml).toMatchObject({
      services: {
        dockhand: {
          image: 'fnsys/dockhand:latest',
        },
      },
      volumes: {
        dockhand_data: null,
      },
    });
    expect(stringify(rebuiltYaml, { nullStr: '' })).toContain(`volumes:
  dockhand_data:
`);
  });

  it.each([
    { profiles: ['worker'] },
    { env_file: [{ path: './settings.env', required: false }] },
    { networks: { private: { aliases: ['app-worker'] } } },
    { ports: [{ target: 80, published: 8080, protocol: 'tcp' }] },
    { volumes: [{ type: 'volume', source: 'app-data', target: '/data', volume: { nocopy: true } }] },
    { healthcheck: { disable: true } },
    { ports: ['8080:80'] },
  ])('keeps source-only service options outside of the form for %j', (options) => {
    const before = snapshot();
    const source = {
      services: { web: { image: 'nginx:alpine', 'x-runtipi': { is_main: true }, ...options } },
      'x-runtipi': { schema_version: 2 },
    };
    expect(store.getState().updateFromYaml(source)).toBe('yaml-only');
    expect(snapshot()).toEqual(before);
  });

  it('keeps architecture overrides in the YAML source', () => {
    const before = snapshot();
    const source = {
      services: { web: { image: 'nginx:alpine', 'x-runtipi': { is_main: true } } },
      'x-runtipi': {
        schema_version: 2,
        overrides: [{ architecture: 'arm64', services: { web: { image: 'nginx:alpine', profiles: ['worker'] } } }],
      },
    };
    expect(store.getState().updateFromYaml(source)).toBe('yaml-only');
    expect(snapshot()).toEqual(before);
  });

  it('selects a service that is still there when Compose removes the selected one', () => {
    store.getState().addService();
    expect(store.getState().activeService).toBe(1);
    store.getState().updateFromJson([{ name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80 }], {});
    expect(store.getState().activeService).toBe(0);
  });
});
