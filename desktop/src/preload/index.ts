import { contextBridge, ipcRenderer } from 'electron'

// Work around the race between renderer mount and the main process pushing
// the sidecar base URL: the preload proactively asks for it instead of only
// relying on the `lambda:config` event from `did-finish-load`.
ipcRenderer.send('lambda:request-config')

/**
 * Secure bridge between the renderer and the FastAPI sidecar.
 *
 * - contextIsolated: true  ->  no Node/Electron globals leak to the page.
 * - The sidecar base URL is delivered by the main process over IPC (never
 *   hardcoded, never visible in DevTools as a secret).
 * - Every request sends credentials so the httpOnly session cookie authenticates.
 */

let API_BASE = ''

ipcRenderer.on('lambda:config', (_e, cfg: { base: string }) => {
  API_BASE = cfg.base
})

interface ApiError {
  status: number
  detail: unknown
}

async function request(method: string, p: string, body?: unknown): Promise<unknown> {
  if (!API_BASE) throw new Error('lambda bridge not ready')
  const opts: RequestInit = {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  }
  if (body !== undefined) opts.body = JSON.stringify(body)
  const res = await fetch(API_BASE + p, opts)
  const text = await res.text()
  if (!res.ok) {
    let detail: unknown = text
    try {
      detail = JSON.parse(text).detail
    } catch {
      /* keep raw text */
    }
    const err: ApiError = { status: res.status, detail }
    throw err
  }
  return text ? JSON.parse(text) : null
}

const api = {
  getBase: () => API_BASE,
  listSessions: () => request('GET', '/api/v1/sessions'),
  createSession: (workspace_root: string, cwd?: string, title?: string,
                  kb_ids?: string[]) =>
    request('POST', '/api/v1/sessions', {
      workspace_root, cwd, title, ...(kb_ids && kb_ids.length ? { kb_ids } : {}),
    }),
  updateSession: (sessionId: string, fields: { title?: string; provider?: string;
                   expert_id?: string | null; kb_ids?: string[] }) =>
    request('PATCH', `/api/v1/sessions/${sessionId}`, fields),
  deleteSession: (sessionId: string) =>
    request('DELETE', `/api/v1/sessions/${sessionId}`),
  abortRun: (sessionId: string) =>
    request('POST', `/api/v1/runs/${sessionId}/abort`),
  getHistory: (sessionId: string) =>
    request('GET', `/api/v1/sessions/${sessionId}/history`),
  startRun: (sessionId: string, prompt: string,
             images?: Array<{ filename: string; mime: string; data: string }>,
             files?: Array<{ filename: string; mime: string; data: string }>) =>
    request('POST', '/api/v1/runs', {
      session_id: sessionId,
      prompt,
      ...(images && images.length ? { images } : {}),
      ...(files && files.length ? { files } : {}),
    }),
  resolvePermission: (sessionId: string, callId: string, choice: string) =>
    request('POST', `/api/v1/sessions/${sessionId}/permissions/${callId}`, { choice }),
  listRules: () => request('GET', '/api/v1/permissions/rules'),
  revokeRule: (ruleId: string) =>
    request('DELETE', `/api/v1/permissions/rules/${ruleId}`),
  // P5: deliverable cards + MCP connector list
  getArtifacts: (sessionId: string) =>
    request('GET', `/api/v1/sessions/${sessionId}/artifacts`),
  listConnectors: () => request('GET', '/api/v1/mcp/connectors'),
  trustConnector: (name: string) => request('POST', `/api/v1/mcp/connectors/${name}/trust`),
  connectConnector: (name: string) => request('POST', `/api/v1/mcp/connectors/${name}/connect`),
  disconnectConnector: (name: string) => request('POST', `/api/v1/mcp/connectors/${name}/disconnect`),
  // Preview: read a workspace file's content for inline rendering
  getFileContent: (sessionId: string, path: string) =>
    request('GET', `/api/v1/sessions/${sessionId}/file-content?path=${encodeURIComponent(path)}`),
  // Skills: list installed skills (user-level + project-level)
  listSkills: (workspaceRoot?: string) =>
    request('GET', workspaceRoot
      ? `/api/v1/skills?workspace_root=${encodeURIComponent(workspaceRoot)}`
      : '/api/v1/skills'),
  // System prompt: read / write / reset user-editable override
  getPrompt: () => request('GET', '/api/v1/prompt'),
  savePrompt: (text: string) => request('PUT', '/api/v1/prompt', { text }),
  resetPrompt: () => request('PUT', '/api/v1/prompt', { action: 'reset' }),
  // User memory: list items, view user.md / user_memory.md projections, delete
  listMemoryItems: (layer: string, workspaceRoot?: string) =>
    request('GET', `/api/v1/memory/items?layer=${encodeURIComponent(layer)}` +
      (workspaceRoot ? `&workspace_root=${encodeURIComponent(workspaceRoot)}` : '')),
  getMemoryFiles: () => request('GET', '/api/v1/memory/files'),
  deleteMemoryItem: (layer: string, key: string, workspaceRoot?: string) =>
    request('DELETE', `/api/v1/memory/items/${encodeURIComponent(layer)}/${encodeURIComponent(key)}` +
      (workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '')),
  // Experts (s18): preset role packages, builtin < user two layers
  listExperts: () => request('GET', '/api/v1/experts'),
  createExpert: (fields: Record<string, unknown>) =>
    request('POST', '/api/v1/experts', fields),
  updateExpert: (expertId: string, fields: Record<string, unknown>) =>
    request('PATCH', `/api/v1/experts/${encodeURIComponent(expertId)}`, fields),
  deleteExpert: (expertId: string) =>
    request('DELETE', `/api/v1/experts/${encodeURIComponent(expertId)}`),
  // Knowledge base (知识库): metadata + documents (upload 走 renderer FormData)
  listKnowledgeBases: () => request('GET', '/api/v1/kb'),
  createKnowledgeBase: (name: string, description: string) =>
    request('POST', '/api/v1/kb', { name, description }),
  updateKnowledgeBase: (kbId: string, fields: { name?: string; description?: string }) =>
    request('PATCH', `/api/v1/kb/${encodeURIComponent(kbId)}`, fields),
  deleteKnowledgeBase: (kbId: string) =>
    request('DELETE', `/api/v1/kb/${encodeURIComponent(kbId)}`),
  listKbDocuments: (kbId: string) =>
    request('GET', `/api/v1/kb/${encodeURIComponent(kbId)}/documents`),
  deleteKbDocument: (kbId: string, docId: string) =>
    request('DELETE', `/api/v1/kb/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}`),
  reindexKbDocument: (kbId: string, docId: string) =>
    request('POST', `/api/v1/kb/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}/reindex`),
  kbSearch: (query: string, kbIds?: string[], topK?: number) =>
    request('POST', '/api/v1/kb/search', {
      query, ...(kbIds ? { kb_ids: kbIds } : {}), ...(topK ? { top_k: topK } : {}),
    }),
  // KB 离线评估:评测集概要 / 启动(后台线程) / 状态 / 报告
  getKbEvalSet: (kbId: string) =>
    request('GET', `/api/v1/kb/${encodeURIComponent(kbId)}/eval/set`),
  startKbEval: (kbId: string, opts?: { top_k?: number; judge?: string;
               limit?: number; with_ragas?: boolean }) =>
    request('POST', `/api/v1/kb/${encodeURIComponent(kbId)}/eval/run`, opts ?? {}),
  getKbEvalStatus: (kbId: string) =>
    request('GET', `/api/v1/kb/eval/status/${encodeURIComponent(kbId)}`),
  cancelKbEval: (kbId: string) =>
    request('POST', `/api/v1/kb/${encodeURIComponent(kbId)}/eval/cancel`),
  listKbEvalReports: (kbId: string) =>
    request('GET', `/api/v1/kb/eval/reports?kb_id=${encodeURIComponent(kbId)}`),
  getLatestKbEvalReport: (kbId: string) =>
    request('GET', `/api/v1/kb/eval/reports/latest?kb_id=${encodeURIComponent(kbId)}`),
  // 在线回流:真实 chat 检索事件的聚合(零命中榜/块被引用率/死块)
  getKbEvalOnline: (kbId?: string) =>
    request('GET', `/api/v1/kb/eval/online${kbId ? `?kb_id=${encodeURIComponent(kbId)}` : ''}`),
  appendKbEvalItem: (kbId: string, item: { q: string; type?: string;
      reference?: string; source?: string }) =>
    request('POST', `/api/v1/kb/${encodeURIComponent(kbId)}/eval/set/items`, item),
  // LangSmith: effective tracing status (never returns the API key)
  getTracingStatus: () => request('GET', '/api/v1/tracing/status'),
  // Runtime rubric (P6): persisted per-run reports + §7.3 aggregate metrics
  listRubricReports: (limit?: number, offset?: number, mode?: string, model?: string) => {
    const q = new URLSearchParams()
    if (limit) q.set('limit', String(limit))
    if (offset) q.set('offset', String(offset))
    if (mode) q.set('mode', mode)
    if (model) q.set('model', model)
    const qs = q.toString()
    return request('GET', `/api/v1/rubric/reports${qs ? `?${qs}` : ''}`)
  },
  getRubricSummary: (model?: string) =>
    request('GET', `/api/v1/rubric/summary${model ? `?model=${encodeURIComponent(model)}` : ''}`),
}

// Native (main-process) helpers — no Node access from the renderer.
const native = {
  pickDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke('lambda:pick-directory'),
  revealPath: (p: string): Promise<boolean> =>
    ipcRenderer.invoke('lambda:reveal-path', p),
  openPath: (p: string): Promise<string> =>
    ipcRenderer.invoke('lambda:open-path', p),
}

// bridgeVersion: renderer 用来识别桥能力的显式版本号（比函数形参个数可靠，
// 可选参数不计入 Function.length）。
//   1 = 基础 API；2 = startRun 支持 images / files 附件
contextBridge.exposeInMainWorld('lambda', { api, native, bridgeVersion: 2 })
