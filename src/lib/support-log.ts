import { EmbedBuilder, type Guild } from "discord.js";
import type { AppContext } from "../core/context";
import { CONFIG_KEYS } from "./config";
import type { SearchDoc } from "./docs-search";
import { ACCENT, BAD, clip, OK, WARN } from "./embeds";
import { logModAlert, userValue } from "./modlog";

export interface LogUser {
  id: string;
  username?: string | null;
  name?: string | null;
}

const nameOf = (u: LogUser) => u.username ?? u.name;
const person = (u: LogUser) => userValue(u.id, nameOf(u));
const titleOf = (s: string) => s.replace(/[[\]]/g, "\\$&");

export const channelLink = (guildId: string, channelId: string, messageId?: string): string =>
  messageId ? `https://discord.com/channels/${guildId}/${channelId}/${messageId}` : `<#${channelId}>`;

export function docLinks(docs: SearchDoc[] | null, max = 5): string {
  if (docs === null) return "Lookup failed";
  if (docs.length === 0) return "No matching answer";
  return clip(
    docs
      .slice(0, max)
      .map((d) => `- [${clip(titleOf(d.title), 120)}](${d.url})`)
      .join("\n"),
    1024,
  );
}

export const supportLoggingEnabled = (ctx: AppContext, guildId: string): boolean =>
  ctx.config.getEffective<boolean>(guildId, CONFIG_KEYS.logSupportEvents);

export async function logSupport(ctx: AppContext, guild: Guild, embed: EmbedBuilder): Promise<void> {
  if (!supportLoggingEnabled(ctx, guild.id)) return;
  await logModAlert(ctx, guild, embed);
}

export async function logDocsLookup(
  ctx: AppContext,
  guild: Guild,
  o: {
    by: LogUser;
    askedBy?: LogUser;
    source: string;
    query: string;
    docs: SearchDoc[] | null;
    channelId?: string;
    messageId?: string;
  },
): Promise<void> {
  if (!supportLoggingEnabled(ctx, guild.id)) return;
  const embed = new EmbedBuilder()
    .setColor(o.docs === null ? BAD : o.docs.length === 0 ? WARN : ACCENT)
    .setTitle(o.docs === null ? "Docs lookup failed" : o.docs.length === 0 ? "Docs: no match" : "Docs answer")
    .addFields(
      { name: "By", value: person(o.by) },
      ...(o.askedBy && o.askedBy.id !== o.by.id ? [{ name: "Asked by", value: person(o.askedBy) }] : []),
      { name: "Source", value: clip(o.source, 256) },
      { name: "Query", value: clip(o.query.trim() || "*(empty)*", 1024) },
      ...(o.channelId
        ? [{ name: "Where", value: channelLink(guild.id, o.channelId, o.messageId) }]
        : []),
      { name: o.docs && o.docs.length > 0 ? "Docs shown" : "Result", value: docLinks(o.docs) },
    )
    .setTimestamp(new Date());
  await logModAlert(ctx, guild, embed);
}

export async function logDocsSearch(
  ctx: AppContext,
  guild: Guild,
  o: { by: LogUser; query: string; docs: SearchDoc[] | null; channelId?: string; messageId?: string },
): Promise<void> {
  if (!supportLoggingEnabled(ctx, guild.id)) return;
  const embed = new EmbedBuilder()
    .setColor(o.docs === null ? BAD : o.docs.length === 0 ? WARN : ACCENT)
    .setTitle(o.docs === null ? "Docs search failed" : o.docs.length === 0 ? "Docs search: no match" : "Docs search")
    .addFields(
      { name: "By", value: person(o.by) },
      { name: "Query", value: clip(o.query.trim() || "*(empty)*", 1024) },
      ...(o.channelId
        ? [{ name: "Where", value: channelLink(guild.id, o.channelId, o.messageId) }]
        : []),
      {
        name: o.docs && o.docs.length > 0 ? "Results" : "Result",
        value: o.docs === null ? "Search failed" : o.docs.length === 0 ? "No matching docs" : docLinks(o.docs),
      },
    )
    .setTimestamp(new Date());
  await logModAlert(ctx, guild, embed);
}

export function supportSolvedEmbed(o: {
  by: LogUser;
  askedBy?: string;
  query: string;
  doc?: SearchDoc;
  source: string;
  where?: string;
}): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(OK)
    .setTitle("Docs marked solved")
    .addFields(
      { name: "By", value: person(o.by) },
      ...(o.askedBy && o.askedBy !== o.by.id ? [{ name: "Asked by", value: userValue(o.askedBy) }] : []),
      { name: "Source", value: o.source },
      { name: "Query", value: clip(o.query.trim() || "*(empty)*", 1024) },
      { name: "Doc", value: o.doc ? `[${clip(titleOf(o.doc.title), 120)}](${o.doc.url})` : "*(none)*" },
      ...(o.where ? [{ name: "Where", value: o.where }] : []),
    )
    .setTimestamp(new Date());
}

export function supportContinueEmbed(o: {
  by: LogUser;
  askedBy?: string;
  query: string;
  docs: SearchDoc[];
  source: string;
  where?: string;
}): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle("Docs: still need help")
    .addFields(
      { name: "By", value: person(o.by) },
      ...(o.askedBy && o.askedBy !== o.by.id ? [{ name: "Asked by", value: userValue(o.askedBy) }] : []),
      { name: "Source", value: o.source },
      { name: "Query", value: clip(o.query.trim() || "*(empty)*", 1024) },
      { name: "Docs shown", value: docLinks(o.docs) },
      ...(o.where ? [{ name: "Where", value: o.where }] : []),
    )
    .setTimestamp(new Date());
}

export function supportPostedEmbed(o: {
  by: LogUser;
  askedBy?: string;
  query: string;
  docs: SearchDoc[];
  postedIn: string;
}): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(OK)
    .setTitle("Docs answer posted")
    .addFields(
      { name: "By", value: person(o.by) },
      ...(o.askedBy && o.askedBy !== o.by.id ? [{ name: "Asked by", value: userValue(o.askedBy) }] : []),
      { name: "Query", value: clip(o.query.trim() || "*(empty)*", 1024) },
      { name: "Docs shown", value: docLinks(o.docs) },
      { name: "Posted in", value: o.postedIn },
    )
    .setTimestamp(new Date());
}
