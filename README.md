# dsh-search-offload

A [DeepSeek Harness](https://github.com/deepseek-ai) bundle that runs web and local-file searches on a **local Qwen model** in the background, so the main agent can keep working while they run.

## Why it is split this way

Retrieval stays in the harness — `ctx.web` for the web, a bounded directory walk for local files — and the local model only condenses what was retrieved into an answer with source markers. A 4B model is good at that and poor at driving its own tool loop, so in this bundle it gets no tools at all: just one prompt.

## Tools

| Tool | Purpose |
|---|---|
| `search_offload` | Start a background search and return immediately with a task id |
| `search_offload_result` | Collect the answer, waiting up to `waitMs` (max 60000) |
| `search_offload_list` | List recent tasks and their status |

With `autoPoll` enabled (default), a finished task appears in the system prompt as a reminder and disappears once its result is collected.

## Install

```sh
# from a DeepSeek Harness session
plugin_manager install_bundle  /absolute/path/to/dsh-search-offload
```

Or in the desktop app: **Plugins → Add plugin** and pick this directory. The package is linked, not copied, so edits take effect after reinstall.

## Configuration

Set in the bundle's `cordis.patch.yml` row:

| Field | Default | Meaning |
|---|---|---|
| `endpoints` | two local endpoints | Each has `id`, `label`, `baseURL`, `model`; the tool's `model` argument picks by id |
| `maxResults` | 8 | Web source cap |
| `maxMatches` | 12 | Local hit cap |
| `maxFiles` | 2000 | Maximum files scanned locally |
| `maxTokens` | 700 | Answer cap |
| `timeoutMs` | 120000 | Whole-task timeout |
| `autoPoll` | true | Remind the agent in the system prompt when results are ready |

Default endpoints assume two llama.cpp servers:

```yaml
endpoints:
  - id: qwen35
    label: Qwen3.5-4B (18080)
    baseURL: http://127.0.0.1:18080/v1
    model: qwen3.5-local
  - id: qwen2507
    label: Qwen3-4B-2507 (18081)
    baseURL: http://127.0.0.1:18081/v1
    model: qwen3-4b-2507
```

## Requirements

- A DeepSeek Harness profile with the `tools` service (every shipped composition has it).
- A running OpenAI-compatible local endpoint. `ctx.web` is used when mounted; without it the web half reports an error instead of silently degrading.
- No dependency on the harness installation: the bundle imports nothing from `@deepseek-ai/*`, which a profile-installed package could not resolve at runtime.

## Limitations

- Tasks live in memory only; a harness restart drops them, and at most 30 are kept.
- Local search is plain keyword matching over text files (the file must contain every term; lines are ranked by how many terms they hit). No PDF or Office parsing, no embeddings.
- Answers are limited by the small model: good for facts, conclusions, and citations; not for rigorous long-form analysis.

## License

MIT