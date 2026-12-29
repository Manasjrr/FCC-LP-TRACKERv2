const { getGuildGames, isLongEnough, getRuns } = require("./recordsUtils");
const { getChampionName, getChampionKey } = require("./championUtils");
const { getRankOrder } = require("./rankUtils");
const { estimateSeasonStart } = require("./lpEstimate");
const { getSeason } = require("./seasons");

// ─── Stats du bilan de l'année ────────────────────────────────────────────────
// Tout vient de match_history (SoloQ), joueurs suivis en ce moment sur le serveur.

const DAY_MS = 24 * 3600 * 1000;
// 1er janvier à minuit, heure de Paris (UTC+1 en hiver)
const yearStart = (year) => Date.UTC(year, 0, 1) - 3600 * 1000;

const HOUR_FORMAT = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" });
const DATE_FORMAT = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" });

const isRanked = (rank) => getRankOrder(rank).order > 0;

function maxBy(items, score) {
    return items.reduce((best, item) => (!best || score(item) > score(best) ? item : best), null);
}

function countBy(items, key) {
    const counts = new Map();
    for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
    return counts;
}

// Noms du champion : affiché ("Vel'Koz") et technique ("Velkoz", pour les images)
function championOf(game) {
    const key = getChampionKey(game.champion_name);
    const name = getChampionName(game.champion_id);
    return { key, name: name.startsWith("Champion#") ? key : name };
}

// Photo de profil et temps passé mort (dans le détail de chaque game)
function getStoredDetails(playerId, from, to) {
    const range = [playerId, from, to];
    const dead = global.db.prepare(`
        SELECT SUM(json_extract(participant_json, '$.totalTimeSpentDead')) AS total FROM match_history
        WHERE player_id = ? AND is_remake = 0 AND game_creation BETWEEN ? AND ?
    `).get(...range).total ?? 0;
    const icon = global.db.prepare(`
        SELECT json_extract(participant_json, '$.profileIcon') AS icon FROM match_history
        WHERE player_id = ? AND participant_json IS NOT NULL AND game_creation BETWEEN ? AND ?
        ORDER BY game_creation DESC LIMIT 1
    `).get(...range)?.icon ?? null;
    return { dead, icon };
}

// games : games d'un joueur, dans l'ordre · rank : { rank, lp } au moment de l'envoi (facultatif)
function buildPlayerStats(games, { season, from, to, rank }) {
    const { player_id: id, riot_id } = games[0];
    const sum = (key) => games.reduce((total, g) => total + (g[key] ?? 0), 0);
    const wins = games.filter((g) => g.win).length;

    const champions = new Map();
    for (const game of games) {
        const { key, name } = championOf(game);
        if (!champions.has(key)) champions.set(key, { key, name, games: 0, wins: 0 });
        const champion = champions.get(key);
        champion.games++;
        if (game.win) champion.wins++;
    }

    // Rang : départ, pic, actuel
    // (games de cette saison seulement : début janvier, la précédente n'est pas finie)
    const seasonGames = games.filter((g) => g.game_creation >= (getSeason(season)?.start ?? from));
    const last = seasonGames.filter((g) => isRanked(g.rank_after)).at(-1);
    const current = rank ?? (last ? { rank: last.rank_after, lp: last.lp_after ?? 0 } : null);
    const peakGame = maxBy(seasonGames.filter((g) => isRanked(g.rank_after)), (g) => getRankOrder(g.rank_after, g.lp_after ?? 0).totalScore);
    const first = seasonGames.find((g) => isRanked(g.rank_before));
    // Rang de départ : celui de la fin de la saison d'avant. Pas classé alors : le premier
    // de l'année, estimé si le bot ne suivait pas encore le joueur
    const lastSeason = global.db.prepare("SELECT rank, lp FROM season_ranks WHERE player_id = ? AND season = ?").get(id, season - 1);
    const estimated = lastSeason ? null : estimateSeasonStart(games);
    const start = lastSeason ?? estimated ?? (first ? { rank: first.rank_before, lp: first.lp_before ?? 0 } : null);
    // LP de l'année : écart entre les deux rangs (une division = 100 LP), et non la
    // somme des games, qui ignore les LP perdus par inactivité
    const lpScore = (r) => getRankOrder(r.rank, r.lp).totalScore;
    const lpDiff = start && current ? lpScore(current) - lpScore(start) : null;

    // Plus longue pause entre deux games
    let pause = { days: 0, gamesAfter: 0 };
    for (let i = 1; i < games.length; i++) {
        const days = Math.floor((games[i].game_creation - games[i - 1].game_creation) / DAY_MS);
        if (days > pause.days) pause = { days, gamesAfter: games.length - i };
    }

    const hours = countBy(games, (g) => Number(HOUR_FORMAT.format(g.game_creation)));
    const [hour, hourGames] = maxBy([...hours], ([, n]) => n);
    const [day, dayGames] = maxBy([...countBy(games, (g) => DATE_FORMAT.format(g.game_creation))], ([, n]) => n);
    const runs = getRuns(games);
    const longest = (win) => Math.max(0, ...runs.filter((r) => r.win === win).map((r) => r.games.length));

    return {
        id,
        riot_id,
        name: riot_id.split("#")[0],
        ...getStoredDetails(id, from, to),
        games: games.length,
        wins,
        losses: games.length - wins,
        seconds: sum("match_duration"),
        kills: sum("kills"),
        deaths: sum("deaths"),
        assists: sum("assists"),
        champions: [...champions.values()].sort((a, b) => b.games - a.games || b.wins - a.wins),
        lostCarry: maxBy(games.filter((g) => !g.win && isLongEnough(g)), (g) => g.kills),
        firstGame: games[0].game_creation,
        lpSince: first?.game_creation ?? null, // LP inconnus avant le suivi du joueur
        current,
        start,
        lpDiff,
        lpEstimated: !!estimated,
        lpSeason: lastSeason ? season - 1 : null,
        peak: peakGame ? { rank: peakGame.rank_after, lp: peakGame.lp_after ?? 0, date: peakGame.game_creation } : null,
        pause,
        hour,
        hourGames,
        nightGames: [0, 1, 2, 3, 4, 5].reduce((n, h) => n + (hours.get(h) ?? 0), 0),
        day,
        dayGames,
        winStreak: longest(1),
        lossStreak: longest(0),
    };
}

// → [stats] triées par nombre de games
// until : fin de la période (envoi du bilan) · end : fin de la saison, si elle déborde sur janvier · ranks : { [playerId]: { rank, lp } }
function getYearStats(guildId, year, { until, end, ranks = {} } = {}) {
    const from = yearStart(year);
    const to = end ?? Math.min(yearStart(year + 1) - 1, until ?? Infinity);

    const byPlayer = new Map();
    for (const game of getGuildGames(guildId, { from, to })) {
        if (!byPlayer.has(game.player_id)) byPlayer.set(game.player_id, []);
        byPlayer.get(game.player_id).push(game);
    }
    return [...byPlayer.values()]
        .map((games) => buildPlayerStats(games, { season: year, from, to, rank: ranks[games[0].player_id] }))
        .sort((a, b) => b.games - a.games);
}

// ─── Un titre par joueur ──────────────────────────────────────────────────────
// Dans l'ordre : chaque titre va au joueur sans titre qui le mérite le plus
// (score null = pas concerné). vars = variables du texte (locales : year.titles).
const worstChampion = (p) => maxBy(p.champions.filter((c) => c.games >= 15 && c.wins / c.games <= 0.4), (c) => -c.wins / c.games);

const TITLES = [
    { key: "nolife", score: (p) => (p.games >= 30 ? p.games : null), vars: (p) => ({ games: p.games, hours: Math.floor(p.seconds / 3600) }) },
    { key: "cursed", score: (p) => (p.lostCarry?.kills >= 20 ? p.lostCarry.kills : null), vars: (p) => ({ kills: p.lostCarry.kills, champion: championOf(p.lostCarry).name }) },
    { key: "stubborn", score: (p) => { const c = worstChampion(p); return c ? 1 - c.wins / c.games : null; }, vars: (p) => { const c = worstChampion(p); return { games: c.games, wins: c.wins, champion: c.name }; } },
    { key: "ghost", score: (p) => (p.pause.days >= 45 && p.pause.gamesAfter >= 5 ? p.pause.days : null), vars: (p) => ({ days: p.pause.days, games: p.pause.gamesAfter }) },
    { key: "obsessed", score: (p) => (p.champions[0].games >= 20 && p.champions[0].games / p.games >= 0.4 ? p.champions[0].games : null), vars: (p) => ({ games: p.champions[0].games, champion: p.champions[0].name, total: p.games }) },
    { key: "clock", score: (p) => (p.games >= 20 && p.hourGames / p.games >= 0.3 ? p.hourGames / p.games : null), vars: (p) => ({ count: p.hourGames, games: p.games, from: p.hour, to: (p.hour + 1) % 24 }) },
    { key: "versatile", score: (p) => (p.champions.length >= 12 ? p.champions.length / p.games : null), vars: (p) => ({ champions: p.champions.length, games: p.games }) },
    { key: "balanced", score: (p) => (p.games >= 20 && Math.abs(p.wins - p.losses) <= 1 ? p.games : null), vars: (p) => ({ wins: p.wins, losses: p.losses }) },
    { key: "onfire", score: (p) => (p.winStreak >= 6 ? p.winStreak : null), vars: (p) => ({ count: p.winStreak }) },
    { key: "tilted", score: (p) => (p.lossStreak >= 5 ? p.lossStreak : null), vars: (p) => ({ count: p.lossStreak }) },
    { key: "nightowl", score: (p) => (p.nightGames >= 5 && p.nightGames / p.games >= 0.15 ? p.nightGames / p.games : null), vars: (p) => ({ count: p.nightGames }) },
    { key: "kamikaze", score: (p) => (p.games >= 10 && p.deaths / p.games >= 7 ? p.deaths / p.games : null), vars: (p) => ({ deaths: p.deaths, games: p.games }) },
    { key: "generous", score: (p) => (p.games >= 10 && p.assists / p.games >= 9 ? p.assists / p.games : null), vars: (p) => ({ assists: p.assists, games: p.games }) },
    { key: "marathon", score: (p) => (p.dayGames >= 5 ? p.dayGames : null), vars: (p) => ({ count: p.dayGames, day: new Date(`${p.day}T12:00:00Z`) }) },
];
const FALLBACK = { key: "loyal", vars: (p) => ({ games: p.champions[0].games, champion: p.champions[0].name }) };

// → [{ player, key, vars }] dans l'ordre des joueurs
function assignTitles(players) {
    const titles = new Map();
    for (const title of TITLES) {
        const winner = maxBy(players.filter((p) => !titles.has(p.id) && title.score(p) != null), title.score);
        if (winner) titles.set(winner.id, title);
    }
    return players.map((player) => {
        const title = titles.get(player.id) ?? FALLBACK;
        return { player, key: title.key, vars: title.vars(player) };
    });
}

module.exports = { getYearStats, assignTitles };
