const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown } = require("discord.js");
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
    { key: "kills", value: (g) => g.kills },
    { key: "deaths", value: (g) => g.deaths },
    { key: "assists", value: (g) => g.assists },
    { key: "bestScore", value: (g) => g.score },
    { key: "worstScore", value: (g) => g.score, lowest: true },
    { key: "damage", value: (g) => g.damage_to_champions },
    { key: "vision", value: (g) => g.vision_score },
    { key: "duration", value: (g) => g.match_duration },
];
const STREAKS = [
    { key: "winStreak", win: 1 },
    { key: "lossStreak", win: 0 },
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
        SELECT ${gameColumns}, p.riot_id, p.puuid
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
    if (key === "duration") return `${Math.floor(value / 60)} min ${String(value % 60).padStart(2, "0")}`;
    if (key === "bestScore" || key === "worstScore") return `${value}/100`;
    return value.toLocaleString(tr.locale);
}

// "Pseudo#TAG" → "Pseudo"
const formatPlayer = (riotId) => escapeMarkdown(riotId.split("#")[0]);
const formatDate = (ms, tr) => new Date(ms).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" });
const formatGame = (game) => `${getChampionName(game.champion_id)} ${game.kills}/${game.deaths}/${game.assists}`;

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
    const lines = [];
    const buttons = [];

    for (const record of RECORDS) {
        const best = findBest(games, record);
        if (!best) continue;
        const label = tr(`records.names.${record.key}`);
        lines.push(tr("records.line", {
            label,
            value: formatValue(record.key, best.value, tr),
            player: formatPlayer(best.game.riot_id),
            game: formatGame(best.game),
        }));
        buttons.push({ label, game: best.game });
    }
    if (!lines.length) return null;

    const runs = getRuns(games);
    for (const streak of STREAKS) {
        const run = findLongestRun(runs, streak.win);
        if (!run || run.games.length < 2) continue;
        lines.push(tr("records.streakLine", {
            label: tr(`records.names.${streak.key}`),
            value: run.games.length,
            player: formatPlayer(run.riot_id),
            start: formatDate(run.games[0].game_creation, tr),
            end: formatDate(run.games.at(-1).game_creation, tr),
        }));
    }

    const embed = new EmbedBuilder()
        .setTitle(tr("records.title"))
        .setColor(0xc8aa6e)
        .setDescription(lines.join("\n"))
        .setFooter({ text: tr("records.footer", { count: games.length }) });
    return { embeds: [embed], components: buildGameButtons(buttons) };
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

// → message { content, components }, ou null si aucun record n'est tombé
function buildBrokenRecordsMessage(guildId, matchId, playerIds, tr) {
    const broken = findBrokenRecords(guildId, matchId, playerIds);
    if (!broken.length) return null;

    const lines = broken.map(({ record, value, game, previousValue, previousHolder }) => {
        const own = previousHolder === game.riot_id;
        return tr(`records.broken.${record.key}`, {
            player: `**${formatPlayer(game.riot_id)}**`,
            value: formatValue(record.key, value, tr),
            game: formatGame(game),
        }) + " " + tr(own ? "records.previousOwn" : "records.previous", {
            value: formatValue(record.key, previousValue, tr),
            player: formatPlayer(previousHolder),
        });
    });

    // Un bouton par joueur concerné (même game, stats de chacun)
    const holders = [...new Map(broken.map((b) => [b.game.player_id, b.game])).values()];
    return {
        content: lines.join("\n"),
        components: buildGameButtons(holders.map((game) => ({
            label: holders.length > 1 ? tr("records.viewGameOf", { player: game.riot_id.split("#")[0] }) : tr("records.viewGame"),
            game,
        }))),
        allowedMentions: { parse: [] },
    };
}

module.exports = {
    getGuildGames,
    isLongEnough,
    formatPlayer,
    formatGame,
    buildGameButtons,
    buildRecordsMessage,
    buildBrokenRecordsMessage,
};
