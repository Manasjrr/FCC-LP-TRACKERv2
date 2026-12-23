const { EmbedBuilder } = require("discord.js");
const { getGuildGames, isLongEnough, formatPlayer, formatGame, buildGameButtons } = require("./recordsUtils");

// ─── Podium de la semaine (au-dessus du récap du vendredi) ───────────────────

// MVP : en dessous, une seule bonne game suffirait
const MVP_MIN_GAMES = 3;
const DUO_MIN_GAMES = 2;

// Élément au plus grand score (le premier à égalité) ; null si la liste est vide
function maxBy(items, score) {
    return items.reduce((best, item) => (!best || score(item) > score(best) ? item : best), null);
}

function getMvp(games) {
    const players = new Map();
    for (const game of games) {
        if (!players.has(game.player_id)) players.set(game.player_id, { riot_id: game.riot_id, scores: [] });
        players.get(game.player_id).scores.push(game.score);
    }
    const candidates = [...players.values()]
        .filter((p) => p.scores.length >= MVP_MIN_GAMES)
        .map((p) => ({ riot_id: p.riot_id, games: p.scores.length, average: p.scores.reduce((a, b) => a + b, 0) / p.scores.length }));
    return maxBy(candidates, (p) => p.average);
}

// Meilleur duo : même équipe, au moins 2 games ensemble et plus de victoires que de défaites
function getBestDuo(games) {
    const teams = new Map();
    for (const game of games) {
        if (game.team_id == null) continue;
        const key = `${game.match_id}|${game.team_id}`;
        if (!teams.has(key)) teams.set(key, []);
        teams.get(key).push(game);
    }

    const duos = new Map();
    for (const team of teams.values()) {
        for (let i = 0; i < team.length; i++) {
            for (let j = i + 1; j < team.length; j++) {
                const [a, b] = [team[i], team[j]].sort((x, y) => x.player_id - y.player_id);
                const key = `${a.player_id}|${b.player_id}`;
                if (!duos.has(key)) duos.set(key, { players: [a.riot_id, b.riot_id], wins: 0, losses: 0 });
                duos.get(key)[a.win ? "wins" : "losses"]++;
            }
        }
    }
    const candidates = [...duos.values()].filter((d) => d.wins + d.losses >= DUO_MIN_GAMES && d.wins > d.losses);
    return maxBy(candidates, (d) => d.wins - d.losses);
}

// playerStats : stats déjà calculées par le récap (LP nets, nombre de games)
// → { embed, components (boutons vers les games) }
// null si un seul joueur a joué (le podium n'aurait que lui)
function buildWeeklyPodium(guildId, playerStats, weekStart, weekEnd, tr) {
    const allGames = getGuildGames(guildId, { from: weekStart.getTime(), to: weekEnd.getTime() });
    if (new Set(allGames.map((g) => g.player_id)).size < 2) return null;

    const games = allGames.filter(isLongEnough);
    const scored = games.filter((g) => g.score != null);
    const lines = [];
    const buttons = [];
    const addLine = (key, vars) => lines.push(`**${tr(`podium.${key}.label`)}**${tr("podium.colon")}${tr(`podium.${key}.text`, vars)}`);
    const addGame = (key, game, outcome = "") => {
        addLine(key, { player: formatPlayer(game.riot_id), game: formatGame(game), score: game.score, outcome });
        buttons.push({ label: tr(`podium.${key}.label`), game });
    };

    const mvp = getMvp(scored);
    if (mvp) addLine("mvp", { player: formatPlayer(mvp.riot_id), score: Math.round(mvp.average), count: mvp.games });

    // "perdue quand même" / "gagnée quand même" : seulement si le résultat surprend
    const best = maxBy(scored, (g) => g.score);
    if (best) addGame("bestGame", best, best.win ? "" : tr("podium.lostAnyway"));
    const worst = maxBy(scored, (g) => -g.score);
    if (worst && worst !== best) addGame("worstGame", worst, worst.win ? tr("podium.wonAnyway") : "");
    const deaths = maxBy(games, (g) => g.deaths);
    if (deaths) addGame("deaths", deaths);

    // "PLATINUM IV" → "Platinum IV"
    const rankName = (rank) => rank.replace(/^\w+/, (tier) => tier[0] + tier.slice(1).toLowerCase());
    const rankChange = (p) => (p.week_start_rank !== p.week_end_rank
        ? tr("podium.rankChange", { from: rankName(p.week_start_rank), to: rankName(p.week_end_rank) }) : "");
    const climb = maxBy(playerStats.filter((p) => p.total_lp_change > 0), (p) => p.total_lp_change);
    if (climb) addLine("climb", { player: formatPlayer(climb.riot_id), lp: climb.total_lp_change, rank: rankChange(climb) });
    const fall = maxBy(playerStats.filter((p) => p.total_lp_change < 0), (p) => -p.total_lp_change);
    if (fall) addLine("fall", { player: formatPlayer(fall.riot_id), lp: -fall.total_lp_change, rank: rankChange(fall) });

    const duo = getBestDuo(games);
    if (duo) addLine("duo", { a: formatPlayer(duo.players[0]), b: formatPlayer(duo.players[1]), wins: duo.wins, losses: duo.losses });

    const counts = new Map();
    for (const game of allGames) counts.set(game.riot_id, (counts.get(game.riot_id) ?? 0) + 1);
    const [player, count] = maxBy([...counts], ([, n]) => n);
    addLine("mostGames", { player: formatPlayer(player), count });

    const embed = new EmbedBuilder()
        .setTitle(tr("podium.title"))
        .setColor(0xc8aa6e)
        .setDescription(lines.join("\n"));
    return { embed, components: buildGameButtons(buttons) };
}

module.exports = { buildWeeklyPodium };
