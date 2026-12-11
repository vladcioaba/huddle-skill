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
// macOS: a binary spawned from a background process (Claude Code's Bash tool)
// starts behind the terminal. Launching through LaunchServices (`open -n -a`)
// activates the new instance so the form pops in front; its pid is then found
// by the unique --user-data-dir. Closing the last window does not quit a Mac
// app, so the session also listens for the page's pagehide beacon and kills
// the leftover instance (see session.js).
//
// Override the binary with config `ui.browser_cmd` or env HUDDLE_BROWSER.

import { spawn, execFile } from "node:child_process";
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

/** ".../Google Chrome.app/Contents/MacOS/Google Chrome" → ".../Google Chrome.app" */
export function macBundleOf(bin) {
  const m = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(bin ?? "");
  return m ? m[1] : null;
}

/** Pid of the main browser process started with this profile, from `ps` output. */
export function pidFromPs(psOutput, bin, profileDir) {
  for (const line of psOutput.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && m[2].startsWith(`${bin} `) && m[2].includes(`--user-data-dir=${profileDir}`)) return Number(m[1]);
  }
  return null;
}

const psList = () =>
  new Promise((res) => execFile("ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 8 << 20 }, (e, out) => res(e ? "" : out)));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** macOS: launch via LaunchServices so the window is activated in front. */
function openMacApp(url, bin, bundle, opts, plat) {
  const profileDir = mkdtempSync(join(tmpdir(), "huddle-window-"));
  const cleanup = () => {
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* tmp cleaner gets it */
    }
  };
  let pid = null;
  let failed = false;
  let closeRequested = false;
  const launcher = spawn("open", ["-n", "-a", bundle, "--args", ...appArgs(url, { ...opts, profileDir, plat })], {
    stdio: "ignore",
  });
  const closed = new Promise((resolve) => {
    const giveUp = () => {
      failed = true;
      cleanup();
      openDefaultBrowser(url, plat);
      resolve();
    };
    launcher.on("error", giveUp);
    launcher.on("exit", async (code) => {
      if (code !== 0) return giveUp();
      // `open` returns once launched; find the instance it started.
      for (let i = 0; i < 50 && pid === null; i++) {
        pid = pidFromPs(await psList(), bin, profileDir);
        if (pid === null) await new Promise((r) => setTimeout(r, 200));
      }
      if (pid === null) return; // untracked: the page heartbeat still ends the session
      if (closeRequested) process.kill(pid, "SIGTERM");
      const poll = setInterval(() => {
        if (alive(pid)) return;
        clearInterval(poll);
        cleanup();
        resolve();
      }, 500);
    });
  });
  return {
    kind: "app",
    get failed() {
      return failed;
    },
    closed,
    close() {
      closeRequested = true;
      if (pid !== null && alive(pid)) process.kill(pid, "SIGTERM");
    },
  };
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

  const bundle = plat === "darwin" ? macBundleOf(bin) : null;
  if (bundle) return openMacApp(url, bin, bundle, opts, plat);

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
