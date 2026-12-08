import type { ContentCommand } from "@plain-translate/shared";
import { createPageTranslator, type PageTranslatorDeps, type TranslatorPort } from "./controller.js";

export const RUNTIME_GUARD_KEY = Symbol.for("plain-translate.runtime.initialized");

export interface RuntimeGuardHandle {
  isAlive: () => boolean;
  teardown: () => void;
}

export interface ContentRuntimeLike {
  readonly id?: string;
  connect: (info: { name: string }) => TranslatorPort;
  sendMessage: (msg: unknown) => Promise<unknown>;
  onMessage: {
    addListener: (
      fn: (
        raw: unknown,
        sender: unknown,
        sendResponse: (response: unknown) => void,
      ) => boolean | void,
    ) => void;
  };
}

export interface InitContentScriptOptions {
  win?: Record<symbol, RuntimeGuardHandle | undefined>;
  runtime: ContentRuntimeLike;
  translatorOptions?: Omit<PageTranslatorDeps, "connectPort" | "isContextAlive" | "notifyProgress">;
}

export function initTranslatorContentScript(options: InitContentScriptOptions): {
  initialized: boolean;
  teardown?: () => void;
} {
  const win = options.win ?? (window as unknown as Record<symbol, RuntimeGuardHandle | undefined>);
  const prev = win[RUNTIME_GUARD_KEY];
  if (prev?.isAlive()) {
    return { initialized: false };
  }
  prev?.teardown();

  const runtime = options.runtime;
  const isContextAlive = () => {
    try {
      return Boolean(runtime.id);
    } catch {
      return false;
    }
  };

  const translator = createPageTranslator({
    ...options.translatorOptions,
    connectPort: () => runtime.connect({ name: "pt-translate" }),
    isContextAlive,
    notifyProgress: (status) => {
      if (!isContextAlive()) return;
      Promise.resolve(
        runtime.sendMessage({
          type: "PT_PROGRESS",
          status,
        }),
      ).catch(() => {
        // Popup or SW may be asleep
      });
    },
  });

  const teardown = () => {
    translator.teardown();
    if (win[RUNTIME_GUARD_KEY]?.teardown === teardown) {
      delete win[RUNTIME_GUARD_KEY];
    }
  };

  win[RUNTIME_GUARD_KEY] = {
    isAlive: isContextAlive,
    teardown,
  };

  runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const cmd = raw as ContentCommand | undefined;
    if (!cmd?.type?.startsWith("PT_")) return;

    if (cmd.type === "PT_PING") {
      sendResponse(translator.getStatus());
      return;
    }
    if (cmd.type === "PT_STOP") {
      sendResponse(translator.stop());
      return;
    }
    if (cmd.type === "PT_UPDATE_STYLE") {
      sendResponse(translator.updateStyle(cmd.style));
      return;
    }
    if (cmd.type === "PT_START") {
      void translator
        .start(cmd.style, cmd.targetLang, cmd.glossaryTerms)
        .then((status) => sendResponse(status))
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          sendResponse(translator.getStatus(message));
        });
      return true;
    }
  });

  return { initialized: true, teardown };
}
