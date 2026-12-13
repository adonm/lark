// Scoped /remote page: token auth, SSE state/capture streams, remote commands,
// the PWA manifest and icons, history, and byte-range WAV playback.
import { createReadStream, readFileSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LarkDb } from "./db.ts";
import type { RemoteSnapshot, Router } from "./router.ts";
import { CAPTURE_PAGE_SECONDS, type CaptureStore } from "./capture.ts";
import {
  REMOTE_COOKIE,
  REMOTE_PATH,
  type RemoteManager,
  type RemoteTokenScope,
} from "./remote.ts";
import type { PortraitManager } from "./portraits.ts";
import type { ModelConfigView, ModelSpecs } from "./opencode.ts";
import {
  REMOTE_CSP,
  assertIdle,
  boolean,
  cookieValue,
  fail,
  integer,
  okState,
  readJson,
  requiredText,
  sendBytes,
  sendError,
  sendJson,
  serveCachedAsset,
  text,
  type CachedAsset,
} from "./http_common.ts";

// Burst mutations (a turn updates recording, busy, messages and speech) share
// one SSE frame; 30 ms is below the page's perception threshold.
const REMOTE_PUSH_COALESCE_MS = 30;
const REMOTE_KEEPALIVE_MS = 15_000;

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const DEFAULT_REMOTE_DIR = resolve(HERE, "../../web/remote");

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

// The page template is static; cache it per path until its mtime or size changes.
const indexTemplates = new Map<string, { mtimeMs: number; size: number; text: string }>();

function remotePage(remoteDir: string, name: string, token: string): string {
  const file = join(remoteDir, "index.html");
  let index = "";
  try {
    const info = statSync(file);
    const cached = indexTemplates.get(file);
    if (cached === undefined || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      const fresh = { mtimeMs: info.mtimeMs, size: info.size, text: readFileSync(file, "utf8") };
      indexTemplates.set(file, fresh);
      index = fresh.text;
    } else {
      index = cached.text;
    }
  } catch {
    throw fail(500, "Remote page unavailable");
  }
  const encodedToken = encodeURIComponent(token);
  const escapedTokenHtml = token.replaceAll("&", "&amp;").replaceAll('"', "&#34;").replaceAll("<", "&lt;");
  const escapedName = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return index
    .replaceAll("{{TOKEN}}", () => encodedToken)
    .replaceAll("{{TOKEN_HTML}}", () => escapedTokenHtml)
    .replaceAll("{{NAME}}", () => escapedName);
}

function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw fail(400, "Invalid path encoding");
  }
}

function authToken(req: IncomingMessage, query: URL): string {
  const header = req.headers["x-lark-remote-token"];
  if (typeof header === "string" && header !== "") return header;
  const fromQuery = query.searchParams.get("token");
  if (fromQuery !== null && fromQuery !== "") return fromQuery;
  return cookieValue(req, REMOTE_COOKIE) ?? "";
}

function cursorFrom(raw: string): { beforeTs: number; beforeId: string } | undefined {
  if (raw === "") return undefined;
  let decoded: string;
  try {
    decoded = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    throw fail(400, "Invalid history cursor");
  }
  const index = decoded.indexOf(":");
  if (index <= 0) throw fail(400, "Invalid history cursor");
  const beforeTs = Number.parseInt(decoded.slice(0, index), 10);
  const beforeId = decoded.slice(index + 1);
  if (!Number.isInteger(beforeTs) || beforeId === "") throw fail(400, "Invalid history cursor");
  return { beforeTs, beforeId };
}

function snapshotKey(snapshot: RemoteSnapshot): string {
  return JSON.stringify(snapshot);
}

export interface RemoteRoutesOptions {
  db: LarkDb;
  router: Router;
  remote: RemoteManager;
  captures: CaptureStore;
  portraits?: PortraitManager;
  remoteDir?: string;
  models?: {
    get(): ModelConfigView;
    set(patch: Partial<ModelSpecs> & { reset?: boolean }): ModelConfigView;
  };
}

/** Build the /remote request handler around the shared admin state. */
export function createRemoteRoutes(options: RemoteRoutesOptions): {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>;
} {
  const { db, router, remote, captures } = options;
  const portraits = options.portraits;
  const modelsApi = options.models;
  const remoteDir = options.remoteDir ?? DEFAULT_REMOTE_DIR;

  function buildSnapshot(companionId: string): RemoteSnapshot {
    const snap = router.snapshot(companionId);
    if (modelsApi !== undefined) {
      const view = modelsApi.get();
      snap.models = {
        primary: view.primary,
        fallback: view.fallback,
        deep: view.deep,
        defaults: view.defaults,
      };
    }
    return snap;
  }
  // Bounded portrait sheet cache shared across companions so multi-companion
  // households do not thrash disk reads on every request.
  const portraitCache = new Map<string, CachedAsset>();
  const trimPortraitCache = (): void => {
    while (portraitCache.size > 32) {
      const oldest = portraitCache.keys().next().value;
      if (oldest === undefined) break;
      portraitCache.delete(oldest);
    }
  };

  async function handleRemote(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname;
    res.setHeader("referrer-policy", "no-referrer");
    const raw = authToken(req, url);
    const scope = remote.authorize(raw);
    if (scope === undefined) throw fail(401, "Unauthorized");

    if (path === REMOTE_PATH && req.method === "GET") {
      const companion = db.getCompanion(scope.companionId);
      const name = companion?.name ?? "Lark";
      const body = Buffer.from(remotePage(remoteDir, name, raw));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(body.length),
        "content-security-policy": REMOTE_CSP,
        "x-content-type-options": "nosniff",
        "set-cookie": `${REMOTE_COOKIE}=${encodeURIComponent(raw)}; Path=${REMOTE_PATH}; HttpOnly; Secure; SameSite=Lax`,
      });
      res.end(body);
      return;
    }

    if (path === `${REMOTE_PATH}/events` && req.method === "GET") {
      await streamEvents(req, res, scope, raw);
      return;
    }

    if (path.startsWith(`${REMOTE_PATH}/pwa/`)) {
      await servePwa(req, res, path, scope, raw);
      return;
    }

    if (path.startsWith(`${REMOTE_PATH}/api/`)) {
      await handleRemoteApi(req, res, path, scope);
      return;
    }
    throw fail(404, "Not found");
  }

  async function servePwa(_req: IncomingMessage, res: ServerResponse, path: string, scope: RemoteTokenScope, raw: string): Promise<void> {
    const companion = db.getCompanion(scope.companionId);
    if (path === `${REMOTE_PATH}/pwa/manifest.webmanifest`) {
      const manifest = {
        name: companion?.name ?? "Lark",
        short_name: companion?.name ?? "Lark",
        start_url: `${REMOTE_PATH}?token=${encodeURIComponent(raw)}`,
        scope: REMOTE_PATH,
        display: "standalone",
        background_color: "#6f5bd3",
        theme_color: "#6f5bd3",
        icons: [
          { src: `${REMOTE_PATH}/pwa/icon-192.png`, sizes: "192x192", type: "image/png", purpose: "any" },
          { src: `${REMOTE_PATH}/pwa/icon-512.png`, sizes: "512x512", type: "image/png", purpose: "any" },
        ],
      };
      sendBytes(res, 200, "application/manifest+json", Buffer.from(JSON.stringify(manifest)), {
        "content-security-policy": REMOTE_CSP,
      });
      return;
    }
    if (path === `${REMOTE_PATH}/pwa/icon-192.png` || path === `${REMOTE_PATH}/pwa/icon-512.png` || path === `${REMOTE_PATH}/pwa/maskable-512.png`) {
      const portraitDir = portraits?.dirFor(companion?.portraitId ?? "");
      if (portraitDir !== undefined) {
        try {
          serveCachedAsset(_req, res, {
            file: join(portraitDir, "sheet.png"),
            cache: portraitCache,
            kind: "image/png",
            headers: { "cache-control": "private, max-age=60", "content-security-policy": REMOTE_CSP },
            notFound: "No portrait",
            readNotFound: "No portrait",
          });
          trimPortraitCache();
          return;
        } catch {
          // Fall back to the 1px PNG when the portrait file is unavailable.
        }
      }
      sendBytes(res, 200, "image/png", ONE_PIXEL_PNG, { "content-security-policy": REMOTE_CSP });
      return;
    }
    throw fail(404, "Not found");
  }

  async function streamEvents(req: IncomingMessage, res: ServerResponse, scope: RemoteTokenScope, rawToken: string): Promise<void> {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 2000\n\n");
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribeRouter = (): void => undefined;
    let unsubscribeCaptures = (): void => undefined;
    let unsubscribeRevoke = (): void => undefined;
    let keep: ReturnType<typeof setInterval> | undefined;
    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (keep !== undefined) clearInterval(keep);
      unsubscribeRouter();
      unsubscribeCaptures();
      unsubscribeRevoke();
      res.end();
    };
    req.on("close", closeStream);
    const initial = buildSnapshot(scope.companionId);
    const send = (event: string, value: unknown): boolean => {
      if (closed) return false;
      res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
      return true;
    };
    if (!send("state", initial)) return;
    let key = snapshotKey(initial);
    const initialCapture = captures.status(scope.companionId);
    let captureKey = JSON.stringify(initialCapture);
    if (!send("capture", initialCapture)) return;

    const flush = (): void => {
      timer = undefined;
      if (closed) return;
      if (remote.authorize(rawToken) === undefined) {
        closeStream();
        return;
      }
      const snapshot = buildSnapshot(scope.companionId);
      const nextKey = snapshotKey(snapshot);
      if (nextKey !== key) {
        key = nextKey;
        if (!send("state", snapshot)) return;
      }
      const status = captures.status(scope.companionId);
      const nextCaptureKey = JSON.stringify(status);
      if (nextCaptureKey !== captureKey) {
        captureKey = nextCaptureKey;
        send("capture", status);
      }
    };
    const schedule = (): void => {
      if (closed || timer !== undefined) return;
      timer = setTimeout(flush, REMOTE_PUSH_COALESCE_MS);
      timer.unref?.();
    };
    unsubscribeRouter = router.subscribe(schedule);
    unsubscribeCaptures = captures.subscribe?.(schedule) ?? (() => undefined);
    unsubscribeRevoke = remote.subscribeRevoke?.(() => {
      if (remote.authorize(rawToken) === undefined) closeStream();
    }) ?? (() => undefined);
    // A slow safety net also refreshes capture countdowns, which tick without a
    // database mutation; real state changes never wait for it.
    keep = setInterval(() => {
      if (closed) return;
      if (remote.authorize(rawToken) === undefined) {
        closeStream();
        return;
      }
      res.write(": keep-alive\n\n");
      flush();
    }, REMOTE_KEEPALIVE_MS);
    keep.unref?.();
  }

  function servePortrait(req: IncomingMessage, res: ServerResponse, companionId: string): void {
    const companion = db.getCompanion(companionId);
    const dir = portraits?.dirFor(companion?.portraitId ?? "");
    if (dir === undefined) throw fail(404, "No portrait");
    serveCachedAsset(req, res, {
      file: join(dir, "sheet.png"),
      cache: portraitCache,
      kind: "image/png",
      headers: { "cache-control": "private, max-age=60" },
      notFound: "No portrait",
      readNotFound: "No portrait",
    });
    trimPortraitCache();
  }

  async function handleRemoteApi(req: IncomingMessage, res: ServerResponse, path: string, scope: RemoteTokenScope): Promise<void> {
    const method = req.method ?? "GET";
    const companionId = scope.companionId;
    const api = `${REMOTE_PATH}/api/`;
    const name = path.slice(api.length);
    if (name === "portrait" && method === "GET") {
      servePortrait(req, res, companionId);
      return;
    }
    if (name === "say" && method === "POST") {
      const body = await readJson(req);
      const message = requiredText(body.text, "text", 500, "Enter something to say");
      const delivered = await router.sayNow(companionId, message);
      if (!delivered) throw fail(409, "Device is offline");
      okState(res, router, companionId, "Said it.");
      return;
    }
    if (name === "broadcast" && method === "POST") {
      const body = await readJson(req);
      const message = requiredText(body.text, "text", 500, "Enter something to broadcast");
      const result = await router.broadcast(message);
      if (result.count === 0) throw fail(409, "No devices are online");
      sendJson(res, 200, {
        ok: true,
        message: `Announced to ${result.count} ${result.count === 1 ? "room" : "rooms"}.`,
        state: buildSnapshot(companionId),
      });
      return;
    }
    if (name === "models" && method === "POST") {
      if (modelsApi === undefined) throw fail(503, "Model configuration unavailable");
      const body = await readJson(req);
      const reset = body.reset === undefined ? false : boolean(body.reset, "reset");
      const patch: Partial<ModelSpecs> & { reset?: boolean } = reset ? { reset: true } : {};
      if (!reset) {
        if (body.primary !== undefined && body.primary !== "") patch.primary = text(body.primary, "primary", 160);
        if (body.fallback !== undefined && body.fallback !== "") patch.fallback = text(body.fallback, "fallback", 160);
        if (body.deep !== undefined && body.deep !== "") patch.deep = text(body.deep, "deep", 160);
        if (patch.primary === undefined && patch.fallback === undefined && patch.deep === undefined) {
          throw fail(400, "Provide primary, fallback, deep, or reset: true");
        }
      }
      try {
        modelsApi.set(patch);
      } catch (error) {
        throw fail(400, error instanceof Error ? error.message : String(error));
      }
      sendJson(res, 200, {
        ok: true,
        message: reset ? "Models reset to defaults." : "Models updated.",
        state: buildSnapshot(companionId),
      });
      return;
    }
    if (name === "volume" && method === "POST") {
      const body = await readJson(req);
      const terminal = requiredText(body.terminal, "terminal", 128, "Terminal is required");
      const owned = router.onlineTerminals(companionId).some((state) => state.id === terminal) || db.getTerminal(terminal)?.companionId === companionId;
      if (!owned) throw fail(403, "Terminal out of scope");
      router.setVolume(terminal, integer(body.volume, "volume"));
      okState(res, router, companionId, "Volume updated.");
      return;
    }
    if (name === "voice" && method === "POST") {
      const body = await readJson(req);
      await router.setVoice(companionId, text(body.voice, "voice", 64), true);
      okState(res, router, companionId, "Voice updated.");
      return;
    }
    if (name === "story/open" || name === "story/restart") {
      if (method !== "POST") throw fail(404, "Not found");
      const body = await readJson(req);
      const story = requiredText(body.story, "story", 64, "Missing story ID");
      const readAloud = body.read_aloud === undefined ? false : boolean(body.read_aloud, "read_aloud");
      if (name.endsWith("restart")) await router.restartStory(companionId, story, readAloud);
      else await router.openStory(companionId, story, false, readAloud);
      okState(
        res,
        router,
        companionId,
        readAloud ? "Reading aloud on device." : name.endsWith("restart") ? "Started over on device." : "Opened on device.",
      );
      return;
    }
    if (name === "history" && method === "GET") {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const channelRaw = url.searchParams.get("channel") ?? "all";
      if (!["all", "in_person", "deltachat"].includes(channelRaw)) throw fail(400, "Unknown history filter");
      const limit = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20));
      const q = (url.searchParams.get("q") ?? "").slice(0, 100);
      const cursor = cursorFrom(url.searchParams.get("cursor") ?? "");
      sendJson(res, 200, router.history(companionId, channelRaw as "all" | "in_person" | "deltachat", scope.contact, q, limit, cursor));
      return;
    }
    if (name === "capture" && method === "POST") {
      const body = await readJson(req);
      const seconds = body.seconds === undefined ? CAPTURE_PAGE_SECONDS : integer(body.seconds, "seconds");
      assertIdle(router, companionId);
      const started = await captures.start(companionId, seconds);
      sendJson(res, 200, started);
      return;
    }
    if (name === "captures" && method === "GET") {
      sendJson(res, 200, { captures: captures.list(companionId) });
      return;
    }
    if (name.startsWith("captures/")) {
      const rest = name.slice("captures/".length);
      if (rest.endsWith("/transcribe") && method === "POST") {
        const capture = decodeParam(rest.slice(0, -"/transcribe".length));
        sendJson(res, 200, await captures.transcribe(companionId, capture));
        return;
      }
      if (rest.endsWith(".wav") && method === "GET") {
        await serveCaptureWav(req, res, companionId, decodeParam(rest.slice(0, -4)));
        return;
      }
      if (method === "DELETE") {
        captures.remove(companionId, decodeParam(rest));
        res.writeHead(204).end();
        return;
      }
    }
    if (name === "revoke" && method === "POST") {
      await remote.revokeContact(companionId, scope.contact);
      res.setHeader("set-cookie", `${REMOTE_COOKIE}=; Path=${REMOTE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
      sendJson(res, 200, { ok: true, message: "Remote controls off." });
      return;
    }
    throw fail(404, "Not found");
  }

  async function serveCaptureWav(req: IncomingMessage, res: ServerResponse, companionId: string, capture: string): Promise<void> {
    let path: string;
    try {
      path = captures.resolvePath(companionId, capture);
    } catch (error) {
      sendError(res, error);
      return;
    }
    let info;
    try {
      info = statSync(path);
    } catch (error) {
      sendError(res, error);
      return;
    }
    const range = req.headers.range;
    if (range === undefined) {
      res.writeHead(200, {
        "content-type": "audio/wav",
        "content-length": String(info.size),
        "accept-ranges": "bytes",
        "x-content-type-options": "nosniff",
      });
      await new Promise<void>((resolveStream, rejectStream) => {
        const stream = createReadStream(path);
        stream.on("error", rejectStream);
        res.on("finish", resolveStream);
        res.on("close", resolveStream);
        stream.pipe(res);
      });
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (match === null || (match[1] === "" && match[2] === "") || info.size === 0) {
      res.writeHead(416, { "content-range": `bytes */${info.size}` }).end();
      return;
    }
    let start: number;
    let end: number;
    if (match[1] === "") {
      const suffix = Number.parseInt(match[2] ?? "", 10);
      if (!Number.isInteger(suffix) || suffix <= 0) {
        res.writeHead(416, { "content-range": `bytes */${info.size}` }).end();
        return;
      }
      start = Math.max(0, info.size - suffix);
      end = info.size - 1;
    } else {
      start = Number.parseInt(match[1] ?? "0", 10);
      end = match[2] === "" ? info.size - 1 : Math.min(info.size - 1, Number.parseInt(match[2] ?? "", 10));
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= info.size || start > end) {
      res.writeHead(416, { "content-range": `bytes */${info.size}` }).end();
      return;
    }
    // Read only the requested slice; capture WAVs can be tens of MB and media
    // players seek through them constantly.
    const length = end - start + 1;
    const body = Buffer.allocUnsafe(length);
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, "r");
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(body, offset, length - offset, start + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== length) throw fail(500, "Short read from capture");
    } finally {
      await handle?.close().catch(() => undefined);
    }
    res.writeHead(206, {
      "content-type": "audio/wav",
      "content-length": String(body.length),
      "content-range": `bytes ${start}-${end}/${info.size}`,
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
    });
    res.end(body);
  }

  return { handle: handleRemote };
}
