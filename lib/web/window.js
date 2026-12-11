// web/window.js — open the huddle page in a chromeless app window.
//
// Strategy: borrow a Chromium the user already has (Chrome, Edge, Brave,
// Chromium) and launch it in `--app=<url>` mode with a throwaway profile.
// That gives a native-looking window with no tabs or address bar, and — since
// the throwaway profile forces a separate browser process — the window closing
// is observable as the child process exiting. Nothing is bundled: shipping
// Electron would add ~200 MB to a skill that is otherwise a few hundred KB.
//
// Fallback when no Chromium is found: the OS default browser (`open`,
// `xdg-open`, `start`). Close detection then relies on the page heartbeat.
//
// Override the binary with config `ui.browser_cmd` or env HUDDLE_BROWSER.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

function onPath(names, env) {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const n of names) {
    for (const d of dirs) {
      const p = join(d, n);
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

/** Absolute path of a Chromium-family browser, or null. */
export function findChromium({ env = process.env, plat = process.platform, exists = existsSync } = {}) {
  if (env.HUDDLE_BROWSER) return env.HUDDLE_BROWSER;
  if (plat === "darwin") {
    const apps = [
      ["Google Chrome", "Google Chrome"],
      ["Chromium", "Chromium"],
      ["Microsoft Edge", "Microsoft Edge"],
      ["Brave Browser", "Brave Browser"],
      ["Google Chrome Canary", "Google Chrome Canary"],
    ];
    for (const root of ["/Applications", join(homedir(), "Applications")]) {
      for (const [app, bin] of apps) {
        const p = join(root, `${app}.app`, "Contents", "MacOS", bin);
        if (exists(p)) return p;
      }
    }
    return null;
  }
  if (plat === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    const rel = [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
      ["Chromium", "Application", "chrome.exe"],
    ];
    for (const r of roots) {
      for (const parts of rel) {
        const p = join(r, ...parts);
        if (exists(p)) return p;
      }
    }
    return null;
  }
  return onPath(
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"],
    env,
  );
}

/** Chromium flags for a standalone, quiet, single-window app session. */
export function appArgs(url, { profileDir, width = 1120, height = 900, plat = process.platform } = {}) {
  const args = [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--disable-background-networking",
  ];
  // Without this macOS asks for Keychain access on first launch of a fresh profile.
  if (plat === "darwin") args.push("--use-mock-keychain");
  return args;
}

function openDefaultBrowser(url, plat) {
  const [cmd, args] =
    plat === "darwin"
      ? ["open", [url]]
      : plat === "win32"
        ? ["cmd", ["/c", "start", '""', url]]
        : ["xdg-open", [url]];
  const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

/**
 * Open `url` in an app window (preferred) or the default browser.
 *
 * Returns { kind: "app" | "browser", closed: Promise<void> | null, close() }.
 * `closed` resolves when the app window is gone; null for the browser
 * fallback, where the caller must rely on the page heartbeat instead.
 */
export function openWindow(url, opts = {}) {
  const plat = opts.plat ?? process.platform;
  const mode = opts.mode ?? "app";
  const bin = mode === "app" ? (opts.browserCmd ?? findChromium({ plat })) : null;

  if (!bin) {
    openDefaultBrowser(url, plat);
    return { kind: "browser", closed: null, close() {} };
  }

  const profileDir = mkdtempSync(join(tmpdir(), "huddle-window-"));
  const child = spawn(bin, appArgs(url, { ...opts, profileDir, plat }), {
    stdio: "ignore",
    windowsHide: false,
  });
  const cleanup = () => {
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* profile still locked — tmp cleaner gets it */
    }
  };
  let failed = false;
  const closed = new Promise((resolve) => {
    child.on("exit", () => {
      cleanup();
      resolve();
    });
    child.on("error", () => {
      failed = true;
      cleanup();
      // Binary vanished or is not executable: fall back so the user still gets a page.
      openDefaultBrowser(url, plat);
      resolve();
    });
  });
  return {
    kind: "app",
    get failed() {
      return failed;
    },
    closed,
    close() {
      if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    },
  };
}
