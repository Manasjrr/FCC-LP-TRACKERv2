const { EmbedBuilder } = require('discord.js');
const { getRankEmoji, getRankOrder } = require('./rankUtils');
const logger = require('./loggers');
const { computePlayerRating } = require('./ratingUtils');
const { getTranslator } = require('./i18n');
const { buildWeeklyPodium } = require('./weeklyPodium');

// ─── Note de la semaine d'un joueur ───────────────────────────────────────────
// Note en fin de semaine + évolution depuis le début de la semaine
function getPlayerWeeklyRating(player, weekStart, weekEnd) {
    const end = computePlayerRating(player.id, { before: weekEnd.getTime() + 1 });
    const start = computePlayerRating(player.id, { before: weekStart.getTime() });

    return {
        rating: end.empty ? null : end,
        ratingDiff: end.empty || start.empty ? null : end.score - start.score,
    };
}

// ─── Stats hebdomadaires d'un joueur ─────────────────────────────────────────
function getPlayerWeeklyStats(player, weekStart, weekEnd) {
    const startMs = weekStart.getTime();
    const endMs = weekEnd.getTime();

    return global.db.prepare(`
        SELECT 
            COUNT(mh.id)                                          AS total_games,
            SUM(CASE WHEN mh.win = 1 THEN 1 ELSE 0 END)          AS wins,
            SUM(CASE WHEN mh.win = 0 THEN 1 ELSE 0 END)          AS losses,
            AVG(CAST(mh.kills   AS REAL))                         AS avg_kills,
            AVG(CAST(mh.deaths  AS REAL))                         AS avg_deaths,
            AVG(CAST(mh.assists AS REAL))                         AS avg_assists,
            SUM(mh.lp_change)                                     AS total_lp_change,
            (SELECT rank_before FROM match_history
             WHERE player_id = ? AND is_remake = 0 AND game_creation BETWEEN ? AND ?
             ORDER BY game_creation ASC  LIMIT 1)                 AS week_start_rank,
            (SELECT lp_before   FROM match_history
             WHERE player_id = ? AND is_remake = 0 AND game_creation BETWEEN ? AND ?
             ORDER BY game_creation ASC  LIMIT 1)                 AS week_start_lp,
            (SELECT rank_after  FROM match_history
             WHERE player_id = ? AND is_remake = 0 AND game_creation BETWEEN ? AND ?
             ORDER BY game_creation DESC LIMIT 1)                 AS week_end_rank,
            (SELECT lp_after    FROM match_history
             WHERE player_id = ? AND is_remake = 0 AND game_creation BETWEEN ? AND ?
             ORDER BY game_creation DESC LIMIT 1)                 AS week_end_lp
        FROM match_history mh
        WHERE mh.player_id = ?
          AND mh.is_remake = 0
          AND mh.game_creation BETWEEN ? AND ?
    `).get(
        player.id, startMs, endMs,   // week_start_rank
        player.id, startMs, endMs,   // week_start_lp
        player.id, startMs, endMs,   // week_end_rank
        player.id, startMs, endMs,   // week_end_lp
        player.id, startMs, endMs    // WHERE principal
    );
}

// ─── Champion le plus joué ────────────────────────────────────────────────────
function getPlayerTopChampion(player, weekStart, weekEnd) {
    const startMs = weekStart.getTime();
    const endMs = weekEnd.getTime();

    const row = global.db.prepare(`
        SELECT
            champion_name,
            COUNT(*)                                         AS games_count,
            SUM(CASE WHEN win = 1 THEN 1 ELSE 0 END)        AS wins_count
        FROM match_history
        WHERE player_id = ?
          AND is_remake = 0
          AND game_creation BETWEEN ? AND ?
        GROUP BY champion_name
        ORDER BY games_count DESC
        LIMIT 1
    `).get(player.id, startMs, endMs);

    if (!row) return { champion_name: '—', games_count: 0, wins_count: 0, winrate: 0 };

    return {
        champion_name: row.champion_name,
        games_count: row.games_count,
        wins_count: row.wins_count,
        winrate: row.games_count > 0
            ? ((row.wins_count / row.games_count) * 100).toFixed(1)
            : 0,
    };
}

// ─── Calcul LP nets ───────────────────────────────────────────────────────────
function calculateNetLP(startRank, startLP, endRank, endLP) {
    if (!startRank || !endRank || startLP === null || startLP === undefined
        || endLP === null || endLP === undefined) return null;

    const startData = getRankOrder(startRank, startLP);
    const endData = getRankOrder(endRank, endLP);
    return endData.totalScore - startData.totalScore;
}

// ─── Génération récap d'un serveur ────────────────────────────────────────────
async function generateRecapForGuild(guildId, weekStart, weekEnd) {
    const players = global.db.prepare(`
        SELECT DISTINCT p.*, pg.user_id AS guild_user_id FROM players p
        JOIN player_guilds pg ON pg.player_id = p.id
        WHERE pg.guild_id = ? AND pg.active = 1
    `).all(guildId);

    if (!players?.length) {
        logger.info('RECAP', `Pas de joueurs sur le serveur ${guildId}`);
        return null;
    }

    const playerStats = [];

    for (const player of players) {
        try {
            const weekStats = getPlayerWeeklyStats(player, weekStart, weekEnd);

            if (!weekStats || weekStats.total_games < 1) continue;

            // calcul de LP net impossible / faux (delta artificiel énorme)
            const isUnranked = (rank) =>
                !rank || rank === 'UNRANKED' || rank === 'Non classé';

            if (isUnranked(weekStats.week_start_rank)) {
                logger.info('RECAP', `${player.riot_id} ignoré (était non classé en début de semaine)`, {
                    week_start_rank: weekStats.week_start_rank,
                });
                continue;
            }

            const topChampion = getPlayerTopChampion(player, weekStart, weekEnd);
            const weeklyRating = getPlayerWeeklyRating(player, weekStart, weekEnd);
            const netLP = calculateNetLP(
                weekStats.week_start_rank, weekStats.week_start_lp,
                weekStats.week_end_rank, weekStats.week_end_lp
            );

            playerStats.push({
                riot_id: player.riot_id,
                user_id: player.guild_user_id,
                total_games: weekStats.total_games,
                wins: weekStats.wins,
                losses: weekStats.losses,
                total_lp_change: netLP ?? weekStats.total_lp_change ?? 0,
                avg_kills: weekStats.avg_kills || 0,
                avg_deaths: weekStats.avg_deaths || 0,
                avg_assists: weekStats.avg_assists || 0,
                winrate: ((weekStats.wins / weekStats.total_games) * 100).toFixed(1),
                most_played_champion: topChampion.champion_name,
                champion_games: topChampion.games_count,
                champion_winrate: topChampion.winrate,
                week_start_rank: weekStats.week_start_rank,
                week_start_lp: weekStats.week_start_lp,
                week_end_rank: weekStats.week_end_rank,
                week_end_lp: weekStats.week_end_lp,
                current_rank: player.last_rank,
                ...weeklyRating,
            });
        } catch (error) {
            logger.error('RECAP', `Erreur stats pour ${player.riot_id}`, { error: error.message });
        }
    }

    playerStats.sort((a, b) => b.total_lp_change - a.total_lp_change);

    if (!playerStats.length) {
        logger.info('RECAP', `Pas de données suffisantes pour le serveur ${guildId}`);
        return null;
    }

    return playerStats;
}

// ─── Construction de l'embed ──────────────────────────────────────────────────
// tr = traducteur i18n (langue du serveur)
function createWeeklyRecapEmbed(playerStats, weekStart, weekEnd, tr) {
    const startStr = weekStart.toLocaleDateString(tr.locale, { day: '2-digit', month: '2-digit' });
    const endStr = weekEnd.toLocaleDateString(tr.locale, { day: '2-digit', month: '2-digit' });

    let description = `${tr('recap.week', { start: startStr, end: endStr })}\n\n`;
    description += `${tr('recap.players')}\n\n`;

    playerStats.forEach((player, index) => {
        let medal;

        // Les médailles ne sont attribuées que si le joueur a gagné des LP
        if (player.total_lp_change > 0 && index === 0) medal = '🥇';
        else if (player.total_lp_change > 0 && index === 1) medal = '🥈';
        else if (player.total_lp_change > 0 && index === 2) medal = '🥉';
        else if (player.total_lp_change >= 150) medal = '💎';
        else if (player.total_lp_change >= 75) medal = '🔥';
        else if (player.total_lp_change > 0) medal = '✨';
        else if (player.total_lp_change > -50) medal = '👎';
        else if (player.total_lp_change > -75) medal = '💀';
        else if (player.total_lp_change > -125) medal = '<:ishowspeedftn:1530652099732574218>';
        else medal = '<:etoilesHLE:1431326676629061854>';

        const lpSign = player.total_lp_change >= 0 ? '+' : '';
        const lpEmoji = player.total_lp_change >= 0 ? '📈' : '📉';

        let rankDisplay;
        if (player.week_start_rank && player.week_end_rank
            && player.week_start_lp !== null && player.week_start_lp !== undefined
            && player.week_end_lp !== null && player.week_end_lp !== undefined) {
            if (player.week_start_rank === player.week_end_rank) {
                rankDisplay = `${getRankEmoji(player.week_end_rank)} ${player.week_end_rank} (${player.week_start_lp} LP → ${player.week_end_lp} LP)`;
            } else {
                rankDisplay = `${getRankEmoji(player.week_start_rank)} ${player.week_start_rank} ${player.week_start_lp} LP → ${getRankEmoji(player.week_end_rank)} ${player.week_end_rank} ${player.week_end_lp} LP`;
            }
        } else {
            rankDisplay = `${getRankEmoji(player.current_rank)} ${player.current_rank}`;
        }

        description += `${medal} **${player.riot_id}**\n`;
        description += `├─ ${tr('recap.games', { count: player.total_games, wins: player.wins, losses: player.losses, winrate: player.winrate })}\n`;
        description += `├─ ${lpEmoji} **${lpSign}${player.total_lp_change} LP** • ${rankDisplay}\n`;
        if (player.rating) {
            const diffText = player.ratingDiff == null
                ? ''
                : player.ratingDiff > 0 ? tr('recap.ratingUp', { diff: player.ratingDiff })
                : player.ratingDiff < 0 ? tr('recap.ratingDown', { diff: player.ratingDiff })
                : tr('recap.ratingStable');
            description += `├─ ${tr('recap.rating', { score: player.rating.score, grade: player.rating.tier.grade, diff: diffText })}\n`;
        }
        description += `├─ ${tr('recap.favoriteChampion', {
            champion: player.most_played_champion,
            games: player.champion_games,
            winrate: player.champion_winrate,
        })}\n`;
        description += `└─ ${tr('recap.avgKda', {
            kda: `${Number(player.avg_kills).toFixed(1)}/${Number(player.avg_deaths).toFixed(1)}/${Number(player.avg_assists).toFixed(1)}`,
        })}\n\n`;
    });

    const totalGames = playerStats.reduce((s, p) => s + p.total_games, 0);
    const totalWins = playerStats.reduce((s, p) => s + p.wins, 0);
    const totalLP = playerStats.reduce((s, p) => s + p.total_lp_change, 0);
    const groupWR = totalGames > 0 ? ((totalWins / totalGames) * 100).toFixed(1) : '0.0';

    const globalStatsBlock =
        `${tr('recap.globalStats')}\n` +
        `${tr('recap.totalGames', { games: totalGames, winrate: groupWR })}\n` +
        tr('recap.groupLp', { lp: `${totalLP >= 0 ? '+' : ''}${totalLP}` });
    const tooManyText = `\n${tr('recap.tooManyPlayers')}\n\n`;
    const MAX_BODY_LENGTH = 4096 - globalStatsBlock.length - tooManyText.length;
    if (description.length > MAX_BODY_LENGTH) {
        description = description.substring(0, MAX_BODY_LENGTH) + tooManyText;
    }

    description += globalStatsBlock;

    return new EmbedBuilder()
        .setTitle(tr('recap.title'))
        .setDescription(description)
        .setColor(totalLP >= 0 ? 0x00ff88 : 0xff4444)
        .setFooter({ text: tr('recap.footer', { date: new Date().toLocaleDateString(tr.locale) }) });
}

// ─── Envoi dans tous les serveurs ─────────────────────────────────────────────
async function sendWeeklyRecap(client) {
    logger.info('RECAP', 'Génération du récap hebdomadaire...');

    const now = new Date();

    const weekEnd = new Date(now);
    weekEnd.setHours(23, 59, 59, 999);

    const weekStart = new Date(weekEnd);
    weekStart.setDate(weekEnd.getDate() - 6);
    weekStart.setHours(0, 0, 0, 0);

    logger.info('RECAP', `Période analysée : ${weekStart.toLocaleDateString('fr-FR')} → ${weekEnd.toLocaleDateString('fr-FR')}`);

    const guilds = global.db.prepare(`
        SELECT DISTINCT guild_id FROM player_guilds WHERE active = 1
    `).all();

    if (!guilds?.length) {
        logger.warn('RECAP', 'Aucun serveur trouvé');
        return;
    }

    logger.info('RECAP', `Traitement de ${guilds.length} serveur(s)`);

    for (const { guild_id } of guilds) {
        try {
            const playerStats = await generateRecapForGuild(guild_id, weekStart, weekEnd);
            if (!playerStats) {
                logger.info('RECAP', `Pas de récap pour ${guild_id}`);
                continue;
            }

            const tr = getTranslator(guild_id);
            const embeds = [createWeeklyRecapEmbed(playerStats, weekStart, weekEnd, tr)];
            let components = [];

            // Podium au-dessus du récap ; une erreur ici ne doit pas bloquer le récap
            try {
                const podium = buildWeeklyPodium(guild_id, playerStats, weekStart, weekEnd, tr);
                if (podium) {
                    embeds.unshift(podium.embed);
                    components = podium.components;
                }
            } catch (error) {
                logger.error('RECAP', `Erreur podium pour ${guild_id}`, { error: error.message });
            }

            const discordGuild = client.guilds.cache.get(guild_id);

            if (!discordGuild) {
                logger.warn('RECAP', `Serveur Discord introuvable : ${guild_id}`);
                continue;
            }

            const channelUsage = global.db.prepare(`
                SELECT channel_id, COUNT(*) AS usage_count
                FROM player_guilds
                WHERE guild_id = ? AND active = 1 AND channel_id IS NOT NULL
                GROUP BY channel_id
                ORDER BY usage_count DESC
            `).all(guild_id);

            let targetChannel = null;

            for (const { channel_id } of channelUsage) {
                const ch = discordGuild.channels.cache.get(channel_id);
                if (ch?.permissionsFor(discordGuild.members.me)?.has(['SendMessages', 'EmbedLinks'])) {
                    targetChannel = ch;
                    break;
                }
            }

            // Fallback si aucun canal de monitoring trouvé
            if (!targetChannel) {
                const fallbackNames = ['lol', 'league', 'league-of-legends', 'gaming', 'general', 'général', 'main'];
                targetChannel = discordGuild.channels.cache.find(ch =>
                    ch.type === 0
                    && fallbackNames.includes(ch.name.toLowerCase())
                    && ch.permissionsFor(discordGuild.members.me)?.has(['SendMessages', 'EmbedLinks'])
                ) ?? discordGuild.channels.cache.find(ch =>
                    ch.type === 0
                    && ch.permissionsFor(discordGuild.members.me)?.has(['SendMessages', 'EmbedLinks'])
                ) ?? null;
            }

            if (targetChannel) {
                await targetChannel.send({ embeds, components });
                logger.success('RECAP', `Récap envoyé sur ${discordGuild.name} (#${targetChannel.name})`);
            } else {
                logger.warn('RECAP', `Pas de canal disponible sur ${discordGuild.name}`);
            }

        } catch (error) {
            logger.error('RECAP', `Erreur récap pour ${guild_id}`, { error: error.message });
        }
    }
}

module.exports = { sendWeeklyRecap };
