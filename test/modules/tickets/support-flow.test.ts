import { expect, test } from "bun:test";
import type { ButtonInteraction, ChatInputCommandInteraction, Guild, ModalSubmitInteraction } from "discord.js";
import { ComponentRouter } from "../../../src/core/component-router";
import type { AppContext } from "../../../src/core/context";
import { countOpenTicketsByUser } from "../../../src/db/tickets";
import { getSupportStats } from "../../../src/db/support";
import { CONFIG_KEYS } from "../../../src/lib/config";
import { recordCheckFail } from "../../../src/db/ticket-check";
import { supportModule } from "../../../src/modules/support";
import { ticketsModule } from "../../../src/modules/tickets";
import { getSession, sessionFor } from "../../../src/modules/tickets/check";
import {
  createPendingSupport,
  forgetSupportSessions,
  getPendingSupport,
  renderSupportMessage,
} from "../../../src/modules/tickets/support-flow";
import { silentContext } from "../../helpers/fakes";

const GUILD_ID = "g1";
const USER = { id: "u1", username: "alex" };

const DOCS = [
  {
    path: "/guide/help#logitech",
    title: "My Logitech mouse feels delayed, or runs at 125 Hz",
    section: "Guide",
    kind: "help" as const,
    text: "Connect the box on the dashboard. Press Force 1000 Hz.",
    url: "https://medius.k4tech.net/guide/help#logitech",
  },
  {
    path: "/dashboard/flash",
    title: "Flash",
    section: "Dashboard",
    kind: "page" as const,
    text: "Choose a release and flash both chips over USB2.",
    url: "https://medius.k4tech.net/dashboard/flash",
  },
];

function makeGuild() {
  const channelMessages: { channel: string; payload: unknown }[] = [];
  const logMessages: unknown[] = [];
  let next = 1;
  const guild = {
    id: GUILD_ID,
    name: "Medius",
    roles: { everyone: { id: "everyone" } },
    members: {
      me: { id: "bot" },
      fetch: async (id: string) => ({
        id,
        permissions: { has: () => false },
        roles: { cache: new Map() },
      }),
    },
    client: { user: { id: "bot" } },
    channels: {
      create: async (opts: { name: string }) => {
        const id = `chan-${next++}`;
        const channel = {
          id,
          name: opts.name,
          setName: async (n: string) => void (channel.name = n),
          delete: async () => {},
          send: async (payload: unknown) => void channelMessages.push({ channel: id, payload }),
        };
        return channel;
      },
      fetch: async (id: string) => ({
        isTextBased: () => true,
        send: async (payload: unknown) => void logMessages.push({ id, payload }),
      }),
    },
  };
  return { guild: guild as unknown as Guild, channelMessages, logMessages };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface Fetches {
  search: unknown[];
  jev: unknown[];
}

function stubFetch(opts: {
  docs?: typeof DOCS;
  searchStatus?: number;
  searchThrows?: boolean;
  jev?: { choice?: string; confidence?: number; needs?: number; docs?: number } | null;
} = {}): { fetchImpl: typeof fetch; calls: Fetches } {
  const calls: Fetches = { search: [], jev: [] };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const target = String(url);
    const body = JSON.parse(String(init.body ?? "{}"));
    if (target.includes("/api/support/search")) {
      calls.search.push({ url: target, body, method: init.method });
      if (opts.searchThrows) throw new Error("offline");
      if (opts.searchStatus && opts.searchStatus !== 200) return new Response("nope", { status: opts.searchStatus });
      return jsonResponse({ results: opts.docs ?? DOCS, helpUrl: "https://medius.k4tech.net/guide/help" });
    }
    if (target.includes("/v1/systemone")) {
      calls.jev.push({ url: target, body, headers: init.headers });
      if (opts.jev === null) return new Response("nope", { status: 500 });
      const j = opts.jev ?? {};
      const answers: Record<string, unknown> = {
        area: { type: "choice", choice: j.choice ?? "device", probabilities: {}, confidence: j.confidence ?? 0.92 },
        needs_human: { type: "noul", noul: j.needs ?? 0.1 },
      };
      if (body.questions?.docs_answer) answers.docs_answer = { type: "noul", noul: j.docs ?? 0.85 };
      return jsonResponse({ model: "jevos-test", answers });
    }
    throw new Error(`unexpected fetch ${target}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function supportContext(fetchImpl: typeof fetch, opts: { check?: boolean; questions?: number } = {}): AppContext {
  const ctx = silentContext();
  ctx.config.set(GUILD_ID, CONFIG_KEYS.supportAssistEnabled, true);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.supportSearchUrl, "https://docs.test/api/support/search");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.supportJevUrl, "http://jev.test:8017");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.supportAnswerCount, 2);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.modLogChannelId, "logs");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckEnabled, opts.check ?? false);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckQuestions, opts.questions ?? 1);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckRequired, opts.questions ?? 1);
  ctx.fetch = fetchImpl;
  return ctx;
}

async function runAskCommand(ctx: AppContext, guild: Guild, question = "my logitech mouse runs at 125hz") {
  const replies: unknown[] = [];
  const edits: unknown[] = [];
  const interaction = {
    guild,
    user: USER,
    options: { getString: (_name: string, _required?: boolean) => question },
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

function fakeButton(opts: { customId: string; guild: Guild; userId?: string }) {
  const updates: unknown[] = [];
  const replies: unknown[] = [];
  const editReplies: unknown[] = [];
  let deferred = false;
  const interaction = {
    customId: opts.customId,
    guild: opts.guild,
    user: { id: opts.userId ?? USER.id, username: "alex" },
    replied: false,
    deferred: false,
    isButton: () => true,
    isModalSubmit: () => false,
    update: async (p: unknown) => void updates.push(p),
    reply: async (p: unknown) => void replies.push(p),
    deferUpdate: async () => void (deferred = true),
    editReply: async (p: unknown) => void editReplies.push(p),
  };
  const router = new ComponentRouter(ticketsModule.components ?? [], silentContext());
  return { interaction, router, updates, replies, editReplies, wasDeferred: () => deferred };
}

test("the /ask command is a guild slash command named ask", () => {
  const data = supportModule.commands![0]!.data.toJSON() as { name: string; options?: { name: string; required?: boolean }[] };
  expect(data.name).toBe("ask");
  expect(data.options?.[0]).toMatchObject({ name: "question", required: true });
});

test("/ask searches the docs and asks Jev, then shows links, answers and both buttons", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits, replies } = await runAskCommand(ctx, guild);
  expect(replies).toEqual([]);
  expect(calls.search).toEqual([
    { url: "https://docs.test/api/support/search", body: { query: "my logitech mouse runs at 125hz", limit: 2 }, method: "POST" },
  ]);
  expect(calls.jev).toHaveLength(1);
  expect((calls.jev[0] as { url: string }).url).toBe("http://jev.test:8017/v1/systemone");
  const shown = JSON.stringify(edits);
  expect(shown).toContain("Docs search");
  expect(shown).toContain("https://medius.k4tech.net/guide/help#logitech");
  expect(shown).toContain("Press Force 1000 Hz.");
  expect(shown).toContain("This solved it");
  expect(shown).toContain("Still need help");
  expect(getSupportStats(ctx.db, GUILD_ID)).toEqual([
    { metric: "area", key: "device", count: 1 },
    { metric: "ask", key: "device", count: 1 },
  ]);
});

test("/ask refuses cleanly when the assistant is off and calls nothing", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = silentContext();
  ctx.fetch = fetchImpl;
  const { guild } = makeGuild();
  const { replies } = await runAskCommand(ctx, guild);
  expect(JSON.stringify(replies)).toContain("isn't enabled");
  expect(calls.search).toEqual([]);
  expect(calls.jev).toEqual([]);
});

test("/ask still offers a ticket when the docs search is down, and doesn't call Jev", async () => {
  const { fetchImpl, calls } = stubFetch({ searchThrows: true });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits } = await runAskCommand(ctx, guild);
  expect(JSON.stringify(edits)).toContain("Couldn't search the docs right now");
  expect(JSON.stringify(edits)).toContain("Open a ticket");
  expect(JSON.stringify(edits)).not.toContain("This solved it");
  expect(calls.jev).toEqual([]);
  expect(getSupportStats(ctx.db, GUILD_ID).some((s) => s.metric === "search_error")).toBe(true);
});

test("/ask with no docs match shows the Help page and opens a ticket from the button", async () => {
  const { fetchImpl, calls } = stubFetch({ docs: [] });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits } = await runAskCommand(ctx, guild);
  expect(JSON.stringify(edits)).toContain("No matching answer in the docs");
  expect(JSON.stringify(edits)).toContain("Open a ticket");
  expect(JSON.stringify(edits)).not.toContain("This solved it");
  expect((calls.jev[0] as { body: { questions: Record<string, unknown> } }).body.questions.docs_answer).toBeUndefined();
});

test("Jev failure does not block the docs answer and is counted", async () => {
  const { fetchImpl } = stubFetch({ jev: null });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  const { edits } = await runAskCommand(ctx, guild);
  expect(JSON.stringify(edits)).toContain("Press Force 1000 Hz.");
  expect(getSupportStats(ctx.db, GUILD_ID).some((s) => s.metric === "jev_error")).toBe(true);
});

test("renderSupportMessage includes up to the docs it is given and the right buttons", () => {
  const session = createPendingSupport({
    guildId: GUILD_ID,
    userId: USER.id,
    description: "q",
    docs: DOCS,
    helpUrl: "https://medius.k4tech.net/guide/help",
    searchFailed: false,
    area: "device",
  });
  const msg = renderSupportMessage(session, "ticket");
  const embed = msg.embeds[0]!.toJSON();
  expect(embed.title).toBe("Before opening a ticket");
  expect(embed.description).toContain("My Logitech mouse feels delayed, or runs at 125 Hz");
  expect(embed.description).toContain("Press Force 1000 Hz.");
  const json = JSON.stringify(msg.components);
  expect(json).toContain(`support_solved:${session.token}`);
  expect(json).toContain(`support_continue:${session.token}`);
});

test("solved closes the prompt, counts the doc and opens no ticket", async () => {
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
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.updates)).toContain("Sorted");
  expect(getPendingSupport(session.token)?.finished).toBe(true);
  expect(getSupportStats(ctx.db, GUILD_ID)).toEqual([
    { metric: "solved", key: "/guide/help#logitech", count: 1 },
  ]);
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
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.replies)).toContain("isn't your prompt");
  expect(b.updates).toEqual([]);
  expect(getPendingSupport(session.token)).toBeDefined();
});

test("Still need help with the check off opens the ticket with the docs shown in it and the mod log", async () => {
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
    area: "device",
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild });
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(b.wasDeferred()).toBe(true);
  expect(JSON.stringify(b.editReplies)).toContain("Ticket opened");
  expect(getPendingSupport(session.token)?.finished).toBe(true);
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
  expect(JSON.stringify(made.channelMessages)).toContain("Docs shown");
  expect(JSON.stringify(made.channelMessages)).toContain("https://medius.k4tech.net/guide/help#logitech");
  expect(JSON.stringify(made.logMessages)).toContain("Area");
  expect(JSON.stringify(made.logMessages)).toContain("device");
  expect(getSupportStats(ctx.db, GUILD_ID)).toEqual([
    { metric: "continued", key: "device", count: 1 },
  ]);
});

test("Still need help with the check on asks the questions, then opens with the docs context", async () => {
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
    area: "device",
  });
  const b = fakeButton({ customId: `support_continue:${session.token}`, guild: made.guild });
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.editReplies)).toContain("Question 1 of 1");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
  const live = sessionFor(GUILD_ID, USER.id)!;
  expect(live.continuation).toMatchObject({
    kind: "command",
    subject: "my logitech mouse runs at 125 hz after the update today",
    context: { area: "device", docs: [{ title: DOCS[0]!.title, url: DOCS[0]!.url }, { title: DOCS[1]!.title, url: DOCS[1]!.url }] },
  });

  // Answer the one question right through the real component handler.
  const answer = fakeButton({
    customId: `ticket_check:${live.token}:0:${live.questions[0]!.answerIndex}`,
    guild: made.guild,
  });
  await router.handle(answer.interaction as unknown as ButtonInteraction);
  expect(getSession(live.token)?.finished).toBe(true);
  expect(JSON.stringify(answer.editReplies)).toContain("Ticket opened");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
  expect(JSON.stringify(made.channelMessages)).toContain("https://medius.k4tech.net/guide/help#logitech");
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
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.updates)).toContain("expired");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
});

test("the description modal shows the docs screen before starting the check", async () => {
  const { fetchImpl, calls } = stubFetch();
  const ctx = supportContext(fetchImpl, { check: true, questions: 1 });
  const made = makeGuild();
  const callsOut: string[] = [];
  const edits: unknown[] = [];
  const subject = "my logitech mouse runs at 125 hz after the update today";
  const modal = {
    customId: "ticket_modal",
    guild: made.guild,
    user: USER,
    fields: { fields: new Map([["subject", { value: subject }]]), has: () => true, getTextInputValue: () => subject },
    isButton: () => false,
    isModalSubmit: () => true,
    deferReply: async () => void callsOut.push("deferReply"),
    editReply: async (p: unknown) => {
      callsOut.push("editReply");
      edits.push(p);
    },
  };
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(modal as unknown as ModalSubmitInteraction);
  expect(callsOut).toEqual(["deferReply", "editReply"]);
  expect(JSON.stringify(edits)).toContain("Before opening a ticket");
  expect(JSON.stringify(edits)).toContain("Press Force 1000 Hz.");
  expect(JSON.stringify(edits)).not.toContain("Question 1 of 1");
  expect(calls.search).toHaveLength(1);
  expect(calls.jev).toHaveLength(1);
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
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(modal as unknown as ModalSubmitInteraction);
  expect(JSON.stringify(edits)).toContain("Question 1 of 1");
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
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.editReplies)).toContain("at least **10 words**");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
  expect(b.wasDeferred()).toBe(true);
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
    options: {
      getSubcommand: () => "open",
      getUser: () => null,
      getString: (_name: string, _required?: boolean) => subject,
    },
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
  expect(JSON.stringify(edits)).toContain("Press Force 1000 Hz.");
  expect(JSON.stringify(edits)).not.toContain("Question 1 of 1");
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
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  expect(JSON.stringify(b.updates)).not.toContain("expired");
  expect(b.editReplies).toHaveLength(1);
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(1);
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
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(b.interaction as unknown as ButtonInteraction);
  const first = b.editReplies[0] as { components?: unknown[]; embeds?: unknown[] };
  expect(first.components).toEqual([]);
  expect(JSON.stringify(first.embeds)).toContain("You can try again");
  expect(countOpenTicketsByUser(ctx.db, GUILD_ID, USER.id)).toBe(0);
});

test("Jev escalation is counted separately", async () => {
  const { fetchImpl } = stubFetch({ jev: { needs: 0.9 } });
  const ctx = supportContext(fetchImpl);
  const { guild } = makeGuild();
  await runAskCommand(ctx, guild);
  expect(getSupportStats(ctx.db, GUILD_ID)).toEqual([
    { metric: "area", key: "device", count: 1 },
    { metric: "ask", key: "device", count: 1 },
    { metric: "jev_escalate", key: "device", count: 1 },
  ]);
});
