import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  ChannelType,
  type ChatInputCommandInteraction,
  type Client,
  EmbedBuilder,
  Events,
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  MessageFlags,
  type ModalSubmitInteraction,
  type OverwriteResolvable,
  OverwriteType,
  PermissionFlagsBits,
  type TextChannel,
  type User,
} from "discord.js";
import { featureCommand, type Subcommand } from "../../core/command";
import type { AppContext } from "../../core/context";
import type { BotModule, ComponentHandler, Listener } from "../../core/module";
import {
  beginClose,
  getTicketByChannel,
  getTicketByNumber,
  listOpenTickets,
  listOpenTicketsByUser,
  setTicketHold,
  setTicketTranscript,
  type TicketRecord,
  touchTicketActivity,
} from "../../db/tickets";
import { bumpSupportStat } from "../../db/support";
import { clearCheckResult, getFamilyStats, recordCheckPass } from "../../db/ticket-check";
import { CONFIG_KEYS } from "../../lib/config";
import { panelMessage } from "../../lib/panels";
import { logModAlert, userValue } from "../../lib/modlog";
import { logDocsLookup } from "../../lib/support-log";
import { buildTicketArchive } from "../../lib/ticket-transcript";
import {
  checkComponents,
  clearCheckSession,
  gateTicket,
  readPolicy,
  sweepSessions,
} from "./check";
import { openTicketChannels, openTicketFlow, quotaDenial } from "./open";
import {
  createPendingSupport,
  forgetSupportSessions,
  lookUpSupport,
  renderSupportMessage,
  supportComponents,
  sweepSupportSessions,
  updateFromReply,
} from "./support-flow";
import {
  isTicketStaff,
  minSubjectWords,
  sendToModLog,
  subjectDenial,
  subjectLine,
  subjectModal,
  SUBJECT_MAX,
  type TicketContext,
} from "./shared";

export { openTicketChannels } from "./open";

const ACCESS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
];

// Channels already warned about inactivity (avoids re-warning each scan). Rebuilt on startup.
const warnedTickets = new Set<string>();

const MAX_TRANSCRIPT_MESSAGES = 2000;

// Plain-text form, for the transcript file: markdown and mentions are both dead weight there.
function nameAndId(id: string, name?: string | null): string {
  return name ? `${name} (${id})` : id;
}

// Fetch the WHOLE ticket conversation OLDEST-first (paginating past Discord's 100/fetch cap).
// If it exceeds the safety ceiling we keep the OLDEST messages (the problem statement and how
// it unfolded) and report truncation, rather than silently dropping the start.
async function fetchAllMessages(
  channel: GuildTextBasedChannel,
): Promise<{ messages: Message[]; truncated: boolean }> {
  const out: Message[] = [];
  let after = channel.id; // snowflake floor: every message id in the channel is greater
  let truncated = false;
  while (true) {
    const batch = await channel.messages.fetch({ limit: 100, after }).catch(() => null);
    if (!batch || batch.size === 0) break;
    // `after` responses aren't guaranteed ordered: sort oldest-first by snowflake.
    const arr = [...batch.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    out.push(...arr);
    const newest = arr[arr.length - 1];
    if (!newest) break;
    after = newest.id;
    if (out.length >= MAX_TRANSCRIPT_MESSAGES) {
      out.length = MAX_TRANSCRIPT_MESSAGES;
      truncated = true;
      break;
    }
    if (batch.size < 100) break;
  }
  return { messages: out, truncated };
}

// Decide whether a user may close a ticket. Staff always can; the opener can too, unless the
// guild has restricted closing to staff only. Returns a denial message, or null if allowed.
async function closeDenial(
  guild: Guild,
  userId: string,
  ticket: TicketRecord,
  ctx: AppContext,
): Promise<string | null> {
  if (await isTicketStaff(guild, userId, ctx)) return null;
  const staffOnly = ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.ticketStaffOnlyClose);
  if (!staffOnly && userId === ticket.openerId) return null;
  return staffOnly ? "Only staff can close tickets here." : "Only the opener or staff can close this.";
}

// Shared close: build the transcript+images zip, persist it, post to mod-log, DM the
// opener, then delete the channel. Used by the button, /ticket close, and auto-close.
async function closeTicketFlow(
  ctx: AppContext,
  guild: Guild,
  channel: GuildTextBasedChannel,
  ticket: TicketRecord,
  closedBy: string,
  reason: string | null,
  opts: { unlessHeld?: boolean } = {},
): Promise<void> {
  // Claim the close atomically; if another trigger already won (or the auto-close lost
  // to a hold applied since the scan read the row), do nothing.
  if (!beginClose(ctx.db, channel.id, closedBy, reason, Date.now(), opts)) return;
  openTicketChannels.delete(channel.id);
  warnedTickets.delete(channel.id);

  // Who this was, by name. The transcript is a plain .txt, where a mention is just raw
  // "<@id>" text, and in an embed it only renders for a reader whose client has them cached.
  const [opener, closer] = await Promise.all([
    guild.client.users.fetch(ticket.openerId).catch(() => null),
    guild.client.users.fetch(closedBy).catch(() => null),
  ]);
  const withImages = ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.ticketArchiveImages);
  const { messages, truncated } = await fetchAllMessages(channel);
  const { text, zipBytes } = await buildTicketArchive(
    {
      ticketNumber: ticket.ticketNumber,
      subject: subjectLine(ticket.subject),
      openerId: nameAndId(ticket.openerId, opener?.username),
      closedBy: nameAndId(closedBy, closer?.username),
      reason,
    },
    messages,
    { withImages, truncated },
  );
  setTicketTranscript(ctx.db, channel.id, text);

  const num = ticket.ticketNumber;
  const file = () =>
    zipBytes
      ? new AttachmentBuilder(Buffer.from(zipBytes), { name: `ticket-${num}.zip` })
      : new AttachmentBuilder(Buffer.from(text, "utf8"), { name: `ticket-${num}.txt` });

  // DM the transcript to the opener first (if enabled) so the mod-log can report whether it
  // actually reached them: a closed-DM opener would otherwise fail completely silently.
  let dmStatus: string | null = null;
  if (ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.ticketDmTranscript)) {
    const delivered = opener
      ? await opener
          .send({ content: `Your ticket **#${num}** in **${guild.name}** was closed.`, files: [file()] })
          .then(() => true)
          .catch(() => false)
      : false;
    dmStatus = delivered ? "✅ Sent to opener" : "⚠️ Couldn't DM the opener (DMs closed?)";
  }

  const embed = new EmbedBuilder()
    .setColor(0x95a5a6)
    .setTitle(`Ticket #${num} closed`)
    .addFields(
      { name: "Opened by", value: userValue(ticket.openerId, opener?.username) },
      { name: "Closed by", value: userValue(closedBy, closer?.username) },
      { name: "Subject", value: subjectLine(ticket.subject) },
    );
  if (reason) embed.addFields({ name: "Reason", value: reason });
  if (dmStatus) embed.addFields({ name: "Transcript DM", value: dmStatus });
  await sendToModLog(ctx, guild, { embeds: [embed], files: [file()] });

  await channel.delete(`Ticket #${num} closed`).catch(() => {});
}

// Close a ticket by deleting its channel, with no transcript and no mod-log post: for /mod forget,
// whose request ticket would otherwise be archived with the data it asked to have deleted.
// False when the channel couldn't be deleted, so the caller can say so.
export async function closeTicketQuietly(channel: { id: string; delete(reason?: string): Promise<unknown> }): Promise<boolean> {
  openTicketChannels.delete(channel.id);
  warnedTickets.delete(channel.id);
  return channel.delete("Closed at the member's request").then(
    () => true,
    () => false,
  );
}

type EditReply = (options: Parameters<ChatInputCommandInteraction["editReply"]>[0]) => Promise<unknown>;

// Run the gate then open (or report why it didn't open) for a description that is
// already collected. Shared by the modal, /ticket open and the docs screen fallback.
async function gateOrOpen(
  ctx: AppContext,
  guild: Guild,
  user: User,
  subject: string,
  context: TicketContext | undefined,
  edit: { editReply: EditReply },
): Promise<void> {
  const gate = await gateTicket(ctx, guild, user, { kind: "command", subject, context });
  if (gate.kind === "stop") {
    await edit.editReply(updateFromReply(gate.reply) as Parameters<EditReply>[0]);
    return;
  }
  const result = await openTicketFlow(ctx, guild, user, subject, null, context);
  await edit.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(result.ok ? 0x2ecc71 : 0xe74c3c)
        .setTitle(result.ok ? "Ticket opened" : "Ticket not opened")
        .setDescription(result.ok ? `Ticket opened: <#${result.channelId}>` : result.message),
    ],
    components: [],
  });
}

async function submitDescription(
  ctx: AppContext,
  guild: Guild,
  user: User,
  subject: string,
  edit: { editReply: EditReply },
): Promise<void> {
  if (!ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.docsSearchEnabled)) {
    await gateOrOpen(ctx, guild, user, subject, undefined, edit);
    return;
  }
  const result = await lookUpSupport(ctx, guild.id, subject);
  bumpSupportStat(ctx.db, guild.id, "ticket_prompt", "");
  await logDocsLookup(ctx, guild, { by: user, source: "Ticket prompt", query: subject, docs: result.docs });
  if (result.docs === null) {
    await gateOrOpen(ctx, guild, user, subject, undefined, edit);
    return;
  }
  const session = createPendingSupport({
    guildId: guild.id,
    userId: user.id,
    description: subject,
    docs: result.docs,
    helpUrl: result.helpUrl,
    searchFailed: false,
    source: "ephemeral",
  });
  await edit.editReply(renderSupportMessage(session, "ticket"));
}

// ── Subcommands ──────────────────────────────────────────────────────────────

const panelSub: Subcommand = {
  description: "Post the ticket panel in this channel.",
  permission: PermissionFlagsBits.ManageGuild,
  async execute(interaction, ctx) {
    if (!interaction.inGuild() || !interaction.channel || !("send" in interaction.channel)) {
      await interaction.reply({ content: "Can't post here.", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.channel.send(panelMessage("ticket", ctx.config.getEffective<string>(interaction.guildId, CONFIG_KEYS.ticketPanelText)));
    await interaction.reply({ content: "Panel posted.", flags: MessageFlags.Ephemeral });
    const guild = interaction.guild;
    if (guild) {
      await logModAlert(
        ctx,
        guild,
        new EmbedBuilder()
          .setColor(0x0080ff)
          .setTitle("Ticket panel posted")
          .addFields(
            { name: "By", value: userValue(interaction.user.id, interaction.user.username) },
            { name: "Channel", value: `<#${interaction.channel.id}>` },
          )
          .setTimestamp(new Date()),
      );
    }
  },
};

// Helper for the in-ticket subcommands: resolve this channel's ticket or reply.
async function requireTicket(
  interaction: Parameters<Subcommand["execute"]>[0],
  ctx: AppContext,
): Promise<{ guild: Guild; channel: TextChannel; ticket: TicketRecord } | null> {
  const channel = interaction.channel;
  if (!interaction.guild || !channel || channel.type !== ChannelType.GuildText) {
    await interaction.reply({ content: "Run this inside a ticket channel.", flags: MessageFlags.Ephemeral });
    return null;
  }
  const ticket = getTicketByChannel(ctx.db, channel.id);
  if (!ticket || ticket.status === "closed") {
    await interaction.reply({ content: "This isn't an open ticket.", flags: MessageFlags.Ephemeral });
    return null;
  }
  return { guild: interaction.guild, channel, ticket };
}

// Open a ticket without the panel button. Staff can open one on someone else's behalf
// with `for`: the ticket is then THEIRS (their quota, their name on the channel, theirs
// to close) and the runner is recorded as who opened it.
const openSub: Subcommand = {
  description: "Open a support ticket.",
  options: (s) =>
    s
      .addStringOption((o) =>
        o.setName("subject").setDescription("What you need help with").setMaxLength(SUBJECT_MAX),
      )
      .addUserOption((o) =>
        o.setName("for").setDescription("Open it on this member's behalf (staff only)"),
      ),
  async execute(interaction, ctx) {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
      return;
    }
    // Tickets are opt-in per guild: the panel button only exists once an admin posts one,
    // so without a gate this command would be live in every guild the bot joins,
    // including ones that never configured tickets (where it creates a root-level channel
    // nobody but the opener can see, and no staff role to answer it).
    const configured =
      !!ctx.config.get<string>(guild.id, CONFIG_KEYS.ticketCategoryId) ||
      !!ctx.config.get<string>(guild.id, CONFIG_KEYS.ticketStaffRoleId);
    if (!configured) {
      await interaction.reply({
        content: "Tickets aren't set up in this server yet.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const target = interaction.options.getUser("for");
    let opener = interaction.user;
    let via: User | null = null;
    if (target && target.id !== interaction.user.id) {
      if (!(await isTicketStaff(guild, interaction.user.id, ctx))) {
        await interaction.reply({
          content: "Only staff can open tickets for someone else.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (target.bot) {
        await interaction.reply({ content: "Bots don't get tickets.", flags: MessageFlags.Ephemeral });
        return;
      }
      // Must be a member: a non-member can't be given channel access, and the ticket
      // would sit there with nobody able to answer it.
      const member = await guild.members.fetch(target.id).catch(() => null);
      if (!member) {
        await interaction.reply({
          content: `<@${target.id}> isn't in this server.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      opener = target;
      via = interaction.user;
    }

    const subject = interaction.options.getString("subject") ?? "";
    // Staff opening on someone's behalf have already decided that person needs a ticket,
    // so `via` skips the docs screen and the check entirely.
    if (!via) {
      const denial = quotaDenial(ctx, guild.id, opener.id, false);
      if (denial) {
        await interaction.reply({ content: denial, flags: MessageFlags.Ephemeral });
        return;
      }
      const short = subjectDenial(subject, minSubjectWords(ctx, guild.id));
      if (short) {
        await interaction.reply({ content: short, flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.docsSearchEnabled)) {
        await submitDescription(ctx, guild, opener, subject, interaction);
        return;
      }
      await gateOrOpen(ctx, guild, opener, subject, undefined, interaction);
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await openTicketFlow(ctx, guild, opener, subject, via);
    if (!result.ok) {
      await interaction.editReply({ content: result.message });
      return;
    }
    await interaction.editReply({
      content: via
        ? `Ticket opened for <@${opener.id}>: <#${result.channelId}>`
        : `Ticket opened: <#${result.channelId}>`,
    });
  },
};

// Exempt one ticket from the inactivity auto-close, so a slow-burning one (waiting on a
// part, a repro, a vendor) doesn't need keep-alive chatter to survive.
const holdSub: Subcommand = {
  description: "Hold this ticket open, exempt from inactivity auto-close (staff).",
  options: (s) =>
    s.addBooleanOption((o) =>
      o.setName("on").setDescription("On to hold, off to release. Omit to toggle."),
    ),
  async execute(interaction, ctx) {
    const t = await requireTicket(interaction, ctx);
    if (!t) return;
    if (!(await isTicketStaff(t.guild, interaction.user.id, ctx))) {
      await interaction.reply({
        content: "Only staff can hold tickets open.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const hold = interaction.options.getBoolean("on") ?? !t.ticket.autoCloseHold;
    // Only open tickets can be held, and one can close between requireTicket and here.
    if (!setTicketHold(ctx.db, t.channel.id, hold)) {
      await interaction.reply({
        content: "This ticket just closed.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // Releasing restarts the idle clock: the held stretch shouldn't count against the
    // ticket, or a week-long hold would auto-close it the moment it's let go.
    if (hold) warnedTickets.delete(t.channel.id);
    else touchTicketActivity(ctx.db, t.channel.id, Date.now());

    const hours = ctx.config.getEffective<number>(t.guild.id, CONFIG_KEYS.ticketInactivityHours);
    const by = `<@${interaction.user.id}>`;
    const message = hold
      ? hours > 0
        ? `🔒 Held open by ${by}: inactivity auto-close is paused for this ticket.`
        : `🔒 Held open by ${by}: auto-close is off server-wide anyway, so this only matters if it's turned on later.`
      : hours > 0
        ? `⏱️ Hold released by ${by}: this ticket auto-closes after ${hours}h idle again, counting from now.`
        : `⏱️ Hold released by ${by}: auto-close is off server-wide, so it stays open regardless.`;
    await logModAlert(
      ctx,
      t.guild,
      new EmbedBuilder()
        .setColor(hold ? 0xf1c40f : 0x2ecc71)
        .setTitle(`Ticket #${t.ticket.ticketNumber} ${hold ? "held" : "hold released"}`)
        .addFields(
          { name: "By", value: userValue(interaction.user.id, interaction.user.username) },
          { name: "Opener", value: userValue(t.ticket.openerId) },
          { name: "Channel", value: `<#${t.channel.id}>` },
        )
        .setTimestamp(new Date()),
    );
    await interaction.reply({ content: message });
  },
};

const closeSub: Subcommand = {
  description: "Close the current ticket (opener or staff).",
  options: (s) => s.addStringOption((o) => o.setName("reason").setDescription("Why it's being closed")),
  async execute(interaction, ctx) {
    const t = await requireTicket(interaction, ctx);
    if (!t) return;
    const denial = await closeDenial(t.guild, interaction.user.id, t.ticket, ctx);
    if (denial) {
      await interaction.reply({ content: denial, flags: MessageFlags.Ephemeral });
      return;
    }
    const reason = interaction.options.getString("reason");
    await interaction.reply({ content: "Closing and archiving…", flags: MessageFlags.Ephemeral });
    await closeTicketFlow(ctx, t.guild, t.channel, t.ticket, interaction.user.id, reason);
  },
};

const addSub: Subcommand = {
  description: "Add a member to the current ticket.",
  options: (s) =>
    s.addUserOption((o) => o.setName("user").setDescription("Member to add").setRequired(true)),
  async execute(interaction, ctx) {
    const t = await requireTicket(interaction, ctx);
    if (!t) return;
    const isOpener = interaction.user.id === t.ticket.openerId;
    if (!isOpener && !(await isTicketStaff(t.guild, interaction.user.id, ctx))) {
      await interaction.reply({ content: "Only the opener or staff can add people.", flags: MessageFlags.Ephemeral });
      return;
    }
    const target = interaction.options.getUser("user", true);
    await t.channel.permissionOverwrites.edit(target.id, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true,
    });
    await logModAlert(
      ctx,
      t.guild,
      new EmbedBuilder()
        .setColor(0x0080ff)
        .setTitle(`Ticket #${t.ticket.ticketNumber} member added`)
        .addFields(
          { name: "By", value: userValue(interaction.user.id, interaction.user.username) },
          { name: "Member", value: userValue(target.id, target.username) },
          { name: "Channel", value: `<#${t.channel.id}>` },
        )
        .setTimestamp(new Date()),
    );
    await interaction.reply({ content: `Added <@${target.id}> to the ticket.` });
  },
};

const removeSub: Subcommand = {
  description: "Remove a member from the current ticket (staff).",
  options: (s) =>
    s.addUserOption((o) => o.setName("user").setDescription("Member to remove").setRequired(true)),
  async execute(interaction, ctx) {
    const t = await requireTicket(interaction, ctx);
    if (!t) return;
    if (!(await isTicketStaff(t.guild, interaction.user.id, ctx))) {
      await interaction.reply({ content: "Only staff can remove people.", flags: MessageFlags.Ephemeral });
      return;
    }
    const target = interaction.options.getUser("user", true);
    if (target.id === t.ticket.openerId) {
      await interaction.reply({ content: "Can't remove the person who opened it.", flags: MessageFlags.Ephemeral });
      return;
    }
    await t.channel.permissionOverwrites.delete(target.id).catch(() => {});
    await logModAlert(
      ctx,
      t.guild,
      new EmbedBuilder()
        .setColor(0x95a5a6)
        .setTitle(`Ticket #${t.ticket.ticketNumber} member removed`)
        .addFields(
          { name: "By", value: userValue(interaction.user.id, interaction.user.username) },
          { name: "Member", value: userValue(target.id, target.username) },
          { name: "Channel", value: `<#${t.channel.id}>` },
        )
        .setTimestamp(new Date()),
    );
    await interaction.reply({ content: `Removed <@${target.id}> from the ticket.` });
  },
};

// Retrieve a (usually closed) ticket's transcript by number: the channel is gone after
// close, so this is the way back to it. Text-only: posted images aren't retained past close.
const transcriptSub: Subcommand = {
  description: "Fetch a ticket's saved transcript by number (staff).",
  options: (s) =>
    s.addIntegerOption((o) =>
      o.setName("number").setDescription("The ticket number").setRequired(true).setMinValue(1),
    ),
  async execute(interaction, ctx) {
    if (!interaction.guild || !interaction.guildId) {
      await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (!(await isTicketStaff(interaction.guild, interaction.user.id, ctx))) {
      await interaction.reply({ content: "Only staff can fetch transcripts.", flags: MessageFlags.Ephemeral });
      return;
    }
    const number = interaction.options.getInteger("number", true);
    const ticket = getTicketByNumber(ctx.db, interaction.guildId, number);
    if (!ticket) {
      await interaction.reply({ content: `No ticket #${number} found.`, flags: MessageFlags.Ephemeral });
      return;
    }
    if (!ticket.transcript) {
      await interaction.reply({
        content:
          ticket.status === "open"
            ? `Ticket #${number} is still open: no transcript until it's closed.`
            : `Ticket #${number} has no saved transcript.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content: `Transcript for ticket **#${number}**: text only (images aren't retained after close).`,
      files: [new AttachmentBuilder(Buffer.from(ticket.transcript, "utf8"), { name: `ticket-${number}.txt` })],
      flags: MessageFlags.Ephemeral,
    });
    await logModAlert(
      ctx,
      interaction.guild,
      new EmbedBuilder()
        .setColor(0x95a5a6)
        .setTitle(`Ticket #${number} transcript opened`)
        .addFields(
          { name: "By", value: userValue(interaction.user.id, interaction.user.username) },
          { name: "Status", value: ticket.status },
        )
        .setTimestamp(new Date()),
    );
  },
};

// Staff override for the intelligence check. Without it, a gate that bounces someone it
// shouldn't leaves no recourse short of switching the feature off for everyone.
const checkSub: Subcommand = {
  description: "Reset or grant a member's ticket check (staff).",
  options: (s) =>
    s
      .addUserOption((o) => o.setName("user").setDescription("Member to act on").setRequired(true))
      .addBooleanOption((o) =>
        o.setName("pass").setDescription("Mark them as passed instead of clearing their state"),
      ),
  async execute(interaction, ctx) {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (!(await isTicketStaff(guild, interaction.user.id, ctx))) {
      await interaction.reply({
        content: "Only staff can change someone's check.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const target = interaction.options.getUser("user", true);
    const pass = interaction.options.getBoolean("pass") ?? false;
    const policy = readPolicy(ctx, guild.id);
    if (pass) recordCheckPass(ctx.db, guild.id, target.id, Date.now());
    else clearCheckResult(ctx.db, guild.id, target.id);
    // Either way, whatever they have open stops being theirs to finish: a cleared member
    // sits a fresh check, and a passed one is not left with a quiz the sweep would later
    // charge them a failure for.
    clearCheckSession(guild.id, target.id);

    // Say so when the setting makes the action pointless, rather than reporting success
    // for something that will have no effect.
    const off = policy.enabled ? "" : " The check is switched off in this server right now.";
    const message = pass
      ? policy.passDays > 0
        ? `<@${target.id}> is marked as passed: they won't be asked again for ${policy.passDays} days.${off}`
        : `<@${target.id}> is marked as passed, but the pass window is 0 days, so they'll still be asked on their next ticket.${off}`
      : `Cleared <@${target.id}>'s check: any cooldown is lifted, whatever they had open is closed, and they'll sit a fresh one next time.${off}`;
    await logModAlert(
      ctx,
      guild,
      new EmbedBuilder()
        .setColor(0x0080ff)
        .setTitle("Ticket check updated")
        .addFields(
          { name: "By", value: userValue(interaction.user.id, interaction.user.username) },
          { name: "Member", value: userValue(target.id, target.username) },
          { name: "Action", value: pass ? "Marked passed" : "Cleared" },
        )
        .setTimestamp(new Date()),
    );
    await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
  },
};

// Staff view of the per-family results, so the check's difficulty can be tuned from data
// rather than from which questions felt hard.
const statsSub: Subcommand = {
  description: "Show ticket check results by question family (staff).",
  async execute(interaction, ctx) {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (!(await isTicketStaff(guild, interaction.user.id, ctx))) {
      await interaction.reply({
        content: "Only staff can see ticket check results.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const rows = getFamilyStats(ctx.db, guild.id);
    if (rows.length === 0) {
      await interaction.reply({ content: "No completed ticket checks yet.", flags: MessageFlags.Ephemeral });
      return;
    }
    const lines = rows
      .sort((a, b) => a.generatorId.localeCompare(b.generatorId))
      .map((r) => `\`${r.generatorId}\`: ${r.correct}/${r.total} (${Math.round((100 * r.correct) / r.total)}%)`);
    const embed = new EmbedBuilder()
      .setColor(0x2980b9)
      .setTitle("Ticket check results")
      .setDescription(lines.join("\n"));
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};

// ── Buttons ──────────────────────────────────────────────────────────────────

const openHandler: ComponentHandler = {
  customId: "ticket_open",
  type: "button",
  async handle(interaction, ctx) {
    const button = interaction as ButtonInteraction;
    if (!button.guild) return;
    // Pre-check so someone at their limit gets told before filling in a modal. The flow
    // re-checks under its lock: this is a courtesy, not the enforcement.
    const denial = quotaDenial(ctx, button.guild.id, button.user.id, false);
    if (denial) {
      await button.reply({ content: denial, flags: MessageFlags.Ephemeral });
      return;
    }
    // Description first: the docs search and the check need it, and a quota check stays
    // before any typing.
    await button.showModal(subjectModal(minSubjectWords(ctx, button.guild.id)));
  },
};

const modalHandler: ComponentHandler = {
  customId: "ticket_modal",
  type: "modal",
  async handle(interaction, ctx) {
    const modal = interaction as ModalSubmitInteraction;
    if (!modal.guild) return;
    await modal.deferReply({ flags: MessageFlags.Ephemeral });
    const subject = modal.fields.fields.has("subject")
      ? modal.fields.getTextInputValue("subject")
      : "";
    const short = subjectDenial(subject, minSubjectWords(ctx, modal.guild.id));
    if (short) {
      await modal.editReply({ content: short, embeds: [], components: [] });
      return;
    }
    await submitDescription(ctx, modal.guild, modal.user, subject, modal);
  },
};

const closeHandler: ComponentHandler = {
  customId: "ticket_close",
  type: "button",
  async handle(interaction, ctx) {
    const button = interaction as ButtonInteraction;
    const t = await requireTicketButton(button, ctx);
    if (!t) return;
    const denial = await closeDenial(t.guild, button.user.id, t.ticket, ctx);
    if (denial) {
      await button.reply({ content: denial, flags: MessageFlags.Ephemeral });
      return;
    }
    // Skip the confirmation step if the guild has turned it off.
    if (!ctx.config.getEffective<boolean>(t.guild.id, CONFIG_KEYS.ticketCloseConfirm)) {
      await button.reply({ content: "Closing and archiving…", flags: MessageFlags.Ephemeral });
      await closeTicketFlow(ctx, t.guild, t.channel, t.ticket, button.user.id, null);
      return;
    }
    await button.reply({
      content: "Close this ticket? The channel will be archived and deleted.",
      flags: MessageFlags.Ephemeral,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId("ticket_close_confirm").setLabel("Close").setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId("ticket_close_cancel").setLabel("Cancel").setStyle(ButtonStyle.Secondary),
        ),
      ],
    });
  },
};

const closeCancelHandler: ComponentHandler = {
  customId: "ticket_close_cancel",
  type: "button",
  async handle(interaction) {
    const button = interaction as ButtonInteraction;
    await button.update({ content: "Cancelled.", components: [] });
  },
};

const closeConfirmHandler: ComponentHandler = {
  customId: "ticket_close_confirm",
  type: "button",
  async handle(interaction, ctx) {
    const button = interaction as ButtonInteraction;
    const t = await requireTicketButton(button, ctx);
    if (!t) return;
    await button.update({ content: "Closing and archiving…", components: [] });
    await closeTicketFlow(ctx, t.guild, t.channel, t.ticket, button.user.id, null);
  },
};

async function requireTicketButton(
  button: ButtonInteraction,
  ctx: AppContext,
): Promise<{ guild: Guild; channel: TextChannel; ticket: TicketRecord } | null> {
  const channel = button.channel;
  if (!button.guild || !channel || channel.type !== ChannelType.GuildText) return null;
  const ticket = getTicketByChannel(ctx.db, channel.id);
  if (!ticket || ticket.status === "closed") {
    await button.reply({ content: "This isn't an open ticket.", flags: MessageFlags.Ephemeral });
    return null;
  }
  return { guild: button.guild, channel, ticket };
}

// ── Listeners ────────────────────────────────────────────────────────────────

// A ticket channel is gone (deleted directly, or missing on startup), close the row
// so it stops consuming the opener's open-quota and dangling as a dead link.
function reconcileGone(ctx: AppContext, channelId: string, botId: string, now: number): void {
  if (beginClose(ctx.db, channelId, botId, "channel deleted", now)) {
    setTicketTranscript(ctx.db, channelId, "(channel deleted)");
  }
  openTicketChannels.delete(channelId);
  warnedTickets.delete(channelId);
}

const onMessage: Listener<Events.MessageCreate> = {
  event: Events.MessageCreate,
  async handle(ctx, message) {
    if (message.author.bot || !openTicketChannels.has(message.channelId)) return;
    touchTicketActivity(ctx.db, message.channelId, Date.now());
  },
};

// Deleting a ticket channel directly (instead of Close) must not orphan its row.
const onChannelDelete: Listener<Events.ChannelDelete> = {
  event: Events.ChannelDelete,
  async handle(ctx, channel) {
    const ticket = getTicketByChannel(ctx.db, channel.id);
    if (ticket && ticket.status !== "closed") {
      reconcileGone(ctx, channel.id, channel.client.user?.id ?? "system", Date.now());
    }
  },
};

const onMemberLeave: Listener<Events.GuildMemberRemove> = {
  event: Events.GuildMemberRemove,
  async handle(ctx, member) {
    if (member.user.bot) return;
    if (!ctx.config.getEffective<boolean>(member.guild.id, CONFIG_KEYS.ticketCloseOnLeave)) return;
    for (const ticket of listOpenTicketsByUser(ctx.db, member.guild.id, member.id)) {
      try {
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
      } catch (error) {
        ctx.logger.error("ticket: closing a ticket on member leave failed", {
          channelId: ticket.channelId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  },
};

const onReady: Listener<Events.ClientReady> = {
  event: Events.ClientReady,
  once: true,
  async handle(ctx, client) {
    // Rebuild the open-channel set, reconciling any ticket whose channel vanished
    // while we were offline.
    for (const t of listOpenTickets(ctx.db)) {
      const guild =
        client.guilds.cache.get(t.guildId) ?? (await client.guilds.fetch(t.guildId).catch(() => null));
      const exists = guild ? await guild.channels.fetch(t.channelId).catch(() => null) : null;
      if (exists) openTicketChannels.add(t.channelId);
      else reconcileGone(ctx, t.channelId, client.user?.id ?? "system", Date.now());
    }
    const timer = setInterval(() => {
      // Unattended work on a timer: a throw here has no interaction to fail and would
      // take the process down instead.
      try {
        sweepSessions(ctx, Date.now());
        sweepSupportSessions(Date.now());
      } catch (error) {
        ctx.logger.error("ticket: sweeping abandoned checks failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      void scanInactivity(ctx, client, Date.now());
    }, 5 * 60_000);
    timer.unref?.();
  },
};

// Warn once, then auto-close, open tickets idle past the configured window.
async function scanInactivity(ctx: AppContext, client: Client, now: number): Promise<void> {
  for (const ticket of listOpenTickets(ctx.db)) {
    const hours = ctx.config.getEffective<number>(ticket.guildId, CONFIG_KEYS.ticketInactivityHours);
    if (hours <= 0) {
      warnedTickets.delete(ticket.channelId);
      continue;
    }
    const idle = now - (ticket.lastActivityAt ?? ticket.createdAt);
    const warnAfter = hours * 3_600_000;
    const grace = Math.min(6 * 3_600_000, warnAfter * 0.5);
    const closeAfter = warnAfter + grace;
    if (idle < warnAfter) {
      warnedTickets.delete(ticket.channelId);
      continue;
    }

    const guild = await client.guilds.fetch(ticket.guildId).catch(() => null);
    const channel = guild
      ? await guild.channels.fetch(ticket.channelId).catch(() => null)
      : null;
    if (!guild || !channel || !channel.isTextBased()) {
      reconcileGone(ctx, ticket.channelId, client.user?.id ?? "system", now);
      continue;
    }

    // Held open by staff (/ticket hold): no warning, no close, however long it sits. This
    // sits BELOW the channel-existence check on purpose: a held ticket whose channel was
    // deleted must still be reconciled, or its row stays open forever and permanently eats
    // a slot of the opener's quota.
    if (ticket.autoCloseHold) {
      warnedTickets.delete(ticket.channelId);
      continue;
    }

    if (idle >= closeAfter) {
      await closeTicketFlow(
        ctx,
        guild,
        channel,
        ticket,
        client.user?.id ?? "system",
        `Auto-closed after ${hours}h of inactivity`,
        // Staff can hold this ticket while we're archiving an earlier one in the same pass.
        { unlessHeld: true },
      );
    } else if (!warnedTickets.has(ticket.channelId)) {
      warnedTickets.add(ticket.channelId);
      const closeAt = Math.floor((now + (closeAfter - idle)) / 1000);
      await channel
        .send(`⏳ This ticket has gone quiet: it'll auto-close <t:${closeAt}:R> unless there's a reply.`)
        .catch(() => {});
    }
  }
}

export const ticketsModule: BotModule = {
  forget: (_ctx, guildId, userId) => {
    clearCheckSession(guildId, userId);
    forgetSupportSessions(guildId, userId);
  },
  name: "tickets",
  commands: [
    featureCommand({
      name: "ticket",
      description: "Support tickets.",
      subcommands: {
        panel: panelSub,
        open: openSub,
        close: closeSub,
        hold: holdSub,
        add: addSub,
        remove: removeSub,
        transcript: transcriptSub,
        check: checkSub,
        stats: statsSub,
      },
    }),
  ],
  listeners: [onMessage, onChannelDelete, onMemberLeave, onReady] as Listener[],
  components: [
    ...checkComponents(openTicketFlow),
    ...supportComponents,
    openHandler,
    modalHandler,
    closeHandler,
    closeConfirmHandler,
    closeCancelHandler,
  ],
};
