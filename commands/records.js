const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");
const { buildRecordsMessage, buildRecordsCards } = require("../utils/recordsUtils");
const { buildRecordsImage } = require("../utils/recordsImage");
const { sendFileViaAxios } = require("../utils/sendFile");
const { getPatchVersion } = require("../services/monitoringService");
const { DEFAULT_LANGUAGE, t, getTranslator } = require("../utils/i18n");
const logger = require("../utils/loggers");

const IMAGE_NAME = "records.png";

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

        // Image ; si elle échoue, la version texte part à la place
        try {
            const image = await buildRecordsImage(buildRecordsCards(interaction.guildId, tr), getPatchVersion());
            const embed = EmbedBuilder.from(message.embeds[0]).setDescription(null).setImage(`attachment://${IMAGE_NAME}`);
            await sendFileViaAxios(interaction, embed, image, IMAGE_NAME, message.components);
        } catch (error) {
            logger.warn("COMMAND", "Image des records impossible, version texte envoyée", { error: error.message });
            await interaction.editReply(message);
        }
    },
};
