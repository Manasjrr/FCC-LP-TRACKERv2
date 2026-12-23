const fs = require("fs");
const path = require("path");
const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require("discord.js");
const { testRiotApiKey, setRiotApiKey } = require("../services/riotApiService");
const { DEFAULT_LANGUAGE, t, getTranslator } = require("../utils/i18n");
const logger = require("../utils/loggers");

// /cle : remplace la clé API Riot à chaud (sans redémarrer le bot).
// La clé de développement Riot expire toutes les 24 h : on la colle ici depuis
// Discord (même depuis un téléphone). Elle est testée auprès de Riot avant d'être
// utilisée, puis enregistrée dans .env pour survivre aux redémarrages.
// La clé n'apparaît jamais en entier dans les logs (4 derniers caractères seulement).

const ENV_PATH = path.join(__dirname, "../.env");
const KEY_FORMAT = /^RGAPI-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEV_KEY_LIFETIME = 24 * 60 * 60 * 1000;

// Remplace la ligne RIOT_API_KEY de .env (fichier temporaire puis renommage :
// jamais de .env à moitié écrit, même si le bot s'arrête au mauvais moment)
function saveKeyToEnv(key) {
    const content = fs.readFileSync(ENV_PATH, "utf8");
    const line = `RIOT_API_KEY=${key}`;
    const updated = /^RIOT_API_KEY=.*$/m.test(content)
        ? content.replace(/^RIOT_API_KEY=.*$/m, () => line)
        : `${content.replace(/\n?$/, "\n")}${line}\n`;
    const tmp = `${ENV_PATH}.tmp`;
    fs.writeFileSync(tmp, updated, { mode: fs.statSync(ENV_PATH).mode });
    fs.renameSync(tmp, ENV_PATH);
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName("cle")
        .setDescription(t(DEFAULT_LANGUAGE, "commands.cle.description"))
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption((option) =>
            option
                .setName("cle")
                .setDescription(t(DEFAULT_LANGUAGE, "commands.cle.options.cle.description"))
                .setRequired(true)
        ),

    async execute(interaction) {
        const tr = getTranslator(interaction.guildId);

        // ── Restriction stricte à l'owner du bot ──────────────────────────────
        if (interaction.user.id !== process.env.OWNER_ID) {
            logger.warn("COMMAND", `Tentative /cle refusée`, {
                user: interaction.user.tag,
                userId: interaction.user.id,
            });
            return interaction.reply({ content: tr("cle.ownerOnly"), flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const key = interaction.options.getString("cle").trim();
        if (!KEY_FORMAT.test(key)) {
            return interaction.editReply({ content: tr("cle.badFormat") });
        }

        const test = await testRiotApiKey(key);
        if (!test.ok) {
            const refused = test.status === 401 || test.status === 403;
            logger.warn("API", `/cle : nouvelle clé ${refused ? "refusée par Riot" : "non testable"} (…${key.slice(-4)})`, {
                status: test.status,
                error: test.message,
            });
            return interaction.editReply({
                content: tr(refused ? "cle.rejected" : "cle.testFailed", { status: test.status ?? test.message }),
            });
        }

        setRiotApiKey(key);

        try {
            saveKeyToEnv(key);
        } catch (error) {
            logger.error("API", `/cle : clé active mais non enregistrée dans .env`, { error: error.message });
            return interaction.editReply({ content: tr("cle.notSaved", { message: error.message }) });
        }

        logger.success("API", `Clé Riot remplacée via /cle (…${key.slice(-4)})`, { user: interaction.user.tag });

        const expires = Math.floor((Date.now() + DEV_KEY_LIFETIME) / 1000);
        return interaction.editReply({
            content: tr("cle.success", { expires: `<t:${expires}:f>`, relative: `<t:${expires}:R>` }),
        });
    },
};
