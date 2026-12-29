const { getRankOrder } = require("../utils/rankUtils");
const { seasonAt } = require("../utils/seasons");
const { getMatch, getSoloQData, getTimeline } = require("./riotApiService");
const timelineCache = require("../cache/timelineCache");
const matchCache = require("../cache/matchCache");
const { extractMatchStats, extractEarlyDragons, extractLaneDiffs15 } = require("../utils/matchStatsUtils");
const logger = require("../utils/loggers");

const LIMIT_30J = 30 * 24 * 60 * 60 * 1000;
const LIMIT_7J  =  7 * 24 * 60 * 60 * 1000;
const REMAKE_MAX_DURATION = 5 * 60; // secondes
// L'API league-v4 peut être en retard sur match-v5 : le match est déjà visible
// mais les LP pas encore mis à jour (vu en prod : encore périmés ~2 min après
// la fin de la game) → on réessaie après chacun de ces délais
const LEAGUE_RETRY_DELAYS = [15_000, 30_000];
// Au-delà, les LP renvoyés par Riot sont considérés comme à jour
const LEAGUE_FRESH_AFTER = 10 * 60 * 1000;

const isRanked = (rank) => getRankOrder(rank).order > 0;

// ─── Helper high elo ─────────────────────────────────────────────────────────
function isHighElo(rank) {
    if (!rank) return false;
    const r = rank.toLowerCase();

    // ordre important — grandmaster AVANT master
    // Sinon "grandmaster".includes("master") === true → mauvaise détection
    return r.includes("grandmaster") || r.includes("challenger") || r.includes("master");
}

// ─── Calcul LP change ────────────────────────────────────────────────────────
// null si l'un des deux rangs est inconnu (placement)
function calculateLPChange(oldRank, oldLP, newRank, newLP) {
    if (!isRanked(oldRank) || !isRanked(newRank)) return null;

    // Avant : Math.min(LP, 100) coupait les 200+ LP de Master
    const safeOldLP = isHighElo(oldRank)
        ? Math.max(oldLP, 0)
        : Math.min(Math.max(oldLP, 0), 100);

    const safeNewLP = isHighElo(newRank)
        ? Math.max(newLP, 0)
        : Math.min(Math.max(newLP, 0), 100);

    // Même rang → différence simple
    if (oldRank === newRank) return safeNewLP - safeOldLP;

    // Une seule échelle (100 LP par division) : juste aussi quand une game fait
    // sauter plusieurs divisions
    return getRankOrder(newRank, safeNewLP).totalScore - getRankOrder(oldRank, safeOldLP).totalScore;
}

// ─── Estimation des LP d'une game dont les LP réels sont inconnus ────────────
function estimateLpChange(participant) {
    return typeof participant.challenges?.ratingChange === "number"
        ? Math.round(participant.challenges.ratingChange)
        : (participant.win ? 20 : -20);
}

// ─── Rang + LP après une variation (100 LP par division, Fer IV → Diamant I) ─
// Ex. PLATINUM III 9 LP − 21 → PLATINUM IV 88 LP. Master et plus : une seule
// échelle de LP. Retourne null si le résultat change de catégorie (passage
// Diamant I ↔ Master) : impossible à estimer, l'appelant garde l'ancien rang.
const TIERS = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND"];
const DIVISIONS = ["IV", "III", "II", "I"];

function applyLpChange(rank, lp, change) {
    if (!rank || rank === "UNRANKED") return null;
    if (isHighElo(rank)) {
        const newLP = lp + change;
        return newLP >= 0 ? { rank, lp: newLP } : null;
    }
    // Position sur l'échelle depuis Fer IV 0 LP (getRankOrder : Fer IV = 500)
    const score = getRankOrder(rank, lp).totalScore - 500 + change;
    if (score >= TIERS.length * 400) return null;
    const s = Math.max(0, score);
    return {
        rank: `${TIERS[Math.floor(s / 400)]} ${DIVISIONS[Math.floor((s % 400) / 100)]}`,
        lp: s % 100,
    };
}

// ─── LP estimés (sans les LP réels) ──────────────────────────────────────────
// Le rang suit l'estimation (division du dessous / du dessus si besoin) :
// avant, il restait figé et la game suivante encaissait l'écart
function estimateLP(oldRank, oldLP, participant) {
    if (!isRanked(oldRank)) return { currentLP: 0, currentRank: "UNRANKED", finalLpChange: null };
    const finalLpChange = estimateLpChange(participant);
    const next = applyLpChange(oldRank, oldLP, finalLpChange);
    return { currentLP: next?.lp ?? oldLP, currentRank: next?.rank ?? oldRank, finalLpChange };
}

// ─── LP réels pas encore à jour ? ────────────────────────────────────────────
// Une partie classée (hors remake) fait toujours bouger les LP, sauf une défaite
// à 0 LP (protection de division). 0 LP sur une victoire, ou sur une défaite avec
// des LP en poche → league-v4 renvoie encore les LP d'avant la game
// Rang absent : pas encore à jour non plus, si une seule game de placement suffit
function looksStale({ finalLpChange, currentRank }, participant, oldRank, oldLP, season) {
    if (!isRanked(currentRank)) return isRanked(oldRank) || season.placements === 1;
    if (finalLpChange !== 0) return false;
    return participant.win || oldLP > 0;
}

// Après une remise à zéro, Riot peut encore renvoyer le rang de la saison finie
function isPastSeasonEntry(player, data) {
    const past = global.db.prepare("SELECT rank, lp, games FROM season_ranks WHERE player_id = ? ORDER BY season DESC LIMIT 1").get(player.id);
    return !!past && past.rank === `${data.tier} ${data.rank}` && past.lp === data.leaguePoints
        && (past.games == null || past.games === data.wins + data.losses);
}

async function fetchRealLP(player, oldRank, oldLP) {
    let soloQData = await getSoloQData(player.puuid);
    if (soloQData && !isRanked(oldRank) && isPastSeasonEntry(player, soloQData)) soloQData = null;
    const currentLP   = soloQData?.leaguePoints ?? 0;
    const currentRank = soloQData ? `${soloQData.tier} ${soloQData.rank}` : "UNRANKED";
    return {
        currentLP, currentRank,
        finalLpChange: calculateLPChange(oldRank, oldLP, currentRank, currentLP),
        soloqGames: soloQData ? soloQData.wins + soloQData.losses : null,
    };
}

// ─── Rattrapage de plusieurs games d'un coup (bot coupé, clé API expirée…) ───
// Les LP réels ne sont connus qu'après la dernière game. Avant : chaque game en
// retard recevait une estimation (±20) sans changer de division, et la dernière
// encaissait tout l'écart avec les LP réels (ex. 3 défaites : −20, −20, −62 =
// −102, alors que le joueur avait perdu 62 LP au total).
// Maintenant : l'écart réel total est réparti sur toutes les games rattrapées,
// à partir des estimations ; les remakes restent à 0.
// Si la dernière game vient de finir, les LP de Riot peuvent ne pas encore la
// compter : nouvel essai, puis à défaut les estimations telles quelles (real = null),
// corrigées par les LP réels de la game suivante.
// Retourne { changes: Map(matchId → LP), real: { currentRank, currentLP } | null }
// ou null (traitement habituel)
async function planCatchUp(player, matchIds) {
    const oldRank = player.last_rank;
    const oldLP = player.last_lp || 0;
    if (matchIds.length < 2 || !oldRank || oldRank === "UNRANKED") return null;

    try {
        const isStored = global.db.prepare(`SELECT 1 FROM match_history WHERE match_id = ? AND player_id = ?`);
        const games = [];
        for (const matchId of matchIds) {
            if (isStored.get(matchId, player.id)) continue;
            let info = matchCache.getMatch(matchId);
            if (!info) {
                info = (await getMatch(matchId)).info;
                matchCache.setMatch(matchId, info);
            }
            if (info.queueId !== 420 || Date.now() - info.gameCreation > LIMIT_30J) continue;
            // Changement de saison entre deux games : aucun écart de LP à répartir
            if (seasonAt(info.gameCreation).id !== player.season) return null;
            const participant = info.participants.find((p) => p.puuid === player.puuid);
            if (!participant) continue;
            const isShortGame = info.gameDuration < REMAKE_MAX_DURATION;
            games.push({ matchId, estimate: isShortGame ? 0 : estimateLpChange(participant), counted: !isShortGame, endedAt: info.gameEndTimestamp ?? info.gameCreation + info.gameDuration * 1000 });
        }

        const counted = games.filter((g) => g.counted);
        if (games.length < 2 || !counted.length) return null;

        const estimatedTotal = counted.reduce((sum, g) => sum + g.estimate, 0);
        const last = counted.at(-1);
        // Total réel plus proche de celui sans la dernière game, finie à l'instant
        // (ou, plus sûr, le nombre de games compté par Riot quand le précédent est connu)
        const lastIsMissing = ({ finalLpChange: total, soloqGames }) =>
            Date.now() - last.endedAt < LEAGUE_FRESH_AFTER && (player.soloq_games != null && soloqGames != null
                ? soloqGames < player.soloq_games + counted.length
                : Math.abs(total - (estimatedTotal - last.estimate)) < Math.abs(total - estimatedTotal));

        let real = await fetchRealLP(player, oldRank, oldLP);
        for (const delay of LEAGUE_RETRY_DELAYS) {
            if (real.currentRank === "UNRANKED" || !lastIsMissing(real)) break;
            logger.warn("MATCH", `Rattrapage : LP pas encore à jour pour ${player.riot_id}, nouvel essai dans ${delay / 1000}s`);
            await new Promise((r) => setTimeout(r, delay));
            real = await fetchRealLP(player, oldRank, oldLP);
        }
        if (real.currentRank === "UNRANKED") return null;
        if (lastIsMissing(real)) {
            logger.warn("MATCH", `Rattrapage : LP toujours pas à jour pour ${player.riot_id} — LP estimés`);
            return { changes: new Map(games.map((g) => [g.matchId, g.estimate])), real: null };
        }

        const realTotal = real.finalLpChange;
        const gap = realTotal - estimatedTotal;
        // Gros gains de début de saison : l'écart va aux victoires seules (ou aux défaites)
        // si le partage entre toutes donnait une défaite positive ou une victoire négative
        const wrongSign = counted.some((g) => (g.estimate + gap / counted.length) * g.estimate < 0);
        const sameSide = counted.filter((g) => g.estimate * gap > 0);
        const shared = new Set(wrongSign && sameSide.length ? sameSide : counted);
        const base = Math.trunc(gap / shared.size);
        let rest = gap - base * shared.size;

        const changes = new Map();
        for (const game of games) {
            let change = game.estimate;
            if (shared.has(game)) {
                change += base;
                if (rest !== 0) {
                    change += Math.sign(rest);
                    rest -= Math.sign(rest);
                }
            }
            changes.set(game.matchId, change);
        }

        logger.info("MATCH", `Rattrapage de ${games.length} games pour ${player.riot_id} : LP réels répartis`, {
            realTotal, changes: [...changes.values()],
        });
        return { changes, real };
    } catch (error) {
        logger.warn("MATCH", `Rattrapage : répartition des LP impossible pour ${player.riot_id}, estimation habituelle`, {
            error: error.message,
            status: error.response?.status ?? null,
        });
        return null;
    }
}

// ─── Timeline en arrière-plan ────────────────────────────────────────────────
async function fetchAndCacheTimeline(matchId, matchInfo) {
    let timeline = timelineCache.getTimeline(matchId);
    if (!timeline) {
        try {
            timeline = timelineCache.setTimeline(matchId, await getTimeline(matchId));
            logger.info("MATCH", `Timeline cachée pour ${matchId}`);
        } catch (error) {
            logger.warn("MATCH", `Échec récupération timeline pour ${matchId} (sera retentée au prochain cycle)`, {
                status: error.response?.status,
                error: error.message,
            });
            return false;
        }
    }
    storeTimelineStats(matchId, timeline, matchInfo);
    return true;
}

// ─── Stats issues de la timeline → match_history ─────────────────────────────
// matchInfo (match.info) sert aux écarts à 15 min face à l'adversaire direct
function storeTimelineStats(matchId, timeline, matchInfo = matchCache.getMatch(matchId)) {
    try {
        const earlyDragons = extractEarlyDragons(timeline);
        global.db.prepare(`
            UPDATE match_history
            SET early_dragons = CASE team_id WHEN 100 THEN ? WHEN 200 THEN ? END
            WHERE match_id = ? AND team_id IS NOT NULL
        `).run(earlyDragons[100], earlyDragons[200], matchId);

        // Écarts à 15:00 face à l'adversaire direct, pour chaque joueur suivi de la game
        if (!matchInfo) return;

        const updateLane = global.db.prepare(`
            UPDATE match_history SET gold_diff_15 = @gold_diff_15, xp_diff_15 = @xp_diff_15, cs_diff_15 = @cs_diff_15
            WHERE id = @id
        `);
        for (const row of getMatchRows(matchId)) {
            const diffs = extractLaneDiffs15(timeline, matchInfo, row.puuid);
            if (diffs) updateLane.run({ id: row.id, ...diffs });
        }
    } catch (error) {
        logger.warn("MATCH", `Échec stats timeline pour ${matchId}`, { error: error.message });
    }
}

// Lignes match_history d'un match (une par joueur suivi présent dans la game)
function getMatchRows(matchId) {
    return global.db.prepare(`
        SELECT mh.id, p.puuid FROM match_history mh
        JOIN players p ON p.id = mh.player_id
        WHERE mh.match_id = ?
    `).all(matchId);
}

// ─── Stats détaillées d'un match déjà en BDD (rattrapage) ───────────────────
// Remplit les colonnes de stats (rôle, CS, dégâts...) sans toucher aux LP / rangs
function storeMatchStats(matchId, matchInfo) {
    let updated = 0;
    for (const row of getMatchRows(matchId)) {
        const participant = matchInfo.participants.find((p) => p.puuid === row.puuid);
        if (!participant) continue;

        const stats = extractMatchStats(matchInfo, participant);
        const columns = Object.keys(stats);
        global.db.prepare(`
            UPDATE match_history SET ${columns.map((c) => `${c} = @${c}`).join(", ")}
            WHERE id = @id
        `).run({ ...stats, id: row.id });
        updated++;
    }
    return updated;
}

// ─── Réessai des timelines manquantes (monitoring) ───────────────────────────
// Games récentes (< 7 jours) dont la timeline n'a jamais pu être traitée
// (appel échoué, timeline pas encore disponible...). Limité à quelques matchs
// par cycle : un réessai ne fait que remplacer un appel qui a échoué.
const MAX_TIMELINE_RETRIES = 3;
const timelineRetries = new Map(); // matchId → nombre de réessais

async function retryMissingTimelines(limit = 2) {
    const matchIds = global.db.prepare(`
        SELECT DISTINCT match_id FROM match_history
        WHERE team_id IS NOT NULL
          AND early_dragons IS NULL
          AND is_remake = 0
          AND game_creation > ?
          AND created_at < datetime('now', '-5 minutes')
        ORDER BY game_creation DESC
    `).all(Date.now() - LIMIT_7J)
        .map((r) => r.match_id)
        .filter((id) => (timelineRetries.get(id) ?? 0) < MAX_TIMELINE_RETRIES)
        .slice(0, limit);

    for (const matchId of matchIds) {
        const attempt = (timelineRetries.get(matchId) ?? 0) + 1;
        timelineRetries.set(matchId, attempt);
        logger.info("MATCH", `Nouvel essai (${attempt}/${MAX_TIMELINE_RETRIES}) de récupération de la timeline pour ${matchId}`);

        // Match nécessaire pour les écarts à 15 min (en cache sauf après un redémarrage)
        let matchInfo = matchCache.getMatch(matchId);
        if (!matchInfo) {
            try {
                matchInfo = (await getMatch(matchId)).info;
                matchCache.setMatch(matchId, matchInfo);
            } catch (error) {
                logger.warn("MATCH", `Échec récupération match ${matchId} pour le réessai`, { error: error.message });
                continue;
            }
        }
        await fetchAndCacheTimeline(matchId, matchInfo);
    }
}

// ─── Synchronisation du Riot ID ──────────────────────────────────────────────
// Le match contient le Riot ID actuel du joueur (riotIdGameName / riotIdTagline) :
// si le joueur a changé de pseudo, on met à jour la BDD sans appel API.
// Retourne { oldRiotId, newRiotId } si c'est un vrai changement de pseudo,
// null sinon (identique, ou simple correction de majuscules / espaces)
function syncRiotId(player, participant) {
    const { riotIdGameName, riotIdTagline } = participant;
    if (!riotIdGameName || !riotIdTagline) return null;

    const oldRiotId = player.riot_id;
    const newRiotId = `${riotIdGameName}#${riotIdTagline}`;
    if (newRiotId === oldRiotId) return null;

    try {
        global.db.prepare(`UPDATE players SET riot_id = ? WHERE id = ?`).run(newRiotId, player.id);
        logger.info("MATCH", `Riot ID mis à jour : ${oldRiotId} → ${newRiotId}`, { playerId: player.id });
        player.riot_id = newRiotId;

        const normalize = (id) => id.toLowerCase().replace(/\s/g, "");
        return normalize(oldRiotId) === normalize(newRiotId) ? null : { oldRiotId, newRiotId };
    } catch (error) {
        logger.warn("MATCH", `Échec mise à jour Riot ID pour ${player.riot_id}`, {
            newRiotId,
            error: error.message,
        });
        return null;
    }
}

// ─── Traitement d'un match ────────────────────────────────────────────────────
// plan : résultat de planCatchUp (rattrapage de plusieurs games), facultatif
async function processNewMatch(player, matchId, isLatest = false, plan = null) {

    // ── Doublon BDD ──────────────────────────────────────────────────────────
    const existing = global.db
        .prepare(`SELECT id FROM match_history WHERE match_id = ? AND player_id = ?`)
        .get(matchId, player.id);

    if (existing) {
        logger.info("MATCH", `Match ${matchId} déjà en BDD pour ${player.riot_id}`);
        return;
    }

    // ── Récupération du match ─────────────────────────────────────────────────
    // Si un autre joueur suivi était dans la même game, le match est déjà en cache
    const cachedInfo = matchCache.getMatch(matchId);
    const match = cachedInfo ? { info: cachedInfo } : await getMatch(matchId);

    // ── Filtre SoloQ ──────────────────────────────────────────────────────────
    if (match.info.queueId !== 420) {
        logger.info("MATCH", `Match ${matchId} ignoré (pas soloQ)`);
        global.db.prepare(`UPDATE players SET last_match_id = ? WHERE id = ?`)
                 .run(matchId, player.id);
        return;
    }

    if (!cachedInfo) matchCache.setMatch(matchId, match.info);

    // ── Filtre âge ────────────────────────────────────────────────────────────
    const gameAge = Date.now() - match.info.gameCreation;
    if (gameAge > LIMIT_30J) {
        logger.info("MATCH", `Match ${matchId} ignoré (> 30 jours)`);
        global.db.prepare(`UPDATE players SET last_match_id = ? WHERE id = ?`)
                 .run(matchId, player.id);
        return;
    }

    // ── Participant ───────────────────────────────────────────────────────────
    const participant = match.info.participants.find((p) => p.puuid === player.puuid);
    if (!participant) {
        logger.error("MATCH", `Participant introuvable dans ${matchId}`, { player: player.riot_id });

        // ✅ FIX : mettre à jour last_match_id même si participant introuvable
        // Avant : on retournait sans update → le même match était re-fetché
        // à chaque cycle de monitoring → spam API + boucle infinie
        global.db.prepare(`UPDATE players SET last_match_id = ? WHERE id = ?`)
                 .run(matchId, player.id);
        return;
    }

    // ── Changement de Riot ID (données déjà présentes dans le match) ─────────
    const riotIdChange = syncRiotId(player, participant);

    // Rang connu d'une autre saison que celle de la game : départ non classé.
    // Game d'une saison déjà finie (trouvée en retard) : enregistrée sans rang ni LP
    const season    = seasonAt(match.info.gameCreation);
    const isPast    = season.id < player.season;
    const newSeason = season.id > player.season;
    const oldLP   = isPast || newSeason ? 0 : player.last_lp || 0;
    const oldRank = isPast || newSeason ? "UNRANKED" : player.last_rank || "UNRANKED";
    const isShortGame = match.info.gameDuration < REMAKE_MAX_DURATION;
    let currentLP, currentRank, finalLpChange;
    let soloqGames = null;

    if (isPast) {
        [currentLP, currentRank, finalLpChange] = [0, "UNRANKED", null];
    // ── Rattrapage planifié : part de l'écart réel (voir planCatchUp) ──────────
    } else if (plan?.changes.has(matchId)) {
        finalLpChange = plan.changes.get(matchId);
        if (isLatest && plan.real) {
            ({ currentLP, currentRank, soloqGames } = plan.real);
        } else {
            const next  = applyLpChange(oldRank, oldLP, finalLpChange);
            currentRank = next?.rank ?? oldRank;
            currentLP   = next?.lp ?? oldLP;
        }
    // ── LP réels (dernier match uniquement) ───────────────────────────────────
    } else if (isLatest) {
        let real = await fetchRealLP(player, oldRank, oldLP);

        if (!isShortGame) {
            for (const delay of LEAGUE_RETRY_DELAYS) {
                if (!looksStale(real, participant, oldRank, oldLP, season)) break;
                logger.warn("MATCH", `LP pas encore à jour pour ${player.riot_id}, nouvel essai dans ${delay / 1000}s`, {
                    matchId, oldRank, oldLP, win: participant.win,
                });
                await new Promise((r) => setTimeout(r, delay));
                real = await fetchRealLP(player, oldRank, oldLP);
            }

            if (looksStale(real, participant, oldRank, oldLP, season)) {
                // Toujours périmé : estimation, corrigée par les LP réels du prochain match
                logger.warn("MATCH", `LP toujours pas à jour pour ${player.riot_id} — LP estimés`, { matchId });
                real = { ...estimateLP(oldRank, oldLP, participant), soloqGames: null };
            }
        } else if (!isRanked(real.currentRank)) {
            real = { currentLP: oldLP, currentRank: oldRank, finalLpChange: isRanked(oldRank) ? 0 : null, soloqGames: null };
        }
        ({ currentLP, currentRank, finalLpChange, soloqGames } = real);

        logger.info("MATCH", `LP réels pour ${player.riot_id}`, {
            oldRank, oldLP, currentRank, currentLP, finalLpChange,
        });
    } else if (isShortGame) {
        // ── Remake probable (match en retard) ─────────────────────────────────
        // Les LP réels ne sont pas connus ici : une partie < 5 min est un remake,
        // on n'applique donc pas d'estimation ±20 LP
        currentLP     = oldLP;
        currentRank   = oldRank;
        finalLpChange = 0;
    } else {
        // ── LP estimés (match en retard, sans plan de rattrapage) ──────────────
        ({ currentLP, currentRank, finalLpChange } = estimateLP(oldRank, oldLP, participant));
    }

    // ── Détection remake (partie < 5 min et aucune variation de LP) ──────────
    const isRemake = isShortGame && !finalLpChange;
    if (isRemake) finalLpChange = 0;

    if (isRemake) {
        logger.info("MATCH", `Match ${matchId} détecté comme remake pour ${player.riot_id}`, {
            duration: match.info.gameDuration,
        });
    }

    // ── Insertion BDD ─────────────────────────────────────────────────────────
    const row = {
        player_id:      player.id,
        match_id:       matchId,
        champion_id:    participant.championId,
        champion_name:  participant.championName,
        kills:          participant.kills,
        deaths:         participant.deaths,
        assists:        participant.assists,
        win:            participant.win ? 1 : 0,
        lp_change:      finalLpChange,
        rank_before:    oldRank,
        rank_after:     currentRank,
        lp_before:      oldLP,
        lp_after:       currentLP,
        match_duration: match.info.gameDuration,
        game_creation:  match.info.gameCreation,
        is_remake:      isRemake ? 1 : 0,
        ...extractMatchStats(match.info, participant),
    };
    const columns = Object.keys(row);

    global.db.prepare(`
        INSERT INTO match_history (${columns.join(", ")})
        VALUES (${columns.map((c) => `@${c}`).join(", ")})
    `).run(row);

    logger.info("MATCH", `Match ${matchId} stocké pour ${player.riot_id}`);

    // ── Mise à jour joueur ────────────────────────────────────────────────────
    if (isPast) {
        global.db.prepare(`UPDATE players SET last_match_id = ? WHERE id = ?`).run(matchId, player.id);
    } else {
        global.db.prepare(`
            UPDATE players SET last_match_id = ?, last_lp = ?, last_rank = ?, last_update = ?,
                season = ?, soloq_games = ?
            WHERE id = ?
        `).run(matchId, currentLP, currentRank, Date.now(), season.id, soloqGames ?? (newSeason ? null : player.soloq_games), player.id);
    }

    logger.success("MATCH", `Traitement complet pour ${player.riot_id}`, {
        match: matchId, rank: currentRank, lp: currentLP, lpChange: finalLpChange,
    });

    return {
        participant,
        match,
        currentRank,
        currentLP,
        finalLpChange,
        oldRank,
        oldLP,
        isRemake,
        riotIdChange,
        gameAge,
        isRecent: gameAge <= LIMIT_7J,
    };
}

module.exports = {
    processNewMatch,
    planCatchUp,
    applyLpChange,
    fetchAndCacheTimeline,
    storeTimelineStats,
    storeMatchStats,
    retryMissingTimelines,
    syncRiotId,
};
