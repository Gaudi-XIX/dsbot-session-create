// preset 声明面判定：能力标签 / 包名前缀 / 工具名 / MCP 工具名的命中规则。
// 判据出处：src/preset-surface.ts 顶部注释（宿主 0.3.0 安装件的五份 presets/<id>.patch.yml）。
import { describe, expect, test } from 'bun:test'
import {
  MCP_PREFIX,
  SURFACE_MODULES,
  declaredModulesOfYaml,
  hitsSurface,
  missingSurfaces,
  parseRequired,
} from '../src/preset-surface'

describe('hitsSurface：一个标签/工具名在声明面里有没有', () => {
  const declared = ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-plugin-manager/tools']

  test('能力标签按提供模块命中（files → dsh-tool-fs）', () => {
    expect(hitsSurface('files', declared)).toBe(true)
    expect(hitsSurface('edit', declared)).toBe(true)
    expect(hitsSurface('bash', declared)).toBe(true)
  })

  test('工具名按提供模块命中（read → dsh-tool-fs）', () => {
    expect(hitsSurface('read', declared)).toBe(true)
    expect(hitsSurface('bash', declared)).toBe(true)
    expect(hitsSurface('cordis_inspect', declared)).toBe(false)
  })

  test('包名按前缀命中：声明里写子路径入口，要求父包也成立', () => {
    expect(hitsSurface('@deepseek-ai/dsh-plugin-manager', declared)).toBe(true)
    expect(hitsSurface('@deepseek-ai/dsh-plugin-manager/tools', declared)).toBe(true)
    expect(hitsSurface('@deepseek-ai/dsh-plugin', declared)).toBe(false)
  })

  test('声明面里没有的标签判缺失', () => {
    expect(hitsSurface('cordis', declared)).toBe(false)
    expect(missingSurfaces(['files', 'cordis'], declared)).toEqual(['cordis'])
  })

  test('MCP 工具名恒判缺失（不属任何档的声明面）', () => {
    expect(hitsSurface(`${MCP_PREFIX}context7__query-docs`, [...declared, '@deepseek-ai/dsh-mcp-client'])).toBe(false)
    expect(missingSurfaces([`${MCP_PREFIX}x__y`], declared)).toEqual([`${MCP_PREFIX}x__y`])
    expect(hitsSurface('mcp', [...declared, '@deepseek-ai/dsh-mcp-client'])).toBe(true)
  })
})

describe('parseRequired：条目形态的认定', () => {
  test('能力标签、工具名、包名、mcp__ 都算已知', () => {
    const parsed = parseRequired(['files', 'read', '@scope/pkg', 'mcp__a__b'])
    expect(parsed.unknown).toEqual([])
    expect(parsed.capabilities).toEqual(['files', 'read', '@scope/pkg', 'mcp__a__b'])
  })

  test('既不是标签也不是工具名、也不是包名/MCP → unknown', () => {
    expect(parseRequired(['filez', 'files']).unknown).toEqual(['filez'])
  })

  test('空白条目忽略；能力标签表覆盖需要的那几类', () => {
    expect(parseRequired(['  ', 'files']).capabilities).toEqual(['files'])
    for (const label of ['files', 'edit', 'write', 'search', 'bash', 'subagent', 'workflow', 'skill', 'document', 'cordis', 'plugins', 'web']) {
      expect(SURFACE_MODULES[label]).toBeDefined()
    }
  })
})

describe('declaredModulesOfYaml：从声明文本抽模块名', () => {
  test('readDocument 回来的 plugins 数组文本', () => {
    const text = "- id: fs\n  name: '@deepseek-ai/dsh-tool-fs'\n- id: bash\n  name: '@deepseek-ai/dsh-tool-bash'\n"
    expect(declaredModulesOfYaml(text)).toEqual(['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-bash'])
  })

  test('整份 patch.yml（plugins: 块）', () => {
    const text = [
      '- insert:',
      '    config:',
      '      plugins:',
      "        - name: '@deepseek-ai/dsh-tool-fs'",
      "        - name: '@deepseek-ai/dsh-tool-cordis'",
      '',
    ].join('\n')
    expect(declaredModulesOfYaml(text)).toEqual(['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-cordis'])
  })
})
