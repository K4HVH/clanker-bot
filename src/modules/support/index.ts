import { InteractionContextType, SlashCommandBuilder } from "discord.js";
import type { BotModule, SlashCommand } from "../../core/module";
import { runAsk } from "../tickets/support-flow";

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

export const supportModule: BotModule = {
  name: "support",
  commands: [askCommand],
};
