const axios = require("axios");
const { createCanvas, loadImage } = require("canvas");
require("./fonts"); // polices embarquées, avant tout canvas
const { roundedRectPath } = require("./thumbnailUtils");
const { getCenteredSplashUrl } = require("./championUtils");
const { getRankOrder } = require("./rankUtils");
const { assignTitles } = require("./yearStats");

// ─── Images du bilan de l'année : serveur (un titre par joueur) et affiche d'un joueur ───
// En largeur : Discord réduit beaucoup les images en hauteur
const W = 1600;
const PAD = 60;
const TITLE = "Averia Serif Libre, Arimo, Arial, sans-serif";
const TEXT = "Barlow, Arimo, Arial, sans-serif";
const MEDIUM = "Barlow Medium, Arimo, Arial, sans-serif";

const COLORS = {
    background: "#07060a",
    noSplash: "#1e1a26",
    line: "rgba(236, 230, 218, 0.14)",
    text: "#ece6da",
    soft: "#d3cedb",
    muted: "#aaa4b6",
    gold: "#f3d27a",
    down: "#f06246",
    dot: "#f06246",
};
// Couleur de chaque rang, dans l'ordre de getRankOrder (Iron = 1 … Challenger = 10)
const RANK_COLORS = [
    null, "#a89c98", "#cd8a5c", "#b9c6d3", "#f0b43c", "#4cc9c0",
    "#35c97a", "#7d9dff", "#c47dff", "#ff5c5c", "#8fe3ff",
];
const veil = (alpha) => `rgba(7, 6, 10, ${alpha})`; // couleur du fond, transparente

// Le canvas n'a pas toujours les espaces insécables (séparateur de milliers en français)
const clean = (text) => String(text).replace(/[\u00a0\u202f]/g, " ");

function fit(ctx, text, maxWidth) {
    text = clean(text);
    if (ctx.measureText(text).width <= maxWidth) return text;
    while (text.length > 1 && ctx.measureText(`${text}…`).width > maxWidth) text = text.slice(0, -1);
    return `${text}…`;
}

// Réduit la police jusqu'à minSize pour tenir dans maxWidth, puis coupe avec « … »
// → largeur du texte dessiné
function drawText(ctx, text, x, y, { size, family = TEXT, color = COLORS.text, align = "left", maxWidth = W, minSize = size }) {
    text = clean(text);
    ctx.font = `${size}px ${family}`;
    while (size > minSize && ctx.measureText(text).width > maxWidth) ctx.font = `${--size}px ${family}`;
    text = fit(ctx, text, maxWidth);
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(text, x, y);
    ctx.textAlign = "left";
    return ctx.measureText(text).width;
}

// Ombre qui garde le texte lisible sur une image
function withShadow(ctx, draw) {
    ctx.shadowColor = veil(0.95);
    ctx.shadowBlur = 16;
    draw();
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
}

// stops : [[position, opacité]…] du haut vers le bas, ou de gauche à droite
function shade(ctx, { x, y, w, h }, stops, horizontal = false) {
    const gradient = horizontal ? ctx.createLinearGradient(x, 0, x + w, 0) : ctx.createLinearGradient(0, y, 0, y + h);
    for (const [position, alpha] of stops) gradient.addColorStop(position, veil(alpha));
    ctx.fillStyle = gradient;
    ctx.fillRect(x, y, w, h);
}

// Remplit la zone sans déformer, champion au centre (image déjà centrée par Riot).
// top : part de ce qui dépasse en hauteur retirée en haut
function drawSplash(ctx, splash, { x, y, w, h }, top = 0) {
    if (!splash) {
        ctx.fillStyle = COLORS.noSplash;
        ctx.fillRect(x, y, w, h);
        return;
    }
    const scale = Math.max(w / splash.width, h / splash.height);
    const [sw, sh] = [w / scale, h / scale];
    ctx.drawImage(splash, (splash.width - sw) / 2, (splash.height - sh) * top, sw, sh, x, y, w, h);
}

// Vignette arrondie : splash assombri en bas, pour le texte
function drawCard(ctx, splash, box, stops) {
    ctx.save();
    roundedRectPath(ctx, box.x, box.y, box.w, box.h, 12);
    ctx.clip();
    drawSplash(ctx, splash, box, 0.07);
    shade(ctx, box, stops);
    ctx.restore();
}

// Une image indisponible n'empêche pas le bilan
async function loadSplash(championKey) {
    try {
        const res = await axios.get(getCenteredSplashUrl(championKey), { responseType: "arraybuffer", timeout: 8000 });
        return await loadImage(Buffer.from(res.data));
    } catch {
        return null;
    }
}

// → Map clé du champion → image, chacune téléchargée une seule fois
async function loadSplashes(keys) {
    const unique = [...new Set(keys)];
    const images = await Promise.all(unique.map(loadSplash));
    return new Map(unique.map((key, i) => [key, images[i]]));
}

function formatDuration(seconds, tr) {
    const hours = Math.floor(seconds / 3600);
    if (hours > 0 && hours < 10) return tr("year.hoursMinutes", { hours, minutes: String(Math.floor((seconds % 3600) / 60)).padStart(2, "0") });
    return hours ? tr("year.hours", { count: hours.toLocaleString(tr.locale) }) : tr("year.minutes", { count: Math.floor(seconds / 60) });
}

// 372 → "+372 LP"
const formatLpDiff = (diff, tr) => `${diff > 0 ? "+" : diff < 0 ? "-" : ""}${Math.abs(diff).toLocaleString(tr.locale)} LP`;
// LP estimés en partie : "≈ +900 LP", à la dizaine
const formatPlayerLp = ({ lpDiff, lpEstimated }, tr) => (lpEstimated ? `≈ ${formatLpDiff(Math.round(lpDiff / 10) * 10, tr)}` : formatLpDiff(lpDiff, tr));
const lpColor = (diff) => (diff < 0 ? COLORS.down : COLORS.gold);

const formatDay = (date, tr) => new Date(date).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" });

const formatLongDay = (date, tr) => new Date(date).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "numeric", month: "long" });

// Première game comptée, et d'où partent les LP
function formatSince(players, tr) {
    const since = tr("year.since", { date: formatLongDay(Math.min(...players.map((p) => p.firstGame)), tr) });
    const parts = [since];
    const season = players.find((p) => p.lpSeason)?.lpSeason;
    if (season) parts.push(tr("year.lpSeason", { season }));
    if (players.some((p) => p.lpEstimated)) {
        parts.push(season ? tr("year.lpEstimatedSome") : players.length > 1 ? tr("year.lpEstimatedServer") : tr("year.lpEstimated", { date: formatLongDay(players[0].lpSince, tr) }));
    }
    return parts.join(", ");
}

// "MASTER I" → "Master" (pas de division), "DIAMOND IV" → "Diamond IV"
// → morceaux [texte, couleur] : le rang dans sa couleur, puis les LP
function rankParts({ rank, lp }, lpColor = COLORS.text) {
    const [tier, division] = rank.split(" ");
    const { order } = getRankOrder(rank);
    const name = tier[0] + tier.slice(1).toLowerCase();
    return [[division && order < 8 ? `${name} ${division}` : name, RANK_COLORS[order] ?? COLORS.text], [` ${lp} LP`, lpColor]];
}

// Rang de départ → rang d'arrivée
function progressParts({ start, current, lpEstimated }) {
    if (!start) return rankParts(current);
    // Départ estimé : le rang seul, les LP seraient trop précis
    const from = lpEstimated ? [["≈ ", COLORS.soft], rankParts(start)[0]] : rankParts(start);
    return [...from, [" → ", COLORS.muted], ...rankParts(current)];
}

// Pic de l'année, sauf si le rang actuel est déjà le meilleur
function peakParts({ current, peak }, tr, atPeak = "year.atPeak") {
    const score = (r) => getRankOrder(r.rank, r.lp).totalScore;
    if (!peak || score(peak) <= score(current)) return [[tr(atPeak), COLORS.soft]];
    const [before, after] = tr("year.peak", { rank: "|", date: formatDay(peak.date, tr) }).split("|");
    return [[before, COLORS.soft], ...rankParts(peak, COLORS.soft), [after, COLORS.soft]];
}

// Texte en plusieurs couleurs sur une ligne ; réduit la police pour tenir dans maxWidth
function drawParts(ctx, parts, x, y, { size, family = TEXT, maxWidth, minSize }) {
    const width = () => parts.reduce((sum, [text]) => sum + ctx.measureText(clean(text)).width, 0);
    ctx.font = `${size}px ${family}`;
    while (size > minSize && width() > maxWidth) ctx.font = `${--size}px ${family}`;
    for (const [text, color] of parts) {
        ctx.fillStyle = color;
        ctx.fillText(clean(text), x, y);
        x += ctx.measureText(clean(text)).width;
    }
}

// Nom du serveur suivi du point rouge
function drawGuildName(ctx, guildName, maxWidth) {
    withShadow(ctx, () => {
        const width = drawText(ctx, guildName, PAD, 92, { size: 54, family: TITLE, maxWidth, minSize: 34 });
        ctx.shadowColor = COLORS.dot;
        ctx.fillStyle = COLORS.dot;
        ctx.beginPath();
        ctx.arc(PAD + width + 16, 84, 8, 0, 2 * Math.PI);
        ctx.fill();
    });
}

// Chiffres en colonnes, libellé en dessous
function drawNumbers(ctx, numbers, { x, y, colW, columns, rowH = 0, size }, tr) {
    numbers.forEach(([value, key], i) => {
        const left = x + (i % columns) * colW;
        const top = y + Math.floor(i / columns) * rowH;
        drawText(ctx, value, left, top, { size, family: TITLE, maxWidth: colW - 20, minSize: 36 });
        drawText(ctx, tr(`year.labels.${key}`), left, top + 38, { size: 28, color: COLORS.muted, maxWidth: colW - 20, minSize: 22 });
    });
}

// Du plus gros gain de LP au plus petit, non classés à la fin
const byLpDiff = (a, b) => (b.lpDiff ?? -Infinity) - (a.lpDiff ?? -Infinity) || 0;

// ─── Bilan du serveur ─────────────────────────────────────────────────────────
// À gauche la plus grosse montée, à droite les totaux puis une ligne par joueur
async function buildServerImage({ players, guildName, year, tr }) {
    const HERO_W = 700;
    const LIST_X = 740;
    const LIST_W = W - LIST_X - PAD;
    const LIST_Y = 206;
    const BOTTOM = 66;

    const titles = assignTitles(players).sort((a, b) => byLpDiff(a.player, b.player));
    const rowH = Math.min(124, Math.max(96, 768 / titles.length));
    const H = Math.max(1040, Math.round(LIST_Y + titles.length * rowH + BOTTOM));
    // Plus gros gain de LP de l'année
    const climber = players.reduce((best, p) => (p.lpDiff > (best?.lpDiff ?? 0) ? p : best), null);
    const splashes = await loadSplashes(players.map((p) => p.champions[0].key));
    const splashOf = (player) => splashes.get(player.champions[0].key);

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, H);

    const hero = { x: 0, y: 80, w: HERO_W, h: 960 }; // sous le nom du serveur
    drawSplash(ctx, splashOf(climber ?? players[0]), hero);
    shade(ctx, hero, [[0, 1], [0.2, 0], [0.42, 0], [0.68, 0.8], [1, 1]]);
    shade(ctx, hero, [[0, 0], [0.7, 0], [1, 1]], true);
    drawGuildName(ctx, guildName, 560);
    withShadow(ctx, () => {
        drawText(ctx, tr("year.title", { year }), PAD, 140, { size: 32, family: MEDIUM });
        if (!climber) return;
        const maxWidth = 600;
        drawText(ctx, tr("year.climber"), PAD, 716, { size: 36, family: MEDIUM, color: COLORS.gold, maxWidth });
        drawText(ctx, climber.name, PAD - 3, 824, { size: 116, family: TITLE, maxWidth, minSize: 48 });
        drawText(ctx, formatPlayerLp(climber, tr), PAD, 930, { size: 96, family: TITLE, color: COLORS.gold, maxWidth });
        drawParts(ctx, progressParts(climber), PAD, 984, { size: 34, family: MEDIUM, maxWidth, minSize: 24 });
    });

    // Totaux du serveur
    const total = (key) => players.reduce((sum, p) => sum + p[key], 0);
    const number = (n) => n.toLocaleString(tr.locale);
    drawNumbers(ctx, [
        [number(total("games")), "games"],
        [formatDuration(total("seconds"), tr), "played"],
        [number(total("kills")), "kills"],
        [number(total("deaths")), "deaths"],
    ], { x: LIST_X, y: 98, colW: LIST_W / 4, columns: 4, size: 62 }, tr);

    // Un titre par joueur, à côté de son champion le plus joué
    const FACE = 80;
    titles.forEach(({ player, key, vars }, i) => {
        const y = LIST_Y + i * rowH;
        const middle = y + rowH / 2;
        ctx.fillStyle = COLORS.line;
        ctx.fillRect(LIST_X, Math.round(y), LIST_W, 1);

        ctx.save();
        roundedRectPath(ctx, LIST_X, middle - FACE / 2, FACE, FACE, 12);
        ctx.clip();
        drawFace(ctx, splashOf(player), { x: LIST_X, y: middle - FACE / 2, w: FACE, h: FACE });
        ctx.restore();

        const x = LIST_X + FACE + 24;
        let maxWidth = LIST_W - FACE - 24;
        if (player.lpDiff != null) {
            maxWidth -= 24 + drawText(ctx, formatPlayerLp(player, tr), W - PAD, middle + 13, { size: 40, family: TITLE, color: lpColor(player.lpDiff), align: "right" });
        }
        const text = tr(`year.titles.${key}.text`, vars.day ? { ...vars, day: formatDay(vars.day, tr) } : vars);
        const nameWidth = drawText(ctx, player.name, x, middle - 5, { size: 36, family: TITLE, maxWidth: maxWidth * 0.62, minSize: 26 });
        drawText(ctx, tr(`year.titles.${key}.name`), x + nameWidth + 16, middle - 5, { size: 28, family: MEDIUM, color: COLORS.gold, maxWidth: maxWidth - nameWidth - 16, minSize: 20 });
        drawText(ctx, text, x, middle + 31, { size: 27, color: COLORS.muted, maxWidth, minSize: 20 });
    });

    drawText(ctx, formatSince(players, tr), LIST_X, H - 26, { size: 22, color: COLORS.muted, maxWidth: LIST_W, minSize: 18 });
    return canvas.toBuffer("image/png");
}

// Visage du champion : carré pris en haut, au centre du splash art
function drawFace(ctx, splash, { x, y, w, h }) {
    if (!splash) return drawSplash(ctx, null, { x, y, w, h });
    const side = splash.height * 0.56;
    ctx.drawImage(splash, (splash.width - side) / 2, splash.height * 0.03, side, side, x, y, w, h);
}

// ─── Affiche d'un joueur ──────────────────────────────────────────────────────
// Champion à droite, chiffres à gauche, champions les plus joués en bas
async function buildPosterImage({ player, guildName, year, tr }) {
    const H = 1040;
    const TEXT_W = 780;
    const CARD_W = 330;
    const GAP = 18;

    const top = player.champions.slice(0, 3);
    const splashes = await loadSplashes(top.map((c) => c.key));

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, H);

    const hero = { x: 480, y: 0, w: W - 480, h: H };
    drawSplash(ctx, splashes.get(top[0].key), hero);
    shade(ctx, hero, [[0, 1], [0.42, 0]], true);
    shade(ctx, hero, [[0, 0.5], [0.14, 0], [0.6, 0], [1, 1]]);
    drawGuildName(ctx, guildName, 800);

    withShadow(ctx, () => {
        drawText(ctx, tr("year.title", { year }), W - PAD, 88, { size: 38, family: MEDIUM, align: "right" });
        drawText(ctx, player.name, PAD - 4, 284, { size: 150, family: TITLE, maxWidth: TEXT_W, minSize: 64 });
        // Rang de départ → rang d'arrivée, pic, puis total de LP
        const progress = player.current ? progressParts(player) : [[tr("year.unranked"), COLORS.text]];
        drawParts(ctx, progress, PAD, 354, { size: 40, family: MEDIUM, maxWidth: TEXT_W, minSize: 28 });
        if (player.current) drawParts(ctx, peakParts(player, tr), PAD, 396, { size: 30, maxWidth: TEXT_W, minSize: 22 });
        if (player.lpDiff != null) drawText(ctx, formatPlayerLp(player, tr), PAD, 510, { size: 112, family: TITLE, color: lpColor(player.lpDiff) });
    });

    const number = (n) => n.toLocaleString(tr.locale);
    const percent = (wins, games) => tr("year.percent", { value: Math.round((wins / games) * 100) });
    withShadow(ctx, () => drawNumbers(ctx, [
        [number(player.games), "games"],
        [formatDuration(player.seconds, tr), "played"],
        [percent(player.wins, player.games), "winrate"],
        [number(player.kills), "kills"],
        [number(player.deaths), "deaths"],
        [formatDuration(player.dead, tr), "dead"],
    ], { x: PAD, y: 612, colW: 246, columns: 3, rowH: 114, size: 66 }, tr));

    // Champions les plus joués
    top.forEach((champion, i) => {
        const box = { x: PAD + i * (CARD_W + GAP), y: 798, w: CARD_W, h: 178 };
        drawCard(ctx, splashes.get(champion.key), box, [[0, 0], [0.3, 0], [0.62, 0.7], [1, 0.95]]);
        const maxWidth = CARD_W - 32;
        const games = tr("year.championGames", { count: champion.games });
        const wins = tr("year.championWins", { percent: percent(champion.wins, champion.games) });
        drawText(ctx, champion.name, box.x + 16, box.y + 130, { size: 38, family: TITLE, maxWidth, minSize: 26 });
        drawText(ctx, `${games}, ${wins}`, box.x + 16, box.y + 162, { size: 26, maxWidth, minSize: 20 });
    });

    drawText(ctx, formatSince([player], tr), PAD, H - 24, { size: 22, color: COLORS.muted });
    return canvas.toBuffer("image/png");
}

module.exports = {
    buildServerImage, buildPosterImage, byLpDiff,
    // Repris par le graphique LP (lpGraph.js) et le classement de fin de saison (seasonImage.js)
    TITLE, TEXT, MEDIUM, COLORS, RANK_COLORS, PAD,
    veil, drawText, drawParts, drawSplash, shade, withShadow, loadSplash, formatLpDiff, lpColor, rankParts,
    drawFace, drawGuildName, loadSplashes, formatPlayerLp, formatSince, peakParts,
};
