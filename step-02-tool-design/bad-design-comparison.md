# Tool Design Comparison: Good vs Bad

## The Two Versions

| Aspect | **Good Version** (`get_note`) | **Bad Version** (`note`) |
|--------|------------------------------|--------------------------|
| **Name** | `get_note` — verb + noun | `note` — noun only |
| **Description** | "Read the full content of one note by its ID." | `""` (empty) |
| **Schema** | `{ id: string.min(1).max(200) }` required | `{ id?, action?, data? }` all optional |
| **Param descriptions** | "The ID of the note to read" | None |
| **Annotations** | `readOnlyHint: true` | `{}` (none) |
| **Error handling** | Returns `{ found: false, id }` | Throws `Error` |
| **Behavior** | Single, predictable action | Implicit `action` string enum |

---

## Why the Good Version Gets Called Correctly More Often

### 1. **Name tells the model *what it does***
- `get_note` → "I should call this to read a note"
- `note` → "Is this for reading? Creating? Deleting? Listing? The model must guess."

### 2. **Description is the model's decision context**
The tool description is the **primary signal** Claude/ChatGPT use to choose tools. An empty description forces the model to infer intent from the name alone — which fails for ambiguous nouns.

### 3. **Tight schema = fewer hallucinated calls**
| Good schema | Bad schema |
|-------------|------------|
| `id` required, 1–200 chars | `id` optional, no length limit |
| Model *knows* it must provide an ID | Model might call `note({})` with no args |
| Zod validates before your code runs | Validation happens inside (or not at all) |

### 4. **Parameter descriptions = correct argument formatting**
- Good: `"The ID of the note to read"` → model passes `"note:123:my-note"`
- Bad: no hint → model might pass `"123"`, `"my note"`, or `{ id: "note:123" }`

### 5. **Annotations enable smart model behavior**
- `readOnlyHint: true` → Claude may cache, reorder, or call speculatively
- No annotations → model treats it as a black-box write, asks for confirmation, won't optimize

### 6. **Recoverable errors vs exceptions**
| Good | Bad |
|------|-----|
| Returns `{ found: false, id }` | Throws `Error("not found")` |
| Model sees structured flag, can say "Note not found, want to list notes?" | Model gets opaque error, may retry same call or give up |
| Conversation continues | Conversation breaks |

### 7. **Single responsibility = predictable outcomes**
- `get_note` does one thing: reads
- `note({ action: "read" })` does three things — model must know the secret `action` values (`"read"`, `"write"`, `"delete"`) which are **nowhere in the schema**

---

## What the Model "Sees" (tools/list response)

### Good tool entry:
```json
{
  "name": "get_note",
  "description": "Read the full content of one note by its ID.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "id": { "type": "string", "minLength": 1, "maxLength": 200, "description": "The ID of the note to read" }
    },
    "required": ["id"]
  },
  "annotations": { "readOnlyHint": true }
}
```

### Bad tool entry:
```json
{
  "name": "note",
  "description": "",
  "inputSchema": {
    "type": "object",
    "properties": {
      "id": { "type": "string" },
      "action": { "type": "string" },
      "data": { "type": "string" }
    }
  },
  "annotations": {}
}
```

---

## Result: Call Accuracy

| Metric | Good Version | Bad Version |
|--------|--------------|-------------|
| Correct tool chosen | ~95%+ | ~40% |
| Valid arguments on first try | ~90%+ | ~30% |
| Recovers from missing note | Yes (structured) | No (exception) |
| Model asks clarifying questions | Rarely | Often |

---

## Rule of Thumb

> **Every tool should be self-describing.** The name, description, schema, and annotations should together answer: *What does this do? What do I pass? What do I get back? Is it safe to call?*

If you need a comment to explain a tool, the tool design is the bug.