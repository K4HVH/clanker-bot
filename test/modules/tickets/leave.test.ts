import { expect, test } from "bun:test";
import { Events } from "discord.js";
import type { Listener } from "../../../src/core/module";
import { createTicket, getTicketByChannel, setTicketHold } from "../../../src/db/tickets";
import { CONFIG_KEYS } from "../../../src/lib/config";
import { ticketsModule } from "../../../src/modules/tickets/index";
import { silentContext } from "../../helpers/fakes";

function channel(id: string, deleted: string[]) {
  return {
    id,
    isTextBased: () => true,
    messages: { fetch: async () => ({ size: 0, values: () => [][Symbol.iterator]() }) },
    delete: async (reason?: string) => void deleted.push(reason ?? ""),
  };
}

function setup() {
  const ctx = silentContext();
  const deleted: string[] = [];
  const fetched: string[] = [];
  const channels = new Map<string, ReturnType<typeof channel>>();
  const fail = new Set<string>();
  const guild = {
    id: "g",
    channels: {
      fetch: async (id: string) => {
        fetched.push(id);
        if (fail.has(id)) throw new Error("fetch failed");
        return channels.get(id) ?? null;
      },
    },
    client: {
      user: { id: "bot" },
      users: {
        fetch: async () => {
          throw new Error("none");
        },
      },
    },
  };
  const member = (id: string, bot = false) => ({ id, user: { bot }, guild });
  const listener = ticketsModule.listeners?.find(
    (l) => l.event === Events.GuildMemberRemove,
  ) as Listener<Events.GuildMemberRemove> | undefined;
  const leave = async (id: string, bot = false) => {
    await listener!.handle(ctx, member(id, bot) as never);
  };
  return { ctx, deleted, fetched, channels, fail, leave };
}

test("leaving the server closes every open ticket the member opened", async () => {
  const s = setup();
  createTicket(s.ctx.db, { guildId: "g", channelId: "c1", openerId: "u1", subject: "one" });
  createTicket(s.ctx.db, { guildId: "g", channelId: "c2", openerId: "u1", subject: "two" });
  createTicket(s.ctx.db, { guildId: "g", channelId: "c3", openerId: "u2", subject: "other" });
  s.channels.set("c1", channel("c1", s.deleted));
  s.channels.set("c2", channel("c2", s.deleted));
  s.channels.set("c3", channel("c3", s.deleted));

  await s.leave("u1");

  expect(s.fetched).toEqual(["c1", "c2"]);
  expect(s.deleted).toEqual(["Ticket #1 closed", "Ticket #2 closed"]);
  for (const id of ["c1", "c2"]) {
    const row = getTicketByChannel(s.ctx.db, id);
    expect(row?.status).toBe("closed");
    expect(row?.closeReason).toBe("Opener left the server");
    expect(row?.closedBy).toBe("bot");
  }
  expect(getTicketByChannel(s.ctx.db, "c3")?.status).toBe("open");
});

test("a member with no open tickets triggers nothing", async () => {
  const s = setup();
  await s.leave("u1");
  expect(s.fetched).toEqual([]);
  expect(s.deleted).toEqual([]);
});

test("the setting off leaves tickets open", async () => {
  const s = setup();
  s.ctx.config.set("g", CONFIG_KEYS.ticketCloseOnLeave, false);
  createTicket(s.ctx.db, { guildId: "g", channelId: "c1", openerId: "u1", subject: "one" });
  s.channels.set("c1", channel("c1", s.deleted));

  await s.leave("u1");

  expect(s.deleted).toEqual([]);
  expect(getTicketByChannel(s.ctx.db, "c1")?.status).toBe("open");
});

test("a bot leaving is ignored", async () => {
  const s = setup();
  createTicket(s.ctx.db, { guildId: "g", channelId: "c1", openerId: "bot1", subject: "one" });
  s.channels.set("c1", channel("c1", s.deleted));

  await s.leave("bot1", true);

  expect(s.deleted).toEqual([]);
  expect(getTicketByChannel(s.ctx.db, "c1")?.status).toBe("open");
});

test("a held ticket still closes when the opener leaves", async () => {
  const s = setup();
  createTicket(s.ctx.db, { guildId: "g", channelId: "c1", openerId: "u1", subject: "one" });
  setTicketHold(s.ctx.db, "c1", true);
  s.channels.set("c1", channel("c1", s.deleted));

  await s.leave("u1");

  expect(getTicketByChannel(s.ctx.db, "c1")?.status).toBe("closed");
  expect(getTicketByChannel(s.ctx.db, "c1")?.closeReason).toBe("Opener left the server");
});

test("a vanished ticket channel is reconciled", async () => {
  const s = setup();
  createTicket(s.ctx.db, { guildId: "g", channelId: "c1", openerId: "u1", subject: "one" });

  await s.leave("u1");

  expect(s.deleted).toEqual([]);
  const row = getTicketByChannel(s.ctx.db, "c1");
  expect(row?.status).toBe("closed");
  expect(row?.closeReason).toBe("channel deleted");
  expect(row?.closedBy).toBe("bot");
});

test("a channel fetch error is reconciled", async () => {
  const s = setup();
  createTicket(s.ctx.db, { guildId: "g", channelId: "c1", openerId: "u1", subject: "one" });
  s.fail.add("c1");

  await s.leave("u1");

  expect(s.deleted).toEqual([]);
  const row = getTicketByChannel(s.ctx.db, "c1");
  expect(row?.status).toBe("closed");
  expect(row?.closeReason).toBe("channel deleted");
});

test("a failing close doesn't skip the member's other tickets", async () => {
  const s = setup();
  createTicket(s.ctx.db, { guildId: "g", channelId: "c1", openerId: "u1", subject: "one" });
  createTicket(s.ctx.db, { guildId: "g", channelId: "c2", openerId: "u1", subject: "two" });
  const broken = channel("c1", s.deleted);
  broken.messages.fetch = async () => ({
    size: 1,
    values: () => {
      throw new Error("boom");
    },
  });
  s.channels.set("c1", broken);
  s.channels.set("c2", channel("c2", s.deleted));

  await s.leave("u1");

  expect(getTicketByChannel(s.ctx.db, "c1")?.status).toBe("closed");
  expect(getTicketByChannel(s.ctx.db, "c2")?.status).toBe("closed");
  expect(s.deleted).toEqual(["Ticket #2 closed"]);
});
