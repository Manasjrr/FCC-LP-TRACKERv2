const { getSoloQData } = require("./riotApiService");
const { sendMessageWithFiles } = require("./monitoringService");
const { SEASONS } = require("../utils/seasons");
const { getRankOrder } = require("../utils/rankUtils");
const { getYearStats } = require("../utils/yearStats");
const { buildSeasonImage } = require("../utils/seasonImage");
const { findRecapChannel } = require("../utils/recapChannel");
const { getTranslator } = require("../utils/i18n");
const logger = require("../utils/loggers");

// ─── Changement de saison ─────────────────────────────────────────────────────
// 1. Autour de la fin : rang de chaque joueur relevé régulièrement dans season_ranks
//    (Riot ne donne plus les anciens rangs ensuite)
// 2. Quand les dernières games sont finies : tout le monde repasse non classé
// 3. À 18h (Paris) : classement final posté sur chaque serveur
const HOUR = 3600 * 1000;
const ARCHIVE_BEFORE = 36 * HOUR;
const RESET_AFTER = 3 * HOUR; // games lancées juste avant la fin comprises
const RECAP_AFTER = 17 * HOUR;
const RECAP_UNTIL = 72 * HOUR; // rattrapage si le bot était éteint

const isRanked = (rank) => getRankOrder(rank).order > 0;

async function archiveRanks(old, next) {
    const players = global.db.prepare(`
        SELECT DISTINCT p.id, p.puuid, p.riot_id FROM players p JOIN player_guilds pg ON pg.player_id = p.id WHERE pg.active = 1
    `).all();
    const known = global.db.prepare("SELECT games FROM season_ranks WHERE player_id = ? AND season = ?");
    const played = global.db.prepare(`
        SELECT COUNT(*) AS n FROM match_history WHERE player_id = ? AND is_remake = 0 AND game_creation >= ? AND game_creation < ?
    `);
    let saved = 0;
    for (const { id, puuid, riot_id } of players) {
        try {
            const data = await getSoloQData(puuid);
            if (!data) continue;
            const games = data.wins + data.losses;
            // Moins de games qu'avant : Riot a déjà remis le compteur à zéro
            const least = known.get(id, old.id)?.games ?? (Date.now() >= next.start ? played.get(id, old.start, next.start).n : 0);
            if (games < least) continue;
            global.db.prepare("INSERT OR REPLACE INTO season_ranks (player_id, season, rank, lp, games) VALUES (?, ?, ?, ?, ?)")
                .run(id, old.id, `${data.tier} ${data.rank}`, data.leaguePoints, games);
            saved++;
        } catch (error) {
            logger.warn("SEASON", `Rang de fin de saison indisponible pour ${riot_id}, nouvel essai plus tard`, {
                error: error.message, status: error.response?.status ?? null,
            });
        }
    }
    logger.info("SEASON", `Rangs de la saison ${old.id} relevés : ${saved}/${players.length}`);
}

// Sans relevé de Riot (clé expirée…), le dernier rang connu du bot est gardé
function resetRanks(old, next) {
    const late = global.db.prepare("SELECT * FROM players WHERE season < ?").all(next.id);
    if (!late.length) return;
    global.db.transaction(() => {
        for (const player of late) {
            const active = global.db.prepare("SELECT 1 FROM player_guilds WHERE player_id = ? AND active = 1").get(player.id);
            if (active && player.season === old.id && isRanked(player.last_rank)) {
                global.db.prepare("INSERT OR IGNORE INTO season_ranks (player_id, season, rank, lp) VALUES (?, ?, ?, ?)")
                    .run(player.id, old.id, player.last_rank, player.last_lp ?? 0);
            }
        }
        global.db.prepare("UPDATE players SET last_rank = 'UNRANKED', last_lp = 0, soloq_games = NULL, season = ? WHERE season < ?")
            .run(next.id, next.id);
    })();
    logger.success("SEASON", `Saison ${next.id} : ${late.length} joueur(s) remis à zéro`);
}

// → { content, files } ou null si personne n'était classé
async function buildSeasonMessage(guildId, guildName, old, next, tr) {
    const ranks = Object.fromEntries(global.db.prepare("SELECT player_id, rank, lp FROM season_ranks WHERE season = ?")
        .all(old.id).map(({ player_id, rank, lp }) => [player_id, { rank, lp }]));
    const players = getYearStats(guildId, old.id, { end: next.start - 1, ranks }).filter((p) => p.current);
    if (!players.length) return null;
    const buffer = await buildSeasonImage({ players, guildName, season: old.id, tr });
    return {
        content: `## ${tr("season.messageTitle", { season: old.id })}\n${tr("season.messageText", { next: next.id })}`,
        components: [],
        files: [{ name: "saison.png", buffer }],
    };
}

async function sendSeasonRecaps(client, old, next) {
    const guilds = global.db.prepare(`
        SELECT DISTINCT guild_id FROM player_guilds
        WHERE active = 1 AND guild_id NOT IN (SELECT guild_id FROM season_recaps WHERE season = ?)
    `).all(old.id);
    for (const { guild_id: guildId } of guilds) {
        try {
            const guild = client.guilds.cache.get(guildId);
            const channel = guild && findRecapChannel(guild);
            const message = channel && await buildSeasonMessage(guildId, guild.name, old, next, getTranslator(guildId));
            if (!message) continue;
            await sendMessageWithFiles(channel.id, message, message.files);
            global.db.prepare("INSERT INTO season_recaps (guild_id, season, sent_at) VALUES (?, ?, ?)").run(guildId, old.id, Date.now());
            logger.success("SEASON", `Classement final ${old.id} envoyé sur ${guild.name} (#${channel.name})`);
        } catch (error) {
            // Pas noté comme envoyé : nouvel essai au passage suivant
            logger.error("SEASON", `Erreur classement final pour ${guildId}`, { error: error.message });
        }
    }
}

let running = false;

async function runSeasonTasks(client) {
    if (running) return;
    running = true;
    try {
        for (const [i, next] of SEASONS.entries()) {
            const old = SEASONS[i - 1];
            const since = Date.now() - next.start;
            if (!old || since < -ARCHIVE_BEFORE) continue;
            if (since < RESET_AFTER) await archiveRanks(old, next);
            else resetRanks(old, next);
            if (since >= RECAP_AFTER && since < RECAP_UNTIL) await sendSeasonRecaps(client, old, next);
        }
    } catch (error) {
        logger.error("SEASON", "Erreur changement de saison", { error: error.message, stack: error.stack });
    } finally {
        running = false;
    }
}

module.exports = { runSeasonTasks, buildSeasonMessage };
