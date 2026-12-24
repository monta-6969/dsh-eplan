// 工具遮蔽插件的离线测试：用假的 ctx 复刻 Cordis 的 restrict / on / effect 语义，
// 专测「apply 时还看不见的工具、之后才注册」这条真实踩过的坑。
//
// 名单从插件导入，不在测试里另抄一份 —— 抄过的那一版就和插件漂开了，
// 5 个断言一直红着没人发现（2026-11-16 修）。
//
//   node test/restrict-tools.test.mjs
import { DENY_LISTS, apply } from '../preset/restrict-tools.js'

let failed = 0
const ok = (condition, label) => {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}`)
  }
}

const REQUIRED = DENY_LISTS.required
const OPTIONAL = DENY_LISTS.optional
const ALL = [...REQUIRED, ...OPTIONAL]

const makeCtx = (known, { inherited = false } = {}) => {
  const state = {
    known: new Set(known),
    calls: [],
    removed: [],
    info: [],
    errors: [],
    handlers: new Map(),
    dispose: null,
  }
  const tools = {
    restrict({ deny }) {
      const unknown = deny.filter((name) => !state.known.has(name))
      if (unknown.length > 0) {
        const label = unknown.map((name) => `"${name}"`).join(', ')
        // 0.3 报错叫 global，0.4 改叫 inherited；插件两种文案都得认得。
        throw new Error(
          inherited
            ? `tools.restrict() names unknown inherited tool${unknown.length > 1 ? 's' : ''} ${label}; ` +
                `known inherited tools: ${[...state.known].sort().join(', ') || '(none)'}`
            : `tools.restrict() names unknown global tool${unknown.length > 1 ? 's' : ''} ${label}; ` +
                `known global tools: ${[...state.known].sort().join(', ') || '(none)'}`,
        )
      }
      state.calls.push([...deny])
      return () => state.removed.push([...deny])
    },
  }
  const ctx = {
    tools,
    logger: {
      info: (message) => state.info.push(message),
      error: (message) => state.errors.push(message),
    },
    on(type, handler) {
      const list = state.handlers.get(type) ?? []
      list.push(handler)
      state.handlers.set(type, list)
    },
    effect(fn) {
      state.dispose = fn()
    },
  }
  const emit = (type, ...args) => {
    for (const handler of state.handlers.get(type) ?? []) handler(...args)
  }
  return { ctx, state, emit }
}

console.log('清单本身')
{
  ok(REQUIRED.length > 0, `必选项 ${REQUIRED.length} 个`)
  ok(OPTIONAL.length > 0, `可选项 ${OPTIONAL.length} 个`)
  ok(new Set(ALL).size === ALL.length, '两个清单没有重复')
  // DSH 0.4 的全局 tool-fs 默认注册 apply_patch（与 edit 并列）；遮罩清单漏了它，
  // 它就会以宿主工具身份漏进 EPLAN 预设的作用域。
  ok(OPTIONAL.includes('apply_patch'), '0.4 全局 tool-fs 的 apply_patch 在遮罩清单里')
  // preset 自己注册或实际使用的工具绝不能被遮掉，否则 PTC 里就没有对应绑定。
  const keep = ['read', 'read_image', 'ask_user_question', 'create_goal', 'get_goal',
    'update_goal', 'subagent', 'video', 'compress', 'run_code']
  ok(keep.every((name) => !ALL.includes(name)), '不遮 preset 自己要用的工具')
}

console.log('apply 时全部在场')
{
  const { ctx, state } = makeCtx(ALL)
  apply(ctx)
  ok(state.calls.length === 1, '只调一次 restrict')
  ok(ALL.every((name) => state.calls[0].includes(name)), `${ALL.length} 个名字一次盖上`)
  ok(state.errors.length === 0 && state.info.length === 0, '没有日志噪音')
}

console.log('bili 的工具晚到（真实事故场景）')
{
  const { ctx, state, emit } = makeCtx(REQUIRED)
  apply(ctx)
  ok(state.calls.length === 1 && state.calls[0].length === REQUIRED.length, `apply 期只盖上已知的 ${REQUIRED.length} 个`)
  ok(state.info.some((m) => m.includes(OPTIONAL[0])), '晚到的名字只记一次 info')
  ok(state.errors.length === 0, '可选缺席不算错误')

  // 下一轮 bili 注册完，turn/start 再扫一遍。
  state.known = new Set(ALL)
  emit('session/event', {}, { type: 'turn/start' })
  ok(state.calls.length === 2 && state.calls[1].length === OPTIONAL.length, `turn/start 补盖 ${OPTIONAL.length} 个`)
  ok(state.calls[1].every((name) => OPTIONAL.includes(name)), '补盖的只是可选项')

  emit('session/event', {}, { type: 'turn/start' })
  emit('agent/created')
  ok(state.calls.length === 2, '没有新名字时不重复调 restrict')
}

console.log('必选项缺席')
{
  const pwsh7 = 'pwsh7_status'
  const known = ALL.filter((name) => name !== pwsh7)
  const { ctx, state } = makeCtx(known)
  apply(ctx)
  // pwsh7_status 是可选插件提供的：缺席只记 info，不报红。
  ok(state.errors.length === 0, '可选插件缺席不报 red')
  ok(state.info.some((m) => m.includes(pwsh7)), '可选项缺席记 info')
}

console.log('宿主内核工具缺席要报红')
{
  const { ctx, state } = makeCtx(ALL.filter((name) => name !== 'working_directory'))
  apply(ctx)
  ok(state.errors.length === 1 && state.errors[0].includes('working_directory'), '报一次 error 并点名')
}

console.log('0.4 宿主报错文案（names unknown inherited tool）')
{
  // 0.4 的 restrict 把报错从 global 改成 inherited。只认旧文案的话这里会一个名字
  // 都剔不出来，整轮 sweep 直接放弃 —— 需要的工具全漏进 EPLAN 预设作用域。
  const absent = [OPTIONAL[0], OPTIONAL[1]]
  const known = ALL.filter((name) => !absent.includes(name))
  const { ctx, state } = makeCtx(known, { inherited: true })
  apply(ctx)
  ok(state.calls.length === 1, '剥掉未知名字后重试成功（不是整轮放弃）')
  ok(
    known.every((name) => state.calls[0].includes(name)),
    '其余名字都盖上了',
  )
  ok(state.errors.length === 0, '缺席的是可选插件，不报红')
  ok(
    absent.every((name) => state.info.some((m) => m.includes(name))),
    '缺席的可选项逐个记了 info',
  )
}

console.log('卸载时撤销遮蔽')
{
  const { ctx, state } = makeCtx(ALL)
  apply(ctx)
  state.dispose()
  ok(state.removed.length === 1, 'disposer 被调用')
  ok(state.removed[0].length === ALL.length, '撤销的是同一批名字')
}

console.log('没有 tools.restrict 的宿主')
{
  const { ctx, state } = makeCtx(ALL)
  delete ctx.tools.restrict
  apply(ctx)
  ok(state.calls.length === 0, '什么都不做，不抛')
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
