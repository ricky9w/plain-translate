import type { GlossaryDocument, PromptItem } from "@plain-translate/shared";
import defaultGlossaryRaw from "../../../../../prompts/glossary.md?raw";
import defaultPromptRaw from "../../../../../prompts/default.md?raw";
import { parseGlossaryDocument } from "./glossary.js";
import { parsePromptMarkdown } from "./parser.js";

export const BUILTIN_PROMPT: PromptItem = parsePromptMarkdown(defaultPromptRaw, {
  id: "builtin-bilingual",
  sourceId: null,
  filePath: "prompts/default.md",
  origin: "builtin",
  updatedAt: 0,
});

export const BUILTIN_PROMPTS: ReadonlyArray<PromptItem> = [BUILTIN_PROMPT];

export const BUILTIN_GLOSSARY: GlossaryDocument = parseGlossaryDocument(defaultGlossaryRaw, {
  id: "builtin-glossary",
  sourceId: null,
  filePath: "prompts/glossary.md",
  origin: "builtin",
  updatedAt: 0,
});
