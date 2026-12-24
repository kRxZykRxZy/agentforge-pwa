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

for source_name, ranges in {
    "server/tools.js": [(1, 240)],
    "server/agent.js": [(1, 230)],
    "src/App.tsx": [(1, 180), (400, 700)]
}.items():
    source_path = Path('/app') / source_name
    if source_path.exists():
        lines = source_path.read_text().splitlines()
        for start, end in ranges:
            if start <= len(lines):
                print(f"INSPECT {source_name} {start}-{min(end,len(lines))}: " + "\\n".join(f"{i+1}: {lines[i]}" for i in range(start-1, min(end,len(lines)))))
