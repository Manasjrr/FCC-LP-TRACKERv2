const { SlashCommandBuilder } = require("discord.js");
const { buildRecordsMessage } = require("../utils/recordsUtils");
const { DEFAULT_LANGUAGE, t, getTranslator } = require("../utils/i18n");
const logger = require("../utils/loggers");

module.exports = {
    data: new SlashCommandBuilder()
        .setName("records")
        .setDescription(t(DEFAULT_LANGUAGE, "commands.records.description")),

    async execute(interaction) {
        await interaction.deferReply();

        const tr = getTranslator(interaction.guildId);
        logger.info("COMMAND", `/records exécuté par ${interaction.user.tag}`, { guild: interaction.guildId });

        const message = buildRecordsMessage(interaction.guildId, tr);
        if (!message) return interaction.editReply(tr("records.empty"));
        await interaction.editReply(message);
    },
};
