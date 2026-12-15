# CCE — Code Chat Extension

A minimal, transparent VSCode chat interface for LLMs. **You decide what gets sent to the model.** No hidden prompts, no magic context — just a clean channel between you and the model, with tools the model can opt into.

![Screenshot](resources/screenshot.png)

## Philosophy

- **Full control.** Which files, selections, and system prompts reach the model is always your choice. Nothing is injected behind your back.
- **Tools are explicit.** Every tool the model can use — read files, search code, run commands — is listed, toggleable, and inspectable. The model must explicitly request each one.
- **Minimal by design.** No framework bloat, no bundler, no abstractions over abstractions. Vanilla JavaScript talking to LLM APIs. What you see is what you get.

## Features

- **Multi-model** — OpenAI, Anthropic, and any OpenAI-compatible endpoint (Ollama, vLLM, LM Studio)
- **Streaming responses** — tokens appear as they're generated
- **Markdown rendering** — code blocks, tables, and lists via `marked`. File paths open in the editor, including paths outside the workspace and links to specific lines (e.g. `src/extension.js#L56`). `vscode://file/...` links open in the current window for workspace files and keep VS Code's normal URL handling otherwise.
- **Thinking display** — reasoning content in collapsible blocks (o1, o3, DeepSeek-R1, Qwen)
- **Tool calling** — model can read/write files, search code, list directories, run commands, get diagnostics
- **MCP servers** — Model Context Protocol support for external tools (web search, APIs)
- **Agent tool** — spawn parallel sub-agents for independent tasks
- **Sessions** — persistent conversation history with full session management
- **Parallel chats** — open several chats at once (sidebar + editor tabs), each with its own conversation, model and approvals
- **Config panel** — tabbed settings UI for models, context, tools, and MCP servers
- **API keys in OS keychain** — stored via VSCode `SecretStorage` (Windows Credential Manager, macOS Keychain, Linux libsecret)

## Quick Start

### Prerequisites

- [VSCode](https://code.visualstudio.com/) 1.80+
- Node.js 18+

### Install locally

```bash
git clone https://github.com/5im-0n/cce
cd cce
npm install
npx vsce package
```

This creates `cce-0.0.1.vsix`. Install it in VSCode:

```bash
code --install-extension cce-0.0.1.vsix
```

Or via VSCode UI: **Extensions** → `...` → **Install from VSIX...**

### Run in development

Open the project in VSCode and press **F5**. This launches an Extension Development Host with CCE loaded.

## Configuration

Open CCE from the chat icon in the activity bar on the left. Click the **gear icon** to open settings.

### Models

Add models via **Settings → Models**. Each model needs:

| Field | Description |
|---|---|
| Display Name | Shown in the model dropdown |
| Provider | OpenAI / OpenAI-compatible (Anthropic coming soon) |
| Model ID | API model identifier (e.g. `gpt-4o`, `claude-sonnet-4`) |
| API Endpoint | Base URL (e.g. `https://api.openai.com/v1`) |
| API Key | Optional — leave empty for local models |
| Request parameters (JSON) | Optional per-model API request-body overrides |

The first model added becomes the default.

#### Custom request parameters

Enter a JSON object in **Request parameters** to add API-specific options or
replace generated parameter values. For example, OpenRouter provider routing:

```json
{
  "provider": {
    "quantizations": ["fp16", "bf16"]
  }
}
```

### Reasoning levels

In **CCE Settings → Reasoning**, enter one API value per line, then select a
shared default from that list. In **Models → Add/Edit Model**, an OpenAI-compatible
model can inherit the shared settings or replace both the list and default. For
example, add `xxxHigh` to a model's list and select it in chat; CCE sends
`xxxHigh` exactly as entered in `reasoning.effort` on `/responses`.

The chat dropdown changes only the current session. Select **Use default** to
follow the model or shared default again. If you switch to a model that doesn't
list the selected value, the chat uses the new model's default.

The exact value `off` uses `/chat/completions` without CCE-generated reasoning
parameters; it does not necessarily turn off the model's internal reasoning.
Use request JSON for Anthropic or Chat Completions thinking settings. Explicit
request JSON also takes precedence over generated values on `/responses`. For
an endpoint that expects `reasoning.effort`, an illustrative JSON override is:

```json
{
  "reasoning": {
    "effort": "xHigh"
  }
}
```

Use the parameter names and values supported by your endpoint; CCE does not
validate unknown options against an API schema. Nested objects merge (for
example, overriding `reasoning.effort` retains the generated `reasoning.summary`);
arrays and scalar values replace existing values. `null` is sent as JSON `null`,
not treated as deletion. Clear the editor or enter `{}` to remove overrides.

Parameters apply to every request for that model: normal chat, subsequent tool
turns, sub-agents, and compaction. Explicit thinking parameters also apply during
compaction and may increase cost. Compaction keeps generated reasoning Off, so
OpenAI-compatible compaction requests use `/chat/completions` even when normal
chat uses `/responses`; Responses-only options may be rejected during compaction.
If compaction fails, the conversation is sent without compacting as before.
Invalid JSON, unsafe object keys, and overrides
of CCE-managed fields (`model`, `messages`, `input`, `system`, `instructions`,
`tools`, `functions`, `stream`, `previous_response_id`, `conversation`, `prompt`)
are rejected before saving or sending. This customizes the request body only;
it does not change authentication, headers, or response parsing. These settings
are not secret storage—keep API keys in the API Key field.

### Context

Control exactly what the model sees:

- **System Prompt** — custom instructions sent at the start of every conversation
- **Auto-inject** — toggles for date/time, operating system, and regional settings
- **Operating system** — includes the OS, tool shell, and the absolute path of the first workspace folder (the default base for relative tool paths). If no folder is open, tells the model to use absolute paths. Turn this off to omit these details from the injected context. The path may reveal your local username or project name to the model provider.
- **AGENTS.md** — optionally include a project instructions file (default: `AGENTS.md` in workspace root)

### Tools

Enable only the tools you want the model to have access to:

| Tool | Description |
|---|---|
| Read File | Read files with line numbers |
| Write File | Create, overwrite, insert, replace, or delete lines |
| Get Selection | Current editor selection and cursor position |
| Search Code | Literal, case-insensitive search across the workspace or in a specified directory |
| List Files | Directory listing |
| Get Diagnostics | VSCode errors, warnings, hints |
| Delete File | Remove files or directories |
| Agent | Spawn parallel sub-agents |
| Run Command | Execute shell commands in the foreground or background |
| Background Job Status | List this session's background jobs, or inspect one by ID (requires Run Command enabled) |
| Stop Background Job | Stop this session's background job by ID (requires Run Command enabled) |

File tools and `run_command` accept absolute paths, including outside the workspace, or paths relative to the first workspace folder. Without an open folder, use absolute paths (an explicit `cwd` for commands). `get_diagnostics` without a path still reports all diagnostics available in VS Code.

`search_code` searches all open workspace folders by default. To search a specific directory, pass `path`, for example `{"pattern":"TODO","path":"C:/projects/other-repo","include":"**/*.js"}`. The globs are relative to that directory, and the matches use absolute file paths. Without an open folder, `search_code` requires an absolute `path`.

The same tool approval settings apply inside and outside the workspace. Set read tools to **Ask** in **Settings → Tools** if you want to review their targets before they run.

### Background Commands

`run_command` waits for the command by default. Set `background: true` to get a job ID immediately and let the chat continue without waiting. Both modes have a `timeout` in seconds: it defaults to `120`, and `0` disables the timeout.

Jobs are scoped to the chat session that started them. When **Settings → Tools → Run Command** is enabled, the assistant can use `background_job_status` to list jobs or inspect one by `job_id`, and `stop_background_job` to stop one by `job_id`. These calls need no additional approval: approval to launch a job also covers checking or stopping it in that session. It does not authorize launching another command.

Commands stream stdout and stderr to a temporary log. A truncated foreground result includes the absolute log path before the preview. For background commands the path is available in the `run_command` box, job status, and completion notice; while the job is active the log contains output so far. Use `read_file` with `offset` and `limit`, then the reported `byte_offset` to continue long logs. On normal completion, logs are kept for 24 hours, including across VS Code reloads, and removed by periodic cleanup. Logs can contain anything the command prints, including sensitive data.

When a job ends, its original `run_command` box shows the result. The completion is written once into the conversation as a user message carrying status metadata and the temporary log path (not stdout or stderr). It can join an active turn at the next model request or start an ordinary turn of its own — same history, tools and approvals — so the assistant can read the log or continue what you asked when launching the job.

Pressing the chat's **Stop** button suppresses automatic follow-ups from jobs that already exist, but does not kill them. Completed reports stay with the session and are available on later user turns when they fit the context budget. Reopening a session never starts a follow-up. Editing a prompt stops its jobs and removes their reports; jobs from earlier turns are unaffected. Running jobs are highlighted even when collapsed; expand the box to see recent output or select **Stop job**. Switching sessions in that chat, closing the chat, or reloading the window stops its jobs; switching focus to another open chat does not. Process-tree cleanup is best-effort.

### Tool Approval

Every tool call is gated by an approval policy before it executes:

- **Read-only tools** (Read File, Get Selection, Search Code, List Files, Get Diagnostics) run automatically by default.
- **Mutating tools** (Write File, Edit File, Delete File) and **arbitrary tools** (Run Command, Agent, all MCP tools) require your approval by default.
- **Background job controls** run without prompting for jobs already launched in the current chat session. They have no separate settings.
- When approval is needed, an **approval card** appears inline in the chat showing the tool name, its arguments, and its risk level, with these choices:
  - **Allow** — run this one call
  - **Allow for this session** — run this tool without asking for the rest of the session *(not offered for MCP tools)*
  - **Always allow this tool** — persist "auto" for this tool, revocable in Settings → Tools *(for MCP tools this becomes "Always allow this server")*
  - **Deny** — refuse; the model is told the call was denied and must adapt
- **MCP approval is server-level.** An Auto / Ask / Deny dropdown on each server card in **Settings → MCP** applies to *every* tool that server exposes. Per-tool and per-session overrides do not apply to MCP tools; a stale per-tool entry is ignored.
- Approving the **Agent** tool only allows that one call to spawn tabs. **Each sub-agent asks for its own approvals in its own tab**, exactly like a chat you started: approving `agent` is not a blanket grant, and a tool or MCP server you set to **Deny** stays denied inside sub-agents too.
- Pending requests are **auto-denied** after 5 minutes, and denied immediately if you cancel the message, switch sessions, or close the chat.
- Approvals are **per chat**: a card answered in one tab never releases a tool call in another. "Always allow" is global (it changes the tool's policy in Settings → Tools); "Allow for this session" covers only the chat you answered in.
- Approvals are not inherited by chats opened afterwards: a new tab starts from the configured policies again.
- Per-tool overrides (Auto / Ask / Deny) are available in **Settings → Tools**, next to each tool toggle.

### MCP Servers

Add Model Context Protocol servers via **Settings → MCP**. Configure an HTTP URL with optional headers, or a local stdio command. Toggle individual servers on or off.

Below **Add Server**, **Diagnostics** lists each enabled server's tools or explains why discovery failed. Use **Refresh** to check a server again. A discovery failure does not hide tools from other servers. HTTP errors show a redacted preview; **Open full diagnostics** opens the captured exchange in a read-only VS Code editor after a warning. It may contain credentials. No full dump is written to the CCE output log. For local servers the same button shows recent process diagnostics and stderr.

### Parallel Chats

More than one conversation can run at the same time. The sidebar chat is the default; open additional ones in editor tabs with **CCE: New Chat Tab** (the `+` button in the chat header, the `↗` button next to any session, or the command palette). Drag the tabs wherever you like — one tab on the login flow, another on a report.

- Each chat has **its own conversation, session, model, reasoning effort, Stop button and approval cards** — answering an approval in one tab can never release a tool call in another.
- **Sub-agents open as CCE tabs above the parent chat**, in the same sidebar view or editor panel. The bar appears only when there are agents, and a warning badge tells you which tab needs approval. Switching tabs leaves the other chats running and preserves their drafts and scroll positions.
- **Each agent tab has its own Stop button.** Stop cancels only that agent and keeps its partial transcript visible. To close an agent tab, middle-click it, click **×**, or press **Delete** while the tab has focus. CCE asks before closing a busy agent tab. Stopping the *parent* chat stops the agents it is waiting for and closes their tabs; closing the parent editor panel closes the whole group.
- **Every agent reports how it ended.** The parent model sees per-agent results, and a run where some agents failed, were stopped, or never started (because the simultaneous-agent limit was reached) opens with one line saying which and why — so an interrupted agent is never mistaken for one that answered.
- If an agent ends a reply while its background commands are still running, its run stays open and resumes with their status and log paths. The parent gets the agent’s final answer, not its interim reply. Agent tabs are ordinary chats once their run ends. Turn on **Settings → Tools → Automatically close agent tabs when they finish** if you would rather not keep the tabs open.
- **Saved agent sessions appear under the session that spawned them** in the chat's Sessions picker and **Settings → Sessions**. Branches start collapsed. Deleting or expiring a session also removes all its descendants, even if they were updated more recently.
- A session is shown by **one chat at a time**. Opening a session that another tab already has reveals that tab instead of forking the transcript; the session list marks such sessions.
- **Closing a tab aborts its in-flight request**, denies pending approvals and saves the transcript. The session can then be reopened anywhere.
- **Main editor chats survive a window reload.** Each editor panel restores its main session (or opens a fresh chat if that session was deleted). Agent tabs aren't restored, but saved agent conversations are still available in Sessions.
- Chats can touch the same files, inside or outside the workspace. When another chat is modifying the same file (or running a command) at the moment you are asked to approve a tool, the approval card **warns you** — nothing is blocked, you decide. Context comes from the editor, though: `get_selection` reads the *active* editor, whichever chat asked.
- Sessions remember their model and any explicit reasoning override. Picking a model also updates the default model for new chats; picking a reasoning level does not change the configured default.

## Keyboard Shortcuts

| Key | Action |
|---|---|
| **Enter** | Send message |
| **Shift+Enter** | Newline in input |
| **← / →** | Switch chats when the CCE tab bar has focus |
| **Delete** | Close the focused agent tab |

## Security

- API keys stored in OS keychain via `vscode.SecretStorage` — never in plaintext files
- Webview never sees API keys
- Use **Settings → Tools** to disable tools you don't want the model to use. Turning off Run Command also hides its background job tools.
- Mutating, shell, and MCP tools require inline user approval by default (see **Tool Approval** above)
- Approval cards are answered per chat: one tab cannot approve a tool call for another
- Sub-agents are blocked from spawning more sub-agents (no recursive agent explosion)

## License

MIT
