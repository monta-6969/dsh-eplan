// server.mjs 高置信缺陷回归：每一条都起真实 server 进程走 JSON-RPC，而不是只读源码。
//
// 覆盖：
//   1) validate 某半检查没跑成（check/inspect 报错）不再给 pass，器件清单也不再误记 missing
//   2) status/brief：EPLAN 连着但没加载项目 → NO_PROJECT + open_project（不是 launch）
//   3) page_inspect{format:"both"} 出图失败不再吞掉错误
//   4) operation_rollback 撤回建页后释放页占位；alreadyUndone / 撤不了不动锁
//   5) workspace{action:"launch", path} 只给 path 也把项目路径传给桥接器
//   6) 台账目录 projectDir 拒绝 "." / ".." / ".. ."（Windows 会规范化成上级目录）
//
// 用 test/fixture-bridge.cs 现编一个按环境变量切换成功/失败形状的桥接器替身；
// 不需要 EPLAN，不碰用户项目；LOCALAPPDATA 指到临时目录，台账/锁/经验全部隔离。
// 找不到 csc.exe 时按「跳过」处理（和 select-match / tag-match 一样）。
//
//   node test/server-guards-offline.mjs
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(here, '..')
const serverPath = join(projectRoot, 'server', 'server.mjs')
const fixtureSource = join(here, 'fixture-bridge.cs')
const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')

if (!existsSync(csc) || !existsSync(fixtureSource)) {
  console.log(`跳过：找不到 ${existsSync(csc) ? fixtureSource : csc}`)
  process.exit(0)
}

// 把替身桥接器编到临时目录，不往仓库里落 exe。
const buildDir = mkdtempSync(join(tmpdir(), 'eplan-guards-build-'))
const fixtureExe = join(buildDir, 'fixture-bridge.exe')
try {
  execFileSync(csc, ['/nologo', '/target:exe', `/out:${fixtureExe}`, fixtureSource], { stdio: 'pipe' })
} catch (error) {
  console.error('编译 test/fixture-bridge.cs 失败：')
  console.error(String(error.stderr ?? '') || String(error.stdout ?? '') || error.message)
  process.exit(1)
}

let pass = 0
let fail = 0
const check = (label, ok, detail = '') => {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}${detail ? `  ${detail}` : ''}`)
  }
}

/** 起一个隔离的 server 进程，跑完保证杀掉。 */
async function withServer(name, env, run) {
  console.log(`\n── ${name} ────────────────────────────────────────`)
  const sandbox = mkdtempSync(join(tmpdir(), 'eplan-guards-'))
  const localAppData = join(sandbox, 'localappdata')
  mkdirSync(localAppData, { recursive: true })
  const configPath = join(sandbox, 'eplan.config.json')
  writeFileSync(
    configPath,
    JSON.stringify({ bridgeExe: fixtureExe, requestTimeoutMs: 30000, renderTheme: 'dark' }),
    'utf8',
  )

  const child = spawn(process.execPath, [serverPath], {
    cwd: projectRoot,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, LOCALAPPDATA: localAppData, EPLAN_MCP_CONFIG: configPath, ...env },
  })

  let nextId = 1
  const pending = new Map()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const resolver = pending.get(message.id)
      if (resolver) {
        pending.delete(message.id)
        resolver(message)
      }
    }
  })

  const rpc = (method, params) =>
    new Promise((done, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} 超时`))
      }, 60000)
      pending.set(id, (message) => {
        clearTimeout(timer)
        if (message.error) reject(new Error(JSON.stringify(message.error)))
        else done(message.result)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  const call = async (tool, args) => {
    const result = await rpc('tools/call', { name: tool, arguments: args })
    const texts = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text)
    const images = (result.content ?? []).filter((block) => block.type === 'image')
    let parsed = null
    try {
      parsed = texts[0] ? JSON.parse(texts[0]) : null
    } catch {
      parsed = null
    }
    return { result, texts, images, parsed, isError: result.isError === true }
  }

  try {
    await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'guards-offline', version: '0' },
    })
    await run({ call, localAppData, sandbox })
  } finally {
    await new Promise((done) => {
      if (child.exitCode !== null) return done()
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
        done()
      }, 3000)
      child.once('exit', () => {
        clearTimeout(timer)
        done()
      })
      try {
        child.kill()
      } catch {
        clearTimeout(timer)
        done()
      }
    })
  }
}

// ── 1) 没项目 + 自查没跑成 + 回退建页 + launch path-only + 台账目录 ─────────────
await withServer(
  'NO_PROJECT / validate 自查失败 / rollback 占位 / launch path / projectDir',
  {
    FIXTURE_STATUS: 'no-project',
    FIXTURE_CHECK: 'error',
    FIXTURE_INSPECT: 'empty',
    FIXTURE_LOOK: 'ok',
  },
  async ({ call, localAppData }) => {
    // status / brief：EPLAN 连着但没加载任何项目 → NO_PROJECT + open_project
    const status = await call('workspace', { action: 'status' })
    const st = status.parsed
    check('status: 没项目时错误码是 NO_PROJECT', st?.eplanCode === 'NO_PROJECT', String(st?.eplanCode))
    check(
      'status: nextSteps 让模型 open_project',
      String(st?.nextSteps?.[0] ?? '').includes('open_project'),
      JSON.stringify(st?.nextSteps?.[0]),
    )
    check(
      'status: nextSteps 不再让模型 launch',
      !String(st?.nextSteps?.join('\n') ?? '').includes('launch'),
      JSON.stringify(st?.nextSteps),
    )
    check(
      'status: message 明说没有加载任何项目',
      String(st?.message ?? '').includes('没有加载任何项目'),
      String(st?.message),
    )

    const brief = await call('workspace', { action: 'brief' })
    const br = brief.parsed
    check(
      'brief: ready=false 且给出 NO_PROJECT',
      br?.ready === false && br?.eplanCode === 'NO_PROJECT',
      `${br?.ready}/${br?.eplanCode}`,
    )
    check(
      'brief: nextSteps 首步是 open_project',
      String(br?.nextSteps?.[0] ?? '').includes('open_project'),
      JSON.stringify(br?.nextSteps?.[0]),
    )
    check(
      'brief: nextSteps 不再让模型 launch',
      !String(br?.nextSteps?.join('\n') ?? '').includes('launch'),
      JSON.stringify(br?.nextSteps),
    )
    check(
      'brief: 仍标 blocked 并带原因',
      br?.blocked === true && String(br?.message ?? '').includes('没有加载任何项目'),
      String(br?.message),
    )

    // validate：自查没跑成、几何这半跑成了 → 必须 fail（以前 pass）
    const v1 = await call('validate', { project: 'Demo', page: '=A/1' })
    check('validate: 自查失败不再给 pass', v1.isError === false && v1.parsed?.verdict === 'fail', String(v1.parsed?.verdict))
    check(
      'validate: errors 点明 EPLAN 自查没跑成',
      (v1.parsed?.errors ?? []).some((e) => e.includes('EPLAN 自查没跑成') && e.includes('EPLAN_TIMEOUT')),
      JSON.stringify(v1.parsed?.errors),
    )
    check(
      'validate: 自查失败时 hint 不许说可以交付',
      String(v1.parsed?.hint ?? '').includes('不能当 pass'),
      String(v1.parsed?.hint),
    )
    check(
      'validate: 结构正常读到时不给 geometrySkipped',
      v1.parsed?.geometrySkipped === undefined,
      String(v1.parsed?.geometrySkipped),
    )

    // launch：只给 path 也要把 .elk 路径当项目传给桥接器
    const target = join(localAppData, 'work', 'Demo.elk')
    const launch = await call('workspace', { action: 'launch', path: target, force: true })
    check(
      'launch: 只给 path 也有 projectPath',
      launch.isError === false && launch.parsed?.projectPath === resolve(target),
      `${launch.isError}/${launch.parsed?.projectPath}`,
    )
    check(
      'launch: 桥接器收到 project=解析后的路径',
      launch.parsed?.launch?.receivedArgs?.project === resolve(target),
      JSON.stringify(launch.parsed?.launch?.receivedArgs),
    )
    check(
      'launch: path 照原样传给桥接器',
      launch.parsed?.launch?.receivedArgs?.path === target,
      JSON.stringify(launch.parsed?.launch?.receivedArgs),
    )

    // projectDir："." / ".." / ".. ." 都不能把台账写到 projects/ 外面
    const baseDir = join(localAppData, 'eplan-mcp')
    for (const [label, project] of [
      ['..', '..'],
      ['.', '.'],
      ['.. .', '.. .'],
    ]) {
      const bad = await call('workspace', { action: 'plan_get', project })
      check(
        `projectDir: plan_get("${label}") 被 BAD_ARGUMENT 挡回`,
        bad.isError === true && bad.parsed?.code === 'BAD_ARGUMENT',
        `${bad.isError}/${bad.parsed?.code}`,
      )
    }
    const badPut = await call('workspace', { action: 'plan_put', project: '..', plan: [{ page: '=A/1' }] })
    check(
      'projectDir: plan_put("..") 被 BAD_ARGUMENT 挡回',
      badPut.isError === true && badPut.parsed?.code === 'BAD_ARGUMENT',
      `${badPut.isError}/${badPut.parsed?.code}`,
    )
    check(
      'projectDir: 没有写出 projects/../plan.jsonl',
      !existsSync(join(baseDir, 'plan.jsonl')),
      join(baseDir, 'plan.jsonl'),
    )
    check(
      'projectDir: 没有写出 projects/plan.jsonl',
      !existsSync(join(baseDir, 'projects', 'plan.jsonl')),
      join(baseDir, 'projects', 'plan.jsonl'),
    )
    const plan = await call('workspace', { action: 'plan_get', project: 'Demo' })
    check(
      'projectDir: 正常项目名照常可用',
      plan.isError === false &&
        resolve(plan.parsed?.file ?? '') === resolve(baseDir, 'projects', 'Demo', 'plan.jsonl'),
      String(plan.parsed?.file),
    )

    // operation_rollback：建页撤回成功要释放 page_create 的自动占位
    const create1 = await call('page_create', { project: 'Demo', name: '=STUB/1', nodes: [] })
    check(
      'page_create: 建页成功并自动占位',
      create1.isError === false && create1.parsed?.page === '=STUB/1',
      String(create1.parsed?.page),
    )
    const locked1 = await call('workspace', { action: 'claim', project: 'Demo', page: '=STUB/1', owner: 'other-session' })
    check(
      'page_create: 其它会话此时被 PAGE_LOCKED 挡住',
      locked1.isError === true && locked1.parsed?.code === 'PAGE_LOCKED',
      `${locked1.isError}/${locked1.parsed?.code}`,
    )
    const rollback1 = await call('operation_rollback', { operation_id: 'op-create-1' })
    check(
      'operation_rollback: 建页撤回成功并报告释放占位',
      rollback1.isError === false &&
        rollback1.parsed?.undone === true &&
        rollback1.parsed?.lockReleased === true,
      JSON.stringify(rollback1.parsed),
    )
    const free1 = await call('workspace', { action: 'claim', project: 'Demo', page: '=STUB/1', owner: 'other-session' })
    check(
      'operation_rollback: 撤回后别的会话能接手这一页',
      free1.isError === false && free1.parsed?.claimed === true,
      JSON.stringify(free1.parsed),
    )
    await call('workspace', { action: 'release', project: 'Demo', page: '=STUB/1' })

    // alreadyUndone：不重复释放别人后来接手的占位
    const createA = await call('page_create', { project: 'Demo', name: '=STUB/ALREADY', nodes: [] })
    check('page_create: =STUB/ALREADY 建页成功', createA.isError === false, JSON.stringify(createA.parsed))
    const rbAlready = await call('operation_rollback', { operation_id: 'op-already' })
    check(
      'operation_rollback: alreadyUndone 不释放占位',
      rbAlready.isError === false &&
        rbAlready.parsed?.alreadyUndone === true &&
        rbAlready.parsed?.lockReleased === undefined,
      JSON.stringify(rbAlready.parsed),
    )
    const stillLocked = await call('workspace', {
      action: 'claim',
      project: 'Demo',
      page: '=STUB/ALREADY',
      owner: 'other-session',
    })
    check(
      'operation_rollback: alreadyUndone 后原占位仍在',
      stillLocked.isError === true && stillLocked.parsed?.code === 'PAGE_LOCKED',
      `${stillLocked.isError}/${stillLocked.parsed?.code}`,
    )
    await call('workspace', { action: 'release', project: 'Demo', page: '=STUB/ALREADY' })

    // undone:false（撤不了）：同样不动锁
    const createN = await call('page_create', { project: 'Demo', name: '=STUB/NOTUNDO', nodes: [] })
    check('page_create: =STUB/NOTUNDO 建页成功', createN.isError === false, JSON.stringify(createN.parsed))
    const rbNo = await call('operation_rollback', { operation_id: 'op-notundo' })
    check(
      'operation_rollback: undone=false 不释放占位',
      rbNo.isError === false && rbNo.parsed?.undone === false && rbNo.parsed?.lockReleased === undefined,
      JSON.stringify(rbNo.parsed),
    )
    const stillLockedN = await call('workspace', {
      action: 'claim',
      project: 'Demo',
      page: '=STUB/NOTUNDO',
      owner: 'other-session',
    })
    check(
      'operation_rollback: 撤回失败时占位仍在',
      stillLockedN.isError === true && stillLockedN.parsed?.code === 'PAGE_LOCKED',
      `${stillLockedN.isError}/${stillLockedN.parsed?.code}`,
    )
    await call('workspace', { action: 'release', project: 'Demo', page: '=STUB/NOTUNDO' })

    // page_inspect{format:"both"} 正常出图时仍然给结构 + 图片（别把成功路改坏）
    const both = await call('page_inspect', { format: 'both', project: 'Demo', page: '=A/1' })
    check(
      'page_inspect(both): 出图成功时照常有结构和图片',
      both.isError === false &&
        both.texts.length === 1 &&
        both.images.length === 1 &&
        both.parsed?.page === '=A/1',
      `isError=${both.isError} texts=${both.texts.length} images=${both.images.length}`,
    )
  },
)

// ── 2) validate：两条检查都没跑成 ─────────────────────────────────────────────
await withServer(
  'validate：两条检查都没跑成',
  { FIXTURE_CHECK: 'error', FIXTURE_INSPECT: 'error' },
  async ({ call }) => {
    const v = await call('validate', { project: 'Demo', page: '=A/1' })
    check('validate: 两条都没跑成 → fail（不是 pass）', v.isError === false && v.parsed?.verdict === 'fail', String(v.parsed?.verdict))
    const errs = v.parsed?.errors ?? []
    check(
      'validate: 自查失败进 errors',
      errs.some((e) => e.includes('EPLAN 自查没跑成') && e.includes('EPLAN_TIMEOUT')),
      JSON.stringify(errs),
    )
    check(
      'validate: 结构读不到进 errors',
      errs.some((e) => e.includes('页面结构没读到') && e.includes('EPLAN_BLOCKED_BY_DIALOG')),
      JSON.stringify(errs),
    )
    check(
      'validate: geometrySkipped 仍在，hint 不许说可以交付',
      v.parsed?.geometrySkipped !== undefined && String(v.parsed?.hint ?? '').includes('不能当 pass'),
      `${v.parsed?.geometrySkipped} / ${v.parsed?.hint}`,
    )

    const v2 = await call('validate', { project: 'Demo', page: '=A/1', expectDevices: ['-F11', '-K21'] })
    const intent2 = v2.parsed?.intent
    check('validate: 结构读不到时器件清单标 skipped', intent2?.skipped !== undefined, JSON.stringify(intent2))
    check(
      'validate: 结构读不到时不把整张清单记成 missing',
      Array.isArray(intent2?.missing) && intent2.missing.length === 0,
      JSON.stringify(intent2?.missing),
    )
    check(
      'validate: 不再误报「意图清单里的器件没找到」',
      !(v2.parsed?.errors ?? []).some((e) => e.includes('意图清单里的器件没找到')),
      JSON.stringify(v2.parsed?.errors),
    )
    check('validate: 带 expectDevices 时仍是 fail', v2.parsed?.verdict === 'fail', String(v2.parsed?.verdict))
  },
)

// ── 3) validate：只读不到页面结构 ─────────────────────────────────────────────
await withServer(
  'validate：只读不到页面结构',
  { FIXTURE_CHECK: 'ok', FIXTURE_INSPECT: 'error' },
  async ({ call }) => {
    const v = await call('validate', { project: 'Demo', page: '=A/1' })
    check('validate: 只有几何这半没跑成也给 fail', v.isError === false && v.parsed?.verdict === 'fail', String(v.parsed?.verdict))
    const errs = v.parsed?.errors ?? []
    check(
      'validate: errors 点明页面结构没读到',
      errs.some((e) => e.includes('页面结构没读到') && e.includes('EPLAN_BLOCKED_BY_DIALOG')),
      JSON.stringify(errs),
    )
    check('validate: 不误报 EPLAN 自查没跑成', !errs.some((e) => e.includes('EPLAN 自查没跑成')), JSON.stringify(errs))
    check(
      'validate: geometrySkipped 与 hint 都在',
      v.parsed?.geometrySkipped !== undefined && String(v.parsed?.hint ?? '').includes('不能当 pass'),
      `${v.parsed?.geometrySkipped} / ${v.parsed?.hint}`,
    )

    const v2 = await call('validate', { project: 'Demo', page: '=A/1', expectDevices: ['-F11'] })
    check(
      'validate: 结构读不到时带 expectDevices 也不误报器件缺失',
      v2.parsed?.intent?.skipped !== undefined &&
        (v2.parsed?.intent?.missing ?? []).length === 0 &&
        !(v2.parsed?.errors ?? []).some((e) => e.includes('意图清单里的器件没找到')),
      JSON.stringify(v2.parsed?.intent),
    )
  },
)

// ── 4) validate：两条都跑成时结论照旧 ─────────────────────────────────────────
await withServer(
  'validate：检查都跑成时结论照旧',
  { FIXTURE_CHECK: 'ok', FIXTURE_INSPECT: 'devices' },
  async ({ call }) => {
    const ok = await call('validate', { project: 'Demo', page: '=A/1' })
    check('validate: 两条都过 → pass', ok.isError === false && ok.parsed?.verdict === 'pass', String(ok.parsed?.verdict))
    check(
      'validate: pass 时 errors 为空',
      Array.isArray(ok.parsed?.errors) && ok.parsed.errors.length === 0,
      JSON.stringify(ok.parsed?.errors),
    )

    const full = await call('validate', { project: 'Demo', page: '=A/1', expectDevices: ['-F11'] })
    check(
      'validate: expectDevices 命中时仍是 pass',
      full.parsed?.verdict === 'pass' &&
        full.parsed?.intent?.found === 1 &&
        (full.parsed?.intent?.missing ?? []).length === 0,
      JSON.stringify(full.parsed?.intent),
    )

    const missing = await call('validate', { project: 'Demo', page: '=A/1', expectDevices: ['-F11', '-U4'] })
    check(
      'validate: 真的缺器件时仍然报出来',
      missing.parsed?.verdict === 'fail' &&
        JSON.stringify(missing.parsed?.intent?.missing) === JSON.stringify(['-U4']) &&
        (missing.parsed?.errors ?? []).some((e) => e.includes('意图清单里的器件没找到：-U4')),
      JSON.stringify(missing.parsed?.errors),
    )
    check(
      'validate: 真缺器件时 hint 是普通修错提示',
      !String(missing.parsed?.hint ?? '').includes('没跑成'),
      String(missing.parsed?.hint),
    )
  },
)

// ── 5) status/brief：有项目但还没就绪，不能被误判成 NO_PROJECT ────────────────
await withServer(
  'status/brief：项目已加载但还没就绪',
  { FIXTURE_STATUS: 'starting' },
  async ({ call }) => {
    const st = await call('workspace', { action: 'status' })
    check(
      'status: 有项目时不会被误判成 NO_PROJECT',
      st.parsed?.eplanCode !== 'NO_PROJECT',
      String(st.parsed?.eplanCode),
    )
    check(
      'status: 仍说 EPLAN 连着但还没就绪',
      String(st.parsed?.message ?? '').includes('还没就绪'),
      String(st.parsed?.message),
    )

    const br = await call('workspace', { action: 'brief' })
    check(
      'brief: 有项目时不会误判成 NO_PROJECT',
      br.parsed?.eplanCode !== 'NO_PROJECT' && br.parsed?.project === 'Demo',
      `${br.parsed?.eplanCode}/${br.parsed?.project}`,
    )
  },
)

// ── 6) page_inspect{format:"both"}：出图失败不再吞掉错误 ─────────────────────
await withServer(
  'page_inspect both：出图失败不再被吞',
  { FIXTURE_INSPECT: 'devices', FIXTURE_LOOK: 'error' },
  async ({ call }) => {
    const both = await call('page_inspect', { format: 'both', project: 'Demo', page: '=A/1' })
    check('page_inspect(both): 出图失败要标 isError', both.isError === true, String(both.isError))
    check('page_inspect(both): 结构 + 错误各一条 text', both.texts.length === 2, `texts=${both.texts.length}`)
    let structure = null
    let lookError = null
    try {
      structure = JSON.parse(both.texts[0] ?? '')
    } catch {
      structure = null
    }
    try {
      lookError = JSON.parse(both.texts[1] ?? '')
    } catch {
      lookError = null
    }
    check(
      'page_inspect(both): 第一条仍是结构',
      structure?.page === '=A/1' && Array.isArray(structure?.problems),
      JSON.stringify(structure)?.slice(0, 140),
    )
    check(
      'page_inspect(both): 第二条带出发图错误码/原因',
      lookError?.ok === false &&
        lookError?.op === 'page_inspect' &&
        lookError?.lookError?.code === 'EPLAN_BLOCKED_BY_DIALOG' &&
        String(lookError?.message ?? '').includes('对话框'),
      JSON.stringify(lookError)?.slice(0, 240),
    )
    check('page_inspect(both): 没出图就没有 image 块', both.images.length === 0, `images=${both.images.length}`)
    check(
      'page_inspect(both): hint 提醒别当成已经看过图',
      String(lookError?.hint ?? '').includes('别当成已经看过图'),
      String(lookError?.hint),
    )
  },
)

console.log(`\n${fail === 0 ? '全部通过' : `失败 ${fail} 项`}：${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
