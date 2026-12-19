import {
  ActionRowBuilder,
  type AnySelectMenuInteraction,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  InteractionContextType,
  type MessageComponentInteraction,
  MessageFlags,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextDisplayBuilder,
} from "discord.js";
import type { AppContext } from "../../core/context";
import type { BotModule, ComponentHandler, SlashCommand } from "../../core/module";
import { coerceSetting, getSetting, REGISTRY, validateSetting } from "../../lib/config";
import { logModAlert, userValue } from "../../lib/modlog";
import { buildModal, buildPanel } from "./panel";

const V2 = MessageFlags.IsComponentsV2;
const DEFAULT_CATEGORY = "moderation";

const configValue = (v: unknown): string => {
  const s = v === undefined ? "(unset)" : typeof v === "string" ? v || "(empty)" : JSON.stringify(v);
  return s.length > 1024 ? `${s.slice(0, 1023)}…` : s;
};

async function logConfigChange(
  ctx: AppContext,
  guild: { id: string } | null | undefined,
  actor: { id: string; username: string },
  setting: { key: string; label: string },
  before: unknown,
  after: unknown,
): Promise<void> {
  if (!guild) return;
  await logModAlert(
    ctx,
    guild as never,
    new EmbedBuilder()
      .setColor(0x0080ff)
      .setTitle("Config changed")
      .addFields(
        { name: "By", value: userValue(actor.id, actor.username) },
        { name: "Setting", value: `${setting.label} (${setting.key})` },
        { name: "Before", value: configValue(before) },
        { name: "After", value: configValue(after) },
      )
      .setTimestamp(new Date()),
  );
}

type Interaction = MessageComponentInteraction | ModalSubmitInteraction;

async function requireManageGuild(interaction: Interaction): Promise<boolean> {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  await interaction
    .reply({ content: "You need the Manage Server permission.", flags: MessageFlags.Ephemeral })
    .catch(() => {});
  return false;
}

// ── /config command ─────────────────────────────────────────────────────────
const configCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName("config")
    .setDescription("Open the server configuration panel.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild),
  async execute(interaction, ctx) {
    if (!interaction.inGuild()) return;
    await interaction.reply({
      flags: V2 | MessageFlags.Ephemeral,
      components: buildPanel(ctx, interaction.guildId, DEFAULT_CATEGORY),
    });
  },
};

// ── Export / Import handlers ─────────────────────────────────────────────────
async function handleExport(
  interaction: ButtonInteraction,
  ctx: AppContext,
  guildId: string,
): Promise<void> {
  const config: Record<string, unknown> = {};
  for (const s of REGISTRY) {
    const value = ctx.config.getEffective<unknown>(guildId, s.key);
    if (value !== undefined) config[s.key] = value;
  }
  const payload = { schemaVersion: 1, guildId, exportedAt: new Date().toISOString(), config };
  const file = new AttachmentBuilder(Buffer.from(JSON.stringify(payload, null, 2), "utf8"), {
    name: `clanker-config-${guildId}.json`,
  });
  await interaction.reply({
    content:
      "Here's your config export.\n⚠️ Channel/role/category IDs are specific to **this** server and won't resolve if imported elsewhere.",
    files: [file],
    flags: MessageFlags.Ephemeral,
  });
  if (interaction.guild) {
    await logModAlert(
      ctx,
      interaction.guild,
      new EmbedBuilder()
        .setColor(0x0080ff)
        .setTitle("Config exported")
        .addFields({ name: "By", value: userValue(interaction.user.id, interaction.user.username) })
        .setTimestamp(new Date()),
    );
  }
}

async function handleImport(
  interaction: ButtonInteraction,
  ctx: AppContext,
  guildId: string,
): Promise<void> {
  const channel = interaction.channel;
  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    await interaction.reply({ content: "Can't import here.", flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.reply({
    content: "Upload your `.json` config in this channel within 60s (or type `cancel`).",
    flags: MessageFlags.Ephemeral,
  });

  const collector = channel.createMessageCollector({
    filter: (m) => m.author.id === interaction.user.id,
    max: 1,
    time: 60_000,
  });

  collector.on("collect", async (msg) => {
    if (msg.content.trim().toLowerCase() === "cancel") {
      await interaction.followUp({ content: "Import cancelled.", flags: MessageFlags.Ephemeral });
      return;
    }
    const attachment = msg.attachments.first();
    if (!attachment || !/\.json$/i.test(attachment.name)) {
      await interaction.followUp({
        content: "No `.json` file attached: nothing imported.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (attachment.size > 65_536) {
      await interaction.followUp({ content: "That file is too large.", flags: MessageFlags.Ephemeral });
      return;
    }
    let incoming: Record<string, unknown>;
    try {
      const text = await fetch(attachment.url).then((r) => r.text());
      const parsed = JSON.parse(text) as { config?: Record<string, unknown> } & Record<
        string,
        unknown
      >;
      incoming = parsed.config ?? parsed;
    } catch {
      await interaction.followUp({
        content: "Couldn't read that file as JSON.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const { applied, skipped } = applyImport(ctx, guildId, incoming);
    await msg.delete().catch(() => {});
    if (interaction.guild) {
      await logModAlert(
        ctx,
        interaction.guild,
        new EmbedBuilder()
          .setColor(0x0080ff)
          .setTitle("Config imported")
          .addFields(
            { name: "By", value: userValue(interaction.user.id, interaction.user.username) },
            { name: "Applied", value: `${applied}`, inline: true },
            { name: "Skipped", value: `${skipped}`, inline: true },
          )
          .setTimestamp(new Date()),
      );
    }
    await interaction.followUp({
      content: `Import complete: **${applied}** applied, **${skipped}** skipped (unknown or invalid). Reopen \`/config\` to see the changes.`,
      flags: MessageFlags.Ephemeral,
    });
  });

  collector.on("end", (collected) => {
    if (collected.size === 0) {
      void interaction
        .followUp({ content: "Import timed out: nothing changed.", flags: MessageFlags.Ephemeral })
        .catch(() => {});
    }
  });
}

// Apply an imported config, one setting at a time, skipping anything unknown or invalid
// rather than failing the whole file. Separate from the upload handling above so the
// rules it applies can be tested without a Discord attachment to feed it.
export function applyImport(
  ctx: AppContext,
  guildId: string,
  incoming: Record<string, unknown>,
): { applied: number; skipped: number } {
  let applied = 0;
  let skipped = 0;
  for (const [key, value] of Object.entries(incoming)) {
    const setting = getSetting(key);
    // An export taken before a setting became a picker still holds it as text, and
    // validation alone would drop it with nothing but a count to show for it.
    const upgraded = setting ? coerceSetting(setting, value) : value;
    if (!setting || !validateSetting(setting, upgraded)) {
      skipped++;
      continue;
    }
    ctx.config.set(guildId, key, upgraded);
    applied++;
  }
  return { applied, skipped };
}

// ── Button handler (toggle/edit/export/import/reset/close) ───────────────────
const buttonHandler: ComponentHandler = {
  customId: "cfg",
  type: "button",
  match: "prefix",
  async handle(interaction, ctx) {
    const button = interaction as ButtonInteraction;
    if (!(await requireManageGuild(button))) return;
    const guildId = button.guildId ?? ctx.env.guildId;
    const [, verb, arg] = button.customId.split(":");

    if (verb === "toggle" && arg) {
      const setting = getSetting(arg);
      if (!setting) return;
      const before = ctx.config.getEffective<boolean>(guildId, setting.key);
      const after = !before;
      ctx.config.set(guildId, setting.key, after);
      await logConfigChange(ctx, button.guild, button.user, setting, before, after);
      await button.update({ flags: V2, components: buildPanel(ctx, guildId, setting.category) });
      return;
    }

    if (verb === "edit" && arg) {
      const setting = getSetting(arg);
      // Only the two types the panel renders an Edit button for. A stale panel from
      // before a type change would otherwise open a text box over a list setting.
      if (!setting || (setting.type !== "int" && setting.type !== "text")) return;
      const current = ctx.config.getEffective<unknown>(guildId, setting.key);
      await button.showModal(buildModal(setting, current === undefined ? "" : String(current)));
      return;
    }

    if (verb === "export") {
      await handleExport(button, ctx, guildId);
      return;
    }

    if (verb === "import") {
      await handleImport(button, ctx, guildId);
      return;
    }

    if (verb === "reset") {
      // Panels rendered before this button carried a category still send it without one.
      const from = arg ?? DEFAULT_CATEGORY;
      const confirm = new ContainerBuilder()
        .setAccentColor(0xe74c3c)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            "## ⚠️ Reset everything?\nThis reverts **every** setting to its default by clearing all saved config for this server. This cannot be undone.",
          ),
        )
        .addActionRowComponents(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`cfg:resetyes:${from}`)
              .setStyle(ButtonStyle.Danger)
              .setLabel("Reset everything"),
            new ButtonBuilder()
              .setCustomId(`cfg:resetno:${from}`)
              .setStyle(ButtonStyle.Secondary)
              .setLabel("Cancel"),
          ),
        );
      await button.update({ flags: V2, components: [confirm] });
      return;
    }

    if (verb === "resetyes" && arg) {
      const cleared = ctx.config.reset(guildId);
      ctx.logger.info("config reset", { guildId, cleared });
      if (button.guild) {
        await logModAlert(
          ctx,
          button.guild,
          new EmbedBuilder()
            .setColor(0xe74c3c)
            .setTitle("Config reset")
            .addFields(
              { name: "By", value: userValue(button.user.id, button.user.username) },
              { name: "Cleared", value: `${cleared} setting(s)` },
            )
            .setTimestamp(new Date()),
        );
      }
      await button.update({ flags: V2, components: buildPanel(ctx, guildId, arg) });
      return;
    }

    if (verb === "resetno" && arg) {
      await button.update({ flags: V2, components: buildPanel(ctx, guildId, arg) });
      return;
    }

    if (verb === "close") {
      await button.update({
        flags: V2,
        components: [
          new ContainerBuilder().addTextDisplayComponents(
            new TextDisplayBuilder().setContent("Configuration panel closed."),
          ),
        ],
      });
    }
  },
};

// ── Select handler (category nav / channel / role / choice) ─────────────────
const selectHandler: ComponentHandler = {
  customId: "cfg",
  type: "select",
  match: "prefix",
  async handle(interaction, ctx) {
    const select = interaction as AnySelectMenuInteraction;
    if (!(await requireManageGuild(select))) return;
    const guildId = select.guildId ?? ctx.env.guildId;
    const [, verb, arg] = select.customId.split(":");

    if (verb === "cat") {
      const category = select.values[0] ?? DEFAULT_CATEGORY;
      await select.update({ flags: V2, components: buildPanel(ctx, guildId, category) });
      return;
    }

    if (arg) {
      const setting = getSetting(arg);
      if (!setting) return;

      // A refused pick still repaints the panel rather than returning silently: an
      // unanswered interaction is "This interaction failed" with no explanation, and the
      // repaint shows the admin the setting unchanged.
      const before = ctx.config.getEffective<unknown>(guildId, setting.key);
      let after: unknown = before;
      let changed = false;
      if (setting.type === "roles" || setting.type === "multichoice") {
        // The whole selection is the value. An empty pick is stored rather than unset:
        // "nobody is exempt" is a decision, and unsetting would quietly restore the
        // default instead of honouring it.
        const chosen = [...select.values];
        if (validateSetting(setting, chosen)) {
          ctx.config.set(guildId, setting.key, chosen);
          after = chosen;
          changed = true;
        }
      } else {
        // chan / role / choice: one value, or unset when the selection is cleared.
        const chosen = select.values[0];
        if (chosen === undefined) {
          ctx.config.unset(guildId, setting.key);
          after = ctx.config.getEffective<unknown>(guildId, setting.key);
          changed = true;
        } else if (validateSetting(setting, chosen)) {
          ctx.config.set(guildId, setting.key, chosen);
          after = chosen;
          changed = true;
        }
      }
      if (changed) await logConfigChange(ctx, select.guild, select.user, setting, before, after);
      await select.update({ flags: V2, components: buildPanel(ctx, guildId, setting.category) });
    }
  },
};

// ── Modal handler (text/int edits) ──────────────────────────────────────────
const modalHandler: ComponentHandler = {
  customId: "cfg",
  type: "modal",
  match: "prefix",
  async handle(interaction, ctx) {
    const modal = interaction as ModalSubmitInteraction;
    if (!(await requireManageGuild(modal))) return;
    const guildId = modal.guildId ?? ctx.env.guildId;
    const [, , key] = modal.customId.split(":");
    const setting = key ? getSetting(key) : undefined;
    if (!setting) return;

    const raw = modal.fields.getTextInputValue("val");
    const value: unknown = setting.type === "int" ? Number.parseInt(raw.trim(), 10) : raw;
    // Validated whatever the type. A panel rendered before a setting changed type still
    // carries its old Edit button, and storing the raw string a modal returns into a
    // setting that now holds a list leaves the whole category page unable to render.
    if (!validateSetting(setting, value)) {
      await modal.reply({
        content:
          setting.type === "int"
            ? `Invalid value: must be a whole number between ${setting.min} and ${setting.max}.`
            : "That value isn't valid for this setting. Reopen /config and try again.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const before = ctx.config.getEffective<unknown>(guildId, setting.key);
    ctx.config.set(guildId, setting.key, value);
    await logConfigChange(ctx, modal.guild, modal.user, setting, before, value);

    if (modal.isFromMessage()) {
      await modal.update({ flags: V2, components: buildPanel(ctx, guildId, setting.category) });
    } else {
      await modal.reply({ content: "Saved.", flags: MessageFlags.Ephemeral });
    }
  },
};

export const configModule: BotModule = {
  name: "config",
  commands: [configCommand],
  components: [buttonHandler, selectHandler, modalHandler],
};
