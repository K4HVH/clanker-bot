import { expect, test } from "bun:test";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Guild,
  Message,
  MessageContextMenuCommandInteraction,
  ModalSubmitInteraction,
} from "discord.js";
import { ComponentRouter } from "../../../src/core/component-router";
import type { AppContext } from "../../../src/core/context";
import { recordCheckFail } from "../../../src/db/ticket-check";
import { countOpenTicketsByUser } from "../../../src/db/tickets";
import { getSupportStats } from "../../../src/db/support";
import { CONFIG_KEYS } from "../../../src/lib/config";
import type { SearchDoc } from "../../../src/lib/docs-search";
import { supportModule } from "../../../src/modules/support";
import { ticketsModule } from "../../../src/modules/tickets";
import { getSession, sessionFor } from "../../../src/modules/tickets/check";
import {
  createPendingSupport,
  forgetSupportSessions,
  getPendingSupport,
  renderSupportMessage,
  runContextSearch,
  sweepSupportSessions,
} from "../../../src/modules/tickets/support-flow";
import { silentContext } from "../../helpers/fakes";
import { putState } from "../../../src/server/state";

const GUILD_ID = "g1";
const BOT_ID = "123456789012345678";
const USER = { id: "u1", username: "alex" };
const HELPER = { id: "h1", username: "helper" };
const ASKER = { id: "a1", username: "asker" };

const HELPDOC: SearchDoc = {
  path: "/guide/help#logitech",
  title: "My Logitech mouse feels delayed, or runs at 125 Hz",
  kind: "help",
  section: "Guide",
  crumb: "Help",
  caption: null,
  text: "Connect the box on the dashboard. Press Force 1000 Hz.\nOptions",
  snippet: "Connect the box on the dashboard.",
  url: "https://medius.k4tech.net/guide/help#logitech",
};
const PAGEDOC: SearchDoc = {
  path: "/dashboard/flash",
  title: "Flash",
  kind: "docs",
  section: "Dashboard",
  crumb: "Flash",
  caption: null,
  text: "Choose a release and flash both chips over USB2.",
  snippet: "Choose a release and flash both chips over USB2.",
  url: "https://medius.k4tech.net/dashboard/flash",
};
const DOCS = [HELPDOC, PAGEDOC];

interface Channel {
  id: string;
  name: string;
  isTextBased: () => boolean;
  permissionsFor: () => { has: () => boolean };
  send: (payload: unknown) => Promise<{ id: string }>;
  messages: { fetch: (id: string) => Promise<unknown> };
  edit: (payload: unknown) => Promise<void>;
}

function makeGuild(opts: { canSend?: boolean } = {}) {
  const channelMessages: { channel: string; payload: unknown }[] = [];
  const logMessages: unknown[] = [];
  const messageEdits: unknown[] = [];
  const channels = new Map<string, Channel>();
  let next = 1;
  const makeChannel = (id: string, name: string): Channel => {
    const c: Channel & { setName: (n: string) => Promise<void>; delete: () => Promise<void> } = {
      setName: async () => {},
      delete: async () => {},
      id,
      name,
      isTextBased: () => true,
      permissionsFor: () => ({ has: () => opts.canSend ?? true }),
      send: async (payload) => {
        channelMessages.push({ channel: id, payload });
        return { id: `m${next++}` };
      },
      messages: {
        fetch: async (mid) => ({
          id: mid,
          author: { id: ASKER.id, username: ASKER.username, bot: false },
          content: "my logitech mouse runs at 125hz after the update today",
          channelId: id,
        }),
      },
      edit: async (payload) => void messageEdits.push(payload),
    };
    channels.set(id, c);
    return c;
  };
  makeChannel("general", "general");
  const guild = {
    id: GUILD_ID,
    name: "Medius",
    roles: { everyone: { id: "everyone" } },
    members: {
      me: { id: "bot" },
      fetch: async (id: string) => ({
        id,
        user: { id, username: id === ASKER.id ? ASKER.username : id, bot: id === "bot" || id === BOT_ID },
        permissions: { has: () => false },
        roles: { cache: new Map() },
      }),
    },
    client: {
      user: { id: "bot" },
      users: { fetch: async (id: string) => ({ id, username: id, bot: false }) },
    },
    channels: {
      create: async (o: { name: string }) => makeChannel(`chan-${next++}`, o.name),
      fetch: async (id: string) => {
        if (channels.has(id)) return channels.get(id);
        return {
          id,
          isTextBased: () => true,
          send: async (payload: unknown) => void logMessages.push({ id, payload }),
        };
      },
      messages: { fetch: async () => null },
    },
  };
  return {
    guild: guild as unknown as Guild,
    channels,
    channelMessages,
    logMessages,
    messageEdits,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubFetch(opts: {
  docs?: SearchDoc[];
  rows?: unknown[];
  searchStatus?: number;
  searchThrows?: boolean;
  confident?: boolean;
  answerRows?: unknown[];
} = {}) {
  const calls: { url: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, body: JSON.parse(String(init.body ?? "{}")) });
    if (opts.searchThrows) throw new Error("offline");
    if (opts.searchStatus && opts.searchStatus !== 200) return new Response("nope", { status: opts.searchStatus });
    if (u.endsWith("/api/answer")) {
      const docs = (opts.docs ?? DOCS).filter((d) => d.kind === "help");
      return jsonResponse({
        query: "q",
        confident: opts.confident ?? true,
        results: opts.answerRows ?? docs.map((d, i) => ({ ...d, score: 10 - i })),
        helpUrl: "https://medius.k4tech.net/guide/help",
      });
    }
    return jsonResponse({
      query: "q",
      results: opts.rows ?? opts.docs ?? DOCS,
      helpUrl: "https://medius.k4tech.net/guide/help",
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function supportContext(fetchImpl: typeof fetch, opts: { check?: boolean; questions?: number } = {}): AppContext {
  const ctx = silentContext();
  ctx.config.set(GUILD_ID, CONFIG_KEYS.docsSearchEnabled, true);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.docsSearchUrl, "https://docs.test/api/search");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.docsAnswerUrl, "https://docs.test/api/answer");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.docsSearchResults, 2);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.modLogChannelId, "logs");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.memberLogChannelId, "logs");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckEnabled, opts.check ?? false);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckQuestions, opts.questions ?? 1);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckRequired, opts.questions ?? 1);
  putState(ctx.db, GUILD_ID, "channel", "ticket", "ticket-chan");
  ctx.fetch = fetchImpl;
  return ctx;
}

const allComponents = () => [...(ticketsModule.components ?? []), ...(supportModule.components ?? [])];

async function runAskCommand(ctx: AppContext, guild: Guild, question = "my logitech mouse runs at 125hz") {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  const interaction = {
    guild,
    user: USER,
    options: { getString: () => question },
    replied: false,
    deferred: false,
    reply: async (p: unknown) => void replies.push(p),
    deferReply: async () => {},
    editReply: async (p: unknown) => void edits.push(p),
  };
  const command = supportModule.commands![0]!;
  await command.execute(interaction as unknown as ChatInputCommandInteraction, ctx);
  return { replies, edits };
}

async function runSearchCommand(ctx: AppContext, guild: Guild, query = "flash") {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  const interaction = {
    guild,
    user: USER,
    options: { getString: () => query },
    reply: async (p: unknown) => void replies.push(p),
    deferReply: async () => {},
    editReply: async (p: unknown) => void edits.push(p),
  };
  const command = supportModule.commands![1]!;
  await command.execute(interaction as unknown as ChatInputCommandInteraction, ctx);
  return { replies, edits };
}

function fakeButton(opts: { customId: string; guild: Guild; userId?: string; messageId?: string }) {
  const updates: unknown[] = [];
  const replies: unknown[] = [];
  const followUps: unknown[] = [];
  const editReplies: unknown[] = [];
  const messageEdits: unknown[] = [];
  let deferred = false;
  const interaction = {
    customId: opts.customId,
    guild: opts.guild,
    user: { id: opts.userId ?? USER.id, username: "user" },
    replied: false,
    deferred: false,
    message: { id: opts.messageId ?? "msg-1", edit: async (p: unknown) => void messageEdits.push(p) },
    isButton: () => true,
    isModalSubmit: () => false,
    update: async (p: unknown) => void updates.push(p),
    reply: async (p: unknown) => void replies.push(p),
    followUp: async (p: unknown) => void followUps.push(p),
    deferUpdate: async () => void (deferred = true),
    editReply: async (p: unknown) => void editReplies.push(p),
  };
  return { interaction, updates, replies, followUps, editReplies, messageEdits, wasDeferred: () => deferred };
}

test("the support module registers /ask, /search, the Search docs context menu and docs search components", () => {
  expect(supportModule.commands!.map((c) => (c.data.toJSON() as { name: string }).name)).toEqual(["ask", "search"]);
  const ctxMenu = supportModule.contextCommands![0]!.data.toJSON() as { name: string; type: number };
  expect(ctxMenu.name).toBe("Search docs");
  expect(ctxMenu.type).toBe(3);
  expect(supportModule.components?.map((c) => c.customId)).toEqual(["docs_search", "docs_search_modal"]);
  expect(supportModule.listeners?.length).toBe(1);
});

test("/ask calls the answer API and shows Help answers, links and buttons", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits, replies } = await runAskCommand(ctx, guild);
  expect(replies).toEqual([]);
  expect(calls).toEqual([
    {
      url: "https://docs.test/api/answer",
      body: { query: "my logitech mouse runs at 125hz", limit: 2 },
    },
  ]);
  const shown = JSON.stringify(edits);
  expect(shown).toContain("Docs search");
  expect(shown).toContain("https://medius.k4tech.net/guide/help#logitech");
  expect(shown).toContain("Press Force 1000 Hz.");
  expect(shown).toContain("This solved it");
  expect(shown).toContain("Still need help");
  expect(getSupportStats(ctx.db, GUILD_ID)).toEqual([{ metric: "ask", key: "", count: 1 }]);
});

test("/ask refuses cleanly when docs search is off and calls nothing", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = silentContext();
  ctx.fetch = fetchImpl;
  const { guild } = makeGuild();
  const { replies } = await runAskCommand(ctx, guild);
  expect(JSON.stringify(replies)).toContain("isn't enabled");
  expect(calls).toEqual([]);
});

test("/ask shows search unavailable and offers a ticket when the endpoint is down", async () => {
  const { fetchImpl } = stubFetch({ searchThrows: true });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits } = await runAskCommand(ctx, guild);
  expect(JSON.stringify(edits)).toContain("Couldn't search the docs right now");
  expect(JSON.stringify(edits)).toContain("Open a ticket");
  expect(JSON.stringify(edits)).not.toContain("This solved it");
  expect(getSupportStats(ctx.db, GUILD_ID).some((s) => s.metric === "search_error")).toBe(true);
});

test("/ask skips empty-text entries and shows no match when every entry is empty or below confidence", async () => {
  const second = { ...HELPDOC, path: "/guide/help#in-use", title: "Another tab or program has this box open", text: "Close it or press Disconnect.", url: "https://medius.k4tech.net/guide/help#in-use" };
  const { fetchImpl } = stubFetch({ docs: [{ ...HELPDOC, text: "", snippet: "" }, second] });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits } = await runAskCommand(ctx, guild);
  expect(JSON.stringify(edits)).toContain("Close it or press Disconnect.");
  expect(JSON.stringify(edits)).not.toContain("Press Force 1000 Hz.");
  const empty = stubFetch({ docs: [{ ...HELPDOC, text: "", snippet: "" }] });
  const res2 = await runAskCommand(supportContext(empty.fetchImpl), guild);
  expect(JSON.stringify(res2.edits)).toContain("No matching answer in the docs");
  expect(JSON.stringify(res2.edits)).toContain("Open a ticket");
  const low = stubFetch({ confident: false });
  const res3 = await runAskCommand(supportContext(low.fetchImpl), guild);
  expect(JSON.stringify(res3.edits)).toContain("No matching answer in the docs");
  expect(JSON.stringify(res3.edits)).not.toContain("Press Force 1000 Hz.");
});

test("renderSupportMessage shows the answer line for Help docs, not the link labels", () => {
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "q",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const msg = renderSupportMessage(session, "ticket");
  const embed = msg.embeds[0]!.toJSON();
  expect(embed.title).toBe("Before opening a ticket");
  expect(embed.description).toContain("Press Force 1000 Hz.");
  expect(embed.description).not.toContain("Options");
  expect(JSON.stringify(msg.components)).toContain(`support_solved:${session.token}`);
  expect(JSON.stringify(msg.components)).toContain(`support_continue:${session.token}`);
});

test("ephemeral solved closes the prompt, counts the doc and opens no ticket", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "q",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const b = fakeButton({ customId: `support_solved:${session.token}`, guild });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.updates)).toContain("Sorted");
  expect(getPendingSupport(session.token)?.finished).toBe(true);
  expect(getSupportStats(ctx.db, GUILD_ID)).toEqual([{ metric: "solved", key: HELPDOC.path, count: 1 }]);
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
});

test("a solved click by another member is refused and leaves the prompt for its owner", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "q",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const b = fakeButton({ customId: `support_solved:${session.token}`, guild, userId: "u2" });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.replies)).toContain("isn't your prompt");
  expect(b.updates).toEqual([]);
  expect(getPendingSupport(session.token)).toBeDefined();
});

test("Still need help with the check off opens the ticket with docs in the opener and mod-log", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(b.wasDeferred()).toBe(true);
  expect(JSON.stringify(b.editReplies)).toContain("Ticket opened");
  expect(getPendingSupport(session.token)?.finished).toBe(true);
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
  expect(JSON.stringify(made.channelMessages)).toContain("Docs shown");
  expect(JSON.stringify(made.channelMessages)).toContain("https://medius.k4tech.net/guide/help#logitech");
  expect(JSON.stringify(made.logMessages)).toContain("Docs shown");
  expect(JSON.stringify(made.logMessages)).not.toContain("Area");
  expect(getSupportStats(ctx.db, GUILD_ID)).toEqual([{ metric: "continued", key: "", count: 1 }]);
});

test("Still need help with the check on asks questions, then opens with docs context", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  const made = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.editReplies)).toContain("Question 1 of 1");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
  const live = sessionFor(GUILD_ID, USER.id)!;
  expect(live.continuation).toMatchObject({
    kind: "command",
    subject: "my logitech mouse runs at 125 hz after the update today",
    context: { docs: [{ title: HELPDOC.title, url: HELPDOC.url }, { title: PAGEDOC.title, url: PAGEDOC.url }] },
  });
  const answer = fakeButton({ customId: `ticket_check:${live.token}:0:${live.questions[0]!.answerIndex}`, guild: made.guild });
  await router.handle(answer.interaction as unknown as ButtonInteraction);
  expect(getSession(live.token)?.finished).toBe(true);
  expect(JSON.stringify(answer.editReplies)).toContain("Ticket opened");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
  expect(JSON.stringify(made.channelMessages)).toContain("https://medius.k4tech.net/guide/help#logitech");
});

test("a short /ask question cannot bypass the ticket minimum description", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "hi",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.editReplies)).toContain("at least **10 words**");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
});

test("an expired prompt cannot open a ticket", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "q",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    now: Date.now() - 20 * 60_000,
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.updates)).toContain("expired");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
});

test("a cooldown reply clears the docs buttons", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  recordCheckFail(ctx.db, GUILD_ID, USER.id, Date.now());
  const made = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  const first = b.editReplies[0] as { components?: unknown[]; embeds?: unknown[] };
  expect(first.components).toEqual([]);
  expect(JSON.stringify(first.embeds)).toContain("You can try again");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
});

test("a double click on Still need help is acknowledged quietly, not painted expired", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild });
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.updates)).not.toContain("expired");
  expect(b.editReplies).toHaveLength(1);
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
});

test("the description modal shows the docs screen before starting the check", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  const made = makeGuild();
  const out: string[] = [];
  const edits: unknown[] = [];
  const subject = "my logitech mouse runs at 125 hz after the update today";
  const modal = {
    customId: "ticket_modal",
    guild: made.guild,
    user: USER,
    fields: { fields: new Map([["subject", { value: subject }]]), has: () => true, getTextInputValue: () => subject },
    isButton: () => false,
    isModalSubmit: () => true,
    deferReply: async () => void out.push("deferReply"),
    editReply: async (p: unknown) => {
      out.push("editReply");
      edits.push(p);
    },
  };
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(modal as unknown as ModalSubmitInteraction);
  expect(out).toEqual(["deferReply", "editReply"]);
  expect(JSON.stringify(edits)).toContain("Before opening a ticket");
  expect(JSON.stringify(edits)).toContain("Press Force 1000 Hz.");
  expect(JSON.stringify(edits)).not.toContain("Question 1 of 1");
  expect(calls).toHaveLength(1);
  expect(getSupportStats(ctx.db, GUILD_ID).some((s) => s.metric === "ticket_prompt")).toBe(true);
});

test("when the docs search is down the description modal falls straight through to the check", async () => {
  const { fetchImpl } = stubFetch({ searchThrows: true });
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  const made = makeGuild();
  const edits: unknown[] = [];
  const subject = "my logitech mouse runs at 125 hz after the update today";
  const modal = {
    customId: "ticket_modal",
    guild: made.guild,
    user: USER,
    fields: { fields: new Map([["subject", { value: subject }]]), has: () => true, getTextInputValue: () => subject },
    isButton: () => false,
    isModalSubmit: () => true,
    deferReply: async () => {},
    editReply: async (p: unknown) => void edits.push(p),
  };
  const router = new ComponentRouter(allComponents(), ctx);
  await router.handle(modal as unknown as ModalSubmitInteraction);
  expect(JSON.stringify(edits)).toContain("Question 1 of 1");
});

test("/ticket open for a member shows the docs screen before the check", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCategoryId, "cat1");
  const made = makeGuild();
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  const deferred: unknown[] = [];
  const subject = "my logitech mouse runs at 125 hz after the update today";
  const interaction = {
    guild: made.guild,
    guildId: GUILD_ID,
    user: USER,
    options: { getSubcommand: () => "open", getUser: () => null, getString: () => subject },
    memberPermissions: { has: () => false },
    reply: async (p: unknown) => void replies.push(p),
    deferReply: async (p: unknown) => void deferred.push(p),
    editReply: async (p: unknown) => void edits.push(p),
  };
  const command = ticketsModule.commands![0]!;
  await command.execute(interaction as unknown as ChatInputCommandInteraction, ctx);
  expect(replies).toEqual([]);
  expect(deferred).toHaveLength(1);
  expect(JSON.stringify(edits)).toContain("Before opening a ticket");
  expect(JSON.stringify(edits)).not.toContain("Question 1 of 1");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
});

test("docs_search opens a modal, and its submit shows the docs screen", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const router = new ComponentRouter(allComponents(), ctx);
  const modals: unknown[] = [];
  await router.handle({
    customId: "docs_search",
    guild: made.guild,
    guildId: GUILD_ID,
    user: USER,
    isButton: () => true,
    isModalSubmit: () => false,
    reply: async () => {},
    showModal: async (m: unknown) => void modals.push(m),
  } as unknown as ButtonInteraction);
  expect(modals).toHaveLength(1);
  const edits: unknown[] = [];
  const question = "my logitech mouse runs at 125hz";
  const modal = {
    customId: "docs_search_modal",
    guild: made.guild,
    user: USER,
    fields: { getTextInputValue: () => question },
    isButton: () => false,
    isModalSubmit: () => true,
    deferReply: async () => {},
    editReply: async (p: unknown) => void edits.push(p),
  };
  await router.handle(modal as unknown as ModalSubmitInteraction);
  expect(JSON.stringify(edits)).toContain("Docs search");
  expect(JSON.stringify(edits)).toContain("Press Force 1000 Hz.");
});

function fakeMessage(opts: {
  content: string;
  authorId?: string;
  mentionsBot?: boolean;
  referenced?: { id: string; author: { id: string; bot?: boolean }; content: string } | null;
  canSend?: boolean;
  bot?: boolean;
  guild?: Guild;
}) {
  const sent: unknown[] = [];
  const author = { id: opts.authorId ?? ASKER.id, username: "author", bot: opts.bot ?? false };
  const mentionsBot = opts.mentionsBot ?? opts.content.includes(`<@${BOT_ID}>`);
  const channelId = "general";
  let fetchCalls = 0;
  const channel = {
    id: channelId,
    isThread: () => false,
    permissionsFor: () => ({ has: () => opts.canSend ?? true }),
    messages: {
      fetch: async (id: string) => {
        fetchCalls++;
        return opts.referenced ?? { id, author: { id: "other", username: "other", bot: false }, content: "" };
      },
    },
    send: async (p: unknown) => {
      sent.push(p);
      return { id: "sent-1" };
    },
  };
  const message = {
    id: "msg-1",
    guildId: GUILD_ID,
    channelId,
    author,
    content: opts.content,
    client: { user: { id: BOT_ID } },
    guild: opts.guild ?? { members: { me: { id: BOT_ID } } },
    channel,
    reference: opts.referenced ? { messageId: opts.referenced.id } : null,
    mentions: {
      users: new Map(mentionsBot ? [[BOT_ID, { id: BOT_ID }]] : []),
      repliedUser: opts.referenced ? { id: opts.referenced.author.id } : null,
    },
    inGuild: () => true,
  };
  return { message: message as unknown as Message, sent, fetches: () => fetchCalls };
}

const mentionListener = () => supportModule.listeners![0]!;
const emitMessage = async (ctx: AppContext, message: Message) => {
  await (mentionListener().handle as (ctx: AppContext, ...args: unknown[]) => Promise<void> | void)(ctx, message);
};

test("@mention in chat posts a public docs answer with no buttons and a ticket-channel footer", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const fm = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz` });
  await emitMessage(ctx, fm.message);
  expect(calls[0]!.url).toBe("https://docs.test/api/answer");
  expect(calls[0]!.body).toMatchObject({ query: "my logitech mouse runs at 125hz", limit: 2 });
  expect(fm.sent).toHaveLength(1);
  const payload = fm.sent[0] as { embeds: unknown[]; components?: unknown; allowedMentions: unknown };
  expect(JSON.stringify(payload.embeds)).toContain("Press Force 1000 Hz.");
  expect(JSON.stringify(payload.embeds)).toContain("Still need help? Open <#ticket-chan>.");
  expect(JSON.stringify(payload.embeds)).not.toContain("Use **Still need help** below");
  expect(payload.components).toBeUndefined();
  expect(payload.allowedMentions).toEqual({ parse: [], users: [] });
});

test("public mentions reply with the public no-match screen on low confidence, no matches, or a failed lookup", async () => {
  const cases: { opts: Parameters<typeof stubFetch>[0]; expected: string }[] = [
    { opts: { docs: [] }, expected: "No matching answer in the docs. Try the [Help page](https://medius.k4tech.net/guide/help)." },
    { opts: { searchThrows: true }, expected: "Couldn't search the docs right now. You can try the [Help page](https://docs.test/guide/help)." },
    { opts: { confident: false }, expected: "No matching answer in the docs. Try the [Help page](https://medius.k4tech.net/guide/help)." },
  ];
  for (const { opts, expected } of cases) {
    const { fetchImpl } = stubFetch(opts);
    const ctx = supportContext(fetchImpl);
    const fm = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: `u-${JSON.stringify(opts)}` });
    await emitMessage(ctx, fm.message);
    expect(fm.sent, JSON.stringify(opts)).toHaveLength(1);
    const payload = fm.sent[0] as { embeds: unknown[]; components?: unknown; allowedMentions: unknown };
    const text = JSON.stringify(payload.embeds);
    expect(text).toContain(expected);
    expect(text).toContain("Still need help? Open <#ticket-chan>.");
    expect(text).not.toContain("below");
    expect(payload.components).toBeUndefined();
    expect(payload.allowedMentions).toEqual({ parse: [], users: [] });
  }
});

test("a helper replying to another user's message and mentioning the bot searches the referenced message and pings the asker once", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const fm = fakeMessage({
    content: `<@${BOT_ID}> this one`,
    authorId: HELPER.id,
    mentionsBot: true,
    referenced: { id: "target-1", author: { id: ASKER.id }, content: "my logitech mouse runs at 125hz" },
  });
  await emitMessage(ctx, fm.message);
  expect(calls[0]!.body).toMatchObject({ query: "my logitech mouse runs at 125hz" });
  const payload = fm.sent[0] as { content: string; allowedMentions: { users: string[] }; reply: unknown };
  expect(payload.content).toContain(`<@${ASKER.id}>`);
  expect(payload.allowedMentions.users).toEqual([ASKER.id]);
  expect(payload.reply).toBeDefined();
});

test("reply to a bot message triggers search on the new text, and skips bots, tickets, logs, unsendable channels and cooldown", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const replyToBot = fakeMessage({
    content: "my logitech mouse runs at 125hz",
    authorId: "u-reply",
    referenced: { id: "bot-msg", author: { id: BOT_ID, bot: true }, content: "old answer" },
  });
  await emitMessage(ctx, replyToBot.message);
  expect(replyToBot.sent).toHaveLength(1);

  const botMessage = fakeMessage({ content: `<@${BOT_ID}> hi`, bot: true });
  await emitMessage(ctx, botMessage.message);
  expect(botMessage.sent).toHaveLength(0);

  const noSend = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, canSend: false });
  await emitMessage(ctx, noSend.message);
  expect(noSend.sent).toHaveLength(0);

  const empty = fakeMessage({ content: `<@${BOT_ID}> ` });
  await emitMessage(ctx, empty.message);
  expect(empty.sent).toHaveLength(0);

  const first = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: "u9" });
  await emitMessage(ctx, first.message);
  const second = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: "u9" });
  await emitMessage(ctx, second.message);
  expect(first.sent).toHaveLength(1);
  expect(second.sent).toHaveLength(0);
  expect(calls.length).toBeGreaterThan(0);
});

test("public prompt buttons never repaint the answer: solved clears buttons, helper denial stays ephemeral, asker continues via check", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  const made = makeGuild();
  const router = new ComponentRouter(allComponents(), ctx);
  const session = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    triggerId: HELPER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
    channelId: "general",
  });

  // A non-staff helper cannot open a ticket for someone else: ephemeral denial, buttons stay.
  const helperClick = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild, userId: HELPER.id });
  await router.handle(helperClick.interaction as unknown as ButtonInteraction);
  expect(helperClick.wasDeferred()).toBe(true);
  expect(JSON.stringify(helperClick.followUps)).toContain("Only the person who asked or staff");
  expect(helperClick.messageEdits).toEqual([]);
  expect(getPendingSupport(session.token)?.finished).toBeUndefined();

  // Solved by the helper removes buttons, keeps the public embed, and counts the doc.
  const solved = fakeButton({ customId: `support_solved:${session.token}`, guild: made.guild, userId: HELPER.id });
  await router.handle(solved.interaction as unknown as ButtonInteraction);
  expect(solved.messageEdits).toEqual([{ components: [] }]);
  expect(solved.updates).toEqual([]);
  expect(getPendingSupport(session.token)?.finished).toBe(true);

  // Asker continues: public buttons cleared, ephemeral check question, then ticket opens ephemerally.
  const session2 = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    triggerId: HELPER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
    channelId: "general",
  });
  const askerClick = fakeButton({ customId: `support_continue:${session2.token}`, guild: made.guild, userId: ASKER.id });
  await router.handle(askerClick.interaction as unknown as ButtonInteraction);
  expect(askerClick.messageEdits).toEqual([{ components: [] }]);
  expect(JSON.stringify(askerClick.followUps)).toContain("Question 1 of 1");
  expect(askerClick.followUps[0]).toMatchObject({ flags: 64 });
  const live = sessionFor(GUILD_ID, ASKER.id)!;
  expect(live).toBeDefined();
  const answer = fakeButton({ customId: `ticket_check:${live.token}:0:${live.questions[0]!.answerIndex}`, guild: made.guild, userId: ASKER.id });
  await router.handle(answer.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(answer.editReplies)).toContain("Ticket opened");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, ASKER.id)).toBe(1);
});

test("an expired public prompt clears its buttons and replies ephemerally", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const router = new ComponentRouter(allComponents(), ctx);
  const session = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    triggerId: ASKER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
    now: Date.now() - 20 * 60_000,
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild, userId: ASKER.id });
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(b.messageEdits).toEqual([{ components: [] }]);
  expect(JSON.stringify(b.followUps)).toContain("expired");
});

test("context menu Search docs shows an ephemeral answer, offers Post to channel, and only staff get Open ticket for author", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const run = async (userId: string) => {
    const edits: unknown[] = [];
    const interaction = {
      guild: made.guild,
      user: { id: userId, username: userId },
      targetMessage: {
        id: "target-msg",
        author: { id: ASKER.id, username: ASKER.username, bot: false },
        content: "my logitech mouse runs at 125hz",
        channelId: "general",
      },
      deferReply: async () => {},
      editReply: async (p: unknown) => void edits.push(p),
      reply: async () => {},
    };
    await runContextSearch(interaction as unknown as MessageContextMenuCommandInteraction, ctx);
    return JSON.stringify(edits);
  };
  const member = await run(HELPER.id);
  expect(member).toContain("Docs search");
  expect(member).toContain("Post to channel");
  expect(member).not.toContain("Open ticket for author");

  const staffGuild = makeGuild();
  const origFetch = staffGuild.guild.members.fetch;
  (staffGuild.guild.members as { fetch: unknown }).fetch = async (id: string) =>
    id === "staff"
      ? { id, user: { id, username: "staff", bot: false }, permissions: { has: () => true }, roles: { cache: new Map() } }
      : origFetch(id);
  const edits: unknown[] = [];
  await runContextSearch(
    {
      guild: staffGuild.guild,
      user: { id: "staff", username: "staff" },
      targetMessage: {
        id: "target-msg",
        author: { id: ASKER.id, username: ASKER.username, bot: false },
        content: "my logitech mouse runs at 125hz",
        channelId: "general",
      },
      deferReply: async () => {},
      editReply: async (p: unknown) => void edits.push(p),
      reply: async () => {},
    } as unknown as MessageContextMenuCommandInteraction,
    ctx,
  );
  expect(JSON.stringify(edits)).toContain("Open ticket for author");
});

test("Post to channel posts the answer publicly citing the asker with no buttons", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const router = new ComponentRouter(allComponents(), ctx);
  const session = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    triggerId: HELPER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "helper",
    channelId: "general",
    targetMessageId: "target-msg",
  });
  const b = fakeButton({ customId: `docs_post:${session.token}`, guild: made.guild, userId: HELPER.id });
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(b.wasDeferred()).toBe(true);
  expect(JSON.stringify(b.editReplies)).toContain("Posted");
  const publicMsg = made.channelMessages.find((m) => m.channel === "general")!;
  const payload = publicMsg.payload as { components?: unknown; embeds?: unknown };
  expect(JSON.stringify(publicMsg.payload)).toContain(`<@${ASKER.id}>`);
  expect(JSON.stringify(publicMsg.payload)).toContain("Press Force 1000 Hz.");
  expect(payload.components).toBeUndefined();
  expect(JSON.stringify(payload.embeds)).toContain("Still need help? Open <#ticket-chan>.");
});

test("forgetting a member drops their pending description prompt", () => {
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "my private problem",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const other = createPendingSupport({
    guildId: GUILD_ID,
    userId: "u2",
    description: "someone else's problem",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  forgetSupportSessions(GUILD_ID, USER.id);
  expect(getPendingSupport(session.token)).toBeUndefined();
  expect(getPendingSupport(other.token)).toBeDefined();
});

function makeStaff(guild: Guild) {
  const orig = (guild.members as { fetch: (id: string) => Promise<unknown> }).fetch;
  (guild.members as { fetch: (id: string) => Promise<unknown> }).fetch = async (id: string) =>
    id === "staff"
      ? { id, user: { id, username: "staff", bot: false }, permissions: { has: () => true }, roles: { cache: new Map() } }
      : orig(id);
}

test("public prompt staff click opens a ticket for the asker without the check and keeps the public answer", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  const made = makeGuild();
  makeStaff(made.guild);
  const router = new ComponentRouter(allComponents(), ctx);
  const session = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    triggerId: HELPER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
    channelId: "general",
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild, userId: "staff" });
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(b.messageEdits).toEqual([{ components: [] }]);
  expect(JSON.stringify(b.followUps)).toContain("Ticket opened");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, ASKER.id)).toBe(1);
  expect(sessionFor(GUILD_ID, ASKER.id)).toBeUndefined();
});

test("staff can open a ticket for a message author from the context menu result", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  makeStaff(made.guild);
  const router = new ComponentRouter(allComponents(), ctx);
  const session = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    triggerId: HELPER.id,
    description: "my logitech mouse runs at 125 hz after the update today",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "helper",
    channelId: "general",
    targetMessageId: "target-msg",
  });
  const nonStaff = fakeButton({ customId: `docs_open:${session.token}`, guild: made.guild, userId: HELPER.id });
  await router.handle(nonStaff.interaction as unknown as ButtonInteraction);
  expect(nonStaff.wasDeferred()).toBe(true);
  expect(JSON.stringify(nonStaff.followUps)).toContain("Only staff");
  const staff = fakeButton({ customId: `docs_open:${session.token}`, guild: made.guild, userId: "staff" });
  await router.handle(staff.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(staff.editReplies)).toContain("Ticket opened for");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, ASKER.id)).toBe(1);
});

test("mentions in the configured log channel are skipped", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.modLogChannelId, "general");
  const fm = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: "u-logs" });
  await emitMessage(ctx, fm.message);
  expect(fm.sent).toHaveLength(0);
  expect(calls).toEqual([]);
});


test("/ask treats a non-Help row from the answer API as an unavailable lookup", async () => {
  const { fetchImpl } = stubFetch({ answerRows: [PAGEDOC] });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits } = await runAskCommand(ctx, guild);
  const text = JSON.stringify(edits);
  expect(text).toContain("Couldn't search the docs right now");
  expect(text).toContain("Open a ticket");
});

test("a helper's context-menu result without docs points only at the Help page", async () => {
  const { fetchImpl } = stubFetch({ docs: [] });
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  const edits: unknown[] = [];
  await runContextSearch(
    {
      guild: made.guild,
      user: { id: HELPER.id, username: HELPER.username },
      targetMessage: {
        id: "target-msg",
        author: { id: ASKER.id, username: ASKER.username, bot: false },
        content: "how do i flash",
        channelId: "general",
      },
      deferReply: async () => {},
      editReply: async (p: unknown) => void edits.push(p),
      reply: async () => {},
    } as unknown as MessageContextMenuCommandInteraction,
    ctx,
  );
  const text = JSON.stringify(edits);
  expect(text).toContain("No matching answer in the docs");
  expect(text).not.toContain("below");
  expect(text).not.toContain("Post to channel");
});

test("a context menu search on a bot message offers no post or ticket buttons", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  makeStaff(made.guild);
  const edits: unknown[] = [];
  await runContextSearch(
    {
      guild: made.guild,
      user: { id: "staff", username: "staff" },
      targetMessage: {
        id: "target-msg",
        author: { id: BOT_ID, username: "Clanker", bot: true },
        content: "Press Force 1000 Hz.",
        channelId: "general",
      },
      deferReply: async () => {},
      editReply: async (p: unknown) => void edits.push(p),
      reply: async () => {},
    } as unknown as MessageContextMenuCommandInteraction,
    ctx,
  );
  const text = JSON.stringify(edits);
  expect(text).toContain("Press Force 1000 Hz.");
  expect(text).not.toContain("Post to channel");
  expect(text).not.toContain("Open ticket for author");
});

test("staff can open a ticket on behalf of a short public prompt, but not for a bot or missing member", async () => {
  const { fetchImpl } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const made = makeGuild();
  makeStaff(made.guild);
  const router = new ComponentRouter(allComponents(), ctx);
  const short = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    triggerId: HELPER.id,
    description: "help",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
    channelId: "general",
  });
  const b = fakeButton({ customId: `support_continue:${short.token}`, guild: made.guild, userId: "staff" });
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.followUps)).toContain("Ticket opened");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, ASKER.id)).toBe(1);

  const botAsk = createPendingSupport({
    guildId: GUILD_ID,
    askerId: BOT_ID,
    triggerId: HELPER.id,
    description: "a bot message asking for help",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
    channelId: "general",
  });
  const botClick = fakeButton({ customId: `support_continue:${botAsk.token}`, guild: made.guild, userId: "staff" });
  await router.handle(botClick.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(botClick.followUps)).toContain("Bots don't get tickets");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, BOT_ID)).toBe(0);

  const staffOpen = createPendingSupport({
    guildId: GUILD_ID,
    askerId: BOT_ID,
    triggerId: HELPER.id,
    description: "a bot message",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "helper",
    channelId: "general",
  });
  const openClick = fakeButton({ customId: `docs_open:${staffOpen.token}`, guild: made.guild, userId: "staff" });
  await router.handle(openClick.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(openClick.editReplies)).toContain("Can't open a ticket");
});

test("direct mention keeps other mentions, while a helper's referenced message strips all mentions", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const direct = fakeMessage({ content: `<@${BOT_ID}> ask <@999999999999999999> about flash`, authorId: "u-direct" });
  await emitMessage(ctx, direct.message);
  expect((calls[0]!.body as { query: string }).query).toContain("<@999999999999999999>");

  const helper = fakeMessage({
    content: `<@${BOT_ID}> this one`,
    authorId: "u-helper",
    mentionsBot: true,
    referenced: { id: "target-2", author: { id: ASKER.id }, content: `hey <@999999999999999999> how do i flash` },
  });
  await emitMessage(ctx, helper.message);
  expect((calls[1]!.body as { query: string }).query).toBe("hey how do i flash");
});

test("skipped log channels fetch no referenced message, and sweeping clears the public cooldown", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.modLogChannelId, "general");
  const skipped = fakeMessage({
    content: `<@${BOT_ID}> this one`,
    authorId: "u-skip",
    mentionsBot: true,
    referenced: { id: "target-3", author: { id: ASKER.id }, content: "my logitech mouse runs at 125hz" },
  });
  await emitMessage(ctx, skipped.message);
  expect(skipped.sent).toHaveLength(0);
  expect(skipped.fetches()).toBe(0);

  ctx.config.set(GUILD_ID, CONFIG_KEYS.modLogChannelId, "logs");
  const first = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: "u-cool" });
  const second = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: "u-cool" });
  await emitMessage(ctx, first.message);
  await emitMessage(ctx, second.message);
  expect(first.sent).toHaveLength(1);
  expect(second.sent).toHaveLength(0);
  sweepSupportSessions(Date.now() + 20_000);
  const third = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: "u-cool" });
  await emitMessage(ctx, third.message);
  expect(third.sent).toHaveLength(1);
});

test("@mention moderation commands are left to the memes module and do not trigger a docs search", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  for (const [i, content] of [
    `<@${BOT_ID}> ban <@999999999999999999>`,
    `<@${BOT_ID}> timeout <@999999999999999999> 10m`,
    `<@!${BOT_ID}> kick <@999999999999999999>`,
  ].entries()) {
    const fm = fakeMessage({ content, authorId: `u-meme-${i}` });
    await emitMessage(ctx, fm.message);
    expect(fm.sent, content).toHaveLength(0);
  }
  expect(calls).toEqual([]);
  const normal = fakeMessage({ content: `<@${BOT_ID}> how do i ban a device on the box`, authorId: "u-question" });
  await emitMessage(ctx, normal.message);
  expect(normal.sent).toHaveLength(1);
  expect(calls).toHaveLength(1);
});

test("long mention messages still fit the search API limits", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const fm = fakeMessage({ content: `<@${BOT_ID}> ` + "x".repeat(1200), authorId: "u-long" });
  await emitMessage(ctx, fm.message);
  expect(fm.sent).toHaveLength(1);
  const body = calls[0]!.body as { query: string };
  expect(body.query).toHaveLength(500);
});


test("public docs embeds link the ticket channel, and fall back to the ticket panel without one", () => {
  const withChannel = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    description: "q",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
    ticketChannelId: "ticket-chan",
  });
  const msg = renderSupportMessage(withChannel, "ask");
  expect(msg.components).toEqual([]);
  const description = msg.embeds[0]!.toJSON().description!;
  expect(description).toContain("Still need help? Open <#ticket-chan>.");
  expect(description).not.toContain("below");

  const without = createPendingSupport({
    guildId: GUILD_ID,
    askerId: ASKER.id,
    description: "q",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    source: "public",
  });
  expect(renderSupportMessage(without, "ask").embeds[0]!.toJSON().description).toContain(
    "Still need help? Open a ticket from the ticket panel.",
  );
});


test("/search calls the full search API and shows pages, APIs and functions ephemerally", async () => {
  const { fetchImpl, calls } = stubFetch({ docs: [PAGEDOC] });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { replies, edits } = await runSearchCommand(ctx, guild, "move_rel");
  expect(replies).toEqual([]);
  expect(calls).toEqual([
    {
      url: "https://docs.test/api/search",
      body: { query: "move_rel", limit: 2, kinds: ["help", "docs", "releases", "devices"] },
    },
  ]);
  const shown = JSON.stringify(edits);
  expect(shown).toContain("Docs search");
  expect(shown).toContain("Choose a release and flash both chips over USB2.");
  expect(shown).toContain("https://medius.k4tech.net/dashboard/flash");
  expect(shown).not.toContain("support_continue:");

  const headings = stubFetch({ docs: [{ ...PAGEDOC, title: "Install", crumb: "Help", text: "", snippet: "", url: "https://medius.k4tech.net/guide/help#q-install" }] });
  const heading = await runSearchCommand(supportContext(headings.fetchImpl), guild, "install");
  expect(JSON.stringify(heading.edits)).toContain("[Install](https://medius.k4tech.net/guide/help#q-install)");
  expect(JSON.stringify(heading.edits)).not.toContain("Choose a release");
});

test("/search refuses cleanly when docs search is off and reports an empty search or failure", async () => {
  const off = stubFetch();
  const ctx = silentContext();
  ctx.fetch = off.fetchImpl;
  const { guild } = makeGuild();
  const { replies } = await runSearchCommand(ctx, guild);
  expect(JSON.stringify(replies)).toContain("isn't enabled");
  expect(off.calls).toEqual([]);

  const none = stubFetch({ docs: [] });
  const empty = await runSearchCommand(supportContext(none.fetchImpl), guild);
  expect(JSON.stringify(empty.edits)).toContain("No matching docs");
  expect(JSON.stringify(empty.edits)).toContain("guide/help");

  const down = stubFetch({ searchThrows: true });
  const downCtx = supportContext(down.fetchImpl);
  const failed = await runSearchCommand(downCtx, guild);
  expect(JSON.stringify(failed.edits)).toContain("Couldn't search the docs right now");
  expect(getSupportStats(downCtx.db, GUILD_ID).some((s) => s.metric === "search_error")).toBe(true);
});


test("/ask logs answer, no-match and failure lookups, and respects the support log toggle", async () => {
  const ctx = supportContext(stubFetch().fetchImpl);
  const made = makeGuild();
  await runAskCommand(ctx, made.guild, "my logitech question");
  const logged = JSON.stringify(made.logMessages);
  expect(logged).toContain("Docs answer");
  expect(logged).toContain("my logitech question");
  expect(logged).toContain(USER.id);
  expect(logged).toContain("/ask");
  expect(logged).toContain(HELPDOC.url);

  const none = makeGuild();
  await runAskCommand(supportContext(stubFetch({ docs: [] }).fetchImpl), none.guild, "no answer here");
  const noMatch = JSON.stringify(none.logMessages);
  expect(noMatch).toContain("Docs: no match");
  expect(noMatch).toContain("no answer here");

  const down = makeGuild();
  await runAskCommand(supportContext(stubFetch({ searchThrows: true }).fetchImpl), down.guild, "endpoint down");
  const failed = JSON.stringify(down.logMessages);
  expect(failed).toContain("Docs lookup failed");
  expect(failed).toContain("endpoint down");

  ctx.config.set(GUILD_ID, CONFIG_KEYS.logSupportEvents, false);
  const off = makeGuild();
  await runAskCommand(ctx, off.guild, "do not log me");
  expect(off.logMessages).toEqual([]);
});

test("/search logs its results, empty searches and failures", async () => {
  const made = makeGuild();
  await runSearchCommand(supportContext(stubFetch({ docs: [PAGEDOC] }).fetchImpl), made.guild, "flash");
  const logged = JSON.stringify(made.logMessages);
  expect(logged).toContain("Docs search");
  expect(logged).toContain("flash");
  expect(logged).toContain(PAGEDOC.url);

  const none = makeGuild();
  await runSearchCommand(supportContext(stubFetch({ docs: [] }).fetchImpl), none.guild, "nothing");
  expect(JSON.stringify(none.logMessages)).toContain("Docs search: no match");

  const down = makeGuild();
  await runSearchCommand(supportContext(stubFetch({ searchThrows: true }).fetchImpl), down.guild, "down");
  expect(JSON.stringify(down.logMessages)).toContain("Docs search failed");
});

test("public mentions log the lookup and the triggering message", async () => {
  const made = makeGuild();
  const ctx = supportContext(stubFetch().fetchImpl);
  const fm = fakeMessage({ content: `<@${BOT_ID}> my logitech mouse runs at 125hz`, authorId: "u-log", guild: made.guild });
  await emitMessage(ctx, fm.message);
  const logged = JSON.stringify(made.logMessages);
  expect(logged).toContain("Docs answer");
  expect(logged).toContain("Public @mention");
  expect(logged).toContain("https://discord.com/channels/g1/general/msg-1");
  expect(logged).toContain(HELPDOC.url);
});

test("context menu lookups and support buttons log their actions", async () => {
  const made = makeGuild();
  const ctx = supportContext(stubFetch().fetchImpl);
  const edits: unknown[] = [];
  await runContextSearch(
    {
      guild: made.guild,
      user: HELPER,
      targetMessage: { id: "target-9", author: { id: ASKER.id, username: ASKER.username, bot: false }, content: "my logitech mouse runs at 125hz", channelId: "general" },
      deferReply: async () => {},
      editReply: async (p: unknown) => void edits.push(p),
      reply: async () => {},
    } as unknown as MessageContextMenuCommandInteraction,
    ctx,
  );
  const ctxLog = JSON.stringify(made.logMessages);
  expect(ctxLog).toContain("Docs answer");
  expect(ctxLog).toContain("Search docs menu");
  expect(ctxLog).toContain(ASKER.id);

  const solved = makeGuild();
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "my logitech mouse runs at 125hz",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
  });
  const router = new ComponentRouter(allComponents(), ctx);
  const b = fakeButton({ customId: `support_solved:${session.token}`, guild: solved.guild });
  await router.handle(b.interaction as unknown as ButtonInteraction);
  const solvedLog = JSON.stringify(solved.logMessages);
  expect(solvedLog).toContain("Docs marked solved");
  expect(solvedLog).toContain("my logitech mouse runs at 125hz");
  expect(solvedLog).toContain(HELPDOC.url);
});
