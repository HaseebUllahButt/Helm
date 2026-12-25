// Cache only facts about this file. Resolve imports against the caller's
// checkout later, since the same file can be in several different branches.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function moduleName(node) {
  if (node?.type === 'AwaitExpression') return moduleName(node.argument);
  if (node?.type === 'ImportExpression') return node.source.value;
  if (node?.type === 'CallExpression' && (node.callee.type === 'Import' || node.callee.name === 'require')) {
    return node.arguments[0]?.type === 'StringLiteral' ? node.arguments[0].value : undefined;
  }
}

function origin(binding) {
  if (!binding) return;
  const p = binding.path, n = p.node;
  if (p.isImportSpecifier()) return [p.parent.source.value, n.imported.name ?? n.imported.value];
  if (p.isImportDefaultSpecifier()) return [p.parent.source.value, 'default'];
  if (p.isImportNamespaceSpecifier()) return [p.parent.source.value, '*'];
  if (p.isVariableDeclarator()) {
    const source = moduleName(n.init);
    if (!source) return;
    if (n.id.type === 'Identifier') return [source, '*'];
    const key = n.id.properties?.find(k => k.value?.name === binding.identifier.name)?.key;
    if (key?.name) return [source, key.name];
  }
  // import('./file').then(m => m.run())
  if (p.isIdentifier() && p.parentPath.isArrowFunctionExpression()) {
    const call = p.parentPath.parent;
    if (call?.callee?.property?.name === 'then') return [moduleName(call.callee.object), '*'];
  }
}

function script(file, text) {
  const ast = require('@babel/parser').parse(text, {
    sourceType: 'unambiguous', allowAwaitOutsideFunction: true,
    plugins: [
      'decorators-legacy',
      ...(/\.[cm]?tsx?$/.test(file) ? [['typescript', { dts: file.endsWith('.d.ts') }]] : []),
      ...(/\.[cm]?jsx?$|\.tsx$/.test(file) ? ['jsx'] : []),
    ],
  });
  const defs = [], calls = [], exports = [];
  function define(p, name) {
    if (!name) return;
    const parent = p.parentPath;
    const stmt = parent.isExportDeclaration() ? parent.node : p.node;
    defs.push([name, p.node.loc.start.line, stmt.loc.end.line, stmt.loc.start.line]);
    if (parent.isExportDefaultDeclaration() && name !== 'default') exports.push(['default', '.', name]);
  }
  function call(p) {
    const n = p.node.callee ?? p.node.name;
    const member = n.type.endsWith('MemberExpression');
    const name = member ? n.property.name : n.name;
    if (!name || (member && n.computed)) return;
    if (p.isJSXOpeningElement() && /^[a-z]/.test(name)) return;
    const receiver = member ? n.object : n;
    const binding = receiver.name && p.scope.getBinding(receiver.name);
    const imported = origin(binding);
    const line = n.loc.start.line;
    if (imported?.[0] && member === (imported[1] === '*')) {
      calls.push([member ? name : imported[1], line, imported[0]]);
    } else if (!member && binding) {
      // Match the actual declaration, even with a same-named nested function.
      if (binding.path.isFunctionDeclaration() || binding.path.isVariableDeclarator()) {
        calls.push([name, line, '.', binding.path.node.loc.start.line]);
      }
    } else {
      calls.push([name, line, null]);
    }
  }
  require('@babel/traverse').default(ast, {
    FunctionDeclaration(p) { define(p, p.node.id?.name ?? 'default'); },
    VariableDeclarator(p) {
      if (['ArrowFunctionExpression', 'FunctionExpression'].includes(p.node.init?.type)) {
        const d = p.parentPath;
        const stmt = d.parentPath.isExportDeclaration() ? d.parentPath.node : d.node;
        if (p.node.id.name) defs.push([p.node.id.name, p.node.loc.start.line, stmt.loc.end.line, stmt.loc.start.line]);
      }
    },
    'ClassMethod|ObjectMethod'(p) { define(p, p.node.key.name); },
    'CallExpression|OptionalCallExpression|JSXOpeningElement'(p) { call(p); },
    ExportDefaultDeclaration(p) {
      if (p.node.declaration.type === 'Identifier') exports.push(['default', '.', p.node.declaration.name]);
    },
    ExportNamedDeclaration(p) {
      for (const spec of p.node.specifiers) {
        if (!spec.local?.name) continue;
        const [source, name] = origin(p.scope.getBinding(spec.local.name)) ?? [];
        exports.push([spec.exported.name, p.node.source?.value ?? source ?? '.', name ?? spec.local.name]);
      }
    },
  });
  return { defs, calls, exports };
}

// The Java grammar identifies methods and calls, but cannot prove the type
// of a receiver. Keep those matches separate from resolved imports.
function java(text) {
  const tree = require('@lezer/java').parser.parse(text);
  const defs = [], calls = [];
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  function line(pos) {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid;
    }
    return lo + 1;
  }
  tree.iterate({ enter(ref) {
    const declaration = ref.name === 'MethodDeclaration' || ref.name === 'ConstructorDeclaration';
    const key = declaration ? 'Definition' : ref.name === 'MethodInvocation' ? 'MethodName'
      : ref.name === 'MethodReference' ? 'Identifier' : ref.name === 'ObjectCreationExpression' ? 'TypeName' : null;
    if (!key) return;
    const part = ref.node.getChild(key);
    if (!part) return;
    const name = text.slice(part.from, part.to);
    if (declaration) defs.push([name, line(ref.from), line(ref.to), line(ref.from)]);
    else calls.push([name, line(part.from), null]);
  } });
  return { defs, calls, exports: [] };
}

export const symbols = (file, text) => file.endsWith('.java') ? java(text) : script(file, text);
