interface LambdaApi {
  getBase: () => string
  listSessions: () => Promise<unknown>
  createSession: (workspace_root: string, cwd?: string, title?: string,
    kbIds?: string[]) => Promise<unknown>
  updateSession: (sessionId: string, fields: { title?: string; provider?: string; expert_id?: string | null; kb_ids?: string[] }) => Promise<unknown>
  deleteSession: (sessionId: string) => Promise<unknown>
  getHistory: (sessionId: string) => Promise<unknown>
  startRun: (sessionId: string, prompt: string,
    images?: Array<{ filename: string; mime: string; data: string }>,
    files?: Array<{ filename: string; mime: string; data: string }>) => Promise<unknown>
  startRunWithAttachments: (sessionId: string, prompt: string,
    images: Array<{ filename: string; mime: string; data: string }>,
    files: Array<{ filename: string; mime: string; data: string }>) => Promise<unknown>
  abortRun: (sessionId: string) => Promise<unknown>
  resolvePermission: (sessionId: string, callId: string, choice: string) => Promise<unknown>
  listRules: () => Promise<unknown>
  revokeRule: (ruleId: string) => Promise<unknown>
  getArtifacts: (sessionId: string) => Promise<unknown>
  listConnectors: () => Promise<unknown>
  trustConnector: (name: string) => Promise<unknown>
  connectConnector: (name: string) => Promise<unknown>
  disconnectConnector: (name: string) => Promise<unknown>
  getFileContent: (sessionId: string, path: string) => Promise<unknown>
  listSkills: (workspaceRoot?: string) => Promise<unknown>
  getPrompt: () => Promise<unknown>
  savePrompt: (text: string) => Promise<unknown>
  resetPrompt: () => Promise<unknown>
  listMemoryItems: (layer: string, workspaceRoot?: string) => Promise<unknown>
  getMemoryFiles: () => Promise<unknown>
  deleteMemoryItem: (layer: string, key: string, workspaceRoot?: string) => Promise<unknown>
  listExperts: () => Promise<unknown>
  createExpert: (fields: Record<string, unknown>) => Promise<unknown>
  updateExpert: (expertId: string, fields: Record<string, unknown>) => Promise<unknown>
  deleteExpert: (expertId: string) => Promise<unknown>
  listKnowledgeBases: () => Promise<unknown>
  createKnowledgeBase: (name: string, description: string) => Promise<unknown>
  updateKnowledgeBase: (kbId: string, fields: { name?: string; description?: string }) => Promise<unknown>
  deleteKnowledgeBase: (kbId: string) => Promise<unknown>
  listKbDocuments: (kbId: string) => Promise<unknown>
  deleteKbDocument: (kbId: string, docId: string) => Promise<unknown>
  reindexKbDocument: (kbId: string, docId: string) => Promise<unknown>
  kbSearch: (query: string, kbIds?: string[], topK?: number) => Promise<unknown>
  getKbEvalSet: (kbId: string) => Promise<KbEvalSetInfo>
  startKbEval: (kbId: string, opts?: { top_k?: number; judge?: string;
    limit?: number; with_ragas?: boolean }) => Promise<unknown>
  getKbEvalStatus: (kbId: string) => Promise<KbEvalJob>
  cancelKbEval: (kbId: string) => Promise<unknown>
  listKbEvalReports: (kbId: string) => Promise<{ reports: KbEvalReportRow[] }>
  getLatestKbEvalReport: (kbId: string) => Promise<{ report: KbEvalReport | null;
    job: Partial<KbEvalJob> }>
  getKbEvalOnline: (kbId?: string) => Promise<KbOnlineSummary>
  appendKbEvalItem: (kbId: string, item: { q: string; type?: string;
    reference?: string; source?: string }) => Promise<{ status: string; count: number }>
  listRubricReports: (limit?: number, offset?: number, mode?: string, model?: string) => Promise<unknown>
  getRubricSummary: (model?: string) => Promise<unknown>
  getTracingStatus: () => Promise<unknown>
}

/** Native helpers bridged from the main process (no Node in the renderer). */
interface LambdaNative {
  pickDirectory: () => Promise<string | null>
  revealPath: (p: string) => Promise<boolean>
  openPath: (p: string) => Promise<string>
}

function getNative(): LambdaNative {
  const w = window as any
  if (!w.lambda || !w.lambda.native) {
    throw new Error('lambda native bridge 未就绪（请稍候或重启）')
  }
  return w.lambda.native as LambdaNative
}

function getLambda(): LambdaApi {
  const w = window as any
  if (!w.lambda || !w.lambda.api) {
    throw new Error('lambda bridge 未就绪（请稍候或重启）')
  }
  return w.lambda.api as LambdaApi
}

export const native = {
  pickDirectory: () => getNative().pickDirectory(),
  revealPath: (p: string) => getNative().revealPath(p),
  openPath: (p: string) => getNative().openPath(p),
}

/** 聊天图片附件的访问地址（<session>/uploads/，需 cookie 鉴权）。 */
export function sessionUploadUrl(sessionId: string, file: string): string {
  return `${getLambda().getBase()}/api/v1/sessions/${sessionId}/uploads/${encodeURIComponent(file)}`
}

export const api = {
  getBase: () => getLambda().getBase(),
  listSessions: () => getLambda().listSessions() as Promise<any[]>,
  createSession: (workspace_root: string, cwd?: string, title?: string, kbIds?: string[]) =>
    getLambda().createSession(workspace_root, cwd, title, kbIds) as Promise<any>,
  updateSession: (sid: string, fields: { title?: string; provider?: string; expert_id?: string | null; kb_ids?: string[] }) =>
    getLambda().updateSession(sid, fields) as Promise<any>,
  deleteSession: (sid: string) =>
    getLambda().deleteSession(sid) as Promise<any>,
  getHistory: (sid: string) => getLambda().getHistory(sid) as Promise<any[]>,
  startRun: (sid: string, prompt: string) =>
    getLambda().startRun(sid, prompt) as Promise<any>,
  startRunWithAttachments: (sid: string, prompt: string,
    images: Array<{ filename: string; mime: string; data: string }>,
    files: Array<{ filename: string; mime: string; data: string }>) =>
    // 不做任何前置"桥版本"拦截。历史上两版检测（Function.length 形参个数、
    // bridgeVersion 取值对象写错成 window.lambda.api）都恒误报，把全部附件
    // 发送挡在门外。桥接陈旧的唯一后果是旧窗口忽略附件参数（JS 静默丢弃
    // 多余实参），交给发送异常兜底与重启解决；preload 侧仍暴露 bridgeVersion
    // 供诊断，但不作为拦截依据。
    getLambda().startRun(sid, prompt,
      images.length ? images : undefined,
      files.length ? files : undefined) as Promise<any>,
  abortRun: (sid: string) => getLambda().abortRun(sid) as Promise<any>,
  resolvePermission: (sid: string, callId: string, choice: string) =>
    getLambda().resolvePermission(sid, callId, choice) as Promise<any>,
  listRules: () => getLambda().listRules() as Promise<any[]>,
  revokeRule: (ruleId: string) => getLambda().revokeRule(ruleId) as Promise<any>,
  getArtifacts: (sid: string) => getLambda().getArtifacts(sid) as Promise<any>,
  listConnectors: () => getLambda().listConnectors() as Promise<{ connectors: Array<{
    name: string; status: string; trusted: boolean; tools: string[]
  }> }>,
  trustConnector: (name: string) => getLambda().trustConnector(name) as Promise<{ status: string; connector: string }>,
  connectConnector: (name: string) => getLambda().connectConnector(name) as Promise<{ status: string; connector: string; tools: string[] }>,
  disconnectConnector: (name: string) => getLambda().disconnectConnector(name) as Promise<{ status: string; connector: string }>,
  getFileContent: (sid: string, path: string) =>
    getLambda().getFileContent(sid, path) as Promise<{ path: string; name: string; content: string; size: number; is_text: boolean }>,
  listWorkspaceFiles: async (root: string, depth?: number, search?: string) => {
    const params = new URLSearchParams({ root })
    if (depth) params.set('depth', String(depth))
    if (search) params.set('search', search)
    const resp = await fetch(`${getLambda().getBase()}/api/v1/workspace/tree?${params.toString()}`)
    if (!resp.ok) throw new Error((await resp.json()).detail || `HTTP ${resp.status}`)
    return (await resp.json()) as { root: string; items: WorkspaceFileItem[] }
  },
  readWorkspaceFile: async (root: string, path: string) => {
    const params = new URLSearchParams({ root, path })
    const resp = await fetch(`${getLambda().getBase()}/api/v1/workspace/read?${params.toString()}`)
    if (!resp.ok) throw new Error((await resp.json()).detail || `HTTP ${resp.status}`)
    return (await resp.json()) as { path: string; name: string; content: string; size: number; truncated: boolean }
  },
  listSkills: (workspaceRoot?: string) =>
    getLambda().listSkills(workspaceRoot) as Promise<{ skills: Array<{
      title: string
      summary: string
      read_when: string[]
      source: 'user' | 'project'
      permissions: { tools: string[]; network: boolean; read_paths: string[]; write_paths: string[] }
    }> }>,
  getPrompt: () => getLambda().getPrompt() as Promise<{ text: string; source: string; is_custom: boolean }>,
  savePrompt: (text: string) => getLambda().savePrompt(text) as Promise<{ text: string; source: string; is_custom: boolean; action: string; path?: string }>,
  resetPrompt: () => getLambda().resetPrompt() as Promise<{ text: string; source: string; is_custom: boolean; action: string; removed: boolean }>,
  listMemoryItems: (layer: string, workspaceRoot?: string) =>
    getLambda().listMemoryItems(layer, workspaceRoot) as Promise<{ items: MemoryItemRow[]; count: number }>,
  getMemoryFiles: () => getLambda().getMemoryFiles() as Promise<{
    dir: string
    files: Array<{ name: string; path: string; content: string }>
  }>,
  deleteMemoryItem: (layer: string, key: string, workspaceRoot?: string) =>
    getLambda().deleteMemoryItem(layer, key, workspaceRoot) as Promise<{ status: string; layer: string; key: string }>,
  listExperts: () =>
    getLambda().listExperts() as Promise<{ experts: ExpertRow[] }>,
  createExpert: (fields: {
    name: string; role?: string; systemPrompt?: string; color?: string;
    kbIds?: string[]; enabled?: boolean; replaceCore?: boolean
  }) => getLambda().createExpert(fields) as Promise<ExpertRow>,
  updateExpert: (expertId: string, fields: {
    name?: string; role?: string; systemPrompt?: string; color?: string;
    kbIds?: string[]; enabled?: boolean; replaceCore?: boolean
  }) => getLambda().updateExpert(expertId, fields) as Promise<ExpertRow>,
  deleteExpert: (expertId: string) =>
    getLambda().deleteExpert(expertId) as Promise<{ status: string; expert_id: string }>,
  listKnowledgeBases: () =>
    getLambda().listKnowledgeBases() as Promise<{ kbs: KbRow[] }>,
  createKnowledgeBase: (name: string, description: string) =>
    getLambda().createKnowledgeBase(name, description) as Promise<KbRow>,
  updateKnowledgeBase: (kbId: string, fields: { name?: string; description?: string }) =>
    getLambda().updateKnowledgeBase(kbId, fields) as Promise<KbRow>,
  deleteKnowledgeBase: (kbId: string) =>
    getLambda().deleteKnowledgeBase(kbId) as Promise<{ status: string; kb_id: string }>,
  listKbDocuments: (kbId: string) =>
    getLambda().listKbDocuments(kbId) as Promise<{ documents: KbDocumentRow[] }>,
  deleteKbDocument: (kbId: string, docId: string) =>
    getLambda().deleteKbDocument(kbId, docId) as Promise<{ status: string; doc_id: string }>,
  reindexKbDocument: (kbId: string, docId: string) =>
    getLambda().reindexKbDocument(kbId, docId) as Promise<KbDocumentRow>,
  /** multipart 上传：renderer 直连 sidecar（cookie 鉴权同 EventSource 先例） */
  uploadKbDocuments: async (kbId: string, files: File[]) => {
    const fd = new FormData()
    for (const f of files) fd.append('files', f, f.name)
    const res = await fetch(`${getLambda().getBase()}/api/v1/kb/${encodeURIComponent(kbId)}/documents`,
      { method: 'POST', credentials: 'include', body: fd })
    const text = await res.text()
    if (!res.ok) {
      let detail: unknown = text
      try { detail = JSON.parse(text).detail } catch { /* raw */ }
      throw { status: res.status, detail } as ApiErrorShape
    }
    return JSON.parse(text) as { documents: KbDocumentRow[]; rejected: Array<{ filename: string; reason: string }> }
  },
  kbSearch: (query: string, kbIds?: string[], topK?: number) =>
    getLambda().kbSearch(query, kbIds, topK) as Promise<{
      results: Array<{ doc_name: string; heading_path: string; text: string; score: number }>
      count: number
    }>,
  getKbEvalSet: (kbId: string) =>
    getLambda().getKbEvalSet(kbId) as Promise<KbEvalSetInfo>,
  startKbEval: (kbId: string, opts?: { top_k?: number; judge?: string;
    limit?: number; with_ragas?: boolean }) =>
    getLambda().startKbEval(kbId, opts) as Promise<{ status: string; n_items: number }>,
  getKbEvalStatus: (kbId: string) =>
    getLambda().getKbEvalStatus(kbId) as Promise<KbEvalJob>,
  cancelKbEval: (kbId: string) =>
    getLambda().cancelKbEval(kbId) as Promise<{ status: string }>,
  listKbEvalReports: (kbId: string) =>
    getLambda().listKbEvalReports(kbId) as Promise<{ reports: KbEvalReportRow[] }>,
  getLatestKbEvalReport: (kbId: string) =>
    getLambda().getLatestKbEvalReport(kbId) as Promise<{ report: KbEvalReport | null;
      job: Partial<KbEvalJob> }>,
  getKbEvalOnline: (kbId?: string) =>
    getLambda().getKbEvalOnline(kbId) as Promise<KbOnlineSummary>,
  appendKbEvalItem: (kbId: string, item: { q: string; type?: string;
    reference?: string; source?: string }) =>
    getLambda().appendKbEvalItem(kbId, item) as Promise<{ status: string; count: number }>,
  // Runtime rubric (P6): persisted reports + aggregated §7.3 dashboard metrics
  listRubricReports: (limit?: number, offset?: number, mode?: string, model?: string) =>
    getLambda().listRubricReports(limit, offset, mode, model) as Promise<{
      reports: RubricReportRow[]
      count: number
      config_mode: string
      enabled: boolean
      config_judge_provider: string
    }>,
  getRubricSummary: (model?: string) =>
    getLambda().getRubricSummary(model) as Promise<RubricSummary>,
  getTracingStatus: () =>
    getLambda().getTracingStatus() as Promise<TracingStatus>,
}

interface ApiErrorShape { status: number; detail: unknown }

export interface WorkspaceFileItem {
  id: string
  name: string
  parent: string | null
  is_dir: boolean
  size: number | null
  relative_path: string
  absolute_path: string
}

export interface KbRow {
  id: string
  name: string
  description: string
  document_count: number
  created_at: number
}

export interface KbDocumentRow {
  id: string
  kb_id: string
  filename: string
  ext: string
  size_bytes: number
  status: 'pending' | 'parsing' | 'chunking' | 'embedding' | 'indexing' | 'ready' | 'failed'
  error: string | null
  chunk_count: number
  created_at: number
}

export interface ExpertRow {
  id: string
  name: string
  role: string
  systemPrompt: string
  enabled: boolean
  color: string
  kbIds: string[]
  replaceCore: boolean
  createdAt: number
  updatedAt: number
}

/** KB 离线评估:评测集概要 / 后台任务状态。 */
export interface KbEvalSetInfo {
  exists: boolean
  count: number
  hash: string | null
}

export interface KbEvalJob {
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled'
  started_at?: number
  error?: string | null
  report_path?: string | null
  /** 进度:retrieval / answers / ragas 三阶段 */
  stage?: string
  done?: number
  total?: number
}

export interface KbEvalReport {
  meta: {
    kb_id: string
    created_at: number
    evalset_hash: string
    top_k: number
    n_items: number
    tested_provider: string
    tested_model: string
    report_path?: string
  }
  retrieval: {
    n_gold: number
    'hit@k': number
    'recall@k': number
    mrr: number
    'ndcg@k': number
    latency_ms_p50: number
    latency_ms_p95: number
    top_k: number
    by_type?: Record<string, { n_gold: number; 'hit@k': number;
      'recall@k': number; mrr: number; 'ndcg@k': number }>
  }
  ragas: {
    enabled: boolean
    skipped?: string
    metrics?: Record<string, { mean: number | null; n: number; errors: number;
      skipped: number }>
    judge_model?: string
    judge_provider?: string
    elapsed_s?: number
  }
  mechanical: {
    refuse_ok: number | null
    refuse_total: number
    cite_ok: number | null
    cite_total: number
  }
  per_item?: Array<{ id: string; q: string; answer: string }>
}

/** 在线回流聚合(真实 chat 的 search_knowledge 事件)。 */
export interface KbOnlineSummary {
  total: number
  zero_hit_count: number
  zero_hit_rate: number | null
  avg_latency_ms: number | null
  avg_hits: number | null
  blocks_seen: number
  citation_rate: number | null
  zero_hit_list: Array<{ id: number; created_at: number;
    user_query?: string | null; rewritten?: string | null; kb_ids: string[] }>
  dead_blocks: Array<{ doc_name: string; heading_path: string; seen: number;
    cited: number }>
  recent: Array<{ id: number; created_at: number;
    user_query?: string | null; rewritten?: string | null; kb_ids: string[];
    hit_count: number; latency_ms: number; cited_pos: number[];
    answered: boolean }>
}

/** list_reports 的轻量行(不含 bad cases 明细)。 */
export interface KbEvalReportRow {
  path: string
  mtime: number
  meta: KbEvalReport['meta']
  retrieval: Partial<KbEvalReport['retrieval']>
  ragas?: KbEvalReport['ragas']['metrics']
  mechanical?: Partial<KbEvalReport['mechanical']>
}

/** One scored dimension inside a rubric report. */
export interface RubricDimension {
  id: string
  name: string
  /** gating: 1 pass / 0 fail; quality: 0-3; null = not applicable */
  score: number | null
  reason: string
  judge: 'rule' | 'llm' | 'typesafe'
  applicable: boolean
  /** Calibrated-judge extras (typesafe backend only) */
  confidence?: number
  position?: number
  levels?: Record<string, number>
}

/** A single run's rubric report (body of `<request_id>.json`). */
export interface RubricResult {
  passed: boolean
  total: number
  threshold: number
  gating: RubricDimension[]
  quality: RubricDimension[]
  failed_gating: string[]
  mode: string
  degraded: boolean
  retries_used: number
  safety_violation: boolean
  detail: string
  /** 被测模型（产生该次运行的 session provider model） */
  model?: string
  /** 打分模型（LLM judge 所用模型） */
  judge_model?: string
}

/** Per-model aggregation for the dashboard leaderboard. */
export interface RubricModelStat {
  model: string
  runs: number
  passed: number
  pass_rate: number | null
  average_total: number | null
  degraded: number
  judge_models: Record<string, number>
}

/** A report plus the session context the API attaches for grouping. */
export interface RubricReportRow {
  request_id: string
  session_id: string
  project: string
  mtime: number
  path: string
  report: RubricResult
}

/** Aggregated §7.3 metrics over every persisted report. */
export interface RubricSummary {
  runs: number
  passed: number
  pass_rate: number | null
  average_total: number | null
  task_completion_rate: number | null
  tool_selection_accuracy: number | null
  safety_violations: number
  g1_failures: number
  degraded: number
  modes: Record<string, number>
  /** 被测模型 -> 报告数（随筛选变化） */
  models: Record<string, number>
  /** 打分模型 -> 报告数 */
  judge_models: Record<string, number>
  /** 每个被测模型的通过率 / 平均分排行 */
  model_stats: RubricModelStat[]
  /** 全量可选被测模型（不随筛选变化），用于渲染筛选器 */
  available_models: Array<{ model: string; runs: number }>
  /** 当前生效的模型筛选（空字符串 = 全部） */
  filter_model: string
  dimension_averages: Record<string, number>
  dimension_counts: Record<string, number>
  dimension_meta: {
    gating: Array<{ id: string; name: string; desc: string; kind: string }>
    quality: Array<{ id: string; name: string; desc: string; weight: number }>
  }
  thresholds: { completion: number; tool_selection: number }
  config_mode: string
  enabled: boolean
  /** 配置里固定的 judge provider 名（空 = 复用会话 provider） */
  config_judge_provider: string
}

/** Effective LangSmith tracing configuration (key is never sent). */
export interface TracingStatus {
  enabled: boolean
  ready: boolean
  sdk_available: boolean
  tracing_flag: boolean
  api_key_set: boolean
  project: string
  endpoint: string
  /** Empty when ready; otherwise a human-readable reason it is not tracing. */
  reason: string
  console_url: string
  project_url: string
}

export interface MemoryItemRow {
  id: number
  layer: string
  key: string
  value: string
  kind: string
  importance: number
  revision: number
  updated_at: number
  expires_at: number | null
  source_session_id: string | null
  active: boolean
  workspace_root?: string | null
}

/** Open an authenticated SSE stream for a session. Returns a close fn. */
export function streamEvents(
  sessionId: string,
  onEvent: (ev: any) => void,
  onError?: (e: any) => void,
): () => void {
  const base = getLambda().getBase()
  const url = `${base}/api/v1/sessions/${sessionId}/events`
  const es = new EventSource(url, { withCredentials: true })

  es.onmessage = (e) => {
    try {
      onEvent(JSON.parse(e.data))
    } catch (err) {
      onError?.(err)
    }
  }
  // Typed events (the backend emits `event: <type>`).
  const types = [
    'message', 'reasoning', 'reasoning_delta', 'function_call',
    'function_call_result',
    'file-history-snapshot', 'assistant_delta',
    'permission_request', 'permission_resolved', 'permission_expired',
    'turn_budget_warning', 'run_aborted', 'run_started', 'run_finished',
    'skill_loaded', 'artifact_presented', 'context_usage',
    'context_limit_exceeded', 'error',
  ]
  const handlers: Array<(e: MessageEvent) => void> = []
  for (const t of types) {
    const h = (e: MessageEvent) => {
      try {
        onEvent(JSON.parse(e.data))
      } catch (err) {
        onError?.(err)
      }
    }
    es.addEventListener(t, h as EventListener)
    handlers.push(h)
  }
  es.onerror = (e) => {
    // EventSource auto-reconnects; only surface to caller.
    onError?.(e)
  }

  return () => {
    es.close()
  }
}
