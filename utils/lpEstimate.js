const { getRankOrder } = require("./rankUtils");
const { applyLpChange } = require("../services/matchService");
const { getSeason } = require("./seasons");

// ─── LP des games d'avant le suivi (saison 2026) ──────────────────────────────
// Riot ne garde pas les LP passés : le rang d'après les placements est retrouvé à
// rebours, depuis le premier rang connu. Une victoire rapporte 20 + d et une défaite
// coûte 20 - d ; d vaut 10 en début de saison (+30 / -10) puis retombe vers 0.
// Réglages tirés des games suivies : erreur moyenne d'environ 65 LP par joueur.
const { start: SEASON_START, placements: PLACEMENTS } = getSeason(2026); // aucun LP en placement
const SEASON_END = getSeason(2027).start;
const HIGH = 10;
const LOW = -0.8;
const FADE = 28; // games
const TYPICAL_PIVOT = 30; // game de la saison où d commence à baisser
const BONUS = 0.6; // victoires doublées, défaites sans perte…
const READABLE = 5; // premières games suivies où d est lu

const isRanked = (rank) => getRankOrder(rank).order > 0;

// LP inventés par le bot (rattrapage à ±20) ou perte arrêtée à 0 LP : d illisible
function findUnreadable(known) {
    const minute = (game) => String(game.created_at).slice(0, 16);
    const batches = new Map();
    for (const game of known) batches.set(minute(game), (batches.get(minute(game)) ?? 0) + 1);
    return (game) => (!game.win && game.lp_after === 0) || (Math.abs(game.lp_change) === 20 && batches.get(minute(game)) > 1);
}

function estimateGain(old, known) {
    const unreadable = findUnreadable(known);
    const seen = [];
    known.forEach((game, i) => {
        const d = game.lp_change - (game.win ? 20 : -20);
        if (seen.length < READABLE && Math.abs(d) <= 11 && !unreadable(game)) seen.push({ d, index: old.length + i + 1 });
    });
    let pivot = TYPICAL_PIVOT;
    if (seen.length) {
        const mean = (key) => seen.reduce((sum, s) => sum + s[key], 0) / seen.length;
        const d = mean("d");
        const fit = mean("index") - FADE * Math.log((HIGH - LOW) / Math.max(d - LOW, 1.8));
        pivot = d >= 2 ? fit : Math.min(TYPICAL_PIVOT, fit);
    }
    return Math.round(old.reduce((sum, game, i) => {
        if (i < PLACEMENTS) return sum;
        const d = Math.min(HIGH, LOW + (HIGH - LOW) * Math.exp(-(i + 1 - pivot) / FADE));
        return sum + (game.win ? 20 : -20) + d + BONUS;
    }, 0));
}

// games : celles du joueur dans l'ordre, sans remake
// → rang après les placements { rank, lp }, ou null s'il n'y a rien à estimer
function estimateSeasonStart(games) {
    const season = games.filter((g) => g.game_creation >= SEASON_START && g.game_creation < SEASON_END);
    const old = season.filter((g) => g.lp_change == null);
    const known = season.filter((g) => g.lp_change != null && isRanked(g.rank_before));
    if (old.length <= PLACEMENTS || !known.length) return null;
    return applyLpChange(known[0].rank_before, known[0].lp_before ?? 0, -estimateGain(old, known));
}

module.exports = { estimateSeasonStart };
