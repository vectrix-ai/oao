import { posix } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import type {
  Api,
  Model,
  Provider,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";

import {
  isOpenRouterPdfRoute,
  verifyOpenRouterPdf,
  isApprovedOpenAIModel,
  isApprovedAnthropicModel,
} from "@oao/models-openrouter";

// A Responses-compatible gateway (including a remote preset) need not
// support PDF tool outputs. Check the resolved route as well as Pi's input
// flag, which controls whether it serializes binary tool content at all.
export function acceptsPdf(model: Model<Api>): boolean {
  if (!model.input.includes("image")) return false;
  switch (model.api) {
    case "openai-responses":
      return (
        model.baseUrl === "https://api.openai.com/v1" &&
        isApprovedOpenAIModel(`openai/${model.id}`)
      );
    case "anthropic-messages":
      return (
        model.baseUrl === "https://api.anthropic.com" &&
        isApprovedAnthropicModel(`anthropic/${model.id}`)
      );
    case "azure-openai-responses":
      return (
        isApprovedOpenAIModel(`openai/${model.id}`) &&
        /^https:\/\/[a-z0-9-]+\.openai\.azure\.com(?:\/openai(?:\/v1)?)?\/?$/u.test(
          model.baseUrl,
        )
      );
    case "google-generative-ai":
    case "google-vertex":
      // Earlier Gemini models would create a separate user message.
      return (
        /^gemini-[3-9]\b/u.test(model.id) &&
        (model.api === "google-generative-ai"
          ? model.baseUrl === "https://generativelanguage.googleapis.com/v1beta"
          : model.baseUrl === "https://{location}-aiplatform.googleapis.com")
      );
    default:
      return false;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

interface Pdf {
  readonly data: string;
  readonly filename: string;
}

function readDocuments(context: TranscriptContext): Pdf[] {
  const paths = new Map<string, string>();
  const documents: Pdf[] = [];
  for (const msg of context.messages) {
    if (msg.role === "assistant") {
      for (const block of msg.content)
        if (
          block.type === "toolCall" &&
          block.name === "read" &&
          typeof block.arguments.path === "string"
        )
          paths.set(block.id, block.arguments.path);
    }
    if (msg.role !== "toolResult") continue;
    for (const block of msg.content) {
      if (block.type !== "image" || block.mimeType !== "application/pdf")
        continue;
      // Flue 2.3.1 retains the call on replay but drops extra fields
      // (including filename) when persisting a tool attachment.
      const path = paths.get(msg.toolCallId);
      if (!path || msg.toolName !== "read" || msg.isError)
        throw new Error("PDF attachment has no matching sandbox read");
      documents.push({ data: block.data, filename: posix.basename(path) });
    }
  }
  return documents;
}

/**
 * Flue converts user documents only. Apply the same native formats inside
 * Pi's tool outputs, preserving their IDs and order. The payload is new for
 * each attempt. Never mutate the transcript or queue bytes between calls.
 */
function convertToolPdfs(
  payload: unknown,
  api: Api,
  documents: Pdf[],
  omit = false,
): void {
  const unavailable =
    "PDF not attached: native file input could not be verified for this OpenRouter route. Use sandbox extraction if available.";
  const failure = new Error(
    "Native PDF tool input was lost during serialization",
  );
  if (!record(payload)) throw failure;
  let index = 0;
  function consume(data: unknown): string {
    const pdf = documents[index++];
    if (!pdf || data !== pdf.data) throw failure;
    return pdf.filename;
  }
  if (api === "anthropic-messages") {
    for (const message of list(payload.messages))
      for (const result of list(message.content)) {
        if (result.type !== "tool_result") continue;
        for (const block of list(result.content)) {
          if (
            block.type !== "image" ||
            !record(block.source) ||
            block.source.media_type !== "application/pdf"
          )
            continue;
          const title = consume(block.source.data);
          if (omit) {
            delete block.source;
            block.type = "text";
            block.text = unavailable;
          } else {
            block.title = title;
            block.type = "document";
          }
        }
      }
  } else if (api === "openai-responses" || api === "azure-openai-responses") {
    const prefix = "data:application/pdf;base64,";
    for (const result of list(payload.input)) {
      if (result.type !== "function_call_output") continue;
      for (const block of list(result.output)) {
        if (
          block.type !== "input_image" ||
          typeof block.image_url !== "string" ||
          !block.image_url.startsWith(prefix)
        )
          continue;
        const filename = consume(block.image_url.slice(prefix.length));
        if (omit) {
          block.type = "input_text";
          block.text = unavailable;
        } else {
          block.filename = filename;
          block.type = "input_file";
          block.file_data = block.image_url;
        }
        delete block.image_url;
        delete block.detail;
      }
    }
  } else {
    // Gemini already emits native inlineData inside the function response.
    for (const content of list(payload.contents))
      for (const part of list(content.parts)) {
        if (!record(part.functionResponse)) continue;
        for (const block of list(part.functionResponse.parts))
          if (
            record(block.inlineData) &&
            block.inlineData.mimeType === "application/pdf"
          )
            block.inlineData.displayName = consume(block.inlineData.data);
      }
  }
  if (index !== documents.length) throw failure;
}

// Saved presets default to text-only in Pi. Enable the binary carrier for
// this request alone, keeping ordinary images on their text-only fallback.
function pdfOnlyContext(context: TranscriptContext): TranscriptContext {
  return normalizeContext({
    messages: context.messages.map((message) => {
      if (
        (message.role !== "user" && message.role !== "toolResult") ||
        !Array.isArray(message.content)
      )
        return message;
      return {
        ...message,
        content: message.content.map((block) =>
          block.type === "image" &&
          (message.role === "user" || block.mimeType !== "application/pdf")
            ? {
                type: "text" as const,
                text:
                  message.role === "user"
                    ? "(image omitted: model does not support images)"
                    : "(tool image omitted: model does not support images)",
              }
            : block,
        ),
      };
    }),
  });
}

export function withPdfToolResults(provider: Provider): Provider {
  function prepare<T extends Api>(
    model: Model<T>,
    context: TranscriptContext,
    options?: StreamOptions,
  ) {
    const documents = readDocuments(context);
    if (!documents.length) return { model, context, options };
    const openRouter = isOpenRouterPdfRoute(model);
    if (!openRouter && !acceptsPdf(model))
      throw new Error("Native PDF input unavailable for this model route");
    const pdfOnly = !model.input.includes("image");
    const prepared: StreamOptions = {
      ...options,
      async onPayload(payload, resolved) {
        const next = (await options?.onPayload?.(payload, resolved)) ?? payload;
        // A replayed result may outlive the remote preset version. Check
        // again against the actual request credential before releasing bytes.
        const verified =
          !openRouter ||
          (record(next) &&
            next.model === resolved.id &&
            resolved.id === model.id &&
            resolved.baseUrl === model.baseUrl &&
            (await verifyOpenRouterPdf(resolved, options ?? {})));
        convertToolPdfs(next, model.api, documents, !verified);
        if (openRouter && verified && record(next)) {
          next.plugins = [
            ...list(next.plugins).filter(
              (plugin) => plugin.id !== "file-parser",
            ),
            { id: "file-parser", pdf: { engine: "native" } },
          ];
        }
        return next;
      },
    };
    return {
      model: pdfOnly
        ? { ...model, input: ["text", "image"] as Model<T>["input"] }
        : model,
      context: pdfOnly ? pdfOnlyContext(context) : context,
      options: prepared,
    };
  }
  return {
    ...provider,
    stream(model, context, options) {
      const request = prepare(model, context, options);
      return provider.stream(
        request.model,
        request.context,
        request.options as typeof options,
      );
    },
    streamSimple(model, context, options) {
      const request = prepare(model, context, options);
      return provider.streamSimple(
        request.model,
        request.context,
        request.options,
      );
    },
  };
}
