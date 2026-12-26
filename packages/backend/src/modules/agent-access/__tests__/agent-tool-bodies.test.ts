import 'reflect-metadata';
import { AppController } from '@/app.controller';
import { AppLifecycleController } from '@/modules/app-lifecycle/app-lifecycle.controller';
import { BackupsController } from '@/modules/backups/backups.controller';
import { CustomAppController } from '@/modules/custom-apps/custom-apps.controller';
import { DockerAppsController } from '@/modules/docker-apps/docker-apps.controller';
import { LinksController } from '@/modules/links/links.controller';
import { MarketplaceController } from '@/modules/marketplace/marketplace.controller';
import { UserConfigController } from '@/modules/user-config/user-config.controller';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { fromPartial } from '@total-typescript/shoehorn';
import { type ArkDto, ArkValidationPipe } from 'nestjs-arktype';
import { expect, it, vi } from 'vitest';
import { AgentApi } from '../agent-api';
import { planOf } from '../agent-effects';
import { checkInput } from '../agent-input';
import { agentTools } from '../agent-tools';

const controllers = [
  AppController,
  AppLifecycleController,
  BackupsController,
  CustomAppController,
  DockerAppsController,
  LinksController,
  MarketplaceController,
  UserConfigController,
];

/** The type that the real route checks a body with. */
const bodyTypes = controllers.flatMap((controller) =>
  Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
    const handler: unknown = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value;
    if (typeof handler !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, handler)) return [];
    const route = [Reflect.getMetadata(PATH_METADATA, controller), Reflect.getMetadata(PATH_METADATA, handler)]
      .flatMap((part) => String(part ?? '').split('/'))
      .filter(Boolean)
      .map((part) => (part.startsWith(':') ? '[^/]+' : part))
      .join('/');
    const types = (Reflect.getMetadata('design:paramtypes', controller.prototype, name) ?? []) as Partial<ArkDto>[];
    const body = types.find((one) => one?.isArkDto);
    return body ? [{ verb: RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)], route: new RegExp(`^/api/${route}$`), body }] : [];
  }),
);

const app = 'demo:store';
const id = 'a'.repeat(64);
const answers: Record<string, unknown> = {
  [`/api/apps/${app}`]: {
    app: { id: 7, createdAt: 5, status: 'running', version: 1, openPort: true, port: 8080, config: { USERNAME: 'me' } },
    info: { urn: app, name: 'Demo', version: '1.0', port: 8080, form_fields: [{ env_variable: 'USERNAME', type: 'text', label: 'Name' }] },
    metadata: { latestVersion: 2 },
  },
  '/api/app-context': { userSettings: {} },
  '/api/marketplace/all': { appStores: [{ slug: 'mine', name: 'mine', url: 'https://git.test/apps', enabled: true }] },
  '/api/links': { links: [{ id: 1, title: 'Old', url: 'https://a.test', isVisibleOnGuestDashboard: false }] },
  '/api/docker-apps': { apps: [{ id, name: 'Web', powerKey: id, containers: [{ id, name: 'web' }] }] },
  [`/api/user-config/${app}`]: { dockerCompose: null, appEnv: null, isEnabled: true },
};
const target = { app, id: 7, createdAt: 5 };
const compose = `
services:
  web:
    image: nginx:1.29
    x-runtipi: { is_main: true, internal_port: 80 }
x-runtipi: { schema_version: 2 }
`;

const send = async (name: string, input: Record<string, unknown>) => {
  const sent: { verb: string; path: string; body: unknown }[] = [];
  const api = new AgentApi(1, 1, { name: 'Claude', rights: [] }, (message) => message);
  vi.spyOn(api, 'call').mockImplementation(async (verb, path, body) => {
    if (verb === 'GET') return answers[path];
    sent.push({ verb, path, body: JSON.parse(JSON.stringify(body)) });
    return { requestId: 'x' };
  });
  const tool = agentTools[name];
  if (!tool) throw new Error(`There is no ${name}.`);
  await tool.run(checkInput(input, tool.input ?? {}, tool.required), fromPartial({ api, targets: [{ ...target, version: 1, latestVersion: 2 }] }));
  return sent;
};

it.each([
  ['install_app', { app, repository: 'store:main', settings: { USERNAME: 'you', openPort: true } }],
  ['change_app_settings', { app, settings: { USERNAME: 'you' } }],
  ['update_app', { app }],
  ['update_all_apps', {}],
  ['uninstall_app', { app }],
  ['restore_app_backup', { app, backup: 'one.tar.gz' }],
  ['delete_app_backup', { app, backup: 'one.tar.gz' }],
  ['change_settings', { maxBackups: 3, guestDashboard: true }],
  ['save_link', { title: 'New', url: 'https://b.test' }],
  ['save_link', { id: 1, title: 'New' }],
  ['set_app_overrides', { app, compose: 'services: {}', env: 'A=1' }],
  ['control_docker_app', { id, action: 'stop' }],
  ['remove_docker_app', { id, name: 'Web', review: id }],
  ['add_app_store', { name: 'mine', url: 'https://git.test/apps' }],
  ['change_app_store', { store: 'mine', enabled: false }],
  ['create_custom_app', { name: 'demo', compose }],
])('%s sends what the real route accepts', async (name, input) => {
  const sent = await send(name, input);
  expect(sent).not.toHaveLength(0);
  for (const { verb, path, body } of sent) {
    const route = bodyTypes.find((one) => one.verb === verb && one.route.test(path.split('?')[0] ?? ''));
    if (!route) throw new Error(`No route checks ${verb} ${path}.`);
    const pipe = new ArkValidationPipe(route.body as ArkDto);
    expect(() => pipe.transform(body, { type: 'body', metatype: route.body as ArkDto })).not.toThrow();
  }
});

it.each([
  ['demo', 'services: [', 'not valid YAML'],
  ['demo', 'services: {}', 'x-runtipi'],
  ['demo', 'services: { web: {} }\nx-runtipi: { schema_version: 2 }', 'image'],
  ['demo', '{}', 'services'],
])('says what is wrong with a Compose file before a person is asked', async (name, text, words) => {
  const api = fromPartial<AgentApi>({});
  await expect(planOf('create_custom_app', { name, compose: text }, api)).rejects.toThrow(words);
  await expect(send('create_custom_app', { name, compose: text })).rejects.toThrow(words);
});

it.each(['create', '-demo', 'demo-', 'Demo'])('does not take %s as the name of an app', async (name) => {
  await expect(send('create_custom_app', { name, compose })).rejects.toThrow('"name"');
});
