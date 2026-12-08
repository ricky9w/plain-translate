import { getThemeMode, setThemeModeStorage, type ThemeMode } from "../../shared/storage.js";

function readCachedMode(): ThemeMode {
  try {
    const val = localStorage.getItem("pt-theme");
    if (val === "light" || val === "dark") return val;
  } catch {
    // Ignore storage error
  }
  return "system";
}

function getSystemDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

class ThemeController {
  mode = $state<ThemeMode>(readCachedMode());
  systemDark = $state<boolean>(getSystemDark());

  readonly resolved = $derived<"light" | "dark">(
    this.mode === "system" ? (this.systemDark ? "dark" : "light") : this.mode,
  );

  constructor() {
    if (typeof window !== "undefined") {
      this.applyDom(this.mode, this.resolved);
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      mql.addEventListener("change", (ev) => {
        this.systemDark = ev.matches;
        this.applyDom(this.mode, this.resolved);
      });
      void getThemeMode().then((stored) => {
        this.mode = stored;
        this.applyDom(this.mode, this.resolved);
      });
    }
  }

  async setMode(next: ThemeMode): Promise<void> {
    this.mode = next;
    try {
      if (next === "system") {
        localStorage.removeItem("pt-theme");
      } else {
        localStorage.setItem("pt-theme", next);
      }
    } catch {
      // Ignore
    }
    this.applyDom(this.mode, this.resolved);
    await setThemeModeStorage(next);
  }

  private applyDom(mode: ThemeMode, resolved: "light" | "dark"): void {
    if (typeof document === "undefined") return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) {
      meta.content = mode === "system" ? "light dark" : mode;
    }
    document.documentElement.dataset.theme = resolved;
  }
}

export const theme = new ThemeController();
