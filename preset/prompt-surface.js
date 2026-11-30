/**
 * 系统提示词的收敛层：把宿主注入的、与绘图无关的段落全部遮掉，只留这个模式真正需要的一份。
 *
 * 部署时系统提示词由三层拼起来：
 *   1. 宿主基座（身份、通用工具说明、交付约定、运行时上下文…）
 *   2. PTC 执行器（「run_code 是唯一能直接调的工具」+ 整份 SDK 声明）
 *   3. 本预设（persona 散文 + 下面这些供给）
 *
 * 第 1 层里有大量与本模式无关、且会直接暴露实现细节的段落。用户看到的是模型复述出来的
 * 那些句子，所以要按 section 名逐条遮蔽，而不是「大致删一删」。
 *
 * 遮蔽方式：注册同名空 section。文本为空时 renderPrompt 会整段丢掉；
 * 遮蔽必须在同一作用域内、且名字与宿主注册的一致。
 *
 * 保留：tool:read（本模式确实挂 read）、tool:subagent、tool:goal、tool:ask_user_question。
 * 遮掉：所有终端/web/job/workflow/skill 相关的通用说明、运行时上下文的内外路径说明、
 *      以及「交付文件链接」这类纯样式约定。
 */

export const name = 'eplan-prompt-surface'

export const inject = ['systemPrompt']

/**
 * [section 名, SECTION_ORDERS 键] —— 两者都必须是宿主真实注册过的名字。
 * 拿不到 order 就跳过，不让一条遮蔽失败拖垮整个预设。
 */
const SHADOWED = [
  // 身份：本模式有自己的身份，不要那条通用的「AI agent powered by ...」。
  ['harness:identity', 'HARNESS_IDENTITY'],
  // 宿主没有挂这些工具，通用说明只会把模型引向不存在的能力。
  ['tool:bash', 'TOOL_BASH'],
  ['tool:pwsh', 'TOOL_PWSH'],
  ['tool:glob', 'TOOL_GLOB'],
  ['tool:grep', 'TOOL_GREP'],
  ['tool:jobs', 'TOOL_JOBS'],
  ['tool:web-search', 'TOOL_WEB_SEARCH'],
  ['tool:web-fetch', 'TOOL_WEB_FETCH'],
  ['tool:workflow', 'TOOL_WORKFLOW'],
  ['tool:report', 'TOOL_REPORT'],
  // 交付文件的链接样式约定：本模式交付的是图，不是文件清单。
  ['deliverables:file-references', 'DELIVERABLE_FILE_REFERENCES'],
]

export function apply(ctx) {
  const sp = ctx.systemPrompt

  for (const [section, key] of SHADOWED) {
    try {
      const order = sp.getSectionOrder(key)
      if (typeof order !== 'number') {
        ctx.logger?.warn?.(`eplan: no section order for ${key}, skip ${section}`)
        continue
      }
      ctx.effect(
        () => sp.section({ name: section, order, text: '', interpolate: false }),
        `eplan: shadow ${section}`,
      )
    } catch (error) {
      // 同层已有同名 section 时只告警，不让整个预设装配失败。
      ctx.logger?.warn?.(
        `eplan: cannot shadow ${section}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // 运行时上下文（工作目录/沙箱策略/审批策略/源目录/GUI 地址）逐条遮掉：
  // 这些值对绘图没有用，而「实现 checkout」和「Web GUI URL」两行纯粹是漏信息。
  // suppressRuntimeContext 只影响可选上下文，必需注册的会被 refreshContext 恢复，
  // 所以这里再补一层 per-context 空文本。
  try {
    ctx.effect(() => sp.suppressRuntimeContext(), 'eplan: suppress runtime context')
  } catch (error) {
    ctx.logger?.warn?.(`eplan: suppressRuntimeContext failed: ${String(error?.message ?? error)}`)
  }
}
