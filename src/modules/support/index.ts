import { ApplicationCommandType, ContextMenuCommandBuilder, InteractionContextType, SlashCommandBuilder } from "discord.js";
import type { BotModule, SlashCommand } from "../../core/module";
import {
  docsSearchComponents,
  runAsk,
  runContextSearch,
  supportListeners,
} from "../tickets/support-flow";

const askCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName("ask")
    .setDescription("Search the Medius docs for a quick answer.")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) =>
      o
        .setName("question")
        .setDescription("What do you need help with?")
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(500),
    ),
  execute: runAsk,
};

const searchContext = {
  data: new ContextMenuCommandBuilder()
    .setName("Search docs")
    .setType(ApplicationCommandType.Message)
    .setContexts(InteractionContextType.Guild),
  execute: runContextSearch,
};

export const supportModule: BotModule = {
  name: "support",
  commands: [askCommand],
  contextCommands: [searchContext],
  components: docsSearchComponents,
  listeners: supportListeners,
};
