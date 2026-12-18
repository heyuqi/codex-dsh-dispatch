import { bridgeError } from '../domain/errors.js'
import type { SessionSnapshot } from '../domain/types.js'
import { assertNotBusy, isAbsolutePath, requireNonEmpty, submitSerial, type AppDeps } from './deps.js'

interface AttachInput {
  readonly sessionId: unknown
  readonly cwd: unknown
  readonly provider: unknown
  readonly model: unknown
}

/** Attach to an open, idle DSH session without prompting or changing its settings. */
export async function attachSession(deps: AppDeps, input: AttachInput) {
  return submitSerial(deps, async () => {
    const sessionId = requireNonEmpty(input.sessionId, 'sessionId')
    if (!/^session-[a-z0-9-]+$/i.test(sessionId)) {
      throw bridgeError('invalid-argument', '需要完整的 DSH 会话 ID')
    }
    const cwd = requireNonEmpty(input.cwd, 'cwd')
    if (!isAbsolutePath(cwd)) throw bridgeError('invalid-argument', '工作目录必须是绝对路径')
    const provider = requireNonEmpty(input.provider, 'provider')
    const model = requireNonEmpty(input.model, 'model')
    const existing = await deps.ports.registry.get(sessionId)
    if (existing !== null && (existing.attachedModel?.provider !== provider || existing.attachedModel.model !== model)) {
      throw bridgeError('invalid-argument', '会话已登记，不能用接入操作覆盖其原绑定', { sessionId })
    }
    const baseline = await deps.ports.session.readState({ sessionId })
    requireIdle(baseline, sessionId)
    const binding = await verifyBinding(deps, { sessionId, cwd, provider, model })
    if (existing !== null && (existing.workspaceId !== binding.workspaceId || existing.canonicalCwd !== binding.canonicalCwd)) {
      throw bridgeError('workspace-rejected', '会话已登记，不能覆盖工作区绑定', { sessionId })
    }
    await assertNotBusy(deps, binding.canonicalCwd, sessionId)
    const state = await deps.ports.session.readState({ sessionId })
    requireIdle(state, sessionId)
    if (state.cursor !== baseline.cursor) {
      throw bridgeError('workspace-busy', '校验期间会话发生变化，未接入', { sessionId })
    }
    if (existing === null) {
      await deps.ports.registry.upsert({
        sessionId,
        ...binding,
        lastRequestId: '',
        lastSourcePermission: null,
        baselineTurn: state.lastTurn,
        baselineCursor: state.cursor,
        attachedModel: { provider, model },
      })
    }
    return {
      sessionId, workspaceId: binding.workspaceId, cwd: binding.canonicalCwd, model: { provider, model },
      status: 'attached', alreadyAttached: existing !== null, cursor: state.cursor, lastTurn: state.lastTurn,
    }
  })
}

export function requireIdle(state: SessionSnapshot, sessionId: string): void {
  if (!state.active || state.running || state.queued !== false || state.pendingInput.length !== 0 || state.openTurnStartSeq !== null) {
    throw bridgeError('workspace-busy', '会话必须处于已打开且无运行、排队或待答回合的状态', { sessionId })
  }
}

export async function verifyBinding(
  deps: AppDeps,
  input: { sessionId: string; cwd: string; provider: string; model: string },
) {
  const binding = await deps.ports.session.identify({ sessionId: input.sessionId, cwd: input.cwd })
  const selection = await deps.ports.model.currentSelection({ sessionId: input.sessionId, liveOnly: true })
  if (selection?.provider !== input.provider || selection.model !== input.model) {
    throw bridgeError('model-unavailable', 'DSH 当前会话模型与明确指定的供应商及模型不符', { sessionId: input.sessionId })
  }
  return binding
}
