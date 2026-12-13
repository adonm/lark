// Delta Chat text commands and the welcome message. Commands are stateless
// apart from the shared database and optional remote-control hooks.
import type { Companion, LarkDb } from "./db.ts";
import type { DcContact, DcRpc } from "./deltachat.ts";
import type { RemoteManager } from "./remote.ts";

export function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function contactKey(contact: DcContact): string {
  const address = normalizeAddress(contact.address);
  return address === "" ? String(contact.id) : address;
}

export function contactName(contact: DcContact): string {
  const display = contact.displayName.trim();
  if (display !== "") return display;
  const name = contact.name.trim();
  if (name !== "") return name;
  return contact.address.trim();
}

export function welcomeText(companion: Pick<Companion, "name" | "form">): string {
  const name = companion.name.trim() === "" ? "Lark" : companion.name.trim();
  const form = companion.form.trim();
  const intro = form === "" ? `Hi! I'm ${name}.` : `Hi! I'm ${name}, ${form}.`;
  return [
    `${intro} Text me anytime — I'll read it out at home and reply.`,
    "/say <words> — I'll say it out loud exactly",
    "/private <words> — just between us",
    "/stories — list interactive stories",
    "/story <name> — open a story on my device",
    "/remote — open my remote controls",
    "/remote off — turn off my remote link",
    "/help — this message",
    "Send a .twee file to import a story. Tap the companion to talk; Cancel discards the recording and Send ends it.",
  ].join("\n");
}

export function parseSlashCommand(text: string): { name: string; arg: string } {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return { name: "", arg: trimmed };
  const space = trimmed.search(/[ \t\n\r]/);
  if (space < 0) return { name: trimmed.toLowerCase(), arg: "" };
  return { name: trimmed.slice(0, space).toLowerCase(), arg: trimmed.slice(space).trim() };
}

export interface DcCommandContext {
  db: LarkDb;
  remote?: RemoteManager;
  onSay?: (companionId: string, text: string) => Promise<boolean | void>;
  onStory?: (companionId: string, storyId: string) => Promise<void>;
}

export interface DcCommandOutcome {
  handled: boolean;
  private: boolean;
  text: string;
}

const HANDLED: DcCommandOutcome = { handled: true, private: false, text: "" };

export async function runDcCommand(
  ctx: DcCommandContext,
  rpc: DcRpc,
  accountId: number,
  chatId: number,
  companion: Companion,
  contact: DcContact,
  command: { name: string; arg: string },
  isGroup = false,
): Promise<DcCommandOutcome> {
  const reply = async (text: string): Promise<DcCommandOutcome> => {
    await rpc.sendMsg(accountId, chatId, { text });
    return HANDLED;
  };
  switch (command.name) {
    case "/say": {
      if (command.arg === "") return reply("Usage: /say <words>");
      const delivered = await ctx.onSay?.(companion.id, command.arg);
      return reply(delivered === false ? "Device is offline." : "Said it.");
    }
    case "/private":
      if (isGroup) return reply("Use /private in a direct message with me.");
      if (command.arg === "") return reply("Usage: /private <words>");
      return { handled: false, private: true, text: command.arg };
    case "/help":
      return reply(welcomeText(companion));
    case "/remote": {
      if (isGroup) return reply("Use /remote in a direct message with me.");
      const remote = ctx.remote;
      if (remote === undefined) return reply("Remote controls unavailable.");
      const key = contactKey(contact);
      if (command.arg.toLowerCase() === "off") {
        await remote.revokeContact(companion.id, key);
        return reply("Remote controls off.");
      }
      if (command.arg !== "") return reply("Usage: /remote [off]");
      try {
        return await reply(await remote.issue(companion.id, key, contactName(contact)));
      } catch (error) {
        return reply(error instanceof Error ? error.message : "Remote controls unavailable.");
      }
    }
    case "/stories": {
      const stories = ctx.db.listStories();
      return reply(
        stories.length === 0
          ? "No stories yet."
          : ["Stories:", ...stories.map((s) => `- ${s.title} (${s.id}, ${s.passages} passages)`)].join("\n"),
      );
    }
    case "/story": {
      if (command.arg === "") return reply("Usage: /story <name>");
      const target = command.arg.toLowerCase();
      const story = ctx.db
        .listStories()
        .find((s) => s.id.toLowerCase() === target || s.title.toLowerCase() === target);
      if (story === undefined) return reply(`I couldn't find a story called “${command.arg}”.`);
      await ctx.onStory?.(companion.id, story.id);
      return reply(`Opening “${story.title}”.`);
    }
    default:
      if (command.name === "") return { handled: false, private: false, text: command.arg };
      return reply("Unknown command. Try /say <words>, /private <words>, /stories, /story <name>, /remote, or /help.");
  }
}
