import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parseDocument } from 'yaml'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const GRAPHKODA_ROOT = path.resolve(__dirname, '../..')
const EXTRACTOR = 'graphKoda.dsh.supergraph.v0'
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'lib', 'coverage', '.cache', '.turbo', '.next'])
const TEST_DIRS = new Set(['tests', 'test', '__tests__', 'fixtures'])
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])
const EVENT_METHODS = new Set(['on', 'once', 'off', 'emit', 'bail', 'parallel', 'waterfall', 'serial'])
const NODE_LAYERS = {
  'dsh.configKey': 'type_contract',
  'dsh.event': 'event_protocol',
}
const EDGE_LAYERS = {
  DEPENDS_ON: 'call_dependency',
  PEER_DEPENDS_ON: 'call_dependency',
  CLIENT_INJECTS: 'call_dependency',
  REQUIRES_SERVICE: 'call_dependency',
  GETS_SERVICE: 'call_dependency',
  LISTENS_EVENT: 'event_protocol',
  EMITS_EVENT: 'event_protocol',
  HAS_CONFIG_KEY: 'type_contract',
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeSlashes(value) {
  return String(value || '').replace(/\\/g, '/')
}

function safeName(value) {
  return String(value || 'unknown').replace(/[^A-Za-z0-9._/@:#-]+/g, '-')
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

export class SupergraphBuilder {
  constructor(repoPath) {
    this.repoPath = repoPath
    this.nodes = new Map()
    this.edges = new Map()
    this.diagnostics = []
    this.stats = {
      packages: 0,
      sourceFiles: 0,
      bundles: 0,
      patchFiles: 0,
      presets: 0,
      rows: 0,
      rowKeys: 0,
      services: 0,
      tools: 0,
      promptSections: 0,
      commands: 0,
      events: 0,
      slots: 0,
      routes: 0,
    }
  }

  addNode(id, kind, name, properties = {}, evidence = null) {
    const existing = this.nodes.get(id)
    if (existing) {
      if (evidence) {
        existing.evidence.push(evidence)
        if (!existing.anchors.some(anchor => anchor.repositoryPath === evidence.repositoryPath)) {
          existing.anchors.push({ kind: 'FILE', repositoryPath: evidence.repositoryPath })
        }
      }
      return existing
    }
    const node = {
      id,
      layer: NODE_LAYERS[kind] || 'architecture',
      kind,
      name: name ?? id,
      properties,
      provenance: 'INFERRED',
      status: 'EXTRACTED',
      schemaVersion: '0.1',
      anchors: evidence ? [{ kind: 'FILE', repositoryPath: evidence.repositoryPath }] : [],
      evidence: evidence ? [evidence] : [],
    }
    this.nodes.set(id, node)
    const counter = {
      'dsh.package': 'packages',
      'dsh.sourceFile': 'sourceFiles',
      'dsh.bundle': 'bundles',
      'dsh.patchFile': 'patchFiles',
      'dsh.preset': 'presets',
      'dsh.pluginRow': 'rows',
      'dsh.rowKey': 'rowKeys',
      'dsh.service': 'services',
      'dsh.tool': 'tools',
      'dsh.promptSection': 'promptSections',
      'dsh.command': 'commands',
      'dsh.event': 'events',
      'dsh.slot': 'slots',
      'dsh.route': 'routes',
    }[kind]
    if (counter) this.stats[counter] += 1
    return node
  }

  addEdge(kind, from, to, properties = {}, evidence = null) {
    if (!from || !to) return
    const id = `edge:${kind}:${from}->${to}`
    const existing = this.edges.get(id)
    if (existing) {
      if (evidence) existing.evidence.push(evidence)
      return existing
    }
    const edge = {
      id,
      layer: EDGE_LAYERS[kind] || 'architecture',
      kind,
      from,
      to,
      properties,
      provenance: 'INFERRED',
      status: 'EXTRACTED',
      schemaVersion: '0.1',
      evidence: evidence ? [evidence] : [],
    }
    this.edges.set(id, edge)
    return edge
  }

  evidence(relativePath, line) {
    return { repositoryPath: normalizeSlashes(relativePath), ...(line ? { line } : {}) }
  }

  addSourceFile(unit) {
    const id = `file:${safeName(unit.relPath)}`
    this.addNode(id, 'dsh.sourceFile', unit.relPath, {
      path: unit.relPath,
      packageName: unit.packageName,
      language: unit.filePath.endsWith('.tsx') ? 'typescript-tsx' : 'typescript',
    }, this.evidence(unit.relPath))
    return id
  }

  finish(repoInfo) {
    const nodeIds = new Set(this.nodes.keys())
    const danglingEdges = [...this.edges.values()]
      .filter(edge => !nodeIds.has(edge.from) || !nodeIds.has(edge.to))
      .map(edge => edge.id)
    return {
      schemaVersion: '0.1',
      extractor: EXTRACTOR,
      generatedAt: new Date().toISOString(),
      repository: repoInfo,
      stats: {
        nodes: this.nodes.size,
        edges: this.edges.size,
        ...this.stats,
      },
      nodes: [...this.nodes.values()],
      edges: [...this.edges.values()],
      validation: {
        danglingEdges,
        danglingEdgeCount: danglingEdges.length,
      },
      diagnostics: this.diagnostics,
    }
  }
}

function addPackageDir(packages, repoPath, dir) {
  const packageFile = path.join(dir, 'package.json')
  if (!fs.existsSync(packageFile)) return
  let json
  try {
    json = JSON.parse(fs.readFileSync(packageFile, 'utf8'))
  } catch {
    return
  }
  if (!json.name) return
  const relDir = normalizeSlashes(path.relative(repoPath, dir))
  if (relDir.split('/').some(segment => TEST_DIRS.has(segment))) return
  packages.set(json.name, {
    name: json.name,
    dir,
    relDir,
    json,
    packageFile,
    sourceUnits: [],
  })
}

function discoverPackages(repoPath) {
  const packages = new Map()

  function addChildren(parent, depth = 1) {
    const directory = path.join(repoPath, parent)
    if (!fs.existsSync(directory)) return
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (SKIP_DIRS.has(entry.name)) continue
      const dir = path.join(directory, entry.name)
      if (depth > 1) addChildren(path.posix.join(parent, entry.name), depth - 1)
      else addPackageDir(packages, repoPath, dir)
    }
  }

  // packages/*/*
  const packagesDir = path.join(repoPath, 'packages')
  if (fs.existsSync(packagesDir)) {
    for (const group of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!group.isDirectory()) continue
      addChildren(path.posix.join('packages', group.name), 1)
    }
  }
  // Other workspace roots from pnpm-workspace.yaml.
  for (const root of ['apps', 'vendor', 'native/system/packages']) {
    addChildren(root, 1)
  }
  addChildren('vendor/im', 1)
  addPackageDir(packages, repoPath, path.join(repoPath, 'vendor/im'))
  for (const relative of ['native/system', 'benchmarks', 'scripts/review-workbench', 'website', 'python/sdk-runtime']) {
    addPackageDir(packages, repoPath, path.join(repoPath, relative))
  }
  return packages
}

function walkSourceFiles(dir, output = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return output
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || TEST_DIRS.has(entry.name)) continue
      walkSourceFiles(path.join(dir, entry.name), output)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      if (/\.(test|spec)\.[cm]?tsx?$/.test(entry.name)) continue
      if (entry.name.endsWith('.d.ts')) continue
      output.push(path.join(dir, entry.name))
    }
  }
  return output
}

function createUnit(pkg, repoPath, filePath) {
  const text = fs.readFileSync(filePath, 'utf8')
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const unit = {
    pkg,
    packageName: pkg.name,
    filePath: path.resolve(filePath),
    relPath: normalizeSlashes(path.relative(repoPath, filePath)),
    sourceFile,
    imports: new Map(),
    declarations: new Map(),
    functions: new Map(),
    exportedDeclarations: new Map(),
    exportNames: new Set(),
  }
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text
      const clause = statement.importClause
      if (clause?.name) unit.imports.set(clause.name.text, { specifier, importedName: 'default' })
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          unit.imports.set(element.name.text, {
            specifier,
            importedName: element.propertyName ? element.propertyName.text : element.name.text,
          })
        }
      }
    }
  }
  function collectDeclarations(node) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      if (!unit.functions.has(node.name.text)) unit.functions.set(node.name.text, node)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (!unit.declarations.has(node.name.text)) unit.declarations.set(node.name.text, node.initializer)
      if ((ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) && !unit.functions.has(node.name.text)) {
        unit.functions.set(node.name.text, node.initializer)
      }
      if (node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) && !unit.exportedDeclarations.has(node.name.text)) {
        unit.exportedDeclarations.set(node.name.text, node.initializer)
      }
    }
    ts.forEachChild(node, collectDeclarations)
  }
  collectDeclarations(sourceFile)
  // Exported declarations in nested export statements are uncommon; top-level
  // variable statements are already handled by the modifier check above.
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) unit.exportNames.add(element.name.text)
    }
  }
  return unit
}

function unwrapExpression(node) {
  let current = node
  while (current && (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isTypeAssertionExpression(current)
  )) {
    current = current.expression
  }
  return current
}

function propertyNameOf(nameNode) {
  if (!nameNode) return null
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text
  }
  return null
}

function getProperty(objectLiteral, name) {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return null
  for (const property of objectLiteral.properties) {
    if (ts.isPropertyAssignment(property) && propertyNameOf(property.name) === name) return property.initializer
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name
  }
  return null
}

function getPropertyDeep(unit, objectLiteral, name, resolver, seen = new Set()) {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return null
  const key = `${unit.filePath}:${objectLiteral.pos}:${name}`
  if (seen.has(key)) return null
  seen.add(key)
  const direct = getProperty(objectLiteral, name)
  if (direct) return direct
  for (const property of objectLiteral.properties) {
    if (!ts.isSpreadAssignment(property)) continue
    const spread = findObjectLiteral(unit, property.expression, resolver, seen)
    if (spread) {
      const found = getPropertyDeep(unit, spread, name, resolver, seen)
      if (found) return found
    }
  }
  return null
}

function createResolver(unitsByPath, packageByName, packageExportUnits) {
  function resolvePackageSourceFile(pkg, specifier) {
    if (!pkg) return null
    let subpath = specifier
    if (specifier === pkg.name) subpath = '.'
    else if (specifier.startsWith(`${pkg.name}/`)) subpath = `./${specifier.slice(pkg.name.length + 1)}`
    else return null
    const exportsField = pkg.json.exports
    let target = null
    if (isPlainObject(exportsField)) {
      let entry = exportsField[subpath]
      if (entry === undefined && subpath === '.') entry = exportsField
      if (entry !== undefined) {
        if (typeof entry === 'string') target = entry
        else if (isPlainObject(entry)) {
          target = entry.default || entry.import || entry.node || entry.types || Object.values(entry).find(value => typeof value === 'string')
        }
      }
    } else if (typeof exportsField === 'string') {
      target = subpath === '.' ? exportsField : null
    }
    if (!target && pkg.json.main) target = subpath === '.' ? pkg.json.main : null
    const candidates = []
    if (target) {
      const cleaned = normalizeSlashes(target).replace(/^\.\//, '')
      const withoutLib = cleaned.replace(/^lib\//, '').replace(/^types\//, '').replace(/\.(d\.)?[cm]?[jt]sx?$/, '')
      const withoutTypes = withoutLib.replace(/^types\//, '')
      for (const base of [withoutLib, withoutTypes]) {
        for (const extension of ['.ts', '.tsx', '.mts', '.cts']) {
          candidates.push(path.join(pkg.dir, 'src', `${base}${extension}`))
        }
        for (const suffix of ['/index.ts', '/index.tsx']) {
          candidates.push(path.join(pkg.dir, 'src', `${base}${suffix}`))
        }
      }
    }
    if (subpath !== '.') {
      const sub = normalizeSlashes(subpath).replace(/^\.\//, '')
      for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        candidates.push(path.join(pkg.dir, 'src', `${sub}${suffix}`))
      }
    } else {
      for (const suffix of ['index.ts', 'index.tsx']) candidates.push(path.join(pkg.dir, 'src', suffix))
    }
    for (const candidate of candidates) {
      const absolute = path.resolve(candidate)
      if (fs.existsSync(absolute)) {
        if (unitsByPath.has(absolute)) return unitsByPath.get(absolute)
        // The source file may be outside src; parse it lazily below by caller.
        return { filePath: absolute }
      }
    }
    return null
  }

  function resolveRelativeFile(unit, specifier) {
    const base = path.resolve(path.dirname(unit.filePath), specifier)
    const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]
    for (const candidate of candidates) {
      const absolute = path.resolve(candidate)
      if (unitsByPath.has(absolute)) return unitsByPath.get(absolute)
      if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) return { filePath: absolute }
    }
    return null
  }

  function findDeclaration(unit, name) {
    if (!unit || !unit.exportedDeclarations) {
      if (unit && unit.declarations?.has(name)) return unit.declarations.get(name)
      return null
    }
    return unit.exportedDeclarations.get(name) || unit.declarations.get(name) || null
  }

  function evalExpression(unit, expression, seen = new Set()) {
    if (!expression) return undefined
    const node = unwrapExpression(expression)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isNumericLiteral(node)) return Number(node.text)
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false
    if (node.kind === ts.SyntaxKind.NullKeyword) return null
    if (ts.isIdentifier(node)) {
      const key = `${unit.filePath}:${node.text}`
      if (seen.has(key)) return undefined
      seen.add(key)
      const local = unit.declarations.get(node.text)
      if (local) return evalExpression(unit, local, seen)
      const imported = unit.imports.get(node.text)
      if (imported) {
        let targetUnit = null
        if (imported.specifier.startsWith('.')) {
          targetUnit = resolveRelativeFile(unit, imported.specifier)
        } else {
          const packageName = imported.specifier.startsWith('@')
            ? imported.specifier.split('/').slice(0, 2).join('/')
            : imported.specifier.split('/')[0]
          targetUnit = resolvePackageSourceFile(packageByName.get(packageName), imported.specifier)
        }
        if (targetUnit) {
          if (!targetUnit.sourceFile && targetUnit.filePath && fs.existsSync(targetUnit.filePath)) {
          // This branch is intentionally conservative; unresolved external
          // source files keep the identifier as their display name.
          return undefined
          }
          const declaration = findDeclaration(targetUnit, imported.importedName)
          if (declaration) return evalExpression(targetUnit, declaration, seen)
          if (targetUnit.exportNames?.has(imported.importedName)) return undefined
        }
        const exportedUnits = packageExportUnits.get(packageNameFromSpecifier(imported.specifier))
        if (exportedUnits) {
          for (const candidate of exportedUnits) {
            const declaration = findDeclaration(candidate, imported.importedName)
            if (declaration) return evalExpression(candidate, declaration, seen)
          }
        }
      }
      return undefined
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.map(element => evalExpression(unit, element, seen))
    }
    if (ts.isObjectLiteralExpression(node)) {
      const object = {}
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) {
          const name = propertyNameOf(property.name)
          if (name) object[name] = evalExpression(unit, property.initializer, seen)
        }
      }
      return object
    }
    if (ts.isCallExpression(node)) {
      const chain = accessChain(node.expression)
      if (chain && chain.at(-1) === 'object' && node.arguments[0]) return evalExpression(unit, node.arguments[0], seen)
      if (chain && chain.at(-1) === 'resolve' && node.arguments.length > 1) return evalExpression(unit, node.arguments[1], seen)
    }
    if (ts.isBinaryExpression(node)
      && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      const left = evalExpression(unit, node.left, seen)
      if (left !== undefined && left !== null) return left
      return evalExpression(unit, node.right, seen)
    }
    return undefined
  }

  function packageNameFromSpecifier(specifier) {
    return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
  }

  // A small typo-resistant helper for the unit branch above.
  function packageName(unit) {
    return unit?.packageName || ''
  }

  return { resolvePackageSourceFile, resolveRelativeFile, evalExpression, findDeclaration, packageNameFromSpecifier }
}

function accessChain(expression) {
  const names = []
  let current = expression
  while (current) {
    if (ts.isPropertyAccessExpression(current)) {
      names.unshift(current.name.text)
      current = current.expression
    } else if (ts.isElementAccessExpression(current)) {
      names.unshift(current.getText ? current.getText() : '[]')
      current = current.expression
    } else if (ts.isIdentifier(current)) {
      names.unshift(current.text)
      break
    } else if (current.kind === ts.SyntaxKind.ThisKeyword) {
      names.unshift('this')
      break
    } else {
      break
    }
  }
  return names
}

function findObjectLiteral(unit, expression, resolver, seen = new Set()) {
  if (!expression) return null
  const node = unwrapExpression(expression)
  if (ts.isObjectLiteralExpression(node)) return node
  if (ts.isIdentifier(node)) {
    const key = `${unit.filePath}:${node.text}`
    if (seen.has(key)) return null
    seen.add(key)
    const declaration = unit.declarations.get(node.text)
    if (declaration) return findObjectLiteral(unit, declaration, resolver, seen)
    const fn = unit.functions.get(node.text)
    if (fn) return findObjectLiteralInFunction(unit, fn, resolver, seen)
    const imported = unit.imports.get(node.text)
    if (imported) {
      const value = resolver.evalExpression(unit, node)
      if (isPlainObject(value)) return null
    }
    return null
  }
  if (ts.isCallExpression(node)) {
    const callKey = `call:${unit.filePath}:${node.pos}`
    if (seen.has(callKey)) return null
    seen.add(callKey)
    const chain = accessChain(node.expression)
    if (chain && chain.length === 1) {
      const fn = unit.functions.get(chain[0])
      if (fn) {
        const fromFunction = findObjectLiteralInFunction(unit, fn, resolver, seen)
        if (fromFunction) return fromFunction
      }
    }
    if (chain && /defineTool|createTool|makeTool/i.test(chain.at(-1) || '') && node.arguments[0]) {
      return findObjectLiteral(unit, node.arguments[0], resolver, seen)
    }
    if (node.arguments[0]) return findObjectLiteral(unit, node.arguments[0], resolver, seen)
    return null
  }
  if (ts.isConditionalExpression(node)) {
    return findObjectLiteral(unit, node.whenTrue, resolver, seen)
      || findObjectLiteral(unit, node.whenFalse, resolver, seen)
  }
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    return findObjectLiteralInFunction(unit, node, resolver, seen)
  }
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return findObjectLiteral(unit, node.expression, resolver, seen)
  return null
}

function findObjectLiteralInFunction(unit, functionNode, resolver, seen = new Set()) {
  const expressions = []
  if (!functionNode.body) return null
  if (!ts.isBlock(functionNode.body)) {
    expressions.push(functionNode.body)
  } else {
    function findReturns(node) {
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
        || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)) return
      if (ts.isReturnStatement(node) && node.expression) expressions.push(node.expression)
      ts.forEachChild(node, findReturns)
    }
    findReturns(functionNode.body)
  }
  for (const expression of expressions) {
    const found = findObjectLiteral(unit, expression, resolver, seen)
    if (found) return found
  }
  return null
}

function resolveString(unit, expression, resolver) {
  if (!expression) return null
  const value = resolver.evalExpression(unit, expression)
  return typeof value === 'string' ? value : null
}

function stringArray(unit, expression, resolver) {
  if (!expression) return []
  const value = resolver.evalExpression(unit, expression)
  if (!Array.isArray(value)) return []
  return value.filter(item => typeof item === 'string')
}

function configKeys(unit, expression, resolver) {
  const node = unwrapExpression(expression)
  if (!node) return []
  if (ts.isCallExpression(node)) {
    const chain = accessChain(node.expression)
    if (chain && chain.includes('object') && node.arguments[0]) {
      const object = unwrapExpression(node.arguments[0])
      if (ts.isObjectLiteralExpression(object)) {
        return object.properties
          .map(property => propertyNameOf(property.name))
          .filter(Boolean)
      }
    }
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.map(property => propertyNameOf(property.name)).filter(Boolean)
  }
  return []
}

function parsePatchFile(filePath) {
  const text = fs.readFileSync(filePath, 'utf8')
  const doc = parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ __js: value }) }],
  })
  if (doc.errors.length > 0) {
    return { value: null, error: doc.errors[0].message }
  }
  return { value: doc.toJS({ maxAliasCount: -1 }), error: null }
}

function normalizePatchPaths(pkgJson) {
  const patch = pkgJson?.dsh?.bundle?.patch
  if (!patch) return []
  return (Array.isArray(patch) ? patch : [patch])
    .filter(value => typeof value === 'string')
    .map(value => value.replace(/\\/g, '/').replace(/^\.\//, ''))
}

export function extractDshSupergraph({ repoPath, outPath = null } = {}) {
  const root = path.resolve(repoPath || '')
  if (!root || !fs.existsSync(path.join(root, '.git')) && !fs.existsSync(path.join(root, 'package.json'))) {
    throw new Error(`Not a DSH repository: ${root}`)
  }
  const graph = new SupergraphBuilder(root)
  const packages = discoverPackages(root)

  // Package nodes and manifest dependency edges.
  for (const pkg of packages.values()) {
    const evidence = graph.evidence(pkg.relDir, 1)
    graph.addNode(`pkg:${pkg.name}`, 'dsh.package', pkg.name, {
      path: pkg.relDir,
      version: pkg.json.version || null,
      description: pkg.json.description || null,
      private: Boolean(pkg.json.private),
      license: pkg.json.license || null,
      hasDshBundle: Boolean(pkg.json.dsh?.bundle),
      hasDshClient: Boolean(pkg.json.dsh?.client),
    }, evidence)
    const dependencyGroups = {
      dependencies: pkg.json.dependencies || {},
      peerDependencies: pkg.json.peerDependencies || {},
      optionalDependencies: pkg.json.optionalDependencies || {},
    }
    for (const [group, dependencies] of Object.entries(dependencyGroups)) {
      for (const [name, version] of Object.entries(dependencies)) {
        const target = packages.get(name)
        if (target) {
          graph.addEdge('DEPENDS_ON', `pkg:${pkg.name}`, `pkg:${target.name}`, { dependencyType: group, version }, evidence)
          if (group === 'peerDependencies') {
            graph.addEdge('PEER_DEPENDS_ON', `pkg:${pkg.name}`, `pkg:${target.name}`, { version }, evidence)
          }
        }
      }
    }
    for (const injected of Array.isArray(pkg.json.dsh?.client?.inject) ? pkg.json.dsh.client.inject : []) {
      const target = packages.get(injected)
      if (target) graph.addEdge('CLIENT_INJECTS', `pkg:${pkg.name}`, `pkg:${target.name}`, {}, evidence)
    }
    if (pkg.json.dsh?.client?.platform) {
      graph.nodes.get(`pkg:${pkg.name}`).properties.clientPlatform = pkg.json.dsh.client.platform
    }
  }

  // Load and parse every package's source files.
  const unitsByPath = new Map()
  const allUnits = []
  for (const pkg of packages.values()) {
    const sourceDir = path.join(pkg.dir, 'src')
    if (!fs.existsSync(sourceDir)) continue
    for (const filePath of walkSourceFiles(sourceDir)) {
      let unit
      try {
        unit = createUnit(pkg, root, filePath)
      } catch (error) {
        graph.diagnostics.push({ kind: 'source-parse-error', path: normalizeSlashes(path.relative(root, filePath)), message: error.message })
        continue
      }
      unitsByPath.set(unit.filePath, unit)
      pkg.sourceUnits.push(unit)
      allUnits.push(unit)
    }
  }
  const packageExportUnits = new Map()
  for (const unit of allUnits) {
    if (!packageExportUnits.has(unit.packageName)) packageExportUnits.set(unit.packageName, [])
    if (unit.exportedDeclarations.size > 0 || unit.exportNames.size > 0) {
      packageExportUnits.get(unit.packageName).push(unit)
    }
  }
  const resolver = createResolver(unitsByPath, packages, packageExportUnits)

  // Source-level plugin wiring and package/service facts.
  const serviceProviders = new Map()
  const augmentationDeclarations = []
  const serviceClassRecords = []
  for (const unit of allUnits) {
    const sf = unit.sourceFile
    const fileNode = () => graph.addSourceFile(unit)
    const fileId = fileNode()
    graph.addEdge('CONTAINS_SOURCE', `pkg:${unit.packageName}`, fileId, {}, graph.evidence(unit.relPath))

    function addServiceRequirement(name, evidence, kind = 'REQUIRES_SERVICE') {
      if (!name) return
      const serviceId = `service:${safeName(name)}`
      graph.addNode(serviceId, 'dsh.service', name, {}, evidence)
      graph.addEdge(kind, fileId, serviceId, { packageName: unit.packageName }, evidence)
    }

    function addRegisteredEntity(kind, name, evidence, properties = {}, edgeKind = null) {
      if (!name) return null
      const id = `${kind}:${safeName(unit.packageName)}:${safeName(name)}`
      graph.addNode(id, `dsh.${kind}`, name, { name, packageName: unit.packageName, ...properties }, evidence)
      graph.addEdge(edgeKind || `REGISTERS_${kind.toUpperCase()}`, fileId, id, {}, evidence)
      return id
    }

    function handleInjectExpression(expression, evidence) {
      for (const name of stringArray(unit, expression, resolver)) addServiceRequirement(name, evidence)
    }

    function visit(node) {
      if (ts.isModuleDeclaration(node) && node.name && ts.isStringLiteral(node.name) && node.name.text.endsWith('@deepseek-ai/cordis')) {
        const body = node.body
        if (body && ts.isModuleBlock(body)) {
          for (const statement of body.statements) {
            if (ts.isInterfaceDeclaration(statement) && statement.name.text === 'Context') {
              for (const member of statement.members) {
                if (!ts.isPropertySignature(member) || !member.name || !member.type) continue
                const serviceName = propertyNameOf(member.name)
                if (!serviceName) continue
                const typeName = member.type.getText(sf)
                augmentationDeclarations.push({ unit, serviceName, typeName, line: lineOf(sf, member) })
                const evidence = graph.evidence(unit.relPath, lineOf(sf, member))
                graph.addNode(`service:${safeName(serviceName)}`, 'dsh.service', serviceName, {
                  declaredType: typeName,
                  declaredBy: unit.packageName,
                }, evidence)
                graph.addEdge('DECLARES_SERVICE', fileId, `service:${safeName(serviceName)}`, {}, evidence)
              }
            }
          }
        }
      }

      if (ts.isClassDeclaration(node) && node.name) {
        const heritage = node.heritageClauses || []
        const extendsService = heritage.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword && clause.types.some(type => /(^|\.)Service$/.test(type.expression.getText(sf))))
        if (extendsService) {
          const className = node.name.text
          let providedName = null
          for (const member of node.members) {
            if (!ts.isConstructorDeclaration(member)) continue
            for (const statement of member.body?.statements || []) {
              if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
                const call = statement.expression
                if (ts.isSuperKeyword(call.expression) || (ts.isIdentifier(call.expression) && call.expression.text === 'super')) {
                  if (call.arguments[1]) providedName = resolveString(unit, call.arguments[1], resolver) || providedName
                }
              }
            }
          }
          for (const member of node.members) {
            if (ts.isPropertyDeclaration(member) && member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)) {
              const memberName = propertyNameOf(member.name)
              if (memberName === 'provide') providedName = resolveString(unit, member.initializer, resolver) || providedName
              if (memberName === 'inject') handleInjectExpression(member.initializer, graph.evidence(unit.relPath, lineOf(sf, member)))
              if (memberName === 'Config') {
                for (const key of configKeys(unit, member.initializer, resolver)) {
                  addRegisteredEntity('configKey', key, graph.evidence(unit.relPath, lineOf(sf, member)), { ownerPackage: unit.packageName, ownerClass: className }, 'HAS_CONFIG_KEY')
                }
              }
            }
          }
          serviceClassRecords.push({ unit, className, providedName, line: lineOf(sf, node) })
          if (providedName) {
            const evidence = graph.evidence(unit.relPath, lineOf(sf, node))
            const serviceId = `service:${safeName(providedName)}`
            graph.addNode(serviceId, 'dsh.service', providedName, { implementedBy: className }, evidence)
            graph.addEdge('PROVIDES_SERVICE', `pkg:${unit.packageName}`, serviceId, { className }, evidence)
            graph.addEdge('IMPLEMENTS_SERVICE', fileId, serviceId, { className }, evidence)
          }
        }
      }

      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        if (node.name.text === 'inject') handleInjectExpression(node.initializer, graph.evidence(unit.relPath, lineOf(sf, node)))
        if (node.name.text === 'Config') {
          const evidence = graph.evidence(unit.relPath, lineOf(sf, node))
          for (const key of configKeys(unit, node.initializer, resolver)) {
            addRegisteredEntity('configKey', key, evidence, { ownerPackage: unit.packageName }, 'HAS_CONFIG_KEY')
          }
        }
      }

      if (ts.isCallExpression(node)) {
        const chain = accessChain(node.expression)
        if (chain.length > 0) {
          const method = chain.at(-1)
          const line = lineOf(sf, node)
          const evidence = graph.evidence(unit.relPath, line)

          if (method === 'defineTool') {
            const object = findObjectLiteral(unit, node.arguments[0], resolver)
            const nameExpr = object ? getPropertyDeep(unit, object, 'name', resolver) : null
            const name = resolveString(unit, nameExpr, resolver)
            if (name) {
              const id = `tool:${safeName(unit.packageName)}:${safeName(name)}`
              graph.addNode(id, 'dsh.tool', name, {
                name,
                packageName: unit.packageName,
                definedAt: unit.relPath,
              }, evidence)
              graph.addEdge('DEFINES_TOOL', fileId, id, {}, evidence)
            }
          }

          if (chain.includes('tools') && method === 'register') {
            const object = findObjectLiteral(unit, node.arguments[0], resolver)
            const nameExpr = object ? getPropertyDeep(unit, object, 'name', resolver) : null
            const name = resolveString(unit, nameExpr, resolver)
            if (name) addRegisteredEntity('tool', name, evidence)
            else graph.diagnostics.push({ kind: 'unresolved-tool-name', path: unit.relPath, line, expression: node.arguments[0]?.getText(sf)?.slice(0, 160) })
          }

          if (chain.includes('systemPrompt') && method === 'section') {
            const object = findObjectLiteral(unit, node.arguments[0], resolver)
            const nameExpr = object ? getPropertyDeep(unit, object, 'name', resolver) : null
            const name = resolveString(unit, nameExpr, resolver)
            if (name) addRegisteredEntity('promptSection', name, evidence)
            else graph.diagnostics.push({ kind: 'unresolved-prompt-section-name', path: unit.relPath, line, expression: node.arguments[0]?.getText(sf)?.slice(0, 160) })
          }
          if (chain.includes('systemPrompt') && method === 'variable') {
            const name = resolveString(unit, node.arguments[0], resolver)
            if (name) addRegisteredEntity('promptVariable', name, evidence)
          }

          if (chain.includes('commands') && method === 'register') {
            const object = findObjectLiteral(unit, node.arguments[0], resolver)
            const nameExpr = object ? getPropertyDeep(unit, object, 'name', resolver) : null
            const name = resolveString(unit, nameExpr, resolver)
            if (name) addRegisteredEntity('command', name, evidence)
            else graph.diagnostics.push({ kind: 'unresolved-command-name', path: unit.relPath, line })
          }

          if (chain.includes('slots') && method === 'inject') {
            const name = resolveString(unit, node.arguments[0], resolver)
            if (name) addRegisteredEntity('slot', name, evidence, {}, 'INJECTS_SLOT')
          }
          if (chain.includes('slots') && method === 'register') {
            const object = findObjectLiteral(unit, node.arguments[0], resolver)
            const nameExpr = object ? getPropertyDeep(unit, object, 'name', resolver) : null
            const name = resolveString(unit, nameExpr, resolver)
            if (name) addRegisteredEntity('slot', name, evidence, {}, 'REGISTERS_SLOT_ENTRY')
          }

          if (chain.includes('webServer') && (method === 'register' || method === 'registerUpgrade')) {
            const object = findObjectLiteral(unit, node.arguments[0], resolver)
            const pathExpr = object ? getPropertyDeep(unit, object, 'path', resolver) : null
            const routePath = resolveString(unit, pathExpr, resolver)
            if (routePath) addRegisteredEntity('route', routePath, evidence, { method: 'HTTP' }, 'REGISTERS_ROUTE')
          }

          if (EVENT_METHODS.has(method) && chain.some(part => part === 'ctx' || part === 'context')) {
            const name = resolveString(unit, node.arguments[0], resolver)
            if (name) {
              const eventId = `event:${safeName(name)}`
              graph.addNode(eventId, 'dsh.event', name, { name }, evidence)
              const edgeKind = method === 'on' || method === 'once' ? 'LISTENS_EVENT' : 'EMITS_EVENT'
              graph.addEdge(edgeKind, fileId, eventId, { method }, evidence)
            }
          }

          if (method === 'get' && chain.some(part => part === 'ctx')) {
            const name = resolveString(unit, node.arguments[0], resolver)
            if (name) addServiceRequirement(name, evidence, 'GETS_SERVICE')
          }
        }
      }

      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  // Augmentation declarations that match a Service subclass provide that
  // service even when the constructor does not spell its name as a literal.
  for (const record of serviceClassRecords) {
    if (record.providedName) continue
    const matches = augmentationDeclarations.filter(declaration =>
      declaration.unit.packageName === record.unit.packageName
      && declaration.typeName === record.className)
    for (const match of matches) {
      const evidence = graph.evidence(record.unit.relPath, record.line)
      const serviceId = `service:${safeName(match.serviceName)}`
      graph.addEdge('PROVIDES_SERVICE', `pkg:${record.unit.packageName}`, serviceId, { className: record.className }, evidence)
      graph.addEdge('IMPLEMENTS_SERVICE', `file:${safeName(record.unit.relPath)}`, serviceId, { className: record.className }, evidence)
    }
  }

  // Bundle manifests, patch files, presets and plugin rows.
  const processedPatchFiles = new Set()
  const rowKeys = new Set()
  let rowCounter = 0

  function addPatchFile(bundleName, filePath) {
    const rel = normalizeSlashes(path.relative(root, filePath))
    const id = `patch:${safeName(rel)}`
    const evidence = graph.evidence(rel, 1)
    graph.addNode(id, 'dsh.patchFile', rel, { path: rel, bundlePackage: bundleName }, evidence)
    graph.addEdge('APPLIES_PATCH', `bundle:${safeName(bundleName)}`, id, {}, evidence)
    return { id, rel, evidence }
  }

  function addRowKey(key, properties, evidence) {
      if (!rowKeys.has(key)) {
      rowKeys.add(key)
      graph.addNode(key, 'dsh.rowKey', key, properties, evidence)
      }
    return key
  }

  function processRow(row, context, patchInfo, parentRow = null) {
    if (!isPlainObject(row)) return null
    rowCounter += 1
    const rowId = row.id || `row-${rowCounter}`
    const presetId = context.presetId || null
    const declaredPresetId = !presetId && row.name === '@deepseek-ai/dsh-agent-preset' && row.config?.id
      ? String(row.config.id)
      : null
    const rowKeyId = presetId
      ? `rowkey:preset:${safeName(presetId)}:${safeName(rowId)}`
      : `rowkey:${safeName(rowId)}`
    const evidence = graph.evidence(patchInfo.rel)
    addRowKey(rowKeyId, { rowId, presetId: presetId || null, scope: presetId ? 'preset' : 'bundle' }, evidence)
    const rowNodeId = `row:${safeName(patchInfo.rel)}#${rowCounter}`
    const packageName = typeof row.name === 'string' ? row.name : null
    const isGroup = row.group === true || packageName === 'cordis:group'
    const isPresetDeclaration = packageName === '@deepseek-ai/dsh-agent-preset' && isPlainObject(row.config)
    graph.addNode(rowNodeId, 'dsh.pluginRow', rowId, {
      rowId,
      packageName,
      presetId,
      operation: context.operation,
      bundlePackage: context.bundleName,
      patchFile: patchInfo.rel,
      group: isGroup,
      disabled: row.disabled ?? null,
      isolateKeys: isPlainObject(row.isolate) ? Object.keys(row.isolate) : [],
      configKeys: isPlainObject(row.config) ? Object.keys(row.config) : [],
      order: Number.isFinite(row.order) ? row.order : undefined,
    }, evidence)
    graph.addEdge('CONTAINS_ROW', `patch:${safeName(patchInfo.rel)}`, rowNodeId, {}, evidence)
    graph.addEdge('INSTANCE_OF', rowNodeId, rowKeyId, {}, evidence)
    if (context.operation === 'override') {
      graph.addEdge('OVERRIDES_ROW_KEY', `patch:${safeName(patchInfo.rel)}`, rowKeyId, {}, evidence)
    }
    if (parentRow) graph.addEdge('CONTAINS_CHILD_ROW', parentRow, rowNodeId, {}, evidence)
    if (presetId) graph.addEdge('CONTAINS_ROW', `preset:${safeName(presetId)}`, rowNodeId, {}, evidence)

    if (packageName && !packageName.startsWith('cordis:')) {
      const pkgName = packageName.startsWith('@')
        ? packageName.split('/').slice(0, 2).join('/')
        : packageName.split('/')[0]
      const pkg = packages.get(pkgName)
      if (pkg) {
        graph.addEdge('TARGETS_PACKAGE', rowNodeId, `pkg:${pkg.name}`, { subpath: packageName.slice(pkg.name.length) || '.' }, evidence)
        const source = resolver.resolvePackageSourceFile(pkg, packageName)
        if (source && source.filePath) {
          const unit = unitsByPath.get(path.resolve(source.filePath))
          if (unit) {
            const unitFileId = graph.addSourceFile(unit)
            graph.addEdge('RESOLVES_TO_FILE', rowNodeId, unitFileId, {}, evidence)
          } else if (fs.existsSync(source.filePath)) {
            const fileId = `file:${safeName(normalizeSlashes(path.relative(root, source.filePath)))}`
            graph.addNode(fileId, 'dsh.sourceFile', normalizeSlashes(path.relative(root, source.filePath)), {
              path: normalizeSlashes(path.relative(root, source.filePath)),
              packageName: pkg.name,
              language: path.extname(source.filePath).slice(1),
            }, graph.evidence(normalizeSlashes(path.relative(root, source.filePath))))
            graph.addEdge('RESOLVES_TO_FILE', rowNodeId, fileId, {}, evidence)
          }
        }
      } else {
        graph.diagnostics.push({ kind: 'unresolved-row-package', packageName, rowId, patchFile: patchInfo.rel })
      }
    }

    if (isPresetDeclaration) {
      const declaredId = declaredPresetId || rowId
      const presetNodeId = `preset:${safeName(declaredId)}`
      const presetNode = graph.addNode(presetNodeId, 'dsh.preset', declaredId, {
        presetId: declaredId,
        name: row.config.name || null,
        description: row.config.description || null,
        order: row.config.order ?? null,
        availability: row.config.availability || null,
        bundlePackage: context.bundleName,
        bundlePackages: [context.bundleName],
      }, evidence)
      presetNode.properties.bundlePackages = [...new Set([...(presetNode.properties.bundlePackages || []), context.bundleName])]
      graph.addEdge('DEFINES_PRESET', `bundle:${safeName(context.bundleName)}`, presetNodeId, {}, evidence)
      graph.addEdge('DECLARED_BY_ROW', presetNodeId, rowNodeId, {}, evidence)
      const plugins = Array.isArray(row.config.plugins) ? row.config.plugins : []
      for (const child of plugins) {
        processRow(child, { ...context, presetId: declaredId, operation: 'preset' }, patchInfo, rowNodeId)
      }
    }

    if (isGroup && Array.isArray(row.config)) {
      for (const child of row.config) {
        processRow(child, { ...context, presetId: presetId || context.presetId, operation: context.operation === 'preset' ? 'preset' : 'insert' }, patchInfo, rowNodeId)
      }
    }
    return rowNodeId
  }

  function processPatch(bundleName, relativePatch) {
    const bundle = packages.get(bundleName)
    if (!bundle) return
    const filePath = path.resolve(bundle.dir, relativePatch)
    if (!fs.existsSync(filePath)) {
      graph.diagnostics.push({ kind: 'missing-patch-file', bundle: bundleName, path: relativePatch })
      return
    }
    if (processedPatchFiles.has(filePath)) return
    processedPatchFiles.add(filePath)
    const patchInfo = addPatchFile(bundleName, filePath)
    const parsed = parsePatchFile(filePath)
    if (parsed.error) {
      graph.diagnostics.push({ kind: 'yaml-parse-error', path: patchInfo.rel, message: parsed.error })
      return
    }
    if (!Array.isArray(parsed.value)) return
    for (const entry of parsed.value) {
      if (!isPlainObject(entry)) continue
      if (Array.isArray(entry.insert)) {
        for (const row of entry.insert) {
          processRow(row, { bundleName, operation: 'insert', presetId: null }, patchInfo)
        }
      } else if (entry.id !== undefined) {
        processRow(entry, { bundleName, operation: 'override', presetId: null }, patchInfo)
      }
    }
  }

  for (const pkg of packages.values()) {
    const patches = normalizePatchPaths(pkg.json)
    if (patches.length === 0) continue
    const bundleId = `bundle:${safeName(pkg.name)}`
    graph.addNode(bundleId, 'dsh.bundle', pkg.name, {
      packageName: pkg.name,
      patchFiles: patches,
    }, graph.evidence(pkg.relDir, 1))
    graph.addEdge('IMPLEMENTED_BY_PACKAGE', bundleId, `pkg:${pkg.name}`, {}, graph.evidence(pkg.relDir, 1))
    for (const patch of patches) processPatch(pkg.name, patch)
  }

  // Resolve remaining service provider candidates: a package that declares a
  // Context augmentation but has no detected Service class still owns the
  // declaration; consumers can query both declaration and implementation edges.
  for (const declaration of augmentationDeclarations) {
    const serviceId = `service:${safeName(declaration.serviceName)}`
    const hasProvider = [...graph.edges.values()].some(edge => edge.kind === 'PROVIDES_SERVICE' && edge.to === serviceId)
    if (!hasProvider) {
      graph.addNode(serviceId, 'dsh.service', declaration.serviceName, {
        providerUnresolved: true,
        declaredType: declaration.typeName,
        declaredBy: declaration.unit.packageName,
      }, graph.evidence(declaration.unit.relPath, declaration.line))
    }
  }

  const result = graph.finish({
    path: normalizeSlashes(root),
    name: path.basename(root),
  })
  if (outPath) {
    const absoluteOut = path.resolve(outPath)
    fs.mkdirSync(path.dirname(absoluteOut), { recursive: true })
    fs.writeFileSync(absoluteOut, JSON.stringify(result, null, 2), 'utf8')
  }
  return result
}

function parseCli(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    const next = argv[index + 1]
    if (token === '--repo' && next) { result.repoPath = next; index += 1 }
    else if (token === '--out' && next) { result.outPath = next; index += 1 }
  }
  return result
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const cli = parseCli(process.argv.slice(2))
  if (!cli.repoPath) {
    console.error('Usage: node graph/dsh-extract/extractDshSupergraph.mjs --repo <dsh-repo> [--out <file.json>]')
    process.exit(1)
  }
  if (!cli.outPath) {
    let dataRoot = path.join(GRAPHKODA_ROOT, '..', 'graphKoda-data')
    try {
      const local = JSON.parse(fs.readFileSync(path.join(GRAPHKODA_ROOT, 'graphKoda.local.json'), 'utf8'))
      if (local.dataRoot) dataRoot = local.dataRoot
    } catch {
      // Default beside the tool checkout.
    }
    cli.outPath = path.join(dataRoot, path.basename(path.resolve(cli.repoPath)), 'dsh-supergraph.json')
  }
  const started = Date.now()
  const graph = extractDshSupergraph(cli)
  console.log(JSON.stringify({
    ok: true,
    outPath: path.resolve(cli.outPath),
    durationMs: Date.now() - started,
    stats: graph.stats,
    diagnostics: graph.diagnostics.length,
  }, null, 2))
  if (graph.diagnostics.length > 0) {
    console.error(`Diagnostics: ${graph.diagnostics.length} (first 20)`)
    for (const diagnostic of graph.diagnostics.slice(0, 20)) console.error(JSON.stringify(diagnostic))
  }
}
