import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import {
  DEFAULT_LAUNCH_CONFIG,
  LAUNCH_OPTIONS_ENV,
  LAUNCH_OPTIONS_FILE,
  loadLaunchConfig,
} from '../src/config'

const TMP_ROOT = uniqueTmpRoot('config')
let caseRoot: string

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  caseRoot = await mkdtemp(join(TMP_ROOT, 'case-'))
})

afterAll(async () => {
  // 自测自清：只删本文件这次运行取的临时根（caseRoot 在它下面）。
  await rm(TMP_ROOT, { force: true, recursive: true })
})

function envOf(configPath: string): NodeJS.ProcessEnv {
  return { [LAUNCH_OPTIONS_ENV]: configPath }
}

describe('launch-options.json 本地启动配置', () => {
  test('首次加载写带整行注释的模板，默认字段落盘（含 allowVariableWorkspace=false）', async () => {
    const dir = await mkdtemp(join(caseRoot, 'template-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    expect(loadLaunchConfig({ env: envOf(path), log: () => {} })).toEqual(DEFAULT_LAUNCH_CONFIG)
    const text = await readFile(path, 'utf8')
    expect(text.startsWith('//')).toBe(true)
    expect(text).toContain(`"model": ""`)
    expect(text).toContain(`"allowVariableWorkspace": false`)
    expect(text).toContain('allowVariableWorkspace')
    expect(text.split('\n').filter(line => line.trimStart().startsWith('//')).length).toBeGreaterThan(3)
  })

  test('env 覆盖路径生效；不写 env 时按 sessionCreateDir 落点', async () => {
    const dir = await mkdtemp(join(caseRoot, 'override-'))
    const overridePath = join(dir, 'override.json')
    const home = join(dir, 'home')
    expect(loadLaunchConfig({ env: envOf(overridePath), home, log: () => {} })).toEqual(DEFAULT_LAUNCH_CONFIG)
    expect(loadLaunchConfig({ env: {}, home, log: () => {} })).toEqual(DEFAULT_LAUNCH_CONFIG)
    const [fromOverride, fromDefault] = await Promise.all([
      readFile(overridePath, 'utf8'),
      readFile(join(home, '.dsh', 'bot', 'session-create', LAUNCH_OPTIONS_FILE), 'utf8'),
    ])
    expect(fromOverride).toContain('"team_mode": false')
    expect(fromDefault).toContain('"permission": "danger-full-access"')
  })

  test('已有配置的整行注释被剥离，非默认值生效', async () => {
    const dir = await mkdtemp(join(caseRoot, 'comments-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    await writeFile(path, [
      '// header',
      '{',
      '  // inline key comment on its own line',
      '  "model": "magpie-gateway/group/pool",',
      '  "effort": "high",',
      '  "permission": "auto",',
      '  "preset": "ptc",',
      '  "team_mode": true',
      '}',
      '',
    ].join('\n'))
    expect(loadLaunchConfig({ env: envOf(path), log: () => {} })).toEqual({
      model: 'magpie-gateway/group/pool',
      effort: 'high',
      permission: 'auto',
      preset: 'ptc',
      team_mode: true,
      workspace: '',
      folder: '',
      workDir: '',
      allowVariableWorkspace: false,
    })
  })

  test('老配置（只有 6 个键）照旧可读：新增字段缺省（位置空串、allowVariableWorkspace=false）', async () => {
    const dir = await mkdtemp(join(caseRoot, 'legacy-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    await writeFile(path, [
      '{',
      '  "model": "",',
      '  "effort": "",',
      '  "permission": "danger-full-access",',
      '  "preset": "auto",',
      '  "team_mode": false',
      '}',
      '',
    ].join('\n'))
    expect(loadLaunchConfig({ env: envOf(path), log: () => {} })).toEqual(DEFAULT_LAUNCH_CONFIG)
  })

  test('缺 allowVariableWorkspace 字段时按 false 读（向后兼容）', async () => {
    const dir = await mkdtemp(join(caseRoot, 'legacy-allow-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    await writeFile(path, JSON.stringify({
      model: '',
      effort: '',
      permission: 'danger-full-access',
      preset: 'auto',
      team_mode: false,
      workspace: '',
      folder: '',
      workDir: '',
    }), 'utf8')
    expect(loadLaunchConfig({ env: envOf(path), log: () => {} }).allowVariableWorkspace).toBe(false)
  })

  test('allowVariableWorkspace 可显式写 true/false；错类型 fail-closed', async () => {
    const dir = await mkdtemp(join(caseRoot, 'allow-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    await writeFile(path, JSON.stringify({
      ...DEFAULT_LAUNCH_CONFIG,
      allowVariableWorkspace: true,
    }), 'utf8')
    expect(loadLaunchConfig({ env: envOf(path), log: () => {} }).allowVariableWorkspace).toBe(true)

    await writeFile(path, JSON.stringify({
      ...DEFAULT_LAUNCH_CONFIG,
      allowVariableWorkspace: 'yes',
    }), 'utf8')
    expect(() => loadLaunchConfig({ env: envOf(path), log: () => {} })).toThrow(/allowVariableWorkspace 必须是布尔值/)
  })

  test('位置三个字段：写字符串即生效，模板里带它们的注释与键', async () => {
    const dir = await mkdtemp(join(caseRoot, 'placement-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    await writeFile(path, JSON.stringify({
      model: '',
      effort: '',
      permission: 'danger-full-access',
      preset: 'auto',
      team_mode: false,
      workspace: 'ws-1',
      folder: 'C:\\proj',
      workDir: 'C:\\work-session',
    }))
    const loaded = loadLaunchConfig({ env: envOf(path), log: () => {} })
    expect(loaded.workspace).toBe('ws-1')
    expect(loaded.folder).toBe('C:\\proj')
    expect(loaded.workDir).toBe('C:\\work-session')
    expect(loaded.allowVariableWorkspace).toBe(false)

    const fresh = join(dir, 'fresh', LAUNCH_OPTIONS_FILE)
    loadLaunchConfig({ env: envOf(fresh), log: () => {} })
    const text = await readFile(fresh, 'utf8')
    expect(text).toContain('"workspace": ""')
    expect(text).toContain('"folder": ""')
    expect(text).toContain('"workDir": ""')
    expect(text).toContain('"allowVariableWorkspace": false')
    expect(text).toContain('// workspace: 空串＝不指定工作区')
    expect(text).toContain('// folder: 只在 workspace/workDir 为空时生效')
    expect(text).toContain('// workDir: 工作会话落点目录')
    expect(text).toContain('allowVariableWorkspace')
  })

  test('未知字段、错类型、坏 model 一律 config-invalid', async () => {
    const dir = await mkdtemp(join(caseRoot, 'invalid-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    const bad = [
      '{"model":"","extra":1}',
      '{"model":42}',
      '{"model":"a"}',
      '{"model":"/a"}',
      '{"model":"a/"}',
      '{"team_mode":"true"}',
      '{"workspace":42}',
      '{"folder":true}',
      '{"workDir":42}',
      '{"allowVariableWorkspace":"yes"}',
      '[]',
      '{broken',
    ]
    for (const text of bad) {
      await writeFile(path, text)
      try {
        loadLaunchConfig({ env: envOf(path), log: () => {} })
        throw new Error(`expected config-invalid for ${text}`)
      } catch (error) {
        expect((error as Error).message).toContain(text === '{broken' ? 'JSON' : text.startsWith('[]') ? '对象' : 'launch-options.json')
        expect((error as { code?: string }).code).toBe('config-invalid')
      }
    }
  })

  test('已有配置读失败 fail-closed；落点目录不存在时先建目录再写模板', async () => {
    const dir = await mkdtemp(join(caseRoot, 'io-'))
    const badDir = join(dir, 'is-a-dir')
    await mkdir(badDir)
    const asDirectory = badDir
    expect(() => loadLaunchConfig({ env: envOf(asDirectory), log: () => {} })).toThrow(/config-invalid|读取 launch-options.json 失败/)

    const warnings: string[] = []
    const created = join(dir, 'missing', LAUNCH_OPTIONS_FILE)
    expect(loadLaunchConfig({ env: envOf(created), log: message => warnings.push(message) })).toEqual(DEFAULT_LAUNCH_CONFIG)
    expect(warnings).toEqual([])
    const text = await readFile(created, 'utf8')
    expect(text).toContain('"model": ""')
    expect(text).toContain('"permission": "danger-full-access"')
    expect(text).toContain('"team_mode": false')
  })

  // preset 初值恒为 auto（2026-12-16 定）：模板不再抄宿主 agentPresets.defaultId，
  // 宿主默认档改到运行时由 core.selectPreset 现读——模板抄一次就会变成旧值。
  test('首次生成模板：初值读宿主「新建会话」当前默认参数（preset 恒为 auto）', async () => {
    const dir = await mkdtemp(join(caseRoot, 'host-defaults-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    const host = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'prov-a', model: 'grp/pool', reasoningEffort: 'high' }) },
      permissionPresets: { defaultPreset: 'workspace-write' },
      agentPresets: { defaultId: 'ptc' },
      agentTeams: { defaultEnabled: true },
    }
    expect(loadLaunchConfig({ env: envOf(path), host, log: () => {} })).toEqual({
      model: 'prov-a/grp/pool',
      effort: 'high',
      permission: 'workspace-write',
      preset: 'auto',
      team_mode: true,
      workspace: '',
      folder: '',
      workDir: '',
      allowVariableWorkspace: false,
    })
    const text = await readFile(path, 'utf8')
    expect(text).toContain('"model": "prov-a/grp/pool"')
    expect(text).toContain('"effort": "high"')
    expect(text).toContain('"permission": "workspace-write"')
    expect(text).toContain('"preset": "auto"')
    expect(text).toContain('"team_mode": true')
    // 生成后 JSON 即单一事实源：再读走文件，不再碰宿主（宿主此刻改默认也不回写）。
    expect(loadLaunchConfig({ env: envOf(path), host: undefined, log: () => {} })).toEqual({
      model: 'prov-a/grp/pool',
      effort: 'high',
      permission: 'workspace-write',
      preset: 'auto',
      team_mode: true,
      workspace: '',
      folder: '',
      workDir: '',
      allowVariableWorkspace: false,
    })
  })

  test('宿主读不到默认参数时逐字段回落内置默认', async () => {
    const dir = await mkdtemp(join(caseRoot, 'host-empty-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    expect(loadLaunchConfig({ env: envOf(path), host: {}, log: () => {} })).toEqual(DEFAULT_LAUNCH_CONFIG)
    const text = await readFile(path, 'utf8')
    expect(text).toContain('"model": ""')
    expect(text).toContain('"permission": "danger-full-access"')
    expect(text).toContain('"preset": "auto"')
    expect(text).toContain('"team_mode": false')
  })

  test('宿主默认参数读取抛异常时逐字段回落，不让模板生成失败', async () => {
    const dir = await mkdtemp(join(caseRoot, 'host-throw-'))
    const path = join(dir, LAUNCH_OPTIONS_FILE)
    const host = {
      agentDefaultModel: { currentSelection: () => { throw new Error('boom') } },
      permissionPresets: { get defaultPreset(): string { throw new Error('boom') }, catalog: () => { throw new Error('boom') } },
      agentPresets: { get defaultId(): string { throw new Error('boom') } },
      agentTeams: { get defaultEnabled(): boolean { throw new Error('boom') } },
    }
    expect(loadLaunchConfig({ env: envOf(path), host, log: () => {} })).toEqual(DEFAULT_LAUNCH_CONFIG)
    expect((await readFile(path, 'utf8'))).toContain('"permission": "danger-full-access"')
  })
})