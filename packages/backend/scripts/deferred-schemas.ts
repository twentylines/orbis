import { resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import ts from 'typescript';

const builders = new Set(['or', 'and', 'unit', 'enumerated']);
const modifiers = new Set([
  'or',
  'and',
  'array',
  'atMostLength',
  'atLeastLength',
  'narrow',
  'configure',
  'describe',
  'onUndeclaredKey',
  'onDeepUndeclaredKey',
  'pipe',
  'to',
]);

function buildsSchema(expression: ts.Expression): boolean {
  if (!ts.isCallExpression(expression)) return false;
  const target = expression.expression;
  if (ts.isIdentifier(target)) return target.text === 'type';
  if (!ts.isPropertyAccessExpression(target)) return false;
  if (ts.isIdentifier(target.expression)) return target.expression.text === 'type' && builders.has(target.name.text);
  return modifiers.has(target.name.text) && buildsSchema(target.expression);
}

export function deferSchemas(path: string, source: string, collect?: (name: string) => void) {
  if (/\/modules\/(assistant|agent-access)\//.test(path)) return;
  if (path.endsWith('/marketplace.dto.ts') || path.endsWith('/apps/dto/app.dto.ts')) return;
  if (!source.includes('arktype')) return;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const importsType = file.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'arktype')
      return false;
    if (statement.importClause?.isTypeOnly) return false;
    const bindings = statement.importClause?.namedBindings;
    return (
      bindings && ts.isNamedImports(bindings) && bindings.elements.some((item) => item.name.text === 'type' && !item.propertyName && !item.isTypeOnly)
    );
  });
  if (!importsType) return;
  let result = '';
  let offset = 0;
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !initializer || !buildsSchema(initializer)) continue;
      collect?.(name.text);
      result += `${source.slice(offset, initializer.getStart())}__orbisSchema(() => ${initializer.getText()})`;
      offset = initializer.end;
    }
  }
  if (offset) return `import { deferredSchema as __orbisSchema } from '@/common/deferred-schema';\n${result}${source.slice(offset)}`;
}

export const deferredSchemas: BunPlugin = {
  name: 'orbis-deferred-schemas',
  setup(build) {
    build.onResolve({ filter: /^@\/common\/deferred-schema$/ }, () => ({ path: resolve(import.meta.dirname, '../src/common/deferred-schema.ts') }));
    build.onLoad({ filter: /\/packages\/(backend\/src|common\/dist)\/.*\.[jt]s$/ }, async ({ path }) => {
      const contents = deferSchemas(path, await Bun.file(path).text());
      if (contents) return { contents, loader: path.endsWith('.ts') ? 'ts' : 'js' };
    });
  },
};
