/**
 * URL of a worker entrypoint that works both from source (`bun src/index.ts`) and inside a
 * `bun build --compile` binary. In a binary the extra entrypoints are embedded next to the main bundle
 * (`/$bunfs/root/` on Linux/macOS, `B:/~BUN/root/` on Windows) as `<dir relative to src>/<name>.js`,
 * and the main bundle itself sits at that root.
 *
 * @param fromSrc path relative to src/, e.g. "live/spectator.worker.ts"
 */
export function workerUrl(fromSrc: string): string {
  if (/\$bunfs|~BUN/.test(import.meta.url)) {
    return new URL(`./${fromSrc.replace(/\.ts$/, ".js")}`, import.meta.url).href;
  }
  return new URL(`./${fromSrc}`, import.meta.url).href;
}
