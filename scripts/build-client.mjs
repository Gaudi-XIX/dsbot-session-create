#!/usr/bin/env bun
// 构建客户端半边 dist/client.js —— 宿主 Web 壳按 window.__ModuleLoader__ 装载的单文件模块。
//
// 为什么用 bun 自身的 Bun.build：本仓没有 node_modules、也没有 typescript 依赖，
// bun 是唯一在场的工具（design D-7）。bun 的 CJS 产物把入口导出写在
// `module.exports = __toCommonJS(...)`，恰一处；外面包一层宿主 loader 契约即可：
// 首行守卫（D-8）→ `__ModuleLoader__.load({ id, factory: (require) => {` → 声明 module/exports
// （宿主 factory 只传 require，不注入 module/exports）→ bun 产物正文 → `return module.exports; } });`
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = resolve(root, 'client/index.ts')
const outFile = resolve(root, 'dist/client.js')
const MODULE_ID = 'dsbot-session-create'
const GUARD = 'if (typeof window === "undefined" || !window.__ModuleLoader__) { /* 宿主没有客户端装载器：整块不执行 */ } else {'
const OPEN = `window.__ModuleLoader__.load({ id: ${JSON.stringify(MODULE_ID)}, factory: (require) => {`
const PRELUDE = 'var module = { exports: {} }; var exports = module.exports;'
const CLOSE = 'return module.exports; } });'
const EXTERNALS = [ 'react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*' ]

function fail(message) {
  console.error(`build-client: ${message}`)
  process.exit(1)
}

const work = mkdtempSync(join(tmpdir(), 'dsc-client-'))
let raw = ''
try {
  const result = await Bun.build({
    entrypoints: [ entry ],
    target: 'browser',
    format: 'cjs',
    external: EXTERNALS,
    outdir: work,
    naming: 'client.raw.js',
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    fail('bun build 失败')
  }
  raw = readFileSync(join(work, 'client.raw.js'), 'utf8')
} finally {
  rmSync(work, { recursive: true, force: true })
}
if (raw.trim() === '') fail('bun build 产物为空')

// bun 的 CJS 产物自带一行 `return module.exports;`；factory 尾部另有那一行，剥掉免得重复。
const normalized = raw.replace(/\r\n/g, '\n')
const body = normalized.replace(/\n?\s*return module\.exports;\s*$/, '\n').trimEnd()
if (body.includes('return module.exports;')) fail('产物正文里还有 `return module.exports;`，剥尾逻辑需复核')

const text = [ GUARD, OPEN, PRELUDE, body, CLOSE, '}', '' ].join('\n')

function count(haystack, needle) {
  let total = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return total
    total += 1
    from = at + needle.length
  }
}

const problems = []
if (text.split('\n')[0] !== GUARD) problems.push('首行不是 __ModuleLoader__ 守卫（design D-8）')
if (count(text, `window.__ModuleLoader__.load({ id: ${JSON.stringify(MODULE_ID)}`) !== 1) problems.push('loader 调用不恰为 1 处')
if (count(text, 'module.exports = __toCommonJS(') !== 1) problems.push('`module.exports = __toCommonJS(` 不恰为 1 处')
if (!text.trimEnd().endsWith(CLOSE + '\n}')) problems.push('尾部形状不是 `return module.exports; } });` + 守卫闭合')
for (const specifier of [ 'react', '@deepseek-ai/dsh-client-ui-primitives' ]) {
  if (count(text, `require(${JSON.stringify(specifier)})`) < 1) problems.push(`外部依赖 ${specifier} 被内联了`)
}
if (problems.length > 0) fail('产物结构不符：\n  ' + problems.join('\n  '))

mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, text, 'utf8')
console.log(`build-client: ${outFile} (${Buffer.byteLength(text)} bytes)`)
