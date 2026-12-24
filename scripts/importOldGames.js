// ─── Import des games SoloQ d'avant le suivi ─────────────────────────────────
// node scripts/importOldGames.js <dossier> [--db chemin.db] [--year 2026] [--dry-run]
//
// Riot garde les games plus longtemps que le bot ne suit les joueurs : ajoute celles
// de l'année jouées avant la première game enregistrée de chaque joueur actif.
// Riot ne donne ni LP ni rang pour une ancienne game : lp_change reste NULL et le
// rang "UNRANKED". Rien n'est annoncé sur Discord.
//
// 1. télécharge dans <dossier> ce qui n'y est pas encore (relançable, rythme lent)
// 2. ajoute tout d'un coup dans la base, ou rien en cas d'erreur
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const FOLDER = args[0];
const YEAR = Number(option("year", new Date().getFullYear()));
const DELAY_MS = 1450; // ~80 requêtes / 2 min : laisse de la place au bot (même clé)
const REMAKE_MAX_DURATION = 5 * 60;
if (!FOLDER || FOLDER.startsWith("--")) {
    console.error("Usage : node scripts/importOldGames.js <dossier> [--db chemin.db] [--year 2026] [--dry-run]");
    process.exit(1);
}

const db = new Database(option("db", path.join(__dirname, "..", "players.db")), { fileMustExist: true });
db.pragma("busy_timeout = 10000"); // le bot peut écrire en même temps
global.db = db;

const { storeTimelineStats } = require("../services/matchService");
const { extractMatchStats } = require("../utils/matchStatsUtils");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const file = (name) => path.join(FOLDER, `${name}.json`);
const read = (name) => JSON.parse(fs.readFileSync(file(name), "utf8"));
function save(name, data) {
    fs.writeFileSync(`${file(name)}.tmp`, JSON.stringify(data));
    fs.renameSync(`${file(name)}.tmp`, file(name));
}

async function riot(url, params) {
    for (let attempt = 1; ; attempt++) {
        await sleep(DELAY_MS);
        try {
            const res = await axios.get(`https://europe.api.riotgames.com/lol/match/v5/matches/${url}`, {
                params, headers: { "X-Riot-Token": process.env.RIOT_API_KEY }, timeout: 15000,
            });
            return res.data;
        } catch (error) {
            const status = error.response?.status;
            if (status === 401 || status === 403 || attempt >= 4) throw new Error(`${url} : ${status ?? error.message}`);
            await sleep(status === 429 ? (Number(error.response.headers["retry-after"]) || 60) * 1000 : 5000);
        }
    }
}

// → { [playerId]: [matchId] }
async function listGames() {
    const players = db.prepare(`
        SELECT p.id, p.puuid, (SELECT MIN(game_creation) FROM match_history WHERE player_id = p.id) AS first
        FROM players p WHERE EXISTS (SELECT 1 FROM player_guilds WHERE player_id = p.id AND active = 1)
    `).all().filter((p) => p.first);
    const startTime = (Date.UTC(YEAR, 0, 1) - 3600 * 1000) / 1000; // minuit à Paris
    const list = {};
    for (const { id, puuid, first } of players) {
        list[id] = [];
        const endTime = Math.floor(first / 1000) - 1;
        if (endTime <= startTime) continue;
        for (let start = 0; ; start += 100) {
            const page = await riot(`by-puuid/${puuid}/ids`, { queue: 420, startTime, endTime, start, count: 100 });
            list[id].push(...page);
            if (page.length < 100) break;
        }
    }
    return list;
}

function buildRow(playerId, matchId, info, participant) {
    return {
        player_id: playerId,
        match_id: matchId,
        champion_id: participant.championId,
        champion_name: participant.championName,
        kills: participant.kills,
        deaths: participant.deaths,
        assists: participant.assists,
        win: participant.win ? 1 : 0,
        lp_change: null,
        rank_before: "UNRANKED",
        rank_after: "UNRANKED",
        lp_before: null,
        lp_after: null,
        match_duration: info.gameDuration,
        game_creation: info.gameCreation,
        is_remake: info.gameDuration < REMAKE_MAX_DURATION ? 1 : 0,
        ...extractMatchStats(info, participant),
    };
}

(async () => {
    fs.mkdirSync(FOLDER, { recursive: true });
    if (!fs.existsSync(file("liste"))) save("liste", await listGames());
    const list = read("liste");
    const matchIds = [...new Set(Object.values(list).flat())];

    for (const [i, id] of matchIds.entries()) {
        if (!fs.existsSync(file(id))) save(id, await riot(id));
        // Écarts à 15 min et premiers dragons, utilisés par la note
        if (read(id).info.gameDuration >= REMAKE_MAX_DURATION && !fs.existsSync(file(`${id}.t`))) save(`${id}.t`, await riot(`${id}/timeline`));
        if ((i + 1) % 100 === 0) console.log(`${i + 1}/${matchIds.length} games téléchargées`);
    }

    const count = { added: 0, remakes: 0, already: 0 };
    const importAll = db.transaction(() => {
        const exists = db.prepare(`SELECT 1 FROM match_history WHERE player_id = ? AND match_id = ?`);
        const puuidOf = db.prepare(`SELECT puuid FROM players WHERE id = ?`).pluck();
        const touched = new Set();
        for (const [playerId, ids] of Object.entries(list)) {
            const puuid = puuidOf.get(playerId);
            for (const id of ids) {
                if (exists.get(playerId, id)) { count.already++; continue; }
                const { info } = read(id);
                const participant = info.participants.find((p) => p.puuid === puuid);
                if (!participant || info.queueId !== 420) throw new Error(`${id} : joueur ${playerId} introuvable ou pas en SoloQ`);
                const row = buildRow(Number(playerId), id, info, participant);
                const columns = Object.keys(row);
                db.prepare(`INSERT INTO match_history (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})`).run(row);
                touched.add(id);
                count.added++;
                count.remakes += row.is_remake;
            }
        }
        for (const id of touched) {
            if (fs.existsSync(file(`${id}.t`))) storeTimelineStats(id, read(`${id}.t`), read(id).info);
        }
        if (args.includes("--dry-run")) throw new Error("essai : rien n'est gardé");
    });
    try {
        importAll.immediate();
    } finally {
        console.log(`${count.added} game(s) ajoutée(s), dont ${count.remakes} remake(s) ; ${count.already} déjà en base`);
    }
    process.exit(0);
})().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exit(1);
});
