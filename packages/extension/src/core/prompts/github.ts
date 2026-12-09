import type { GlossaryDocument, PromptItem, PromptSourceConfig } from "@plain-translate/shared";
import { parseGlossaryDocument } from "./glossary.js";
import { detectResourceKind, parsePromptMarkdown } from "./parser.js";

interface GithubContentEntry {
  type: "file" | "dir" | string;
  name: string;
  path: string;
  content?: string;
  encoding?: string;
  download_url?: string | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GithubRepoResources {
  prompts: PromptItem[];
  glossary: GlossaryDocument | null;
}

function decodeBase64Utf8(base64: string): string {
  const clean = base64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function buildGithubHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

const GITHUB_FETCH_TIMEOUT_MS = 15_000;
const GITHUB_NAME_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeGithubSegment(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || clean === "." || clean === ".." || !GITHUB_NAME_RE.test(clean)) {
    throw new Error(`无效的 GitHub ${label}`);
  }
  return encodeURIComponent(clean);
}

function encodeSafeRepoPath(rawPath: string): string {
  const segments = rawPath
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || /[?#\\]/.test(seg)) {
      throw new Error(`无效的 GitHub 路径段: ${seg}`);
    }
  }
  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

function isAllowedGithubRawUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && parsed.hostname === "raw.githubusercontent.com";
  } catch {
    return false;
  }
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out", "TimeoutError"));
  }, GITHUB_FETCH_TIMEOUT_MS);
  try {
    const fn = fetchImpl === globalThis.fetch ? defaultFetch : fetchImpl;
    return await fn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error("GitHub 请求超时");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Strictly read-only GitHub Repo fetcher for unified prompts + single glossary file.
 * Uses Contents API so both public repos (unauthenticated) and private repos (read-only PAT) work uniformly.
 */
export async function fetchGithubRepoResources(
  source: PromptSourceConfig,
  fetchImpl: FetchLike = defaultFetch,
): Promise<GithubRepoResources> {
  const owner = assertSafeGithubSegment(source.owner, "Owner");
  const repo = assertSafeGithubSegment(source.repo, "Repository");
  const branchRaw = source.branch.trim() || "main";
  if (/[\s?#\\]/.test(branchRaw) || branchRaw.split("/").some((s) => s === "." || s === "..")) {
    throw new Error("无效的 GitHub 分支名称");
  }
  const branch = encodeURIComponent(branchRaw);
  const prefix = encodeSafeRepoPath(source.pathPrefix);

  const listUrl = prefix
    ? `https://api.github.com/repos/${owner}/${repo}/contents/${prefix}?ref=${branch}`
    : `https://api.github.com/repos/${owner}/${repo}/contents?ref=${branch}`;

  const headers = buildGithubHeaders(source.token);
  const listRes = await fetchWithTimeout(fetchImpl, listUrl, { headers });

  if (!listRes.ok) {
    const errText = await listRes.text().catch(() => "");
    throw new Error(
      `GitHub 拉取失败 (${source.owner}/${source.repo}): HTTP ${listRes.status}${errText ? ` - ${errText.slice(0, 120)}` : ""}`,
    );
  }

  const entries = (await listRes.json()) as GithubContentEntry | GithubContentEntry[];
  const list = Array.isArray(entries) ? entries : [entries];
  const mdFiles = list.filter((e) => e.type === "file" && /\.md$/i.test(e.name));

  const prompts: PromptItem[] = [];
  let glossary: GlossaryDocument | null = null;

  for (const file of mdFiles) {
    let markdown = "";
    if (file.content && file.encoding === "base64") {
      markdown = decodeBase64Utf8(file.content);
    } else {
      const encodedPath = encodeSafeRepoPath(file.path);
      const fileUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${branch}`;
      const fileRes = await fetchWithTimeout(fetchImpl, fileUrl, { headers });
      if (!fileRes.ok) {
        throw new Error(`读取提示词文件 ${file.path} 失败: HTTP ${fileRes.status}`);
      }
      const fileJson = (await fileRes.json()) as GithubContentEntry;
      if (fileJson.content && fileJson.encoding === "base64") {
        markdown = decodeBase64Utf8(fileJson.content);
      } else if (fileJson.download_url) {
        if (!isAllowedGithubRawUrl(fileJson.download_url)) {
          throw new Error(`拒绝访问非 GitHub Raw 下载地址: ${file.path}`);
        }
        const rawRes = await fetchWithTimeout(fetchImpl, fileJson.download_url);
        if (!rawRes.ok) {
          throw new Error(`下载提示词文件 ${file.path} 失败: HTTP ${rawRes.status}`);
        }
        markdown = await rawRes.text();
      }
    }

    if (!markdown.trim()) continue;

    const kind = detectResourceKind(markdown, file.path);
    if (kind === "glossary") {
      // Single-slot glossary: prefer exact `glossary.md`, otherwise take the first glossary file
      if (!glossary || file.name.toLowerCase() === "glossary.md") {
        glossary = parseGlossaryDocument(markdown, {
          sourceId: source.id,
          filePath: file.path,
          origin: "remote",
        });
      }
    } else {
      prompts.push(parsePromptMarkdown(markdown, { sourceId: source.id, filePath: file.path }));
    }
  }

  return { prompts, glossary };
}

export async function fetchGithubRepoPrompts(
  source: PromptSourceConfig,
  fetchImpl: FetchLike = defaultFetch,
): Promise<PromptItem[]> {
  const { prompts } = await fetchGithubRepoResources(source, fetchImpl);
  return prompts;
}
