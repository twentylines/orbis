import 'reflect-metadata';
import { expect, it } from 'vitest';
import { AppModule } from './app.module';

type Token = unknown;
type Dynamic = { module: Token; imports?: unknown[]; providers?: unknown[]; controllers?: unknown[]; exports?: unknown[]; global?: boolean };
type Node = { name: string; imports: unknown[]; providers: unknown[]; controllers: unknown[]; exports: unknown[]; global: boolean };

const builtIn = new Set([
  'ModuleRef',
  'Reflector',
  'HttpAdapterHost',
  'ModulesContainer',
  'ApplicationConfig',
  'LazyModuleLoader',
  'REQUEST',
  'INQUIRER',
]);
const name = (token: Token) => (typeof token === 'function' ? token.name : String(token));
const forward = (value: unknown) =>
  value && typeof value === 'object' && 'forwardRef' in value ? (value as { forwardRef(): unknown }).forwardRef() : value;
const provided = (provider: unknown) => (typeof provider === 'function' ? provider : (provider as { provide: Token }).provide);
const nodes = new Map<unknown, Node>();

async function visit(entry: unknown): Promise<unknown> {
  const value = forward(await entry);
  if (!value || nodes.has(value)) return value;
  const dynamic = typeof value === 'object' ? (value as Dynamic) : { module: value };
  const target = dynamic.module as object;
  const list = (key: 'imports' | 'providers' | 'controllers' | 'exports') => [...(Reflect.getMetadata(key, target) ?? []), ...(dynamic[key] ?? [])];
  const node: Node = {
    name: name(target),
    imports: [],
    providers: list('providers').map(forward),
    controllers: list('controllers'),
    exports: list('exports').map(forward),
    global: Boolean(dynamic.global || Reflect.getMetadata('__module:global__', target)),
  };
  nodes.set(value, node);
  for (const child of list('imports')) node.imports.push(await visit(child));
  return value;
}

function exported(key: unknown, seen = new Set<unknown>()): Token[] {
  const node = nodes.get(key);
  if (!node || seen.has(key)) return [];
  seen.add(key);
  return node.exports.flatMap((item) => {
    const module = node.imports.find((child) => child === item || (child as Dynamic)?.module === item);
    if (module) return exported(module, seen);
    return [typeof item === 'object' && item ? provided(item) : item];
  });
}

it('gives every service and controller everything it asks for', async () => {
  await visit(AppModule);
  const shared = [...nodes].filter(([, node]) => node.global).flatMap(([key]) => exported(key));
  const missing: string[] = [];
  for (const node of nodes.values()) {
    const visible = new Set<Token>([...shared, ...node.providers.map(provided), ...node.imports.flatMap((key) => exported(key))]);
    for (const item of [...node.providers, ...node.controllers]) {
      const type = typeof item === 'function' ? item : (item as { useClass?: object }).useClass;
      const injected = (item as { inject?: unknown[] }).inject;
      const optional = new Set<number>(type ? (Reflect.getMetadata('optional:paramtypes', type) ?? []) : []);
      const wanted: Token[] = type ? [...(Reflect.getMetadata('design:paramtypes', type) ?? [])] : (injected ?? []);
      if (type) for (const { index, param } of Reflect.getMetadata('self:paramtypes', type) ?? []) wanted[index] = forward(param);
      wanted.forEach((token, index) => {
        if (!optional.has(index) && !visible.has(token) && !builtIn.has(name(token)))
          missing.push(`${node.name}: ${name(provided(item))} needs ${name(token)}`);
      });
    }
  }
  expect(nodes.size).toBeGreaterThan(20);
  expect(missing).toEqual([]);
});
