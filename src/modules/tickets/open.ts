import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  escapeMarkdown,
  type Guild,
  type OverwriteResolvable,
  OverwriteType,
  PermissionFlagsBits,
  type User,
} from "discord.js";
import type { AppContext } from "../../core/context";
import {
  countOpenTicketsByUser,
  createTicket,
  firstOpenTicketByUser,
  type TicketRecord,
} from "../../db/tickets";
import { CONFIG_KEYS } from "../../lib/config";
import { clip } from "../../lib/embeds";
import { userValue } from "../../lib/modlog";
import { takePassNote } from "./check";
import { sendToModLog, subjectLine, type TicketContext } from "./shared";

// Open ticket channels, shared with the module's activity listener and close flow, and a
// per-opener lock so concurrent submits cannot create two tickets before either row lands.
export const openTicketChannels = new Set<string>();
export const opening = new Set<string>();

const ACCESS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
];

export function ticketButtons(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId("ticket_close").setLabel("Close").setStyle(ButtonStyle.Danger),
  );
}

// Whether `openerId` is out of ticket slots, as a message to show whoever asked. `via` is
// set when staff are opening on that member's behalf, so the wording addresses them about
// someone else. Shared by the panel button's pre-check and the open flow itself.
export function quotaDenial(
  ctx: AppContext,
  guildId: string,
  openerId: string,
  via: boolean,
): string | null {
  const max = ctx.config.getEffective<number>(guildId, CONFIG_KEYS.ticketMaxOpenPerUser);
  const open = countOpenTicketsByUser(ctx.db, guildId, openerId);
  if (open < max) return null;
  const who = via ? `<@${openerId}> already has` : "You already have";
  const what = open === 1 ? "an open ticket" : `${open} open tickets`;
  const first = firstOpenTicketByUser(ctx.db, guildId, openerId);
  return first
    ? `${who} ${what} (max ${max}), starting with <#${first.channelId}>.`
    : `${who} ${what} (max ${max}).`;
}

function docsField(docs: NonNullable<TicketContext["docs"]>): string {
  return docs
    .slice(0, 5)
    .map((d) => `- [${escapeMarkdown(d.title).replace(/[[\]]/g, "\\$&")}](${d.url})`)
    .join("\n");
}

// Shared open: enforce the per-user quota, create the private channel, persist the row
// (rolling the channel back if that fails), post the opening message and audit it to the
// mod-log. Used by the description modal, /ticket open and the check's continuation.
// `via` is set when staff opened this on someone else's behalf: the ticket belongs to
// `opener` either way, and `via` only records who pressed the button.
export async function openTicketFlow(
  ctx: AppContext,
  guild: Guild,
  opener: User,
  subject: string,
  via: User | null,
  context?: TicketContext,
): Promise<{ ok: true; channelId: string } | { ok: false; message: string }> {
  const guildId = guild.id;
  // Serialize per opener so concurrent submits can't each pass the limit check and
  // mass-create channels before any row commits.
  const lock = `${guildId}:${opener.id}`;
  if (opening.has(lock)) {
    return {
      ok: false,
      message: via
        ? `A ticket for <@${opener.id}> is already being opened. Hang on.`
        : "You're already opening a ticket. Hang on.",
    };
  }
  opening.add(lock);
  try {
    const denial = quotaDenial(ctx, guildId, opener.id, via !== null);
    if (denial) return { ok: false, message: denial };

    const categoryId = ctx.config.get<string>(guildId, CONFIG_KEYS.ticketCategoryId);
    const staffRoleId = ctx.config.get<string>(guildId, CONFIG_KEYS.ticketStaffRoleId);

    const overwrites: OverwriteResolvable[] = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel], type: OverwriteType.Role },
      { id: opener.id, allow: ACCESS, type: OverwriteType.Member },
    ];
    if (staffRoleId) overwrites.push({ id: staffRoleId, allow: ACCESS, type: OverwriteType.Role });
    if (via) overwrites.push({ id: via.id, allow: ACCESS, type: OverwriteType.Member });
    const meId = guild.members.me?.id ?? guild.client.user?.id;
    if (meId) overwrites.push({ id: meId, allow: ACCESS, type: OverwriteType.Member });

    const channel = await guild.channels
      .create({
        name: `ticket-${opener.username}`.slice(0, 90),
        type: ChannelType.GuildText,
        parent: categoryId ?? undefined,
        permissionOverwrites: overwrites,
      })
      .catch((error: unknown) => {
        ctx.logger.error("ticket: could not create the ticket channel", {
          guildId,
          categoryId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
    if (!channel) {
      return {
        ok: false,
        message:
          "I couldn't create the ticket channel. Check that I have **Manage Channels** and that the configured ticket category still exists.",
      };
    }

    let record: TicketRecord;
    try {
      record = createTicket(ctx.db, { guildId, channelId: channel.id, openerId: opener.id, subject });
    } catch (error) {
      await channel.delete("ticket row insert failed").catch(() => {});
      ctx.logger.error("ticket: failed to persist ticket row; rolled back channel", {
        guildId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, message: "Something went wrong opening the ticket. Please try again." };
    }
    openTicketChannels.add(channel.id);
    await channel.setName(`${record.ticketNumber}-${opener.username}`.slice(0, 90)).catch(() => {});

    const embed = new EmbedBuilder()
      .setTitle(`Ticket #${record.ticketNumber}`)
      .setDescription(subjectLine(subject))
      .addFields({ name: "Opened by", value: userValue(opener.id, opener.username) });
    if (via) embed.addFields({ name: "Opened via", value: userValue(via.id, via.username) });
    if (context?.docs?.length) {
      embed.addFields({ name: "Docs shown", value: clip(docsField(context.docs), 1024) });
    }
    const mentions = [staffRoleId ? `<@&${staffRoleId}>` : null, via ? `<@${opener.id}>` : null]
      .filter((m): m is string => m !== null)
      .join(" ");
    await channel
      .send({ content: mentions || undefined, embeds: [embed], components: [ticketButtons()] })
      .catch((error: unknown) => {
        ctx.logger.error("ticket: opened, but couldn't post the opening message", {
          guildId,
          channelId: channel.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });

    const logEmbed = new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle(`Ticket #${record.ticketNumber} opened`)
      .addFields({ name: "Opened by", value: userValue(opener.id, opener.username) });
    if (via) logEmbed.addFields({ name: "Opened via", value: userValue(via.id, via.username) });
    logEmbed.addFields(
      { name: "Channel", value: `<#${channel.id}> (\`${channel.name}\`)` },
      { name: "Subject", value: subjectLine(subject) },
    );
    if (context?.area) logEmbed.addFields({ name: "Area", value: context.area });
    if (context?.docs?.length) {
      logEmbed.addFields({ name: "Docs shown", value: clip(docsField(context.docs), 1024) });
    }
    const check = via ? undefined : takePassNote(guildId, opener.id);
    if (check) {
      logEmbed.addFields({
        name: "Check",
        value: `${check.correct}/${check.total} in ${Math.round(check.elapsedMs / 1000)}s`,
      });
    }
    logEmbed.setTimestamp(new Date());
    await sendToModLog(ctx, guild, { embeds: [logEmbed] });

    return { ok: true, channelId: channel.id };
  } finally {
    opening.delete(lock);
  }
}

