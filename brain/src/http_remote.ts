// Scoped /remote page: token auth, SSE state/capture streams, remote commands,
// the PWA manifest and icons, history, and byte-range WAV playback.
import { readFileSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VersionConflictError, type LarkDb } from "./db.ts";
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
import type { RecurKind, TimerScheduler } from "./timers.ts";
import { errMessage } from "./util.ts";
import {
  REMOTE_CSP,
  assertIdle,
  cookieValue,
  fail,
  integer,
  isJsonContentType,
  optionalText,
  parseModelPatch,
  readJson,
  requiredText,
  sendBytes,
  sendError,
  sendJson,
  serveCachedAsset,
  streamFile,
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

function authToken(req: IncomingMessage, query: URL, headerOnly = false): string {
  const header = req.headers["x-lark-remote-token"];
  if (typeof header === "string" && header !== "") return header;
  if (headerOnly) return "";
  const fromQuery = query.searchParams.get("token");
  if (fromQuery !== null && fromQuery !== "") return fromQuery;
  return cookieValue(req, REMOTE_COOKIE) ?? "";
}

function isSecureRequest(req: IncomingMessage): boolean {
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https") return true;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

function remoteCookieHeader(req: IncomingMessage, value: string, maxAge?: number): string {
  const parts = [`${REMOTE_COOKIE}=${value}`, `Path=${REMOTE_PATH}`];
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  parts.push("HttpOnly");
  if (isSecureRequest(req)) parts.push("Secure");
  parts.push("SameSite=Lax");
  return parts.join("; ");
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

export interface RemoteMutationContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly scope: RemoteTokenScope;
  readonly companionId: string;
  readonly name: string;
}

export type RemoteMutationHandler = (ctx: RemoteMutationContext) => Promise<void>;

interface RemoteMutationRoute {
  readonly match: (name: string, method: string) => boolean;
  readonly handle: RemoteMutationHandler;
}

export interface RemoteRoutesOptions {
  db: LarkDb;
  router: Router;
  remote: RemoteManager;
  captures: CaptureStore;
  timers?: TimerScheduler;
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
  const timers = options.timers;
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

  function authorizeRead(req: IncomingMessage, url: URL): { raw: string; scope: RemoteTokenScope } {
    const raw = authToken(req, url, false);
    const scope = remote.authorize(raw);
    if (scope === undefined) throw fail(401, "Unauthorized");
    return { raw, scope };
  }

  /** Centralized CSRF guard for all mutating /remote/api/* requests: header-only token + JSON Content-Type. */
  function enforceRemoteMutation(req: IncomingMessage, url: URL): RemoteTokenScope {
    const raw = authToken(req, url, true);
    const scope = remote.authorize(raw);
    if (scope === undefined) throw fail(401, "Unauthorized");
    const ct = req.headers["content-type"];
    if (ct !== undefined && !isJsonContentType(ct)) {
      throw fail(415, "Unsupported media type; expected application/json");
    }
    return scope;
  }

  async function handleRemote(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname;
    const method = req.method ?? "GET";
    res.setHeader("referrer-policy", "no-referrer");

    if (path.startsWith(`${REMOTE_PATH}/api/`)) {
      await handleRemoteApi(req, res, url, path);
      return;
    }

    const { raw, scope } = authorizeRead(req, url);

    if (path === REMOTE_PATH && method === "GET") {
      const companion = db.getCompanion(scope.companionId);
      const name = companion?.name ?? "Lark";
      const body = Buffer.from(remotePage(remoteDir, name, raw));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(body.length),
        "content-security-policy": REMOTE_CSP,
        "x-content-type-options": "nosniff",
        "set-cookie": remoteCookieHeader(req, encodeURIComponent(raw)),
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
      try {
        servePortrait(_req, res, scope.companionId, { "content-security-policy": REMOTE_CSP });
        return;
      } catch {
        // Fall back to the 1px PNG when the portrait file is unavailable.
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

  function servePortrait(
    req: IncomingMessage,
    res: ServerResponse,
    companionId: string,
    extraHeaders: Record<string, string> = {},
  ): void {
    const companion = db.getCompanion(companionId);
    const dir = portraits?.dirFor(companion?.portraitId ?? "");
    if (dir === undefined) throw fail(404, "No portrait");
    serveCachedAsset(req, res, {
      file: join(dir, "sheet.png"),
      cache: portraitCache,
      kind: "image/png",
      headers: { "cache-control": "private, max-age=60", ...extraHeaders },
      notFound: "No portrait",
      readNotFound: "No portrait",
    });
    trimPortraitCache();
  }

  function okState(res: ServerResponse, companionId: string, message: string): void {
    sendJson(res, 200, { ok: true, message, state: buildSnapshot(companionId) });
  }

  async function handleRemoteApi(req: IncomingMessage, res: ServerResponse, url: URL, path: string): Promise<void> {
    const method = req.method ?? "GET";
    const api = `${REMOTE_PATH}/api/`;
    const name = path.slice(api.length);

    if (method === "GET" || method === "HEAD") {
      const { scope } = authorizeRead(req, url);
      if (method !== "GET") throw fail(404, "Not found");
      const companionId = scope.companionId;
      if (name === "portrait") {
        servePortrait(req, res, companionId);
        return;
      }
      if (name === "history") {
        const channelRaw = url.searchParams.get("channel") ?? "all";
        if (!["all", "in_person", "deltachat"].includes(channelRaw)) throw fail(400, "Unknown history filter");
        const limit = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20));
        const q = (url.searchParams.get("q") ?? "").slice(0, 100);
        const cursor = cursorFrom(url.searchParams.get("cursor") ?? "");
        sendJson(res, 200, router.history(companionId, channelRaw as "all" | "in_person" | "deltachat", scope.contact, q, limit, cursor));
        return;
      }
      if (name === "captures") {
        sendJson(res, 200, { captures: captures.list(companionId) });
        return;
      }
      if (name.startsWith("captures/") && name.endsWith(".wav")) {
        const rest = name.slice("captures/".length);
        await serveCaptureWav(req, res, companionId, decodeParam(rest.slice(0, -4)));
        return;
      }
      throw fail(404, "Not found");
    }

    // Every non-GET/HEAD /remote/api/* endpoint MUST pass through the single CSRF guard.
    const scope = enforceRemoteMutation(req, url);
    const handler = matchRemoteMutation(name, method);
    if (handler === undefined) throw fail(404, "Not found");
    await handler({ req, res, scope, companionId: scope.companionId, name });
  }

  // Declarative mutation route table; every handler is invoked strictly after enforceRemoteMutation.
  const REMOTE_MUTATIONS: readonly RemoteMutationRoute[] = [
    {
      match: (name, method) => name === "say" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        const body = await readJson(req);
        const message = requiredText(body.text, "text", 500, "Enter something to say");
        const delivered = await router.sayNow(companionId, message);
        if (!delivered) throw fail(409, "Device is offline");
        okState(res, companionId, "Said it.");
      },
    },
    {
      match: (name, method) => name === "broadcast" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        const body = await readJson(req);
        const message = requiredText(body.text, "text", 500, "Enter something to broadcast");
        const result = await router.broadcast(message);
        if (result.count === 0) throw fail(409, "No devices are online");
        okState(res, companionId, `Announced to ${result.count} ${result.count === 1 ? "room" : "rooms"}.`);
      },
    },
    {
      match: (name, method) => name === "intercom" && method === "POST",
      handle: async ({ req, res, scope, companionId }) => {
        const body = await readJson(req);
        const message = requiredText(body.text, "text", 500, "Enter a message to send");
        const to = optionalText(body.to, "to", 128)?.trim() || companionId;
        const fromLabel = scope.contactName.trim() || "Remote";
        const result = await router.deliverIntercom({ fromLabel, target: to, message });
        if (!result.matched) throw fail(404, "Target companion not found");
        if (result.count === 0) {
          throw fail(409, to.toLowerCase() === "all" ? "No devices are online" : `${result.targetLabel} is offline`);
        }
        const msg =
          to.toLowerCase() === "all"
            ? `Announced to ${result.count} ${result.count === 1 ? "room" : "rooms"}.`
            : `Sent to ${result.targetLabel}.`;
        okState(res, companionId, msg);
      },
    },
    {
      match: (name, method) => name === "owner" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        const body = await readJson(req);
        const requested = optionalText(body.companion_id, "companion_id", 64)?.trim().toLowerCase();
        if (requested !== undefined && requested !== "" && requested !== companionId) {
          throw fail(403, "Companion out of scope");
        }
        const ownerName = text(body.owner_name, "owner_name", 80).trim();
        const saved = db.patchCompanion(companionId, { ownerName });
        if (saved === undefined) throw fail(404, "Companion not found");
        await router.refreshCompanion(companionId);
        okState(res, companionId, ownerName === "" ? "Owner name cleared." : `Primary user set to ${ownerName}.`);
      },
    },
    {
      match: (name, method) => name === "timers" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        if (timers === undefined) throw fail(503, "Timers unavailable");
        const body = await readJson(req);
        const label = optionalText(body.label, "label", 60);
        const say = optionalText(body.say, "say", 600);
        const chime = optionalText(body.chime, "chime", 32);
        const at = optionalText(body.at, "at", 64);
        const recur = optionalText(body.recur, "recur", 16) as RecurKind | undefined;
        let inSeconds: number | undefined;
        if (body.in_seconds !== undefined) {
          if (typeof body.in_seconds !== "number" || !Number.isFinite(body.in_seconds)) {
            throw fail(400, "in_seconds must be a number");
          }
          inSeconds = body.in_seconds;
        }
        const created = timers.set({
          companionId,
          ...(inSeconds === undefined ? {} : { inSeconds }),
          ...(at === undefined ? {} : { at }),
          ...(label === undefined ? {} : { label }),
          ...(say === undefined ? {} : { say }),
          ...(chime === undefined ? {} : { chime }),
          ...(recur === undefined ? {} : { recur }),
        });
        router.notify();
        sendJson(res, 200, { ok: true, message: "Timer set.", timer: created, state: buildSnapshot(companionId) });
      },
    },
    {
      match: (name, method) => name.startsWith("timers/") && method === "DELETE",
      handle: async ({ res, companionId, name }) => {
        if (timers === undefined) throw fail(503, "Timers unavailable");
        const id = decodeParam(name.slice("timers/".length));
        if (id === "" || id.includes("/")) throw fail(400, "Invalid timer ID");
        timers.cancel(companionId, { id });
        router.notify();
        sendJson(res, 200, { ok: true, message: "Timer cancelled.", state: buildSnapshot(companionId) });
      },
    },
    {
      match: (name, method) => name === "memories" && method === "POST",
      handle: async ({ req, res, scope, companionId }) => {
        const body = await readJson(req);
        const rawScope = optionalText(body.scope, "scope", 64)?.trim() || `companion:${companionId}`;
        const lowerScope = rawScope.toLowerCase();
        const resolvedScope =
          lowerScope === "shared" || lowerScope === "family" || lowerScope === "household"
            ? "shared"
            : lowerScope === "companion" || lowerScope === "mine"
              ? `companion:${companionId}`
              : rawScope;
        if (resolvedScope !== "shared" && resolvedScope !== `companion:${companionId}`) {
          throw fail(403, "Memory scope out of bounds");
        }
        const key = requiredText(body.key, "key", 128, "Key is required");
        if (body.value === undefined) throw fail(400, "value is required");
        if (Buffer.byteLength(JSON.stringify(body.value), "utf8") > 16_384) throw fail(400, "value is too large");
        const op = optionalText(body.op, "op", 16)?.trim().toLowerCase() || "set";
        if (op !== "set" && op !== "append" && op !== "remove") throw fail(400, "Unknown memory op");
        const expectedVersion = body.expected_version === undefined ? undefined : integer(body.expected_version, "expected_version");
        const updatedBy = scope.contactName.trim() || scope.contact;
        try {
          if (op === "remove") {
            const result = db.removeMemoryItem({
              scope: resolvedScope,
              key,
              value: body.value,
              updatedBy,
              ...(expectedVersion === undefined ? {} : { expectedVersion }),
            });
            router.notify();
            sendJson(res, 200, {
              ok: true,
              message: result.removed > 0 ? "Item removed." : "Item not found.",
              removed: result.removed,
              ...(result.row === undefined ? {} : { memory: result.row }),
              state: buildSnapshot(companionId),
            });
            return;
          }
          const saved = op === "append"
            ? db.appendMemory({
                scope: resolvedScope,
                key,
                value: body.value,
                updatedBy,
                maxBytes: 16_384,
                ...(expectedVersion === undefined ? {} : { expectedVersion }),
              })
            : db.putMemory({
                scope: resolvedScope,
                key,
                value: body.value,
                updatedBy,
                ...(expectedVersion === undefined ? {} : { expectedVersion }),
              });
          router.notify();
          sendJson(res, 200, { ok: true, message: "Memory saved.", memory: saved, state: buildSnapshot(companionId) });
        } catch (error) {
          if (error instanceof VersionConflictError) throw fail(409, errMessage(error));
          throw fail(400, errMessage(error));
        }
      },
    },
    {
      match: (name, method) => name.startsWith("memories/") && method === "DELETE",
      handle: async ({ res, companionId, name }) => {
        const rest = name.slice("memories/".length);
        const slash = rest.indexOf("/");
        if (slash <= 0 || slash === rest.length - 1) throw fail(400, "Expected scope and key");
        const rawScope = decodeParam(rest.slice(0, slash));
        const key = decodeParam(rest.slice(slash + 1));
        const lowerScope = rawScope.toLowerCase();
        const resolvedScope =
          lowerScope === "shared" || lowerScope === "family" || lowerScope === "household"
            ? "shared"
            : lowerScope === "companion" || lowerScope === "mine"
              ? `companion:${companionId}`
              : rawScope;
        if (resolvedScope !== "shared" && resolvedScope !== `companion:${companionId}`) {
          throw fail(403, "Memory scope out of bounds");
        }
        if (key.trim() === "") throw fail(400, "Key is required");
        db.deleteMemory(resolvedScope, key);
        router.notify();
        sendJson(res, 200, { ok: true, message: "Memory deleted.", state: buildSnapshot(companionId) });
      },
    },
    {
      match: (name, method) => name === "models" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        if (modelsApi === undefined) throw fail(503, "Model configuration unavailable");
        const patch = parseModelPatch(await readJson(req), true);
        try {
          modelsApi.set(patch);
        } catch (error) {
          throw fail(400, errMessage(error));
        }
        router.notify();
        okState(res, companionId, patch.reset ? "Models reset to defaults." : "Models updated.");
      },
    },
    {
      match: (name, method) => name === "volume" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        const body = await readJson(req);
        const terminal = requiredText(body.terminal, "terminal", 128, "Terminal is required");
        const owned = router.onlineTerminals(companionId).some((state) => state.id === terminal) || db.getTerminal(terminal)?.companionId === companionId;
        if (!owned) throw fail(403, "Terminal out of scope");
        router.setVolume(terminal, integer(body.volume, "volume"));
        okState(res, companionId, "Volume updated.");
      },
    },
    {
      match: (name, method) => name === "voice" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        const body = await readJson(req);
        await router.setVoice(companionId, text(body.voice, "voice", 64), true);
        okState(res, companionId, "Voice updated.");
      },
    },
    {
      match: (name, method) => name === "capture" && method === "POST",
      handle: async ({ req, res, companionId }) => {
        const body = await readJson(req);
        const seconds = body.seconds === undefined ? CAPTURE_PAGE_SECONDS : integer(body.seconds, "seconds");
        assertIdle(router, companionId);
        const started = await captures.start(companionId, seconds);
        sendJson(res, 200, started);
      },
    },
    {
      match: (name, method) => name === "revoke" && method === "POST",
      handle: async ({ req, res, scope, companionId }) => {
        await remote.revokeContact(companionId, scope.contact);
        res.setHeader("set-cookie", remoteCookieHeader(req, "", 0));
        sendJson(res, 200, { ok: true, message: "Remote controls off." });
      },
    },
  ];

  function matchRemoteMutation(name: string, method: string): RemoteMutationHandler | undefined {
    for (const route of REMOTE_MUTATIONS) {
      if (route.match(name, method)) return route.handle;
    }
    if (name.startsWith("captures/")) {
      const rest = name.slice("captures/".length);
      if (rest.endsWith("/transcribe") && method === "POST") {
        return async ({ res, companionId }) => {
          const capture = decodeParam(rest.slice(0, -"/transcribe".length));
          sendJson(res, 200, await captures.transcribe(companionId, capture));
        };
      }
      if (method === "DELETE") {
        return async ({ res, companionId }) => {
          captures.remove(companionId, decodeParam(rest));
          res.writeHead(204).end();
        };
      }
    }
    return undefined;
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
      await streamFile(res, path, info.size, "audio/wav", { "accept-ranges": "bytes" });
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
