// Lark Remote PWA bootstrap over anomalyco/blood-p2p (WebRTC DataChannel + Ed25519 mutual auth).
// Persists the 32-byte Ed25519 identity seed and paired server record in IndexedDB so household
// members pair once via QR/link and reconnect automatically on every future launch.
import "./blood-canvas2d.js";
import { mountWasm } from "./blood-dom.js";
import {
  bindBrowser,
  CloseReason,
  ConnClosedError,
  DEFAULT_ICE_SERVERS,
  DEFAULT_RELAY_URL,
  deriveTokenLookupKey,
  fromHex,
  identityFromSeed,
  parsePairToken,
  SigAlg,
  SignalClient,
  TOKEN_PAIR_PROTOCOL,
  TokenPairJoiner,
  toHex,
  verifyEd25519,
} from "./p2p-client.js";

const REMOTE_PROTOCOL = "lark-remote/1";
const FRAME_JSON = 1;
const FRAME_BIN = 2;
const FRAME_HDR_BYTES = 9;
const CHUNK_MAX_BYTES = 56_000;
const MSG_MAX_BYTES = 4_194_304;
const PING_INTERVAL_MS = 20_000;
const RPC_TIMEOUT_MS = 45_000;
const DB_NAME = "lark-remote-p2p";
const STORE_NAME = "pairing";
const RECORD_KEY = "household";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { ignoreBOM: true });

// ---- IndexedDB persistence ------------------------------------------------

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

async function loadRecord() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch {
    return null;
  }
}

async function saveRecord(record) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record, RECORD_KEY);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
  try {
    await navigator.storage?.persist?.();
  } catch {}
}

async function clearRecord() {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(RECORD_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  } catch {}
}

// ---- Wire framing & mutual Ed25519 auth (matches p2p_wire.blood) ----------

function encodeFrames(kind, msgId, payload) {
  const total = payload.byteLength;
  const count = total === 0 ? 1 : Math.ceil(total / CHUNK_MAX_BYTES);
  const frames = [];
  for (let idx = 0; idx < count; idx++) {
    const start = idx * CHUNK_MAX_BYTES;
    const end = Math.min(total, start + CHUNK_MAX_BYTES);
    const frame = new Uint8Array(FRAME_HDR_BYTES + (end - start));
    const dv = new DataView(frame.buffer);
    frame[0] = kind;
    dv.setUint32(1, msgId >>> 0, false);
    dv.setUint16(5, idx, false);
    dv.setUint16(7, count, false);
    if (end > start) frame.set(payload.subarray(start, end), FRAME_HDR_BYTES);
    frames.push(frame);
  }
  return frames;
}

function packBinMsg(metaObj, bodyBytes) {
  const metaBytes = enc.encode(JSON.stringify(metaObj));
  const out = new Uint8Array(4 + metaBytes.byteLength + bodyBytes.byteLength);
  new DataView(out.buffer).setUint32(0, metaBytes.byteLength >>> 0, false);
  out.set(metaBytes, 4);
  if (bodyBytes.byteLength > 0) out.set(bodyBytes, 4 + metaBytes.byteLength);
  return out;
}

function unpackBinMsg(raw) {
  if (raw.byteLength < 4) return null;
  const metaLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, false);
  if (4 + metaLen > raw.byteLength) return null;
  const metaStr = dec.decode(raw.subarray(4, 4 + metaLen));
  const body = raw.subarray(4 + metaLen);
  return { meta: JSON.parse(metaStr), body };
}

class FrameAssembler {
  constructor() {
    this.slots = new Map();
  }
  push(frame) {
    if (frame.byteLength < FRAME_HDR_BYTES) return null;
    const kind = frame[0];
    if (kind !== FRAME_JSON && kind !== FRAME_BIN) return null;
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const msgId = dv.getUint32(1, false);
    const idx = dv.getUint16(5, false);
    const count = dv.getUint16(7, false);
    if (count === 0 || idx >= count || count > 256) return null;
    const data = frame.subarray(FRAME_HDR_BYTES);
    if (data.byteLength > MSG_MAX_BYTES) return null;
    if (count === 1) return { kind, msgId, payload: data };
    const key = kind + ":" + msgId;
    let slot = this.slots.get(key);
    if (!slot) {
      if (this.slots.size >= 16) {
        const first = this.slots.keys().next().value;
        this.slots.delete(first);
      }
      slot = { count, received: 0, totalBytes: 0, parts: new Array(count).fill(null) };
      this.slots.set(key, slot);
    }
    if (slot.count !== count || slot.parts[idx] !== null) return null;
    if (slot.totalBytes + data.byteLength > MSG_MAX_BYTES) {
      this.slots.delete(key);
      return null;
    }
    slot.parts[idx] = data.slice();
    slot.received += 1;
    slot.totalBytes += data.byteLength;
    if (slot.received < slot.count) return null;
    this.slots.delete(key);
    const full = new Uint8Array(slot.totalBytes);
    let off = 0;
    for (const p of slot.parts) {
      full.set(p, off);
      off += p.byteLength;
    }
    return { kind, msgId, payload: full };
  }
}

function buildAuthTranscript(roleTag, serverNonce, clientNonce, serverPubHex, clientPubHex) {
  return enc.encode(
    "lark-remote.v1." + roleTag + "\0" + serverNonce + "\0" + clientNonce + "\0" + serverPubHex + "\0" + clientPubHex
  );
}

function randomHex(nBytes) {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return toHex(b);
}

function detectPlatform() {
  const ua = navigator.userAgent || "";
  const isStandalone = window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
  const mode = isStandalone ? " PWA" : "";
  if (/iPhone/i.test(ua)) return "iPhone Safari" + mode;
  if (/iPad/i.test(ua)) return "iPad Safari" + mode;
  if (/Android/i.test(ua)) return "Android" + mode;
  if (/Mac/i.test(ua)) return "macOS" + mode;
  if (/Linux/i.test(ua)) return "Linux" + mode;
  if (/Windows/i.test(ua)) return "Windows" + mode;
  return "Browser" + mode;
}

function isIosNonStandalone() {
  const ua = navigator.userAgent || "";
  const ios = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
  return ios && !standalone;
}

function parsePairInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let token = s;
  let relay = "";
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) {
    const frag = s.slice(hashIdx + 1);
    const params = new URLSearchParams(frag);
    if (params.has("pair")) {
      token = (params.get("pair") || "").trim();
      relay = (params.get("relay") || "").trim();
    } else {
      token = frag.trim();
    }
  }
  try {
    parsePairToken(token);
    return { token, relay };
  } catch {
    return null;
  }
}

function consumeFragmentPair() {
  const hash = window.location.hash || "";
  if (!hash || hash.length < 2) return null;
  const parsed = parsePairInput(hash);
  if (parsed) {
    try {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {}
  }
  return parsed;
}

function currentTabFromQuery() {
  const t = new URLSearchParams(window.location.search).get("tab") || "home";
  return ["home", "listen", "watch", "plan", "system"].includes(t) ? t : "home";
}

function buildIceServers(record) {
  const list = [...DEFAULT_ICE_SERVERS];
  if (Array.isArray(record?.iceServers)) {
    for (const srv of record.iceServers) {
      if (srv && typeof srv.urls === "string" && srv.urls.trim()) {
        list.push({
          urls: srv.urls.trim(),
          username: srv.username || undefined,
          credential: srv.credential || undefined,
        });
      }
    }
  }
  return list;
}

// ---- P2P Session Controller -----------------------------------------------

const nativeFetch = window.fetch.bind(window);
const coverBlobCache = new Map();

class LarkP2pClient {
  constructor() {
    this.record = null;
    this.endpoint = null;
    this.conn = null;
    this.authed = false;
    this.destroyed = false;
    this.connecting = false;
    this.nextMsgId = 1;
    this.nextReqId = 1;
    this.pending = new Map();
    this.subscribers = new Set();
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.wasmApp = null;
    this.installPrompt = null;
    this.onStatusChange = null;
  }

  subscribe(onState, onUiState) {
    const entry = { onState, onUiState };
    this.subscribers.add(entry);
    return () => this.subscribers.delete(entry);
  }

  setStatus(state, text) {
    if (this.onStatusChange) this.onStatusChange(state, text);
  }

  async sendFramed(kind, payload) {
    if (!this.conn || this.conn.closed) throw new Error("Not connected to Lark");
    const msgId = this.nextMsgId++;
    if (this.nextMsgId > 0x7fffffff) this.nextMsgId = 1;
    const frames = encodeFrames(kind, msgId, payload);
    for (const f of frames) {
      await this.conn.send(f);
    }
  }

  sendJson(obj) {
    return this.sendFramed(FRAME_JSON, enc.encode(JSON.stringify(obj)));
  }

  async rpcRequest(reqSpec, binBody = null) {
    if (!this.authed || !this.conn || this.conn.closed) {
      throw new Error("Reconnecting to Lark household…");
    }
    const id = this.nextReqId++;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error("Lark request timed out"));
    }, RPC_TIMEOUT_MS);
    this.pending.set(id, { resolve, reject, timer });
    try {
      if (binBody) {
        await this.sendFramed(FRAME_BIN, packBinMsg({ ...reqSpec, id }, binBody));
      } else {
        await this.sendJson({ ...reqSpec, id });
      }
    } catch (err) {
      clearTimeout(timer);
      this.pending.delete(id);
      throw err;
    }
    return await promise;
  }

  rejectAllPending(reason) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  stopTimers() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  closeTransport() {
    this.authed = false;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    try { this.conn?.close(); } catch {}
    try { this.endpoint?.close(); } catch {}
    this.conn = null;
    this.endpoint = null;
  }

  async pairWithToken(token, relayOverride = "") {
    this.stopTimers();
    this.closeTransport();
    const relayUrl = relayOverride || DEFAULT_RELAY_URL;
    const existing = await loadRecord();
    const seed = existing?.seed instanceof Uint8Array && existing.seed.byteLength === 32
      ? existing.seed
      : crypto.getRandomValues(new Uint8Array(32));
    const identity = await identityFromSeed(seed);

    this.setStatus("connecting", "Looking up household pairing invite…");
    const lookup = await deriveTokenLookupKey(token);
    const sig = new SignalClient({ url: relayUrl, identity });
    let found = null;
    try {
      await sig.ready();
      found = await sig.pairLookup(lookup.lookupId, { timeoutMs: 12_000, verify: true });
    } finally {
      sig.close();
    }
    if (!found || found.status !== "open") {
      lookup.wipe();
      throw new Error("Pairing link expired or already used. Generate a fresh link on Lark.");
    }

    this.setStatus("connecting", "Connecting to Lark household…");
    const ep = await bindBrowser({
      secretKey: seed,
      relayUrl,
      iceServers: DEFAULT_ICE_SERVERS,
      gatherTimeoutMs: 1500,
      relayFallback: false,
    });
    let conn = null;
    try {
      conn = await ep.connect(found.peerId, { protocol: TOKEN_PAIR_PROTOCOL, timeoutMs: 20_000 });
      this.setStatus("connecting", "Verifying pairing cryptographic proof…");
      const { joiner, request } = await TokenPairJoiner.start({
        token: lookup,
        joinerKey: identity,
        req: {
          deviceSigAlg: SigAlg.Ed25519,
          devicePub: identity.publicKey,
          role: "remote",
          name: detectPlatform(),
          platform: detectPlatform(),
        },
      });
      await conn.send(request);
      const respBytes = await Promise.race([
        conn.receive(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for pairing reply")), 15_000)),
      ]);
      if (!respBytes) throw new Error("Pairing connection closed before completing.");
      const enrolled = await joiner.finish(respBytes);
      let iceServers = [];
      if (enrolled.ext && enrolled.ext.byteLength > 0) {
        try {
          const parsedExt = JSON.parse(dec.decode(enrolled.ext));
          if (Array.isArray(parsedExt?.ice_servers)) iceServers = parsedExt.ice_servers;
        } catch {}
      }
      const record = {
        seed,
        serverPeerId: enrolled.serverPeerIdHex,
        serverPub: toHex(enrolled.serverPub),
        deviceId: enrolled.deviceId,
        assignedName: enrolled.assignedName,
        serverName: enrolled.serverName || "Lark Household",
        relayUrl: (enrolled.relayUrls && enrolled.relayUrls[0]) || relayUrl,
        iceServers,
        pairedAt: new Date().toISOString(),
      };
      await saveRecord(record);
      this.record = record;
      return record;
    } finally {
      lookup.wipe();
      try { conn?.close(); } catch {}
      try { ep.close(); } catch {}
    }
  }

  async connectSession(record, isReconnect = false) {
    if (this.connecting || this.destroyed) return;
    this.connecting = true;
    this.record = record;
    this.closeTransport();
    this.setStatus("connecting", isReconnect ? "Reconnecting to Lark…" : "Connecting to Lark…");

    try {
      const identity = await identityFromSeed(record.seed);
      const ep = await bindBrowser({
        secretKey: record.seed,
        relayUrl: record.relayUrl || DEFAULT_RELAY_URL,
        iceServers: buildIceServers(record),
        gatherTimeoutMs: 1500,
        relayFallback: false,
      });
      this.endpoint = ep;
      const targetPeerId = record.serverPeerId || record.serverPub;
      const conn = await ep.connect(targetPeerId, { protocol: REMOTE_PROTOCOL, timeoutMs: 20_000 });
      this.conn = conn;

      const assembler = new FrameAssembler();
      const recvNext = async (timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const raw = await Promise.race([
            conn.receive(),
            new Promise((_, rej) => setTimeout(() => rej(new Error("Auth handshake timed out")), Math.max(100, deadline - Date.now()))),
          ]);
          if (!raw) throw new Error("Connection closed during handshake");
          const done = assembler.push(raw);
          if (done) return done;
        }
        throw new Error("Auth handshake timed out");
      };

      const chFrame = await recvNext(15_000);
      const ch = JSON.parse(dec.decode(chFrame.payload));
      if (ch.t === "revoked") {
        await this.handleRevoked(ch.reason || "Device access revoked.");
        return;
      }
      if (ch.t !== "challenge" || ch.server_pub !== targetPeerId || !ch.nonce) {
        throw new Error("Unexpected server identity challenge");
      }

      const clientNonce = randomHex(32);
      const clientTranscript = buildAuthTranscript("client", ch.nonce, clientNonce, targetPeerId, identity.id);
      const clientSig = await identity.sign(clientTranscript);
      await this.sendJson({
        t: "auth",
        nonce: clientNonce,
        client_pub: toHex(identity.publicKey),
        sig: toHex(clientSig),
      });

      const okFrame = await recvNext(15_000);
      const okMsg = JSON.parse(dec.decode(okFrame.payload));
      if (okMsg.t === "revoked") {
        await this.handleRevoked(okMsg.reason || "Device access revoked.");
        return;
      }
      if (okMsg.t !== "auth_ok" || !okMsg.sig) {
        throw new Error("Server authentication rejected");
      }
      const srvTranscript = buildAuthTranscript("server", ch.nonce, clientNonce, targetPeerId, identity.id);
      const srvValid = await verifyEd25519(fromHex(record.serverPub), srvTranscript, fromHex(okMsg.sig));
      if (!srvValid) {
        throw new Error("Server Ed25519 signature verification failed");
      }

      this.authed = true;
      this.reconnectAttempt = 0;
      this.startReceiveLoop(conn, assembler);
      this.pingTimer = setInterval(() => {
        if (this.authed && this.conn && !this.conn.closed) {
          this.sendJson({ t: "ping", ts: Date.now() }).catch(() => {});
        }
      }, PING_INTERVAL_MS);

      if (!this.wasmApp) {
        this.setStatus("connecting", "Loading household console…");
        const boot = await this.rpcRequest({ t: "bootstrap", tab: currentTabFromQuery() });
        await this.mountRemoteIsland(boot.init_state);
      } else {
        const stateResp = await this.rpcRequest({ t: "req", method: "GET", path: "/remote/api/state" }).catch(() => null);
        if (stateResp?.body) {
          for (const sub of this.subscribers) sub.onState?.(stateResp.body);
        }
      }
      this.setStatus("online", record.assignedName || "Connected");
    } catch (err) {
      if (err instanceof ConnClosedError && err.reason === CloseReason.Revoked) {
        await this.handleRevoked("This device was revoked from Lark.");
        return;
      }
      this.closeTransport();
      this.rejectAllPending(err?.message || "Connection lost");
      if (!this.wasmApp) {
        this.setStatus("error", err?.message || "Could not connect to Lark.");
      } else {
        this.setStatus("reconnecting", "Offline — reconnecting…");
      }
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  async startReceiveLoop(conn, assembler) {
    try {
      while (!conn.closed && this.conn === conn) {
        const raw = await conn.receive();
        if (!raw) break;
        const done = assembler.push(raw);
        if (!done) continue;
        if (done.kind === FRAME_BIN) {
          const unpacked = unpackBinMsg(done.payload);
          if (!unpacked) continue;
          const entry = this.pending.get(unpacked.meta.id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(unpacked.meta.id);
            entry.resolve({ ...unpacked.meta, binaryBody: unpacked.body });
          }
          continue;
        }
        let msg = null;
        try { msg = JSON.parse(dec.decode(done.payload)); } catch { continue; }
        if (msg.t === "pong") continue;
        if (msg.t === "revoked") {
          await this.handleRevoked(msg.reason || "Access revoked.");
          return;
        }
        if (msg.t === "event") {
          const dataStr = typeof msg.data === "string" ? msg.data : JSON.stringify(msg.data);
          for (const sub of this.subscribers) {
            if (msg.event === "state") sub.onState?.(dataStr);
            else if (msg.event === "ui_state") sub.onUiState?.(dataStr);
          }
          continue;
        }
        if ((msg.t === "res" || msg.t === "bootstrap_ok") && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          entry.resolve(msg);
        }
      }
    } catch {}
    if (this.conn === conn && !this.destroyed) {
      this.closeTransport();
      this.rejectAllPending("Connection closed");
      if (this.record) {
        this.setStatus("reconnecting", "Reconnecting to Lark…");
        this.scheduleReconnect();
      }
    }
  }

  scheduleReconnect() {
    if (this.destroyed || !this.record || this.reconnectTimer) return;
    const delay = Math.min(20_000, 1000 * Math.pow(1.7, this.reconnectAttempt++));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.record && !this.destroyed && document.visibilityState !== "hidden") {
        void this.connectSession(this.record, true);
      }
    }, delay);
  }

  async handleRevoked(reason) {
    this.stopTimers();
    this.closeTransport();
    this.rejectAllPending(reason);
    await clearRecord();
    this.record = null;
    this.unmountRemoteIsland();
    showPairingUi(reason);
  }

  async unpair() {
    await this.handleRevoked("Device unpaired. Scan a new Lark pairing link anytime.");
  }

  unmountRemoteIsland() {
    if (this.wasmApp) {
      try { this.wasmApp.close(); } catch {}
      this.wasmApp = null;
    }
    const mount = document.getElementById("lark-mount");
    if (mount) mount.textContent = "";
    for (const url of coverBlobCache.values()) {
      try { URL.revokeObjectURL(url); } catch {}
    }
    coverBlobCache.clear();
  }

  async mountRemoteIsland(initState) {
    const stage = document.getElementById("pwa-stage");
    const mount = document.getElementById("lark-mount");
    if (stage) { stage.textContent = ""; stage.hidden = true; }
    if (!mount) return;
    mount.textContent = "";
    const stateStr = typeof initState === "string" ? initState : JSON.stringify(initState);
    this.wasmApp = await mountWasm("./vocat.wasm", mount, {
      state: stateStr,
      entry: "lark-remote",
      resume: false,
    });
    watchCoverImages();
  }
}

const client = new LarkP2pClient();

window.__larkP2p = {
  isP2p: true,
  subscribe: (onState, onUiState) => client.subscribe(onState, onUiState),
  unpair: () => client.unpair(),
};

// ---- Transparent P2P fetch bridge for /remote/api/* -----------------------

window.fetch = async (input, init = {}) => {
  const rawUrl = typeof input === "string" ? input : (input instanceof URL ? input.href : input?.url || "");
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl, window.location.href);
  } catch {
    return nativeFetch(input, init);
  }
  const isLocalApi = parsedUrl.origin === window.location.origin && parsedUrl.pathname.startsWith("/remote/api/");
  if (!isLocalApi) {
    return nativeFetch(input, init);
  }
  const method = String(init.method || (typeof input === "object" && input?.method) || "GET").toUpperCase();
  const pathWithQuery = parsedUrl.pathname + parsedUrl.search;
  const hdrs = new Headers(init.headers || (typeof input === "object" ? input?.headers : undefined) || {});
  const contentType = hdrs.get("content-type") || "";

  let res;
  if (init.body instanceof Blob || init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)) {
    const bytes = init.body instanceof Blob
      ? new Uint8Array(await init.body.arrayBuffer())
      : (init.body instanceof ArrayBuffer ? new Uint8Array(init.body) : new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength));
    res = await client.rpcRequest({ t: "req", method, path: pathWithQuery, content_type: contentType || "application/octet-stream" }, bytes);
  } else {
    const bodyStr = init.body != null ? String(init.body) : "";
    res = await client.rpcRequest({ t: "req", method, path: pathWithQuery, content_type: contentType, body: bodyStr });
  }

  if (parsedUrl.pathname === "/remote/api/revoke" && res.status === 200) {
    setTimeout(() => void client.handleRevoked("Remote access revoked."), 300);
  }

  const outHeaders = new Headers({ "Content-Type": res.content_type || "application/json" });
  if (res.binary && res.binaryBody) {
    return new Response(res.binaryBody, { status: res.status || 200, headers: outHeaders });
  }
  return new Response(res.body || "", { status: res.status || 200, headers: outHeaders });
};

let coverObserver = null;
function rewriteCoverImg(img) {
  const src = img.getAttribute("src") || "";
  if (!src.startsWith("/remote/api/listen/cover")) return;
  if (img.dataset.p2pCover === src) return;
  img.dataset.p2pCover = src;
  const cached = coverBlobCache.get(src);
  if (cached) { img.src = cached; return; }
  window.fetch(src)
    .then((r) => (r.ok ? r.blob() : null))
    .then((blob) => {
      if (!blob) return;
      const objUrl = URL.createObjectURL(blob);
      coverBlobCache.set(src, objUrl);
      if (img.isConnected) img.src = objUrl;
    })
    .catch(() => {});
}

function watchCoverImages() {
  if (coverObserver) return;
  const scan = (root) => {
    if (root instanceof HTMLImageElement) rewriteCoverImg(root);
    else if (root?.querySelectorAll) root.querySelectorAll('img[src^="/remote/api/listen/cover"]').forEach(rewriteCoverImg);
  };
  scan(document.body);
  coverObserver = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "attributes" && m.target instanceof HTMLImageElement) rewriteCoverImg(m.target);
      for (const n of m.addedNodes) if (n.nodeType === 1) scan(n);
    }
  });
  coverObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
}

// ---- DOM-safe UI helpers (no innerHTML) -----------------------------------

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, "");
    else node.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c == null) continue;
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

function renderStatusBar(state, text) {
  const bar = document.getElementById("pwa-bar");
  if (!bar) return;
  if (!client.record && !client.wasmApp) {
    bar.hidden = true;
    bar.textContent = "";
    return;
  }
  bar.hidden = false;
  bar.textContent = "";
  const dotCls = state === "online" ? "pwa-dot pwa-dot-ok" : (state === "error" ? "pwa-dot pwa-dot-err" : "pwa-dot pwa-dot-wait");
  const left = el("div", { class: "pwa-bar-left" }, [
    el("span", { class: dotCls, "aria-hidden": "true" }),
    el("span", { class: "pwa-bar-text", text: text || "Lark P2P" }),
  ]);
  const actions = [];
  if (client.installPrompt) {
    actions.push(el("button", {
      type: "button",
      class: "btn-ghost btn-sm",
      text: "Install App",
      onclick: async () => {
        const promptEv = client.installPrompt;
        client.installPrompt = null;
        if (promptEv) {
          promptEv.prompt();
          await promptEv.userChoice.catch(() => {});
        }
        renderStatusBar(state, text);
      },
    }));
  }
  if (state === "error" || state === "reconnecting") {
    actions.push(el("button", {
      type: "button",
      class: "btn-ghost btn-sm",
      text: "Retry",
      onclick: () => client.record && void client.connectSession(client.record, true),
    }));
  }
  actions.push(el("button", {
    type: "button",
    class: "btn-ghost btn-sm",
    text: "Unpair",
    onclick: () => {
      if (window.confirm("Unpair this browser from your Lark household?")) void client.unpair();
    },
  }));
  bar.appendChild(left);
  bar.appendChild(el("div", { class: "pwa-bar-actions" }, actions));
}

function showPairingUi(notice = "", isError = false) {
  const stage = document.getElementById("pwa-stage");
  if (!stage) return;
  stage.hidden = false;
  stage.textContent = "";
  renderStatusBar("idle", "");

  const tokenInput = el("input", {
    id: "pwa-pair-input",
    type: "text",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
    placeholder: "Paste pairing link or 22-char token",
    required: true,
  });
  const relayInput = el("input", {
    id: "pwa-relay-input",
    type: "url",
    autocomplete: "off",
    placeholder: DEFAULT_RELAY_URL,
  });
  const statusP = el("p", {
    class: isError ? "pwa-msg pwa-msg-err" : "pwa-msg",
    role: "status",
    text: notice || "Run 'lark remote pair' on your Lark host (or send /remote in Delta Chat) and scan the QR code.",
  });
  const submitBtn = el("button", { type: "submit", class: "pwa-submit", text: "Pair This Device" });

  const form = el("form", {
    class: "pwa-form",
    onsubmit: async (ev) => {
      ev.preventDefault();
      const parsed = parsePairInput(tokenInput.value);
      if (!parsed) {
        statusP.className = "pwa-msg pwa-msg-err";
        statusP.textContent = "Enter a valid 22-character Lark pair token or #pair=... URL.";
        return;
      }
      submitBtn.disabled = true;
      statusP.className = "pwa-msg";
      statusP.textContent = "Pairing with Lark household…";
      try {
        const rec = await client.pairWithToken(parsed.token, relayInput.value.trim() || parsed.relay);
        await client.connectSession(rec, false);
      } catch (err) {
        submitBtn.disabled = false;
        statusP.className = "pwa-msg pwa-msg-err";
        statusP.textContent = err?.message || "Pairing failed.";
      }
    },
  }, [
    el("label", { for: "pwa-pair-input", class: "pwa-label", text: "Pairing Link or Token" }),
    tokenInput,
    el("details", { class: "pwa-advanced" }, [
      el("summary", { text: "Custom relay (optional)" }),
      relayInput,
    ]),
    submitBtn,
  ]);

  const cardChildren = [
    el("div", { class: "pwa-brand" }, [
      el("img", { src: "./icon.svg", alt: "Lark", width: "44", height: "44", class: "pwa-logo" }),
      el("div", {}, [
        el("h1", { class: "pwa-title", text: "Lark Household" }),
        el("p", { class: "pwa-sub", text: "Encrypted P2P Remote Console" }),
      ]),
    ]),
    statusP,
    form,
  ];

  if (isIosNonStandalone()) {
    cardChildren.push(el("p", {
      class: "pwa-ios-tip",
      text: "Tip for iPhone/iPad: tap Share → Add to Home Screen so iOS keeps your paired identity permanently.",
    }));
  }

  stage.appendChild(el("section", { class: "card pwa-card" }, cardChildren));
}

function showConnectingCard(msg) {
  const stage = document.getElementById("pwa-stage");
  if (!stage || client.wasmApp) return;
  stage.hidden = false;
  stage.textContent = "";
  stage.appendChild(el("section", { class: "card pwa-card" }, [
    el("div", { class: "pwa-brand" }, [
      el("img", { src: "./icon.svg", alt: "Lark", width: "44", height: "44", class: "pwa-logo" }),
      el("div", {}, [
        el("h1", { class: "pwa-title", text: "Lark Household" }),
        el("p", { class: "pwa-sub", text: msg }),
      ]),
    ]),
  ]));
}

client.onStatusChange = (state, text) => {
  renderStatusBar(state, text);
  if (!client.wasmApp && state === "connecting") showConnectingCard(text);
  if (!client.wasmApp && state === "error") {
    const stage = document.getElementById("pwa-stage");
    if (stage) {
      stage.hidden = false;
      stage.textContent = "";
      stage.appendChild(el("section", { class: "card pwa-card" }, [
        el("div", { class: "pwa-brand" }, [
          el("img", { src: "./icon.svg", alt: "Lark", width: "44", height: "44", class: "pwa-logo" }),
          el("div", {}, [
            el("h1", { class: "pwa-title", text: "Lark Household" }),
            el("p", { class: "pwa-sub", text: "Connection interrupted" }),
          ]),
        ]),
        el("p", { class: "pwa-msg pwa-msg-err", text }),
        el("div", { class: "btn-row" }, [
          el("button", { type: "button", text: "Reconnect Now", onclick: () => client.record && void client.connectSession(client.record, true) }),
          el("button", { type: "button", class: "btn-ghost", text: "Pair Different Host", onclick: () => void client.unpair() }),
        ]),
      ]));
    }
  }
};

// ---- Lifecycle hooks & Service Worker registration ------------------------

window.addEventListener("beforeinstallprompt", (ev) => {
  ev.preventDefault();
  client.installPrompt = ev;
  renderStatusBar(client.authed ? "online" : "connecting", client.record?.assignedName || "Lark");
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && client.record && !client.authed && !client.connecting) {
    client.reconnectAttempt = 0;
    void client.connectSession(client.record, true);
  }
});

window.addEventListener("online", () => {
  if (client.record && !client.authed && !client.connecting) {
    client.reconnectAttempt = 0;
    void client.connectSession(client.record, true);
  }
});

if ("serviceWorker" in navigator && window.location.protocol === "https:") {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

async function boot() {
  const fragPair = consumeFragmentPair();
  if (fragPair) {
    showConnectingCard("Pairing with Lark household…");
    try {
      const rec = await client.pairWithToken(fragPair.token, fragPair.relay);
      await client.connectSession(rec, false);
      return;
    } catch (err) {
      showPairingUi(err?.message || "Pairing link could not be redeemed.", true);
      return;
    }
  }
  const saved = await loadRecord();
  if (saved && saved.seed && saved.serverPub) {
    showConnectingCard("Connecting to " + (saved.serverName || "Lark Household") + "…");
    await client.connectSession(saved, false);
  } else {
    showPairingUi();
  }
}

void boot();
