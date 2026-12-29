// ─── Saisons classées ─────────────────────────────────────────────────────────
// Une ligne par remise à zéro des rangs. Nouvelle saison : ajouter sa ligne avant
// qu'elle commence, le reste suit (services/seasonService.js).
//   id         : année de la saison (clé de season_ranks)
//   start      : fin de la saison d'avant ; une game créée après compte pour celle-ci
//   placements : games de placement
//   tierOnly   : promotions annoncées par palier (Fer → Bronze), pas par division
const SEASONS = [
    { id: 2026, start: Date.UTC(2026, 0, 8, 11), placements: 5, tierOnly: false },
    // Fin de la saison 2026 : 6 janvier 23h59, heure du serveur EUW (0h59 à Paris).
    // Ranked Rush : tout le monde repart Fer IV après une game
    { id: 2027, start: Date.UTC(2027, 0, 7), placements: 1, tierOnly: true },
];

// Saison d'une date (avant la première connue : la première)
function seasonAt(time) {
    return SEASONS.findLast((s) => time >= s.start) ?? SEASONS[0];
}

const getSeason = (id) => SEASONS.find((s) => s.id === id) ?? null;

module.exports = { SEASONS, seasonAt, getSeason };
