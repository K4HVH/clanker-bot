# Ticket Auto-Close on Leave Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close a member's open tickets when they leave the server, gated by a Tickets setting that defaults to on.

**Architecture:** A `GuildMemberRemove` listener in the tickets module looks up the member's open tickets and runs each through the existing `closeTicketFlow` (transcript, mod-log, DM attempt, channel deletion).

**Tech Stack:** TypeScript, Bun, discord.js, bun:test.

**Spec:** `docs/superpowers/specs/2026-12-26-ticket-auto-close-on-leave-design.md`

## Global Constraints

- Setting label is `Auto-close when the opener leaves`; default is `true` (on).
- Close reason is `Opener left the server`.
- Held tickets (`auto_close_hold = 1`) still close when the opener leaves.
- Bots do not trigger the close.
- Another module already listens to `GuildMemberRemove`; the client registers each listener separately.

## Review Focus

- A member leaves with several open tickets: every one closes.
- A member leaves with no open tickets: nothing happens.
- A bot leaves or the setting is off: no ticket closes.
- The opener's ticket channel already vanished: the row closes via `reconcileGone`, not left open.
- The opener leaves while a ticket is held: the ticket closes anyway.

---

### Task 1: Config setting and open-tickets-by-user query

**Files:**
- Modify: `src/lib/config.ts`
- Modify: `src/db/tickets.ts`
- Test: `test/db/tickets.test.ts`

**Interfaces:**
- Produces: `CONFIG_KEYS.ticketCloseOnLeave = "ticket_close_on_leave"`; `listOpenTicketsByUser(db: BotDatabase, guildId: string, openerId: string): TicketRecord[]`.

- [x] **Step 1: Write the failing test**

In `test/db/tickets.test.ts`, import `listOpenTicketsByUser` and extend the "open-ticket queries" test:

```ts
expect(listOpenTicketsByUser(db, "g", "u").map((t) => t.channelId)).toEqual(["c1", "c2"]);
expect(listOpenTicketsByUser(db, "other", "u")).toEqual([]);
// after beginClose(db, "c1", ...):
expect(listOpenTicketsByUser(db, "g", "u").map((t) => t.channelId)).toEqual(["c2"]);
```

- [x] **Step 2: Run test to verify it fails**

Run: `bun test test/db/tickets.test.ts`
Expected: FAIL, `listOpenTicketsByUser` is not exported.

- [x] **Step 3: Implement the query in `src/db/tickets.ts`**

```ts
export function listOpenTicketsByUser(db: BotDatabase, guildId: string, openerId: string): TicketRecord[];
```

Select `COLUMNS` from `tickets` where `guild_id = ? AND opener_id = ? AND status = 'open'`, ordered by `ticket_number ASC`.

- [x] **Step 4: Add the setting in `src/lib/config.ts`**

Add `ticketCloseOnLeave: "ticket_close_on_leave"` beside `ticketInactivityHours`. Add to `REGISTRY` in the `ticket-closing` category (`Ticket Closing`), moving the close-related ticket settings there because `Tickets` hits Discord's 40-component page cap:

```ts
{ key: K.ticketCloseOnLeave, category: "tickets", type: "bool", default: true, label: "Auto-close when the opener leaves", description: "Close every open ticket when the member who opened it leaves the server (including kicks and bans)." }
```

- [x] **Step 5: Run tests and typecheck to verify they pass**

Run: `bun test test/db/tickets.test.ts test/lib/config.test.ts && bun run typecheck`
Expected: PASS and no type errors.

- [x] **Step 6: Commit**

```bash
git add src/lib/config.ts src/db/tickets.ts test/db/tickets.test.ts
git commit -m "tickets: add leave auto-close setting and open-ticket query"
```

---

### Task 2: Member-leave listener, docs and tests

**Files:**
- Modify: `src/modules/tickets/index.ts`
- Modify: `README.md`
- Test: `test/modules/tickets/leave.test.ts`

**Interfaces:**
- Consumes: `CONFIG_KEYS.ticketCloseOnLeave`, `listOpenTicketsByUser` from Task 1; existing `closeTicketFlow` and `reconcileGone` in `src/modules/tickets/index.ts`.

- [x] **Step 1: Write the failing test**

Create `test/modules/tickets/leave.test.ts` with a fake guild/member/channel and `silentContext()`. Create two open tickets for `u1` and one for `u2` via `createTicket`, find the `Events.GuildMemberRemove` listener in `ticketsModule.listeners`, and call `handle(ctx, member)`. Assert:

- Default setting: both of `u1`'s channels have `delete` called and their rows are closed with `closeReason: "Opener left the server"`, while `u2`'s ticket stays open.
- With `ctx.config.set("g", CONFIG_KEYS.ticketCloseOnLeave, false)`: no channels deleted, all rows stay open.
- With `member.user.bot = true`: all rows stay open.
- With a held ticket (`setTicketHold(db, "c1", true)`): it closes.
- With a missing channel (`channels.fetch` returns null or rejects): the row is closed with reason `"channel deleted"` and no throw.
- A member with no tickets: no channels fetched or deleted.

Fake channel needs `id`, `isTextBased: () => true`, `messages: { fetch: async () => ({ size: 0, values: () => [][Symbol.iterator]() }) }`, `delete: async (reason?: string) => void deleted.push(...)`. Fake guild needs `id: "g"`, `client: { user: { id: "bot" }, users: { fetch: async () => { throw new Error("none"); } } }`, `channels: { fetch: async (id) => channelById.get(id) ?? null }`.

- [x] **Step 2: Run test to verify it fails**

Run: `bun test test/modules/tickets/leave.test.ts`
Expected: FAIL, no `GuildMemberRemove` listener.

- [x] **Step 3: Implement the listener in `src/modules/tickets/index.ts`**

```ts
const onMemberLeave: Listener<Events.GuildMemberRemove> = {
  event: Events.GuildMemberRemove,
  async handle(ctx, member) {
    if (member.user.bot) return;
    if (!ctx.config.getEffective<boolean>(member.guild.id, CONFIG_KEYS.ticketCloseOnLeave)) return;
    for (const ticket of listOpenTicketsByUser(ctx.db, member.guild.id, member.id)) {
      const channel = await member.guild.channels.fetch(ticket.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) {
        reconcileGone(ctx, ticket.channelId, member.guild.client.user?.id ?? "system", Date.now());
        continue;
      }
      await closeTicketFlow(
        ctx,
        member.guild,
        channel,
        ticket,
        member.guild.client.user?.id ?? "system",
        "Opener left the server",
      );
    }
  },
};
```

Add `onMemberLeave` to `ticketsModule.listeners`.

- [x] **Step 4: Update `README.md`**

Add the leave auto-close (default on) to the Tickets bullet, and bump the settings count on the Categories line from 101 to the new `REGISTRY` length.

- [x] **Step 5: Run tests and typecheck to verify they pass**

Run: `bun test test/modules/tickets/leave.test.ts && bun test && bun run typecheck`
Expected: all PASS, no type errors.

- [x] **Step 6: Commit**

```bash
git add src/modules/tickets/index.ts README.md test/modules/tickets/leave.test.ts
git commit -m "tickets: close open tickets when the opener leaves"
```
