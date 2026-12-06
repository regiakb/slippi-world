/**
 * Live game feed straight from the emulator's Slippi spectator server (ENet, default 127.0.0.1:51441):
 * Melee Unlocked writes the .slp only when the game ends, Slippi Dolphin serves the same feed.
 *
 * The connection runs in a worker (spectator.worker.ts). This module keeps the latest state it reports
 * and supervises it: if the worker stops reporting, or stays disconnected without making new attempts,
 * it is terminated and replaced. restartSpectatorFeed() does the same on demand (Live "Reconnect" button).
 * If workers are unavailable the feed runs on the main thread instead.
 *
 * Env: SPECTATOR_HOST (default 127.0.0.1), SPECTATOR_PORT (default 51441), SPECTATOR=0 to disable.
 */
import type { LiveSnapshotOk } from "../parser/live-snapshot";
import { liveTraceDisabled } from "./live-trace";
import { HOST, PORT, SpectatorFeed, type SpectatorStatus } from "./spectator-feed";
import { workerUrl } from "../worker-url";

export type { SpectatorStatus } from "./spectator-feed";

const WATCHDOG_MS = 3000;
/** Worker silent for this long → assume it is wedged. */
const HEARTBEAT_TIMEOUT_MS = 10_000;
/** Disconnected and no new connect attempt for this long → the retry loop is stuck. */
const STUCK_ATTEMPT_MS = 20_000;
/** A reported snapshot older than this is not shown as live. */
const SNAPSHOT_MAX_AGE_MS = 3000;

type WorkerState = { at: number; status: SpectatorStatus; snapshot: LiveSnapshotOk | null };

let worker: Worker | null = null;
let inlineFeed: SpectatorFeed | null = null;
let state: WorkerState | null = null;
let startedAtMs = 0;
let restarts = 0;
let lastRestartReason: string | null = null;
let watchdog: ReturnType<typeof setInterval> | null = null;
let workersUnavailable = false;
/** Worker spawns in a row that died before their first report; after a few, run the feed inline. */
let failedSpawns = 0;

function log(...args: unknown[]) {
  if (!liveTraceDisabled()) console.log("[spectator]", ...args);
}

function spectatorDisabled(): boolean {
  const v = (process.env.SPECTATOR ?? "1").toLowerCase();
  return v === "0" || v === "false" || v === "off";
}

function spawn() {
  state = null;
  startedAtMs = Date.now();
  if (!workersUnavailable) {
    try {
      const w = new Worker(workerUrl("live/spectator.worker.ts"), { type: "module" });
      w.onmessage = (ev: MessageEvent<{ type: string } & Partial<WorkerState> & { error?: string }>) => {
        if (worker !== w) return;
        if (ev.data?.type === "state" && ev.data.status) {
          failedSpawns = 0;
          state = { at: Date.now(), status: ev.data.status, snapshot: ev.data.snapshot ?? null };
        }
      };
      w.onerror = (ev) => {
        if (worker !== w) return;
        lastRestartReason = `worker error: ${(ev as ErrorEvent).message ?? "unknown"}`;
        log(lastRestartReason);
        if (!state && ++failedSpawns >= 3) {
          workersUnavailable = true;
          log("worker keeps failing to start; running the live feed on the main thread");
        }
        // The watchdog will replace it.
        state = null;
        startedAtMs = 0;
      };
      worker = w;
      return;
    } catch (err) {
      workersUnavailable = true;
      log("workers unavailable, running the feed on the main thread:", err instanceof Error ? err.message : err);
    }
  }
  inlineFeed = new SpectatorFeed(HOST, PORT);
  inlineFeed.start();
}

function kill() {
  const w = worker;
  worker = null;
  if (w) {
    try {
      w.postMessage({ type: "stop" });
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }, 300);
  }
  inlineFeed?.stop();
  inlineFeed = null;
  state = null;
}

function currentStatus(): SpectatorStatus | null {
  if (inlineFeed) return inlineFeed.status();
  return state?.status ?? null;
}

function watchdogTick() {
  if (!worker && !inlineFeed) return restartSpectatorFeed("not running");
  if (inlineFeed) {
    const st = inlineFeed.status();
    if (!st.connected && st.lastAttemptAtMs != null && Date.now() - st.lastAttemptAtMs > STUCK_ATTEMPT_MS) {
      restartSpectatorFeed("retry loop stuck");
    }
    return;
  }
  const now = Date.now();
  const lastBeat = state?.at ?? startedAtMs;
  if (now - lastBeat > HEARTBEAT_TIMEOUT_MS) return restartSpectatorFeed("worker not responding");
  const st = state?.status;
  if (st && !st.connected && st.lastAttemptAtMs != null && now - st.lastAttemptAtMs > STUCK_ATTEMPT_MS) {
    restartSpectatorFeed("retry loop stuck");
  }
}

export function startSpectatorFeed() {
  if (spectatorDisabled() || watchdog) return;
  spawn();
  watchdog = setInterval(watchdogTick, WATCHDOG_MS);
  log(`listening for a Slippi spectator server on ${HOST}:${PORT} (Melee Unlocked / Slippi Dolphin)`);
}

export function stopSpectatorFeed() {
  if (watchdog) clearInterval(watchdog);
  watchdog = null;
  kill();
}

/** Throw away the connection (and its ENet instance) and start a fresh one. */
export function restartSpectatorFeed(reason = "manual") {
  if (spectatorDisabled()) return;
  restarts++;
  lastRestartReason = reason;
  log(`restarting live feed (${reason})`);
  kill();
  spawn();
  if (!watchdog) watchdog = setInterval(watchdogTick, WATCHDOG_MS);
}

export function getSpectatorStatus(): SpectatorStatus & { lastRestartReason: string | null } {
  const base: SpectatorStatus = currentStatus() ?? {
    enabled: !spectatorDisabled(),
    host: HOST,
    port: PORT,
    connected: false,
    emulator: null,
    inGame: false,
    lastDataAtMs: null,
    attempts: 0,
    lastAttemptAtMs: null,
    lastError: null,
    restarts: 0,
    mode: "worker",
  };
  return { ...base, restarts, mode: inlineFeed ? "inline" : "worker", lastRestartReason };
}

export function getSpectatorSnapshot(): LiveSnapshotOk | null {
  if (inlineFeed) return inlineFeed.snapshot();
  if (!state || Date.now() - state.at > SNAPSHOT_MAX_AGE_MS) return null;
  return state.snapshot;
}
