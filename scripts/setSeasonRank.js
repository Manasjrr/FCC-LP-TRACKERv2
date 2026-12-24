// ─── Rang final d'une saison passée ──────────────────────────────────────────
// node scripts/setSeasonRank.js [--db chemin.db] <saison> "Pseudo#TAG" "GOLD IV" 72 ["Pseudo#TAG" "RANG" LP …]
// node scripts/setSeasonRank.js [--db chemin.db]        → affiche ce qui est enregistré
//
// Sert de départ au bilan de l'année d'après. Riot ne donne pas les anciens rangs :
// ils se lisent sur le profil OP.GG du joueur (rang final, pas le meilleur).
const path = require("path");
const Database = require("better-sqlite3");
const { getRankOrder } = require("../utils/rankUtils");
const { initDB } = require("../database/initDB");

const args = process.argv.slice(2);
const at = args.indexOf("--db");
const file = at >= 0 ? args.splice(at, 2)[1] : path.join(__dirname, "..", "players.db");
const db = new Database(file, { fileMustExist: true });
db.pragma("busy_timeout = 10000");
initDB(db);

const [season, ...values] = args;
db.transaction(() => {
    for (let i = 0; i < values.length; i += 3) {
        const [riotId, rank, lp] = [values[i], values[i + 1]?.toUpperCase(), Number(values[i + 2])];
        const player = db.prepare("SELECT id FROM players WHERE riot_id = ? COLLATE NOCASE").get(riotId);
        const known = /^\d{4}$/.test(season) && /^[A-Z]+ (I|II|III|IV)$/.test(rank) && getRankOrder(rank).order > 0;
        if (!player || !known || !Number.isInteger(lp)) throw new Error(`Refusé : ${season} ${riotId} ${rank} ${values[i + 2]}`);
        db.prepare("INSERT OR REPLACE INTO season_ranks (player_id, season, rank, lp) VALUES (?, ?, ?, ?)").run(player.id, season, rank, lp);
    }
})();
console.table(db.prepare("SELECT s.season, p.riot_id, s.rank, s.lp FROM season_ranks s JOIN players p ON p.id = s.player_id ORDER BY s.season, p.riot_id").all());
