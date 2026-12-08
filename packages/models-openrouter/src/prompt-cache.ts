import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What the model calls of one conversation share for prompt caching.
 *
 * Calls with the same key are routed to the same provider and cache, so a call
 * reads what an earlier call with the same key and the same start of its input
 * wrote, also when that call belonged to another conversation.
 */
export interface ModelPromptCacheScope {
  /**
   * Cache and routing key: 1 to 64 printable ASCII characters. Without one
   * the call keeps the session ID its caller gave.
   */
  readonly key?: string;
  /**
   * The length of the stable start of a user text block, or undefined when the
   * block has none. That start is the same for every conversation that shares
   * the key, so it ends in a cache breakpoint of its own.
   */
  readonly stablePrefixLength?: (text: string) => number | undefined;
  /**
   * Called when a model stream finishes with provider-reported usage, allowing
   * the runtime to preserve provider-specific cache-write breakdowns (such as
   * Anthropic/Bedrock `cacheWrite1h`) before downstream event layers narrow
   * the usage payload.
   */
  readonly onCacheWriteUsage?: (usage: {
    readonly cacheWrite: number;
    readonly cacheWrite1h?: number;
  }) => void;
}

const activeScope = new AsyncLocalStorage<ModelPromptCacheScope | undefined>();

/**
 * Runs `run` with `scope` as the prompt cache scope of every model call it
 * starts. A provider reads the scope when its stream starts.
 */
export function withModelPromptCacheScope<T>(
  scope: ModelPromptCacheScope | undefined,
  run: () => T,
): T {
  return activeScope.run(scope, run);
}

/** The prompt cache scope of the model call being started, if any. */
export function currentModelPromptCacheScope():
  ModelPromptCacheScope | undefined {
  return activeScope.getStore();
}

const BREAKPOINT = { mode: "explicit" } as const;
const INSTRUCTION_ROLES = new Set(["system", "developer"]);
const MESSAGE_ROLES = new Set(["user", "system", "developer"]);
const MARKABLE_BLOCKS = new Set(["input_text", "input_image", "input_file"]);
const TOOL_OUTPUTS = new Set([
  "function_call_output",
  "custom_tool_call_output",
]);
const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMessage(item: JsonRecord): boolean {
  return (
    (item.type === undefined || item.type === "message") &&
    typeof item.role === "string"
  );
}

function breakpointForTtl(ttl?: "12h"): JsonRecord {
  return ttl ? { mode: "explicit", ttl } : BREAKPOINT;
}

function marked(block: JsonRecord, breakpoint: JsonRecord): JsonRecord {
  return { ...block, prompt_cache_breakpoint: breakpoint };
}

/**
 * Content with a breakpoint on its last block. A string becomes one text
 * block. Returns undefined when nothing in it can carry a breakpoint.
 */
function markLastBlock(
  content: unknown,
  breakpoint: JsonRecord,
): JsonRecord[] | undefined {
  if (typeof content === "string")
    return content.length > 0
      ? [marked({ type: "input_text", text: content }, breakpoint)]
      : undefined;
  if (!Array.isArray(content)) return undefined;
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block: unknown = content[index];
    if (!isRecord(block) || typeof block.type !== "string") continue;
    if (!MARKABLE_BLOCKS.has(block.type)) continue;
    if (block.prompt_cache_breakpoint !== undefined)
      return content as JsonRecord[];
    const next = [...(content as JsonRecord[])];
    next[index] = marked(block, breakpoint);
    return next;
  }
  return undefined;
}

/**
 * The content of a user message with its first text block split at the
 * stable prefix the scope names, and a breakpoint after the prefix. Returns
 * undefined when no block starts with a stable prefix.
 */
function splitStablePrefix(
  content: unknown,
  stablePrefixLength: (text: string) => number | undefined,
  breakpoint: JsonRecord,
): JsonRecord[] | undefined {
  if (!Array.isArray(content)) return undefined;
  for (let index = 0; index < content.length; index += 1) {
    const block: unknown = content[index];
    if (
      !isRecord(block) ||
      block.type !== "input_text" ||
      typeof block.text !== "string"
    )
      continue;
    const length = stablePrefixLength(block.text);
    if (
      length === undefined ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      length > block.text.length
    )
      continue;
    const next = [...(content as JsonRecord[])];
    next.splice(
      index,
      1,
      marked({ ...block, text: block.text.slice(0, length) }, breakpoint),
      ...(length < block.text.length
        ? [{ ...block, text: block.text.slice(length) }]
        : []),
    );
    return next;
  }
  return undefined;
}

/**
 * Adds prompt cache breakpoints to an OpenAI Responses request body.
 *
 * - After the leading instructions message: the instructions and the tool
 *   definitions before them are shared by every call of the same agent.
 * - After the stable start of the first user message that has one, when the
 *   scope can find it: it is shared by every conversation with the same key.
 * - At the end of the latest input item that can carry one: each call reads
 *   what the previous call of the conversation wrote.
 *
 * GPT-5.6 and later read cache only at breakpoints, and OpenRouter turns each
 * breakpoint into a provider cache marker. A request writes at most four cache
 * entries; this adds at most three breakpoints.
 */
export function withPromptCacheBreakpoints(
  payload: unknown,
  scope?: Pick<ModelPromptCacheScope, "stablePrefixLength">,
  ttl?: "12h",
): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.input)) return payload;
  const breakpoint = breakpointForTtl(ttl);
  const input: unknown[] = [...(payload.input as unknown[])];

  const first = input[0];
  if (
    isRecord(first) &&
    isMessage(first) &&
    INSTRUCTION_ROLES.has(first.role as string)
  ) {
    const content = markLastBlock(first.content, breakpoint);
    if (content) input[0] = { ...first, content };
  }

  if (scope?.stablePrefixLength) {
    for (let index = 0; index < input.length; index += 1) {
      const item = input[index];
      if (!isRecord(item) || !isMessage(item) || item.role !== "user") continue;
      const content = splitStablePrefix(
        item.content,
        scope.stablePrefixLength,
        breakpoint,
      );
      if (!content) continue;
      input[index] = { ...item, content };
      break;
    }
  }

  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index];
    if (!isRecord(item)) continue;
    if (isMessage(item) && MESSAGE_ROLES.has(item.role as string)) {
      const content = markLastBlock(item.content, breakpoint);
      if (!content) continue;
      input[index] = { ...item, content };
      break;
    }
    if (typeof item.type === "string" && TOOL_OUTPUTS.has(item.type)) {
      const output = markLastBlock(item.output, breakpoint);
      if (!output) continue;
      input[index] = { ...item, output };
      break;
    }
  }

  return { ...payload, input };
}

function countAnthropicCacheBreakpoints(payload: JsonRecord): number {
  let count = 0;
  const countBlocks = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (isRecord(block) && block.cache_control !== undefined) count += 1;
    }
  };
  countBlocks(payload.system);
  countBlocks(payload.tools);
  if (Array.isArray(payload.messages)) {
    for (const message of payload.messages) {
      if (isRecord(message)) countBlocks(message.content);
    }
  }
  return count;
}

/**
 * Adds a prompt cache breakpoint after the stable start of the first user
 * message in an Anthropic Messages request body.
 *
 * Pi's Anthropic adapter already marks the system prompt, last tool, and tail
 * user message (at most 3 breakpoints). Adding the stable-prefix breakpoint
 * stays within Anthropic's limit of 4 cache breakpoints per request.
 */
export function withAnthropicStablePrefixBreakpoint(
  payload: unknown,
  scope?: Pick<ModelPromptCacheScope, "stablePrefixLength">,
  ttl?: "1h",
): unknown {
  if (
    !scope?.stablePrefixLength ||
    !isRecord(payload) ||
    !Array.isArray(payload.messages)
  )
    return payload;
  const existingCount = countAnthropicCacheBreakpoints(payload);
  const cacheControl: JsonRecord = ttl
    ? { type: "ephemeral", ttl }
    : { type: "ephemeral" };
  const messages: unknown[] = [...(payload.messages as unknown[])];

  for (let index = 0; index < messages.length; index += 1) {
    const item = messages[index];
    if (!isRecord(item) || item.role !== "user") continue;
    if (typeof item.content === "string") {
      const length = scope.stablePrefixLength(item.content);
      if (
        length === undefined ||
        !Number.isSafeInteger(length) ||
        length <= 0 ||
        length > item.content.length
      )
        continue;
      if (existingCount >= ANTHROPIC_MAX_CACHE_BREAKPOINTS) return payload;
      messages[index] = {
        ...item,
        content: [
          {
            type: "text",
            text: item.content.slice(0, length),
            cache_control: cacheControl,
          },
          ...(length < item.content.length
            ? [{ type: "text", text: item.content.slice(length) }]
            : []),
        ],
      };
      return { ...payload, messages };
    }
    if (!Array.isArray(item.content)) continue;
    for (
      let blockIndex = 0;
      blockIndex < item.content.length;
      blockIndex += 1
    ) {
      const block: unknown = item.content[blockIndex];
      if (
        !isRecord(block) ||
        block.type !== "text" ||
        typeof block.text !== "string"
      )
        continue;
      const length = scope.stablePrefixLength(block.text);
      if (
        length === undefined ||
        !Number.isSafeInteger(length) ||
        length <= 0 ||
        length > block.text.length
      )
        continue;
      const addsNewBreakpoint =
        length < block.text.length || block.cache_control === undefined;
      if (addsNewBreakpoint && existingCount >= ANTHROPIC_MAX_CACHE_BREAKPOINTS)
        return payload;
      const next = [...(item.content as JsonRecord[])];
      next.splice(
        blockIndex,
        1,
        {
          ...block,
          text: block.text.slice(0, length),
          cache_control: cacheControl,
        },
        ...(length < block.text.length
          ? [{ ...block, text: block.text.slice(length) }]
          : []),
      );
      messages[index] = { ...item, content: next };
      return { ...payload, messages };
    }
  }

  return payload;
}
