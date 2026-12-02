# Model tool contracts

Uimori keeps model-facing tools deliberately small and provider-portable. Runtime services may keep richer internal identifiers and idempotency metadata, but those details do not become extra ways for a model to express the same operation.

A tool's contract is its description and input schema: arguments, defaults, limits, paging and result fields. This document holds the rules for writing those definitions and the constraints that no single definition states.

## Read tools

The main writer and the translation role use the definitions in `core/read-tools.ts` (`knowledge.search`, `knowledge.read`, `skills.list`, `skills.load`) and `core/story-read-tools.ts` (`story.search`, `story.read`); translation adds `translation.search` and `translation.read`. Advisors receive the families enabled for them, and role-specific source scope still applies (`tests/main-request.test.ts` and `tests/lore-context.test.ts`).

`readAccess` in `core/read-access.ts` is the only place that decides which read pairs, catalog entries and catalog guidance a request carries; the main writer (`buildMainInput`), translation (`translationInput`), the story guide and advisors all call it. A pair is offered only while it has something to return that the request does not already deliver: a lore entry or skill whose text is not in the input, a scene that `story.*` can reach (not hidden from context) and that is not in the input, or an earlier translation in scope. The catalog lists only undelivered entries of the offered families, so it carries no `loading` marker. Delivery differs by runtime and is decided by the caller:

- The writer's compiled prompt delivers pinned bodies, model-selected lore and retained lore whose full current text is kept (`writerDeliveredReferences`), and the scenes whose assistant message its compiled messages carry by `sourceRevision`; the user request of a scene does not deliver it. A scene cut by compaction, by a preset's chat range or by a message change is outside the input.
- The story guide and advisors (`delivery: 'direct'`) send pinned bodies and the compacted history directly, so retained and selected lore stay readable for them. Advisors send that history as is; the story guide sends the native or logical history and reports the scenes it carries through `sentScenes`.
- Translation delivers the package bodies in its source-time context and the previous scenes it shows in full; an excerpted previous scene stays readable.

The list depends only on the frozen Run snapshot, never on this run's results, so every round, continuation and Batch resume of one run sends the same tools. On non-Codex HTTP protocols, a multi-round final call (`finalCall`) keeps `stable.tools` verbatim and passes `toolChoice: 'none'` instead of stripping tool definitions, preserving the provider's prompt-cache prefix. It changes between requests of a chat only when the snapshot does: `story.*` appears once compaction or a chat range first leaves a scene out, and `knowledge.*` disappears while every reference is delivered, for example when retained lore covers the last discoverable entry. Each change rewrites the provider's cached prefix once. Withholding a tool saves its schema and a wasted round; it is not a permission boundary, because every withheld tool only reads the owner's own material. When a model calls a read tool the app has but this request withheld, the runtime runs it and returns the result. A name the app does not have comes back as a recoverable `TOOL_NOT_ALLOWED` result so the model continues within its call budget instead of losing the attempt. The OpenAI, Anthropic and Codex decoders still reject a name they cannot map to a declared tool (`UNKNOWN_TOOL`, `ANTHROPIC_UNKNOWN_TOOL`, `CODEX_TOOL_NOT_ALLOWED`): those protocols address tools by a per-request alias and cannot carry a result for an undeclared one. A runtime that cannot afford a follow-up call does not offer read tools at all: the story guide with one call left and illustration research with a one-call budget send none, and the last call of a multi-round illustration research tells the model to return its JSON.

- Explicit user notes are already pinned to the Run and delivered through host context. There is no separate `notes.list/read` model API.
- `story.read` selects by `sceneNumber` within its returned `sceneScope`. Internal revision IDs are returned provenance, not a second selector.
- The helper's tools are covered in [Helper tools](HELPER-TOOLS.md).

## Schema portability

Provider-visible tool roots are ordinary JSON Schema objects. Do not put `oneOf`, `anyOf`, or `allOf` at the root of a tool `inputSchema`. Providers support different JSON Schema subsets, and Anthropic rejects those root combiners for tool input schemas.

Prefer one canonical argument shape instead of schema unions:

- use `ids: [id]` instead of `id | ids`;
- use `refs: [ref]` instead of `ref | refs`;
- use `sceneNumber` instead of `revisionId | sceneNumber`.

When a semantic condition cannot be represented portably without a union, keep the simple object schema and validate the condition in the host runtime.

## Names, descriptions and parameters

A tool has one canonical dotted name, such as `knowledge.read`. Descriptions, host guidance and result continuations such as `nextRead` always use it.

Providers whose function names allow no dots receive an alias instead, built in `core/provider-tool-names.ts`. Where the alias differs from the canonical name, the description is prefixed with `Host tool: <canonical name>.` so the model can connect the two. The alias is part of the retained continuation state, so changing how aliases are formed invalidates recorded continuations like any other changed tool configuration.

Write a description for a reader who has only that text:

- Lead with what the operation is for in the user's terms (bot, persona, lorebook entry, scene, outline) and when to use it or a neighbouring operation instead.
- Then state what comes back and how to continue.
- Keep the limits and caveats a model can act on, and leave out how the host implements them.
- Put the meaning, unit, default and source of each argument in that property's `description`. A size argument always names its unit, because `limit` counts entries in some operations and UTF-16 code units in others.

Natively registered definitions are sent with every request and count toward the input estimate. This matters most for the writer's read tools: at the minimum 8,192-token input limit, longer definitions leave room for fewer recent exchanges before compaction (see [Context limits](../CONTEXT-LIMITS.md#입력-한도와-자동-정리)). Helper tools group related actions into 14 per-domain tools (`AGENT_TOOL_REGISTRY`) with Zod v4 schemas compiled via `z.toJSONSchema()` to keep the provider tool list compact.

Whether the user asked for a save, selection, cancellation or deletion is decided once in the helper contract, not repeated per operation. A description still states facts about the operation itself, such as a deletion that cannot be undone.

The token-budget arguments (`tokenLimit`, `maxTokens`, `textLimit`) and the UTF-16 `limit` keep their existing names. Recorded read receipts and replayed arguments depend on them, so their descriptions name the unit instead.

## Provider continuation state

OpenAI Responses/Chat (including compatible gateways), Anthropic Messages and Gemini continuations keep the adapter's native transcript once and bind the already completed host-result prefix by its count and digest. A later request must match that prefix, the pending call IDs and names, the used IDs and the fixed configuration, which includes the tool list and its aliases (`tests/openai-protocol.test.ts`, `tests/anthropic-protocol.test.ts`, `tests/vertex-protocol.test.ts`).

- A mismatch is rejected, not repaired. A continuation recorded under another continuation format or tool configuration cannot be resumed and has no compatibility fallback, so finish active or resumable Batch runs before switching builds.
- Native thinking signatures, media and steering stay at their positions in the provider transcript.
- The continuation record is host bookkeeping. It never rewrites authored resources, completed outputs or mutation receipts, and it does not reduce the transcript tokens a stateless provider API requires.

## Pagination and results

Page sizes, defaults and budgets are stated in each tool's description and schema. The conventions they share:

- Reference collections return `items` or `results` with `total` and an explicit `nextOffset`, or a batch `nextIndex`. Text reads return `totalChars`, the returned range and `nextOffset`.
- A null `nextOffset` means no later page remains. It does not claim that an omitted earlier range was read.
- A batch read has two continuations that must not be mixed: `nextIndex` points to the ids or refs that were not returned, and each item's `nextOffset` continues that item's text or field directory.
- A failure inside a batch stays local to its entry, including a malformed helper ref. An invalid batch structure, such as a missing or empty array, fails the call. Mistyped scene numbers and text offsets return correctable errors; a corrupt frozen story source is denied, never silently read.
- An excerpt, a metadata listing or a compacted read summary covers only what it shows. None of them establishes that a whole reference was read.

Constraints on the writer's catalog and reads:

- The initial catalog only selects discovery metadata for entries left to read. The complete approved corpus stays reachable through search, browse and known-ID reads; `catalogPage.total` and catalog relations count the undelivered entries. Catalog selection does not alter authored prompt order, JEV selection, retained lore or read permissions, and the request lore record takes its titles from the role's resources, not from the catalog (`requestLore`).
- For a context above the minimum, the main model loop may give `knowledge.read` a larger page than its default, taken from the measured headroom below the compaction threshold and shared by the results in one response. Final request admission and compaction remain authoritative.
- A `knowledge.read` receipt records the tokenizer, the budget and the returned ranges in `readBudget`. Source verification uses those frozen ranges instead of recomputing past cuts with a tokenizer that may have changed. A receipt without `readBudget` is not re-verified and never carries lore into later context.

### Folder navigation

`knowledge.search` with `mode:"browse"` is implemented in `core/knowledge-browse.ts`. Its arguments, version guard and page budget are in the `knowledge.search` definition.

- Browse lists the Run corpus that is already authorized. It adds no live library lookup and re-executes no script.
- Folders are navigation only, not a loading or prompt-order policy; empty folders are omitted.
- The view version binds the role, the scoped metadata, and the effective source hashes, including native rendering.
- Browsing is not proof of a full-text read and never creates retained lore.
- There is no heading index, LLM indexing, new search provider or persistent index. The browse view is built once per role on first browse and belongs to the Run object: a new Run gets its own view, and garbage collection releases old ones without timers, eviction policies or settings. Do not mutate the frozen tool corpus in place.
- Ordinary search and read calls do not build the view.

## Mutations

Helper and MCP share one per-domain Action Registry (`AGENT_TOOL_REGISTRY` / `AGENT_TOOL_SPECS` in `server/helper/agent-tools.ts`, composed from `server/helper/actions/*.ts`) dispatched through `executeAgentTool`; see [Helper tools](HELPER-TOOLS.md#discovering-and-executing-app-operations) and [Editing saved scenes](HELPER-TOOLS.md#editing-saved-scenes). The in-app helper receives the 14 domain tools directly (plus `web_search` for Gemini 4 helpers), while the MCP endpoint exposes 13 non-paid domain tools directly with `assertRegistryIntegrity` and `assertAgentToolSafety` checked at module load ([MCP endpoint](HELPER-TOOLS.md#mcp-endpoint-experimental)).

- Revision and source-hash checks remain explicit arguments where they protect stale-write correctness.
- Idempotency identity is different: the model does not invent `operationId` values. The helper derives mutation identity from the helper task ID and the provider tool-call ID and passes it separately from model arguments. Only adapters for services that use receipts add the identity to their internal commands. There is no second mutation-tool registry to maintain.
- Reusing a completed tool-call ID is rejected by the helper loop. A new call ID is a new operation, not a semantic replay of a prior request: existing-resource saves still rely on revision checks, and identical new-resource creations with different call IDs are not deduplicated.
- For Gemini 4 helper models on AIS or Vertex, `web_search` is one additional provider-facing read-only tool. It delegates to an independent Google Search Grounding-only request via the existing Gemini adapter. This is not an additional mutation registry and does not change the existing action registry.

## Execution boundaries

Provider-native function calls remain the portable default. Responses, Chat, Anthropic and Vertex adapters preserve call identity and continuation data; the host executes the approved operations and returns their results. OpenAI bootstrap history uses the same wire alias as the registered tool, while an unregistered historical name remains unchanged.

Do not equate a read-only purpose with independent execution. Writer reference reads operate synchronously on a frozen snapshot; wrapping them in promises does not parallelize that CPU work. The helper's read group ([Read-only SQL](HELPER-TOOLS.md#read-only-sql)) only lets such reads run while another async read waits, and keeps reads that spend a shared budget or much memory sequential. Submission and app mutations retain their existing execution and receipt boundaries. The writer does not receive `context.read/write/new`; context lifecycle belongs to the host.

Programmatic Tool Calling is not currently enabled. OpenAI's hosted programs require `program`/`program_output` replay and matching `caller` on function results; Anthropic requires its code-execution/container continuation and server-tool handling. These are provider adapter responsibilities, not a reason to introduce a second app tool runtime. If a measured workload justifies PTC, enable it only for well-defined read operations and preserve the portable direct path. Mixed read/write domain tools must never be classified as read-only without per-action checks.

Current references: [OpenAI PTC](https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling), [Anthropic PTC](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling), [Vertex function calling](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/tools/function-calling). Provider-native code execution alone does not establish support for invoking Uimori functions from inside generated code.

## Units and model-facing budgets

Character limits are not mechanically renamed to token limits. HTTP request acceptance uses independent byte constants such as `PROMPT_HTTP_BODY_MAX_BYTES`; `EXECUTION_INPUT_MAX_CHARS` remains an allocation guard. Stored prose, identifiers, regex inputs, source coordinates and isolated-process/stream byte limits retain their existing contracts.

Model-facing serialized results count their JSON metadata as well as prose. Writer and translation read tools use stable local o200k token defaults unless a frozen consuming-model tokenizer is explicitly supplied, whereas helper and MCP paged text reads default to `DEFAULT_TEXT_PAGE_CHARS` (200,000 UTF-16 chars) sized dynamically via `readFit` (`createHelperBatchReadFit` in `server/helper/helper-read-fit.ts`) to fit the model's context budget without hitting `HELPER_READ_TOO_LARGE`; final model request admission uses that model's context budget. These counts are local estimates, not billed provider usage. Existing explicit `limit`/`textLimit` inputs retain their UTF-16 meaning. A zero-progress tiny token page must return a recoverable error instead of a successful unchanged continuation.

Token-bounded projections of story text, translation evidence and preflight input never change saved source text.
