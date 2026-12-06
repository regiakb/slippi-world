/**
 * Runs the spectator connection (ENet) in its own isolate. The ENet library is an emscripten build with
 * global state; if it ever wedges, the main thread terminates this worker and starts a clean one.
 * Posts its state to the main thread every 500 ms (also serves as a heartbeat).
 */
import { HOST, PORT, SpectatorFeed } from "./spectator-feed";

declare const self: Worker;

const feed = new SpectatorFeed(HOST, PORT);
feed.start();

function post() {
  try {
    self.postMessage({ type: "state", at: Date.now(), status: feed.status(), snapshot: feed.snapshot() });
  } catch (err) {
    self.postMessage({ type: "error", at: Date.now(), error: err instanceof Error ? err.message : String(err) });
  }
}

setInterval(post, 500);
post();

self.onmessage = (ev: MessageEvent<{ type: string }>) => {
  if (ev.data?.type === "stop") {
    feed.stop();
    process.exit(0);
  }
};
