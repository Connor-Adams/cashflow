import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import ts from 'typescript'

/**
 * Regression guard: in production the API is on another host, so a bare
 * `/api/...` URL is answered by the web host with the app's own page. Links open
 * the app instead of the file, exports save HTML, and writes are lost. Every API
 * URL must go through the client in lib/api.ts or be prefixed with `apiBase()`.
 *
 * The scan looks at the places where the browser takes a URL (fetch, href,
 * window.open, ...) and follows variables and helper functions within the same
 * file. It cannot see a URL built in another file, so a shared URL helper must
 * return one that already includes the base, as `taxExportUrl` does.
 */

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** Response fields in which the server returns a path without its host. */
const SERVER_RELATIVE_FIELDS = new Set(['downloadUrl'])

const URL_FUNCTIONS = new Set(['fetch', 'sendBeacon'])
const URL_CONSTRUCTORS = new Set(['EventSource', 'WebSocket', 'Request', 'URL', 'Worker'])
const URL_PROPERTIES = new Set(['href', 'src', 'action', 'formAction', 'poster', 'data', 'to'])

function collectSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return collectSourceFiles(full)
    return /\.(tsx?|js)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : []
  })
}

function nameOf(node: ts.Expression): string | null {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  return null
}

/** The expression whose value the browser would load, if `node` is such a place. */
function urlTarget(node: ts.Node): ts.Expression | undefined {
  if (ts.isCallExpression(node)) {
    const name = nameOf(node.expression)
    if (name && URL_FUNCTIONS.has(name)) return node.arguments[0]
    if (ts.isPropertyAccessExpression(node.expression)) {
      const owner = nameOf(node.expression.expression)
      if (name === 'open' && (owner === 'window' || owner === 'globalThis')) return node.arguments[0]
      if ((name === 'assign' || name === 'replace') && owner === 'location') return node.arguments[0]
    }
    if (name === 'setAttribute') {
      const [attribute, value] = node.arguments
      return ts.isStringLiteralLike(attribute) && URL_PROPERTIES.has(attribute.text) ? value : undefined
    }
  }
  if (ts.isNewExpression(node) && URL_CONSTRUCTORS.has(nameOf(node.expression) ?? '')) {
    return node.arguments?.[0]
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const name = nameOf(node.left)
    if (name === 'location' || (ts.isPropertyAccessExpression(node.left) && URL_PROPERTIES.has(name ?? ''))) {
      return node.right
    }
  }
  if (ts.isJsxAttribute(node) && URL_PROPERTIES.has(node.name.getText())) {
    const value = node.initializer
    return value && ts.isJsxExpression(value) ? value.expression : (value as ts.StringLiteral | undefined)
  }
  if (ts.isPropertyAssignment(node) && URL_PROPERTIES.has(node.name.getText())) return node.initializer
  return undefined
}

/** Report `line: code` for each place that loads an API URL without its host. */
function bareApiUrls(source: string, fileName = 'x.tsx'): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)

  // What each name in this file can evaluate to. Scopes are ignored on purpose:
  // a clash can only report too much, never too little.
  const values = new Map<string, ts.Expression[]>()
  const addValue = (name: string, value: ts.Expression) =>
    values.set(name, [...(values.get(name) ?? []), value])
  const returnsOf = (fn: ts.Node): ts.Expression[] => {
    if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return [fn.body]
    const out: ts.Expression[] = []
    const visit = (node: ts.Node) => {
      if (ts.isReturnStatement(node) && node.expression) out.push(node.expression)
      if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit)
    }
    ts.forEachChild(fn, visit)
    return out
  }
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      addValue(node.name.text, node.initializer)
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      addValue(node.left.text, node.right)
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      for (const value of returnsOf(node)) addValue(node.name.text, value)
    }
    ts.forEachChild(node, collect)
  }
  collect(file)

  const isBare = (node: ts.Node, seen: Set<ts.Node> = new Set()): boolean => {
    if (seen.has(node)) return false
    seen.add(node)
    const any = (nodes: readonly ts.Node[]) => nodes.some((n) => isBare(n, seen))
    if (ts.isStringLiteralLike(node)) return /^\/api(?:[/?#]|$)/.test(node.text)
    if (ts.isTemplateExpression(node)) {
      if (node.head.text) return /^\/api(?:[/?#]|$)/.test(node.head.text)
      return isBare(node.templateSpans[0].expression, seen)
    }
    if (ts.isBinaryExpression(node)) {
      return node.operatorToken.kind === ts.SyntaxKind.PlusToken
        ? isBare(node.left, seen)
        : any([node.left, node.right])
    }
    if (ts.isConditionalExpression(node)) return any([node.whenTrue, node.whenFalse])
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
      return isBare(node.expression, seen)
    }
    if (ts.isIdentifier(node)) return any(values.get(node.text) ?? [])
    if (ts.isPropertyAccessExpression(node)) return SERVER_RELATIVE_FIELDS.has(node.name.text)
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return any(returnsOf(node))
    if (ts.isCallExpression(node)) {
      const callee = nameOf(node.expression)
      if (callee === 'useMemo' || callee === 'useCallback' || callee === 'String') return any(node.arguments.slice(0, 1))
      return ts.isIdentifier(node.expression) && isBare(node.expression, seen)
    }
    return false
  }

  const found: string[] = []
  const visit = (node: ts.Node) => {
    const target = urlTarget(node)
    if (target && isBare(target)) {
      const line = file.getLineAndCharacterOfPosition(target.getStart()).line + 1
      found.push(`${line}: ${node.getText().split('\n')[0]}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('API host guard', () => {
  it('no source file sends the browser to an API URL without apiBase()', () => {
    const files = [
      ...collectSourceFiles(path.join(frontendRoot, 'src')),
      ...collectSourceFiles(path.join(frontendRoot, 'public')),
    ]
    // The bookmarklets and the browser extension call the API too.
    for (const dir of ['bookmarklets', 'extension', 'pages']) {
      expect(files.some((f) => f.includes(path.join('src', dir) + path.sep)), dir).toBe(true)
    }
    const offenders = files.flatMap((file) =>
      bareApiUrls(readFileSync(file, 'utf8'), file).map((hit) => `${path.relative(frontendRoot, file)}:${hit}`),
    )
    expect(offenders, 'Use the client in lib/api.ts, or prefix the URL with apiBase().').toEqual([])
  })

  it.each([
    ["fetch('/api/x', { method: 'DELETE' })"],
    ['fetch(`/api/x/${id}`)'],
    ["window.open('/api/x?format=csv', '_blank')"],
    ["window.location.href = '/api/x'"],
    ["window.location = '/api/x'"],
    ["window.location.assign('/api/x')"],
    ["new EventSource('/api/stream')"],
    ["navigator.sendBeacon('/api/x')"],
    ["link.setAttribute('href', '/api/x')"],
    ['const a = <a href="/api/x">x</a>'],
    ['const a = <a href={`/api/docs/${id}/file`}>x</a>'],
    ["const a = <img src={ok ? '/api/x' : undefined} />"],
    ["const url = '/api/x' + qs; fetch(url)"],
    ["const url = `/api/x`; fetch(`${url}?a=1`)"],
    ["const url = () => { const p = 1; return `/api/x?${p}` }; window.open(url())"],
    ["function url() { return '/api/x' } fetch(url())"],
    ["const url = useMemo(() => '/api/x', []); fetch(url)"],
    ["let url = ''; url = '/api/x'; fetch(url)"],
    ['const a = <a href={row.downloadUrl}>x</a>'],
  ])('self-check: reports %s', (code) => {
    expect(bareApiUrls(code)).toHaveLength(1)
  })

  it.each([
    ["getJson('/api/x')"],
    ["useFetch('/api/x')"],
    ['fetch(`${apiBase()}/api/x`)'],
    ["fetch(apiBase() + '/api/x')"],
    ['const base = apiBase(); fetch(`${base}/api/x`)'],
    ['const a = <a href={`${apiBase()}${row.downloadUrl}`}>x</a>'],
    ['const a = <Link to="/apiary">x</Link>'],
    ["const label = '/api/audit/tokens'"],
  ])('self-check: accepts %s', (code) => {
    expect(bareApiUrls(code)).toEqual([])
  })
})
