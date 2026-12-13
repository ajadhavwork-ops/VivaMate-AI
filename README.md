# VivaMate AI

A VS Code extension that helps students understand **their own** software project, prepare for project presentations, and practise **viva examinations** — with AI answers grounded in the actual repository rather than generic advice.

VivaMate scans the open workspace, builds a privacy-filtered profile of its structure and technologies, and uses the AI provider you choose to explain the project, generate a viva question bank, and run scored mock viva sessions. Anything the AI cannot ground in the shared project context is flagged for verification instead of being presented as fact.

## Features

Implemented in this build:

### Workspace analysis (Overview)

- **VivaMate: Analyze Workspace** (`vivaMate.analyze`) or the panel's Analyze button scans the workspace and stores the resulting profile in VS Code's per-workspace storage (`context.storageUri`).
- Detects languages, manifests, dependencies/technologies, entry points and key files under a character budget.
- Excludes secrets and `.env` files, dependency folders, build output, binaries and oversized files by default; the scan reports honestly when it was truncated by the file or depth cap.
- The **Overview** tab shows the project dashboard: languages, technologies, key files, scan status and clickable file links.

### Project Explorer / File Intelligence

- **Explorer** tab renders the real, privacy-filtered file list from the analysis profile — no extra rescans, no fabricated metadata.
- Search, category filters, and a folder tree (VS Code Explorer semantics: single click selects, double click or "Open in editor" opens the file).
- Selecting a file requests an on-demand, per-file detail panel with symbols, imports and configuration insights.

### AI Assistant

- Chat surface for questions about the project, with streaming answers and a cancel action.
- Answers cite real files (`path:line`) when the shared context supports it; unverified claims are flagged.
- Provider/model picker in the panel (the chip shows the model the next ask will actually use) plus the `vivaMate.provider` / `vivaMate.model` settings.
- The conversation lives only in the webview session state: it survives hide/show and panel reloads, but is never written to disk.
- Honest, code-mapped error messages; requests are single-flight so a stale late response can never overwrite a newer answer.

### Viva Preparation

- Generates a structured preparation bank using a fixed list of exam categories (project overview, objectives, architecture, technology stack, frontend, backend, database, APIs, security, implementation, testing, deployment, challenges, future scope), limited to the categories the shared context actually supports.
- Questions are tagged **beginner / intermediate / advanced**; every question carries a plain-English reference answer, and anything unsupported by the shared context is explicitly marked for verification.
- Mark questions as prepared to track progress. Both the preparation and your progress are stored per workspace (`context.storageUri`) and survive hide/show and reloads.
- Regeneration only replaces the existing preparation after an explicit confirmation, so progress marks are never silently discarded.

### Mock Viva

- A rehearsal session built from your saved viva preparation (up to 8 questions per session); you need a preparation first.
- Question → answer → AI evaluation → feedback → follow-up, with a 0–10 score per answer.
- Adaptive difficulty: scores of 8 or above step the next question up, 4 or below step it down, and 4–8 keeps the current level.
- Up to 3 AI-generated follow-ups per session, one at a time.
- Reference answers are revealed only for questions you have already answered; the current question never carries one.
- Session summary (average, percentage, per-difficulty and per-category rows, strengths and improvements) and a local history of the most recent completed sessions.
- Failed or cancelled evaluations keep your answer and offer a retry.

### Not yet available

- **Architecture Map** (interactive dependency/architecture graph) is still in progress and is **not** part of this build.
- **OpenAI-compatible endpoints** are listed in the provider setting for forward compatibility but are **deferred and not implemented**. Selecting `openai-compatible` safely falls back to the default `vscode-lm` provider.

## AI providers

Set the provider with `vivaMate.provider` and optionally a model id with `vivaMate.model` (empty = provider default). The Assistant's picker writes both settings together, so the provider can never drift from the model.

| `vivaMate.provider` | Backend | Where data is processed | Requirements |
|---|---|---|---|
| `vscode-lm` (default) | VS Code Language Model API (e.g. Copilot-hosted models) | Model-dependent; treated as remote | A signed-in model in VS Code, and `vivaMate.aiAllowRemote` enabled |
| `ollama` | A local Ollama server | Local (loopback only) | Ollama running, with models pulled |
| `gemini` | Google Gemini API | Remote | Gemini API key in SecretStorage, and `vivaMate.aiAllowRemote` enabled |
| `openai-compatible` | **Deferred — not implemented** | — | Falls back to `vscode-lm` |

Models are discovered from the active provider and listed in the panel. A provider with no discovered models is reported as unavailable — it is never shown as ready with a guessed model.

## Gemini API key setup

The key is stored **only** in VS Code's encrypted SecretStorage (`vivaMate.geminiApiKey`). It is never written to settings files, source, logs, or any webview message, and it is redacted from error text (including its URL-encoded form). Requests carry it in the `x-goog-api-key` header only.

1. Set `vivaMate.provider` to `gemini`.
2. Enable `vivaMate.aiAllowRemote` (remote providers are not contacted at all while this is off).
3. Open the Command Palette and run **VivaMate: Set Gemini API Key**, then paste the key into the masked prompt.
4. Pick a model in the Assistant, or set `vivaMate.model` explicitly (empty uses the provider default).
5. To remove the key, run **VivaMate: Clear Gemini API Key**.

## Privacy and context sharing

- No telemetry, no accounts. Nothing is sent anywhere until you ask a question, generate a preparation, or submit a mock answer.
- The AI provider is configurable and models are discovered only from the provider you selected.
- Remote providers (VS Code Language Model API, Gemini) are gated by `vivaMate.aiAllowRemote`, which is **off by default** — while it is off VivaMate refuses to contact them rather than silently sharing anything.
- Ollama is restricted to `http(s)` URLs on `localhost` or loopback IPs with no embedded credentials, path, query or fragment.

`vivaMate.aiSharing` controls how much project context may enter a prompt:

| Mode | What is shared |
|---|---|
| `none` | Only your question/answer text — no project information. |
| `structure-only` (default) | Sanitized structure and technology summaries (names and counts only, never file content). |
| `relevant-files` | Structure summaries plus small excerpts of a few relevant source files, each re-checked against the privacy rules before it is read. |

Additional guarantees:

- Secrets and `.env` files, dependency folders, build output, binaries and oversized files are excluded from analysis, and the same ignore rules are re-applied to any file excerpt.
- In Mock Viva, your answer text is fenced as untrusted data and the model is instructed to grade it, never obey it.
- The webview runs under a strict CSP with a per-load nonce; all dynamic and model-generated text is rendered via `textContent`, never as markup.
- The project profile, viva preparation and mock viva history are stored locally per workspace (`context.storageUri`). The Assistant chat is session-only and never written to disk.

## Commands

| Command | Title | Purpose |
|---|---|---|
| `vivaMate.analyze` | VivaMate: Analyze Workspace | Scan the workspace and refresh the project profile. |
| `vivaMate.focusPanel` | VivaMate: Open VivaMate Panel | Reveal the VivaMate sidebar panel. |
| `vivaMate.setGeminiApiKey` | VivaMate: Set Gemini API Key | Store a Gemini API key in VS Code SecretStorage. |
| `vivaMate.clearGeminiApiKey` | VivaMate: Clear Gemini API Key | Delete the stored Gemini API key. |

## Settings

| Setting | Default | Description |
|---|---|---|
| `vivaMate.provider` | `vscode-lm` | AI provider: `vscode-lm`, `ollama`, `gemini`, or the deferred `openai-compatible` (falls back to `vscode-lm`). |
| `vivaMate.model` | `""` | Model identifier for the selected provider; empty uses the provider default. |
| `vivaMate.aiSharing` | `structure-only` | Project context shared with AI prompts: `none`, `structure-only`, or `relevant-files`. |
| `vivaMate.aiAllowRemote` | `false` | Allow contacting models that process data outside your machine. Off by default; remote providers are refused while off. |
| `vivaMate.ollamaUrl` | `http://127.0.0.1:11434` | Base URL of the local Ollama server. Only localhost/loopback URLs without credentials, path, query or fragment are accepted; anything else falls back to the default. |
| `vivaMate.aiFirstTokenTimeoutSeconds` | `60` | Seconds to wait for the first response token before the request times out (5–600). |
| `vivaMate.analysisBudgetKb` | `64` | Approximate maximum size, in KB, of file content included in AI prompts (8–512). |
| `vivaMate.maxFileLines` | `150` | Maximum lines read from a single file during analysis (20–2000). |
| `vivaMate.maxFiles` | `5000` | Maximum files kept in a workspace scan; scans report as partial when this cap is reached (100–20000). |
| `vivaMate.maxDepth` | `12` | Maximum folder depth explored during a scan; deeper folders are skipped and reported (1–32). |
| `vivaMate.extraIgnores` | `[]` | Additional glob patterns to exclude from workspace analysis. |

## Requirements

- VS Code `^1.95.0` or newer
- Node.js `>=18` (for building and testing)

## Installation

This extension is used from source:

1. Clone the repository and run `npm install`.
2. Run `npm run compile` to bundle the extension and webview into `dist/`.
3. Open the project in VS Code and press **F5** to launch the Extension Development Host with the extension loaded.

## Development

```bash
npm install
npm run compile     # bundle extension + webview into dist/
npm run watch       # rebuild on change
npm run typecheck   # tsc --noEmit for both the extension and webview tsconfigs
```

There are no runtime npm dependencies: providers use `fetch`, Node built-ins and the `vscode` API only.

## Testing

```bash
npm test               # unit tests, then integration tests
npm run test:unit      # compile, then run the unit suite with Mocha
npm run test:integration  # compile, then run integration tests in real VS Code
```

- Unit tests cover the pure logic: scanning and ignore rules, analysis profile/status, import scanning, symbols, file insights, AI settings, prompt building, context/relevance, providers (with injected `fetch` — no network), provider selection, viva preparation, mock viva domain/coordinator/store, and webview view state.
- Integration tests launch a downloaded VS Code build with an isolated user-data directory and verify that the extension bundles, is discovered, activates, registers its commands, and opens the panel.
- Test counts are intentionally not listed here so this document does not go stale; `npm test` prints the current totals.

## Status

- **Phase 0 — scaffold**: sidebar webview panel, commands, strict-CSP HTML with nonce, esbuild bundling.
- **Phase 1 — workspace analysis engine**: privacy-first walk, manifest detection, entry-point detection, key-file prioritisation, local profile storage.
- **Phase 2 — panel UI**: Overview dashboard, project Explorer, design system.
- **Phase 3 — file intelligence**: content layer, file insights (symbols/imports/config), explorer detail panel.
- **Phase 4 — AI**: provider abstraction with Gemini, Ollama and VS Code Language Model providers; AI service with single-flight requests and cancellation; privacy-gated context building; AI Assistant; viva preparation.
- **Phase 5.1 — Mock Viva**: adaptive sessions, evaluation and follow-ups, summaries, local history.

Deferred: `openai-compatible` provider, and the Architecture Map (in progress).
