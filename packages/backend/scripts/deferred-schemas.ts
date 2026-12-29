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
  'merge',
  'omit',
  'pick',
  'partial',
]);

const isSchema = (target: ts.Expression) =>
  (ts.isIdentifier(target) && /schema$/i.test(target.text)) || (ts.isPropertyAccessExpression(target) && target.name.text === 'schema');

function buildsSchema(expression: ts.Expression, hasType: boolean): boolean {
  if (!ts.isCallExpression(expression)) return false;
  const target = expression.expression;
  if (ts.isIdentifier(target)) return hasType && target.text === 'type';
  if (!ts.isPropertyAccessExpression(target)) return false;
  const from = target.expression;
  if (ts.isIdentifier(from) && from.text === 'type') return hasType && builders.has(target.name.text);
  return modifiers.has(target.name.text) && (isSchema(from) || buildsSchema(from, hasType));
}

/** The schemas a module builds while it loads: its constants, the values of its constant lists and those of its DTOs. */
function* schemasOf(file: ts.SourceFile, hasType: boolean): Generator<{ schema: ts.Expression; name?: string }> {
  for (const statement of file.statements) {
    if (ts.isClassDeclaration(statement)) {
      const base = statement.heritageClauses?.find(({ token }) => token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
      if (!base || !ts.isCallExpression(base) || !ts.isIdentifier(base.expression) || base.expression.text !== 'createArkDto') continue;
      const [schema] = base.arguments;
      if (schema && buildsSchema(schema, hasType)) yield { schema };
    }
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !initializer) continue;
      if (buildsSchema(initializer, hasType)) yield { schema: initializer, name: name.text };
      if (!ts.isObjectLiteralExpression(initializer)) continue;
      for (const property of initializer.properties)
        if (ts.isPropertyAssignment(property) && buildsSchema(property.initializer, hasType)) yield { schema: property.initializer };
    }
  }
}

export function deferSchemas(path: string, source: string, collect?: (name: string) => void) {
  if (!/schema|arktype/i.test(source)) return;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const hasType = file.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'arktype')
      return false;
    if (statement.importClause?.isTypeOnly) return false;
    const bindings = statement.importClause?.namedBindings;
    return Boolean(
      bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some((item) => item.name.text === 'type' && !item.propertyName && !item.isTypeOnly),
    );
  });
  let result = '';
  let offset = 0;
  for (const { schema, name } of schemasOf(file, hasType)) {
    if (name) collect?.(name);
    result += `${source.slice(offset, schema.getStart())}__orbisSchema(() => ${schema.getText()})`;
    offset = schema.end;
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
