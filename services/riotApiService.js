const https = require("https");
const axios = require("axios");
const logger = require("../utils/loggers");
const { recordApiCall } = require("../utils/apiUsage");

// Modifiable à chaud par /cle (setRiotApiKey), sans redémarrer le bot
let riotApiKey = process.env.RIOT_API_KEY;

// Connexions réutilisées (keep-alive) : sans ça, chaque appel refait une
// connexion TLS complète (coûteux en CPU et en latence)
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10 });

// ─── Helper retry + rate limit ────────────────────────────────────────────────
async function riotGet(url, retries = 2) {
    for (let i = 0; i <= retries; i++) {
        recordApiCall(url);
        try {
            return await axios.get(url, {
                headers: { "X-Riot-Token": riotApiKey },
                timeout: 10_000,
                httpsAgent,
            });
        } catch (err) {
            const status = err.response?.status;

            if (status === 429 && i < retries) {
                const retryAfter = (err.response.headers["retry-after"] ?? 5) * 1000;
                logger.warn("API", `Rate limit 429 — retry dans ${retryAfter}ms (tentative ${i + 1}/${retries})`, { url });
                await new Promise((r) => setTimeout(r, retryAfter));
                continue;
            }

            // ✅ FIX : ne pas retry sur les erreurs 4xx (sauf 429)
            // Avant : une 404 ou 403 était retentée 2 fois inutilement
            // → gaspillage de quota API + délai inutile
            if (status >= 400 && status < 500) {
                throw err;
            }

            // Retry sur erreurs réseau / 5xx
            if (i < retries) {
                const delay = 1000 * (i + 1);
                logger.warn("API", `Erreur ${status ?? 'réseau'} — retry dans ${delay}ms (tentative ${i + 1}/${retries})`, { url });
                await new Promise((r) => setTimeout(r, delay));
                continue;
            }

            throw err;
        }
    }
}

// ─── Compte ───────────────────────────────────────────────────────────────────
async function getAccountByRiotId(gameName, tagLine) {
    const res = await riotGet(
        `https://europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`
    );
    return res.data;
}

// ─── Summoner ─────────────────────────────────────────────────────────────────
async function getSummonerByPuuid(puuid) {
    const res = await riotGet(
        `https://euw1.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`
    );
    return res.data;
}

// ─── Ranked ───────────────────────────────────────────────────────────────────
async function getRankedDataByPuuid(puuid) {
    const res = await riotGet(
        `https://euw1.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`
    );
    return res.data;
}

async function getSoloQData(puuid) {
    const data = await getRankedDataByPuuid(puuid);
    return data.find((e) => e.queueType === "RANKED_SOLO_5x5") ?? null;
}

async function getFlexData(puuid) {
    const data = await getRankedDataByPuuid(puuid);
    return data.find((e) => e.queueType === "RANKED_FLEX_SR") ?? null;
}

// ─── Matchs ───────────────────────────────────────────────────────────────────
// filter : { queue: 420 } (SoloQ, défaut) ou { type: "ranked" } (SoloQ + Flex en un seul appel)
async function getRecentMatchIds(puuid, count = 5, filter = { queue: 420 }) {
    const params = new URLSearchParams({ ...filter, count });
    const res = await riotGet(
        `https://europe.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?${params}`
    );
    return res.data;
}

async function getMatch(matchId) {
    const res = await riotGet(
        `https://europe.api.riotgames.com/lol/match/v5/matches/${matchId}`
    );
    return res.data;
}

async function getTimeline(matchId) {
    const res = await riotGet(
        `https://europe.api.riotgames.com/lol/match/v5/matches/${matchId}/timeline`
    );
    return res.data;
}

// ─── Maîtrise ─────────────────────────────────────────────────────────────────
async function getChampionMasteries(puuid) {
    const res = await riotGet(
        `https://euw1.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}`
    );
    return res.data;
}

// ─── Fetch des lives game (/ingame, monitoring) ──────────────────────────────
// silent : pas de log à chaque appel (monitoring : des milliers d'appels par jour)
async function getActiveGame(puuid, { silent = false } = {}) {
    try {
        const res = await riotGet(
            `https://euw1.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${puuid}`
        );
        if (!silent) logger.debug("API", `getActiveGame OK pour puuid ${puuid.substring(0, 8)}...`, {
            gameId: res.data?.gameId,
            queueId: res.data?.gameQueueConfigId,
            gameLength: res.data?.gameLength,
        });

        return res.data;
    } catch (err) {
        if (err.response?.status === 404) {
            if (!silent) logger.debug("API", `getActiveGame 404 — pas en game : ${puuid.substring(0, 8)}...`);
            return null;
        }
        logger.error("API", `getActiveGame erreur pour ${puuid.substring(0, 8)}...`, {
            status: err.response?.status,
            message: err.message,
        });
        throw err;
    }
}

// ─── Clé API (remplacée à chaud par /cle) ────────────────────────────────────
// Test d'une clé sans l'utiliser : appel léger au statut du serveur EUW
async function testRiotApiKey(key) {
    try {
        await axios.get("https://euw1.api.riotgames.com/lol/status/v4/platform-data", {
            headers: { "X-Riot-Token": key },
            timeout: 10_000,
            httpsAgent,
        });
        return { ok: true };
    } catch (err) {
        return { ok: false, status: err.response?.status ?? null, message: err.message };
    }
}

function setRiotApiKey(key) {
    riotApiKey = key;
    process.env.RIOT_API_KEY = key;
}

module.exports = {
    testRiotApiKey,
    setRiotApiKey,
    getAccountByRiotId,
    getSummonerByPuuid,
    getRankedDataByPuuid,
    getSoloQData,
    getFlexData,
    getRecentMatchIds,
    getMatch,
    getTimeline,
    getChampionMasteries,
    getActiveGame
};
