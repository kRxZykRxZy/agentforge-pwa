import ReactMarkdown from 'react-markdown';
import { applyStreamingEvent, createStreamingState, streamingStateFromHistory, type StreamingState } from './streaming.js';
import remarkGfm from 'remark-gfm';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  Activity, ArrowDown, ArrowUpRight, Bot, Check, CheckCircle2, ChevronDown, ChevronRight,
  Clock3, Code2, Cpu, FileCode2, FileText, Folder, FolderOpen, Gauge, LoaderCircle,
  Bell, BellRing, ListChecks, MessageSquare, Server, Trash2,
  Pause, Play, Plus, RefreshCw, Send, Settings2, ShieldCheck, Sparkles,
  Square, Terminal, Wrench, X, Zap, Search, Star, ArrowLeft, CheckCheck, Settings, MessageSquarePlus, MoreVertical, Eye, Brain, Github, KeyRound, PlugZap, BarChart3, Database, Cloud, Rocket
} from 'lucide-react';

type Mode = 'chat' | 'agent' | 'persistent';
type View = 'workspace' | 'tools' | 'environments' | 'settings';
type ToolTab = 'tools' | 'files' | 'terminal' | 'preview' | 'usage' | 'memory' | 'github' | 'supabase' | 'cloudflare' | 'render' | 'secrets' | 'mcps';
type ToolInfo = { name: string; description: string; parameters: string[]; required: string[] };
type SecretInfo = { name: string; label: string; configured: boolean; source?: string | null; masked?: string | null };
type MemoryItem = { id: string; kind: string; title: string; body: string; tags?: string[]; source?: string | null; created_at?: string; updated_at?: string };
type McpServer = { id: string; name: string; url: string; enabled: boolean; headerNames: string[]; last_status?: string | null; last_tested_at?: string | null; tools: Array<{name:string;description:string}> };
type ChatFilter = 'all' | 'running' | 'persistent' | 'favourites';
type RunStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'awaiting_approval';
type Model = { id: string; owned_by?: string | null };
type Message = { id: string; role: string; content: string; metadata?: Record<string, unknown> | null; created_at: string };
type Run = {
  id: string; conversation_id: string; mode: Mode; status: RunStatus; prompt: string;
  executor_model: string; reviewer_model?: string | null; duration_hours?: number | null;
  iteration: number; created_at: string; started_at?: string | null; expires_at?: string | null; error?: string | null;
  reasoning_level?: string | null; plan_mode?: number; plan_text?: string | null; todo_json?: string | null;
};
type LiveEvent = {
  id?: number | string; event_id?: number; type: string; created_at?: string; token?: string; model?: string; cycle?: number;
  status?: RunStatus; segment?: string; name?: string; arguments?: unknown; output?: string; duration_ms?: number;
  success?: boolean; findings?: string[]; next_instruction?: string; confidence?: number | null;
  reason?: string; message?: string; remaining_seconds?: number; prompt?: string; [key: string]: unknown;
};
type TreeEntry = { name: string; path: string; type: 'directory' | 'file'; size?: number; children?: TreeEntry[] };
type Conversation = { id: string; mode: Mode; title: string; updated_at: string; last_message?: string | null; last_message_id?: string | null; last_message_seq?: number | null; last_read_at?: string | null; last_read_message_id?: string | null; last_read_seq?: number | null; unread_count?: number };
type ContextUsage = { estimatedTokens: number; thresholdTokens: number; percent: number; compacted: boolean; messages: number; lastPromptTokens?: number | null; cachedShare?: number | null;
  usage?: { calls: number; promptTokens: number; completionTokens: number; cachedTokens: number; costUsd: number; cachedShare: number | null; byModel: Record<string, { calls: number; promptTokens: number; completionTokens: number; cachedTokens: number; costUsd: number }> } };
type SandboxResources = { state: string; resources: { cpuLoadPercent: number; ramUsedMb: number; ramTotalMb: number; ramPercent: number; diskUsedMb: number; diskTotalMb: number; diskPercent: number } | null };
type Todo = { title: string; status: 'pending' | 'in_progress' | 'done' };
type Environment = { id: string; name: string; state: string; createdAt?: string | null; conversationId?: string | null; conversationTitle?: string | null; mode?: Mode | null; managed: boolean };
type SandboxLimit = { count: number; max: number; remaining: number; atLimit: boolean };
type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }> };
type StatusInfo = {
  requiresAuth: boolean; authenticated: boolean; apiKeyReady: boolean; providerBaseUrl: string;
  auth?: { githubOAuth: boolean; cloudflareOAuth: boolean; cloudflareConnected: boolean; allowedGithubLogin: string; legacyPasswordLogin: boolean };
  reasoningLevels?: string[];
  defaults: { chat: string; agent: string; persistentExecutor: string; persistentReviewer: string };
  maxPersistentHours: number;
  daytonaReady: boolean;
};

const jsonFetch = async <T,>(url: string, init: RequestInit = {}): Promise<T> => {
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(init.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body as T;
};

const fmtTime = (value?: string) => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
const fmtChatTime = (value?: string) => {
  if (!value) return '';
  const date = new Date(value); const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (sameDay) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: 'numeric' });
};
const previewText = (value?: string | null) => (value || '').replace(/[#>*_`~\[\]()]/g, '').replace(/\s+/g, ' ').trim().slice(0, 90);
const avatarHue = (value: string) => [...value].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 360;
const relativeSize = (bytes = 0) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function LoginScreen({ status }: { status: StatusInfo | null }) {
  const error = new URLSearchParams(window.location.search).get('auth_error');
  return (
    <main className="auth-screen">
      <div className="auth-card">
        <div className="brand-mark large"><Sparkles size={23} /></div>
        <div className="eyebrow">PRIVATE AI WORKSPACE</div>
        <h1>Welcome back.</h1>
        <p>Sign in with GitHub{status?.auth?.allowedGithubLogin ? ` as ${status.auth.allowedGithubLogin}` : ''} to open your AgentForge workspace.</p>
        {error && <div className="inline-error">{error}</div>}
        {status?.auth?.githubOAuth
          ? <a className="primary-button full" href="/api/auth/github"><Github size={16} /> Sign in with GitHub</a>
          : <div className="inline-error">GitHub OAuth is not configured yet. Set GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET, then redeploy.</div>}
        <div className="auth-foot"><ShieldCheck size={14} /> Only the allowlisted GitHub account can sign in. Session is an HTTP-only cookie.</div>
      </div>
    </main>
  );
}
function FileTree({ entries, selected, onSelect, level = 0 }: { entries: TreeEntry[]; selected: string; onSelect: (entry: TreeEntry) => void; level?: number }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  return <div className="file-tree">
    {entries.map(entry => entry.type === 'directory' ? (
      <div key={entry.path}>
        <button className="tree-row folder-row" style={{ paddingLeft: 12 + level * 15 }} onClick={() => setOpen(current => ({ ...current, [entry.path]: !current[entry.path] }))}>
          {open[entry.path] ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {open[entry.path] ? <FolderOpen size={15} /> : <Folder size={15} />}
          <span>{entry.name}</span>
        </button>
        {open[entry.path] && entry.children && <FileTree entries={entry.children} selected={selected} onSelect={onSelect} level={level + 1} />}
      </div>
    ) : (
      <button key={entry.path} className={`tree-row ${selected === entry.path ? 'selected' : ''}`} style={{ paddingLeft: 32 + level * 15 }} onClick={() => onSelect(entry)}>
        {entry.name.match(/\.(tsx?|jsx?|json|css|html|md|yml|yaml|py|sh)$/) ? <FileCode2 size={14} /> : <FileText size={14} />}
        <span>{entry.name}</span><small>{relativeSize(entry.size)}</small>
      </button>
    ))}
  </div>;
}

function App() {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [authChecked, setAuthChecked] = useState(false);
  const [models, setModels] = useState<Model[]>([]);
  const [mode, setMode] = useState<Mode>('chat');
  const [view, setView] = useState<View>('workspace');
  const [conversationId, setConversationId] = useState<string | null>(() => localStorage.getItem('agentforge:conversation'));
  const [messages, setMessages] = useState<Message[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [deletingChat, setDeletingChat] = useState<string | null>(null);
  const [reasoningLevel, setReasoningLevel] = useState<string>(() => localStorage.getItem('agentforge:reasoning') || 'medium');
  const [planMode, setPlanMode] = useState(false);
  const [resources, setResources] = useState<SandboxResources | null>(null);
  const [notificationsOn, setNotificationsOn] = useState(() => localStorage.getItem('agentforge:notifications') === 'on');
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [sandboxLimit, setSandboxLimit] = useState<SandboxLimit | null>(null);
  const [sandboxLimitDismissed, setSandboxLimitDismissed] = useState(false);
  const [environmentsLoading, setEnvironmentsLoading] = useState(false);
  const [deletingEnvironment, setDeletingEnvironment] = useState<string | null>(null);
  const [currentRun, setCurrentRun] = useState<Run | null>(null);
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState('');
  const [prompt, setPrompt] = useState('');
  const [durationHours, setDurationHours] = useState(3);
  const [chatModel, setChatModel] = useState('glm-5.3-flash');
  const [agentModel, setAgentModel] = useState('deepseek-v4-flash');
  const [executorModel, setExecutorModel] = useState('deepseek-v4-flash');
  const [reviewerModel, setReviewerModel] = useState('glm-5.3-flash');
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState('');
  const [fileContent, setFileContent] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  const [runnerState, setRunnerState] = useState<'checking' | 'online' | 'offline'>('checking');
  const [error, setError] = useState('');
  const [mobileNav, setMobileNav] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const [showModels, setShowModels] = useState(false);
  const [showMobileInspector, setShowMobileInspector] = useState(false);
  const [chatFilter, setChatFilter] = useState<ChatFilter>('all');
  const [chatSearch, setChatSearch] = useState('');
  const [mobilePane, setMobilePane] = useState<'list' | 'chat'>('list');
  const [favourites, setFavourites] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem('agentforge:favourites') || '[]'); } catch { return []; } });
  const [toolTab, setToolTab] = useState<ToolTab>('tools');
  const [toolCatalog, setToolCatalog] = useState<ToolInfo[]>([]);
  const [secretInfos, setSecretInfos] = useState<SecretInfo[]>([]);
  const [terminalCommand, setTerminalCommand] = useState('pwd && ls -la');
  const [terminalOutput, setTerminalOutput] = useState('');
  const [terminalRunning, setTerminalRunning] = useState(false);
  const [previewUrl, setPreviewUrl] = useState(() => localStorage.getItem('agentforge:previewUrl') || '');
  const [memoryItems, setMemoryItems] = useState<MemoryItem[]>([]);
  const [memoryTitle, setMemoryTitle] = useState(''); const [memoryBody, setMemoryBody] = useState(''); const [memoryKind, setMemoryKind] = useState('memory');
  const [memoryTags, setMemoryTags] = useState(''); const [memorySearch, setMemorySearch] = useState('');
  const [memoryLoading, setMemoryLoading] = useState(false); const [memoryBusy, setMemoryBusy] = useState(false);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [mcpName, setMcpName] = useState(''); const [mcpUrl, setMcpUrl] = useState(''); const [mcpHeaders, setMcpHeaders] = useState('{}');
  const [mcpBusy, setMcpBusy] = useState<string | null>(null);
  const [secretName, setSecretName] = useState('GITHUB_TOKEN'); const [secretValue, setSecretValue] = useState('');
  const [integrationOutput, setIntegrationOutput] = useState(''); const [integrationBusy, setIntegrationBusy] = useState(false);
  const [integrationTarget, setIntegrationTarget] = useState(''); const [integrationEnvName, setIntegrationEnvName] = useState(''); const [integrationEnvValue, setIntegrationEnvValue] = useState('');
  const [deleteModal, setDeleteModal] = useState<{ title: string; body: string; confirmLabel: string; action: () => Promise<void> } | null>(null);
  const streamRef = useRef<WebSocket | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  conversationIdRef.current = conversationId;
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const loadedRunRef = useRef<string | null>(null);
  const freshRunRef = useRef<string | null>(null);
  const streamingStateRef = useRef<StreamingState>(createStreamingState());
  const resetStreaming = () => { streamingStateRef.current = createStreamingState(); setStreamingText(''); setStreamingThinking(''); };

  const availableModels = useMemo(() => models.length ? models.filter(model => !/(^|[/_-])(bge|embed|embedding|rerank)([/_-]|$)|embedding|reranker/i.test(model.id)) : [
    { id: 'glm-5.3-flash' }, { id: 'deepseek-v4-flash' }
  ], [models]);

  const refreshStatus = useCallback(async () => {
    const result = await jsonFetch<StatusInfo>('/api/status');
    setStatus(result);
    setChatModel(current => current || result.defaults.chat);
    setAgentModel(current => current || result.defaults.agent);
    setExecutorModel(current => result.defaults.persistentExecutor || current);
    setReviewerModel(current => result.defaults.persistentReviewer || current);
    return result;
  }, []);

  const loadModels = useCallback(async () => {
    try {
      const result = await jsonFetch<{ models: Model[] }>('/api/models');
      setModels(result.models);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not retrieve models.');
    }
  }, []);

  const markSeen = useCallback((id: string) => {
    setConversations(old => old.map(item => item.id === id ? { ...item, unread_count: 0, last_read_message_id: item.last_message_id || item.last_read_message_id, last_read_seq: item.last_message_seq || item.last_read_seq } : item));
    jsonFetch<{ read: { last_read_at: string; last_read_message_id: string | null; last_read_seq: number; unread_count: number } }>(`/api/conversations/${id}/read`, { method: 'POST' })
      .then(({ read }) => setConversations(old => old.map(item => item.id === id ? { ...item, ...read } : item)))
      .catch(() => undefined);
  }, []);
  const loadMessages = useCallback(async (id: string) => {
    const result = await jsonFetch<{ messages: Message[] }>(`/api/conversations/${id}/messages`);
    setMessages(result.messages.filter(message => (message.role === 'user' || message.role === 'assistant') && message.content.trim().length > 0));
    if (conversationIdRef.current === id) markSeen(id);
  }, [markSeen]);

  const loadRuns = useCallback(async () => {
    const result = await jsonFetch<{ runs: Run[] }>('/api/runs');
    setRuns(result.runs);
    return result.runs;
  }, []);

  const loadConversations = useCallback(async () => {
    const result = await jsonFetch<{ conversations: Conversation[] }>('/api/conversations');
    setConversations(result.conversations.map(item => item.id === conversationIdRef.current ? { ...item, unread_count: 0 } : item));
  }, []);

  const loadContextUsage = useCallback(async (id: string | null) => {
    if (!id) { setContextUsage(null); return; }
    try { const usage = await jsonFetch<ContextUsage>(`/api/conversations/${id}/context`); if (conversationIdRef.current === id) setContextUsage(usage); }
    catch { setContextUsage(null); }
  }, []);

  const loadEnvironments = useCallback(async () => {
    setEnvironmentsLoading(true);
    try {
      const result = await jsonFetch<{ environments: Environment[]; limit?: SandboxLimit }>('/api/environments');
      setEnvironments(result.environments);
      if (result.limit) setSandboxLimit(result.limit);
    }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not load environments.'); }
    finally { setEnvironmentsLoading(false); }
  }, []);


  const loadToolsPage = useCallback(async () => {
    try {
      const [toolsResult, mcpResult] = await Promise.all([
        jsonFetch<{ tools: ToolInfo[]; secrets: SecretInfo[] }>('/api/tools'),
        jsonFetch<{ servers: McpServer[] }>('/api/mcp-servers')
      ]);
      setToolCatalog(toolsResult.tools); setSecretInfos(toolsResult.secrets); setMcpServers(mcpResult.servers);
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not load tools.'); }
  }, []);
  const saveSecret = async () => { try { const r=await jsonFetch<{secrets:SecretInfo[]}>('/api/integrations/secrets',{method:'POST',body:JSON.stringify({name:secretName,value:secretValue})}); setSecretInfos(r.secrets); setSecretValue(''); } catch(e){ setError(e instanceof Error?e.message:'Could not save secret.'); } };
  const deleteSecret = async (name:string) => { try { const r=await jsonFetch<{secrets:SecretInfo[]}>('/api/integrations/secrets/'+encodeURIComponent(name),{method:'DELETE'}); setSecretInfos(r.secrets); } catch(e){ setError(e instanceof Error?e.message:'Could not delete secret.'); } };
  const runIntegration = async (provider:string, action:string, params:Record<string,unknown>={}) => { setIntegrationBusy(true); setIntegrationOutput(provider+' '+action+'…'); try { const r=await jsonFetch<{result:unknown}>('/api/integrations/'+provider+'/action',{method:'POST',body:JSON.stringify({action,params})}); setIntegrationOutput(JSON.stringify(r.result,null,2).slice(0,30000)); } catch(e){ setIntegrationOutput(e instanceof Error?e.message:'Integration failed.'); } finally{setIntegrationBusy(false);} };
  const runTerminal = async (command = terminalCommand) => {
    if (!conversationId) { setError('Select an Agent or Persistent chat first.'); return; }
    setTerminalRunning(true); setTerminalOutput('$ ' + command + '\n');
    try {
      const result = await jsonFetch<{ stdout?: string; stderr?: string; exit_code?: number }>('/api/workspace/terminal', { method: 'POST', body: JSON.stringify({ conversationId, command }) });
      setTerminalOutput('$ ' + command + '\n' + (result.stdout || '') + (result.stderr ? '\n[stderr]\n' + result.stderr : '') + '\n[exit ' + (result.exit_code ?? 0) + ']');
    } catch (err) { setTerminalOutput('$ ' + command + '\n' + (err instanceof Error ? err.message : 'Command failed.')); }
    finally { setTerminalRunning(false); }
  };
  const loadMemory = useCallback(async (query = '') => {
    setMemoryLoading(true);
    try {
      // One-time migration of the old device-local list into server memory.
      if (!localStorage.getItem('agentforge:memoryMigrated')) {
        try {
          const local = JSON.parse(localStorage.getItem('agentforge:memorySkills') || '[]') as Array<{kind?:string;title?:string;body?:string}>;
          for (const item of local) {
            if (item?.title && item?.body) await jsonFetch('/api/memory', { method: 'POST', body: JSON.stringify({ kind: String(item.kind || 'memory').toLowerCase(), title: item.title, body: item.body }) }).catch(() => undefined);
          }
        } catch { /* nothing local to migrate */ }
        localStorage.setItem('agentforge:memoryMigrated', '1');
        localStorage.removeItem('agentforge:memorySkills');
      }
      const result = await jsonFetch<{ items: MemoryItem[] }>('/api/memory?limit=200' + (query.trim() ? '&q=' + encodeURIComponent(query.trim()) : ''));
      setMemoryItems(result.items);
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not load memory.'); }
    finally { setMemoryLoading(false); }
  }, []);
  const addMemoryItem = async () => {
    if (!memoryBody.trim() && !memoryTitle.trim()) return;
    setMemoryBusy(true);
    try {
      await jsonFetch('/api/memory', { method: 'POST', body: JSON.stringify({ kind: memoryKind, title: memoryTitle.trim(), body: memoryBody.trim() || memoryTitle.trim(), tags: memoryTags }) });
      setMemoryTitle(''); setMemoryBody(''); setMemoryTags('');
      await loadMemory(memorySearch);
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not save memory.'); }
    finally { setMemoryBusy(false); }
  };
  const deleteMemoryItem = async (item: MemoryItem) => {
    setMemoryBusy(true);
    try { await jsonFetch('/api/memory/' + encodeURIComponent(item.id), { method: 'DELETE' }); setMemoryItems(old => old.filter(x => x.id !== item.id)); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not delete memory.'); }
    finally { setMemoryBusy(false); }
  };
  const addMcpServer = async () => {
    setMcpBusy('new');
    try {
      await jsonFetch('/api/mcp-servers', { method: 'POST', body: JSON.stringify({ name: mcpName, url: mcpUrl, headers: mcpHeaders, enabled: true }) });
      setMcpName(''); setMcpUrl(''); setMcpHeaders('{}'); await loadToolsPage();
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not connect MCP server.'); }
    finally { setMcpBusy(null); }
  };
  const updateMcpServer = async (server: McpServer, patch: Record<string, unknown>) => {
    setMcpBusy(server.id);
    try { await jsonFetch('/api/mcp-servers/' + server.id, { method: 'PATCH', body: JSON.stringify(patch) }); await loadToolsPage(); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not update MCP server.'); }
    finally { setMcpBusy(null); }
  };
  const testMcpServer = async (server: McpServer) => {
    setMcpBusy(server.id);
    try { await jsonFetch('/api/mcp-servers/' + server.id + '/test', { method: 'POST', body: '{}' }); }
    catch (err) { setError(err instanceof Error ? err.message : 'MCP test failed.'); }
    finally { setMcpBusy(null); loadToolsPage(); }
  };
  const deleteMcpServer = async (server: McpServer) => {
    setMcpBusy(server.id);
    try { await jsonFetch('/api/mcp-servers/' + server.id, { method: 'DELETE' }); await loadToolsPage(); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not delete MCP server.'); }
    finally { setMcpBusy(null); }
  };

  const deleteEnvironment = (environment: Environment) => {
    setDeleteModal({ title: 'Delete sandbox?', body: 'Permanently delete sandbox ' + environment.name + ' and everything in it? This cannot be undone.', confirmLabel: 'Delete sandbox', action: () => performDeleteEnvironment(environment) });
  };
  const performDeleteEnvironment = async (environment: Environment) => {
    setDeletingEnvironment(environment.id);
    try {
      await jsonFetch('/api/environments/' + encodeURIComponent(environment.id), { method: 'DELETE' });
      // Remove immediately: a destroying sandbox can still appear in a
      // fresh list for a few seconds, which made Delete look broken.
      setEnvironments(old => old.filter(item => item.id !== environment.id));
      setSandboxLimit(old => old ? { ...old, count: Math.max(0, old.count - 1), remaining: Math.min(old.max, old.remaining + 1), atLimit: old.count - 1 >= old.max } : old);
      setSandboxLimitDismissed(false);
      await loadEnvironments();
      if (environment.conversationId === conversationId) { setTree([]); setSelectedFile(''); setFileContent(''); setRunnerState('offline'); }
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not delete sandbox.'); }
    finally { setDeletingEnvironment(null); }
  };

  const deleteChat = (conversation: Conversation) => {
    setDeleteModal({ title: 'Delete chat?', body: 'Delete chat "' + conversation.title + '" and its sandbox? This cannot be undone.', confirmLabel: 'Delete chat', action: () => performDeleteChat(conversation) });
  };
  const performDeleteChat = async (conversation: Conversation) => {
    setDeletingChat(conversation.id);
    try {
      await jsonFetch('/api/conversations/' + encodeURIComponent(conversation.id), { method: 'DELETE' });
      setConversations(old => old.filter(item => item.id !== conversation.id));
      if (conversation.id === conversationId) {
        setConversationId(null); setCurrentRun(null); setMessages([]); setEvents([]); resetStreaming(); setContextUsage(null);
        localStorage.removeItem('agentforge:conversation'); localStorage.removeItem('agentforge:lastRun');
      }
      loadEnvironments().catch(() => undefined);
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not delete chat.'); }
    finally { setDeletingChat(null); }
  };

  const deleteAllChats = () => {
    if (!conversations.length) return;
    setDeleteModal({ title: 'Delete all chats?', body: 'Delete all ' + conversations.length + ' chats and their sandboxes? Active runs are skipped. This cannot be undone.', confirmLabel: 'Delete chats', action: performDeleteAllChats });
  };
  const performDeleteAllChats = async () => {
    setDeletingChat('all');
    try {
      const result = await jsonFetch<{ deleted: number; skipped: number }>('/api/conversations', { method: 'DELETE' });
      await loadConversations();
      setConversationId(null); setCurrentRun(null); setMessages([]); setEvents([]); resetStreaming(); setContextUsage(null);
      localStorage.removeItem('agentforge:conversation'); localStorage.removeItem('agentforge:lastRun');
      loadEnvironments().catch(() => undefined);
      if (result.skipped) setError(result.skipped + ' chat(s) skipped because a run is active. Stop them first.');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not delete chats.'); }
    finally { setDeletingChat(null); }
  };

  const loadTree = useCallback(async () => {
    if (!conversationId) {
      setTree([]);
      setRunnerState('offline');
      return;
    }
    try {
      const result = await jsonFetch<{ entries: TreeEntry[] }>(`/api/workspace/tree?conversationId=${encodeURIComponent(conversationId)}`);
      setTree(result.entries || []);
      setRunnerState('online');
    } catch {
      setTree([]);
      setRunnerState('offline');
    }
  }, [conversationId]);

  useEffect(() => {
    const handleInstall = (event: Event) => {
      const installEvent = event as unknown as InstallPromptEvent;
      if (typeof installEvent.prompt !== 'function') return;
      event.preventDefault();
      setInstallPrompt(installEvent);
    };
    window.addEventListener('beforeinstallprompt', handleInstall);
    return () => window.removeEventListener('beforeinstallprompt', handleInstall);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const currentStatus = await refreshStatus();
        if (!currentStatus.requiresAuth || currentStatus.authenticated) setAuthenticated(true);
        setAuthChecked(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not connect to backend.');
        setAuthChecked(true);
      }
    })();
  }, [refreshStatus]);

  useEffect(() => {
    if (!authenticated) return;
    const timer = window.setInterval(() => { loadEnvironments().catch(() => undefined); }, 20000);
    const onFocus = () => { loadEnvironments().catch(() => undefined); };
    window.addEventListener('focus', onFocus);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [authenticated, loadEnvironments]);

  useEffect(() => {
    if (!authenticated) return;
    if (status?.apiKeyReady) loadModels();
    loadRuns(); loadConversations(); loadTree(); loadEnvironments();
  }, [authenticated, status?.apiKeyReady, loadModels, loadRuns, loadConversations, loadTree, loadEnvironments]);

  useEffect(() => {
    if (!conversationId || !authenticated) return;
    localStorage.setItem('agentforge:conversation', conversationId);
    loadMessages(conversationId).catch(() => setMessages([]));
    loadContextUsage(conversationId);
    const loadResources = () => jsonFetch<SandboxResources>(`/api/conversations/${conversationId}/resources`).then(value => { if (conversationIdRef.current === conversationId) setResources(value); }).catch(() => { if (conversationIdRef.current === conversationId) setResources(null); });
    loadResources();
    const timer = window.setInterval(() => { loadContextUsage(conversationId); loadResources(); }, 15000);
    return () => window.clearInterval(timer);
  }, [conversationId, authenticated, loadMessages, loadContextUsage]);

  useEffect(() => {
    if (!authenticated || currentRun || !runs.length) return;
    const savedId = localStorage.getItem('agentforge:lastRun');
    const candidate = savedId ? runs.find(run => run.id === savedId) : null;
    if (candidate) {
      setCurrentRun(candidate);
      setConversationId(candidate.conversation_id);
      setMode(candidate.mode);
    }
  }, [authenticated, currentRun, runs]);

  useEffect(() => {
    if (!currentRun || !authenticated) return;
    if (loadedRunRef.current === currentRun.id) return;
    loadedRunRef.current = currentRun.id;
    streamRef.current?.close();
    setEvents([]); resetStreaming();
    let cancelled = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let heartbeatTimer: number | undefined;
    let pollTimer: number | undefined;
    let after = 0;
    let terminal = false;
    let historyLoaded = false;
    let reconnectAttempt = 0;
    let lastSeenAt = Date.now();
    const isFreshRun = freshRunRef.current === currentRun.id;
    freshRunRef.current = null;
    const applyEvent = (event: LiveEvent) => {
      const eventId = Number(event.event_id ?? event.id ?? 0);
      if (eventId) after = Math.max(after, eventId);
      // Dedupe by event_id BEFORE applying: replayed token events on
      // reconnect must not append their text a second time. Segment
      // boundaries clear the generating bubble (finished segments are
      // shown as saved messages), so prior segments never repeat.
      if (!applyStreamingEvent(streamingStateRef.current, event)) return;
      setStreamingText(streamingStateRef.current.text);
      setStreamingThinking(streamingStateRef.current.thinking);
      setEvents(old => [...old.slice(-399), event]);
      if (event.type === 'round' && typeof event.iteration === 'number') setCurrentRun(old => old ? { ...old, iteration: event.iteration as number } : old);
      if (event.type === 'status' && event.status) {
        setCurrentRun(old => old ? { ...old, status: event.status as RunStatus } : old);
        if (['completed', 'failed', 'cancelled'].includes(event.status)) {
          terminal = true; socket?.close(); loadMessages(currentRun.conversation_id).catch(() => undefined);
          loadRuns().catch(() => undefined); loadConversations().catch(() => undefined); loadTree().catch(() => undefined);
        }
      }
      if (event.type === 'assistant_message' || event.type === 'complete' || event.type === 'tool_start') { loadMessages(currentRun.conversation_id).catch(() => undefined); }
      if (event.type === 'error') setError(String(event.message || 'Run failed.'));
      if (event.type === 'notification' && event.kind === 'sandbox_limit') {
        setSandboxLimitDismissed(false);
        loadEnvironments().catch(() => undefined);
      }
      if (event.type === 'notification' && localStorage.getItem('agentforge:notifications') === 'on' && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(String(event.title || 'AgentForge'), { body: String(event.message || '') });
      }
      if (event.type === 'plan' || event.type === 'todo_update') loadRuns().catch(() => undefined);
    };
    const clearLiveError = () => setError(old => old.startsWith('Live connection') ? '' : old);
    // Polling fallback: while the socket is down, pull only newer events
    // so the run keeps updating instead of freezing behind the banner.
    const pollOnce = async () => {
      if (cancelled || terminal) return;
      try {
        const history = await jsonFetch<{ events: LiveEvent[]; lastEventId: number }>(
          '/api/runs/' + currentRun.id + '/events/history?after=' + after);
        if (cancelled) return;
        for (const event of history.events) applyEvent(event);
      } catch { /* next poll / reconnect retries */ }
    };
    const startPolling = () => {
      if (pollTimer) return;
      void pollOnce();
      pollTimer = window.setInterval(() => { void pollOnce(); }, 5000);
    };
    const stopPolling = () => { if (pollTimer) { window.clearInterval(pollTimer); pollTimer = undefined; } };
    const scheduleReconnect = () => {
      if (cancelled || terminal || reconnectTimer) return;
      startPolling();
      const delay = Math.min(15000, 1000 * 2 ** reconnectAttempt) + Math.random() * 500;
      reconnectAttempt += 1;
      reconnectTimer = window.setTimeout(() => { reconnectTimer = undefined; void connect(); }, delay);
    };
    const connect = async () => {
      if (cancelled || terminal) return;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
      if (!isFreshRun && !historyLoaded) {
        try {
          const history = await jsonFetch<{ events: LiveEvent[]; lastEventId: number }>('/api/runs/' + currentRun.id + '/events/history');
          if (cancelled) return; setEvents(history.events); after = history.lastEventId; historyLoaded = true;
          streamingStateRef.current = streamingStateFromHistory(history.events);
          setStreamingText(streamingStateRef.current.text);
          setStreamingThinking(streamingStateRef.current.thinking);
          const latestStatus = [...history.events].reverse().find(event => event.type === 'status' && event.status)?.status;
          if (latestStatus) setCurrentRun(old => old ? { ...old, status: latestStatus as RunStatus } : old);
          if (latestStatus && ['completed', 'failed', 'cancelled'].includes(latestStatus)) { terminal = true; loadMessages(currentRun.conversation_id).catch(() => undefined); return; }
        } catch (err) { if (cancelled) return; setError(err instanceof Error ? err.message : 'Could not load run history.'); scheduleReconnect(); return; }
      }
      if (cancelled) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(protocol + '//' + window.location.host + '/ws');
      socket = ws; streamRef.current = ws;
      lastSeenAt = Date.now();
      ws.onopen = () => { lastSeenAt = Date.now(); ws.send(JSON.stringify({ type: 'subscribe', runId: currentRun.id, after })); };
      ws.onmessage = message => {
        lastSeenAt = Date.now();
        try { const packet = JSON.parse(String(message.data)) as { type: string; event?: LiveEvent; message?: Message; error?: string };
          if (packet.type === 'event' && packet.event) applyEvent(packet.event);
          if (packet.type === 'message' && packet.message && ['user', 'assistant'].includes(packet.message.role)) loadMessages(currentRun.conversation_id).catch(() => undefined);
          if (packet.type === 'subscribed' || packet.type === 'pong') { reconnectAttempt = 0; stopPolling(); clearLiveError(); }
          if (packet.type === 'error' && packet.error && !packet.error.startsWith('Reconnect')) setError(packet.error);
        } catch { /* Ignore malformed frames. */ }
      };
      // onerror is always followed by onclose; reconnect there so the
      // banner only shows while actually disconnected and clears on
      // 'subscribed' instead of sticking forever.
      ws.onerror = () => { try { ws.close(); } catch { /* already closed */ } };
      ws.onclose = () => {
        if (socket === ws) socket = null;
        if (cancelled || terminal || ['completed', 'failed', 'cancelled'].includes(currentRun.status)) return;
        setError('Live connection interrupted. Reconnecting…');
        scheduleReconnect();
      };
    };
    // Heartbeat + watchdog: ping every 25s (server pongs and re-attaches
    // after DO hibernation); if nothing arrives for 70s the socket is
    // half-dead, so force a reconnect instead of hanging silently.
    heartbeatTimer = window.setInterval(() => {
      if (cancelled || terminal) return;
      if (socket?.readyState === WebSocket.OPEN) {
        if (Date.now() - lastSeenAt > 70000) { try { socket.close(); } catch { /* ignore */ } return; }
        try { socket.send(JSON.stringify({ type: 'ping', runId: currentRun.id, after })); } catch { try { socket.close(); } catch { /* ignore */ } }
      }
    }, 25000);
    const wake = () => {
      if (cancelled || terminal || document.visibilityState === 'hidden') return;
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        if (reconnectTimer) { window.clearTimeout(reconnectTimer); reconnectTimer = undefined; }
        void connect();
      } else if (socket.readyState === WebSocket.OPEN && Date.now() - lastSeenAt > 70000) {
        try { socket.close(); } catch { /* ignore */ }
      }
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    void connect();
    return () => {
      cancelled = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (heartbeatTimer) window.clearInterval(heartbeatTimer);
      stopPolling();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      socket?.close();
    };
  }, [currentRun?.id, authenticated, loadMessages, loadRuns, loadConversations, loadTree]);
  useEffect(() => {
    if (!authenticated || !currentRun || !['queued', 'running', 'paused', 'awaiting_approval'].includes(currentRun.status)) return;
    const timer = window.setInterval(async () => {
      try {
        const freshRuns = await loadRuns();
        const fresh = freshRuns.find(run => run.id === currentRun.id);
        if (fresh) setCurrentRun(old => old && old.id === fresh.id ? { ...old, ...fresh } : old);
        loadContextUsage(currentRun.conversation_id);
      } catch { /* live socket still drives updates */ }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [authenticated, currentRun?.id, currentRun?.status, loadRuns, loadContextUsage]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, streamingText, streamingThinking, events.length]);

  const toggleFavourite = (id: string) => setFavourites(old => {
    const next = old.includes(id) ? old.filter(item => item !== id) : [...old, id];
    localStorage.setItem('agentforge:favourites', JSON.stringify(next));
    return next;
  });

  const logout = async () => {
    await jsonFetch('/api/auth/logout', { method: 'POST' });
    loadedRunRef.current = null;
    setAuthenticated(false);
  };

  const startRun = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = prompt.trim();
    if (!value || !status?.apiKeyReady) return;
    setError(''); setPrompt(''); resetStreaming();
    try {
      const body: Record<string, unknown> = { mode, prompt: value, conversationId, reasoningLevel, planMode };
      if (mode === 'chat') body.model = chatModel;
      if (mode === 'agent') body.model = agentModel;
      if (mode === 'persistent') {
        body.executorModel = executorModel; body.reviewerModel = reviewerModel; body.durationHours = durationHours;
      }
      const result = await jsonFetch<{ runId: string; conversationId: string; run: Run }>('/api/runs', { method: 'POST', body: JSON.stringify(body) });
      setConversationId(result.conversationId);
      freshRunRef.current = result.run.id;
      setCurrentRun(result.run);
      setRuns(old => [result.run, ...old.filter(run => run.id !== result.run.id)]);
      loadConversations().catch(() => undefined);
      localStorage.setItem('agentforge:lastRun', result.run.id);
      loadedRunRef.current = null;
      await loadMessages(result.conversationId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start a run.');
      setPrompt(value);
    }
  };

  const sendFollowUp = async (event?: FormEvent) => {
    event?.preventDefault();
    const value = prompt.trim();
    if (!value || !conversationId) return;
    setError(''); setPrompt('');
    try {
      if (mode === 'persistent' && currentRun?.mode === 'persistent' && ['running', 'paused', 'queued'].includes(currentRun.status)) {
        await jsonFetch(`/api/conversations/${conversationId}/follow-up`, { method: 'POST', body: JSON.stringify({ prompt: value }) });
        setMessages(old => [...old, { id: crypto.randomUUID(), role: 'user', content: value, created_at: new Date().toISOString() }]);
        loadConversations().catch(() => undefined);
      } else {
        const body: Record<string, unknown> = { mode, prompt: value, conversationId, reasoningLevel, planMode };
        if (mode === 'chat') body.model = chatModel;
        if (mode === 'agent') body.model = agentModel;
        if (mode === 'persistent') { body.executorModel = executorModel; body.reviewerModel = reviewerModel; body.durationHours = durationHours; }
        const result = await jsonFetch<{ runId: string; run: Run }>('/api/runs', { method: 'POST', body: JSON.stringify(body) });
        freshRunRef.current = result.run.id;
        setCurrentRun(result.run); loadConversations().catch(() => undefined); localStorage.setItem('agentforge:lastRun', result.run.id); loadedRunRef.current = null; await loadMessages(conversationId);
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not send follow-up.'); setPrompt(value); }
  };

  const handleSubmit = (event: FormEvent) => {
    if (currentRun?.mode === 'persistent' && mode === 'persistent' && ['running', 'paused', 'queued'].includes(currentRun.status)) sendFollowUp(event);
    else startRun(event);
  };

  const control = async (action: 'pause' | 'resume' | 'stop' | 'approve_plan' | 'reject_plan') => {
    if (!currentRun) return;
    try {
      const result = await jsonFetch<{ run: Run }>(`/api/runs/${currentRun.id}/action`, { method: 'POST', body: JSON.stringify({ action }) });
      setCurrentRun(result.run); loadedRunRef.current = null;
    } catch (err) { setError(err instanceof Error ? err.message : 'Run control failed.'); }
  };

  const openFile = async (entry: TreeEntry) => {
    setSelectedFile(entry.path); setFileLoading(true);
    try {
      if (!conversationId) throw new Error('Select an Agent or Persistent conversation first.');
      const result = await jsonFetch<{ content: string }>(`/api/workspace/file?conversationId=${encodeURIComponent(conversationId)}&path=${encodeURIComponent(entry.path)}`);
      setFileContent(result.content); setToolTab('files'); setView('tools');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not open file.'); }
    finally { setFileLoading(false); }
  };

  const installApp = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt(); setInstallPrompt(null);
  };

  const openConversation = (conversation: Conversation) => {
    freshRunRef.current = null;
    setContextUsage(null); setResources(null); setConversationId(conversation.id); setMode(conversation.mode); setView('workspace'); setMobileNav(false); setMobilePane('chat'); markSeen(conversation.id);
    const lastRun = runs.find(run => run.conversation_id === conversation.id) || null;
    if (lastRun?.id !== currentRun?.id) { resetStreaming(); setEvents([]); setCurrentRun(lastRun); }
    if (lastRun) localStorage.setItem('agentforge:lastRun', lastRun.id);
  };

  const newConversation = async () => {
    setMode('chat');
    setPlanMode(false); setReasoningLevel('medium'); localStorage.setItem('agentforge:reasoning', 'medium');
    // Already on an empty chat: reuse it, don't create duplicates.
    if (conversationId && messages.length === 0 && !currentRun) { setView('workspace'); setMobilePane('chat'); return; }
    streamRef.current?.close(); streamRef.current = null; loadedRunRef.current = null; freshRunRef.current = null;
    setCurrentRun(null); setMessages([]); setEvents([]); resetStreaming(); setPrompt(''); setError(''); setView('workspace'); setMobileNav(false); setMobilePane('chat'); setContextUsage(null); setResources(null);
    localStorage.removeItem('agentforge:conversation'); localStorage.removeItem('agentforge:lastRun');
    try {
      const result = await jsonFetch<{ conversation: Conversation }>('/api/conversations', {
        method: 'POST', body: JSON.stringify({ mode: 'chat' })
      });
      setConversationId(result.conversation.id);
      setConversations(old => [result.conversation, ...old.filter(item => item.id !== result.conversation.id)].slice(0, 50));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create a new conversation.');
    }
  };

  const switchMode = (nextMode: Mode) => {
    if (mode === nextMode) { setView('workspace'); setMobileNav(false); return; }
    streamRef.current?.close();
    streamRef.current = null;
    loadedRunRef.current = null;
    freshRunRef.current = null;
    setConversationId(null);
    setCurrentRun(null);
    setMessages([]);
    setEvents([]);
    resetStreaming();
    setPrompt('');
    setError('');
    setMode(nextMode);
    setView('workspace');
    setMobileNav(false);
    localStorage.removeItem('agentforge:conversation');
    localStorage.removeItem('agentforge:lastRun');
  };

  const onPromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); handleSubmit(event as unknown as FormEvent); }
  };

  if (!authChecked) return <div className="boot-screen"><div className="brand-mark"><Sparkles /></div><LoaderCircle className="spin" size={20} /></div>;
  if (status?.requiresAuth && !authenticated) return <LoginScreen status={status} />;

  const currentModel = mode === 'chat' ? chatModel : mode === 'persistent' ? executorModel : agentModel;
  const runLive = currentRun && ['queued', 'running', 'paused'].includes(currentRun.status);
  const latestReview = [...events].reverse().find(event => event.type === 'review');
  const toolEvents = events.filter(event => event.type === 'tool_start' || event.type === 'tool_end');
  const toolCallPairs = toolEvents.reduce<Array<{ event: LiveEvent; paired?: LiveEvent }>>((items, event) => {
    if (event.type === 'tool_start') items.push({ event });
    else if (event.type === 'tool_end') {
      const pending = [...items].reverse().find(item => !item.paired && item.event.id === event.id);
      if (pending) pending.paired = event;
    }
    return items;
  }, []);

  const subagents = (() => {
    const map = new Map<string, { id: string; task: string; model: string; status: string; tools: number; result: string; thinking: string }>();
    for (const event of events) {
      const id = typeof event.subagent_id === 'string' ? event.subagent_id : null;
      if (!id) continue;
      const entry = map.get(id) || { id, task: '', model: '', status: 'running', tools: 0, result: '', thinking: '' };
      if (event.type === 'subagent_start') { entry.task = String(event.task || ''); entry.model = String(event.model || ''); entry.status = 'running'; }
      if (event.type === 'tool_end') entry.tools += 1;
      if (event.type === 'subagent_complete') { entry.status = 'done'; entry.result = String(event.result || ''); }
      if (event.type === 'subagent_error') { entry.status = 'failed'; entry.result = String(event.message || ''); }
      if (event.type === 'subagent_reasoning_token' && typeof event.token === 'string') entry.thinking = (entry.thinking || '') + event.token;
      map.set(id, entry);
    }
    return [...map.values()];
  })();
  const todos: Todo[] = (() => {
    const fromEvent = [...events].reverse().find(event => event.type === 'todo_update');
    if (Array.isArray(fromEvent?.todos)) return fromEvent.todos as Todo[];
    try { return currentRun?.todo_json ? JSON.parse(currentRun.todo_json) as Todo[] : []; } catch { return []; }
  })();
  const planText = [...events].reverse().find(event => event.type === 'plan')?.plan as string | undefined || currentRun?.plan_text || '';
  const toggleNotifications = async () => {
    if (!notificationsOn && 'Notification' in window && Notification.permission === 'default') {
      await Notification.requestPermission();
    }
    const next = !notificationsOn;
    setNotificationsOn(next);
    localStorage.setItem('agentforge:notifications', next ? 'on' : 'off');
  };

  const chatTimeline = [
    ...messages.filter(message => message.role !== 'tool').map(message => ({
      kind: 'message' as const,
      timestamp: message.created_at,
      message
    })),
    ...toolCallPairs.map(({ event, paired }, index) => ({
      kind: 'tool' as const,
      timestamp: event.created_at || '',
      key: String(event.id ?? index),
      event,
      paired,
      streamedOutput: events.filter(candidate => candidate.type === 'tool_output' && candidate.id === event.id)
        .map(candidate => (candidate.stream === 'stderr' ? '[stderr] ' : '') + (candidate.text || '')).join('')
    }))
  ].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());



  const latestRunByConversation = new Map<string, Run>();
  for (const run of runs) if (!latestRunByConversation.has(run.conversation_id)) latestRunByConversation.set(run.conversation_id, run);
  const isConversationRunning = (id: string) => ['queued', 'running', 'paused', 'awaiting_approval'].includes(latestRunByConversation.get(id)?.status || '');
  const visibleConversations = conversations.filter(conversation => {
    if (chatFilter === 'running' && !isConversationRunning(conversation.id)) return false;
    if (chatFilter === 'persistent' && conversation.mode !== 'persistent') return false;
    if (chatFilter === 'favourites' && !favourites.includes(conversation.id)) return false;
    const query = chatSearch.trim().toLowerCase();
    return !query || conversation.title.toLowerCase().includes(query) || (conversation.last_message || '').toLowerCase().includes(query);
  });
  const runningCount = conversations.filter(conversation => isConversationRunning(conversation.id)).length;
  const activeConversation = conversations.find(conversation => conversation.id === conversationId) || null;
  const goTab = (next: View) => {
    setView(next); setMobileNav(false);
    if (next === 'workspace') setMobilePane('list');
    if (next === 'environments') loadEnvironments();
    if (next === 'tools') { loadRuns().catch(() => undefined); loadTree(); loadToolsPage(); loadMemory(); if (conversationId) loadContextUsage(conversationId); }
  };

  return (
    <div className={`app-shell wa-shell ${mobilePane === 'chat' && view === 'workspace' ? 'wa-chat-open' : 'wa-list-open'} view-${view}`}>
      <aside className={`sidebar wa-list ${mobileNav ? 'mobile-open' : ''}`}>
        <div className="wa-list-head">
          <div className="wa-title-row">
            <h1>AgentForge</h1>
            <div className="wa-title-actions">
              <button className="wa-icon" onClick={toggleNotifications} title={notificationsOn ? 'Notifications on' : 'Enable notifications'}>{notificationsOn ? <BellRing size={21} /> : <Bell size={21} />}</button>
              <button className="wa-icon" onClick={() => goTab('settings')} title="Settings"><MoreVertical size={21} /></button>
            </div>
          </div>
          <label className="wa-search"><Search size={19} /><input value={chatSearch} onChange={e => setChatSearch(e.target.value)} placeholder="Search chats" /></label>
          <div className="wa-chips">
            {([['all', 'All'], ['running', 'Running'], ['persistent', 'Persistent'], ['favourites', 'Favourites']] as Array<[ChatFilter, string]>).map(([key, label]) => (
              <button key={key} className={`wa-chip ${chatFilter === key ? 'active' : ''}`} onClick={() => setChatFilter(key)}>{label}{key === 'running' && runningCount > 0 ? ` ${runningCount}` : ''}</button>
            ))}
            <button className="wa-chip wa-chip-plus" onClick={newConversation} title="New chat"><Plus size={16} /></button>
          </div>
        </div>
        <div className="wa-chat-list">
          {visibleConversations.map(conversation => {
            const running = isConversationRunning(conversation.id);
            const unreadCount = conversation.id === conversationId ? 0 : Number(conversation.unread_count || 0);
            const unread = unreadCount > 0;
            const favourite = favourites.includes(conversation.id);
            return (
              <div key={conversation.id} className={`wa-chat-row ${conversationId === conversation.id ? 'active' : ''}`}>
                <button className="wa-chat-open" onClick={() => openConversation(conversation)}>
                  <span className="wa-avatar" style={{ background: `hsl(${avatarHue(conversation.id)} 45% 32%)` }}>
                    {conversation.mode === 'chat' ? <MessageSquare size={22} /> : conversation.mode === 'agent' ? <Bot size={22} /> : <Clock3 size={22} />}
                    {running && <i className="wa-avatar-dot" />}
                  </span>
                  <span className="wa-chat-main">
                    <span className="wa-chat-top"><strong>{conversation.title || 'New chat'}</strong><time className={unread || running ? 'wa-time-green' : ''}>{fmtChatTime(conversation.updated_at)}</time></span>
                    <span className="wa-chat-bottom">
                      <span className={`wa-preview ${running ? 'wa-typing' : ''}`}>{running ? 'is working…' : previewText(conversation.last_message) || (conversation.mode === 'persistent' ? 'Persistent agent' : conversation.mode === 'agent' ? 'Agent workspace' : 'Chat')}</span>
                      {unread && !running && <span className="wa-unread">{unreadCount > 99 ? '99+' : unreadCount}</span>}
                    </span>
                  </span>
                </button>
                <span className="wa-row-actions">
                  <button className={`wa-row-btn ${favourite ? 'fav' : ''}`} onClick={() => toggleFavourite(conversation.id)} title={favourite ? 'Remove favourite' : 'Favourite'} aria-label="Toggle favourite"><Star size={14} fill={favourite ? 'currentColor' : 'none'} /></button>
                  <button className="wa-row-btn danger" onClick={() => deleteChat(conversation)} disabled={deletingChat === conversation.id} title="Delete chat" aria-label={'Delete chat ' + conversation.title}><Trash2 size={14} /></button>
                </span>
              </div>
            );
          })}
          {!visibleConversations.length && <div className="wa-list-empty">{conversations.length ? 'No chats match.' : 'No chats yet. Tap + to start one.'}</div>}
        </div>
        <div className="wa-list-foot">
          {contextUsage && <div className="context-usage wa-context" title={'Estimated context tokens. Compaction runs above ' + contextUsage.thresholdTokens.toLocaleString() + ' tokens.'}>
            <div className="context-usage-row"><span>Context</span><strong>{Math.round(contextUsage.estimatedTokens / 1000)}k / {Math.round(contextUsage.thresholdTokens / 1000)}k</strong></div>
            <div className="context-bar"><i style={{ width: Math.max(1, Math.min(100, contextUsage.percent)) + '%' }} /></div>
            <small>{contextUsage.percent}% of compaction limit{contextUsage.compacted ? ' · compacted' : ''}{contextUsage.cachedShare != null ? ' · ' + Math.round(contextUsage.cachedShare) + '% cached' : ''}</small>
          </div>}
          <div className="wa-health-row">
            <span className={`health-dot ${runnerState}`} /><span>Daytona {runnerState}</span>
            <span className={`health-dot ${status?.apiKeyReady ? 'online' : 'offline'}`} /><span>FreeInference {status?.apiKeyReady ? 'connected' : 'key missing'}</span>
            {conversations.length > 0 && <button className="delete-chats-button" onClick={deleteAllChats} disabled={deletingChat === 'all'}><Trash2 size={12} /> {deletingChat === 'all' ? 'Deleting…' : 'Delete chats'}</button>}
          </div>
        </div>
        <button className="wa-fab" onClick={newConversation} title="New chat" aria-label="New chat"><MessageSquarePlus size={26} /></button>
      </aside>

      {mobileNav && <button className="mobile-scrim" onClick={() => setMobileNav(false)} aria-label="Close navigation" />}

      <main className="main-area">
        <header className="topbar wa-header">
          {view === 'workspace' ? <>
            <button className="wa-icon wa-back" onClick={() => setMobilePane('list')} aria-label="Back to chats"><ArrowLeft size={22} /></button>
            <span className="wa-avatar wa-avatar-sm" style={{ background: `hsl(${avatarHue(conversationId || mode)} 45% 32%)` }}>{mode === 'chat' ? <MessageSquare size={19} /> : mode === 'agent' ? <Bot size={19} /> : <Clock3 size={19} />}</span>
            <div className="wa-header-main">
              <strong>{activeConversation?.title || (mode === 'chat' ? 'New chat' : mode === 'agent' ? 'New agent' : 'New persistent')}</strong>
              <small>{runLive ? 'is working…' : currentModel}{contextUsage ? ` · context ${Math.round(contextUsage.estimatedTokens / 1000)}k/${Math.round(contextUsage.thresholdTokens / 1000)}k (${contextUsage.percent}%)${contextUsage.cachedShare != null ? ' · ' + Math.round(contextUsage.cachedShare) + '% cached' : ''}` : ''}</small>
            </div>
          </> : <div className="wa-header-main"><strong>{view === 'tools' ? 'Tools' : view === 'environments' ? 'Environments' : 'Settings'}</strong><small>AgentForge</small></div>}
          <div className="topbar-right wa-header-actions">
            <span className={`health-dot ${status?.apiKeyReady ? 'online' : 'offline'}`} title={status?.apiKeyReady ? 'Provider connected' : 'API key needed'} />
            {installPrompt && <button className="install-button" onClick={installApp}><ArrowDown size={14} /> Install</button>}
            <button className="wa-icon" onClick={() => { setToolTab('files'); goTab('tools'); }} title="Files"><Folder size={20} /></button>
            <button className="wa-icon" onClick={() => setShowMobileInspector(open => !open)} title="Live activity / inspector"><Activity size={20} /></button>
            <button className="wa-icon" onClick={() => { refreshStatus(); if (status?.apiKeyReady) loadModels(); loadTree(); loadConversations(); if (conversationId) loadContextUsage(conversationId); }} title="Refresh"><RefreshCw size={19} /></button>
          </div>
        </header>

        {!status?.apiKeyReady && <div className="setup-banner"><div className="setup-icon"><Settings2 size={18} /></div><div><strong>Connect FreeInference to start</strong><p>Add <code>FREEINFERENCE_API_KEY</code> to the backend environment in <code>.env</code>, then restart the containers.</p></div><a href="https://freeinference.org" target="_blank" rel="noreferrer">Get an API key <ArrowUpRight size={14} /></a></div>}
        {error && <div className="error-banner"><span>{error}</span><button onClick={() => setError('')}><X size={15} /></button></div>}
        {sandboxLimit?.atLimit && !sandboxLimitDismissed && view !== 'environments' && <div className="error-banner sandbox-limit-banner"><span>Sandbox limit reached: {sandboxLimit.count}/{sandboxLimit.max} sandboxes exist (stopped/paused/archived count too). Delete one to create another.</span><button className="secondary-button" onClick={() => { setView('environments'); loadEnvironments(); }}>Delete a sandbox</button><button onClick={() => setSandboxLimitDismissed(true)} aria-label="Dismiss sandbox limit warning"><X size={15} /></button></div>}

        {view === 'settings' ? (
          <section className="activity-page wa-settings">
            <div className="page-title-row"><div><div className="eyebrow">AGENTFORGE</div><h1>Settings</h1><p>Models, notifications, context and workspace.</p></div></div>
            <div className="wa-settings-list">
              <div className="wa-setting"><div><strong>Notifications</strong><small>Persistent finish / fail + sandbox limit</small></div><button className="secondary-button" onClick={toggleNotifications}>{notificationsOn ? <BellRing size={15} /> : <Bell size={15} />} {notificationsOn ? 'On' : 'Off'}</button></div>
              <div className="wa-setting"><div><strong>Daytona</strong><small>{runnerState} · {sandboxLimit ? sandboxLimit.count + '/' + sandboxLimit.max + ' sandboxes' : 'sandboxes'}</small></div><button className="secondary-button" onClick={() => goTab('environments')}><Server size={15} /> Environments</button></div>
              <div className="wa-setting"><div><strong>FreeInference</strong><small>{status?.apiKeyReady ? 'API key configured' : 'API key missing'}</small></div><a className="secondary-button" href="https://doc.freeinference.org/quickstart" target="_blank" rel="noreferrer">Docs <ArrowUpRight size={14} /></a></div>
              <div className="wa-setting"><div><strong>Files</strong><small>Current chat workspace</small></div><button className="secondary-button" onClick={() => { setToolTab('files'); goTab('tools'); }}><Folder size={15} /> Open files</button></div>
              {contextUsage && <div className="wa-setting"><div><strong>Context — this chat</strong><small>{contextUsage.estimatedTokens.toLocaleString()} / {contextUsage.thresholdTokens.toLocaleString()} tokens ({contextUsage.percent}%){contextUsage.compacted ? ' · compacted' : ''}{contextUsage.cachedShare != null ? ' · ' + Math.round(contextUsage.cachedShare) + '% cached' : ''}</small></div></div>}
              {installPrompt && <div className="wa-setting"><div><strong>Install app</strong><small>Add AgentForge to home screen</small></div><button className="secondary-button" onClick={installApp}><ArrowDown size={15} /> Install</button></div>}
              {conversations.length > 0 && <div className="wa-setting"><div><strong>Delete all chats</strong><small>{conversations.length} chats + sandboxes. Active runs skipped.</small></div><button className="danger-button" onClick={deleteAllChats} disabled={deletingChat === 'all'}><Trash2 size={14} /> Delete chats</button></div>}
              <div className="wa-setting"><div><strong>Sign out</strong><small>Workspace admin</small></div><button className="secondary-button" onClick={logout}>Sign out</button></div>
            </div>
            <div className="model-settings wa-settings-models">
              <div className="model-settings-title"><div><strong>Model configuration</strong><small>Validated against your FreeInference API key.</small></div></div>
              <ModelSelect label="Chat model" value={chatModel} onChange={setChatModel} models={availableModels} />
              <ModelSelect label="Agent model" value={agentModel} onChange={setAgentModel} models={availableModels} />
              <ModelSelect label="Executor model" value={executorModel} onChange={setExecutorModel} models={availableModels} />
              <ModelSelect label="Supervisor model" value={reviewerModel} onChange={setReviewerModel} models={availableModels} />
            </div>
          </section>
        ) : view === 'tools' ? (
          <section className="tools-page">
            <div className="tools-subtabs" role="tablist" aria-label="Tools sections">
              {([['tools','Tools',Wrench],['files','Files',Folder],['terminal','Terminal',Terminal],['preview','Preview',Eye],['usage','Usage',BarChart3],['memory','Memory/Skills',Brain],['github','GitHub',Github],['supabase','Supabase',Database],['cloudflare','Cloudflare',Cloud],['render','Render',Rocket],['secrets','Secrets',KeyRound],['mcps','MCPs',PlugZap]] as Array<[ToolTab,string,typeof Wrench]>).map(([key,label,Icon]) => (
                <button key={key} role="tab" aria-selected={toolTab===key} className={toolTab===key?'active':''} onClick={() => { setToolTab(key); if (key==='files') loadTree(); if (key==='usage') { loadRuns().catch(()=>undefined); if (conversationId) loadContextUsage(conversationId); } if (key==='memory') loadMemory(memorySearch); }}>{<Icon size={15} />}{label}</button>
              ))}
            </div>
            {toolTab === 'tools' && <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">AGENT TOOLS</div><h1>Tools</h1><p>Tools available to Agent and Persistent runs in the current sandbox.</p></div><button className="secondary-button" onClick={loadToolsPage}><RefreshCw size={15} /> Refresh</button></div>
              <div className="tool-grid">{toolCatalog.map(tool => <article className="tool-card" key={tool.name}><div className="tool-card-head"><Terminal size={16} /><strong>{tool.name}</strong><span>enabled</span></div><p>{tool.description}</p><small>{tool.parameters.length ? tool.parameters.join(', ') : 'no parameters'}{tool.required.length ? ' · required: ' + tool.required.join(', ') : ''}</small></article>)}</div>
              {!toolCatalog.length && <div className="empty-state"><Wrench size={25} /><h3>Loading tools…</h3></div>}
            </div>}
            {toolTab === 'files' && <section className="files-layout">
            <div className="files-sidebar">
              <div className="panel-heading"><div><span className="eyebrow">PROJECT</span><h2>Workspace files</h2></div><button className="icon-button" onClick={loadTree}><RefreshCw size={15} /></button></div>
              <div className="tree-root"><FolderOpen size={15} /> /workspace</div>
              {tree.length ? <FileTree entries={tree} selected={selectedFile} onSelect={openFile} /> : <div className="empty-files">No files yet. Ask Agent mode to create something.</div>}
            </div>
            <div className="file-preview">
              {selectedFile ? <><div className="file-toolbar"><div><FileCode2 size={15} /><strong>{selectedFile}</strong></div><span>{fileLoading ? 'Loading…' : 'Read-only preview'}</span></div><pre>{fileContent}</pre></> : <div className="file-empty-state"><div className="empty-icon"><Code2 size={24} /></div><h3>Choose a file</h3><p>Select a file in the workspace tree to inspect its contents.</p></div>}
            </div>
          </section>}
            {toolTab === 'terminal' && <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">DAYTONA SANDBOX</div><h1>Terminal</h1><p>Run commands in the current chat sandbox.</p></div></div>
              <form className="terminal-form" onSubmit={e=>{e.preventDefault();runTerminal();}}><span>$</span><input value={terminalCommand} onChange={e=>setTerminalCommand(e.target.value)} placeholder="pwd && ls -la" /><button className="primary-button" disabled={terminalRunning || !terminalCommand.trim()}>{terminalRunning?'Running…':'Run'}</button></form>
              <div className="terminal-quick">{['pwd && ls -la','git status --short --branch','node --version && python3 --version','df -h && free -h'].map(cmd=><button key={cmd} className="secondary-button" onClick={()=>{setTerminalCommand(cmd);runTerminal(cmd);}}>{cmd}</button>)}</div>
              <pre className="terminal-output">{terminalOutput || 'Select an Agent/Persistent chat, then run a command.'}</pre>
            </div>}
            {toolTab === 'preview' && <div className="tools-content preview-content"><div className="page-title-row"><div><div className="eyebrow">APP PREVIEW</div><h1>Preview</h1><p>Paste a public preview/tunnel URL from the sandbox.</p></div>{previewUrl && <a className="secondary-button" href={previewUrl} target="_blank" rel="noreferrer">Open <ArrowUpRight size={14} /></a>}</div>
              <form className="terminal-form" onSubmit={e=>{e.preventDefault();localStorage.setItem('agentforge:previewUrl',previewUrl);}}><input value={previewUrl} onChange={e=>setPreviewUrl(e.target.value)} placeholder="https://your-preview-url" /><button className="primary-button">Load</button></form>
              {previewUrl ? <iframe className="preview-frame" title="App preview" src={previewUrl} /> : <div className="empty-state"><Eye size={25} /><h3>No preview URL</h3><p>Start a dev server/tunnel in Terminal or ask the agent for a preview URL.</p></div>}
            </div>}
            {toolTab === 'usage' && <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">USAGE / CACHE / COST</div><h1>Usage</h1><p>Current chat context, tokens, cache and cost.</p></div><button className="secondary-button" onClick={()=>{loadRuns().catch(()=>undefined);if(conversationId)loadContextUsage(conversationId);}}><RefreshCw size={15} /> Refresh</button></div>
              {contextUsage ? <><div className="environment-summary usage-summary">
                <div><span>Context</span><strong>{contextUsage.estimatedTokens.toLocaleString()} / {contextUsage.thresholdTokens.toLocaleString()}</strong><small>{contextUsage.percent}% of compaction limit</small></div>
                <div><span>Cached input</span><strong>{contextUsage.usage?.cachedShare ?? contextUsage.cachedShare ?? 0}%</strong><small>{(contextUsage.usage?.cachedTokens || 0).toLocaleString()} cached tokens</small></div>
                <div><span>Cost — this chat</span><strong>${(contextUsage.usage?.costUsd || 0).toFixed(4)}</strong><small>{contextUsage.usage?.calls || 0} model calls</small></div>
                <div><span>Input / output</span><strong>{(contextUsage.usage?.promptTokens || 0).toLocaleString()} / {(contextUsage.usage?.completionTokens || 0).toLocaleString()}</strong><small>tokens</small></div>
              </div>
              {contextUsage.usage && Object.keys(contextUsage.usage.byModel).length>0 && <div className="wa-settings-list">{Object.entries(contextUsage.usage.byModel).map(([model,bucket])=><div className="wa-setting" key={model}><div><strong>{model}</strong><small>{bucket.calls} calls · {bucket.promptTokens.toLocaleString()} in · {bucket.completionTokens.toLocaleString()} out · {bucket.cachedTokens.toLocaleString()} cached</small></div><strong>${bucket.costUsd.toFixed(4)}</strong></div>)}</div>}
              </> : <div className="empty-state"><BarChart3 size={25} /><h3>No usage yet</h3><p>Select a chat/run to see usage.</p></div>}
              <section className="activity-page">
            <div className="page-title-row"><div><div className="eyebrow">OBSERVABILITY</div><h1>Activity</h1><p>Recent agent runs and tool execution history.</p></div><button className="secondary-button" onClick={loadRuns}><RefreshCw size={15} /> Refresh</button></div>
            <div className="runs-table">
              <div className="runs-head"><span>Run</span><span>Mode</span><span>Model</span><span>Status</span><span>Started</span></div>
              {runs.map(run => <button key={run.id} className="run-row" onClick={() => { setCurrentRun(run); setConversationId(run.conversation_id); setMode(run.mode); setView('workspace'); loadedRunRef.current = null; }}><span><strong>{run.prompt.slice(0, 58) || 'Untitled run'}</strong><small>{run.id.slice(0, 8)}</small></span><span className="capitalize">{run.mode}</span><span className="mono">{run.executor_model}</span><span><StatusPill status={run.status} /></span><span>{fmtTime(run.created_at)}</span></button>)}
              {!runs.length && <div className="empty-state"><Activity size={25} /><h3>No activity yet</h3><p>Your agent runs will appear here.</p></div>}
            </div>
          </section>
            </div>}
            {toolTab === 'memory' && <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">MEMORY / SKILLS</div><h1>Memory</h1><p>Persistent list shared with the agent across chats. The agent can add, read and search it with memory_add / memory_read / memory_search.</p></div><button className="secondary-button" onClick={()=>loadMemory(memorySearch)}><RefreshCw size={15} /> Refresh</button></div>
              <form className="terminal-form memory-search" onSubmit={e=>{e.preventDefault();loadMemory(memorySearch);}}>
                <Search size={16} />
                <input value={memorySearch} onChange={e=>setMemorySearch(e.target.value)} placeholder="Search memory…" />
                <button className="secondary-button" type="submit">Search</button>
                {memorySearch && <button className="secondary-button" type="button" onClick={()=>{setMemorySearch('');loadMemory('');}}>Clear</button>}
              </form>
              <form className="memory-form" onSubmit={e=>{e.preventDefault();addMemoryItem();}}>
                <select value={memoryKind} onChange={e=>setMemoryKind(e.target.value)}><option value="memory">Memory</option><option value="skill">Skill</option></select>
                <input value={memoryTitle} onChange={e=>setMemoryTitle(e.target.value)} placeholder="Title" />
                <textarea value={memoryBody} onChange={e=>setMemoryBody(e.target.value)} placeholder="Fact, preference, decision or reusable workflow…" />
                <input value={memoryTags} onChange={e=>setMemoryTags(e.target.value)} placeholder="Tags (comma separated)" />
                <button className="primary-button" disabled={memoryBusy || (!memoryTitle.trim() && !memoryBody.trim())}>{memoryBusy ? 'Saving…' : 'Add to memory'}</button>
              </form>
              <div className="memory-list">{memoryItems.map(item=><article className="memory-row" key={item.id}>
                <div className="memory-row-head"><Brain size={16} /><strong>{item.title}</strong><span className="memory-kind">{item.kind}</span>{item.source && <span className="memory-source">{item.source}</span>}</div>
                <p>{item.body}</p>
                {!!item.tags?.length && <div className="memory-tags">{item.tags.map(tag=><span key={tag}>{tag}</span>)}</div>}
                <div className="tool-card-actions"><button className="secondary-button" onClick={()=>{setPrompt((item.kind==='skill'?'Use this skill:\n':'Remember:\n')+item.title+'\n'+item.body);setView('workspace');setMobilePane('chat');}}>Use in chat</button><button className="danger-button" disabled={memoryBusy} onClick={()=>deleteMemoryItem(item)}><Trash2 size={14} /> Delete</button></div>
              </article>)}</div>
              {memoryLoading && <div className="empty-state"><Brain size={25} /><h3>Loading memory…</h3></div>}
              {!memoryLoading && !memoryItems.length && <div className="empty-state"><Brain size={25} /><h3>{memorySearch ? 'No matches' : 'No memory yet'}</h3><p>Add one above, or ask the agent to remember something.</p></div>}
            </div>}
            {toolTab === 'github' && <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">GITHUB / GIT</div><h1>GitHub</h1><p>Inspect the current sandbox repository.</p></div></div>
              <form className="memory-form" onSubmit={e=>{e.preventDefault();saveSecret();}}><select value={secretName} onChange={e=>setSecretName(e.target.value)}><option>GITHUB_TOKEN</option></select><input type="password" value={secretValue} onChange={e=>setSecretValue(e.target.value)} placeholder="GitHub token (encrypted, never shown)" /><button className="primary-button">Save encrypted</button></form>
              <div className="terminal-form"><input value={integrationTarget} onChange={e=>setIntegrationTarget(e.target.value)} placeholder="owner/repo" /></div>
              <div className="terminal-quick">{[['Test','test',{}],['Repos','list_repos',{}],['PRs','list_prs',{repo:integrationTarget}],['CI','list_ci',{repo:integrationTarget}]].map(([label,action,params])=><button key={label as string} className="secondary-button" disabled={integrationBusy} onClick={()=>runIntegration('github',action as string,params as Record<string,unknown>)}>{label as string}</button>)}</div>
              <pre className="terminal-output">{integrationOutput || 'GitHub API output'}</pre>
              <div className="terminal-quick">{[['Status','git status --short --branch'],['Diff','git diff --stat && git diff'],['Log','git log -10 --oneline --decorate'],['Remotes','git remote -v'],['Branches','git branch -a']].map(([label,cmd])=><button key={label} className="secondary-button" onClick={()=>runTerminal(cmd)} disabled={terminalRunning}>{label}</button>)}</div>
              <pre className="terminal-output">{terminalOutput || 'Run a Git check in the current chat sandbox.'}</pre>
            </div>}

            {(['supabase','cloudflare','render'] as ToolTab[]).includes(toolTab) && (()=>{ const provider=toolTab; const title=provider==='supabase'?'Supabase':provider==='cloudflare'?'Cloudflare Pages':'Render';
              const secretOptions=provider==='supabase'?['SUPABASE_ACCESS_TOKEN','SUPABASE_PROJECT_REF']:provider==='cloudflare'?['CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID']:['RENDER_API_KEY'];
              const targetLabel=provider==='supabase'?'Project ref':provider==='cloudflare'?'Pages project name':'Render service ID';
              const targetParams=provider==='supabase'?{project_ref:integrationTarget}:provider==='cloudflare'?{project:integrationTarget}:{service_id:integrationTarget};
              const actions: Array<[string,string,Record<string,unknown>]> = provider==='supabase'
                ? [['Test / Projects','test',{}],['Functions','list_functions',targetParams],['Logs','logs',targetParams],['List secrets','list_secrets',targetParams]]
                : provider==='cloudflare'
                ? [['Test','test',{}],['Accounts','list_accounts',{}],['Projects','list_projects',{}],['Deployments','list_deployments',targetParams],['Deploy','deploy',targetParams],['List env','list_env',targetParams]]
                : [['Test / Services','test',{}],['Deploys','list_deploys',targetParams],['Deploy','deploy',targetParams],['Logs','logs',targetParams],['List env','list_env',targetParams]];
              return <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">INTEGRATION</div><h1>{title}</h1><p>Connect, test, list, deploy, logs and env management. Credentials encrypted in Supabase state.</p></div><button className="secondary-button" onClick={loadToolsPage}><RefreshCw size={15} /> Refresh</button></div>
              {provider==='cloudflare' && <div className="terminal-quick">{status?.auth?.cloudflareOAuth
                ? <a className="secondary-button" href="/api/auth/cloudflare">{status.auth.cloudflareConnected ? 'Reconnect Cloudflare OAuth' : 'Connect Cloudflare OAuth'}</a>
                : <span>Cloudflare OAuth client not configured — set CLOUDFLARE_OAUTH_CLIENT_ID/SECRET, or save an API token below.</span>}</div>}
              <form className="memory-form" onSubmit={e=>{e.preventDefault();saveSecret();}}><select value={secretName} onChange={e=>setSecretName(e.target.value)}>{secretOptions.map(n=><option key={n}>{n}</option>)}</select><input type="password" value={secretValue} onChange={e=>setSecretValue(e.target.value)} placeholder="Credential value (encrypted, never shown)" /><button className="primary-button">Save encrypted</button></form>
              <div className="terminal-form"><input value={integrationTarget} onChange={e=>setIntegrationTarget(e.target.value)} placeholder={targetLabel} /></div>
              <div className="terminal-quick">{actions.map(([label,action,params])=><button key={label} className="secondary-button" disabled={integrationBusy} onClick={()=>runIntegration(provider,action,params)}>{label}</button>)}</div>
              <form className="memory-form" onSubmit={e=>{e.preventDefault();runIntegration(provider,provider==='supabase'?'set_secret':'set_env',{...targetParams,name:integrationEnvName,value:integrationEnvValue});setIntegrationEnvValue('');}}>
                <input value={integrationEnvName} onChange={e=>setIntegrationEnvName(e.target.value)} placeholder="ENV_NAME" required />
                <input type="password" value={integrationEnvValue} onChange={e=>setIntegrationEnvValue(e.target.value)} placeholder="Env value" required />
                <button className="primary-button" disabled={integrationBusy}>Set env / secret</button>
              </form>
              <pre className="terminal-output">{integrationOutput || title+' output'}</pre></div>; })()}
            {toolTab === 'secrets' && <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">SECRETS</div><h1>Secrets</h1><p>Saved encrypted in Supabase state, loaded at startup. Values masked, never returned.</p></div><button className="secondary-button" onClick={loadToolsPage}><RefreshCw size={15} /> Refresh</button></div>
              <form className="memory-form" onSubmit={e=>{e.preventDefault();saveSecret();}}>
                <select value={secretName} onChange={e=>setSecretName(e.target.value)}>{['SUPABASE_ACCESS_TOKEN','SUPABASE_PROJECT_REF','CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','RENDER_API_KEY','GITHUB_TOKEN','FREEINFERENCE_API_KEY','DAYTONA_API_KEY'].map(n=><option key={n}>{n}</option>)}</select>
                <input value={secretName} onChange={e=>setSecretName(e.target.value.toUpperCase())} placeholder="ENV_NAME" />
                <input type="password" value={secretValue} onChange={e=>setSecretValue(e.target.value)} placeholder="Secret value" required />
                <button className="primary-button">Save encrypted</button>
              </form>
              <div className="wa-settings-list">{secretInfos.map(secret=><div className="wa-setting" key={secret.name}><div><strong>{secret.label}</strong><small>{secret.name}</small></div><span className={`status-pill ${secret.configured?'completed':'failed'}`}><i />{secret.configured?(secret.masked||'configured')+' · '+(secret.source||''):'missing'}</span>{secret.source==='encrypted' && <button className="danger-button" onClick={()=>deleteSecret(secret.name)}>Delete</button>}</div>)}</div>
            </div>}
            {toolTab === 'mcps' && <div className="tools-content"><div className="page-title-row"><div><div className="eyebrow">MODEL CONTEXT PROTOCOL</div><h1>MCPs</h1><p>Connect HTTP MCP servers, enable/disable and test tools/list.</p></div><button className="secondary-button" onClick={loadToolsPage}><RefreshCw size={15} /> Refresh</button></div>
              <form className="memory-form" onSubmit={e=>{e.preventDefault();addMcpServer();}}>
                <input value={mcpName} onChange={e=>setMcpName(e.target.value)} placeholder="Server name" required />
                <input value={mcpUrl} onChange={e=>setMcpUrl(e.target.value)} placeholder="https://example.com/mcp" required />
                <textarea value={mcpHeaders} onChange={e=>setMcpHeaders(e.target.value)} placeholder='Headers JSON, e.g. {"Authorization":"Bearer …"}' />
                <button className="primary-button" disabled={mcpBusy==='new'}>{mcpBusy==='new'?'Connecting…':'Connect MCP'}</button>
              </form>
              <div className="tool-grid">{mcpServers.map(server=><article className="tool-card" key={server.id}><div className="tool-card-head"><PlugZap size={16} /><strong>{server.name}</strong><span>{server.enabled?'enabled':'disabled'}</span></div><p>{server.url}</p><small>{server.last_status || 'not tested'}{server.headerNames.length?' · headers: '+server.headerNames.join(', '):''}</small>
                {!!server.tools.length && <small>Tools: {server.tools.map(tool=>tool.name).join(', ')}</small>}
                <div className="tool-card-actions"><button className="secondary-button" disabled={mcpBusy===server.id} onClick={()=>testMcpServer(server)}>Test</button><button className="secondary-button" disabled={mcpBusy===server.id} onClick={()=>updateMcpServer(server,{enabled:!server.enabled})}>{server.enabled?'Disable':'Enable'}</button><button className="danger-button" disabled={mcpBusy===server.id} onClick={()=>deleteMcpServer(server)}><Trash2 size={14} /> Delete</button></div>
              </article>)}</div>
              {!mcpServers.length && <div className="empty-state"><PlugZap size={25} /><h3>No MCP servers</h3><p>Add an HTTP MCP endpoint above.</p></div>}
            </div>}
          </section>
        ) : view === 'environments' ? (
          <section className="activity-page environments-page">
            <div className="page-title-row"><div><div className="eyebrow">DAYTONA MANAGEMENT</div><h1>Environments</h1><p>Inspect AgentForge sandboxes and permanently delete sandboxes you no longer need.</p></div><button className="secondary-button" onClick={loadEnvironments} disabled={environmentsLoading}><RefreshCw size={15} /> {environmentsLoading ? 'Refreshing…' : 'Refresh'}</button></div>
            <div className="environment-summary"><div><span>Sandboxes (limit {sandboxLimit?.max ?? 3})</span><strong>{sandboxLimit ? sandboxLimit.count + '/' + sandboxLimit.max : environments.length}</strong></div><div><span>Running</span><strong>{environments.filter(item => item.state === 'started' || item.state === 'running').length}</strong></div><div><span>Stopped / paused / archived</span><strong>{environments.filter(item => ['stopped', 'paused', 'archived'].includes(item.state)).length}</strong></div></div>
            {sandboxLimit?.atLimit && <div className="error-banner sandbox-limit-banner"><span>Limit reached ({sandboxLimit.count}/{sandboxLimit.max}). New Agent/Persistent chats cannot create a sandbox until you delete one below. Stopped, paused and archived sandboxes count toward the limit.</span></div>}
            <div className="environment-list">
              {environments.map(environment => <article className="environment-card" key={environment.id}>
                <div className="environment-card-main"><div className="environment-icon"><Server size={18} /></div><div className="environment-info"><strong>{environment.conversationTitle || environment.name}</strong><small>{environment.name} · {environment.mode || 'unlinked'}</small><code>{environment.id}</code></div><span className={'environment-state ' + environment.state}><i />{environment.state}</span></div>
                <div className="environment-card-footer"><span>{environment.createdAt ? 'Created ' + new Date(environment.createdAt).toLocaleString() : 'Creation time unavailable'}</span><button className="danger-button" onClick={() => deleteEnvironment(environment)} disabled={deletingEnvironment === environment.id || ['destroying', 'deleting'].includes(environment.state)}><Trash2 size={14} />{deletingEnvironment === environment.id || ['destroying', 'deleting'].includes(environment.state) ? 'Deleting…' : 'Delete sandbox'}</button></div>
              </article>)}
              {!environments.length && <div className="empty-state"><Server size={25} /><h3>No environments found</h3><p>Agent and Persistent conversations create Daytona environments when first used.</p></div>}
            </div>
          </section>
        ) : (
          <div className="workspace-layout">
            <section className="conversation-column">
              <div className="conversation-header">
                <div className="mode-switcher">
                  <button className={mode === 'chat' ? 'selected' : ''} onClick={() => switchMode('chat')}><MessageSquare size={15} /> Chat</button>
                  <button className={mode === 'agent' ? 'selected' : ''} onClick={() => switchMode('agent')}><Bot size={15} /> Agent</button>
                  <button className={mode === 'persistent' ? 'selected' : ''} onClick={() => switchMode('persistent')}><Clock3 size={15} /> Persistent</button>
                </div>
                <div className="conversation-actions"><button className="icon-button" title="New conversation" onClick={newConversation}><Plus size={17} /></button><button className="icon-button" title="Model settings" onClick={() => setShowModels(show => !show)}><Settings2 size={17} /></button></div>
              </div>

              {showModels && <div className="model-settings">
                <div className="model-settings-title"><div><strong>Model configuration</strong><small>Models are validated against your FreeInference API key.</small></div><button className="icon-button" onClick={() => setShowModels(false)}><X size={16} /></button></div>
                {mode === 'chat' && <ModelSelect label="Chat model" value={chatModel} onChange={setChatModel} models={availableModels} />}
                {mode === 'agent' && <ModelSelect label="Agent model" value={agentModel} onChange={setAgentModel} models={availableModels} />}
                {mode === 'persistent' && <><ModelSelect label="Executor model" value={executorModel} onChange={setExecutorModel} models={availableModels} /><ModelSelect label="Supervisor model" value={reviewerModel} onChange={setReviewerModel} models={availableModels} /></>}
              </div>}

              <div className="conversation-scroll">
                {messages.length === 0 && !streamingText && !streamingThinking ? (
                  <div className="welcome-state">
                    <div className="welcome-orbit"><div className="brand-mark hero"><Sparkles size={25} /></div><span className="orbit-dot dot-a" /><span className="orbit-dot dot-b" /></div>
                    <div className="eyebrow">AGENTFORGE WORKSPACE</div>
                    <h1>{mode === 'chat' ? 'Think through it.' : mode === 'agent' ? 'Build something real.' : 'Keep making progress.'}</h1>
                    <p>{mode === 'chat' ? 'A direct conversation with your selected model, without tools.' : mode === 'agent' ? 'Give the agent a task. It can inspect files, use a full shell, write code, run tests and iterate.' : 'Two models work together: one executes, the other reviews progress and directs what to do next.'}</p>
                    <div className="suggestion-grid">
                      {(mode === 'chat' ? [
                        ['Explain a concept', 'Explain how an event-driven architecture works.'],
                        ['Plan a project', 'Help me break a new software project into milestones.'],
                        ['Review an idea', 'Critically review this product idea and find the risks.']
                      ] : mode === 'agent' ? [
                        ['Create a web app', 'Inspect the workspace, then build a clean responsive web app with a working backend.'],
                        ['Fix a project', 'Inspect the existing codebase, find bugs, fix them and run the tests.'],
                        ['Build and verify', 'Create a small Node.js API, write tests and verify it runs.']
                      ] : [
                        ['Ship a full project', 'Build a production-ready project in this workspace, test it and document how to run it.'],
                        ['Audit and improve', 'Audit the existing project for missing features, bugs, weak tests and UX gaps. Fix the highest-priority issues.'],
                        ['Research and implement', 'Research the problem using available tools, implement a practical solution and validate it.']
                      ]).map(([title, value]) => <button key={title} className="suggestion-card" onClick={() => { setPrompt(value); promptRef.current?.focus(); }}><span>{title}</span><ArrowUpRight size={15} /><small>{value}</small></button>)}
                    </div>
                  </div>
                ) : (
                  <div className="message-list">
                    {chatTimeline.map(item => item.kind === 'message'
                      ? <MessageBubble key={item.message.id} message={item.message} />
                      : <ToolEvent key={item.key} event={item.event} paired={item.paired} streamedOutput={item.streamedOutput} />)}
                    {(streamingText || streamingThinking) && <div className="message assistant-message"><div className="message-avatar"><Sparkles size={15} /></div><div className="message-content"><div className="message-meta"><strong>AgentForge</strong><span className="live-label"><i /> {streamingText ? 'Generating' : 'Thinking'}</span></div>{streamingThinking && <ThinkingDetails text={streamingThinking} live />}{streamingText && <div className="message-text">{streamingText}<span className="cursor-block" /></div>}</div></div>}
                    {runLive && !streamingText && !streamingThinking && <div className="thinking-row"><div className="thinking-dots"><i /><i /><i /></div><span>{currentRun.status === 'paused' ? 'Persistent run paused' : currentRun.mode === 'persistent' ? 'Working through the next cycle…' : 'Thinking…'}</span></div>}
                    <div ref={bottomRef} />
                  </div>
                )}
              </div>

              <div className="composer-wrap">
                {mode === 'persistent' && <div className="persistent-options">
                  <div className="duration-control"><Clock3 size={15} /><span>Run for</span><select value={durationHours} onChange={e => setDurationHours(Number(e.target.value))} disabled={Boolean(runLive)}>{[0.25, 0.5, 0.75, ...Array.from({ length: status?.maxPersistentHours ?? 24 }, (_, index) => index + 1)].map(hours => <option value={hours} key={hours}>{hours < 1 ? Math.round(hours * 60) + ' minutes' : hours + (hours === 1 ? ' hour' : ' hours')}</option>)}</select></div>
                  <div className="dual-model-hint"><span className="model-dot blue" /> DeepSeek executes <span className="middle-dot">·</span> <span className="model-dot green" /> GLM reviews</div>
                </div>}
                {currentRun && currentRun.mode === 'persistent' && runLive && <div className="active-run-strip"><div className="live-indicator"><i /> PERSISTENT RUN ACTIVE</div><span>Cycle {currentRun.iteration || 1}</span><div className="strip-spacer" />{currentRun.status === 'paused' ? <button onClick={() => control('resume')}><Play size={13} /> Resume</button> : <button onClick={() => control('pause')}><Pause size={13} /> Pause</button>}<button className="stop-control" onClick={() => control('stop')}><Square size={12} /> Stop</button></div>}
                {currentRun && currentRun.mode !== 'persistent' && runLive && <div className="active-run-strip"><div className="live-indicator"><i /> RUN IN PROGRESS</div><span>{currentRun.executor_model}</span><div className="strip-spacer" /><button className="stop-control" onClick={() => control('stop')}><Square size={12} /> Stop</button></div>}
                <form className="composer" onSubmit={handleSubmit}>
                  <textarea ref={promptRef} rows={2} value={prompt} onChange={e => setPrompt(e.target.value)} onKeyDown={onPromptKeyDown} placeholder={mode === 'chat' ? 'Ask anything…' : mode === 'agent' ? 'Describe what you want the agent to build or do…' : runLive ? 'Send a follow-up instruction to the persistent agent…' : 'Set a goal for the persistent agent…'} disabled={!status?.apiKeyReady} />
                  <div className="composer-footer"><div className="composer-meta"><span className="model-tag"><Cpu size={13} /><select className="model-picker" value={currentModel} onChange={e => { if (mode === 'chat') setChatModel(e.target.value); else if (mode === 'persistent') setExecutorModel(e.target.value); else setAgentModel(e.target.value); }} title="Model">{availableModels.map(model => <option key={model.id} value={model.id}>{model.id}</option>)}</select></span><select className="reasoning-picker" value={reasoningLevel} onChange={e => { setReasoningLevel(e.target.value); localStorage.setItem('agentforge:reasoning', e.target.value); }} title="Reasoning effort">{['none','minimal','low','medium','high','xhigh','max'].map(level => <option key={level} value={level}>Reasoning: {level}</option>)}</select>{mode !== 'chat' && <button type="button" className={`plan-toggle ${planMode ? 'on' : ''}`} onClick={() => setPlanMode(value => !value)} title="Plan first, approve steps before executing"><ListChecks size={12} /> Plan mode</button>}{mode === 'agent' && <span><Wrench size={12} /> Tools enabled</span>}{mode === 'persistent' && <span><Gauge size={12} /> Two-model loop</span>}</div><div className="composer-actions"><span className="keyboard-hint">↵ to send · Shift + ↵ for new line</span><button className="send-button" disabled={!prompt.trim() || !status?.apiKeyReady}><Send size={15} /></button></div></div>
                </form>
                <div className="composer-disclaimer">{mode === 'chat' ? 'Chat mode does not access your workspace or execute tools.' : 'Shell commands execute inside your persistent Daytona sandbox, not on your host machine.'} FreeInference may log prompts and responses for research; do not submit secrets. <a href="https://doc.freeinference.org/models" target="_blank" rel="noreferrer">Model info <ArrowUpRight size={11} /></a></div>
              </div>
            </section>

            <aside className={`inspector-panel ${showMobileInspector ? 'mobile-inspector-open' : ''}`}>
              <div className="inspector-top"><div><span className="eyebrow">RUN INSPECTOR</span><h2>Live activity</h2></div><div className="inspector-head-actions"><span className={`inspector-status ${runLive ? 'running' : ''}`}>{runLive ? currentRun?.status : 'idle'}</span><button className="icon-button mobile-inspector-close" onClick={() => setShowMobileInspector(false)}><X size={16} /></button></div></div>
              {currentRun ? <>
                <div className="run-summary"><div className="run-summary-icon"><Zap size={17} /></div><div><strong>{currentRun.mode === 'persistent' ? 'Persistent task' : currentRun.mode === 'chat' ? 'Chat session' : 'Agent run'}</strong><small>{currentRun.executor_model}</small></div></div>
                {currentRun.mode === 'persistent' && <div className="dual-model-card"><div className="dual-model-row"><span className="model-dot blue" /><div><strong>Executor</strong><small>{currentRun.executor_model}</small></div><span className="model-role">DOER</span></div><div className="dual-model-row"><span className="model-dot green" /><div><strong>Supervisor</strong><small>{currentRun.reviewer_model || reviewerModel}</small></div><span className="model-role">REVIEWER</span></div><div className="cycle-progress"><div><span>Review cycles</span><strong>{currentRun.iteration}</strong></div><small>Target: {(currentRun.duration_hours || durationHours) < 1 ? Math.round((currentRun.duration_hours || durationHours) * 60) + ' min' : (currentRun.duration_hours || durationHours) + 'h'} · stops early when complete</small></div></div>}
                {currentRun.mode === 'persistent' && <div className="inspector-section">
                  <div className="section-title"><span>SUPERVISOR REVIEW</span><span className="model-mini green">GLM</span></div>
                  {latestReview ? (
                    <div className="review-card">
                      {(latestReview.findings || []).map((finding, i) => (
                        <div className="finding" key={i}><CheckCircle2 size={13} />{finding}</div>
                      ))}
                      {typeof latestReview.reasoning_content === 'string' && latestReview.reasoning_content && <ThinkingDetails text={latestReview.reasoning_content} />}
                      {latestReview.next_instruction && (
                        <div className="next-instruction"><span>NEXT DIRECTIVE</span>{latestReview.next_instruction}</div>
                      )}
                    </div>
                  ) : (
                    <div className="inspector-empty"><Sparkles size={16} /><span>The reviewer will inspect progress after each execution cycle.</span></div>
                  )}
                </div>}
                {currentRun.status === 'awaiting_approval' && <div className="inspector-section"><div className="section-title"><span>PLAN — APPROVE TO EXECUTE</span></div><div className="plan-card"><div className="message-text"><ReactMarkdown remarkPlugins={[remarkGfm]}>{planText}</ReactMarkdown></div><div className="plan-actions"><button className="primary-button" onClick={() => control('approve_plan')}><Check size={14} /> Approve plan</button><button className="danger-button" onClick={() => control('reject_plan')}><X size={14} /> Reject</button></div></div></div>}
                {todos.length > 0 && <div className="inspector-section"><div className="section-title"><span>TODO / PROGRESS</span><span>{todos.filter(todo => todo.status === 'done').length}/{todos.length}</span></div><div className="todo-list">{todos.map((todo, i) => <div key={i} className={`todo-item ${todo.status}`}><span className="todo-check">{todo.status === 'done' ? <Check size={12} /> : todo.status === 'in_progress' ? <LoaderCircle className="spin" size={12} /> : <span className="todo-dot" />}</span><span>{todo.title}</span></div>)}</div></div>}
                {subagents.length > 0 && <div className="inspector-section"><div className="section-title"><span>SUBAGENTS</span><span>{subagents.filter(agent => agent.status === 'running').length} running</span></div><div className="subagent-panel">{subagents.map(agent => <div key={agent.id} className={`subagent-card ${agent.status}`}><div className="subagent-head"><Bot size={13} /><strong>{agent.model || 'subagent'}</strong><span className={`status-pill ${agent.status === 'done' ? 'completed' : agent.status === 'failed' ? 'failed' : 'running'}`}><i />{agent.status}</span></div><p>{agent.task}</p>{agent.thinking && <ThinkingDetails text={agent.thinking} live={agent.status === 'running'} />}<small>{agent.tools} tool calls{agent.result ? ' · ' + agent.result.slice(0, 160) : ''}</small></div>)}</div></div>}
                {contextUsage && <div className="inspector-section"><div className="section-title"><span>CONTEXT — THIS CHAT</span></div><div className="context-bar"><i style={{ width: Math.max(1, Math.min(100, contextUsage.percent)) + '%' }} /></div><div className="detail-list"><div><span>Estimated tokens</span><strong>{contextUsage.estimatedTokens.toLocaleString()} / {contextUsage.thresholdTokens.toLocaleString()}</strong></div><div><span>Compaction limit</span><strong>{contextUsage.percent}%{contextUsage.compacted ? ' · compacted' : ''}</strong></div>{contextUsage.cachedShare != null && <div><span>Cached input</span><strong>{Math.round(contextUsage.cachedShare)}%</strong></div>}</div></div>}
                {contextUsage?.usage && contextUsage.usage.calls > 0 && <div className="inspector-section"><div className="section-title"><span>TOKENS / COST / CACHE</span></div><div className="detail-list"><div><span>Model calls</span><strong>{contextUsage.usage.calls}</strong></div><div><span>Input tokens</span><strong>{contextUsage.usage.promptTokens.toLocaleString()}</strong></div><div><span>Output tokens</span><strong>{contextUsage.usage.completionTokens.toLocaleString()}</strong></div><div><span>Cached input</span><strong>{contextUsage.usage.cachedShare ?? 0}%</strong></div><div><span>Cost</span><strong>${contextUsage.usage.costUsd.toFixed(4)}</strong></div>{Object.entries(contextUsage.usage.byModel).map(([model, bucket]) => <div key={model}><span className="mono">{model}</span><strong>{bucket.calls} calls · ${bucket.costUsd.toFixed(4)}</strong></div>)}</div></div>}
                {resources && <div className="inspector-section"><div className="section-title"><span>SANDBOX RESOURCES</span><span>{resources.state}</span></div>{resources.resources ? <div className="resource-list">{([['CPU load', resources.resources.cpuLoadPercent, ''], ['RAM', resources.resources.ramPercent, Math.round(resources.resources.ramUsedMb / 102.4) / 10 + ' / ' + Math.round(resources.resources.ramTotalMb / 102.4) / 10 + ' GB'], ['Disk', resources.resources.diskPercent, Math.round(resources.resources.diskUsedMb / 102.4) / 10 + ' / ' + Math.round(resources.resources.diskTotalMb / 102.4) / 10 + ' GB']] as Array<[string, number, string]>).map(([label, percent, detail]) => <div key={label} className="resource-row"><div className="context-usage-row"><span>{label}</span><strong>{percent}%{detail ? ' · ' + detail : ''}</strong></div><div className="context-bar"><i style={{ width: Math.max(1, Math.min(100, percent)) + '%' }} /></div></div>)}</div> : <div className="inspector-empty"><Server size={16} /><span>Sandbox {resources.state} — auto-pauses when idle, resumes on next run.</span></div>}</div>}
                <div className="inspector-section"><div className="section-title"><span>RUN DETAILS</span></div><div className="detail-list"><div><span>Run ID</span><code>{currentRun.id.slice(0, 8)}</code></div><div><span>Started</span><strong>{fmtTime(currentRun.started_at || currentRun.created_at)}</strong></div><div><span>Deadline</span><strong>{currentRun.expires_at ? new Date(currentRun.expires_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '—'}</strong></div><div><span>Mode</span><strong className="capitalize">{currentRun.mode}</strong></div></div></div>
              </> : <div className="inspector-zero"><div className="empty-icon"><Activity size={22} /></div><strong>Nothing running</strong><p>Start a chat or agent task to see live execution details.</p></div>}
              <div className="inspector-footer"><ShieldCheck size={14} /><span>Provider key stays on the backend. Daytona sandboxes are isolated from the web service.</span></div>
            </aside>
          </div>
        )}
      </main>
      {deleteModal && <div className="wa-modal-scrim" onClick={() => setDeleteModal(null)}>
        <div className="wa-modal" role="dialog" aria-modal="true" onClick={e => e.stopPropagation()}>
          <h2>{deleteModal.title}</h2><p>{deleteModal.body}</p>
          <div className="wa-modal-actions">
            <button className="secondary-button" onClick={() => setDeleteModal(null)}>Cancel</button>
            <button className="danger-button wa-modal-confirm" onClick={async () => { const action = deleteModal.action; setDeleteModal(null); await action(); }}>{deleteModal.confirmLabel}</button>
          </div>
        </div>
      </div>}
      <nav className="wa-bottom-nav">
        <button className={view === 'workspace' ? 'active' : ''} onClick={() => goTab('workspace')}><span className="wa-nav-icon"><MessageSquare size={21} />{runningCount > 0 && <i className="wa-nav-badge">{runningCount}</i>}</span>Chats</button>
        <button className={view === 'environments' ? 'active' : ''} onClick={() => goTab('environments')}><span className="wa-nav-icon"><Server size={21} />{sandboxLimit && <i className="wa-nav-badge">{sandboxLimit.count}</i>}</span>Environments</button>
        <button className={view === 'tools' ? 'active' : ''} onClick={() => goTab('tools')}><span className="wa-nav-icon"><Wrench size={21} /></span>Tools</button>
        <button className={view === 'settings' ? 'active' : ''} onClick={() => goTab('settings')}><span className="wa-nav-icon"><Settings size={21} /></span>Settings</button>
      </nav>
    </div>
  );
}

function ModelSelect({ label, value, onChange, models }: { label: string; value: string; onChange: (value: string) => void; models: Model[] }) {
  return <label className="model-select"><span>{label}</span><select value={value} onChange={e => onChange(e.target.value)}>{models.map(model => <option key={model.id} value={model.id}>{model.id}</option>)}</select></label>;
}

function StatusPill({ status }: { status: RunStatus }) {
  return <span className={`status-pill ${status}`}><i />{status}</span>;
}

function ToolEvent({ event, paired, streamedOutput }: { event: LiveEvent; paired?: LiveEvent; streamedOutput?: string }) {
  const [expanded, setExpanded] = useState(false);
  const args = typeof event.arguments === 'string' ? event.arguments : JSON.stringify(event.arguments ?? {}, null, 2);
  return <div className={`tool-event ${paired ? (paired.success ? 'success' : 'failure') : 'pending'}`}>
    <button className="tool-event-head" onClick={() => setExpanded(open => !open)}><span className="tool-event-icon"><Terminal size={13} /></span><span className="tool-event-name">{event.name}</span>{typeof event.subagent_id === 'string' && <small className="tool-event-subagent">SUBAGENT</small>}{paired ? paired.success ? <Check size={13} /> : <X size={13} /> : <LoaderCircle className="spin" size={13} />}<ChevronDown size={13} className={expanded ? 'rotate' : ''} /></button>
    {expanded && <div className="tool-event-body"><span>JSON ARGUMENTS</span><pre>{args}</pre>{streamedOutput && <><span>LIVE OUTPUT</span><pre>{streamedOutput}</pre></>}{paired?.output && <><span>RESULT {paired.duration_ms ? `· ${paired.duration_ms} ms` : ''}</span><pre>{(() => { try { const result = JSON.parse(paired.output); return typeof result.exit_code === 'number' ? `Exit code: ${result.exit_code}${result.timed_out ? ' · timed out' : ''}${result.signal ? ` · signal ${result.signal}` : ''}` : paired.output; } catch { return paired.output; } })()}</pre></>}</div>}
  </div>;
}

// Model thinking/reasoning, collapsed by default: tap/click to open.
// Native <details> so it works with keyboard and touch, no state needed.
function ThinkingDetails({ text, live = false }: { text: string; live?: boolean }) {
  if (!text.trim()) return null;
  return <details className="thinking-details">
    <summary><Brain size={13} /><span>{live ? 'Thinking…' : 'Thinking'}</span><ChevronDown size={13} className="thinking-chevron" /></summary>
    <div className="thinking-body">{text}</div>
  </details>;
}

function MessageBubble({ message }: { message: Message }) {
  const isUser = message.role === 'user';
  const thinking = !isUser && typeof message.metadata?.reasoning_content === 'string'
    ? message.metadata.reasoning_content : '';
  return <div className={`message ${isUser ? 'user-message' : 'assistant-message'}`}>
    <div className={`message-avatar ${isUser ? 'user-avatar' : ''}`}>{isUser ? 'You' : <Sparkles size={15} />}</div>
    <div className="message-content">{thinking && <ThinkingDetails text={thinking} />}{message.content.trim() && <div className="message-text"><ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown></div>}<div className="wa-msg-time">{fmtTime(message.created_at)}{isUser && <CheckCheck size={15} className="wa-ticks" />}</div></div>
  </div>;
}

export default App;
