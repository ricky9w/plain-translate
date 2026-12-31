import type {
  PageContextSnapshot,
  PortClientMessage,
  PortServerMessage,
  TabTranslationStatus,
  TranslateBatchItem,
  TranslationStyle,
} from "@plain-translate/shared";
import { matchGlossaryTermsInText } from "../prompts/glossary.js";
import { extractProtectedText } from "./inline-protect.js";
import { collectPageLexicalText, extractPageContext } from "./page-context.js";
import {
  applyTranslationError,
  applyTranslationResult,
  batchDomUpdates,
  cleanupTranslations,
  ensureStyleSheet,
  mountPendingTranslation,
  resetTranslationPending,
  updateAllTranslationStyles,
} from "./renderer.js";
import {
  isBlockOrContainerTag,
  isSkipTag,
  scanTranslatableBlocks,
  type HostLayoutKind,
  type TrackedBlockKind,
} from "./walker.js";

const MAX_DISCONNECT_RETRIES = 1;
const RECONNECT_DELAY_MS = 100;
const MAX_DISPATCH_ITEMS = 12;
const MAX_DISPATCH_CHARS = 2000;
const MUTATION_DEBOUNCE_MS = 350;
const MUTATION_MAX_WAIT_MS = 1200;
const SYNC_RETRY_RESET_THRESHOLD = 30;
const SYNC_RETRY_IMMEDIATE_BATCH = 12;

const BLOCK_ANCESTOR_TAGS = new Set([
  "P",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "BLOCKQUOTE",
  "DT",
  "DD",
  "TD",
  "TH",
  "FIGCAPTION",
  "SUMMARY",
]);

const MUTATION_IGNORED_TAGS = new Set([
  "IMG",
  "BR",
  "HR",
  "LINK",
  "META",
  "SOURCE",
  "TRACK",
  "WBR",
  "VIDEO",
  "AUDIO",
  "PICTURE",
]);

const HAS_LETTER_RE = /[\p{L}]/u;

function isInsidePtTransOrWrap(el: HTMLElement): boolean {
  let curr: HTMLElement | null = el;
  while (curr) {
    if (curr.hasAttribute("data-pt-trans") || curr.hasAttribute("data-pt-wrap")) {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function pruneMutationRoots(roots: Set<HTMLElement>): HTMLElement[] {
  if (roots.size === 0) return [];
  if (roots.size === 1) {
    const only = roots.values().next().value!;
    return only.isConnected ? [only] : [];
  }
  const connected: HTMLElement[] = [];
  for (const el of roots) {
    if (el.isConnected) connected.push(el);
  }
  if (connected.length <= 1) return connected;
  const connectedSet = new Set(connected);
  return connected.filter((el) => {
    let parent = el.parentElement;
    while (parent) {
      if (connectedSet.has(parent)) return false;
      parent = parent.parentElement;
    }
    return true;
  });
}

interface TrackedBlock {
  id: string;
  sourceEl: HTMLElement;
  transEl: HTMLElement | null;
  isSplit: boolean;
  hostLayout: HostLayoutKind;
  unclipAncestors?: HTMLElement[];
  text: string;
  tokens: string[];
  state: "idle" | "queued" | "done" | "error";
  disconnectRetries: number;
  attemptSeq: number;
}

export interface TranslatorPort {
  postMessage(msg: PortClientMessage): void;
  disconnect(): void;
  onMessage: { addListener(fn: (raw: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}

export interface VisibilityObserverLike {
  observe(el: HTMLElement): void;
  unobserve(el: HTMLElement): void;
  disconnect(): void;
}

export interface PageTranslatorDeps {
  doc?: Document;
  getPageUrl?: () => string;
  connectPort: () => TranslatorPort;
  notifyProgress: (status: TabTranslationStatus) => void;
  createVisibilityObserver?: (onVisible: (elements: HTMLElement[]) => void) => VisibilityObserverLike;
  createMutationObserver?: (callback: MutationCallback) => Pick<MutationObserver, "observe" | "disconnect">;
  isContextAlive?: () => boolean;
}

export interface PageTranslator {
  getStatus(error?: string): TabTranslationStatus;
  start(
    style: TranslationStyle,
    targetLang: string,
    glossaryTerms?: string[],
  ): Promise<TabTranslationStatus>;
  stop(): TabTranslationStatus;
  teardown(): void;
  updateStyle(style: TranslationStyle): TabTranslationStatus;
  retryFailed(priorityBlockId?: string): TabTranslationStatus;
}

function defaultVisibilityObserver(onVisible: (elements: HTMLElement[]) => void): VisibilityObserverLike {
  const io = new IntersectionObserver(
    (entries) => {
      const visible: HTMLElement[] = [];
      for (const entry of entries) {
        if (entry.isIntersecting) {
          visible.push(entry.target as HTMLElement);
        }
      }
      if (visible.length > 0) {
        onVisible(visible);
      }
    },
    { rootMargin: "600px 0px" },
  );
  return {
    observe: (el) => io.observe(el),
    unobserve: (el) => io.unobserve(el),
    disconnect: () => io.disconnect(),
  };
}

export function createPageTranslator(deps: PageTranslatorDeps): PageTranslator {
  const doc = deps.doc ?? document;
  const getPageUrl = deps.getPageUrl ?? (() => location.href);
  const createVisibilityObserver = deps.createVisibilityObserver ?? defaultVisibilityObserver;
  const isContextAlive = deps.isContextAlive ?? (() => true);

  let active = false;
  let sessionSeq = 0;
  let currentStyle: TranslationStyle = "muted";
  let currentTargetLang = "zh-CN";
  let nextBlockSeq = 1;
  let nextReqSeq = 1;
  let doneCount = 0;
  let failedCount = 0;

  const blocksById = new Map<string, TrackedBlock>();
  let blocksBySource = new WeakMap<HTMLElement, TrackedBlock>();
  const pendingRequests = new Map<string, Set<string>>();

  // O(1) head-pointer queue for dispatch
  let dispatchBuffer: TrackedBlock[] = [];
  let dispatchHead = 0;
  const queuedInBuffer = new Set<string>();

  const pendingMutationRoots = new Set<HTMLElement>();
  let needsDisconnectPrune = false;
  let mutationFirstQueuedAt = 0;

  let visibilityObserver: VisibilityObserverLike | null = null;
  let mutationObserver: Pick<MutationObserver, "observe" | "disconnect"> | null = null;
  let clickListenerAttached = false;
  let port: TranslatorPort | null = null;
  let dispatchTimer: ReturnType<typeof setTimeout> | null = null;
  let mutationTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionPageContext: PageContextSnapshot = {};
  let sessionMatchedGlossaryTerms: string[] | undefined = undefined;

  function setBlockState(block: TrackedBlock, nextState: TrackedBlock["state"]): void {
    const prev = block.state;
    if (prev === nextState) return;
    if (prev === "done") doneCount--;
    else if (prev === "error") failedCount--;

    if (nextState === "done") {
      doneCount++;
      // Release source text & inline tokens once rendered to keep long-page memory minimal
      block.text = "";
      block.tokens = [];
    } else if (nextState === "error") {
      failedCount++;
    }
    block.state = nextState;
  }

  function removeTrackedBlock(block: TrackedBlock): void {
    blocksBySource.delete(block.sourceEl);
    if (!blocksById.delete(block.id)) return;
    if (block.state === "done") doneCount--;
    else if (block.state === "error") failedCount--;
    queuedInBuffer.delete(block.id);
    if (block.state === "idle") {
      visibilityObserver?.unobserve(block.sourceEl);
    }
    block.unclipAncestors = undefined;
    block.text = "";
    block.tokens = [];
  }

  function pruneDisconnectedBlocks(): boolean {
    let pruned = false;
    for (const block of blocksById.values()) {
      if (!block.sourceEl.isConnected) {
        removeTrackedBlock(block);
        pruned = true;
      }
    }
    return pruned;
  }

  function isTracked(el: HTMLElement): TrackedBlockKind {
    const block = blocksBySource.get(el);
    if (!block) return "none";
    return block.isSplit ? "split" : "block";
  }

  function resolveMutationRoot(node: HTMLElement): HTMLElement | null {
    // Check if inside an already-tracked non-split block or wrapper
    let curr: HTMLElement | null = node;
    while (curr) {
      if (curr.hasAttribute("data-pt-wrap")) return null;
      if (curr.hasAttribute("data-pt-id") && !curr.hasAttribute("data-pt-split")) return null;
      const tracked = blocksBySource.get(curr);
      if (tracked && !tracked.isSplit) return null;
      curr = curr.parentElement;
    }

    if (!isBlockOrContainerTag(node.tagName)) {
      let parent = node.parentElement;
      while (parent) {
        if (BLOCK_ANCESTOR_TAGS.has(parent.tagName)) {
          if (!parent.hasAttribute("data-pt-id") && !blocksBySource.has(parent)) {
            return parent;
          }
          break;
        }
        parent = parent.parentElement;
      }
    }
    return node;
  }

  function getStatus(error?: string): TabTranslationStatus {
    return {
      active,
      total: blocksById.size,
      done: doneCount,
      failed: failedCount,
      ...(error ? { error } : {}),
    };
  }

  function dispatchQueueSize(): number {
    return dispatchBuffer.length - dispatchHead;
  }

  function compactDispatchBuffer(): void {
    if (dispatchHead === 0) return;
    if (dispatchHead >= dispatchBuffer.length) {
      dispatchBuffer.length = 0;
      dispatchHead = 0;
    } else if (dispatchHead >= 64 && dispatchHead * 2 >= dispatchBuffer.length) {
      dispatchBuffer = dispatchBuffer.slice(dispatchHead);
      dispatchHead = 0;
    }
  }

  function scheduleDispatch(delayMs: number): void {
    if (!active || dispatchTimer !== null) return;
    dispatchTimer = setTimeout(flushDispatchBuffer, delayMs);
  }

  function ensurePort(): TranslatorPort {
    if (port) return port;
    const nextPort = deps.connectPort();
    const boundSession = sessionSeq;
    port = nextPort;

    nextPort.onMessage.addListener((raw) => {
      if (port !== nextPort || sessionSeq !== boundSession) return;
      void handlePortMessage(raw as PortServerMessage, boundSession);
    });

    nextPort.onDisconnect.addListener(() => {
      if (port !== nextPort) return;
      port = null;
      if (!active || sessionSeq !== boundSession) return;
      if (!isContextAlive()) {
        teardown();
        return;
      }
      handleUnexpectedDisconnect(boundSession);
    });

    return nextPort;
  }

  function handleUnexpectedDisconnect(boundSession: number): void {
    if (pendingRequests.size === 0) return;

    const allPendingIds: string[] = [];
    for (const idSet of pendingRequests.values()) {
      for (const id of idSet) {
        allPendingIds.push(id);
      }
    }
    pendingRequests.clear();

    const toRetry: TrackedBlock[] = [];
    const exhaustedIds: string[] = [];

    for (const id of allPendingIds) {
      const block = blocksById.get(id);
      if (!block || block.state === "done" || block.state === "error") continue;
      if (!block.sourceEl.isConnected) {
        removeTrackedBlock(block);
        continue;
      }
      if (block.disconnectRetries < MAX_DISCONNECT_RETRIES) {
        block.disconnectRetries += 1;
        if (!queuedInBuffer.has(block.id)) {
          queuedInBuffer.add(block.id);
          toRetry.push(block);
        }
      } else {
        exhaustedIds.push(id);
      }
    }

    if (exhaustedIds.length > 0) {
      void markBatchError(exhaustedIds, "后台连接已断开", boundSession);
    }

    if (toRetry.length > 0) {
      const remaining = dispatchHead > 0 ? dispatchBuffer.slice(dispatchHead) : dispatchBuffer;
      dispatchBuffer = toRetry.concat(remaining);
      dispatchHead = 0;
      scheduleDispatch(RECONNECT_DELAY_MS);
    }
  }

  function dequeueDispatchBatch(): TrackedBlock[] {
    const batch: TrackedBlock[] = [];
    let chars = 0;

    while (dispatchHead < dispatchBuffer.length && batch.length < MAX_DISPATCH_ITEMS) {
      const next = dispatchBuffer[dispatchHead]!;
      // Skip detached or already-completed entries
      if (!next.sourceEl.isConnected || next.state !== "queued") {
        dispatchHead++;
        queuedInBuffer.delete(next.id);
        if (!next.sourceEl.isConnected) {
          removeTrackedBlock(next);
        }
        continue;
      }
      const len = next.text.length;
      if (batch.length > 0 && chars + len > MAX_DISPATCH_CHARS) {
        break;
      }
      dispatchHead++;
      queuedInBuffer.delete(next.id);
      batch.push(next);
      chars += len;
    }

    compactDispatchBuffer();
    return batch;
  }

  function flushDispatchBuffer(): void {
    dispatchTimer = null;
    if (!active || dispatchQueueSize() === 0) return;
    if (!isContextAlive()) {
      teardown();
      return;
    }

    const boundSession = sessionSeq;
    const batch = dequeueDispatchBatch();
    if (batch.length === 0) return;

    const items: TranslateBatchItem[] = batch.map((b) => ({
      id: b.id,
      text: b.text,
    }));
    const itemIds = items.map((i) => i.id);
    const requestId = `req_${nextReqSeq++}`;
    pendingRequests.set(requestId, new Set(itemIds));

    const msg: PortClientMessage = {
      type: "TRANSLATE_BATCH",
      requestId,
      pageTitle: sessionPageContext.title ?? (doc.title || ""),
      pageUrl: getPageUrl(),
      ...(sessionPageContext.description ? { pageDescription: sessionPageContext.description } : {}),
      ...(sessionPageContext.outline && sessionPageContext.outline.length > 0
        ? { pageOutline: sessionPageContext.outline }
        : {}),
      ...(sessionMatchedGlossaryTerms !== undefined
        ? { matchedGlossaryTerms: sessionMatchedGlossaryTerms }
        : {}),
      items,
    };

    let sent = false;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const activePort = ensurePort();
        activePort.postMessage(msg);
        sent = true;
        break;
      } catch (err) {
        lastError = err;
        const deadPort = port;
        port = null;
        try {
          deadPort?.disconnect();
        } catch {
          // Ignore already disconnected port
        }
        if (!isContextAlive()) {
          pendingRequests.delete(requestId);
          teardown();
          return;
        }
      }
    }

    if (!sent) {
      pendingRequests.delete(requestId);
      const message = lastError instanceof Error ? lastError.message : "连接翻译通道失败";
      void markBatchError(itemIds, message, boundSession);
    }

    if (active && dispatchQueueSize() > 0) {
      scheduleDispatch(16);
    }
  }

  function handleVisibleElements(elements: HTMLElement[]): void {
    if (!active) return;
    if (!isContextAlive()) {
      teardown();
      return;
    }

    let enqueuedAny = false;
    let prunedAny = false;

    for (const el of elements) {
      visibilityObserver?.unobserve(el);
      const block = blocksBySource.get(el);
      if (!block || block.state !== "idle") continue;

      if (!el.isConnected) {
        removeTrackedBlock(block);
        prunedAny = true;
        continue;
      }

      const { text, tokens } = extractProtectedText(el);
      if (!text) {
        removeTrackedBlock(block);
        prunedAny = true;
        continue;
      }

      // Lazy mount using pre-read hostLayout & unclipAncestors -> zero forced synchronous style recalculation
      if (!block.transEl) {
        block.transEl = mountPendingTranslation(
          el,
          block.id,
          currentStyle,
          block.hostLayout,
          block.unclipAncestors,
        );
      }

      block.text = text;
      block.tokens = tokens;
      setBlockState(block, "queued");
      if (!queuedInBuffer.has(block.id)) {
        queuedInBuffer.add(block.id);
        dispatchBuffer.push(block);
        enqueuedAny = true;
      }
    }

    if (enqueuedAny) {
      scheduleDispatch(40);
    }
    if (prunedAny && active) {
      deps.notifyProgress(getStatus());
    }
  }

  async function markBatchError(itemIds: string[], errorMsg: string, boundSession: number): Promise<void> {
    if (!active || sessionSeq !== boundSession) return;
    const tasks: Array<() => void> = [];
    for (const id of itemIds) {
      const b = blocksById.get(id);
      if (!b || b.state === "done" || !b.transEl) continue;
      setBlockState(b, "error");
      const transEl = b.transEl;
      const expectedAttempt = b.attemptSeq;
      tasks.push(() => {
        if (
          !active ||
          sessionSeq !== boundSession ||
          b.attemptSeq !== expectedAttempt ||
          b.state !== "error"
        ) {
          return;
        }
        applyTranslationError(transEl, errorMsg);
      });
    }
    if (tasks.length > 0) {
      await batchDomUpdates(tasks, 8, doc);
    }
    if (active && sessionSeq === boundSession) {
      deps.notifyProgress(getStatus());
    }
  }

  function retryFailed(priorityBlockId?: string): TabTranslationStatus {
    if (!active) return getStatus();
    if (!isContextAlive()) {
      teardown();
      return getStatus();
    }

    // 1. Pure-read phase: collect connected failed blocks & ensure source text before any DOM writes
    const errorBlocks: TrackedBlock[] = [];
    let prunedAny = false;
    for (const block of blocksById.values()) {
      if (block.state !== "error") continue;
      if (!block.sourceEl.isConnected) {
        removeTrackedBlock(block);
        prunedAny = true;
        continue;
      }
      if (!block.text) {
        const { text, tokens } = extractProtectedText(block.sourceEl);
        if (!text) {
          removeTrackedBlock(block);
          prunedAny = true;
          continue;
        }
        block.text = text;
        block.tokens = tokens;
      }
      errorBlocks.push(block);
    }

    if (errorBlocks.length === 0) {
      if (prunedAny) {
        deps.notifyProgress(getStatus());
      }
      return getStatus();
    }

    // 2. Wrap-around priority ordering so the clicked paragraph & what follows translate first
    let ordered = errorBlocks;
    if (priorityBlockId) {
      const pivot = errorBlocks.findIndex((b) => b.id === priorityBlockId);
      if (pivot > 0) {
        ordered = errorBlocks.slice(pivot).concat(errorBlocks.slice(0, pivot));
      }
    }

    // 3. When idle (no other requests in flight), drop the Port so next dispatch reconnects and
    //    picks up any updated API key / model / provider settings without requiring a full restart.
    if (pendingRequests.size === 0 && port) {
      const oldPort = port;
      port = null;
      try {
        oldPort.disconnect();
      } catch {
        // Ignore already disconnected port
      }
    }

    // 4. Synchronous JS state transition & enqueue for all failed blocks
    const boundSession = sessionSeq;
    const resetTargets: Array<{ block: TrackedBlock; attempt: number }> = [];
    for (const block of ordered) {
      block.attemptSeq += 1;
      block.disconnectRetries = 0;
      setBlockState(block, "queued");
      if (!queuedInBuffer.has(block.id)) {
        queuedInBuffer.add(block.id);
        dispatchBuffer.push(block);
      }
      resetTargets.push({ block, attempt: block.attemptSeq });
    }

    // 5. Pure-write DOM reset (chunked via batchDomUpdates for large failure sets to protect INP)
    const resetBlockDom = (block: TrackedBlock, expectedAttempt: number): void => {
      if (
        !active ||
        sessionSeq !== boundSession ||
        block.attemptSeq !== expectedAttempt ||
        block.state !== "queued"
      ) {
        return;
      }
      if (!block.sourceEl.isConnected) return;
      if (block.transEl && block.transEl.isConnected) {
        resetTranslationPending(block.transEl);
      } else {
        block.transEl = mountPendingTranslation(
          block.sourceEl,
          block.id,
          currentStyle,
          block.hostLayout,
          block.unclipAncestors,
        );
      }
    };

    if (resetTargets.length <= SYNC_RETRY_RESET_THRESHOLD) {
      for (const { block, attempt } of resetTargets) {
        resetBlockDom(block, attempt);
      }
    } else {
      const immediateCount = Math.min(SYNC_RETRY_IMMEDIATE_BATCH, resetTargets.length);
      for (let i = 0; i < immediateCount; i++) {
        const { block, attempt } = resetTargets[i]!;
        resetBlockDom(block, attempt);
      }
      const deferredTasks = resetTargets
        .slice(immediateCount)
        .map(({ block, attempt }) => () => resetBlockDom(block, attempt));
      if (deferredTasks.length > 0) {
        void batchDomUpdates(deferredTasks, 8, doc);
      }
    }

    deps.notifyProgress(getStatus());
    scheduleDispatch(0);
    return getStatus();
  }

  function onDocClick(event: MouseEvent): void {
    if (!active) return;
    const target = event.target;
    const ElementCtor = doc.defaultView?.Element ?? globalThis.Element;
    if (!ElementCtor || !(target instanceof ElementCtor)) return;
    const retryBtn = target.hasAttribute("data-pt-retry")
      ? target
      : target.closest("[data-pt-retry]");
    if (!retryBtn) return;

    event.preventDefault();
    event.stopPropagation();
    const priorityBlockId =
      retryBtn.closest("[data-pt-trans]")?.getAttribute("data-pt-trans") ?? undefined;
    retryFailed(priorityBlockId);
  }

  async function handlePortMessage(msg: PortServerMessage, boundSession: number): Promise<void> {
    if (!active || sessionSeq !== boundSession) return;

    if (msg.type === "BATCH_RESULT") {
      const pendingSet = pendingRequests.get(msg.requestId);
      const lang = msg.targetLang || currentTargetLang;
      const tasks: Array<() => void> = [];

      if (msg.partial) {
        // Streaming partial delivery: apply delivered translations/errors and keep remaining IDs pending
        for (const [id, translated] of Object.entries(msg.translations)) {
          pendingSet?.delete(id);
          const b = blocksById.get(id);
          if (!b || !b.transEl || b.state === "done") continue;
          if (translated && translated.trim()) {
            const tokens = b.tokens;
            const transEl = b.transEl;
            const expectedAttempt = b.attemptSeq;
            setBlockState(b, "done");
            tasks.push(() => {
              if (
                !active ||
                sessionSeq !== boundSession ||
                b.attemptSeq !== expectedAttempt ||
                b.state !== "done"
              ) {
                return;
              }
              applyTranslationResult(transEl, translated, tokens, lang);
            });
          }
        }
        if (msg.errors) {
          for (const [id, reason] of Object.entries(msg.errors)) {
            pendingSet?.delete(id);
            const b = blocksById.get(id);
            if (!b || !b.transEl || b.state === "done") continue;
            const transEl = b.transEl;
            const expectedAttempt = b.attemptSeq;
            setBlockState(b, "error");
            tasks.push(() => {
              if (
                !active ||
                sessionSeq !== boundSession ||
                b.attemptSeq !== expectedAttempt ||
                b.state !== "error"
              ) {
                return;
              }
              applyTranslationError(transEl, reason);
            });
          }
        }
        if (pendingSet && pendingSet.size === 0) {
          pendingRequests.delete(msg.requestId);
        }
      } else {
        const expectedIds = pendingSet
          ? Array.from(pendingSet)
          : Object.keys(msg.translations);
        pendingRequests.delete(msg.requestId);

        for (const id of expectedIds) {
          const b = blocksById.get(id);
          if (!b || !b.transEl || b.state === "done") continue;
          const translated = msg.translations[id];
          if (translated && translated.trim()) {
            const tokens = b.tokens;
            const transEl = b.transEl;
            const expectedAttempt = b.attemptSeq;
            setBlockState(b, "done");
            tasks.push(() => {
              if (
                !active ||
                sessionSeq !== boundSession ||
                b.attemptSeq !== expectedAttempt ||
                b.state !== "done"
              ) {
                return;
              }
              applyTranslationResult(transEl, translated, tokens, lang);
            });
          } else {
            const transEl = b.transEl;
            const reason = msg.errors?.[id] ?? "模型未返回该段译文";
            const expectedAttempt = b.attemptSeq;
            setBlockState(b, "error");
            tasks.push(() => {
              if (
                !active ||
                sessionSeq !== boundSession ||
                b.attemptSeq !== expectedAttempt ||
                b.state !== "error"
              ) {
                return;
              }
              applyTranslationError(transEl, reason);
            });
          }
        }
      }

      if (tasks.length > 0) {
        await batchDomUpdates(tasks, 8, doc);
      }
      if (active && sessionSeq === boundSession) {
        deps.notifyProgress(getStatus());
      }
      return;
    }

    if (msg.type === "BATCH_ERROR") {
      const pendingSet = pendingRequests.get(msg.requestId);
      pendingRequests.delete(msg.requestId);
      const ids = pendingSet && pendingSet.size > 0 ? Array.from(pendingSet) : msg.itemIds;
      await markBatchError(ids, msg.error, boundSession);
    }
  }

  function scanAndObserve(root: ParentNode): void {
    if (!active || !visibilityObserver) return;
    const scanned = scanTranslatableBlocks(root, { isTracked });
    if (scanned.length === 0) return;

    let addedCount = 0;
    for (const item of scanned) {
      if (blocksBySource.has(item.el)) continue;
      const id = `b${nextBlockSeq++}`;
      const block: TrackedBlock = {
        id,
        sourceEl: item.el,
        transEl: null,
        isSplit: item.isSplit,
        hostLayout: item.hostLayout,
        ...(item.unclipAncestors ? { unclipAncestors: item.unclipAncestors } : {}),
        text: "",
        tokens: [],
        state: "idle",
        disconnectRetries: 0,
        attemptSeq: 0,
      };
      blocksById.set(id, block);
      blocksBySource.set(item.el, block);
      visibilityObserver.observe(item.el);
      addedCount++;
    }

    if (addedCount > 0 && active) {
      deps.notifyProgress(getStatus());
    }
  }

  function flushPendingMutations(): void {
    mutationTimer = null;
    mutationFirstQueuedAt = 0;
    if (!active) return;
    if (!isContextAlive()) {
      teardown();
      return;
    }

    const pruned = needsDisconnectPrune ? pruneDisconnectedBlocks() : false;
    needsDisconnectPrune = false;

    const roots = pruneMutationRoots(pendingMutationRoots);
    pendingMutationRoots.clear();

    for (const root of roots) {
      scanAndObserve(root);
    }

    if (pruned && roots.length === 0 && active) {
      deps.notifyProgress(getStatus());
    }
  }

  function scheduleMutationFlush(): void {
    const now = Date.now();
    if (mutationFirstQueuedAt === 0) {
      mutationFirstQueuedAt = now;
    }
    const elapsed = now - mutationFirstQueuedAt;
    const remainingMaxWait = Math.max(0, MUTATION_MAX_WAIT_MS - elapsed);
    const delay = Math.min(MUTATION_DEBOUNCE_MS, remainingMaxWait);

    if (mutationTimer !== null) {
      clearTimeout(mutationTimer);
    }
    mutationTimer = setTimeout(flushPendingMutations, delay);
  }

  /** Detaches observers, timers, and port without mutating page DOM (safe when extension context is invalidated). */
  function teardown(): void {
    active = false;
    sessionSeq += 1;

    if (dispatchTimer !== null) {
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
    }
    if (mutationTimer !== null) {
      clearTimeout(mutationTimer);
      mutationTimer = null;
    }
    mutationFirstQueuedAt = 0;
    needsDisconnectPrune = false;

    visibilityObserver?.disconnect();
    visibilityObserver = null;
    mutationObserver?.disconnect();
    mutationObserver = null;
    if (clickListenerAttached) {
      doc.removeEventListener("click", onDocClick, true);
      clickListenerAttached = false;
    }

    const oldPort = port;
    port = null;
    try {
      oldPort?.disconnect();
    } catch {
      // Ignore already disconnected port
    }

    dispatchBuffer = [];
    dispatchHead = 0;
    queuedInBuffer.clear();
    pendingMutationRoots.clear();
    pendingRequests.clear();
    blocksById.clear();
    blocksBySource = new WeakMap();
    doneCount = 0;
    failedCount = 0;
    sessionPageContext = {};
    sessionMatchedGlossaryTerms = undefined;
  }

  function stop(): TabTranslationStatus {
    const wasActive = active;
    const shouldCleanup = wasActive || doc.getElementById("pt-trans-style") !== null;

    teardown();

    if (shouldCleanup) {
      cleanupTranslations(doc);
    }
    return getStatus();
  }

  async function start(
    style: TranslationStyle,
    targetLang: string,
    glossaryTerms?: string[],
  ): Promise<TabTranslationStatus> {
    stop();
    active = true;
    currentStyle = style;
    currentTargetLang = targetLang;
    nextBlockSeq = 1;
    sessionPageContext = extractPageContext(doc);

    ensureStyleSheet(doc, style);
    if (!clickListenerAttached) {
      doc.addEventListener("click", onDocClick, true);
      clickListenerAttached = true;
    }

    visibilityObserver = createVisibilityObserver((elements) => {
      handleVisibleElements(elements);
    });

    const MutationObs = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    const makeMutationObserver =
      deps.createMutationObserver ?? (MutationObs ? (cb: MutationCallback) => new MutationObs(cb) : null);
    if (makeMutationObserver && doc.body) {
      mutationObserver = makeMutationObserver((mutations) => {
        if (!active) return;
        if (!isContextAlive()) {
          teardown();
          return;
        }
        let added = false;
        let removed = false;
        const skippedTargets = new Set<Node>();
        const allowedTargets = new Set<Node>();
        const checkedTextTargets = new Set<Node>();

        for (const m of mutations) {
          if (m.target instanceof HTMLElement) {
            if (skippedTargets.has(m.target)) continue;
            if (!allowedTargets.has(m.target)) {
              if (isInsidePtTransOrWrap(m.target)) {
                skippedTargets.add(m.target);
                continue;
              }
              allowedTargets.add(m.target);
            }
          }

          if (m.removedNodes && m.removedNodes.length > 0) {
            removed = true;
          }
          if (!m.addedNodes || m.addedNodes.length === 0) continue;

          for (const node of m.addedNodes) {
            if (node.nodeType === 3) {
              if (
                m.target instanceof HTMLElement &&
                !checkedTextTargets.has(m.target) &&
                !isSkipTag(m.target.tagName) &&
                !MUTATION_IGNORED_TAGS.has(m.target.tagName) &&
                HAS_LETTER_RE.test(node.textContent ?? "")
              ) {
                checkedTextTargets.add(m.target);
                const root = resolveMutationRoot(m.target);
                if (root) {
                  pendingMutationRoots.add(root);
                  added = true;
                }
              }
              continue;
            }
            if (!(node instanceof HTMLElement)) continue;
            if (
              node.hasAttribute("data-pt-trans") ||
              node.hasAttribute("data-pt-wrap") ||
              isSkipTag(node.tagName) ||
              MUTATION_IGNORED_TAGS.has(node.tagName)
            ) {
              continue;
            }
            const root = resolveMutationRoot(node);
            if (root) {
              pendingMutationRoots.add(root);
              added = true;
            }
          }
        }

        if (removed) {
          needsDisconnectPrune = true;
        }
        if (!added && !removed) return;
        scheduleMutationFlush();
      });
      mutationObserver.observe(doc.body, { childList: true, subtree: true });
    }

    if (doc.body) {
      scanAndObserve(doc.body);
    }

    if (glossaryTerms !== undefined) {
      if (glossaryTerms.length === 0) {
        sessionMatchedGlossaryTerms = [];
      } else {
        const lexicalTargets: Array<{ el: HTMLElement }> = [];
        for (const block of blocksById.values()) {
          lexicalTargets.push({ el: block.sourceEl });
        }
        const corpus = collectPageLexicalText(lexicalTargets, sessionPageContext);
        sessionMatchedGlossaryTerms = matchGlossaryTermsInText(corpus, glossaryTerms);
      }
    }

    return getStatus();
  }

  function updateStyle(style: TranslationStyle): TabTranslationStatus {
    currentStyle = style;
    updateAllTranslationStyles(doc, style);
    return getStatus();
  }

  return {
    getStatus,
    start,
    stop,
    teardown,
    updateStyle,
    retryFailed,
  };
}
