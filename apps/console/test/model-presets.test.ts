import { describe, expect, it } from "vitest";
import {
  MODEL_PRESET_KEY_PATTERN,
  describeLimits,
  limitsFormFromValues,
  limitsFromForm,
  suggestPresetKey,
} from "../src/model-presets";

describe("suggestPresetKey", () => {
  it("derives a valid versioned key from a catalog model name", () => {
    const key = suggestPresetKey("Claude Sonnet 4.6", []);
    expect(key).toBe("claude-sonnet-4-6-v1");
    expect(MODEL_PRESET_KEY_PATTERN.test(key)).toBe(true);
  });

  it("walks forward past keys this project already published", () => {
    expect(suggestPresetKey("GPT-5.1", ["gpt-5-1-v1", "gpt-5-1-v2"])).toBe(
      "gpt-5-1-v3",
    );
  });

  it("keeps the key valid when the model name starts with a digit", () => {
    const key = suggestPresetKey("4o mini", []);
    expect(key).toBe("model-4o-mini-v1");
    expect(MODEL_PRESET_KEY_PATTERN.test(key)).toBe(true);
  });
});

describe("preset limits form", () => {
  it("parses, validates, and describes prompt cache prefix limits and cache lifetimes", () => {
    expect(
      limitsFromForm(
        limitsFormFromValues({
          contextWindow: 250_000,
          maxOutputTokens: 128_000,
          maxPromptCachePrefixChars: 800_000,
          promptCacheTtl: "1h",
        }),
      ),
    ).toEqual({
      limits: {
        contextWindow: 250_000,
        maxOutputTokens: 128_000,
        maxPromptCachePrefixChars: 800_000,
        promptCacheTtl: "1h",
      },
      errors: [],
    });
    expect(
      limitsFromForm({
        contextWindow: "",
        maxOutputTokens: "",
        maxPromptCachePrefixChars: "0",
        promptCacheTtl: "",
      }).errors,
    ).toEqual([
      "The prompt cache prefix limit must be a whole number from 1 to 2,000,000 characters.",
    ]);
    expect(
      limitsFromForm({
        contextWindow: "",
        maxOutputTokens: "",
        maxPromptCachePrefixChars: "2000001",
        promptCacheTtl: "",
      }).errors,
    ).toEqual([
      "The prompt cache prefix limit must be a whole number from 1 to 2,000,000 characters.",
    ]);
    expect(
      describeLimits({
        contextWindow: null,
        maxOutputTokens: null,
        maxPromptCachePrefixChars: null,
      }),
    ).toBe(
      "model's context window · model's output limit · 400,000 char cached prefix (default)",
    );
    expect(
      describeLimits({
        contextWindow: 250_000,
        maxOutputTokens: 128_000,
        maxPromptCachePrefixChars: 800_000,
      }),
    ).toBe(
      "250,000 token context window · 128,000 token output limit · 800,000 char cached prefix",
    );
    expect(
      describeLimits({
        contextWindow: null,
        maxOutputTokens: null,
        maxPromptCachePrefixChars: null,
        promptCacheTtl: "1h",
      }),
    ).toBe(
      "model's context window · model's output limit · 400,000 char cached prefix (default) · 1 hour cache",
    );
    expect(
      describeLimits({
        contextWindow: null,
        maxOutputTokens: null,
        maxPromptCachePrefixChars: null,
        promptCacheTtl: "12h",
      }),
    ).toBe(
      "model's context window · model's output limit · 400,000 char cached prefix (default) · 12 hour cache",
    );
    expect(
      describeLimits({
        contextWindow: null,
        maxOutputTokens: null,
        maxPromptCachePrefixChars: null,
        promptCacheTtl: "24h",
      }),
    ).toBe(
      "model's context window · model's output limit · 400,000 char cached prefix (default) · 24 hour cache",
    );
  });
});
