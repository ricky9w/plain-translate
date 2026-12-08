import { describe, expect, it } from "vitest";
import {
  createDefaultSyncPayload,
  isValidHttpUrl,
  normalizeBaseUrl,
  normalizeOrigin,
  validateSyncPayload,
} from "../src/index.js";

describe("shared validation", () => {
  it("normalizes http/https origins and rejects other schemes", () => {
    expect(normalizeOrigin("https://api.openai.com/v1/chat/completions")).toBe("https://api.openai.com");
    expect(normalizeOrigin("http://localhost:11434/v1")).toBe("http://localhost:11434");
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("not-a-url")).toBeNull();
    expect(isValidHttpUrl("https://example.com")).toBe(true);
    expect(isValidHttpUrl("ftp://example.com")).toBe(false);
    expect(normalizeBaseUrl("https://api.openai.com/v1///")).toBe("https://api.openai.com/v1");
  });

  it("validates and clamps sync payloads", () => {
    const base = createDefaultSyncPayload();
    expect(base.promptSources).toHaveLength(1);
    expect(base.promptSources[0]).toMatchObject({
      owner: "ricky9w",
      repo: "plain-translate",
      branch: "main",
      pathPrefix: "prompts",
    });
    expect(base.localGlossary).toBeNull();

    base.providers.push({
      id: "p1",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1/",
      apiKey: "sk-test",
      model: "gpt-4o-mini",
      maxConcurrency: 99,
      maxBatchChars: 100,
    });
    base.promptSources = [
      {
        id: "s1",
        name: "My Prompts",
        owner: "example-user",
        repo: "prompts",
        branch: "main",
        pathPrefix: "/prompts/",
      },
    ];
    base.localGlossary = "Harness\r\ndrawdown => 回撤";

    const validated = validateSyncPayload(base);
    expect(validated).not.toBeNull();
    expect(validated!.providers[0]!.baseUrl).toBe("https://api.openai.com/v1");
    expect(validated!.providers[0]!.maxConcurrency).toBe(10);
    expect(validated!.providers[0]!.maxBatchChars).toBe(300);
    expect(validated!.promptSources[0]!.pathPrefix).toBe("prompts");
    expect(validated!.localGlossary).toBe("Harness\ndrawdown => 回撤");

    // Empty or slash-only pathPrefix is preserved to allow repo-root prompt hosting
    const rootSourcePayload = createDefaultSyncPayload();
    rootSourcePayload.promptSources = [
      { id: "s-root", name: "Root", owner: "example-user", repo: "prompts", branch: "main", pathPrefix: "" },
      { id: "s-slash", name: "Slash", owner: "example-user", repo: "prompts", branch: "main", pathPrefix: " / " },
    ];
    const rootValidated = validateSyncPayload(rootSourcePayload);
    expect(rootValidated!.promptSources[0]!.pathPrefix).toBe("");
    expect(rootValidated!.promptSources[1]!.pathPrefix).toBe("");
  });

  it("rejects malformed payloads", () => {
    expect(validateSyncPayload({ schemaVersion: 2 })).toBeNull();
    expect(
      validateSyncPayload({
        ...createDefaultSyncPayload(),
        providers: [{ id: "bad", name: "Bad", baseUrl: "ftp://x", apiKey: "", model: "m" }],
      }),
    ).toBeNull();
  });
});
