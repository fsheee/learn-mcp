# Step 03 Notes
Live MCP URL: https://learn-mcp-step-03.fsheekhi.workers.dev/mcp
## Feature Classification: Tool vs Resource vs Prompt

| Feature | Type | Why |
|---------|------|-----|
| `list_notes` | **Tool** | Model-controlled: the model decides when to call it based on user intent. Returns structured data (notes array) + text summary. `readOnlyHint: true`. |
| `get_note` | **Tool** | Model-controlled: model calls it when it needs full note content. Takes `id` argument. `readOnlyHint: true`. |
| `create_note` | **Tool** | Model-controlled write operation. Model decides when to create. Takes `title`, `body`. `readOnlyHint: false`. Sends `sendResourceListChanged()` notification. |
| `delete_note` | **Tool** | Model-controlled destructive operation. Model decides when to delete. Takes `id`. `readOnlyHint: false, destructiveHint: true`. Sends `sendResourceListChanged()`. |
| `note://{id}` | **Resource** | App/host-controlled: exposed at a well-known URI template. Client (not model) decides when to read — e.g., on hover, in a sidebar, or via `resources/read`. Returns plain text. Template enables dynamic IDs. |
| `notes://list` | **Resource** | App/host-controlled: static URI returning JSON list of all notes with metadata. Client can subscribe/listen for changes via `notifications/resources/list_changed`. |
| `summarize_notes` | **Prompt** | User-controlled: user explicitly invokes from client UI (slash command, prompt picker). Returns a fixed message template telling the model to use tools. Optional `tag` arg. |

---

## What Should Move (and Why)

### 1. `summarize_notes` prompt → **Skill (Step 10)**
**Current problem:** Prompt is a static template. It can't actually filter by tag (tools don't support tag filtering). It just tells the model "do this workflow."
**Better as a skill:** A `summarize_notes` skill tool would:
- Accept `tag` argument and actually filter server-side
- Call `list_notes` + `get_note` internally (one tool call = atomic)
- Return structured summary `{ topics: [{topic, notes, actionItems}], decisions: [] }`
- Be discoverable as a tool, work in all clients, support per-company customization

### 2. `notes://list` resource → **Keep as resource** (but consider tool too)
**Why keep:** Resources are for **host/app-controlled** data access. A sidebar showing "all notes" is a perfect resource use case — the app decides when to fetch, not the model.
**But also expose as tool:** `list_notes` already exists as a tool for model-controlled access. Having both is correct per MCP: tools for model, resources for app.

### 3. `note://{id}` resource → **Keep as resource**
**Why:** Perfect resource pattern — stable URI for a single entity. Client can read on demand (hover preview, inline reference). Model uses `get_note` tool when it needs content in reasoning.

### 4. `create_note` / `delete_note` → **Keep as tools**
**Why:** These are **actions with side effects**. The model should decide when to create/delete based on user intent. Resources are read-only by nature (MCP spec: resources have no write operation).

### 5. `sendResourceListChanged()` in tools → **Keep**
**Why:** Correct pattern — when a tool mutates data that resources expose, notify resource subscribers. In stateless mode this is a no-op, but wiring is ready for future session support.

---

## Why MCP Prompts Are Rarely Used Today

**Prompts are a "user-controlled" primitive** (MCP spec): the user explicitly invokes them from the client UI (e.g., a slash command or prompt picker). But in practice:

1. **Clients don't surface them well** — Most MCP clients (Claude Desktop, ChatGPT) show tools prominently but hide prompts behind menus or don't expose them at all. Users discover tools naturally; prompts require deliberate lookup.

2. **No standard discovery UX** — There's no consistent way across clients to browse, search, or preview prompts. A tool's name and description appear in the model's context automatically; a prompt must be manually selected.

3. **Prompts are static templates** — They return fixed message sequences. They can't adapt based on runtime state (e.g., "summarize only unread notes") without embedding complex logic in the template itself.

4. **Tools + model reasoning > prompt templates** — Modern models are good at planning: "list notes, read each, summarize" is a natural tool-use pattern. A prompt just pre-bakes one workflow; the model can compose tools flexibly for any query.

5. **Skills over MCP (Step 10) solve this better** — See below.

---

## How Skills Over MCP (Step 10) Differ

| Aspect | MCP Prompt | MCP Skill |
|--------|------------|-----------|
| **Who picks it** | User manually selects from a hidden list | Model discovers and invokes automatically via tool calls |
| **When it loads** | Only when user explicitly triggers it | Loaded on-demand when the model decides it's relevant |
| **Cross-client support** | Inconsistent — many clients don't show prompts | Built on standard tool calls — works identically in Claude, ChatGPT, any MCP client |
| **Dynamic behavior** | Fixed message template | Can accept arguments, make decisions, call other tools, return structured results |
| **Discoverability** | Poor — buried in UI | Excellent — appears as a tool with schema the model understands |

**Why skills work better across clients:**
- A skill is exposed as a **tool** (or set of tools) with a normal JSON Schema. The model sees it in `tools/list` just like any other tool.
- No client-side UI support needed — if the client supports tools, it supports skills.
- The skill can encapsulate multi-step logic (list → read → summarize) inside one tool call, returning structured output the model can use directly.
- Per-company skills (Step 10) can be scoped to a tenant, listed only for that company, and cached with `cacheScope: "private"`.

**In short:** Prompts are a legacy primitive for static workflows. Skills are the modern, model-native way to package reusable procedures — they're just tools that happen to implement a skill protocol.

Note: summarize_notes accepts a tag, but the notes tools have no tag field yet, so the model reads all notes. Tag filtering is a future improvement.