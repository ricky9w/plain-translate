import { normalizeOrigin } from "@plain-translate/shared";

export const ALL_WEBSITES_ORIGINS = ["https://*/*", "http://*/*"] as const;

const MANIFEST_FIXED_ORIGINS = new Set([
  "https://api.github.com/*",
  "https://raw.githubusercontent.com/*",
]);

export type TouchWebsitePermissionState = "all" | "partial" | "none" | "unknown";

export interface PermissionsApiLike {
  request?: (permissions: { origins: string[] }) => Promise<boolean>;
  contains?: (permissions: { origins: string[] }) => Promise<boolean>;
  getAll?: () => Promise<{ origins?: string[] }>;
}

/**
 * Request optional host permission for an endpoint/worker origin.
 * Returns `false` if URL is invalid or the user explicitly declined.
 * Falls back to `true` when the browser does not implement `permissions.request`
 * or rejects due to platform differences (allowing the subsequent fetch to proceed).
 */
export async function requestOriginPermission(
  url: string,
  permissionsApi: PermissionsApiLike | undefined,
): Promise<boolean> {
  const origin = normalizeOrigin(url);
  if (!origin) return false;
  if (!permissionsApi?.request) return true;
  try {
    return Boolean(await permissionsApi.request({ origins: [`${origin}/*`] }));
  } catch {
    return true;
  }
}

/**
 * Request optional all-website host permissions for opt-in touch gesture listening.
 * Returns `false` only when the user explicitly declines; falls back to `true` when
 * the platform manages site permissions outside `permissions.request`.
 */
export async function requestAllWebsitesPermission(
  permissionsApi: PermissionsApiLike | undefined,
): Promise<boolean> {
  if (!permissionsApi?.request) return true;
  try {
    return Boolean(await permissionsApi.request({ origins: [...ALL_WEBSITES_ORIGINS] }));
  } catch {
    return true;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Permission inspection timed out"));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Inspect whether the extension actually holds persistent website host permissions
 * required for dynamically registered content scripts (`registerContentScripts`)
 * to inject on newly opened pages.
 */
export async function inspectTouchWebsitePermission(
  permissionsApi: PermissionsApiLike | undefined,
  options?: { excludedUrls?: string[]; timeoutMs?: number },
): Promise<TouchWebsitePermissionState> {
  if (!permissionsApi?.contains && !permissionsApi?.getAll) {
    return "unknown";
  }

  const timeoutMs = options?.timeoutMs ?? 1500;

  try {
    if (permissionsApi.contains) {
      const hasAll = await withTimeout(
        permissionsApi.contains({ origins: [...ALL_WEBSITES_ORIGINS] }),
        timeoutMs,
      );
      if (hasAll) return "all";
    }

    if (!permissionsApi.getAll) {
      return "none";
    }

    const excludedPatterns = new Set<string>(MANIFEST_FIXED_ORIGINS);
    for (const rawUrl of options?.excludedUrls ?? []) {
      const origin = normalizeOrigin(rawUrl);
      if (origin) {
        excludedPatterns.add(`${origin}/*`);
      }
    }

    const granted = await withTimeout(permissionsApi.getAll(), timeoutMs);
    const origins = granted.origins ?? [];

    if (
      origins.includes("<all_urls>") ||
      origins.includes("*://*/*") ||
      (origins.includes("https://*/*") && origins.includes("http://*/*"))
    ) {
      return "all";
    }

    const siteOrigins = origins.filter((pattern) => {
      if (!pattern || excludedPatterns.has(pattern)) return false;
      return /^(https?|\*):\/\//i.test(pattern);
    });

    return siteOrigins.length > 0 ? "partial" : "none";
  } catch {
    return "unknown";
  }
}
