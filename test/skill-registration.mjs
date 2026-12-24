// 0.4 回归：按需技能注册给 DSH 的形状。
//
// DSH 0.4 的 skills.get() 会对注册的运行时技能跑 validateDefinition，要求
// content 是字符串、source 是字符串；老写法 content 用惰性函数、source 没写，
// 模型一调 skill(name) 就报 SKILL_INVALID_DEFINITION。这里用假 ctx 捕获
// skills.register() 的入参，把这两条钉住。
//
//   node test/skill-registration.mjs
import { apply, SKILL_MANIFEST } from '../preset/skill-docs.js'

let failed = 0
const check = (label, ok, detail = '') => {
  if (ok) {
    console.log(`  ✓ ${label}${detail ? `  ${detail}` : ''}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}${detail ? `  ${detail}` : ''}`)
  }
}

const registered = []
const ctx = {
  skills: {
    register(skill) {
      registered.push(skill)
      return () => {}
    },
  },
  effect(fn) {
    fn()
  },
  on() {},
  logger: { info() {}, warn() {}, error() {} },
}

apply(ctx)

check('每个清单技能都注册了', registered.length === SKILL_MANIFEST.length, `${registered.length}/${SKILL_MANIFEST.length}`)
const names = new Set(registered.map((skill) => skill.name))
check('注册的技能名与清单一致', SKILL_MANIFEST.every((entry) => names.has(entry.name)), [...names].join(','))

for (const skill of registered) {
  check(`${skill.name}: content 是字符串（0.4 校验）`, typeof skill.content === 'string', typeof skill.content)
  check(`${skill.name}: content 非空`, typeof skill.content === 'string' && skill.content.trim().length > 0,
    typeof skill.content === 'string' ? `${skill.content.length} 字` : '')
  check(`${skill.name}: 正文已去掉 YAML frontmatter`, typeof skill.content === 'string' && !/^---\r?\n/.test(skill.content), '')
  check(`${skill.name}: source 是字符串（0.4 校验）`, typeof skill.source === 'string' && skill.source.length > 0,
    String(skill.source))
  check(`${skill.name}: invocation 两个开关都是布尔`, skill.invocation?.modelInvocable === true && skill.invocation?.userInvocable === true,
    JSON.stringify(skill.invocation))
  check(`${skill.name}: description 非空`, typeof skill.description === 'string' && skill.description.trim().length > 0, '')
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
