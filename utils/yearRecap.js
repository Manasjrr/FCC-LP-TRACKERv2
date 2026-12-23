const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require("discord.js");
const { getYearStats } = require("./yearStats");
const { buildServerImage, buildPosterImage } = require("./yearImages");
const { findRecapChannel } = require("./recapChannel");
const { sendFileViaAxios } = require("./sendFile");
const { getTranslator, getTranslatorForLanguage } = require("./i18n");
const { getSoloQData } = require("../services/riotApiService");
const { getPatchVersion, sendMessageWithFiles } = require("../services/monitoringService");
const logger = require("./loggers");

// ─── Bilan de l'année ─────────────────────────────────────────────────────────
// Le 31 décembre à 18h (Paris) : image du serveur + un bouton par joueur, qui
// ouvre son affiche. Année envoyée notée dans year_recaps (un seul envoi par
// serveur), avec les rangs du moment : l'affiche ne bouge plus ensuite.

const COLOR = 0xf1c40f;
const MAX_PLAYERS = 25; // 5 lignes de 5 boutons au plus dans un message Discord

// Année dont le bilan doit partir maintenant, ou null.
// Jusqu'au 3 janvier : rattrapage si le bot était éteint le 31 au soir.
function getDueYear(now = new Date()) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Paris", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23",
    }).formatToParts(now).map((p) => [p.type, Number(p.value)]));
    if (parts.month === 12 && parts.day === 31 && parts.hour >= 18) return parts.year;
    if (parts.month === 1 && parts.day <= 3) return parts.year - 1;
    return null;
}

function getSentRecap(guildId, year) {
    const row = global.db.prepare(`SELECT sent_at, ranks FROM year_recaps WHERE guild_id = ? AND year = ?`).get(guildId, year);
    return row ? { until: row.sent_at, ranks: JSON.parse(row.ranks) } : {};
}

// Rangs du moment ; sans réponse de Riot, celui de la dernière game est utilisé
async function fetchRanks(guildId) {
    const players = global.db.prepare(`
        SELECT p.id, p.puuid FROM players p JOIN player_guilds pg ON pg.player_id = p.id
        WHERE pg.guild_id = ? AND pg.active = 1
    `).all(guildId);
    const ranks = {};
    for (const { id, puuid } of players) {
        try {
            const data = await getSoloQData(puuid);
            if (data) ranks[id] = { rank: `${data.tier} ${data.rank}`, lp: data.leaguePoints };
        } catch (error) {
            logger.warn("YEAR", "Rang indisponible, dernière game utilisée", { playerId: id, error: error.message });
        }
    }
    return ranks;
}

// → { embeds, components, files } ou null si aucune game cette année
async function buildYearMessage(guildId, guildName, year, tr, options) {
    const players = getYearStats(guildId, year, options).slice(0, MAX_PLAYERS);
    if (!players.length) return null;

    const buffer = await buildServerImage({ players, guildName, year, tr, patchVersion: getPatchVersion() });
    const buttons = players.map((p) => new ButtonBuilder()
        .setCustomId(`bilan|${year}|${p.id}|${tr.lang}`)
        .setLabel(p.name.slice(0, 80))
        .setStyle(ButtonStyle.Secondary));
    const components = [];
    for (let i = 0; i < buttons.length; i += 5) {
        components.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
    }

    const embed = new EmbedBuilder()
        .setTitle(tr("year.embedTitle", { year }))
        .setDescription(tr("year.embedDescription"))
        .setColor(COLOR)
        .setImage("attachment://bilan.png");
    return { embeds: [embed], components, files: [{ name: "bilan.png", buffer }] };
}

// ─── Envoi automatique ────────────────────────────────────────────────────────
let sending = false;

async function sendDueYearRecaps(client) {
    const year = getDueYear();
    if (!year || sending) return;
    sending = true;
    try {
        const guilds = global.db.prepare(`
            SELECT DISTINCT guild_id FROM player_guilds
            WHERE active = 1 AND guild_id NOT IN (SELECT guild_id FROM year_recaps WHERE year = ?)
        `).all(year);

        for (const { guild_id } of guilds) {
            try {
                await sendYearRecap(client, guild_id, year);
            } catch (error) {
                // Pas noté comme envoyé : nouvel essai à l'heure suivante ou au redémarrage
                logger.error("YEAR", `Erreur bilan ${year} pour ${guild_id}`, { error: error.message });
            }
        }
    } finally {
        sending = false;
    }
}

async function sendYearRecap(client, guildId, year) {
    const guild = client.guilds.cache.get(guildId);
    const channel = guild && findRecapChannel(guild);
    if (!channel) {
        logger.warn("YEAR", `Pas de canal disponible pour ${guildId}`);
        return;
    }

    const until = Date.now();
    const ranks = await fetchRanks(guildId);
    const message = await buildYearMessage(guildId, guild.name, year, getTranslator(guildId), { until, ranks });
    if (!message) return;

    await sendMessageWithFiles(channel.id, message, message.files);
    global.db.prepare(`INSERT OR REPLACE INTO year_recaps (guild_id, year, sent_at, ranks) VALUES (?, ?, ?, ?)`)
        .run(guildId, year, until, JSON.stringify(ranks));
    logger.success("YEAR", `Bilan ${year} envoyé sur ${guild.name} (#${channel.name})`);
}

// ─── Boutons : affiche d'un joueur, puis envoi à tout le monde ────────────────
// bilan|année|joueur|langue · bilan_share|année|joueur|langue
async function handleYearButton(interaction) {
    const [action, year, playerId, lang] = interaction.customId.split("|");
    const shared = action === "bilan_share";
    await interaction.deferReply(shared ? {} : { flags: MessageFlags.Ephemeral });

    const tr = getTranslatorForLanguage(lang); // langue du message d'origine
    const stats = getYearStats(interaction.guildId, Number(year), getSentRecap(interaction.guildId, Number(year)));
    const player = stats.find((p) => p.id === Number(playerId));
    if (!player) return interaction.editReply({ content: tr("year.notFound") });

    const image = await buildPosterImage({
        player, guildName: interaction.guild?.name ?? "", year, tr, patchVersion: getPatchVersion(),
    });
    const embed = new EmbedBuilder().setColor(COLOR).setImage("attachment://affiche.png");
    const components = shared ? [] : [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`bilan_share|${year}|${playerId}|${lang}`)
            .setLabel(tr("buttons.share"))
            .setStyle(ButtonStyle.Primary)
    )];
    await sendFileViaAxios(interaction, embed, image, "affiche.png", components);
}

module.exports = { getDueYear, buildYearMessage, sendDueYearRecaps, handleYearButton };
