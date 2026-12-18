import { randomBytes } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  EmbedBuilder,
  type Guild,
  MessageFlags,
  type User,
} from "discord.js";
import type { AppContext } from "../../core/context";
import type { ComponentHandler } from "../../core/module";
import { bumpSupportStat } from "../../db/support";
import { CONFIG_KEYS } from "../../lib/config";
import { ACCENT, clip, OK } from "../../lib/embeds";
import { askJev, type JevDecision } from "../../lib/jev";
import { type SupportDoc, searchSupportDocs } from "../../lib/support";
import { gateTicket } from "./check";
import { openTicketFlow, quotaDenial } from "./open";
import { minSubjectWords, subjectDenial } from "./shared";

export interface PendingSupport {
  token: string;
  guildId: string;
  userId: string;
  description: string;
  docs: SupportDoc[];
  helpUrl: string;
  searchFailed: boolean;
  area?: string;
  createdAt: number;
  expiresAt: number;
  // Kept in the map until its TTL so a second click on a button Discord has not yet
  // repainted is acknowledged quietly instead of painting "expired" over the result.
  finished?: boolean;
}

const PENDING_TTL_MS = 15 * 60_000;
const pending = new Map<string, PendingSupport>();

export function createPendingSupport(input: {
  guildId: string;
  userId: string;
  description: string;
  docs: SupportDoc[];
  helpUrl: string;
  searchFailed: boolean;
  area?: string;
  now?: number;
}): PendingSupport {
  const now = input.now ?? Date.now();
  const token = randomBytes(8).toString("hex");
  const session: PendingSupport = {
    token,
    guildId: input.guildId,
    userId: input.userId,
    description: input.description,
    docs: input.docs,
    helpUrl: input.helpUrl,
    searchFailed: input.searchFailed,
    area: input.area,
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
}

// In-memory prompts hold the member's description for up to 15 minutes; /mod forget
// drops them alongside the persisted rows.
export function forgetSupportSessions(guildId: string, userId: string): void {
  for (const [token, s] of pending) {
    if (s.guildId === guildId && s.userId === userId) pending.delete(token);
  }
}

export interface SupportLookup {
  // null means the search endpoint could not be reached or read.
  docs: SupportDoc[] | null;
  helpUrl: string;
  decision: JevDecision | null;
}

export async function lookUpSupport(
  ctx: AppContext,
  guildId: string,
  description: string,
): Promise<SupportLookup> {
  const outcome = await searchSupportDocs({
    url: ctx.config.getEffective<string>(guildId, CONFIG_KEYS.supportSearchUrl),
    query: description,
    limit: ctx.config.getEffective<number>(guildId, CONFIG_KEYS.supportAnswerCount),
    fetchImpl: ctx.fetch,
  });
  if (outcome.docs === null) {
    bumpSupportStat(ctx.db, guildId, "search_error");
    return { docs: null, helpUrl: outcome.helpUrl, decision: null };
  }
  let decision: JevDecision | null = null;
  const jevUrl = ctx.config.getEffective<string>(guildId, CONFIG_KEYS.supportJevUrl);
  if (jevUrl.trim()) {
    decision = await askJev({
      url: jevUrl,
      apiKey: ctx.env.jevApiKey,
      text: description,
      docs: outcome.docs,
      fetchImpl: ctx.fetch,
    });
    if (decision) {
      bumpSupportStat(ctx.db, guildId, "area", decision.area);
      if (decision.escalate) bumpSupportStat(ctx.db, guildId, "jev_escalate", decision.area);
    } else bumpSupportStat(ctx.db, guildId, "jev_error");
  }
  return { docs: outcome.docs, helpUrl: outcome.helpUrl, decision };
}

const plain = (s: string) => s.replace(/[[\]]/g, "\\$&");

function docBlock(doc: SupportDoc): string {
  const title = clip(plain(doc.title), 120);
  const text = clip(doc.text.replace(/\s*\n\s*/g, " "), 500);
  return `**[${title}](${doc.url})**\n${text}`;
}

export interface SupportMessage {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

export function renderSupportMessage(session: PendingSupport, source: "ticket" | "ask"): SupportMessage {
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(source === "ask" ? "Docs search" : "Before opening a ticket");
  if (session.searchFailed) {
    embed.setDescription(
      `Couldn't search the docs right now. You can try the [Help page](${session.helpUrl}) or open a ticket below.`,
    );
  } else if (session.docs.length === 0) {
    embed.setDescription(
      `No matching answer in the docs. Try the [Help page](${session.helpUrl}), or open a ticket below.`,
    );
  } else {
    const blocks = session.docs.slice(0, 5).map(docBlock).join("\n\n");
    const intro = source === "ask" ? "Here's what the docs say:" : "Check these docs answers first:";
    embed.setDescription(clip(`${intro}\n\n${blocks}\n\n-# Still stuck? Use **Still need help** below.`, 4096));
  }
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

export async function runAsk(
  interaction: ChatInputCommandInteraction,
  ctx: AppContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: "Run this in the server.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!ctx.config.getEffective<boolean>(guild.id, CONFIG_KEYS.supportAssistEnabled)) {
    await interaction.reply({
      content: "The docs assistant isn't enabled in this server yet.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const question = interaction.options.getString("question", true).trim();
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await lookUpSupport(ctx, guild.id, question);
  const session = createPendingSupport({
    guildId: guild.id,
    userId: interaction.user.id,
    description: question,
    docs: result.docs ?? [],
    helpUrl: result.helpUrl,
    searchFailed: result.docs === null,
    area: result.decision?.area,
  });
  bumpSupportStat(ctx.db, guild.id, "ask", session.area ?? "unknown");
  await interaction.editReply(renderSupportMessage(session, "ask"));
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

async function continueToTicket(
  button: ButtonInteraction,
  ctx: AppContext,
  guild: Guild,
  user: User,
  session: PendingSupport,
): Promise<void> {
  session.finished = true;
  bumpSupportStat(ctx.db, guild.id, "continued", session.area ?? "unknown");
  // Acknowledge before the member fetch and ticket creation: Discord drops the first
  // response after 3 seconds, and the prompt is already marked finished.
  await button.deferUpdate();
  const short = subjectDenial(session.description, minSubjectWords(ctx, guild.id));
  if (short) {
    await button.editReply({
      embeds: [
        new EmbedBuilder().setColor(0xe74c3c).setTitle("Ticket not opened").setDescription(short),
      ],
      components: [],
    });
    return;
  }
  const denial = quotaDenial(ctx, guild.id, user.id, false);
  if (denial) {
    await button.editReply({
      embeds: [
        new EmbedBuilder().setColor(0xe74c3c).setTitle("Ticket not opened").setDescription(denial),
      ],
      components: [],
    });
    return;
  }
  const context = {
    docs: session.docs.map((d) => ({ title: d.title, url: d.url })),
    area: session.area,
  };
  const gate = await gateTicket(ctx, guild, user, { kind: "command", subject: session.description, context });
  if (gate.kind === "stop") {
    await button.editReply(updateFromReply(gate.reply));
    return;
  }
  const result = await openTicketFlow(ctx, guild, user, session.description, null, context);
  await button.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(result.ok ? OK : 0xe74c3c)
        .setTitle(result.ok ? "Ticket opened" : "Ticket not opened")
        .setDescription(result.ok ? `Ticket opened: <#${result.channelId}>` : result.message),
    ],
    components: [],
  });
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
        await button.update(expiredMessage());
        return;
      }
      if (session.userId !== button.user.id) {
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
      bumpSupportStat(ctx.db, button.guild.id, "solved", session.docs[0]?.path ?? "none");
      await button.update({
        embeds: [
          new EmbedBuilder()
            .setColor(OK)
            .setTitle("Sorted")
            .setDescription("Glad the docs answered it. No ticket was opened."),
        ],
        components: [],
      });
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
        await button.update(expiredMessage());
        return;
      }
      if (session.userId !== button.user.id) {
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
      await continueToTicket(button, ctx, button.guild, button.user, session);
    },
  },
];
