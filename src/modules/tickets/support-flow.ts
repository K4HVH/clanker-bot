import { randomBytes } from "node:crypto";
import {
  ActionRowBuilder,
  ApplicationCommandType,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  ContextMenuCommandBuilder,
  EmbedBuilder,
  Events,
  type Guild,
  type Message,
  MessageFlags,
  type MessageContextMenuCommandInteraction,
  ModalBuilder,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
  type User,
} from "discord.js";
import type { AppContext } from "../../core/context";
import type { ComponentHandler, ContextCommand, Listener } from "../../core/module";
import { bumpSupportStat } from "../../db/support";
import { getTicketByChannel } from "../../db/tickets";
import { CONFIG_KEYS } from "../../lib/config";
import { askDocs, type SearchDoc, searchDocs } from "../../lib/docs-search";
import { ACCENT, clip, OK } from "../../lib/embeds";
import {
  channelLink,
  logDocsLookup,
  logDocsSearch,
  logSupport,
  supportContinueEmbed,
  supportPostedEmbed,
  supportSolvedEmbed,
} from "../../lib/support-log";
import { idFor } from "../../server/runtime";
import { detectMemeAction } from "../../lib/meme-command";
import { gateTicket } from "./check";
import { openTicketFlow, quotaDenial } from "./open";
import { isTicketStaff, minSubjectWords, subjectDenial } from "./shared";

export type PromptSource = "ephemeral" | "public" | "helper";

export interface PendingSupport {
  token: string;
  guildId: string;
  description: string;
  docs: SearchDoc[];
  helpUrl: string;
  searchFailed: boolean;
  askerId: string;
  triggerId: string;
  source: PromptSource;
  channelId?: string;
  targetMessageId?: string;
  ticketChannelId?: string;
  createdAt: number;
  expiresAt: number;
  // Kept in the map until its TTL so a second click on a button Discord has not yet
  // repainted is acknowledged quietly instead of painting "expired" over the result.
  finished?: boolean;
}

const PENDING_TTL_MS = 15 * 60_000;
const pending = new Map<string, PendingSupport>();
const lastPublicTrigger = new Map<string, number>();
const PUBLIC_TRIGGER_COOLDOWN_MS = 10_000;

export function createPendingSupport(input: {
  guildId: string;
  userId?: string;
  askerId?: string;
  triggerId?: string;
  description: string;
  docs: SearchDoc[];
  helpUrl: string;
  searchFailed: boolean;
  source?: PromptSource;
  channelId?: string;
  targetMessageId?: string;
  ticketChannelId?: string;
  now?: number;
}): PendingSupport {
  const now = input.now ?? Date.now();
  const token = randomBytes(8).toString("hex");
  const session: PendingSupport = {
    token,
    guildId: input.guildId,
    description: input.description,
    docs: input.docs,
    helpUrl: input.helpUrl,
    searchFailed: input.searchFailed,
    askerId: input.askerId ?? input.userId ?? "",
    triggerId: input.triggerId ?? input.userId ?? "",
    source: input.source ?? "ephemeral",
    channelId: input.channelId,
    targetMessageId: input.targetMessageId,
    ticketChannelId: input.ticketChannelId,
    createdAt: now,
    expiresAt: now + PENDING_TTL_MS,
  };
  pending.set(token, session);
  return session;
}

export function getPendingSupport(token: string): PendingSupport | undefined {
  return pending.get(token);
}

export function sweepSupportSessions(now: number): void {
  for (const [token, s] of pending) if (s.expiresAt <= now) pending.delete(token);
  for (const [key, at] of lastPublicTrigger) if (now - at >= PUBLIC_TRIGGER_COOLDOWN_MS) lastPublicTrigger.delete(key);
}

// In-memory prompts hold the member's description for up to 15 minutes; /mod forget
// drops them alongside the persisted rows.
export function forgetSupportSessions(guildId: string, userId: string): void {
  for (const [token, s] of pending) {
    if (s.guildId === guildId && (s.askerId === userId || s.triggerId === userId)) pending.delete(token);
  }
  lastPublicTrigger.delete(`${guildId}:${userId}`);
}

export interface SupportLookup {
  // null means the search endpoint could not be reached or read.
  docs: SearchDoc[] | null;
  helpUrl: string;
}

export async function lookUpSupport(
  ctx: AppContext,
  guildId: string,
  description: string,
): Promise<SupportLookup> {
  const wanted = ctx.config.getEffective<number>(guildId, CONFIG_KEYS.docsSearchResults);
  const outcome = await askDocs({
    url: ctx.config.getEffective<string>(guildId, CONFIG_KEYS.docsAnswerUrl),
    query: description,
    limit: wanted,
    fetchImpl: ctx.fetch,
  });
  if (outcome.docs === null) {
    ctx.logger.warn("docs answer lookup failed", { guildId });
    bumpSupportStat(ctx.db, guildId, "search_error");
    return { docs: null, helpUrl: outcome.helpUrl };
  }
  const docs = outcome.confident ? outcome.docs.filter((d) => d.text.trim().length > 0).slice(0, wanted) : [];
  return { docs, helpUrl: outcome.helpUrl };
}

const plain = (s: string) => s.replace(/[\\[\]]/g, "\\$&");

const sourceLabel = (source: PromptSource): string =>
  source === "public" ? "Public" : source === "helper" ? "Helper menu" : "Ephemeral";

function docBlock(doc: SearchDoc): string {
  const title = clip(plain(doc.title), 120);
  const text = doc.kind === "help" ? doc.text.split("\n")[0]!.trim() : doc.text;
  return `**[${title}](${doc.url})**\n${clip(text.replace(/\s*\n\s*/g, " "), 500)}`;
}

export interface SupportMessage {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

export function renderSupportMessage(session: PendingSupport, source: "ticket" | "ask"): SupportMessage {
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(source === "ask" ? "Docs search" : "Before opening a ticket");
  const quiet = session.source === "helper" || session.source === "public";
  const ticketLine = session.ticketChannelId
    ? `Still need help? Open <#${session.ticketChannelId}>.`
    : "Still need help? Open a ticket from the ticket panel.";
  const publicFooter = session.source === "public" ? `\n\n-# ${ticketLine}` : "";
  if (session.searchFailed) {
    embed.setDescription(
      quiet
        ? `Couldn't search the docs right now. You can try the [Help page](${session.helpUrl}).${publicFooter}`
        : `Couldn't search the docs right now. You can try the [Help page](${session.helpUrl}) or open a ticket below.`,
    );
  } else if (session.docs.length === 0) {
    embed.setDescription(
      quiet
        ? `No matching answer in the docs. Try the [Help page](${session.helpUrl}).${publicFooter}`
        : `No matching answer in the docs. Try the [Help page](${session.helpUrl}), or open a ticket below.`,
    );
  } else {
    const blocks = session.docs.slice(0, 5).map(docBlock).join("\n\n");
    const intro = source === "ask" ? "Matching docs:" : "Check these docs answers first:";
    const footer = session.source === "helper" ? "" : session.source === "public" ? publicFooter : "\n\n-# Still stuck? Use **Still need help** below.";
    embed.setDescription(clip(`${intro}\n\n${blocks}${footer}`, 4096));
  }
  if (session.source === "public") return { embeds: [embed], components: [] };
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (session.docs.length > 0 && !session.searchFailed) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`support_solved:${session.token}`)
        .setLabel("This solved it")
        .setStyle(ButtonStyle.Success),
    );
  }
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`support_continue:${session.token}`)
      .setLabel(session.docs.length > 0 && !session.searchFailed ? "Still need help" : "Open a ticket")
      .setStyle(ButtonStyle.Primary),
  );
  return { embeds: [embed], components: [row] };
}

function renderHelperMessage(session: PendingSupport, staff: boolean, targetIsBot: boolean): SupportMessage {
  const base = renderSupportMessage(session, "ask");
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (!targetIsBot && session.askerId && session.docs.length > 0 && !session.searchFailed) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`docs_post:${session.token}`)
        .setLabel("Post to channel")
        .setStyle(ButtonStyle.Primary),
    );
  }
  if (staff && !targetIsBot && session.askerId) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`docs_open:${session.token}`)
        .setLabel("Open ticket for author")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return { embeds: base.embeds, components: row.components.length ? [row] : [] };
}

export function updateFromReply(reply: unknown): Record<string, unknown> {
  const r = reply as { content?: unknown; embeds?: unknown; components?: unknown };
  const out: Record<string, unknown> = { components: r.components ?? [] };
  if (r.content !== undefined) out.content = r.content;
  if (r.embeds !== undefined) out.embeds = r.embeds;
  return out;
}

function expiredMessage(): Record<string, unknown> {
  return {
    embeds: [
      new EmbedBuilder()
        .setColor(0x95a5a6)
        .setTitle("This prompt has expired")
        .setDescription("Run `/ask` or open a ticket from the panel again."),
    ],
    components: [],
  };
}

function denialEmbed(title: string, message: string): EmbedBuilder {
  return new EmbedBuilder().setColor(0xe74c3c).setTitle(title).setDescription(message);
}

async function replyEphemeral(
  button: ButtonInteraction,
  payload: { embeds?: EmbedBuilder[]; components?: ActionRowBuilder<ButtonBuilder>[]; content?: string },
): Promise<void> {
  await button.followUp({ ...payload, flags: MessageFlags.Ephemeral });
}

async function removePublicButtons(button: ButtonInteraction): Promise<void> {
  await button.message.edit({ components: [] }).catch(() => {});
}

async function startEphemeralDocsSearch(
  interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
  ctx: AppContext,
  query: string,
  source = "/ask",
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) return;
  const result = await lookUpSupport(ctx, guild.id, query);
  const session = createPendingSupport({
    guildId: guild.id,
    userId: interaction.user.id,
    description: query,
    docs: result.docs ?? [],
    helpUrl: result.helpUrl,
    searchFailed: result.docs === null,
    source: "ephemeral",
  });
  bumpSupportStat(ctx.db, guild.id, "ask", "");
  await logDocsLookup(ctx, guild, { by: interaction.user, source, query, docs: result.docs });
  await interaction.editReply(renderSupportMessage(session, "ask"));
}

export async function runAsk(
  interaction: ChatInputCommandInteraction,
  ctx: AppContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.docsSearchEnabled)) {
    await interaction.reply({
      content: "The docs search isn't enabled in this server yet.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const question = interaction.options.getString("question", true).trim();
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await startEphemeralDocsSearch(interaction, ctx, question, "/ask");
}

function searchBlock(doc: SearchDoc): string {
  const title = clip(plain(doc.title), 120);
  const where = (doc.crumb || doc.section).replace(/\s*\n\s*/g, " ").trim();
  const body = (doc.snippet || doc.text).replace(/\s*\n\s*/g, " ").trim();
  const head = `**[${title}](${doc.url})**${where ? `\n-# ${where}` : ""}`;
  return body ? `${head}\n${clip(body, 300)}` : head;
}

function renderSearchMessage(docs: SearchDoc[], helpUrl: string, searchFailed = false): { embeds: [EmbedBuilder] } {
  const embed = new EmbedBuilder().setColor(ACCENT).setTitle("Docs search");
  if (searchFailed) {
    embed.setDescription(`Couldn't search the docs right now. You can try the [Help page](${helpUrl}).`);
  } else if (docs.length === 0) {
    embed.setDescription(`No matching docs. Try a shorter query or the [Help page](${helpUrl}).`);
  } else {
    embed.setDescription(clip(docs.map(searchBlock).join("\n\n"), 4096));
  }
  return { embeds: [embed] };
}

export async function runSearch(
  interaction: ChatInputCommandInteraction,
  ctx: AppContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.docsSearchEnabled)) {
    await interaction.reply({ content: "The docs search isn't enabled in this server yet.", flags: MessageFlags.Ephemeral });
    return;
  }
  const query = interaction.options.getString("query", true).trim();
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const wanted = ctx.config.getEffective<number>(guild.id, CONFIG_KEYS.docsSearchResults);
  const outcome = await searchDocs({
    url: ctx.config.getEffective<string>(guild.id, CONFIG_KEYS.docsSearchUrl),
    query,
    limit: wanted,
    fetchImpl: ctx.fetch,
  });
  if (outcome.docs === null) {
    bumpSupportStat(ctx.db, guild.id, "search_error");
    await logDocsSearch(ctx, guild, { by: interaction.user, query, docs: null });
    await interaction.editReply(renderSearchMessage([], outcome.helpUrl, true));
    return;
  }
  const docs = outcome.docs.slice(0, wanted);
  await logDocsSearch(ctx, guild, { by: interaction.user, query, docs });
  await interaction.editReply(renderSearchMessage(docs, outcome.helpUrl));
}

async function continueToTicket(
  button: ButtonInteraction,
  ctx: AppContext,
  guild: Guild,
  session: PendingSupport,
): Promise<void> {
  const isAsker = button.user.id === session.askerId;
  const publicPrompt = session.source === "public";
  let staff = false;

  if (publicPrompt) {
    await button.deferUpdate();
    if (session.finished) return;
    if (session.expiresAt <= Date.now()) {
      session.finished = true;
      await removePublicButtons(button);
      await replyEphemeral(button, expiredMessage());
      return;
    }
    staff = await isTicketStaff(guild, button.user.id, ctx);
    if (!isAsker && !staff) {
      await replyEphemeral(button, {
        embeds: [denialEmbed("Ticket not opened", "Only the person who asked or staff can open a ticket from this.")],
      });
      return;
    }
    session.finished = true;
    await removePublicButtons(button);
  } else {
    if (session.askerId !== button.user.id && session.triggerId !== button.user.id) {
      await button.reply({ content: "This isn't your prompt.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (session.finished) {
      await button.deferUpdate();
      return;
    }
    if (session.expiresAt <= Date.now()) {
      session.finished = true;
      await button.update(expiredMessage());
      return;
    }
    session.finished = true;
    await button.deferUpdate();
  }
  bumpSupportStat(ctx.db, guild.id, "continued", "");
  await logSupport(
    ctx,
    guild,
    supportContinueEmbed({
      by: button.user,
      askedBy: session.askerId || undefined,
      query: session.description,
      docs: session.docs,
      source: sourceLabel(session.source),
      where: button.channelId ? channelLink(guild.id, button.channelId, button.message?.id) : undefined,
    }),
  );

  const onBehalf = staff && !isAsker;
  if (!onBehalf) {
    const short = subjectDenial(session.description, minSubjectWords(ctx, guild.id));
    if (short) {
      const payload = { embeds: [denialEmbed("Ticket not opened", short)], components: [] };
      if (publicPrompt) await replyEphemeral(button, payload);
      else await button.editReply(payload);
      return;
    }
  }

  let asker: User | null = null;
  if (isAsker) {
    asker = button.user;
  } else {
    const member = await guild.members.fetch(session.askerId).catch(() => null);
    if (!member) {
      const payload = { embeds: [denialEmbed("Ticket not opened", "I couldn't find the member who asked in this server.")], components: [] };
      if (publicPrompt) await replyEphemeral(button, payload);
      else await button.editReply(payload);
      return;
    }
    if (member.user.bot) {
      const payload = { embeds: [denialEmbed("Ticket not opened", "Bots don't get tickets.")], components: [] };
      if (publicPrompt) await replyEphemeral(button, payload);
      else await button.editReply(payload);
      return;
    }
    asker = member.user;
  }
  const denial = quotaDenial(ctx, guild.id, asker.id, onBehalf);
  if (denial) {
    const payload = { embeds: [denialEmbed("Ticket not opened", denial)], components: [] };
    if (publicPrompt) await replyEphemeral(button, payload);
    else await button.editReply(payload);
    return;
  }
  const context = { docs: session.docs.map((d) => ({ title: d.title, url: d.url })) };

  if (onBehalf) {
    const result = await openTicketFlow(ctx, guild, asker, session.description, button.user, context);
    const payload = {
      embeds: [
        new EmbedBuilder()
          .setColor(result.ok ? OK : 0xe74c3c)
          .setTitle(result.ok ? "Ticket opened" : "Ticket not opened")
          .setDescription(result.ok ? `Ticket opened for <@${asker.id}>: <#${result.channelId}>` : result.message),
      ],
      components: [],
    };
    if (publicPrompt) await replyEphemeral(button, payload);
    else await button.editReply(payload);
    return;
  }

  const gate = await gateTicket(ctx, guild, asker, { kind: "command", subject: session.description, context });
  if (gate.kind === "stop") {
    if (publicPrompt)
      await button.followUp({
        ...(updateFromReply(gate.reply) as {
          content?: string;
          embeds?: EmbedBuilder[];
          components?: ActionRowBuilder<ButtonBuilder>[];
        }),
        flags: MessageFlags.Ephemeral,
      });
    else await button.editReply(updateFromReply(gate.reply));
    return;
  }
  const result = await openTicketFlow(ctx, guild, asker, session.description, null, context);
  const payload = {
    embeds: [
      new EmbedBuilder()
        .setColor(result.ok ? OK : 0xe74c3c)
        .setTitle(result.ok ? "Ticket opened" : "Ticket not opened")
        .setDescription(result.ok ? `Ticket opened: <#${result.channelId}>` : result.message),
    ],
    components: [],
  };
  if (publicPrompt) await replyEphemeral(button, payload);
  else await button.editReply(payload);
}

export const supportComponents: ComponentHandler[] = [
  {
    customId: "support_solved",
    type: "button",
    match: "prefix",
    async handle(interaction, ctx) {
      const button = interaction as ButtonInteraction;
      if (!button.guild) return;
      const token = button.customId.split(":")[1] ?? "";
      const session = getPendingSupport(token);
      if (!session) {
        await button.reply({ ...expiredMessage(), flags: MessageFlags.Ephemeral });
        return;
      }
      const publicPrompt = session.source === "public";
      if (publicPrompt) {
        await button.deferUpdate();
        if (session.finished) return;
        if (session.expiresAt <= Date.now()) {
          session.finished = true;
          await removePublicButtons(button);
          await replyEphemeral(button, expiredMessage());
          return;
        }
        const allowed = button.user.id === session.askerId || button.user.id === session.triggerId || (await isTicketStaff(button.guild, button.user.id, ctx));
        if (!allowed) {
          await replyEphemeral(button, { content: "This isn't your prompt." });
          return;
        }
      } else {
        if (session.askerId !== button.user.id && session.triggerId !== button.user.id) {
          await button.reply({ content: "This isn't your prompt.", flags: MessageFlags.Ephemeral });
          return;
        }
        if (session.finished) {
          await button.deferUpdate();
          return;
        }
        if (session.expiresAt <= Date.now()) {
          session.finished = true;
          await button.update(expiredMessage());
          return;
        }
      }
      session.finished = true;
      bumpSupportStat(ctx.db, button.guild.id, "solved", session.docs[0]?.path ?? "none");
      await logSupport(
        ctx,
        button.guild,
        supportSolvedEmbed({
          by: button.user,
          askedBy: session.askerId || undefined,
          query: session.description,
          doc: session.docs[0],
          source: sourceLabel(session.source),
          where: button.channelId ? channelLink(button.guild.id, button.channelId, button.message?.id) : undefined,
        }),
      );
      if (publicPrompt) {
        await removePublicButtons(button);
      } else {
        await button.update({
          embeds: [
            new EmbedBuilder()
              .setColor(OK)
              .setTitle("Sorted")
              .setDescription("Glad the docs answered it. No ticket was opened."),
          ],
          components: [],
        });
      }
    },
  },
  {
    customId: "support_continue",
    type: "button",
    match: "prefix",
    async handle(interaction, ctx) {
      const button = interaction as ButtonInteraction;
      if (!button.guild) return;
      const token = button.customId.split(":")[1] ?? "";
      const session = getPendingSupport(token);
      if (!session) {
        await button.reply({ ...expiredMessage(), flags: MessageFlags.Ephemeral });
        return;
      }
      await continueToTicket(button, ctx, button.guild, session);
    },
  },
  {
    customId: "docs_post",
    type: "button",
    match: "prefix",
    async handle(interaction, ctx) {
      const button = interaction as ButtonInteraction;
      if (!button.guild) return;
      const token = button.customId.split(":")[1] ?? "";
      const session = getPendingSupport(token);
      if (!session || session.source !== "helper") {
        await button.update(expiredMessage());
        return;
      }
      await button.deferUpdate();
      if (session.triggerId !== button.user.id && !(await isTicketStaff(button.guild, button.user.id, ctx))) {
        await button.followUp({ content: "This isn't your prompt.", flags: MessageFlags.Ephemeral });
        return;
      }
      if (session.finished) return;
      if (session.expiresAt <= Date.now()) {
        session.finished = true;
        await button.editReply(expiredMessage());
        return;
      }
      if (!session.askerId) {
        session.finished = true;
        await button.editReply({ embeds: [denialEmbed("Couldn't post", "That message has no member to answer.")], components: [] });
        return;
      }
      session.finished = true;
      const channel = session.channelId ? await button.guild.channels.fetch(session.channelId).catch(() => null) : null;
      if (!channel?.isTextBased()) {
        await button.editReply({ embeds: [denialEmbed("Couldn't post", "The channel is no longer available.")], components: [] });
        return;
      }
      const publicPrompt = createPendingSupport({
        guildId: button.guild.id,
        askerId: session.askerId,
        triggerId: button.user.id,
        description: session.description,
        docs: session.docs,
        helpUrl: session.helpUrl,
        searchFailed: session.searchFailed,
        source: "public",
        channelId: session.channelId,
        targetMessageId: session.targetMessageId,
        ticketChannelId: idFor(ctx.db, button.guild.id, "channel", "ticket"),
      });
      const rendered = renderSupportMessage(publicPrompt, "ask");
      const mention = session.askerId !== button.user.id ? `<@${session.askerId}>` : undefined;
      const sent = await channel
        .send({
          content: mention,
          embeds: rendered.embeds,
          ...(rendered.components.length ? { components: rendered.components } : {}),
          allowedMentions: { parse: [], users: mention ? [session.askerId] : [] },
          ...(session.targetMessageId ? { reply: { messageReference: session.targetMessageId, failIfNotExists: false } } : {}),
        })
        .catch(() => null);
      if (!sent) {
        await button.editReply({ embeds: [denialEmbed("Couldn't post", "I don't have permission to post in that channel.")], components: [] });
        return;
      }
      await logSupport(
        ctx,
        button.guild,
        supportPostedEmbed({
          by: button.user,
          askedBy: session.askerId || undefined,
          query: session.description,
          docs: session.docs,
          postedIn: channelLink(button.guild.id, channel.id, sent.id),
        }),
      );
      await button.editReply({ embeds: [new EmbedBuilder().setColor(OK).setTitle("Posted").setDescription("The docs answer was posted in the channel.")], components: [] });
    },
  },
  {
    customId: "docs_open",
    type: "button",
    match: "prefix",
    async handle(interaction, ctx) {
      const button = interaction as ButtonInteraction;
      if (!button.guild) return;
      const token = button.customId.split(":")[1] ?? "";
      const session = getPendingSupport(token);
      if (!session || session.source !== "helper") {
        await button.update(expiredMessage());
        return;
      }
      await button.deferUpdate();
      if (!(await isTicketStaff(button.guild, button.user.id, ctx))) {
        await button.followUp({ content: "Only staff can open a ticket for someone else.", flags: MessageFlags.Ephemeral });
        return;
      }
      if (session.finished) return;
      if (session.expiresAt <= Date.now()) {
        session.finished = true;
        await button.editReply(expiredMessage());
        return;
      }
      session.finished = true;
      if (!session.askerId) {
        await button.editReply({ embeds: [denialEmbed("Ticket not opened", "Can't open a ticket for that message's author.")], components: [] });
        return;
      }
      const member = await button.guild.members.fetch(session.askerId).catch(() => null);
      if (!member || member.user.bot) {
        await button.editReply({ embeds: [denialEmbed("Ticket not opened", "Can't open a ticket for that message's author.")], components: [] });
        return;
      }
      const asker = member.user;
      const context = { docs: session.docs.map((d) => ({ title: d.title, url: d.url })) };
      const result = await openTicketFlow(ctx, button.guild, asker, session.description, button.user, context);
      await button.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(result.ok ? OK : 0xe74c3c)
            .setTitle(result.ok ? "Ticket opened" : "Ticket not opened")
            .setDescription(result.ok ? `Ticket opened for <@${asker.id}>: <#${result.channelId}>` : result.message),
        ],
        components: [],
      });
    },
  },
];

function stripMentions(content: string): string {
  return content
    .replace(/<@!?\d+>/g, " ")
    .replace(/<@&\d+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripBotMention(content: string, botId: string): string {
  return content
    .replace(new RegExp(`<@!?${botId}>`, "g"), " ")
    .replace(/\s+/g, " ")
    .trim();
}

function searchModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId("docs_search_modal")
    .setTitle("Search the docs")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("question")
          .setLabel("What do you need help with?")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMinLength(3)
          .setMaxLength(500),
      ),
    );
}

export const docsSearchComponents: ComponentHandler[] = [
  {
    customId: "docs_search",
    type: "button",
    async handle(interaction, ctx) {
      const button = interaction as ButtonInteraction;
      if (!button.guild) return;
      if (!ctx.config.getEffective<boolean>(button.guild.id, CONFIG_KEYS.docsSearchEnabled)) {
        await button.reply({ content: "The docs search isn't enabled in this server yet.", flags: MessageFlags.Ephemeral });
        return;
      }
      await button.showModal(searchModal());
    },
  },
  {
    customId: "docs_search_modal",
    type: "modal",
    async handle(interaction, ctx) {
      const modal = interaction as ModalSubmitInteraction;
      if (!modal.guild) return;
      const question = modal.fields.getTextInputValue("question").trim();
      if (!question) {
        await modal.reply({ content: "Ask a question first.", flags: MessageFlags.Ephemeral });
        return;
      }
      await modal.deferReply({ flags: MessageFlags.Ephemeral });
      if (!ctx.config.getEffective<boolean>(modal.guild.id, CONFIG_KEYS.docsSearchEnabled)) {
        await modal.editReply({ content: "The docs search isn't enabled in this server yet." });
        return;
      }
      await startEphemeralDocsSearch(modal, ctx, question, "Search docs button");
    },
  },
];

export async function runContextSearch(
  interaction: MessageContextMenuCommandInteraction,
  ctx: AppContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.docsSearchEnabled)) {
    await interaction.reply({ content: "The docs search isn't enabled in this server yet.", flags: MessageFlags.Ephemeral });
    return;
  }
  const target = interaction.targetMessage;
  const query = (target.content ?? "").trim();
  if (!query) {
    await interaction.reply({ content: "That message has no text to search.", flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await lookUpSupport(ctx, guild.id, query);
  const targetIsBot = target.author.bot;
  const session = createPendingSupport({
    guildId: guild.id,
    askerId: targetIsBot ? "" : target.author.id,
    triggerId: interaction.user.id,
    description: query,
    docs: result.docs ?? [],
    helpUrl: result.helpUrl,
    searchFailed: result.docs === null,
    source: "helper",
    channelId: target.channelId,
    targetMessageId: target.id,
  });
  const staff = await isTicketStaff(guild, interaction.user.id, ctx);
  await logDocsLookup(ctx, guild, {
    by: interaction.user,
    askedBy: targetIsBot ? undefined : target.author,
    source: "Search docs menu",
    query,
    docs: result.docs,
    channelId: target.channelId,
    messageId: target.id,
  });
  await interaction.editReply(renderHelperMessage(session, staff, targetIsBot));
}

const onMessage: Listener<Events.MessageCreate> = {
  event: Events.MessageCreate,
  async handle(ctx, message) {
    if (!message.inGuild() || message.author.bot) return;
    const guild = message.guild;
    if (!guild) return;
    const guildId = message.guildId;
    if (!ctx.config.getEffective<boolean>(guildId, CONFIG_KEYS.docsSearchEnabled)) return;
    const me = message.client.user?.id;
    if (!me) return;
    const mentioned = message.mentions.users.has(me);
    const repliedUser = message.mentions.repliedUser;
    const referenceId = message.reference?.messageId;
    if (!mentioned && !referenceId) return;
    const content = message.content ?? "";
    const botMention = content.match(new RegExp(`<@!?${me}>`));
    if (mentioned && botMention && detectMemeAction(content.slice((botMention.index ?? 0) + botMention[0].length))) return;
    if (!mentioned && repliedUser && repliedUser.id !== me) return;
    if (getTicketByChannel(ctx.db, message.channelId)) return;
    const modLog = ctx.config.get<string>(guildId, CONFIG_KEYS.modLogChannelId);
    const memberLog = ctx.config.get<string>(guildId, CONFIG_KEYS.memberLogChannelId);
    if (message.channelId === modLog || message.channelId === memberLog) return;
    const meMember = message.guild.members.me;
    if (!meMember) return;
    const needed = message.channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    if (!message.channel.permissionsFor(meMember)?.has(needed)) return;
    const key = `${guildId}:${message.author.id}`;
    const now = Date.now();
    if (now - (lastPublicTrigger.get(key) ?? 0) < PUBLIC_TRIGGER_COOLDOWN_MS) return;

    let referenced: Message | null = null;
    if (referenceId && repliedUser?.id !== me && (mentioned || !repliedUser)) {
      referenced = await message.channel.messages.fetch(referenceId).catch(() => null);
    }
    const repliedToMe = repliedUser?.id === me || referenced?.author.id === me;
    if (!mentioned && !repliedToMe) return;

    const helperOnBehalf = mentioned && !!referenced && referenced.author.id !== me && !referenced.author.bot;
    const query = helperOnBehalf
      ? stripMentions(referenced!.content ?? "")
      : mentioned
        ? stripBotMention(message.content ?? "", me)
        : (message.content ?? "").trim();
    if (!query) return;
    lastPublicTrigger.set(key, now);

    const result = await lookUpSupport(ctx, guildId, query);
    const askerId = helperOnBehalf ? referenced!.author.id : message.author.id;
    const session = createPendingSupport({
      guildId,
      askerId,
      triggerId: message.author.id,
      description: query,
      docs: result.docs ?? [],
      helpUrl: result.helpUrl,
      searchFailed: result.docs === null,
      source: "public",
      channelId: message.channelId,
      targetMessageId: helperOnBehalf ? referenced!.id : message.id,
      ticketChannelId: idFor(ctx.db, guildId, "channel", "ticket"),
    });
    const rendered = renderSupportMessage(session, "ask");
    const mention = askerId !== message.author.id ? `<@${askerId}>` : undefined;
    const sent = await message.channel
      .send({
        content: mention,
        embeds: rendered.embeds,
        ...(rendered.components.length ? { components: rendered.components } : {}),
        allowedMentions: { parse: [], users: mention ? [askerId] : [] },
        reply: { messageReference: message.id, failIfNotExists: false },
      })
      .catch(() => null);
    if (sent) {
      await logDocsLookup(ctx, guild, {
        by: message.author,
        askedBy: helperOnBehalf ? referenced!.author : undefined,
        source: helperOnBehalf ? "Helper @mention on a message" : mentioned ? (repliedToMe ? "Public @mention and reply" : "Public @mention") : "Public reply",
        query,
        docs: result.docs,
        channelId: message.channelId,
        messageId: message.id,
      });
    }
  },
};

export const supportListeners: Listener[] = [onMessage];
