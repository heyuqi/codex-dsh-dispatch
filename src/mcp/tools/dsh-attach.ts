import { attachSession } from '../../app/attach-session.js'
import type { ToolDefinition } from './types.js'

export const ATTACH_TOOL: ToolDefinition = {
  name: 'dsh_attach',
  title: '接入已打开的 DSH 会话',
  description: '经用户授权，接入一个已打开且空闲的 DSH 会话，之后可用 dsh_send 的 queue 模式续派。' +
    '必须核对会话 ID、已登记的本地工作目录及会话当前供应商与模型。此工具仅登记绑定，不发送任务或修改会话权限。',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: 'DSH 桌面会话的完整 ID' },
      cwd: { type: 'string', description: '所授权工作区的绝对路径' },
      provider: { type: 'string', description: '会话当前供应商 ID，例如 local-ai' },
      model: { type: 'string', description: '会话当前模型 ID，例如 local-ai' },
    },
    required: ['sessionId', 'cwd', 'provider', 'model'],
    additionalProperties: false,
  },
  run: (deps, args) => attachSession(deps, {
    sessionId: args['sessionId'], cwd: args['cwd'], provider: args['provider'], model: args['model'],
  }),
}
