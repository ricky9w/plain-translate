import { describe, expect, it, vi } from "vitest";
import { extractProtectedText, renderProtectedText } from "../src/core/dom/inline-protect.js";
import {
  applyTranslationError,
  applyTranslationResult,
  cleanupTranslations,
  ensureStyleSheet,
  formatTranslationError,
  mountPendingTranslation,
  resetTranslationPending,
  updateAllTranslationStyles,
} from "../src/core/dom/renderer.js";
import {
  collectTranslatableBlocks,
  isSubstantiveText,
  scanTranslatableBlocks,
} from "../src/core/dom/walker.js";

describe("DOM walker & inline code protection", () => {
  it("collects substantive blocks while skipping code, pre, svg, hidden, and notranslate nodes", () => {
    document.body.innerHTML = `
      <article>
        <h1>Introduction to Web Extensions</h1>
        <p>Use <code>browser.scripting.executeScript</code> to inject scripts on demand.</p>
        <pre><code>const x = 1;</code></pre>
        <div class="notranslate">Do not touch me</div>
        <p translate="no">Untranslatable block</p>
        <p hidden>Hidden text should be skipped</p>
        <p>12345</p>
        <p>https://example.com/docs</p>
        <ul>
          <li>First bullet item</li>
          <li><p>Nested paragraph inside list item</p></li>
        </ul>
      </article>
    `;

    const blocks = collectTranslatableBlocks(document.body);
    const tagsAndText = blocks.map((el) => `${el.tagName}:${el.textContent?.trim()}`);

    expect(tagsAndText).toEqual([
      "H1:Introduction to Web Extensions",
      "P:Use browser.scripting.executeScript to inject scripts on demand.",
      "LI:First bullet item",
      "P:Nested paragraph inside list item",
    ]);
    expect(isSubstantiveText("42")).toBe(false);
    expect(isSubstantiveText("Hello world")).toBe(true);
  });

  it("protects inline code tokens and renders translated text safely without innerHTML (XSS proof)", () => {
    document.body.innerHTML = `<p>Run <code>bun test</code> and press <kbd>Enter</kbd>.</p>`;
    const p = document.body.querySelector("p")!;
    const { text, tokens } = extractProtectedText(p);

    expect(text).toBe("Run {{c0}} and press {{c1}}.");
    expect(tokens).toEqual(["bun test", "Enter"]);

    ensureStyleSheet(document);
    const transEl = mountPendingTranslation(p, "b1", "border");
    const malicious = '运行 {{c0}} 并按 {{c1}} <img src=x onerror="window.__xss=1">';
    applyTranslationResult(transEl, malicious, tokens, "zh-CN");

    expect(transEl.querySelector("img")).toBeNull();
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
    const codes = Array.from(transEl.querySelectorAll("code.pt-trans-code")).map((c) => c.textContent);
    expect(codes).toEqual(["bun test", "Enter"]);
    expect(transEl.textContent).toContain('<img src=x onerror="window.__xss=1">');

    cleanupTranslations(document);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(0);
    expect(document.querySelectorAll("[data-pt-id]").length).toBe(0);
    expect(document.getElementById("pt-trans-style")).toBeNull();
  });

  it("mounts heading translations inside grid headings so layout column and typography are preserved", () => {
    document.body.innerHTML = `
      <div class="article-grid" style="display: grid; grid-template-columns: 1fr 640px 1fr;">
        <h2 class="headline-4 reading-column" id="scaling">Scaling to full-stack coding</h2>
        <p class="reading-column">With these findings in hand.</p>
        <h3 class="headline-5 reading-column" id="arch">The architecture</h3>
      </div>
    `;

    const grid = document.body.querySelector(".article-grid")!;
    const h2 = document.body.querySelector("h2")!;
    const p = document.body.querySelector("p")!;
    const h3 = document.body.querySelector("h3")!;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks).toEqual([h2, p, h3]);

    ensureStyleSheet(document);
    const tH2 = mountPendingTranslation(h2, "b1", "muted");
    const tP = mountPendingTranslation(p, "b2", "muted");
    const tH3 = mountPendingTranslation(h3, "b3", "muted");

    expect(tH2.parentElement).toBe(h2);
    expect(tP.parentElement).toBe(p);
    expect(tH3.parentElement).toBe(h3);
    expect(grid.children.length).toBe(3);
    expect(h2.nextElementSibling).toBe(p);

    cleanupTranslations(document);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(0);
  });

  it("selects inner caption div once, mounts inside it, and avoids duplicate selection on re-scan", () => {
    document.body.innerHTML = `
      <figure>
        <figcaption class="container">
          <div class="caption-1">Initial screen when opening the app created by the solo harness.<br/></div>
        </figcaption>
      </figure>
    `;

    const figcaption = document.body.querySelector("figcaption")!;
    const innerCaption = document.body.querySelector(".caption-1") as HTMLElement;

    const pass1 = collectTranslatableBlocks(document.body);
    expect(pass1).toEqual([innerCaption]);

    ensureStyleSheet(document);
    const transEl = mountPendingTranslation(innerCaption, "b1", "muted");
    applyTranslationResult(transEl, "使用单体 harness 生成的应用在打开时的初始界面。", [], "zh-CN");

    expect(transEl.parentElement).toBe(innerCaption);
    expect(figcaption.children.length).toBe(1);

    // Simulating MutationObserver re-scan must return nothing
    const pass2 = collectTranslatableBlocks(document.body);
    expect(pass2).toEqual([]);

    // Even if an ancestor itself was already marked with data-pt-id, descendants are never re-picked
    document.body.innerHTML = `<div data-pt-id="b99"><p>Already covered inner text</p></div>`;
    expect(collectTranslatableBlocks(document.body)).toEqual([]);
  });

  it("marks flex-row hosts with data-pt-host-wrap and cleans up on restore", () => {
    document.body.innerHTML = `
      <h2 style="display: flex; flex-direction: row;">Flex Row Heading</h2>
    `;
    const h2 = document.body.querySelector("h2")!;
    ensureStyleSheet(document);
    const transEl = mountPendingTranslation(h2, "b1", "muted");

    expect(transEl.parentElement).toBe(h2);
    expect(h2.getAttribute("data-pt-host-wrap")).toBe("1");

    cleanupTranslations(document);
    expect(h2.hasAttribute("data-pt-host-wrap")).toBe(false);
    expect(h2.hasAttribute("data-pt-id")).toBe(false);
  });

  it("#4: splits nested compound blocks, extracts only own inline text, and mounts before nested child blocks", () => {
    document.body.innerHTML = `
      <ul>
        <li id="parent">
          Parent <code>item</code>
          <ul id="sublist">
            <li id="sub1">Sub item one</li>
            <li id="sub2">Sub item two</li>
          </ul>
        </li>
      </ul>
    `;

    const parent = document.getElementById("parent")!;
    const sublist = document.getElementById("sublist")!;
    const sub1 = document.getElementById("sub1")!;
    const sub2 = document.getElementById("sub2")!;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks).toEqual([parent, sub1, sub2]);

    // Outer compound block must extract ONLY its own inline text, not nested <li> text
    const parentExtracted = extractProtectedText(parent);
    expect(parentExtracted.text).toBe("Parent {{c0}}");
    expect(parentExtracted.tokens).toEqual(["item"]);
    expect(extractProtectedText(sub1).text).toBe("Sub item one");

    ensureStyleSheet(document);
    const parentTrans = mountPendingTranslation(parent, "b1", "muted");
    mountPendingTranslation(sub1, "b2", "muted");
    mountPendingTranslation(sub2, "b3", "muted");

    // Parent translation must be inserted BEFORE nested <ul> and marked with data-pt-split
    expect(parent.getAttribute("data-pt-split")).toBe("1");
    expect(parentTrans.nextElementSibling).toBe(sublist);

    // Newly added sibling inside nested <ul> is still discoverable while existing ones are skipped
    const sub3 = document.createElement("li");
    sub3.textContent = "Sub item three";
    sublist.appendChild(sub3);
    expect(collectTranslatableBlocks(sub3)).toEqual([sub3]);

    cleanupTranslations(document);
    expect(parent.hasAttribute("data-pt-split")).toBe(false);
    expect(parent.hasAttribute("data-pt-id")).toBe(false);
  });

  it("extracts bare text paragraphs separated by <br><br> inside inline/root wrappers (e.g. BitterLesson.html) and restores DOM cleanly", () => {
    const originalHtml = `<span class="style1">
<h1>The Bitter Lesson<br></h1>
<h2>Rich Sutton</h2>
<h3>March 13, 2019<br></h3>
The biggest lesson that can be read from 70 years of AI research is that general methods that leverage computation are ultimately the most effective.<br>
<br>
The two methods that seem to scale arbitrarily in this way are <span style="font-style: italic;">search</span> and <span style="font-style: italic;">learning</span>.<br>
<br>
</span>`;
    document.body.innerHTML = originalHtml;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks.map((el) => el.tagName)).toEqual(["H1", "H2", "H3", "SPAN", "SPAN"]);
    expect(blocks[0]!.textContent?.trim()).toBe("The Bitter Lesson");
    expect(blocks[1]!.textContent?.trim()).toBe("Rich Sutton");
    expect(blocks[2]!.textContent?.trim()).toBe("March 13, 2019");
    expect(blocks[3]!.textContent?.trim()).toContain("70 years of AI research");
    expect(blocks[4]!.textContent?.trim()).toBe(
      "The two methods that seem to scale arbitrarily in this way are search and learning.",
    );

    // Mount translations and verify re-scan does not duplicate
    ensureStyleSheet(document);
    blocks.forEach((el, idx) => {
      const t = mountPendingTranslation(el, `b${idx + 1}`, "muted");
      applyTranslationResult(t, `译文 ${idx + 1}`, [], "zh-CN");
    });
    expect(collectTranslatableBlocks(document.body)).toEqual([]);

    // Restore original DOM losslessly (all wrappers unwrapped and translations removed)
    cleanupTranslations(document);
    expect(document.querySelectorAll("[data-pt-trans]").length).toBe(0);
    expect(document.querySelectorAll("[data-pt-wrap]").length).toBe(0);
    expect(document.querySelectorAll("[data-pt-id]").length).toBe(0);
    expect(document.body.querySelectorAll("span.style1 > span[style]").length).toBe(2);
    expect(document.body.textContent).toContain("70 years of AI research");
  });

  it("does not wrap bare punctuation separators between inline links", () => {
    document.body.innerHTML = `
      <div class="meta-bar">
        <a href="/a">Home</a> · <a href="/b">About</a>
        <p>Main article body paragraph.</p>
      </div>
    `;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks.map((el) => `${el.tagName}:${el.textContent?.trim()}`)).toEqual([
      "P:Main article body paragraph.",
    ]);
    expect(document.querySelectorAll("[data-pt-wrap]").length).toBe(0);
  });

  it("skips flex/grid containers and short SPA UI labels next to block siblings", () => {
    document.body.innerHTML = `
      <div class="flex-bar" style="display: flex;">
        Long enough bare text inside a flex container that must not be wrapped into a span
        <p>Flex child paragraph.</p>
      </div>
      <div class="comment">
        Posted by <a href="/u/alice">Alice</a>
        <div class="actions"><button>Reply</button></div>
        <p>Actual comment body text.</p>
      </div>
    `;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks.map((el) => `${el.tagName}:${el.textContent?.trim()}`)).toEqual([
      "P:Flex child paragraph.",
      "P:Actual comment body text.",
    ]);
    expect(document.querySelectorAll("[data-pt-wrap]").length).toBe(0);
  });

  it("prunes <pre>, <svg>, and display:none subtrees in O(1) without calling getComputedStyle on descendants", () => {
    const codeTokens = Array.from({ length: 300 }, (_, i) => `<span class="tok">token_${i}</span>`).join("");
    const hiddenItems = Array.from({ length: 200 }, (_, i) => `<p>Hidden paragraph ${i}</p>`).join("");
    const svgPaths = Array.from({ length: 200 }, () => `<path d="M0 0 L10 10"></path>`).join("");

    document.body.innerHTML = `
      <main>
        <p id="visible">Visible article paragraph.</p>
        <pre><code>${codeTokens}</code></pre>
        <svg viewBox="0 0 100 100">${svgPaths}</svg>
        <div id="hidden-box" style="display: none;">${hiddenItems}</div>
      </main>
    `;

    const styleSpy = vi.spyOn(window, "getComputedStyle");
    const scanned = scanTranslatableBlocks(document.body);

    expect(scanned.map((s) => s.el.id)).toEqual(["visible"]);
    // Only body, main, visible <p>, and #hidden-box itself should ever trigger getComputedStyle (4 calls, NOT 700+!)
    expect(styleSpy.mock.calls.length).toBeLessThanOrEqual(6);
    styleSpy.mockRestore();
  });

  it("still discovers visibility:visible children inside visibility:hidden ancestors per CSS spec", () => {
    document.body.innerHTML = `
      <div style="visibility: hidden;">
        <p id="still-hidden">Hidden paragraph</p>
        <p id="re-shown" style="visibility: visible;">Visible child paragraph</p>
      </div>
    `;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks.map((el) => el.id)).toEqual(["re-shown"]);
  });

  it("avoids forced synchronous style recalculation when mounting with pre-read hostLayout and switches style in O(1)", () => {
    document.body.innerHTML = `
      <article>
        <h2 style="display: flex; flex-direction: row;">Flex Heading</h2>
        <p>Standard paragraph one.</p>
        <p>Standard paragraph two.</p>
      </article>
    `;

    const scanned = scanTranslatableBlocks(document.body);
    expect(scanned).toHaveLength(3);
    expect(scanned[0]!.hostLayout).toBe("flex-row");
    expect(scanned[1]!.hostLayout).toBe("normal");

    ensureStyleSheet(document, "muted");
    const styleSpy = vi.spyOn(window, "getComputedStyle");
    scanned.forEach((item, idx) => {
      mountPendingTranslation(item.el, `b${idx + 1}`, "muted", item.hostLayout);
    });
    // Zero getComputedStyle calls during write phase
    expect(styleSpy).not.toHaveBeenCalled();
    styleSpy.mockRestore();

    expect(scanned[0]!.el.getAttribute("data-pt-host-wrap")).toBe("1");
    expect(document.documentElement.getAttribute("data-pt-style")).toBe("muted");

    updateAllTranslationStyles(document, "border");
    expect(document.documentElement.getAttribute("data-pt-style")).toBe("border");

    cleanupTranslations(document);
    expect(document.documentElement.hasAttribute("data-pt-style")).toBe(false);
  });

  it("handles large deeply-nested DOM trees cleanly in a single linear pass", () => {
    const sections = Array.from(
      { length: 400 },
      (_, i) =>
        `<div class="wrap-1"><div class="wrap-2"><div class="wrap-3"><p>Paragraph content number ${i} with enough words.</p></div></div></div>`,
    ).join("");
    document.body.innerHTML = `<main>${sections}</main>`;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks).toHaveLength(400);
    expect(blocks[0]!.textContent).toContain("number 0");
    expect(blocks[399]!.textContent).toContain("number 399");
  });

  it("uses fast plain-text path when renderProtectedText has no inline tokens", () => {
    const span = document.createElement("span");
    renderProtectedText(span, "纯文本译文 {{c0}} 原样保留", []);
    expect(span.textContent).toBe("纯文本译文 {{c0}} 原样保留");
    expect(span.childNodes.length).toBe(1);
    expect(span.querySelector("code")).toBeNull();
  });

  it("formats translation errors concisely with hover title, inline retry button, and clean pending reset", () => {
    expect(formatTranslationError("Failed to fetch")).toEqual({
      text: "翻译失败：网络请求失败",
      title: "Failed to fetch",
    });
    expect(formatTranslationError("Load failed")).toEqual({
      text: "翻译失败：网络请求失败",
      title: "Load failed",
    });
    expect(formatTranslationError("HTTP 502")).toEqual({
      text: "翻译失败：HTTP 502 服务端异常",
      title: "HTTP 502",
    });
    expect(formatTranslationError("HTTP 429")).toEqual({
      text: "翻译失败：HTTP 429 请求过多",
      title: "HTTP 429",
    });

    const longQuota =
      "HTTP 429: You exceeded your current quota, please check your plan and billing details for more information.";
    const formattedLong = formatTranslationError(longQuota);
    expect(formattedLong.text.startsWith("翻译失败：HTTP 429 · You exceeded")).toBe(true);
    expect(formattedLong.text.endsWith("…")).toBe(true);
    expect(formattedLong.title).toBe(longQuota);

    const transEl = document.createElement("span");
    transEl.setAttribute("data-pt-trans", "b1");
    applyTranslationError(transEl, longQuota);

    expect(transEl.getAttribute("data-pt-state")).toBe("error");
    const errSpan = transEl.querySelector("[data-pt-error-text]");
    const retryBtn = transEl.querySelector("button[data-pt-retry]");
    expect(errSpan?.textContent).toBe(formattedLong.text);
    expect(errSpan?.getAttribute("title")).toBe(longQuota);
    expect(retryBtn?.textContent).toBe("重试");

    resetTranslationPending(transEl);
    expect(transEl.getAttribute("data-pt-state")).toBe("pending");
    expect(transEl.textContent).toBe("…");
    expect(transEl.querySelector("[data-pt-retry]")).toBeNull();
  });

  it("excludes visually-hidden / screen-reader-only elements and hidden inline children from scanning and extraction", () => {
    document.body.innerHTML = `
      <section>
        <div id="star-bar">
          <i><span class="a-icon-alt" style="position: absolute; opacity: 0; clip-path: circle(0px);">2 out of 5 stars</span></i>
        </div>
        <div id="carousel-arrow">
          <span class="a-icon-alt" style="clip-path: circle(0px);">Previous slide</span>
        </div>
        <div id="sr-only-box">
          <span class="sr-only" style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0px, 0px, 0px, 0px);">Screen reader label</span>
        </div>
        <div id="rating-row">
          <i><span style="opacity: 0;">4.3 out of 5 stars</span></i>
          <span>368</span>
        </div>
        <div id="hidden-label-box">
          <label style="display: none;">Search Amazon</label>
          <input type="text" />
        </div>
        <p id="mixed-visible">
          Visible review text
          <span style="display: none;">Hidden tooltip</span>
          <span style="opacity: 0; clip-path: circle(0px);">5 out of 5 stars</span>
          <span aria-hidden="true">Decorative</span>
          <button>Helpful</button>
          continues here.
        </p>
      </section>
    `;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks.map((el) => el.id)).toEqual(["mixed-visible"]);

    const extracted = extractProtectedText(document.getElementById("mixed-visible")!);
    expect(extracted.text).toBe("Visible review text continues here.");
  });

  it("detects and unclips non-overflowing height-capped ancestors (e.g. Amazon a-reactive-container) and cleans up losslessly", () => {
    document.body.innerHTML = `
      <header>
        <div id="nav-bar" style="max-height: 39px; overflow: hidden;">
          <div id="nav-item">Navigation link</div>
        </div>
      </header>
      <main>
        <div id="reactive" class="a-reactive-container" style="height: 160px; overflow: hidden;">
          <div>
            <div id="card-content" class="a-cardui-content" style="max-height: 300px; overflow: visible;">
              <p id="review-p">I was so excited to order this sign for our party table.</p>
            </div>
          </div>
        </div>
        <div id="scrollable" style="height: 200px; overflow-y: auto;">
          <p id="scroll-p">Scrollable panel paragraph.</p>
        </div>
        <div id="collapsed-teaser" style="height: 300px; overflow: hidden;">
          <p id="teaser-p">Already collapsed teaser text.</p>
        </div>
      </main>
    `;

    // Simulate an already-overflowing "Read more" teaser (scrollHeight > clientHeight before translation)
    const collapsedTeaser = document.getElementById("collapsed-teaser")!;
    Object.defineProperty(collapsedTeaser, "clientHeight", { value: 300, configurable: true });
    Object.defineProperty(collapsedTeaser, "scrollHeight", { value: 620, configurable: true });

    const reactive = document.getElementById("reactive")!;
    Object.defineProperty(reactive, "clientHeight", { value: 160, configurable: true });
    Object.defineProperty(reactive, "scrollHeight", { value: 160, configurable: true });

    const cardContent = document.getElementById("card-content")!;
    Object.defineProperty(cardContent, "clientHeight", { value: 160, configurable: true });
    Object.defineProperty(cardContent, "scrollHeight", { value: 160, configurable: true });

    const scanned = scanTranslatableBlocks(document.body);
    const byId = new Map(scanned.map((s) => [s.el.id, s]));

    expect(byId.get("review-p")?.unclipAncestors).toEqual([reactive, cardContent]);
    expect(byId.get("nav-item")?.unclipAncestors).toBeUndefined();
    expect(byId.get("scroll-p")?.unclipAncestors).toBeUndefined();
    expect(byId.get("teaser-p")?.unclipAncestors).toBeUndefined();

    // Mounting with pre-read unclipAncestors performs zero getComputedStyle calls
    ensureStyleSheet(document, "muted");
    const styleSpy = vi.spyOn(window, "getComputedStyle");
    const reviewItem = byId.get("review-p")!;
    mountPendingTranslation(
      reviewItem.el,
      "b1",
      "muted",
      reviewItem.hostLayout,
      reviewItem.unclipAncestors,
    );
    expect(styleSpy).not.toHaveBeenCalled();
    styleSpy.mockRestore();

    expect(reactive.getAttribute("data-pt-unclip")).toBe("1");
    expect(cardContent.getAttribute("data-pt-unclip")).toBe("1");

    cleanupTranslations(document);
    expect(reactive.hasAttribute("data-pt-unclip")).toBe(false);
    expect(cardContent.hasAttribute("data-pt-unclip")).toBe(false);
  });

  it("still recognizes leaf containers that contain display:none popovers or script-only empty divs", () => {
    document.body.innerHTML = `
      <main>
        <div id="returns-info">
          <span id="returns-text">Non-returnable due to Product safety reasons</span>
          <div id="returns-popover" style="display: none;">Popover details</div>
        </div>
        <div id="seller-info">
          <div id="state-holder"><script type="a-state">{"marketplaceId":"EXAMPLE"}</script></div>
          <span id="seller-text">Sold by ExampleShop</span>
          <div id="seller-popover" style="display: none;">Seller details</div>
        </div>
      </main>
    `;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks.map((el) => el.id)).toEqual(["returns-info", "seller-info"]);

    const returnsInfo = document.getElementById("returns-info")!;
    const sellerInfo = document.getElementById("seller-info")!;
    expect(extractProtectedText(returnsInfo).text).toBe(
      "Non-returnable due to Product safety reasons",
    );
    expect(extractProtectedText(sellerInfo).text).toBe("Sold by ExampleShop");

    ensureStyleSheet(document, "muted");
    const tSeller = mountPendingTranslation(sellerInfo, "b2", "muted");
    // Translation must be inserted AFTER the visible span (before the trailing popover), NOT before the leading script div
    expect(tSeller.previousElementSibling?.id).toBe("seller-text");
    expect(tSeller.nextElementSibling?.id).toBe("seller-popover");
    expect(sellerInfo.getAttribute("data-pt-split")).toBe("1");

    cleanupTranslations(document);
    expect(sellerInfo.hasAttribute("data-pt-split")).toBe(false);
  });

  it("recognizes inline span-wrapped substantive prose next to sibling blocks while skipping link-only spans", () => {
    document.body.innerHTML = `
      <main>
        <div class="review-data">
          <span id="classic-review-body"><span>This product is sturdy and works wonderfully for our outdoor flower bar party setup.</span></span>
          <div class="review-images"><img src="photo.jpg" alt="photo" /></div>
        </div>
        <div class="link-bar">
          <span id="link-only-span"><a href="/promo">Read the full terms and conditions for this promotional offer here</a></span>
          <div class="meta">Details</div>
        </div>
      </main>
    `;

    const blocks = collectTranslatableBlocks(document.body);
    expect(blocks.map((el) => el.id || el.className)).toEqual(["classic-review-body", "meta"]);
    // Fast path selects standalone <span> directly without creating a data-pt-wrap wrapper
    expect(document.querySelectorAll("[data-pt-wrap]").length).toBe(0);

    ensureStyleSheet(document, "muted");
    mountPendingTranslation(blocks[0]!, "b1", "muted");
    mountPendingTranslation(blocks[1]!, "b2", "muted");
    // Re-scan must not re-select or wrap the already-tracked span
    expect(collectTranslatableBlocks(document.body)).toEqual([]);

    cleanupTranslations(document);
  });
});
