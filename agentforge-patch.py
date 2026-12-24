from pathlib import Path

app_path = Path("/app/src/App.tsx")
css_path = Path("/app/src/styles.css")
app = app_path.read_text()
css = css_path.read_text()

def replace_once(old, new, label):
    global app
    count = app.count(old)
    if count != 1:
        raise SystemExit(f"{label}: expected one match, found {count}")
    app = app.replace(old, new, 1)

if "from 'react-markdown'" not in app and 'from "react-markdown"' not in app:
    app = "import ReactMarkdown from 'react-markdown';\nimport remarkGfm from 'remark-gfm';\n" + app
replace_once("{message.content}", "<ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>", "markdown message renderer")

replace_once(
    "const candidate = runs.find(run => run.id === savedId) || runs[0];",
    "const candidate = savedId ? runs.find(run => run.id === savedId) : null;",
    "new chat run restoration"
)
replace_once("setPrompt(''); setMode('agent'); setView('workspace');", "setPrompt(''); setView('workspace');", "new chat mode preservation")

marker = "  const onPromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {"
switch_fn = """  const switchMode = (nextMode: Mode) => {
    if (mode === nextMode) { setView('workspace'); setMobileNav(false); return; }
    streamRef.current?.close();
    streamRef.current = null;
    loadedRunRef.current = null;
    freshRunRef.current = null;
    setConversationId(null);
    setCurrentRun(null);
    setMessages([]);
    setEvents([]);
    setStreamingText('');
    setPrompt('');
    setError('');
    setMode(nextMode);
    setView('workspace');
    setMobileNav(false);
    localStorage.removeItem('agentforge:conversation');
    localStorage.removeItem('agentforge:lastRun');
  };

"""
if "const switchMode = (nextMode: Mode)" not in app:
    if app.count(marker) != 1:
        raise SystemExit("switchMode insertion point not found exactly once")
    app = app.replace(marker, switch_fn + marker, 1)

for mode in ("chat", "agent", "persistent"):
    app = app.replace(
        f"onClick={{() => {{ setMode('{mode}'); setView('workspace'); setMobileNav(false); }}}}",
        f"onClick={{() => switchMode('{mode}')}}"
    )
    app = app.replace(
        f"onClick={{() => setMode('{mode}')}}",
        f"onClick={{() => switchMode('{mode}')}}"
    )

tool_line = "  const toolEvents = events.filter(event => event.type === 'tool_start' || event.type === 'tool_end');"
pairs = """  const toolCallPairs = toolEvents.reduce<Array<{ event: LiveEvent; paired?: LiveEvent }>>((items, event) => {
    if (event.type === 'tool_start') items.push({ event });
    else if (event.type === 'tool_end') {
      const pending = [...items].reverse().find(item => !item.paired && item.event.name === event.name);
      if (pending) pending.paired = event;
    }
    return items;
  }, []);"""
if "const toolCallPairs =" not in app:
    replace_once(tool_line, tool_line + "\n" + pairs, "tool call event pairing")

message_map = "{messages.map(message => <MessageBubble key={message.id} message={message} />)}"
tool_render = """{toolCallPairs.length > 0 && <div className="tool-call-feed"><div className="tool-feed-label">TOOL CALLS</div>{toolCallPairs.map(({ event, paired }, index) => <ToolEvent key={index} event={event} paired={paired} />)}</div>}
                    """
replace_once(message_map, tool_render + message_map, "tool call timeline")

app_path.write_text(app)
css_add = r"""

/* Markdown content inside conversation messages */
.message-text { white-space: normal; overflow-wrap: anywhere; line-height: 1.7; }
.message-text p { margin: 0 0 .8em; }
.message-text p:last-child { margin-bottom: 0; }
.message-text h1, .message-text h2, .message-text h3 { margin: 1.15em 0 .55em; line-height: 1.3; font-weight: 700; }
.message-text ul, .message-text ol { margin: .5em 0 .9em; padding-left: 1.5em; }
.message-text li { margin: .25em 0; }
.message-text a { color: #8db8ff; text-decoration: underline; text-underline-offset: 2px; }
.message-text blockquote { margin: .8em 0; padding: .15em .9em; border-left: 3px solid var(--accent, #668cff); color: var(--muted, #aab2c0); }
.message-text :not(pre) > code { padding: .12em .38em; border-radius: 5px; background: rgba(127,127,127,.18); font-size: .9em; }
.message-text pre { max-width: 100%; overflow-x: auto; margin: .8em 0; padding: .9em 1em; border: 1px solid var(--border, rgba(127,127,127,.25)); border-radius: 9px; background: rgba(10,14,22,.72); }
.message-text pre code { background: transparent; padding: 0; white-space: pre; font-size: .88em; }
.message-text table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: .8em 0; }
.message-text th, .message-text td { padding: .45em .65em; border: 1px solid var(--border, rgba(127,127,127,.25)); text-align: left; }
.message-text th { font-weight: 700; background: rgba(127,127,127,.12); }
.message-text hr { border: 0; border-top: 1px solid var(--border, rgba(127,127,127,.25)); margin: 1em 0; }
.tool-call-feed { display: grid; gap: 8px; margin: 8px 0 18px; }
.tool-feed-label { color: var(--muted, #9aa4b2); font-size: 10px; font-weight: 800; letter-spacing: .12em; }
"""
if ".tool-call-feed" not in css:
    css += css_add
css_path.write_text(css)
print("Patched AgentForge: markdown rendering, visible tool calls, isolated mode sessions, and reliable New Chat.")

agent_path = Path('/app/server/agent.js')
agent = agent_path.read_text()
old_tool_choice = "    params.tool_choice = 'auto';"
new_tool_choice = "    params.tool_choice = 'auto';\n    params.parallel_tool_calls = true;"
if agent.count(old_tool_choice) != 1:
    raise SystemExit(f"parallel tool-call request flag: expected one match, found {agent.count(old_tool_choice)}")
agent = agent.replace(old_tool_choice, new_tool_choice, 1)
agent_path.write_text(agent)
print("Enabled parallel_tool_calls for AgentForge model requests.")


tools_path = Path("/app/server/tools.js")
tools_source = tools_path.read_text()
import_marker = "const runnerUrl ="
if "from 'node:child_process'" not in tools_source:
    if tools_source.count(import_marker) != 1:
        raise SystemExit("Could not find tools.js import insertion point.")
    tools_source = tools_source.replace(import_marker, "import { execFile } from 'node:child_process';\nimport { promisify } from 'node:util';\n\nconst execFileAsync = promisify(execFile);\n\n" + import_marker, 1)

search_definition = """  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Search the public web for current information. Returns a concise list of result titles, URLs, snippets and dates. Use this when the task needs external research or up-to-date facts.',
      parameters: obj({
        query: { type: 'string', description: 'Search query.' },
        max_results: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum results to return; defaults to 5.' }
      }, ['query'])
    }
  },
"""
if "name: 'search_web'" not in tools_source:
    http_definition = "  {\n    type: 'function',\n    function: {\n      name: 'http_get',"
    if tools_source.count(http_definition) != 1:
        raise SystemExit("Could not find http_get definition to insert search_web.")
    tools_source = tools_source.replace(http_definition, search_definition + http_definition, 1)

search_case = """    case 'search_web': {
      const query = String(args.query || '').trim();
      if (!query || query.length > 500) throw new Error('Search query must be between 1 and 500 characters.');
      const maxResults = Math.max(1, Math.min(10, Number(args.max_results || 5)));
      const pythonCode = [
        'import json, sys',
        'from ddgs import DDGS',
        'query = sys.argv[1]',
        'max_results = int(sys.argv[2])',
        'with DDGS() as ddgs:',
        '    results = list(ddgs.text(query, max_results=max_results))',
        'print(json.dumps(results))'
      ].join('\\n');
      const { stdout } = await execFileAsync('python3', ['-c', pythonCode, query, String(maxResults)], {
        timeout: 30000,
        maxBuffer: 1024 * 1024,
        signal
      });
      const results = JSON.parse(stdout || '[]');
      return {
        query,
        results: results.map(item => ({
          title: item.title || '',
          url: item.href || item.url || '',
          snippet: item.body || item.snippet || '',
          date: item.date || null
        }))
      };
    }
"""
if "case 'search_web':" not in tools_source:
    http_case = "    case 'http_get':\n      return runnerRequest"
    if tools_source.count(http_case) != 1:
        raise SystemExit("Could not find http_get execution case.")
    tools_source = tools_source.replace(http_case, search_case + http_case, 1)
tools_path.write_text(tools_source)
print("Added the search_web tool using Python's ddgs package.")

agent_path = Path('/app/server/agent.js')
agent = agent_path.read_text()
old_tool_choice = "    params.tool_choice = 'auto';"
new_tool_choice = "    params.tool_choice = 'auto';\n    params.parallel_tool_calls = true;"
if agent.count(old_tool_choice) != 1:
    raise SystemExit(f"parallel tool-call request flag: expected one match, found {agent.count(old_tool_choice)}")
agent = agent.replace(old_tool_choice, new_tool_choice, 1)
agent_prompt_line = "- You can inspect, create, edit, build, test and run files. Use the dedicated file and Git tools when convenient."
if "Use search_web for external web research" not in agent:
    if agent.count(agent_prompt_line) != 1:
        raise SystemExit("Could not find agent prompt insertion point.")
    agent = agent.replace(agent_prompt_line, agent_prompt_line + "\n- Use search_web for external web research and current facts; cite result URLs in your final response. Use http_get when you need to inspect a specific URL.", 1)
agent_path.write_text(agent)
print("Enabled parallel tool-call requests and documented web search for the agent.")

app_path = Path("/app/src/App.tsx")
app = app_path.read_text()
old_pairing = "const pending = [...items].reverse().find(item => !item.paired && item.event.name === event.name);"
new_pairing = "const pending = [...items].reverse().find(item => !item.paired && item.event.id === event.id);"
if old_pairing in app:
    app = app.replace(old_pairing, new_pairing, 1)

pair_start = app.find("  const toolCallPairs = toolEvents.reduce")
pair_end = app.find("\n  }, []);", pair_start)
if pair_start < 0 or pair_end < 0:
    raise SystemExit("Could not locate toolCallPairs declaration for chronological timeline insertion.")
pair_end += len("\n  }, []);")
timeline_code = """  const chatTimeline = [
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

"""
if "const chatTimeline = [" not in app:
    app = app[:pair_end] + "\n\n" + timeline_code + app[pair_end:]

old_feed = """{toolCallPairs.length > 0 && <div className="tool-call-feed"><div className="tool-feed-label">TOOL CALLS</div>{toolCallPairs.map(({ event, paired }, index) => <ToolEvent key={index} event={event} paired={paired} />)}</div>}
                    {messages.map(message => <MessageBubble key={message.id} message={message} />)}"""
new_feed = """{chatTimeline.map(item => item.kind === 'message'
                      ? <MessageBubble key={item.message.id} message={item.message} />
                      : <ToolEvent key={item.key} event={item.event} paired={item.paired} streamedOutput={item.streamedOutput} />)}"""
if old_feed not in app:
    raise SystemExit("Could not find the separate tool-call feed renderer.")
app = app.replace(old_feed, new_feed, 1)

inspector_tools = '<div className="inspector-section"><div className="section-title"><span>TOOL CALLS</span>'
inspector_next = '<div className="inspector-section"><div className="section-title"><span>SUPERVISOR REVIEW</span>'
inspector_start = app.find(inspector_tools)
if inspector_start >= 0:
    inspector_end = app.find(inspector_next, inspector_start)
    if inspector_end < 0:
        raise SystemExit("Could not find the inspector section after tool calls.")
    app = app[:inspector_start] + app[inspector_end:]


refresh_marker = "  useEffect(() => {\n    bottomRef.current?.scrollIntoView"
refresh_code = """  useEffect(() => {
    if (!authenticated || !currentRun || !conversationId || ['completed', 'failed', 'cancelled'].includes(currentRun.status)) return;
    let cancelled = false;
    const refreshLatest = async () => {
      try {
        const [history, runResult] = await Promise.all([
          jsonFetch<{ events: LiveEvent[] }>('/api/runs/' + currentRun.id + '/events/history'),
          jsonFetch<{ run: Run }>('/api/runs/' + currentRun.id)
        ]);
        if (cancelled) return;
        setEvents(old => {
          const merged = new Map<string, LiveEvent>();
          for (const event of [...old, ...history.events]) {
            if (event.event_id !== undefined) merged.set(String(event.event_id), event);
          }
          return [...merged.values()].sort((a, b) => Number(a.id) - Number(b.id)).slice(-400);
        });
        setCurrentRun(runResult.run);
        await loadMessages(conversationId);
      } catch {
        // The live event stream remains the primary update path; retry on the next poll.
      }
    };
    const timer = window.setInterval(refreshLatest, 2500);
    void refreshLatest();
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [authenticated, currentRun?.id, currentRun?.status, conversationId, loadMessages]);

"""
if "const refreshLatest = async () =>" not in app:
    if app.count(refresh_marker) != 1:
        raise SystemExit("Could not find auto-refresh insertion point.")
    app = app.replace(refresh_marker, refresh_code + refresh_marker, 1)

app_path.write_text(app)
print("Moved tool calls into chronological chat order and added a 2.5-second recovery refresh for events, run state and messages.")

# Give persisted events a stable database identity separate from the model's tool-call ID.
index_path = Path("/app/server/index.js")
index_source = index_path.read_text()
old_history = "const events = rows.map(({ id, type, data_json, created_at }) => ({ id, type, ...JSON.parse(data_json), created_at }));"
new_history = "const events = rows.map(({ id, type, data_json, created_at }) => ({ event_id: id, type, ...JSON.parse(data_json), created_at }));"
if old_history in index_source:
    index_source = index_source.replace(old_history, new_history, 1)
elif new_history not in index_source:
    raise SystemExit("Could not patch persisted event history identity.")
old_stream = "JSON.stringify({ id: event.id, type: event.type, ...JSON.parse(event.data_json), created_at: event.created_at })"
new_stream = "JSON.stringify({ event_id: event.id, type: event.type, ...JSON.parse(event.data_json), created_at: event.created_at })"
if old_stream in index_source:
    index_source = index_source.replace(old_stream, new_stream, 1)
elif new_stream not in index_source:
    raise SystemExit("Could not patch live event identity.")
index_path.write_text(index_source)

type_line = "  id?: number | string; type: string; created_at?: string;"
type_new = "  id?: number | string; event_id?: number; type: string; created_at?: string;"
if type_line in app:
    app = app.replace(type_line, type_new, 1)
elif type_new not in app:
    raise SystemExit("Could not add event_id to LiveEvent type.")
app_path.write_text(app)
print("Separated persisted event IDs from tool-call IDs so refresh can merge events without dropping tool starts.")



# Normalize the supervisor review JSX to avoid the malformed nested ternary
# in the packed upstream source.
app_path = Path("/app/src/App.tsx")
app = app_path.read_text()
bad_review = '''                <div className="inspector-section"><div className="section-title"><span>SUPERVISOR REVIEW</span><span className="model-mini green">GLM</span></div>{latestReview ? <div className="review-card">{(latestReview.findings || []).map((finding, i) => <div className="finding" key={i}><CheckCircle2 size={13} />{finding}</div>)}{latestReview.next_instruction && <div className="next-instruction"><span>NEXT DIRECTIVE</span>{latestReview.next_instruction}</div>}</div> : <div className="inspector-empty"><Sparkles size={16} /><span>The reviewer will inspect progress after each execution cycle.</span></div>}</div>}'''
good_review = '''                <div className="inspector-section">
                  <div className="section-title"><span>SUPERVISOR REVIEW</span><span className="model-mini green">GLM</span></div>
                  {latestReview ? (
                    <div className="review-card">
                      {(latestReview.findings || []).map((finding, i) => (
                        <div className="finding" key={i}><CheckCircle2 size={13} />{finding}</div>
                      ))}
                      {latestReview.next_instruction && (
                        <div className="next-instruction"><span>NEXT DIRECTIVE</span>{latestReview.next_instruction}</div>
                      )}
                    </div>
                  ) : (
                    <div className="inspector-empty"><Sparkles size={16} /><span>The reviewer will inspect progress after each execution cycle.</span></div>
                  )}
                </div>}'''
if bad_review in app:
    app = app.replace(bad_review, good_review, 1)
elif 'Normalize the supervisor review JSX' not in app:
    # The source line can differ in whitespace; target the exact section boundaries.
    start = app.find('<div className="inspector-section"><div className="section-title"><span>SUPERVISOR REVIEW</span>')
    end = app.find('<div className="inspector-section"><div className="section-title"><span>RUN DETAILS</span>', start)
    if start < 0 or end < 0:
        raise SystemExit("Could not locate supervisor review JSX block")
    app = app[:start] + good_review + '\n                ' + app[end:]
app_path.write_text(app)
print("Normalized supervisor review JSX.")
