import {
  Command,
  ConnectionEvent,
  ConnectionStatus,
  DolphinConnection,
  SlpParser,
  SlpStream,
  SlpStreamEvent,
  SlpStreamMode,
} from "@slippi/slippi-js/node";
import type { LivePlayer, LiveSnapshotOk } from "../parser/live-snapshot";
import { resolvePlayerIdentity } from "../parser/player-identity";
import { liveTraceDisabled } from "./live-trace";

/**
 * Live game feed straight from the emulator's Slippi spectator server (ENet, default 127.0.0.1:51441).
 *
 * Slippi Dolphin streams the replay to disk while the game is played, so tailing the newest .slp works
 * there. Melee Unlocked instead keeps the replay in memory and writes the whole .slp in one go when the
 * game ends ("replay: recording written to … (N bytes, 1 ms)"), so the file-based live view only ever saw
 * finished games. Both emulators serve the same spectator protocol the Slippi Launcher uses, so we
 * subscribe to it and parse the event stream as it arrives. The file watcher stays as a fallback.
 *
 * Env: SPECTATOR_HOST (default 127.0.0.1), SPECTATOR_PORT (default 51441), SPECTATOR=0 to disable.
 */

export const HOST = process.env.SPECTATOR_HOST?.trim() || "127.0.0.1";
export const PORT = Number(process.env.SPECTATOR_PORT ?? 51441) || 51441;
const SUPERVISOR_MS = 2000;
/** A connect attempt that has not been answered after this long is dropped and retried. */
const CONNECT_TIMEOUT_MS = 5000;
/** Outside a game, re-handshake after this much silence to make sure the emulator is still there. */
const IDLE_RECHECK_MS = 20_000;
/** After this long without any data while "in game", treat the feed as stale (emulator froze/closed). */
const STALE_MS = 10_000;

export type SpectatorStatus = {
  enabled: boolean;
  host: string;
  port: number;
  connected: boolean;
  emulator: { nick: string | null; version: string | null } | null;
  /** A game's Game Start block has been received and its Game End has not. */
  inGame: boolean;
  lastDataAtMs: number | null;
  /** Connect attempts since the feed started (diagnostics). */
  attempts: number;
  lastAttemptAtMs: number | null;
  lastError: string | null;
  /** Times the connection worker was restarted (watchdog or Reconnect button). */
  restarts: number;
  /** Where the feed runs: an isolated worker (normal) or the main thread (fallback). */
  mode: "worker" | "inline";
};

function log(...args: unknown[]) {
  if (!liveTraceDisabled()) console.log("[spectator]", ...args);
}

export class SpectatorFeed {
  private conn: DolphinConnection | null = null;
  private stream = new SlpStream({ mode: SlpStreamMode.AUTO, suppressErrors: true });
  private parser = new SlpParser();
  private hasGame = false;
  private gameEnded = false;
  private startedAtIso: string | null = null;
  private lastDataAtMs: number | null = null;
  /** Last time anything (handshake, game data, start/end) arrived on the current connection. */
  private lastActivityAtMs = 0;
  private attemptStartedAtMs = 0;
  private supervisor: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private connected = false;
  private everConnected = false;
  private emulator: { nick: string | null; version: string | null } | null = null;
  private attempts = 0;
  private lastError: string | null = null;

  constructor(private readonly host: string, private readonly port: number) {
    this.stream.on(SlpStreamEvent.COMMAND, ({ command, payload }) => {
      if (command === Command.MESSAGE_SIZES) {
        // Every game starts with the Event Payloads command: reset per-game state.
        this.parser.reset();
        this.hasGame = true;
        this.gameEnded = false;
        this.startedAtIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
        return;
      }
      try {
        this.parser.handleCommand(command, payload);
      } catch {
        // Malformed / partial event — keep the feed alive.
      }
      if (command === Command.GAME_START) log("game start");
      if (command === Command.GAME_END) {
        this.gameEnded = true;
        log("game end");
      }
    });
  }

  /**
   * Keeps the feed attached to the emulator for as long as the app runs, no matter how often the
   * emulator is opened/closed. ENet's own disconnect events are not reliable enough for that (a failed
   * connect takes ~30 s to report and a vanished server can leave the client stuck), so a supervisor
   * tick decides on its own when to throw the connection away and start a new one.
   */
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnect();
    this.supervisor = setInterval(() => this.tick(), SUPERVISOR_MS);
  }

  stop() {
    this.stopped = true;
    if (this.supervisor) clearInterval(this.supervisor);
    this.supervisor = null;
    this.teardown();
  }

  private tick() {
    try {
      this.tickInner();
    } catch (err) {
      // Never let one bad tick stop the supervisor: drop the connection and retry next tick.
      this.lastError = `tick: ${err instanceof Error ? err.message : String(err)}`;
      try {
        this.teardown();
      } catch {
        this.conn = null;
      }
    }
  }

  private tickInner() {
    if (this.stopped) return;
    const now = Date.now();
    if (!this.conn) return this.reconnect();
    if (!this.connected) {
      // Emulator not (yet) answering: retry with a fresh socket.
      if (now - this.attemptStartedAtMs > CONNECT_TIMEOUT_MS) {
        if (this.everConnected) log(`emulator closed — waiting for it on ${this.host}:${this.port}`);
        this.everConnected = false;
        this.reconnect();
      }
      return;
    }
    // Connected. During a game data arrives every frame; silence means the emulator froze or closed.
    // Outside a game the server is quiet, so periodically re-handshake to prove it is still there
    // (and to pick up a restarted emulator, which would not know our old session).
    const silentMs = now - this.lastActivityAtMs;
    const inGame = this.hasGame && !this.gameEnded;
    if (silentMs > (inGame ? STALE_MS : IDLE_RECHECK_MS)) this.reconnect();
  }

  private teardown() {
    const conn = this.conn;
    this.conn = null;
    this.connected = false;
    this.emulator = null;
    // A new connection replays the current game from its start (cursor 0), so drop partial state.
    this.stream.restart();
    this.hasGame = false;
    this.gameEnded = false;
    if (!conn) return;
    try {
      const raw = conn as unknown as {
        removeAllListeners?: () => void;
        peer?: { disconnectNow?: () => void; removeAllListeners?: () => void };
        destroyClient?: () => void;
      };
      raw.removeAllListeners?.();
      // Detach the peer's listeners first: enet reports a dropped pending connect as an error otherwise.
      raw.peer?.removeAllListeners?.();
      raw.peer?.disconnectNow?.();
      raw.destroyClient?.();
    } catch {
      // already gone
    }
  }

  private reconnect() {
    this.teardown();
    if (this.stopped) return;
    const conn = new DolphinConnection();
    this.conn = conn;
    this.attemptStartedAtMs = Date.now();
    this.attempts++;

    conn.on(ConnectionEvent.STATUS_CHANGE, (status) => {
      if (this.conn !== conn) return;
      if (status === ConnectionStatus.CONNECTED) {
        this.lastActivityAtMs = Date.now();
        if (!this.connected && !this.everConnected) log(`connected to ${this.host}:${this.port}`);
        this.connected = true;
        this.everConnected = true;
      } else if (status === ConnectionStatus.DISCONNECTED) {
        // Let the supervisor start a new attempt on its next tick.
        this.teardown();
      }
    });
    conn.on(ConnectionEvent.HANDSHAKE, (details) => {
      if (this.conn !== conn) return;
      this.lastActivityAtMs = Date.now();
      const emu = { nick: details.consoleNick || null, version: details.version || null };
      if (!this.emulator) log("handshake", emu);
      this.emulator = emu;
    });
    conn.on(ConnectionEvent.MESSAGE, () => {
      if (this.conn === conn) this.lastActivityAtMs = Date.now();
    });
    conn.on(ConnectionEvent.DATA, (data) => {
      if (this.conn !== conn) return;
      this.lastActivityAtMs = this.lastDataAtMs = Date.now();
      try {
        this.stream.process(data);
      } catch {
        // suppressErrors is on; just in case
      }
    });
    conn.on(ConnectionEvent.ERROR, () => {
      // Cursor mismatches etc. — the stream keeps going.
    });

    conn.connect(this.host, this.port).catch((err) => {
      if (this.conn !== conn) return;
      this.lastError = err instanceof Error ? err.message : String(err);
      log("connect failed:", this.lastError);
      this.teardown();
    });
  }

  status(): SpectatorStatus {
    return {
      enabled: true,
      host: this.host,
      port: this.port,
      connected: this.connected,
      emulator: this.emulator,
      inGame: this.isInGame(),
      lastDataAtMs: this.lastDataAtMs,
      attempts: this.attempts,
      lastAttemptAtMs: this.attemptStartedAtMs || null,
      lastError: this.lastError,
      restarts: 0,
      mode: "inline",
    };
  }

  private isInGame(): boolean {
    if (!this.connected || !this.hasGame || this.gameEnded) return false;
    if (!this.parser.getSettings()) return false;
    if (this.lastDataAtMs != null && Date.now() - this.lastDataAtMs > STALE_MS) return false;
    return true;
  }

  /** Snapshot of the game in progress, shaped like the file-based live snapshot. */
  snapshot(): LiveSnapshotOk | null {
    if (!this.isInGame()) return null;
    const settings = this.parser.getSettings();
    if (!settings) return null;

    const endStocks = new Map<number, number>();
    const percent = new Map<number, number>();
    const latest = this.parser.getLatestFrame();
    for (const [idx, fd] of Object.entries(latest?.players ?? {})) {
      const post = (fd as { post?: { stocksRemaining?: number | null; percent?: number | null } } | undefined)?.post;
      if (typeof post?.stocksRemaining === "number") endStocks.set(Number(idx), post.stocksRemaining);
      if (typeof post?.percent === "number") percent.set(Number(idx), post.percent);
    }

    const players: LivePlayer[] = (settings.players ?? []).map((p) => {
      const { displayName, connectCode } = resolvePlayerIdentity(p, null);
      return {
        port: p.playerIndex,
        characterId: p.characterId ?? null,
        characterColor: p.characterColor ?? null,
        displayName,
        connectCode,
        startStocks: p.startStocks ?? null,
        endStocks: endStocks.get(p.playerIndex) ?? null,
        percent: percent.get(p.playerIndex) ?? null,
      };
    });

    return {
      ok: true,
      filePath: `spectator://${this.host}:${this.port}`,
      gameEnded: false,
      game: {
        stageId: settings.stageId ?? null,
        // Same meaning as metadata.lastFrame in a finished replay (frame index, starts at -123).
        durationFrames: Math.max(0, this.parser.getLatestFrameNumber()),
        platform: "dolphin",
        slpVersion: settings.slpVersion ?? null,
        isTeams: settings.isTeams ?? false,
        playedAt: this.startedAtIso,
      },
      players,
    };
  }
}
