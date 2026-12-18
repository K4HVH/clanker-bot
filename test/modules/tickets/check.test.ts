import { beforeEach, expect, test } from "bun:test";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Guild,
  ModalSubmitInteraction,
  User,
} from "discord.js";
import { ComponentRouter } from "../../../src/core/component-router";
import type { AppContext } from "../../../src/core/context";
import { getCheckResult, getFamilyStats, recordCheckFail, recordCheckPass, recordFamilyResults } from "../../../src/db/ticket-check";
import { ticketsModule } from "../../../src/modules/tickets";
import { CONFIG_KEYS } from "../../../src/lib/config";
import { type CheckQuestion, cooldownMs } from "../../../src/lib/ticket-check";
import {
  answerSession,
  clearCheckSession,
  type Continuation,
  gateTicket,
  takePassNote,
  dropSession,
  getSession,
  newSession,
  putSession,
  readPolicy,
  sessionFor,
  sweepSessions,
} from "../../../src/modules/tickets/check";
import { silentContext } from "../../helpers/fakes";

test("readPolicy comes back with the registry defaults", () => {
  const ctx = silentContext();
  expect(readPolicy(ctx, "g")).toEqual({
    enabled: false,
    categories: ["reasoning", "english"],
    questions: 3,
    required: 3,
    seconds: 180,
    passDays: 30,
    cooldownMinutes: 30,
    exemptStaff: true,
    exemptRoles: [],
    introText:
      "You need to pass a short intelligence check before you can open a ticket. Tickets are handled by a small team, so they're kept for the problems that need one. Read each question carefully.",
  });
});

// An empty default would mean every guild that never touches this setting shows people a
// bare question with no word about why they are being asked anything.
test("the intro text ships with something to say", () => {
  expect(readPolicy(silentContext(), "g").introText.trim().length).toBeGreaterThan(0);
});

test("readPolicy reads the category list, falling back when it is nonsense", () => {
  const ctx = silentContext();
  ctx.config.set("g", CONFIG_KEYS.ticketCheckCategories, ["electronics"]);
  expect(readPolicy(ctx, "g").categories).toEqual(["reasoning", "english"]);
  ctx.config.set("g", CONFIG_KEYS.ticketCheckCategories, ["english"]);
  expect(readPolicy(ctx, "g").categories).toEqual(["english"]);
});

// Two independent knobs can be set to contradict each other, and "must get 5 of 3 right"
// is a gate nobody can pass. Clamping beats rejecting: the guild still gets a check.
test("readPolicy clamps the pass mark to the number of questions asked", () => {
  const ctx = silentContext();
  ctx.config.set("g", CONFIG_KEYS.ticketCheckQuestions, 2);
  ctx.config.set("g", CONFIG_KEYS.ticketCheckRequired, 5);
  expect(readPolicy(ctx, "g").required).toBe(2);
});

test("readPolicy keeps only real role IDs from the exempt list", () => {
  const ctx = silentContext();
  ctx.config.set("g", CONFIG_KEYS.ticketCheckExemptRoles, "123456789012345678, nope\n987654321098765432");
  expect(readPolicy(ctx, "g").exemptRoles).toEqual(["123456789012345678", "987654321098765432"]);
});


// ── session state machine ───────────────────────────────────────────────────

const question = (answerIndex: number): CheckQuestion => ({
  category: "reasoning",
  generatorId: "stub",
  prompt: "p",
  choices: ["a", "b", "c", "d"],
  answerIndex,
  explain: "the explanation",
});

const NOW = 5_000_000;
const session = (answers: number[], seconds = 180) =>
  newSession({
    guildId: "g",
    userId: "u",
    questions: answers.map(question),
    seconds,
    continuation: { kind: "command", subject: "thing is broken" },
    now: NOW,
  });

test("a right answer moves on to the next question", () => {
  const s = session([1, 2, 3]);
  expect(answerSession(s, 0, 1, 2, NOW + 1000)).toEqual({ kind: "next" });
  expect(s.current).toBe(1);
  expect(s.correct).toBe(1);
});

test("clearing the last question passes, with the score and how long it took", () => {
  const s = session([1, 2]);
  answerSession(s, 0, 1, 2, NOW + 1000);
  expect(answerSession(s, 1, 2, 2, NOW + 4000)).toEqual({
    kind: "passed",
    correct: 2,
    elapsedMs: 4000,
  });
});

// Ending a hopeless run early looked like a kindness and was an oracle: with the default
// three-of-three, stopping told the member exactly which question they had just got
// wrong, and that every earlier answer was right. Repeat, and you assemble an answer key
// one question at a time. Every run now goes to the end and reports only a score.
test("a run that can no longer reach the pass mark still asks the rest", () => {
  const s = session([1, 2, 3]);
  expect(answerSession(s, 0, 0, 3, NOW + 1000)).toEqual({ kind: "next" });
  expect(answerSession(s, 1, 2, 3, NOW + 2000)).toEqual({ kind: "next" });
  expect(answerSession(s, 2, 3, 3, NOW + 3000)).toEqual({
    kind: "failed",
    correct: 2,
    reason: "wrong",
  });
});

test("a wrong answer that still leaves the mark reachable carries on", () => {
  const s = session([1, 2, 3]);
  expect(answerSession(s, 0, 0, 2, NOW + 1000)).toEqual({ kind: "next" });
  expect(s.correct).toBe(0);
});

// Failing repeatedly has to get more expensive, or a flat cooldown just sets the rate at
// which the gate can be ground down: 48 attempts a day beat it inside two hours.
test("each failure in a row costs longer than the last", () => {
  expect(cooldownMs(30, 1)).toBe(30 * 60_000);
  expect(cooldownMs(30, 2)).toBe(60 * 60_000);
  expect(cooldownMs(30, 3)).toBe(120 * 60_000);
  // Capped, so it stays a cooldown rather than a ban.
  expect(cooldownMs(30, 20)).toBe(cooldownMs(30, 30));
  expect(cooldownMs(30, 20)).toBeLessThanOrEqual(24 * 60 * 60_000);
});

test("the last answer decides it when the mark is still live", () => {
  const s = session([1, 2, 3]);
  answerSession(s, 0, 0, 2, NOW + 1000); // wrong, 2 of the remaining 2 now needed
  answerSession(s, 1, 2, 2, NOW + 2000); // right
  expect(answerSession(s, 2, 0, 2, NOW + 3000)).toEqual({
    kind: "failed",
    correct: 1,
    reason: "wrong",
  });
});

// The buttons on an already-answered message stay clickable until Discord repaints it.
test("clicking a question that has already been answered does nothing", () => {
  const s = session([1, 2, 3]);
  answerSession(s, 0, 1, 2, NOW + 1000);
  expect(answerSession(s, 0, 1, 2, NOW + 1100)).toEqual({ kind: "stale" });
  expect(s.current).toBe(1);
});

test("answering past the deadline fails as expired", () => {
  const s = session([1, 2], 60);
  expect(answerSession(s, 0, 1, 1, NOW + 61_000)).toEqual({
    kind: "failed",
    correct: 0,
    reason: "expired",
  });
});

// ── session store ───────────────────────────────────────────────────────────

test("a session is found by its token and only by its own owner", () => {
  const s = session([1]);
  putSession(s);
  expect(getSession(s.token)?.userId).toBe("u");
  dropSession(s.token);
  expect(getSession(s.token)).toBeUndefined();
});

test("starting a second check retires the first, so only one can be live", () => {
  const first = session([1]);
  putSession(first);
  const second = session([2]);
  putSession(second);
  expect(getSession(first.token)).toBeUndefined();
  expect(getSession(second.token)?.token).toBe(second.token);
  dropSession(second.token);
});

// Walking away has to cost the same as a wrong answer, or "open the panel, look at the
// questions, come back for a fresh set" is a free reroll.
test("an abandoned session is swept and counts as a failure", () => {
  const ctx = silentContext();
  // You only have a check open if the guild has the feature on.
  ctx.config.set("g", CONFIG_KEYS.ticketCheckEnabled, true);
  const s = session([1], 60);
  putSession(s);
  sweepSessions(ctx, NOW + 59_000);
  expect(getSession(s.token)).toBeDefined();
  expect(getCheckResult(ctx.db, "g", "u")).toBeUndefined();

  sweepSessions(ctx, NOW + 61_000);
  expect(getSession(s.token)).toBeUndefined();
  expect(getCheckResult(ctx.db, "g", "u")).toEqual({
    passedAt: null,
    failedAt: NOW + 61_000,
    fails: 1,
  });
  expect(getFamilyStats(ctx.db, "g")).toEqual([{ generatorId: "stub", correct: 0, total: 1 }]);
});

// ── gateTicket, against a stubbed guild ─────────────────────────────────────

const GUILD_ID = "g1";
const USER: User = { id: "u1", username: "alex" } as unknown as User;

// Resolves per id, so the member running a staff command is not mistaken for the member
// it is being run ON. "staff" always holds Manage Server; the flag covers everyone else.
function stubGuild(opts: { manageGuild?: boolean; roles?: string[] } = {}): Guild {
  return {
    id: GUILD_ID,
    name: "Test",
    roles: { everyone: { id: "everyone" } },
    members: {
      me: { id: "bot" },
      fetch: async (id: string) => ({
        id,
        permissions: { has: () => id === "staff" || (opts.manageGuild ?? false) },
        roles: { cache: new Map((id === USER.id ? (opts.roles ?? []) : []).map((r) => [r, {}])) },
      }),
    },
    client: { user: { id: "bot" } },
    channels: { create: async () => null },
  } as unknown as Guild;
}

function gatedContext(): AppContext {
  const ctx = silentContext();
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckEnabled, true);
  return ctx;
}

const PANEL: Continuation = { kind: "command", subject: "my thing is broken" };

// The session store is module state, and a check now RESUMES rather than being replaced,
// so one test's abandoned quiz would otherwise be handed to the next.
beforeEach(() => {
  const live = sessionFor(GUILD_ID, USER.id);
  if (live) dropSession(live.token);
});

test("gateTicket lets everyone through while the check is off", async () => {
  const gate = await gateTicket(silentContext(), stubGuild(), USER, PANEL);
  expect(gate.kind).toBe("allow");
});

test("gateTicket answers a plain member with the first question", async () => {
  const gate = await gateTicket(gatedContext(), stubGuild(), USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected the member to be challenged");
  const json = JSON.stringify(gate.reply);
  expect(json).toContain("Question 1 of 3");
  // Four options, all tagged with the same session and question index.
  const ids = [...json.matchAll(/ticket_check:([0-9a-f]+):0:(\d)/g)];
  expect(ids.length).toBe(4);
  expect(new Set(ids.map((m) => m[1])).size).toBe(1);
  expect(ids.map((m) => m[2])).toEqual(["0", "1", "2", "3"]);
});

test("gateTicket exempts staff, unless the guild says otherwise", async () => {
  const ctx = gatedContext();
  expect((await gateTicket(ctx, stubGuild({ manageGuild: true }), USER, PANEL)).kind).toBe("allow");
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckExemptStaff, false);
  expect((await gateTicket(ctx, stubGuild({ manageGuild: true }), USER, PANEL)).kind).toBe("stop");
});

test("gateTicket exempts a configured role", async () => {
  const ctx = gatedContext();
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckExemptRoles, "123456789012345678");
  const gate = await gateTicket(ctx, stubGuild({ roles: ["123456789012345678"] }), USER, PANEL);
  expect(gate.kind).toBe("allow");
});

test("gateTicket turns a live cooldown into a retry notice, not a question", async () => {
  const ctx = gatedContext();
  recordCheckFail(ctx.db, GUILD_ID, USER.id, Date.now());
  const gate = await gateTicket(ctx, stubGuild(), USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected the member to be held off");
  const json = JSON.stringify(gate.reply);
  expect(json).not.toContain("Question 1");
  expect(json).toContain("You can try again");
});

test("gateTicket lets a recent pass straight through", async () => {
  const ctx = gatedContext();
  recordCheckPass(ctx.db, GUILD_ID, USER.id, Date.now());
  expect((await gateTicket(ctx, stubGuild(), USER, PANEL)).kind).toBe("allow");
});

// ── the description modal ───────────────────────────────────────────────────

function fakeModal(customId: string, subject = "", ctx = silentContext()) {
  const calls: string[] = [];
  const edits: unknown[] = [];
  const guild = {
    ...(stubGuild() as unknown as Record<string, unknown>),
    channels: {
      create: async () => {
        throw new Error("no channels in a test");
      },
    },
  };
  const interaction = {
    customId,
    guild,
    user: USER,
    replied: false,
    deferred: false,
    fields: { fields: new Map([["subject", { value: subject }]]), has: (k: string) => k === "subject", getTextInputValue: () => subject },
    isButton: () => false,
    isModalSubmit: () => true,
    isFromMessage: () => true,
    deferReply: async () => void calls.push("deferReply"),
    deferUpdate: async () => void calls.push("deferUpdate"),
    editReply: async (p: unknown) => {
      calls.push("editReply");
      edits.push(p);
    },
  };
  return { interaction, calls, edits, ctx };
}

const routeModal = async (customId: string, subject = "", ctx = silentContext()) => {
  const { interaction, calls, edits } = fakeModal(customId, subject, ctx);
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(interaction as unknown as ModalSubmitInteraction);
  return { calls, edits };
};

// A modal opened from ANY message component arrives with that component's message
// attached, so the panel button's modal carries the PUBLIC panel message. Answering it
// with an update would rewrite the panel itself and leave the server with no button.
test("the description modal replies ephemerally, never editing the panel message", async () => {
  const { calls } = await routeModal("ticket_modal");
  expect(calls).toContain("deferReply");
  expect(calls).not.toContain("deferUpdate");
});

// ── end to end, through the real button handler ─────────────────────────────

const LOG_CHANNEL_ID = "c-log";

function journeyContext(questions: number) {
  const ctx = gatedContext();
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckQuestions, questions);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.modLogChannelId, LOG_CHANNEL_ID);
  return ctx;
}

// biome-ignore lint: the fakes stand in for untyped Discord API JSON
function journeyGuild(logged: any[]): Guild {
  const base = stubGuild() as unknown as Record<string, unknown>;
  return {
    ...base,
    channels: {
      fetch: async () => ({ isTextBased: () => true, send: async (p: unknown) => logged.push(p) }),
    },
  } as unknown as Guild;
}

// biome-ignore lint: the fakes stand in for untyped Discord API JSON
function clicker(ctx: AppContext, guild: Guild, seen: any) {
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  return async (customId: string) => {
    const interaction = {
      customId,
      guild,
      user: USER,
      replied: false,
      deferred: false,
      isButton: () => true,
      isModalSubmit: () => false,
      // biome-ignore lint: see above
      update: async (p: any) => void seen.updates.push(p),
      deferUpdate: async () => void seen.updates.push("deferUpdate"),
      // biome-ignore lint: see above
      showModal: async (m: any) => void seen.modals.push(m.data?.custom_id ?? m.toJSON().custom_id),
      editReply: async () => {},
      reply: async () => {},
    };
    await router.handle(interaction as unknown as ButtonInteraction);
  };
}

const tokenOf = (reply: unknown) =>
  JSON.stringify(reply).match(/ticket_check:([0-9a-f]+):/)![1]!;

test("answering everything right passes straight on to opening the ticket, with the pass recorded", async () => {
  const ctx = journeyContext(2);
  const logged: unknown[] = [];
  const guild = journeyGuild(logged);
  const seen = { updates: [] as unknown[], modals: [] as string[] };
  const click = clicker(ctx, guild, seen);

  const gate = await gateTicket(ctx, guild, USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(gate.reply);

  for (let i = 0; i < 2; i++) {
    const live = getSession(token)!;
    const right = live.questions[live.current]!.answerIndex;
    await click(`ticket_check:${token}:${live.current}:${right}`);
  }

  // The description is already collected before the check, so passing opens the ticket
  // directly (through open(), which fails here because the fake guild has no channels).
  expect(seen.modals).toEqual([]);
  expect(JSON.stringify(seen.updates)).toContain("Check passed");
  expect(getSession(token)?.finished).toBe(true);
  expect(sessionFor(GUILD_ID, USER.id)).toBeUndefined(); // nothing open any more
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)?.passedAt).toBeGreaterThan(0);
  expect(logged.length).toBe(0); // passing is not mod-log noise
  const family = getFamilyStats(ctx.db, GUILD_ID);
  expect(family).toHaveLength(2);
  expect(family.every((r) => r.correct === 1 && r.total === 1)).toBe(true);
});

test("getting one wrong ends the run, starts the cooldown and tells staff", async () => {
  const ctx = journeyContext(2);
  const logged: { embeds: { data: { title?: string; fields?: { name: string }[] } }[] }[] = [];
  const guild = journeyGuild(logged);
  const seen = { updates: [] as unknown[], modals: [] as string[] };
  const click = clicker(ctx, guild, seen);

  const gate = await gateTicket(ctx, guild, USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(gate.reply);

  const live = getSession(token)!;
  // The run always goes to the end now, so answer both: stopping early would have told
  // them which question they lost.
  for (let i = 0; i < live.questions.length; i++) {
    await click(`ticket_check:${token}:${i}:${(live.questions[i]!.answerIndex + 1) % 4}`);
  }

  expect(sessionFor(GUILD_ID, USER.id)).toBeUndefined();
  expect(seen.modals).toEqual([]);
  expect(JSON.stringify(seen.updates)).toContain("public help channels");
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)).toMatchObject({ passedAt: null, fails: 1 });

  expect(logged.length).toBe(1);
  const embed = logged[0]!.embeds[0]!.data;
  expect(embed.title).toBe("Ticket check failed");
  expect(embed.fields?.map((f) => f.name)).toEqual([
    "Member",
    "Score",
    "Failures in a row",
    "Can retry",
    "Answers",
  ]);
});

test("a failed check explains each missed answer and shows the docs already tried", async () => {
  const ctx = journeyContext(1);
  const guild = journeyGuild([]);
  const seen = { updates: [] as unknown[], modals: [] as string[] };
  const click = clicker(ctx, guild, seen);
  const docUrl = "https://medius.k4tech.net/guide/help#logitech";
  const gate = await gateTicket(ctx, guild, USER, {
    kind: "command",
    subject: "my thing is broken",
    context: { docs: [{ title: "Logitech 125 Hz", url: docUrl }], area: "device" },
  });
  if (gate.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(gate.reply);
  const live = getSession(token)!;
  const wrong = (live.questions[0]!.answerIndex + 1) % 4;
  await click(`ticket_check:${token}:0:${wrong}`);

  // biome-ignore lint: untyped Discord API JSON
  const payload = seen.updates.at(-1) as { embeds: { data: { description?: string; fields?: { name: string; value: string }[] } }[] };
  const data = payload.embeds[0]!.data;
  expect(data.description).toContain("Docs shown before this check");
  expect(data.description).toContain(docUrl);
  const missed = data.fields?.find((f) => f.name === "What the answers were")?.value ?? "";
  expect(missed).toContain(live.questions[0]!.choices[live.questions[0]!.answerIndex]!);
  expect(missed).toContain(live.questions[0]!.explain);
  expect(getFamilyStats(ctx.db, GUILD_ID)).toEqual([
    { generatorId: live.questions[0]!.generatorId, correct: 0, total: 1 },
  ]);
});

test("failures stay out of the mod log when the guild turns that off", async () => {
  const ctx = journeyContext(2);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckLogFailures, false);
  const logged: unknown[] = [];
  const guild = journeyGuild(logged);
  const click = clicker(ctx, guild, { updates: [], modals: [] });

  const gate = await gateTicket(ctx, guild, USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(gate.reply);
  const live = getSession(token)!;
  for (let i = 0; i < live.questions.length; i++) {
    await click(`ticket_check:${token}:${i}:${(live.questions[i]!.answerIndex + 1) % 4}`);
  }

  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)?.fails).toBe(1); // still recorded
  expect(logged.length).toBe(0);
});

// Repeating it on every question would push the actual question down the message for no
// gain, so it introduces the check and then gets out of the way.
test("the intro text leads the first question only", async () => {
  const ctx = journeyContext(2);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckIntroText, "Read the pinned FAQ first.");
  const guild = journeyGuild([]);
  const seen = { updates: [] as unknown[], modals: [] as string[] };
  const click = clicker(ctx, guild, seen);

  const gate = await gateTicket(ctx, guild, USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected a challenge");
  expect(JSON.stringify(gate.reply)).toContain("Read the pinned FAQ first.");

  const token = tokenOf(gate.reply);
  const live = getSession(token)!;
  await click(`ticket_check:${token}:0:${live.questions[0]!.answerIndex}`);
  expect(JSON.stringify(seen.updates)).toContain("Question 2 of 2");
  expect(JSON.stringify(seen.updates)).not.toContain("Read the pinned FAQ first.");
});

// ── you cannot shop for an easier question ──────────────────────────────────

// Clicking Open Ticket again used to build a whole new quiz and silently bin the old
// one, so anyone could keep rerolling until question one looked easy. Coming back has
// to return the question they already have, on the clock it already started.
test("clicking Open Ticket again resumes the same question, on the same clock", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const first = await gateTicket(ctx, guild, USER, PANEL);
  if (first.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(first.reply);
  // The four button labels are the question, in the order it was asked.
  const options = (reply: unknown) =>
    [...JSON.stringify(reply).matchAll(/"label":"(.*?)"/g)].map((m) => m[1]);

  const second = await gateTicket(ctx, guild, USER, PANEL);
  if (second.kind !== "stop") throw new Error("expected the same challenge back");
  expect(tokenOf(second.reply)).toBe(token);
  expect(options(second.reply)).toEqual(options(first.reply));
  // Said out loud, or getting the same question back reads as the bot being broken.
  expect(JSON.stringify(first.reply)).not.toContain("already started");
  expect(JSON.stringify(second.reply)).toContain("already started");
});

// The same applies across the two ways in: the command must not hand out a fresh quiz
// to someone who already has one open from the panel.
test("the slash command resumes a check started from the panel", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const started = await gateTicket(ctx, guild, USER, PANEL);
  if (started.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(started.reply);

  const viaCommand = await gateTicket(ctx, guild, USER, { kind: "command", subject: "x" });
  if (viaCommand.kind !== "stop") throw new Error("expected the same challenge back");
  expect(tokenOf(viaCommand.reply)).toBe(token);
  // The newest intent wins: passing should now open with the subject they just gave.
  expect(getSession(token)?.continuation).toEqual({ kind: "command", subject: "x" });
});

test("a check left to run out is settled on the next attempt, not reissued", async () => {
  const ctx = gatedContext();
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckSeconds, 30);
  const guild = stubGuild();
  const started = await gateTicket(ctx, guild, USER, PANEL);
  if (started.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(started.reply);
  // Wind the deadline back rather than waiting out the clock.
  const live = getSession(token)!;
  live.deadline = Date.now() - 1;

  const again = await gateTicket(ctx, guild, USER, PANEL);
  if (again.kind !== "stop") throw new Error("expected to be held off");
  expect(JSON.stringify(again.reply)).not.toContain("Question 1");
  expect(JSON.stringify(again.reply)).toContain("You can try again");
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)).toMatchObject({ fails: 1 });
  expect(getSession(token)).toBeUndefined();
});

// ── /ticket check ───────────────────────────────────────────────────────────

async function runCheckCommand(
  ctx: AppContext,
  guild: Guild,
  target: User,
  pass: boolean | null,
): Promise<string> {
  let replied = "";
  const interaction = {
    guild,
    guildId: GUILD_ID,
    user: { id: "staff", username: "staff" },
    options: {
      getSubcommand: () => "check",
      getUser: () => target,
      getBoolean: () => pass,
    },
    memberPermissions: { has: () => true },
    reply: async (opts: { content: string }) => {
      replied = opts.content;
    },
  };
  const command = ticketsModule.commands![0]!;
  await command.execute(interaction as unknown as ChatInputCommandInteraction, ctx);
  return replied;
}

// Clearing someone's check used to leave the check they had OPEN untouched, so the next
// click resumed the same question and the reply's promise of a fresh one was a lie.
test("clearing a member's check also drops the one they have open", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const started = await gateTicket(ctx, guild, USER, PANEL);
  if (started.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(started.reply);

  const reply = await runCheckCommand(ctx, guild, USER, null);
  expect(reply).toContain("Cleared");
  expect(getSession(token)).toBeUndefined();

  const after = await gateTicket(ctx, guild, USER, PANEL);
  if (after.kind !== "stop") throw new Error("expected a fresh challenge");
  expect(tokenOf(after.reply)).not.toBe(token);
  expect(JSON.stringify(after.reply)).not.toContain("already started");
});

test("clearing a member's check lifts their cooldown", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  recordCheckFail(ctx.db, GUILD_ID, USER.id, Date.now());
  await runCheckCommand(ctx, guild, USER, null);
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)).toBeUndefined();
  const after = await gateTicket(ctx, guild, USER, PANEL);
  if (after.kind !== "stop") throw new Error("expected a challenge, not a cooldown");
  expect(JSON.stringify(after.reply)).toContain("Question 1");
});

// Marking someone through while they have a check open has to retire it too, or the
// sweep charges them a failure for the quiz they were just excused from.
test("passing a member drops the check they were part way through", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const started = await gateTicket(ctx, guild, USER, PANEL);
  if (started.kind !== "stop") throw new Error("expected a challenge");
  const token = tokenOf(started.reply);

  const reply = await runCheckCommand(ctx, guild, USER, true);
  expect(reply).toContain("marked as passed");
  expect(getSession(token)).toBeUndefined();
  expect((await gateTicket(ctx, guild, USER, PANEL)).kind).toBe("allow");
});

// Switching the feature off must not keep charging people. Anyone mid-check when it is
// turned off would otherwise be recorded as having failed, and put on a cooldown waiting
// for them if it is ever switched back on.
test("a check swept after the feature is turned off costs nothing", () => {
  const ctx = gatedContext();
  const s = newSession({
    guildId: GUILD_ID,
    userId: USER.id,
    questions: [question(1)],
    seconds: 60,
    continuation: PANEL,
    now: NOW,
  });
  putSession(s);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckEnabled, false);
  sweepSessions(ctx, NOW + 61_000);
  expect(getSession(s.token)).toBeUndefined();
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)).toBeUndefined();
});

// The config modal takes 4000 characters for a text setting, and Discord caps an embed
// description at 4096. Without clamping, a guild that pastes a long explanation into the
// intro makes the whole gate throw, and nobody can open a ticket at all.
test("a very long intro or failure text cannot break the check", async () => {
  const ctx = gatedContext();
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckIntroText, "x".repeat(4000));
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckFailText, "y".repeat(4000));
  const guild = stubGuild();

  const gate = await gateTicket(ctx, guild, USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected a challenge");
  // biome-ignore lint: untyped Discord API JSON
  const question = (gate.reply as any).embeds[0].data.description as string;
  expect(question.length).toBeLessThanOrEqual(4096);
  expect(question).toContain("right opens a ticket"); // the question itself survives

  // And the same on the way out, where the failure text is just as long.
  recordCheckFail(ctx.db, GUILD_ID, USER.id, Date.now());
  clearCheckSession(GUILD_ID, USER.id);
  const cooled = await gateTicket(ctx, guild, USER, PANEL);
  if (cooled.kind !== "stop") throw new Error("expected a cooldown notice");
  // biome-ignore lint: untyped Discord API JSON
  const notice = (cooled.reply as any).embeds[0].data.description as string;
  expect(notice.length).toBeLessThanOrEqual(4096);
  expect(notice).toContain("You can try again");
});

// ── defects found by adversarial review ─────────────────────────────────────

const answerOn = async (
  ctx: AppContext,
  guild: Guild,
  token: string,
  index: number,
  choice: number,
  seen: { updates: string[]; modals: string[] },
) => {
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle({
    customId: `ticket_check:${token}:${index}:${choice}`,
    guild,
    user: USER,
    replied: false,
    deferred: false,
    isButton: () => true,
    isModalSubmit: () => false,
    // biome-ignore lint: untyped Discord API JSON
    update: async (p: any) => void seen.updates.push(p.embeds?.[0]?.data?.title ?? "?"),
    deferUpdate: async () => void seen.updates.push("deferUpdate"),
    showModal: async () => void seen.modals.push("modal"),
    editReply: async () => {},
  } as unknown as ButtonInteraction);
};

const startCheck = async (ctx: AppContext, guild: Guild, questions: number) => {
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckQuestions, questions);
  const gate = await gateTicket(ctx, guild, USER, PANEL);
  if (gate.kind !== "stop") throw new Error("expected a challenge");
  return tokenOf(gate.reply);
};

// Buttons stay live until Discord repaints, and the last answer used to delete the
// session before the message was replaced, so the second click of a double-click found
// nothing and painted "expired" over the result.
test("double-clicking the last answer does not bury the result", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const token = await startCheck(ctx, guild, 1);
  const seen = { updates: [] as string[], modals: [] as string[] };
  const right = getSession(token)!.questions[0]!.answerIndex;

  await answerOn(ctx, guild, token, 0, right, seen);
  await answerOn(ctx, guild, token, 0, right, seen);
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)?.passedAt).toBeGreaterThan(0);
  expect(seen.updates.filter((u) => u === "Check passed").length).toBe(1);
  expect(seen.modals.length).toBe(0);
  expect(seen.updates).not.toContain("This check has expired");
});

test("double-clicking a losing answer keeps the failure message and its retry time", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const token = await startCheck(ctx, guild, 1);
  const seen = { updates: [] as string[], modals: [] as string[] };
  const wrong = (getSession(token)!.questions[0]!.answerIndex + 1) % 4;

  await answerOn(ctx, guild, token, 0, wrong, seen);
  await answerOn(ctx, guild, token, 0, wrong, seen);
  expect(seen.updates.filter((u) => u === "Ticket not opened").length).toBe(1);
  expect(seen.updates).not.toContain("This check has expired");
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)?.fails).toBe(1); // charged once
});

// The sweep already refuses to charge when the feature is off. The handler did not.
test("answering after the check is switched off costs nothing", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const token = await startCheck(ctx, guild, 2);
  const seen = { updates: [] as string[], modals: [] as string[] };
  const wrong = (getSession(token)!.questions[0]!.answerIndex + 1) % 4;
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckEnabled, false);

  await answerOn(ctx, guild, token, 0, wrong, seen);
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)).toBeUndefined();
});

// The pass mark has to be the one the member was shown, not whatever the guild has
// switched to since: a correct answer must never be scored as a failure.
test("changing the question count mid-check cannot fail a correct answer", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const token = await startCheck(ctx, guild, 2);
  const seen = { updates: [] as string[], modals: [] as string[] };
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckQuestions, 5);
  ctx.config.set(GUILD_ID, CONFIG_KEYS.ticketCheckRequired, 5);

  await answerOn(ctx, guild, token, 0, getSession(token)!.questions[0]!.answerIndex, seen);
  expect(seen.updates).not.toContain("Ticket not opened");
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)).toBeUndefined();
});

// A failure is proof they cannot pass right now, so an older pass must not outrank the
// cooldown it started.
test("a failure retires any earlier pass", () => {
  const ctx = silentContext();
  recordCheckPass(ctx.db, GUILD_ID, USER.id, 3000);
  recordCheckFail(ctx.db, GUILD_ID, USER.id, 4000);
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)).toEqual({
    passedAt: null,
    failedAt: 4000,
    fails: 1,
  });
});

// Re-entering the gate paints a second copy of the same question, and only one copy can
// be the one that advances. A click on the other used to be acknowledged silently, so
// its buttons did nothing at all, forever, with no way to tell it was dead.
test("a click on a superseded copy of the question repaints it", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const token = await startCheck(ctx, guild, 2);
  const seen = { updates: [] as string[], modals: [] as string[] };

  // Answer question 1 on the first copy; the second copy still shows question 1.
  await answerOn(ctx, guild, token, 0, getSession(token)!.questions[0]!.answerIndex, seen);
  expect(seen.updates).toEqual(["Question 2 of 2"]);

  await answerOn(ctx, guild, token, 0, 0, seen); // stale click on the old copy
  expect(seen.updates).toEqual(["Question 2 of 2", "Question 2 of 2"]);
  expect(seen.updates).not.toContain("deferUpdate");
});

// ── the gate is actually wired in ────────────────────────────────────────────

const OTHER: User = { id: "u2", username: "other" } as unknown as User;

// The panel button now collects the description first; the gate runs after the docs
// search (or straight away when the support assistant is off). Both call sites are kept
// wired: the button opens the modal, and the modal reaches the check.
test("the panel button asks for the description first, even with the check on", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const seen = { replies: [] as string[], modals: [] as string[] };
  const button = {
    customId: "ticket_open",
    guild,
    guildId: GUILD_ID,
    user: USER,
    replied: false,
    deferred: false,
    isButton: () => true,
    isModalSubmit: () => false,
    // biome-ignore lint: untyped Discord API JSON
    reply: async (p: any) => void seen.replies.push(JSON.stringify(p)),
    showModal: async () => void seen.modals.push("subject"),
  };
  const router = new ComponentRouter(ticketsModule.components ?? [], ctx);
  await router.handle(button as unknown as ButtonInteraction);
  expect(seen.modals).toEqual(["subject"]);
  expect(seen.replies).toEqual([]);
});

test("submitting the description starts the check when the support assistant is off", async () => {
  const ctx = gatedContext();
  const { calls, edits } = await routeModal("ticket_modal", "my box will not flash at all when I hold the button", ctx);
  expect(calls).toContain("deferReply");
  expect(calls).toContain("editReply");
  expect(JSON.stringify(edits)).toContain("Question 1 of 3");
});

// The command's staff check was walked only by staff, so deleting it shipped green:
// anyone could have granted themselves a permanent pass.
test("/ticket check refuses a member who is not staff", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  recordCheckFail(ctx.db, GUILD_ID, USER.id, Date.now());
  let replied = "";
  const command = ticketsModule.commands![0]!;
  await command.execute(
    {
      guild,
      guildId: GUILD_ID,
      user: { id: "nobody", username: "nobody" },
      options: {
        getSubcommand: () => "check",
        getUser: () => USER,
        getBoolean: () => true,
      },
      memberPermissions: { has: () => false },
      reply: async (opts: { content: string }) => {
        replied = opts.content;
      },
    } as unknown as ChatInputCommandInteraction,
    ctx,
  );
  expect(replied).toContain("Only staff");
  // and nothing changed
  expect(getCheckResult(ctx.db, GUILD_ID, USER.id)?.passedAt ?? null).toBeNull();
});

// No test ever had two members mid-check at once, so every guard keying the session
// store by member was free to be deleted.
test("one member's check is not handed to, or wiped by, another", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  const mine = await gateTicket(ctx, guild, USER, PANEL);
  const theirs = await gateTicket(ctx, guild, OTHER, PANEL);
  if (mine.kind !== "stop" || theirs.kind !== "stop") throw new Error("expected challenges");
  const mineToken = tokenOf(mine.reply);
  const theirsToken = tokenOf(theirs.reply);

  expect(mineToken).not.toBe(theirsToken);
  expect(sessionFor(GUILD_ID, USER.id)?.token).toBe(mineToken);
  expect(sessionFor(GUILD_ID, OTHER.id)?.token).toBe(theirsToken);

  // Clearing one member leaves the other's check running.
  clearCheckSession(GUILD_ID, USER.id);
  expect(sessionFor(GUILD_ID, USER.id)).toBeUndefined();
  expect(sessionFor(GUILD_ID, OTHER.id)?.token).toBe(theirsToken);
  clearCheckSession(GUILD_ID, OTHER.id);
});

test("/ticket stats shows per-family results to staff", async () => {
  const ctx = gatedContext();
  const guild = stubGuild();
  recordFamilyResults(ctx.db, GUILD_ID, [{ generatorId: "seq", answerIndex: 0 }], [1]);
  recordFamilyResults(ctx.db, GUILD_ID, [{ generatorId: "seq", answerIndex: 0 }], [1]);
  recordFamilyResults(ctx.db, GUILD_ID, [{ generatorId: "seq", answerIndex: 0 }], [1]);
  const replies: unknown[] = [];
  const command = ticketsModule.commands![0]!;
  await command.execute(
    {
      guild,
      guildId: GUILD_ID,
      user: { id: "staff", username: "staff" },
      options: { getSubcommand: () => "stats" },
      memberPermissions: { has: () => true },
      reply: async (opts: unknown) => void replies.push(opts),
    } as unknown as ChatInputCommandInteraction,
    ctx,
  );
  expect(JSON.stringify(replies)).toContain("seq");
  expect(JSON.stringify(replies)).toContain("0/3 (0%)");

  const denied: unknown[] = [];
  await command.execute(
    {
      guild,
      guildId: GUILD_ID,
      user: { id: "nobody", username: "nobody" },
      options: { getSubcommand: () => "stats" },
      memberPermissions: { has: () => false },
      reply: async (opts: unknown) => void denied.push(opts),
    } as unknown as ChatInputCommandInteraction,
    ctx,
  );
  expect(JSON.stringify(denied)).toContain("Only staff");
});
