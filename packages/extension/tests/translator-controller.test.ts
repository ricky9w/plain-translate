import type { PortClientMessage, PortServerMessage, TabTranslationStatus } from "@plain-translate/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPageTranslator, type TranslatorPort } from "../src/core/dom/controller.js";

class MockPort implements TranslatorPort {
  disconnected = false;
  sent: PortClientMessage[] = [];
  private messageListeners: Array<(raw: unknown) => void> = [];
  private disconnectListeners: Array<() => void> = [];

  constructor(private readonly options?: { throwOnPost?: boolean }) {}

  postMessage(msg: PortClientMessage): void {
    if (this.disconnected || this.options?.throwOnPost) {
      throw new Error("Attempting to use a disconnected port object");
    }
    this.sent.push(msg);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  simulateRemoteDisconnect(): void {
    this.disconnected = true;
    for (const fn of this.disconnectListeners) fn();
  }

  emitServerMessage(msg: PortServerMessage): void {
    for (const fn of this.messageListeners) fn(msg);
  }

  onMessage = {
    addListener: (fn: (raw: unknown) => void) => {
      this.messageListeners.push(fn);
    },
  };

  onDisconnect = {
    addListener: (fn: () => void) => {
      this.disconnectListeners.push(fn);
    },
  };
}

const activeTranslators: Array<ReturnType<typeof createPageTranslator>> = [];

function createHarness(
  portFactory?: (index: number) => MockPort,
  options?: { isContextAlive?: () => boolean },
) {
  const ports: MockPort[] = [];
  const observed = new Set<HTMLElement>();
  const progressEvents: TabTranslationStatus[] = [];
  let onVisibleCb: ((elements: HTMLElement[]) => void) | null = null;
  let onMutationCb: MutationCallback | null = null;

  const translator = createPageTranslator({
    doc: document,
    getPageUrl: () => "https://example.com/article",
    isContextAlive: options?.isContextAlive,
    connectPort: () => {
      const p = portFactory ? portFactory(ports.length) : new MockPort();
      ports.push(p);
      return p;
    },
    notifyProgress: (status) => {
      progressEvents.push(status);
    },
    createVisibilityObserver: (cb) => {
      onVisibleCb = cb;
      return {
        observe: (el) => observed.add(el),
        unobserve: (el) => observed.delete(el),
        disconnect: () => {
          observed.clear();
          onVisibleCb = null;
        },
      };
    },
    createMutationObserver: (cb) => {
      onMutationCb = cb;
      return {
        observe: () => {},
        disconnect: () => {
          onMutationCb = null;
        },
      };
    },
  });
  activeTranslators.push(translator);

  return {
    translator,
    ports,
    observed,
    progressEvents,
    async start(style: "muted" | "border" | "dashed", targetLang: string) {
      const p = translator.start(style, targetLang);
      await vi.advanceTimersByTimeAsync(32);
      return await p;
    },
    reveal(elements: HTMLElement[]) {
      onVisibleCb?.(elements);
    },
    emitMutation(target: Node, addedNodes: Node[]) {
      onMutationCb?.(
        [{ target, addedNodes } as unknown as MutationRecord],
        {} as MutationObserver,
      );
    },
  };
}

describe("PageTranslator controller (H2 & H3)", () => {
  afterEach(() => {
    while (activeTranslators.length > 0) {
      activeTranslators.pop()!.stop();
    }
    vi.useRealTimers();
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  });

  it("H3: re-translates the same page cleanly after stop (恢复原文)", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">First paragraph of the article.</p>
        <p id="p2">Second paragraph of the article.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const h = createHarness();

    // First translation pass: blocks are observed lazily with zero premature DOM mounts off-screen
    const s1 = await h.start("muted", "zh-CN");
    expect(s1.active).toBe(true);
    expect(s1.total).toBe(2);
    expect(h.observed.size).toBe(2);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(0);

    // Reveal first paragraph -> lazily mounts placeholder for p1 only
    h.reveal([p1]);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(1);

    // Stop ("恢复原文")
    const stopped = h.translator.stop();
    expect(stopped.active).toBe(false);
    expect(stopped.total).toBe(0);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(0);

    // Second translation pass on the exact same DOM elements
    const s2 = await h.start("border", "zh-CN");
    expect(s2.active).toBe(true);
    expect(s2.total).toBe(2);
    expect(h.observed.size).toBe(2);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(0);

    // Reveal both paragraphs -> lazily mounts placeholders and completes translation
    h.reveal([p1, p2]);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(2);
    await vi.advanceTimersByTimeAsync(60);

    expect(h.ports).toHaveLength(1);
    const req = h.ports[0]!.sent[0]!;
    expect(req.items).toHaveLength(2);

    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req.requestId,
      translations: {
        [req.items[0]!.id]: "文章第一段。",
        [req.items[1]!.id]: "文章第二段。",
      },
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(h.translator.getStatus()).toMatchObject({ active: true, total: 2, done: 2, failed: 0 });
    expect(p1.querySelector("[data-pt-trans]")?.textContent).toBe("文章第一段。");
    expect(p2.querySelector("[data-pt-trans]")?.textContent).toBe("文章第二段。");
  });

  it("H2 (idle suspension): lazily reconnects when scrolling to new paragraphs after port disconnects", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">Top paragraph seen immediately.</p>
        <p id="p2">Lower paragraph scrolled into view after SW suspended.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");

    // Translate first paragraph
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);
    expect(h.ports).toHaveLength(1);
    const req1 = h.ports[0]!.sent[0]!;
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req1.requestId,
      translations: { [req1.items[0]!.id]: "顶部段落。" },
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.translator.getStatus()).toMatchObject({ total: 2, done: 1, failed: 0 });

    // Simulate MV3 Service Worker terminating after 30s idle
    h.ports[0]!.simulateRemoteDisconnect();

    // User scrolls down to p2 -> must reconnect a new port and succeed
    h.reveal([p2]);
    await vi.advanceTimersByTimeAsync(60);

    expect(h.ports).toHaveLength(2);
    const req2 = h.ports[1]!.sent[0]!;
    expect(req2.items).toHaveLength(1);
    h.ports[1]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req2.requestId,
      translations: { [req2.items[0]!.id]: "下方段落。" },
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(h.translator.getStatus()).toMatchObject({ total: 2, done: 2, failed: 0 });
    expect(p2.querySelector("[data-pt-trans]")?.textContent).toBe("下方段落。");
  });

  it("H2 (mid-flight disconnect): resends in-flight batch once on a fresh port and avoids infinite retry loops", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">Paragraph sent right before service worker suspension.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);

    expect(h.ports).toHaveLength(1);
    expect(h.ports[0]!.sent).toHaveLength(1);

    // First port drops while request is still in flight
    h.ports[0]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(150);

    // Automatically reconnected and resent once on port #2
    expect(h.ports).toHaveLength(2);
    expect(h.ports[1]!.sent).toHaveLength(1);

    // If port #2 succeeds, paragraph completes cleanly
    const retryReq = h.ports[1]!.sent[0]!;
    h.ports[1]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: retryReq.requestId,
      translations: { [retryReq.items[0]!.id]: "重连后翻译成功。" },
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.translator.getStatus()).toMatchObject({ total: 1, done: 1, failed: 0 });
    expect(p1.querySelector("[data-pt-trans]")?.textContent).toBe("重连后翻译成功。");
  });

  it("H2 (retry bound): marks batch failed if the retried port also disconnects immediately", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<p id="p1">Repeatedly failing background connection.</p>`;
    const p1 = document.getElementById("p1")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);

    // Drop port #1 -> triggers 1 automatic retry on port #2
    h.ports[0]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(150);
    expect(h.ports).toHaveLength(2);

    // Drop port #2 too -> must NOT open port #3, marks block failed cleanly
    h.ports[1]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(500);

    expect(h.ports).toHaveLength(2);
    expect(h.translator.getStatus()).toMatchObject({ total: 1, done: 0, failed: 1 });
    expect(p1.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("error");
  });

  it("H2 (stale port postMessage throw): reconnects once when postMessage throws synchronously", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<p id="p1">Paragraph hitting a stale port.</p>`;
    const p1 = document.getElementById("p1")!;
    const h = createHarness((idx) => new MockPort({ throwOnPost: idx === 0 }));

    await h.start("muted", "zh-CN");
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);

    expect(h.ports).toHaveLength(2);
    const req = h.ports[1]!.sent[0]!;
    h.ports[1]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req.requestId,
      translations: { [req.items[0]!.id]: "同步异常重连成功。" },
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.translator.getStatus()).toMatchObject({ total: 1, done: 1, failed: 0 });
  });

  it("uses targetLang carried on BATCH_RESULT so mid-session language changes stamp accurate lang attributes", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">First paragraph translated in Chinese.</p>
        <p id="p2">Second paragraph translated after switching to Japanese.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);
    const req1 = h.ports[0]!.sent[0]!;
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req1.requestId,
      translations: { [req1.items[0]!.id]: "第一段中文译文。" },
      targetLang: "zh-CN",
    });

    h.reveal([p2]);
    await vi.advanceTimersByTimeAsync(60);
    const req2 = h.ports[0]!.sent[1]!;
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req2.requestId,
      translations: { [req2.items[0]!.id]: "二番目の段落の日本語訳。" },
      targetLang: "ja",
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(p1.querySelector("[data-pt-trans]")?.getAttribute("lang")).toBe("zh-CN");
    expect(p2.querySelector("[data-pt-trans]")?.getAttribute("lang")).toBe("ja");
  });

  it("#5: surfaces per-item error reasons on partial BATCH_RESULT while keeping fallback for omitted items", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">First cached or succeeded paragraph.</p>
        <p id="p2">Second paragraph hitting rate limit.</p>
        <p id="p3">Third paragraph omitted by model.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const p3 = document.getElementById("p3")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1, p2, p3]);
    await vi.advanceTimersByTimeAsync(60);

    const req = h.ports[0]!.sent[0]!;
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req.requestId,
      translations: { [req.items[0]!.id]: "第一段成功。" },
      errors: { [req.items[1]!.id]: "HTTP 429: Too Many Requests" },
      targetLang: "zh-CN",
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(p1.querySelector("[data-pt-trans]")?.textContent).toBe("第一段成功。");
    expect(p2.querySelector("[data-pt-error-text]")?.textContent).toBe("翻译失败：HTTP 429 · Too Many Requests");
    expect(p2.querySelector("[data-pt-error-text]")?.getAttribute("title")).toBe("HTTP 429: Too Many Requests");
    expect(p2.querySelector("button[data-pt-retry]")?.textContent).toBe("重试");
    expect(p3.querySelector("[data-pt-error-text]")?.textContent).toBe("翻译失败：模型未返回该段译文");
    expect(p3.querySelector("button[data-pt-retry]")?.textContent).toBe("重试");
  });

  it("#3: ignores inline <code> rendered inside translations and scans only newly added subtrees", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <main id="root">
        <p id="p1">Run <code>bun test</code> right now.</p>
      </main>
    `;
    const p1 = document.getElementById("p1")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);

    const req = h.ports[0]!.sent[0]!;
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req.requestId,
      translations: { [req.items[0]!.id]: "立即运行 {{c0}}。" },
      targetLang: "zh-CN",
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(p1.querySelector("code.pt-trans-code")?.textContent).toBe("bun test");

    // Spy on document.body.querySelectorAll after initial start:
    // rendering <code> inside [data-pt-trans] must be ignored and must not rescan document.body
    const bodyQsaSpy = vi.spyOn(document.body, "querySelectorAll");
    const transEl = p1.querySelector("[data-pt-trans]")!;
    const renderedCode = p1.querySelector("code.pt-trans-code")!;
    h.emitMutation(transEl, [renderedCode]);
    await vi.advanceTimersByTimeAsync(500);
    expect(bodyQsaSpy).not.toHaveBeenCalled();

    // Add a new paragraph dynamically: should scan the new node only, not document.body
    const root = document.getElementById("root")!;
    const p2 = document.createElement("p");
    p2.id = "p2";
    p2.textContent = "Dynamically appended paragraph.";
    root.appendChild(p2);
    h.emitMutation(root, [p2]);

    await vi.advanceTimersByTimeAsync(450);
    expect(bodyQsaSpy).not.toHaveBeenCalled();
    expect(h.observed.has(p2)).toBe(true);
    expect(p2.querySelector("[data-pt-trans]")).toBeNull();
    expect(h.translator.getStatus().total).toBe(2);

    // Revealing p2 mounts its placeholder lazily
    h.reveal([p2]);
    expect(p2.querySelector("[data-pt-trans]")).not.toBeNull();
    bodyQsaSpy.mockRestore();
  });

  it("#6: tears down old instance silently without wiping DOM when extension context is invalidated", async () => {
    vi.useFakeTimers();
    let alive = true;
    document.body.innerHTML = `
      <article id="art">
        <p id="p1">Already translated paragraph.</p>
        <p id="p2">Unrevealed paragraph below fold.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const h = createHarness(undefined, { isContextAlive: () => alive });

    await h.start("muted", "zh-CN");
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);
    const req1 = h.ports[0]!.sent[0]!;
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req1.requestId,
      translations: { [req1.items[0]!.id]: "已译段落。" },
      targetLang: "zh-CN",
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(p1.querySelector("[data-pt-trans]")?.textContent).toBe("已译段落。");

    // Simulate extension reload/update: context becomes invalid and port disconnects
    alive = false;
    h.ports[0]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(200);

    // Existing translation in DOM must NOT be wiped by teardown
    expect(p1.querySelector("[data-pt-trans]")?.textContent).toBe("已译段落。");
    expect(h.translator.getStatus().active).toBe(false);

    // New DOM additions and scroll reveals must be ignored cleanly (no stray data-pt-id or error text)
    const art = document.getElementById("art")!;
    const p3 = document.createElement("p");
    p3.textContent = "Dynamic paragraph added after extension reload.";
    art.appendChild(p3);
    h.emitMutation(art, [p3]);
    h.reveal([p2]);
    await vi.advanceTimersByTimeAsync(500);

    expect(h.ports).toHaveLength(1);
    expect(p3.hasAttribute("data-pt-id")).toBe(false);
    expect(p3.querySelector("[data-pt-trans]")).toBeNull();
    expect(p2.hasAttribute("data-pt-id")).toBe(false);
    expect(p2.querySelector("[data-pt-trans]")).toBeNull();
  });

  it("applies streaming partial BATCH_RESULT immediately and retries only undelivered items on disconnect", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">Cached first paragraph.</p>
        <p id="p2">Uncached second paragraph still running.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1, p2]);
    await vi.advanceTimersByTimeAsync(60);

    const req = h.ports[0]!.sent[0]!;
    expect(req.items).toHaveLength(2);
    const id1 = req.items[0]!.id;
    const id2 = req.items[1]!.id;

    // Stream p1 immediately as partial result
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req.requestId,
      translations: { [id1]: "缓存命中的第一段。" },
      targetLang: "zh-CN",
      partial: true,
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(p1.querySelector("[data-pt-trans]")?.textContent).toBe("缓存命中的第一段。");
    expect(p2.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("pending");
    expect(h.translator.getStatus()).toMatchObject({ total: 2, done: 1, failed: 0 });

    // Port disconnects mid-flight -> only p2 should be retried on port #2
    h.ports[0]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(150);

    expect(h.ports).toHaveLength(2);
    const retryReq = h.ports[1]!.sent[0]!;
    expect(retryReq.items.map((i) => i.id)).toEqual([id2]);

    h.ports[1]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: retryReq.requestId,
      translations: { [id2]: "重连后完成的第二段。" },
      targetLang: "zh-CN",
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.translator.getStatus()).toMatchObject({ total: 2, done: 2, failed: 0 });
    expect(p2.querySelector("[data-pt-trans]")?.textContent).toBe("重连后完成的第二段。");
  });

  it("prunes disconnected SPA blocks on DOM removal and updates style in O(1) via :root attribute", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <main id="feed">
        <p id="p1">First feed item.</p>
        <p id="p2">Second feed item.</p>
      </main>
    `;
    const feed = document.getElementById("feed")!;
    const p1 = document.getElementById("p1")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    expect(document.documentElement.getAttribute("data-pt-style")).toBe("muted");

    h.translator.updateStyle("dashed");
    expect(document.documentElement.getAttribute("data-pt-style")).toBe("dashed");

    // Simulate virtualized SPA removing p1 from the DOM
    p1.remove();
    // Emit a removal mutation record
    const mockEmit = h.emitMutation;
    mockEmit(feed, []); // no-op without removedNodes
    // Trigger via direct removal MutationRecord
    const h2 = createHarness();
    h.translator.stop();
    document.body.innerHTML = `
      <main id="feed2">
        <p id="a1">Feed item alpha.</p>
        <p id="a2">Feed item beta.</p>
      </main>
    `;
    const feed2 = document.getElementById("feed2")!;
    const a1 = document.getElementById("a1")!;
    let onMut: MutationCallback | null = null;
    const translator = createPageTranslator({
      doc: document,
      getPageUrl: () => "https://example.com/feed",
      connectPort: () => new MockPort(),
      notifyProgress: () => {},
      createVisibilityObserver: () => ({ observe: () => {}, unobserve: () => {}, disconnect: () => {} }),
      createMutationObserver: (cb) => {
        onMut = cb;
        return { observe: () => {}, disconnect: () => { onMut = null; } };
      },
    });
    activeTranslators.push(translator);
    await translator.start("border", "zh-CN");
    expect(translator.getStatus().total).toBe(2);

    a1.remove();
    onMut!([{ target: feed2, addedNodes: [], removedNodes: [a1] } as unknown as MutationRecord], {} as MutationObserver);
    await vi.advanceTimersByTimeAsync(400);
    expect(translator.getStatus().total).toBe(1);
    h2.translator.stop();
  });

  it("flushes MutationObserver scans within maxWait even under continuous background DOM ticks", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<main id="root"><p id="p1">Initial paragraph.</p></main>`;
    const root = document.getElementById("root")!;
    const h = createHarness();
    await h.start("muted", "zh-CN");

    const p2 = document.createElement("p");
    p2.textContent = "Newly loaded feed item.";
    root.appendChild(p2);
    h.emitMutation(root, [p2]);

    // Simulate continuous ticks every 200ms (shorter than 350ms debounce) for 1400ms
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(200);
      const tick = document.createElement("div");
      tick.textContent = `Tick ${i}`;
      root.appendChild(tick);
      h.emitMutation(root, [tick]);
    }

    // Must not have starved: p2 must already be discovered within maxWait (1200ms)
    expect(h.observed.has(p2)).toBe(true);
    expect(h.translator.getStatus().total).toBeGreaterThanOrEqual(2);
  });

  it("splits oversized dispatch buffers by character budget so huge paragraphs do not head-of-line block", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">${"Long paragraph alpha. ".repeat(70)}</p>
        <p id="p2">${"Long paragraph beta. ".repeat(70)}</p>
        <p id="p3">${"Long paragraph gamma. ".repeat(70)}</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const p3 = document.getElementById("p3")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1, p2, p3]);
    await vi.advanceTimersByTimeAsync(120);

    // Each paragraph is ~1400 chars -> 2000-char dispatch budget splits into 3 separate requests
    expect(h.ports[0]!.sent).toHaveLength(3);
    expect(h.ports[0]!.sent.map((r) => r.items.length)).toEqual([1, 1, 1]);
  });

  it("stop() cleans up cloned translated nodes (e.g. carousels) and re-attached SPA nodes with zero residue", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <main id="stage">
        <p id="slide">Carousel slide text.</p>
        <p id="cached">SPA cached route paragraph.</p>
      </main>
    `;
    const stage = document.getElementById("stage")!;
    const slide = document.getElementById("slide")!;
    const cached = document.getElementById("cached")!;
    let onMut: MutationCallback | null = null;
    const ports: MockPort[] = [];
    let onVisible: ((els: HTMLElement[]) => void) | null = null;

    const translator = createPageTranslator({
      doc: document,
      getPageUrl: () => "https://example.com/spa",
      connectPort: () => {
        const p = new MockPort();
        ports.push(p);
        return p;
      },
      notifyProgress: () => {},
      createVisibilityObserver: (cb) => {
        onVisible = cb;
        return { observe: () => {}, unobserve: () => {}, disconnect: () => { onVisible = null; } };
      },
      createMutationObserver: (cb) => {
        onMut = cb;
        return { observe: () => {}, disconnect: () => { onMut = null; } };
      },
    });
    activeTranslators.push(translator);

    await translator.start("muted", "zh-CN");
    onVisible!([slide, cached]);
    await vi.advanceTimersByTimeAsync(60);

    const req = ports[0]!.sent[0]!;
    ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req.requestId,
      translations: {
        [req.items[0]!.id]: "轮播文本。",
        [req.items[1]!.id]: "缓存路由段落。",
      },
    });
    await vi.advanceTimersByTimeAsync(20);

    // Scenario A: page clones a translated node (e.g. infinite carousel)
    const clonedSlide = slide.cloneNode(true) as HTMLElement;
    clonedSlide.id = "slide-clone";
    stage.appendChild(clonedSlide);

    // Scenario B: SPA detaches a translated node > 350ms (gets pruned), then re-attaches it
    cached.remove();
    onMut!([{ target: stage, addedNodes: [], removedNodes: [cached] } as unknown as MutationRecord], {} as MutationObserver);
    await vi.advanceTimersByTimeAsync(400);
    stage.appendChild(cached);

    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(3);

    // stop() must wipe ALL translation nodes and attributes across the document
    translator.stop();
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(0);
    expect(document.querySelectorAll("[data-pt-id]").length).toBe(0);
    expect(document.getElementById("pt-trans-style")).toBeNull();
  });

  it("re-discovers blocks cleared before reveal when real content is later inserted via Text node or Element", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <main id="root">
        <p id="sk1">Loading placeholder one...</p>
        <p id="sk2">Loading placeholder two...</p>
      </main>
    `;
    const sk1 = document.getElementById("sk1")!;
    const sk2 = document.getElementById("sk2")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    expect(h.translator.getStatus().total).toBe(2);

    // Skeletons clear their text before entering viewport
    sk1.textContent = "";
    sk2.textContent = "";
    h.reveal([sk1, sk2]);
    expect(h.translator.getStatus().total).toBe(0);

    // Real content arrives later: sk1 via plain Text node, sk2 via child Element
    sk1.textContent = "Real loaded paragraph via text node.";
    h.emitMutation(sk1, [sk1.firstChild!]);

    const span = document.createElement("span");
    span.textContent = "Real loaded paragraph via element.";
    sk2.appendChild(span);
    h.emitMutation(sk2, [span]);

    await vi.advanceTimersByTimeAsync(400);

    expect(h.translator.getStatus().total).toBe(2);
    expect(h.observed.has(sk1)).toBe(true);
    expect(h.observed.has(sk2)).toBe(true);

    // Revealing them again mounts placeholders and dispatches the fresh text
    h.reveal([sk1, sk2]);
    await vi.advanceTimersByTimeAsync(60);
    expect(h.ports).toHaveLength(1);
    expect(h.ports[0]!.sent[0]!.items.map((i) => i.text)).toEqual([
      "Real loaded paragraph via text node.",
      "Real loaded paragraph via element.",
    ]);
  });

  it("retries all failed paragraphs on clicking inline retry button, prioritizing the clicked block and intercepting link clicks", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">First failed paragraph.</p>
        <p id="p2">Second succeeded paragraph.</p>
        <a id="link" href="#target"><p id="p3">Third failed paragraph inside a link.</p></a>
        <p id="p4">Fourth failed paragraph after clicked block.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const p3 = document.getElementById("p3")!;
    const p4 = document.getElementById("p4")!;
    const link = document.getElementById("link")!;
    let linkClicked = false;
    link.addEventListener("click", () => {
      linkClicked = true;
    });

    const h = createHarness();
    await h.start("muted", "zh-CN");
    h.reveal([p1, p2, p3, p4]);
    await vi.advanceTimersByTimeAsync(60);

    const req1 = h.ports[0]!.sent[0]!;
    h.ports[0]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: req1.requestId,
      translations: { [req1.items[1]!.id]: "第二段成功。" },
      errors: {
        [req1.items[0]!.id]: "HTTP 429: Rate limit reached",
        [req1.items[2]!.id]: "HTTP 429: Rate limit reached",
        [req1.items[3]!.id]: "HTTP 429: Rate limit reached",
      },
      targetLang: "zh-CN",
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.translator.getStatus()).toMatchObject({ total: 4, done: 1, failed: 3 });

    // Click retry button on p3 (inside <a>): must prevent link navigation, reconnect idle Port,
    // reset all 3 failed blocks immediately to pending, and enqueue in wrap-around order [p3, p4, p1].
    const retryBtn = p3.querySelector("button[data-pt-retry]") as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    retryBtn.dispatchEvent(clickEvent);

    expect(clickEvent.defaultPrevented).toBe(true);
    expect(linkClicked).toBe(false);
    expect(h.translator.getStatus()).toMatchObject({ total: 4, done: 1, failed: 0 });
    expect(p1.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("pending");
    expect(p3.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("pending");
    expect(p4.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("pending");

    await vi.advanceTimersByTimeAsync(20);
    // Idle port was dropped & recreated on retry so updated config snapshots take effect
    expect(h.ports).toHaveLength(2);
    expect(h.ports[0]!.disconnected).toBe(true);
    const retryReq = h.ports[1]!.sent[0]!;
    expect(retryReq.items.map((i) => i.id)).toEqual([
      req1.items[2]!.id, // p3 (clicked)
      req1.items[3]!.id, // p4 (following)
      req1.items[0]!.id, // p1 (wrapped around)
    ]);

    h.ports[1]!.emitServerMessage({
      type: "BATCH_RESULT",
      requestId: retryReq.requestId,
      translations: {
        [req1.items[2]!.id]: "第三段重试成功。",
        [req1.items[3]!.id]: "第四段重试成功。",
        [req1.items[0]!.id]: "第一段重试成功。",
      },
      targetLang: "zh-CN",
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.translator.getStatus()).toMatchObject({ total: 4, done: 4, failed: 0 });
    expect(p3.querySelector("[data-pt-trans]")?.textContent).toBe("第三段重试成功。");
  });

  it("keeps active Port when retrying while other requests are in flight, and resets disconnectRetries on manual retry", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <article>
        <p id="p1">First paragraph that fails.</p>
        <p id="p2">Second paragraph still in flight.</p>
      </article>
    `;
    const p1 = document.getElementById("p1")!;
    const p2 = document.getElementById("p2")!;
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal([p1]);
    await vi.advanceTimersByTimeAsync(60);

    // Exhaust automatic disconnect retry on p1 -> error state with disconnectRetries = 1
    h.ports[0]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(150);
    h.ports[1]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(20);
    expect(p1.querySelector("[data-pt-error-text]")?.textContent).toBe("翻译失败：后台连接已断开");

    // Reveal p2 so port #3 has an in-flight request
    h.reveal([p2]);
    await vi.advanceTimersByTimeAsync(60);
    expect(h.ports).toHaveLength(3);

    // Click retry on p1 while p2 is still in flight -> must NOT disconnect port #3
    (p1.querySelector("button[data-pt-retry]") as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(20);
    expect(h.ports).toHaveLength(3);
    expect(h.ports[2]!.disconnected).toBe(false);
    expect(h.ports[2]!.sent).toHaveLength(2);

    // Now if port #3 unexpectedly drops, p1 has a fresh disconnectRetries=0 budget and auto-retries on port #4
    h.ports[2]!.simulateRemoteDisconnect();
    await vi.advanceTimersByTimeAsync(150);
    expect(h.ports).toHaveLength(4);
    expect(h.ports[3]!.sent[0]!.items.map((i) => i.text)).toContain("First paragraph that fails.");
  });

  it("chunks large retry DOM resets (> 30 blocks) without letting deferred resets clobber fast completions", async () => {
    vi.useFakeTimers();
    const paras = Array.from(
      { length: 36 },
      (_, i) => `<p id="p${i}">Long article paragraph number ${i} with enough content.</p>`,
    ).join("");
    document.body.innerHTML = `<main>${paras}</main>`;
    const els = Array.from({ length: 36 }, (_, i) => document.getElementById(`p${i}`)!);
    const h = createHarness();

    await h.start("muted", "zh-CN");
    h.reveal(els);
    await vi.advanceTimersByTimeAsync(200);

    // Fail all dispatched batches (3 batches of 12)
    expect(h.ports[0]!.sent).toHaveLength(3);
    for (const req of h.ports[0]!.sent) {
      h.ports[0]!.emitServerMessage({
        type: "BATCH_ERROR",
        requestId: req.requestId,
        itemIds: req.items.map((i) => i.id),
        error: "HTTP 503",
      });
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(h.translator.getStatus()).toMatchObject({ total: 36, done: 0, failed: 36 });

    // Click retry on p20 (middle of page) -> first 12 from p20..p31 reset synchronously immediately
    (els[20]!.querySelector("button[data-pt-retry]") as HTMLButtonElement).click();
    expect(els[20]!.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("pending");
    expect(els[31]!.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("pending");
    expect(h.translator.getStatus().failed).toBe(0);

    // Let dispatch fire and immediately resolve all 3 retry batches BEFORE deferred resets finish
    await vi.advanceTimersByTimeAsync(60);
    const retryPort = h.ports[1]!;
    expect(retryPort.sent).toHaveLength(3);
    expect(retryPort.sent[0]!.items[0]!.text).toContain("number 20");

    for (const req of retryPort.sent) {
      const translations: Record<string, string> = {};
      for (const item of req.items) {
        translations[item.id] = `译文 ${item.id}`;
      }
      retryPort.emitServerMessage({
        type: "BATCH_RESULT",
        requestId: req.requestId,
        translations,
        targetLang: "zh-CN",
      });
    }
    await vi.advanceTimersByTimeAsync(100);

    expect(h.translator.getStatus()).toMatchObject({ total: 36, done: 36, failed: 0 });
    // Verify no block was overwritten back to "pending" by a deferred reset task
    for (const el of els) {
      expect(el.querySelector("[data-pt-trans]")?.getAttribute("data-pt-state")).toBe("done");
    }
  });

  it("does not trigger MutationObserver disconnect pruning when mutating children inside [data-pt-trans]", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<main><p id="p1">Single paragraph for observer test.</p></main>`;
    const p1 = document.getElementById("p1")!;
    let onMut: MutationCallback | null = null;
    const ports: MockPort[] = [];
    let onVisible: ((els: HTMLElement[]) => void) | null = null;

    const translator = createPageTranslator({
      doc: document,
      getPageUrl: () => "https://example.com/obs",
      connectPort: () => {
        const p = new MockPort();
        ports.push(p);
        return p;
      },
      notifyProgress: () => {},
      createVisibilityObserver: (cb) => {
        onVisible = cb;
        return { observe: () => {}, unobserve: () => {}, disconnect: () => {} };
      },
      createMutationObserver: (cb) => {
        onMut = cb;
        return { observe: () => {}, disconnect: () => {} };
      },
    });
    activeTranslators.push(translator);

    await translator.start("muted", "zh-CN");
    onVisible!([p1]);
    await vi.advanceTimersByTimeAsync(60);

    const transEl = p1.querySelector("[data-pt-trans]") as HTMLElement;
    const oldChild = transEl.firstChild!;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    setTimeoutSpy.mockClear();

    // Simulate MutationRecord fired when applyTranslationError / resetTranslationPending replaces children of transEl
    onMut!(
      [{ target: transEl, addedNodes: [], removedNodes: [oldChild] } as unknown as MutationRecord],
      {} as MutationObserver,
    );

    // Must be skipped immediately without scheduling the 350ms mutation flush timer
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    setTimeoutSpy.mockRestore();
  });
});
