import { ApplicationCommandType, ContextMenuCommandBuilder, InteractionContextType, SlashCommandBuilder } from "discord.js";
import type { BotModule, SlashCommand } from "../../core/module";
import {
  docsSearchComponents,
  runAsk,
  runContextSearch,
  runSearch,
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

const searchCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName("search")
    .setDescription("Search all Medius docs.")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) =>
      o
        .setName("query")
        .setDescription("What to search for")
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(500),
    ),
  execute: runSearch,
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
  commands: [askCommand, searchCommand],
  contextCommands: [searchContext],
  components: docsSearchComponents,
  listeners: supportListeners,
};
