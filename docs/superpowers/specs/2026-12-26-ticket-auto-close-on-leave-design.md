# Ticket auto-close when the opener leaves

Close a member's open tickets when they leave the server, so abandoned tickets stop
taking up the opener's quota and staff time.

## Intent

A member opens a ticket, then leaves the server (or is kicked or banned). Their ticket
channel stays open with nobody to answer in it. A per-server option closes it when they
leave, using the same archive and mod-log path as a normal close.

## Scope

Goals:

- A Tickets setting, `Auto-close when the opener leaves`, default **on** (chosen by the
  user).
- When a non-bot member leaves a server with the setting on, every open ticket they
  opened in that server closes with reason `Opener left the server`.
- The close runs through `closeTicketFlow`, so the transcript, mod-log post, DM attempt
  and channel deletion behave the same as any other close.
- A ticket held with `/ticket hold` still closes when the opener leaves. Hold only
  exempts a ticket from inactivity auto-close.

Non-goals:

- Closing tickets when a member is removed from the ticket with `/ticket remove`.
- Closing tickets opened by staff on someone else's behalf when the staff member
  leaves. The ticket belongs to the member named in `opener_id`, so it closes only if
  that member leaves.
- A delay or grace period before closing.

## Approaches

1. **Listener on `Events.GuildMemberRemove` in the tickets module** (picked).
   The event gives the guild and member immediately. The handler looks up their open
   tickets and calls `closeTicketFlow` for each. Existing modules already listen to the
   same event, and the client registers each listener separately.
2. **Check membership in the existing five-minute inactivity scan.**
   Rejected: it delays every close by up to five minutes and adds a member fetch per
   open ticket per scan.
3. **Reuse the existing leave event in the logging module.**
   Rejected: logging is optional and per-server, so ticket closing would depend on the
   member log being enabled.

## Design

- Config: add `ticketCloseOnLeave: "ticket_close_on_leave"` to `CONFIG_KEYS` and a
  bool setting under a new `ticket-closing` category (`Ticket Closing`), default
  `true`, label `Auto-close when the opener leaves`. The close-related settings move
  there from `Tickets`, which is at Discord's 40-component page cap.
- Database: add `listOpenTicketsByUser(db, guildId, openerId)` in `src/db/tickets.ts`.
- Tickets module: add a `GuildMemberRemove` listener that returns when the member is a
  bot or the setting is off. For each ticket returned, fetch the guild and channel; if
  the channel is gone, run `reconcileGone`; otherwise call `closeTicketFlow` with the
  bot user as `closedBy` and reason `Opener left the server`.
- Reason text is fixed, not a setting.
- Docs: update the Tickets bullet in `README.md`.

## Left to the builder

- Test coverage for the new query and the leave handler's on/off and non-bot paths.
