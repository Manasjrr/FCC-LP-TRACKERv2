const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { computeGameScore } = require("./ratingUtils");
const { getChampionName } = require("./championUtils");

// ─── Records du serveur (/records + annonce quand un record tombe) ───────────
// Tout est calculé depuis match_history : rien n'est enregistré en plus.
// Joueurs comptés : ceux suivis en ce moment sur le serveur.

// Games trop courtes (abandon, départ...) ignorées : sinon la pire note
// revient à une game d'une minute en 0/0/0
const MIN_RECORD_DURATION = 15 * 60; // secondes
// En dessous, presque chaque game battrait un record : aucune annonce
const MIN_GAMES_TO_ANNOUNCE = 50;

const RECORDS = [
    { key: "kills", emoji: "⚔️", value: (g) => g.kills },
    { key: "deaths", emoji: "💀", value: (g) => g.deaths },
    { key: "timeDead", emoji: "⚰️", value: (g) => g.time_dead || null },
    { key: "questionPings", emoji: "❓", value: (g) => g.question_pings || null },
    { key: "bestScore", emoji: "🌟", value: (g) => g.score },
    { key: "worstScore", emoji: "🗑️", value: (g) => g.score, lowest: true },
    { key: "damage", emoji: "💥", value: (g) => g.damage_to_champions },
    { key: "vision", emoji: "👁️", value: (g) => g.vision_score },
    { key: "duration", emoji: "⏱️", value: (g) => g.match_duration },
];
const TIMES = new Set(["duration", "timeDead"]); // en secondes, affichés « 54 min 31 »
const STREAKS = [
    { key: "winStreak", emoji: "🔥", win: 1 },
    { key: "lossStreak", emoji: "🧊", win: 0 },
];

// ─── Lecture des games ────────────────────────────────────────────────────────
// participant_json (lourd) n'est lu que s'il sert à la note : CS jungle à 10 min
// des games où la colonne est vide (même règle que utils/ratingUtils.js)
let gameColumns = null;

function getGuildGames(guildId, { from = 0, to = Number.MAX_SAFE_INTEGER } = {}) {
    gameColumns ??= global.db.prepare(`SELECT name FROM pragma_table_info('match_history')`).all()
        .map((c) => c.name)
        .filter((name) => name !== "participant_json")
        .map((name) => `mh.${name}`)
        .concat("CASE WHEN mh.jungle_cs_10 IS NULL AND mh.team_position = 'JUNGLE' THEN mh.participant_json END AS participant_json")
        .join(", ");

    const games = global.db.prepare(`
        SELECT ${gameColumns}, p.riot_id, p.puuid,
            json_extract(mh.participant_json, '$.totalTimeSpentDead') AS time_dead,
            json_extract(mh.participant_json, '$.enemyMissingPings') AS question_pings
        FROM match_history mh
        JOIN players p ON p.id = mh.player_id
        JOIN player_guilds pg ON pg.player_id = p.id
        WHERE pg.guild_id = ? AND pg.active = 1
          AND mh.is_remake = 0
          AND mh.game_creation BETWEEN ? AND ?
        ORDER BY mh.game_creation, mh.id
    `).all(guildId, from, to);

    for (const game of games) game.score = computeGameScore(game)?.score ?? null;
    return games;
}

const isLongEnough = (game) => game.match_duration >= MIN_RECORD_DURATION;

// Meilleure game pour un record. À égalité, la plus ancienne garde le record
function findBest(games, record) {
    let best = null;
    for (const game of games) {
        const value = record.value(game);
        if (value == null || !isLongEnough(game)) continue;
        if (!best || (record.lowest ? value < best.value : value > best.value)) best = { value, game };
    }
    return best;
}

// ─── Séries de victoires / défaites ───────────────────────────────────────────
// [{ player_id, riot_id, win, games: [game] }] (games dans l'ordre)
function getRuns(games) {
    const runs = [];
    const current = new Map();
    for (const game of games) {
        const win = game.win ? 1 : 0;
        let run = current.get(game.player_id);
        if (!run || run.win !== win) {
            run = { player_id: game.player_id, riot_id: game.riot_id, win, games: [] };
            current.set(game.player_id, run);
            runs.push(run);
        }
        run.games.push(game);
    }
    return runs;
}

// Plus longue série ; à égalité, la première à avoir atteint cette longueur
function findLongestRun(runs, win) {
    let best = null;
    for (const run of runs) {
        if (run.win !== win) continue;
        if (!best || run.games.length > best.games.length
            || (run.games.length === best.games.length
                && run.games.at(-1).game_creation < best.games.at(-1).game_creation)) best = run;
    }
    return best;
}

// ─── Mise en forme ────────────────────────────────────────────────────────────
function formatValue(key, value, tr) {
    if (TIMES.has(key)) return tr(`records.values.${key}`, { value: Math.floor(value / 60), seconds: String(value % 60).padStart(2, "0") });
    return tr(`records.values.${key}`, { value: value.toLocaleString(tr.locale) });
}

const formatDate = (ms, tr) => new Date(ms).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris" });

function formatGame(game, tr) {
    return tr("records.game", {
        champion: getChampionName(game.champion_id),
        kda: `${game.kills}/${game.deaths}/${game.assists}`,
        result: tr(game.win ? "records.win" : "records.loss"),
    });
}

// ─── Boutons vers les stats détaillées d'une game ─────────────────────────────
// Même identifiant que le bouton des notifications (handleDetailedStats).
// items = [{ label, game }] ; une game présente deux fois n'a qu'un bouton
// (Discord refuse deux fois le même identifiant dans un message)
function buildGameButtons(items) {
    const labels = new Map();
    for (const { label, game } of items) {
        const id = `stats|${game.match_id}|${game.puuid}`;
        labels.set(id, labels.has(id) ? `${labels.get(id)} + ${label}` : label);
    }
    const buttons = [...labels].map(([id, label]) =>
        new ButtonBuilder().setCustomId(id).setLabel(label.slice(0, 80)).setStyle(ButtonStyle.Secondary)
    );
    const rows = [];
    for (let i = 0; i < buttons.length; i += 4) {
        rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 4)));
    }
    return rows;
}

// ─── /records ─────────────────────────────────────────────────────────────────
// → message { embeds, components }, ou null si aucune game ne compte encore
function buildRecordsMessage(guildId, tr) {
    const games = getGuildGames(guildId);
    const blocks = [];
    const buttons = [];

    for (const record of RECORDS) {
        const best = findBest(games, record);
        if (!best) continue;
        blocks.push(
            `${record.emoji} **${tr(`records.names.${record.key}`)}** · ${formatValue(record.key, best.value, tr)}\n`
            + `└ **${best.game.riot_id}** · ${formatGame(best.game, tr)} · ${formatDate(best.game.game_creation, tr)}`
        );
        buttons.push({ label: tr(`records.shortNames.${record.key}`), game: best.game });
    }
    if (!blocks.length) return null;

    const runs = getRuns(games);
    for (const streak of STREAKS) {
        const run = findLongestRun(runs, streak.win);
        if (!run || run.games.length < 2) continue;
        blocks.push(
            `${streak.emoji} **${tr(`records.names.${streak.key}`)}** · ${formatValue(streak.key, run.games.length, tr)}\n`
            + `└ **${run.riot_id}** · ${tr("records.period", {
                start: formatDate(run.games[0].game_creation, tr),
                end: formatDate(run.games.at(-1).game_creation, tr),
            })}`
        );
    }

    const embed = new EmbedBuilder()
        .setTitle(tr("records.title"))
        .setColor(0xf1c40f)
        .setDescription(blocks.join("\n\n"))
        .setFooter({ text: tr("records.footer", { count: games.length, minutes: MIN_RECORD_DURATION / 60 }) });
    return { embeds: [embed], components: buildGameButtons(buttons) };
}

// ─── Cartes de l'image de /records ────────────────────────────────────────────
// Photo de profil LoL : celle de la dernière game enregistrée (aucun appel à l'API Riot)
function getProfileIconId(playerId) {
    return global.db.prepare(`
        SELECT json_extract(participant_json, '$.profileIcon') AS icon FROM match_history
        WHERE player_id = ? AND participant_json IS NOT NULL
        ORDER BY game_creation DESC LIMIT 1
    `).get(playerId)?.icon ?? null;
}

function formatShortValue(key, value, tr) {
    if (TIMES.has(key) || key === "bestScore" || key === "worstScore") return formatValue(key, value, tr);
    return value.toLocaleString(tr.locale);
}

// → { cards, footer } pour l'image (utils/recordsImage.js)
function buildRecordsCards(guildId, guildName, tr) {
    const games = getGuildGames(guildId);
    const cards = [];

    for (const record of RECORDS) {
        const best = findBest(games, record);
        if (!best) continue;
        const { game } = best;
        cards.push({
            key: record.key,
            win: Boolean(game.win),
            label: tr(`records.names.${record.key}`),
            value: formatShortValue(record.key, best.value, tr),
            player: game.riot_id.split("#")[0],
            detail: formatGame(game, tr),
            championName: game.champion_name,
        });
    }

    const runs = getRuns(games);
    for (const streak of STREAKS) {
        const run = findLongestRun(runs, streak.win);
        if (!run || run.games.length < 2) continue;
        const [start, end] = [run.games[0], run.games.at(-1)].map((g) =>
            new Date(g.game_creation).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" }));
        cards.push({
            key: streak.key,
            label: tr(`records.names.${streak.key}`),
            value: run.games.length.toLocaleString(tr.locale),
            player: run.riot_id.split("#")[0],
            detail: tr("records.period", { start, end }),
            profileIconId: getProfileIconId(run.player_id),
        });
    }
    const count = games.length.toLocaleString(tr.locale);
    return { cards, footer: tr("records.image.footer", { guild: guildName, count, minutes: MIN_RECORD_DURATION / 60 }) };
}

// ─── Records battus par une game ──────────────────────────────────────────────
// Comparée aux games plus anciennes ; un record déjà repris par une game plus
// récente (rattrapage de plusieurs games) n'est pas annoncé.
// Une série n'est annoncée qu'au moment où elle dépasse le record, pas à chaque
// game qui la prolonge.
function findBrokenRecords(guildId, matchId, playerIds) {
    const games = getGuildGames(guildId);
    const isNew = (g) => g.match_id === matchId && playerIds.includes(g.player_id);
    const newGames = games.filter(isNew);
    if (!newGames.length) return [];

    const createdAt = newGames[0].game_creation;
    const older = games.filter((g) => g.game_creation < createdAt);
    if (older.length < MIN_GAMES_TO_ANNOUNCE) return [];

    const broken = [];
    for (const record of RECORDS) {
        const best = findBest(games, record);
        const previous = findBest(older, record);
        if (!best || !previous || !isNew(best.game) || best.value === previous.value) continue;
        broken.push({ record, value: best.value, game: best.game, previousValue: previous.value, previousHolder: previous.game.riot_id });
    }

    const runs = getRuns(games);
    for (const game of newGames) {
        const streak = STREAKS.find((s) => s.win === (game.win ? 1 : 0));
        const run = runs.find((r) => r.games.includes(game));
        const previous = findLongestRun(runs.filter((r) => r !== run), streak.win);
        const length = run.games.indexOf(game) + 1;
        if (!previous || length !== previous.games.length + 1) continue;
        broken.push({ record: streak, value: length, game, previousValue: previous.games.length, previousHolder: previous.riot_id });
    }
    return broken;
}

// → message { embeds, components }, ou null si aucun record n'est tombé
function buildBrokenRecordsMessage(guildId, matchId, playerIds, tr) {
    const broken = findBrokenRecords(guildId, matchId, playerIds);
    if (!broken.length) return null;

    const blocks = broken.map(({ record, value, game, previousValue, previousHolder }) =>
        `${record.emoji} **${tr(`records.names.${record.key}`)}** · ${formatValue(record.key, value, tr)}\n`
        + `└ **${game.riot_id}** · ${formatGame(game, tr)}\n`
        + `└ ${tr("records.previous", { value: formatValue(record.key, previousValue, tr), player: previousHolder })}`
    );

    const embed = new EmbedBuilder()
        .setTitle(tr("records.broken", { count: broken.length }))
        .setColor(0xf1c40f)
        .setDescription(blocks.join("\n\n"));

    // Un bouton par joueur concerné (même game, stats de chacun)
    const holders = [...new Map(broken.map((b) => [b.game.player_id, b.game])).values()];
    const components = buildGameButtons(holders.map((game) => ({
        label: holders.length > 1 ? tr("records.viewGameOf", { player: game.riot_id.split("#")[0] }) : tr("records.viewGame"),
        game,
    })));
    return { embeds: [embed], components };
}

module.exports = {
    getGuildGames,
    isLongEnough,
    getRuns,
    formatGame,
    buildGameButtons,
    buildRecordsMessage,
    buildRecordsCards,
    buildBrokenRecordsMessage,
};
