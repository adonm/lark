import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { LarkDb } from "./db.ts";
import {
  DcService,
  type DcBasicChat,
  type DcContact,
  type DcEventHandlers,
  type DcMessage,
  type DcMessageData,
  type DcRpc,
} from "./deltachat.ts";
import { RemoteManager, type TunnelRunner } from "./remote.ts";

class ModelDcRpc implements DcRpc {
  nextAccount = 1;
  nextContact = 10;
  nextChat = 100;
  nextMsg = 1000;
  accounts = new Map<number, { config: Record<string, string>; contacts: Map<number, DcContact>; chats: Map<number, DcBasicChat & { contactId: number }>; messages: Map<number, DcMessage> }>();
  sent: Array<{ accountId: number; chatId: number; text: string }> = [];
  handlers: DcEventHandlers | undefined;

  async addAccount(): Promise<number> {
    await Promise.resolve();
    const id = this.nextAccount++;
    this.accounts.set(id, { config: {}, contacts: new Map(), chats: new Map(), messages: new Map() });
    return id;
  }
  async removeAccount(accountId: number): Promise<void> {
    await Promise.resolve();
    this.accounts.delete(accountId);
  }
  async getAllAccountIds(): Promise<number[]> {
    return [...this.accounts.keys()];
  }
  async startIoForAllAccounts(): Promise<void> {}
  async addTransportFromQr(accountId: number, qr: string): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc !== undefined) acc.config.addr = `acc${accountId}@${qr.replace(/^dcaccount:/, "")}`;
  }
  async batchSetConfig(accountId: number, config: Record<string, string>): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc !== undefined) Object.assign(acc.config, config);
  }
  async setConfig(accountId: number, key: string, value: string | null): Promise<void> {
    const acc = this.accounts.get(accountId);
    if (acc !== undefined) acc.config[key] = value ?? "";
  }
  async getConfig(accountId: number, key: string): Promise<string | null> {
    return this.accounts.get(accountId)?.config[key] ?? null;
  }
  async getChatSecurejoinQrCode(accountId: number): Promise<string> {
    return `https://i.delta.chat/#acc${accountId}`;
  }
  async secureJoin(): Promise<number> {
    return 0;
  }
  async getContacts(accountId: number): Promise<DcContact[]> {
    return [...(this.accounts.get(accountId)?.contacts.values() ?? [])];
  }
  async getContact(accountId: number, contactId: number): Promise<DcContact> {
    const c = this.accounts.get(accountId)?.contacts.get(contactId);
    if (c === undefined) throw new Error(`contact ${contactId} not found`);
    return c;
  }
  async deleteContact(accountId: number, contactId: number): Promise<void> {
    this.accounts.get(accountId)?.contacts.delete(contactId);
  }
  async getChatIdByContactId(accountId: number, contactId: number): Promise<number | null> {
    for (const chat of this.accounts.get(accountId)?.chats.values() ?? []) {
      if (chat.contactId === contactId) return chat.id;
    }
    return null;
  }
  async createChatByContactId(accountId: number, contactId: number): Promise<number> {
    const existing = await this.getChatIdByContactId(accountId, contactId);
    if (existing !== null) return existing;
    const id = this.nextChat++;
    this.accounts.get(accountId)?.chats.set(id, { id, name: "DM", isContactRequest: false, chatType: "Single", contactId });
    return id;
  }
  async deleteChat(accountId: number, chatId: number): Promise<void> {
    this.accounts.get(accountId)?.chats.delete(chatId);
  }
  async getBasicChatInfo(accountId: number, chatId: number): Promise<DcBasicChat> {
    const chat = this.accounts.get(accountId)?.chats.get(chatId);
    if (chat === undefined) throw new Error(`chat ${chatId} not found`);
    return { id: chat.id, name: chat.name, isContactRequest: chat.isContactRequest, ...(chat.chatType === undefined ? {} : { chatType: chat.chatType }) };
  }
  async getMessage(accountId: number, messageId: number): Promise<DcMessage> {
    const msg = this.accounts.get(accountId)?.messages.get(messageId);
    if (msg === undefined) throw new Error(`msg ${messageId} not found`);
    return msg;
  }
  async sendMsg(accountId: number, chatId: number, data: DcMessageData): Promise<number> {
    this.sent.push({ accountId, chatId, text: data.text ?? "" });
    return ++this.nextMsg;
  }
  subscribe(handlers: DcEventHandlers): void {
    this.handlers = handlers;
  }

  ensureContact(accountId: number, address: string, verified: boolean): { contactId: number; dmChatId: number; groupChatId: number } {
    const acc = this.accounts.get(accountId)!;
    let contact: DcContact | undefined;
    for (const c of acc.contacts.values()) {
      if (c.address === address) {
        contact = c;
        break;
      }
    }
    if (contact === undefined) {
      contact = { id: this.nextContact++, address, displayName: address.split("@")[0] ?? address, name: address, isVerified: verified, isBot: false, isBlocked: false };
      acc.contacts.set(contact.id, contact);
    } else {
      contact.isVerified = verified;
    }
    let dmChatId = 0;
    let groupChatId = 0;
    for (const chat of acc.chats.values()) {
      if (chat.contactId === contact.id && chat.chatType === "Single") dmChatId = chat.id;
      if (chat.chatType === "Group") groupChatId = chat.id;
    }
    if (dmChatId === 0) {
      dmChatId = this.nextChat++;
      acc.chats.set(dmChatId, { id: dmChatId, name: contact.displayName, isContactRequest: false, chatType: "Single", contactId: contact.id });
    }
    if (groupChatId === 0) {
      groupChatId = this.nextChat++;
      acc.chats.set(groupChatId, { id: groupChatId, name: "Family", isContactRequest: false, chatType: "Group", contactId: 0 });
    }
    return { contactId: contact.id, dmChatId, groupChatId };
  }

  addMsg(accountId: number, chatId: number, fromId: number, text: string, file: string | null = null): number {
    const id = ++this.nextMsg;
    this.accounts.get(accountId)!.messages.set(id, {
      id,
      chatId,
      fromId,
      text,
      viewType: "Text",
      file,
      isInfo: false,
      isBot: false,
    });
    return id;
  }
}

interface App {
  dir: string;
  db: LarkDb;
  rpc: ModelDcRpc;
  remote: RemoteManager;
  dc: DcService;
  turns: Array<{ companionId: string; peer: string; private: boolean; text: string }>;
  badTweePath: string;
  nowMs: number;
}

type Act =
  | { op: "sync" }
  | { op: "msg"; contact: "sam@x" | "alex@x"; group: boolean; text: string }
  | { op: "bad_twee"; contact: "sam@x" }
  | { op: "unpair"; contact: "sam@x" | "alex@x" }
  | { op: "remove_companion" }
  | { op: "add_companion" };

interface Snap {
  accountId: number;
  turnCount: number;
  groupPrivateTurns: number;
}

interface State {
  issuedTokens: Record<string, string>;
}

const dcHost = host<App, Act, Record<string, unknown>, Snap>({
  open: async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-tear-dc-"));
    const db = new LarkDb(join(dir, "lark.db"));
    db.upsertCompanion({ id: "cake", name: "Cake", form: "a cat", configured: true });
    const rpc = new ModelDcRpc();
    let nowMs = 1_760_000_000_000;
    const runner: TunnelRunner = async (args) => {
      await Promise.resolve();
      if (args[0] === "route" && args[1] === "add") {
        return { code: 0, stdout: "https://cake.opentunnel.test\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const remote = new RemoteManager({ db, localPort: 8765, runner, now: () => (nowMs += 10) });
    const turns: App["turns"] = [];
    const dc = new DcService({
      db,
      edge: { transcribe: async () => "hello" },
      rpc,
      remote,
      accountsDir: join(dir, "dc"),
      now: () => (nowMs += 10),
      onTurn: async (turn) => {
        turns.push({ companionId: turn.companionId, peer: turn.peer, private: turn.private, text: turn.text });
        return "hi!";
      },
      onSay: async () => true,
    });
    await dc.start();
    const badTweePath = join(dir, "bad.twee");
    writeFileSync(badTweePath, ":: StoryTitle\nBroken\n\n:: Start\nDead end without end flag.\n");
    return { dir, db, rpc, remote, dc, turns, badTweePath, nowMs };
  },
  act: async (app, a) => {
    switch (a.op) {
      case "sync":
        await app.dc.syncAccounts();
        return { ok: true };
      case "msg": {
        const accountId = app.dc.accountForCompanion("cake");
        if (accountId === 0 || !app.rpc.accounts.has(accountId)) return { skipped: true };
        const { contactId, dmChatId, groupChatId } = app.rpc.ensureContact(accountId, a.contact, true);
        const chatId = a.group ? groupChatId : dmChatId;
        const beforeSent = app.rpc.sent.length;
        const msgId = app.rpc.addMsg(accountId, chatId, contactId, a.text);
        await app.dc.handleMessage(accountId, msgId);
        const replies = app.rpc.sent.slice(beforeSent).filter((s) => s.chatId === chatId).map((s) => s.text);
        const link = replies.find((r) => r.includes("/remote?token="));
        const token = link !== undefined ? new URL(link).searchParams.get("token") ?? "" : "";
        return { ok: true, group: a.group, replies, token };
      }
      case "bad_twee": {
        const accountId = app.dc.accountForCompanion("cake");
        if (accountId === 0 || !app.rpc.accounts.has(accountId)) return { skipped: true };
        const { contactId, dmChatId } = app.rpc.ensureContact(accountId, a.contact, true);
        const beforeSent = app.rpc.sent.length;
        const msgId = app.rpc.addMsg(accountId, dmChatId, contactId, "", app.badTweePath);
        await app.dc.handleMessage(accountId, msgId);
        const stillPaired = app.rpc.accounts.get(accountId)?.contacts.has(contactId) ?? false;
        return { ok: true, stillPaired, replies: app.rpc.sent.slice(beforeSent).map((s) => s.text) };
      }
      case "unpair": {
        const accountId = app.dc.accountForCompanion("cake");
        if (accountId === 0 || !app.rpc.accounts.has(accountId)) return { skipped: true };
        const { contactId } = app.rpc.ensureContact(accountId, a.contact, true);
        try {
          await app.dc.unpairContact("cake", contactId);
          return { ok: true, unpaired: a.contact };
        } catch {
          return { skipped: true };
        }
      }
      case "remove_companion":
        await app.remote.stopCompanion("cake");
        await app.dc.removeCompanion("cake");
        app.db.deleteCompanion("cake");
        return { ok: true };
      case "add_companion":
        if (app.db.getCompanion("cake") === undefined) {
          app.db.upsertCompanion({ id: "cake", name: "Cake", form: "a cat", configured: true });
          await app.dc.syncAccounts();
        }
        return { ok: true };
    }
  },
  observe: (app) => ({
    accountId: app.dc.accountForCompanion("cake"),
    turnCount: app.turns.length,
    groupPrivateTurns: app.turns.filter((t) => t.private && t.text === "group-secret").length,
  }),
  close: async (app) => {
    await app.dc.close();
    await app.remote.close();
    app.db.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

export default test<Act, State, { dc: typeof dcHost }>({
  id: "deltachat-commands-unpair-and-sync",
  maxSteps: 14,
  concurrency: 2,
  hosts: { dc: dcHost },
  state: () => ({ issuedTokens: {} }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "msg", contact: "sam@x", group: false, text: "/remote" }, 2),
      choice<Act>({ op: "msg", contact: "sam@x", group: true, text: "/remote" }),
      choice<Act>({ op: "msg", contact: "sam@x", group: true, text: "/private group-secret" }),
      choice<Act>({ op: "msg", contact: "alex@x", group: false, text: "/remote" }),
      choice<Act>({ op: "msg", contact: "sam@x", group: false, text: "/remote off" }),
      choice<Act>({ op: "msg", contact: "sam@x", group: false, text: "/say hi" }),
      choice<Act>({ op: "bad_twee", contact: "sam@x" }),
      choice<Act>({ op: "unpair", contact: "sam@x" }, 2),
      choice<Act>({ op: "sync" }),
      choice<Act>({ op: "remove_companion" }),
      choice<Act>({ op: "add_companion" }),
    ];
  },
  act(w, a) {
    w.hosts.dc.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as { ok?: boolean; group?: boolean; token?: string; replies?: string[]; unpaired?: string };
    if (sent.action.op === "msg" && r.ok) {
      if (r.group && sent.action.text === "/remote") {
        expect(r.token, "group-chat-never-issues-remote-token").toEqual("");
      }
      if (!r.group && r.token !== undefined && r.token !== "") {
        w.state.issuedTokens[sent.action.contact] = r.token;
      }
    }
    if (sent.action.op === "bad_twee" && r.ok && (r as { stillPaired?: boolean }).stillPaired) {
      assert(
        (r.replies ?? []).some((text) => text.includes("Couldn't import")),
        "bad-twee-replies-with-error",
        "invalid .twee attachment did not send an error reply",
      );
    }
    if (sent.action.op === "unpair" && r.unpaired !== undefined) {
      const tok = w.state.issuedTokens[r.unpaired];
      if (tok !== undefined) {
        assert(
          w.apps.dc.remote.authorize(tok) === undefined,
          "unpair-revokes-remote-token",
          `unpaired contact ${r.unpaired} kept valid remote token`,
        );
        delete w.state.issuedTokens[r.unpaired];
      }
    }
  },
  check(w) {
    expect(w.snapshots.dc.groupPrivateTurns, "group-chat-never-runs-private-turn").toEqual(0);
  },
});
