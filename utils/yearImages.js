const axios = require("axios");
const { createCanvas, loadImage } = require("canvas");
require("./fonts"); // polices embarquées, avant tout canvas
const { roundedRectPath } = require("./thumbnailUtils");
const { getCenteredSplashUrl } = require("./championUtils");
const { getRankOrder } = require("./rankUtils");
const { assignTitles } = require("./yearStats");

// ─── Images du bilan de l'année : serveur (un titre par joueur) et affiche d'un joueur ───
const W = 1000;
const PAD = 40;
const TITLE = "Averia Serif Libre, Arimo, Arial, sans-serif";
const TEXT = "Barlow, Arimo, Arial, sans-serif";
const MEDIUM = "Barlow Medium, Arimo, Arial, sans-serif";

const COLORS = {
    background: "#07060a",
    bar: "#120f18",
    noSplash: "#1e1a26",
    text: "#ece6da",
    soft: "#d3cedb",
    muted: "#aaa4b6",
    gold: "#f3d27a",
    down: "#f06246",
    dot: "#f06246",
};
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
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    if (splash) {
        const scale = Math.max(w / splash.width, h / splash.height);
        const [sw, sh] = [splash.width * scale, splash.height * scale];
        ctx.drawImage(splash, x + (w - sw) / 2, y + (h - sh) * top, sw, sh);
    } else {
        ctx.fillStyle = COLORS.noSplash;
        ctx.fillRect(x, y, w, h);
    }
    ctx.restore();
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
const lpColor = (diff) => (diff < 0 ? COLORS.down : COLORS.gold);

const formatDay = (date, tr) => new Date(date).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" });

function formatSince(players, tr) {
    const first = Math.min(...players.map((p) => p.firstGame));
    return tr("year.since", {
        date: new Date(first).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "numeric", month: "long", year: "numeric" }),
    });
}

// "MASTER I" → "Master" (pas de division), "DIAMOND IV" → "Diamond IV"
function formatRank({ rank, lp }, withLp = true) {
    const [tier, division] = rank.split(" ");
    const name = tier[0] + tier.slice(1).toLowerCase();
    const isApex = getRankOrder(rank).order >= 8;
    return `${name}${division && !isApex ? ` ${division}` : ""}${withLp ? ` ${lp} LP` : ""}`;
}

// Pic de l'année, sauf si le rang actuel est déjà le meilleur
function formatPeak({ current, peak }, tr) {
    const score = (r) => getRankOrder(r.rank, r.lp).totalScore;
    if (!peak || score(peak) <= score(current)) return tr("year.atPeak");
    return tr("year.peak", { rank: formatRank(peak), date: formatDay(peak.date, tr) });
}

// Nom du serveur suivi du point rouge, année à droite
function drawHeader(ctx, guildName, year, tr) {
    withShadow(ctx, () => {
        const width = drawText(ctx, guildName, PAD, 66, { size: 42, family: TITLE, maxWidth: 620, minSize: 30 });
        drawText(ctx, tr("year.title", { year }), W - PAD, 64, { size: 31, family: MEDIUM, align: "right" });
        ctx.shadowColor = COLORS.dot;
        ctx.fillStyle = COLORS.dot;
        ctx.beginPath();
        ctx.arc(PAD + width + 13, 60, 6, 0, 2 * Math.PI);
        ctx.fill();
    });
}

// Chiffres en colonnes, libellé en dessous
function drawNumbers(ctx, numbers, { y, columns, rowH = 0, size, labelSize, gap }, tr) {
    const colW = (W - 2 * PAD) / columns;
    numbers.forEach(([value, key], i) => {
        const x = PAD + (i % columns) * colW;
        const top = y + Math.floor(i / columns) * rowH;
        drawText(ctx, value, x, top, { size, family: TITLE, maxWidth: colW - 20, minSize: 30 });
        drawText(ctx, tr(`year.labels.${key}`), x, top + gap, { size: labelSize, color: COLORS.muted, maxWidth: colW - 20, minSize: 18 });
    });
}

// ─── Bilan du serveur ─────────────────────────────────────────────────────────
async function buildServerImage({ players, guildName, year, tr }) {
    const GAP = 18;
    const CARD_H = 226;
    const CARD_W = (W - 2 * PAD - GAP) / 2;
    const BAR_H = 172;

    const titles = assignTitles(players);
    // Plus gros gain de LP de l'année, en grand au-dessus des titres
    const climber = players.reduce((best, p) => (p.lpDiff > (best?.lpDiff ?? 0) ? p : best), null);
    const cardsY = climber ? 556 : 112;
    const splashes = await loadSplashes(players.map((p) => p.champions[0].key));
    const splashOf = (player) => splashes.get(player.champions[0].key);

    const canvas = createCanvas(W, cardsY + Math.ceil(titles.length / 2) * (CARD_H + GAP) + 10 + BAR_H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, canvas.height);

    if (climber) {
        const box = { x: 160, y: 0, w: 840, h: 540 };
        drawSplash(ctx, splashOf(climber), box);
        shade(ctx, box, [[0, 1], [0.5, 0]], true);
        shade(ctx, box, [[0, 0.35], [0.2, 0], [0.62, 0], [1, 1]]);
        withShadow(ctx, () => {
            const maxWidth = 560;
            drawText(ctx, tr("year.climber"), PAD, 184, { size: 30, family: MEDIUM, color: COLORS.gold, maxWidth });
            drawText(ctx, climber.name, PAD - 3, 286, { size: 108, family: TITLE, maxWidth, minSize: 48 });
            drawText(ctx, formatLpDiff(climber.lpDiff, tr), PAD, 374, { size: 76, family: TITLE, color: COLORS.gold, maxWidth });
            drawText(ctx, `${formatRank(climber.start)} → ${formatRank(climber.current)}`, PAD, 424, { size: 30, family: MEDIUM, maxWidth, minSize: 22 });
        });
    }
    drawHeader(ctx, guildName, year, tr);

    // Un titre par joueur, sur son champion le plus joué
    titles.forEach(({ player, key, vars }, i) => {
        const box = { x: PAD + (i % 2) * (CARD_W + GAP), y: cardsY + Math.floor(i / 2) * (CARD_H + GAP), w: CARD_W, h: CARD_H };
        drawCard(ctx, splashOf(player), box, [[0, 0.3], [0.3, 0], [0.5, 0.6], [0.82, 0.95], [1, 0.95]]);

        if (player.lpDiff != null) {
            const lp = formatLpDiff(player.lpDiff, tr);
            ctx.font = `30px ${MEDIUM}`;
            const width = ctx.measureText(clean(lp)).width + 24;
            roundedRectPath(ctx, box.x + CARD_W - 14 - width, box.y + 12, width, 42, 7);
            ctx.fillStyle = veil(0.88);
            ctx.fill();
            drawText(ctx, lp, box.x + CARD_W - 26, box.y + 43, { size: 30, family: MEDIUM, color: lpColor(player.lpDiff), align: "right" });
        }

        const x = box.x + 18;
        const maxWidth = CARD_W - 32;
        const text = tr(`year.titles.${key}.text`, vars.day ? { ...vars, day: formatDay(vars.day, tr) } : vars);
        drawText(ctx, tr(`year.titles.${key}.name`), x, box.y + 142, { size: 37, family: TITLE, maxWidth, minSize: 28 });
        drawText(ctx, player.name, x, box.y + 176, { size: 27, family: MEDIUM, maxWidth });
        drawText(ctx, text, x, box.y + 206, { size: 23, color: COLORS.soft, maxWidth, minSize: 18 });
    });

    // Totaux du serveur
    const total = (key) => players.reduce((sum, p) => sum + p[key], 0);
    const number = (n) => n.toLocaleString(tr.locale);
    const barY = canvas.height - BAR_H;
    ctx.fillStyle = COLORS.bar;
    ctx.fillRect(0, barY, W, BAR_H);
    drawNumbers(ctx, [
        [number(total("games")), "games"],
        [formatDuration(total("seconds"), tr), "played"],
        [number(total("kills")), "kills"],
        [number(total("deaths")), "deaths"],
    ], { y: barY + 62, columns: 4, size: 52, labelSize: 25, gap: 32 }, tr);
    drawText(ctx, formatSince(players, tr), PAD, canvas.height - 24, { size: 20, color: COLORS.muted });
    return canvas.toBuffer("image/png");
}

// ─── Affiche d'un joueur ──────────────────────────────────────────────────────
async function buildPosterImage({ player, guildName, year, tr }) {
    const H = 1396;
    const HERO = { x: 0, y: 0, w: W, h: 900 };
    const GAP = 16;
    const CARD_W = (W - 2 * PAD - 2 * GAP) / 3;

    const top = player.champions.slice(0, 3);
    const splashes = await loadSplashes(top.map((c) => c.key));

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, H);

    drawSplash(ctx, splashes.get(top[0].key), HERO);
    shade(ctx, HERO, [[0, 0.6], [0.14, 0], [0.42, 0], [0.76, 0.82], [1, 1]]);
    drawHeader(ctx, guildName, year, tr);

    withShadow(ctx, () => {
        drawText(ctx, player.name, PAD - 4, 648, { size: 146, family: TITLE, maxWidth: W - 2 * PAD, minSize: 60 });

        // Rang de départ → rang d'arrivée, pic en dessous, total de LP à droite
        let maxWidth = W - 2 * PAD;
        if (player.lpDiff != null) {
            maxWidth -= 24 + drawText(ctx, formatLpDiff(player.lpDiff, tr), W - PAD, 754, { size: 92, family: TITLE, color: lpColor(player.lpDiff), align: "right" });
        }
        const ranks = [player.start, player.current].filter(Boolean).map((r) => formatRank(r)).join(" → ");
        drawText(ctx, player.current ? ranks : tr("year.unranked"), PAD, 718, { size: 33, family: MEDIUM, maxWidth, minSize: 22 });
        if (player.current) drawText(ctx, formatPeak(player, tr), PAD, 754, { size: 25, color: COLORS.soft, maxWidth, minSize: 20 });
    });

    const number = (n) => n.toLocaleString(tr.locale);
    const percent = (wins, games) => tr("year.percent", { value: Math.round((wins / games) * 100) });
    drawNumbers(ctx, [
        [number(player.games), "games"],
        [formatDuration(player.seconds, tr), "played"],
        [percent(player.wins, player.games), "winrate"],
        [number(player.kills), "kills"],
        [number(player.deaths), "deaths"],
        [formatDuration(player.dead, tr), "dead"],
    ], { y: 892, columns: 3, rowH: 126, size: 66, labelSize: 26, gap: 36 }, tr);

    // Champions les plus joués
    top.forEach((champion, i) => {
        const box = { x: PAD + i * (CARD_W + GAP), y: 1096, w: CARD_W, h: 230 };
        drawCard(ctx, splashes.get(champion.key), box, [[0, 0], [0.35, 0], [1, 0.94]]);
        const maxWidth = CARD_W - 32;
        const games = tr("year.championGames", { count: champion.games });
        const wins = tr("year.championWins", { percent: percent(champion.wins, champion.games) });
        drawText(ctx, champion.name, box.x + 16, box.y + 182, { size: 33, family: TITLE, maxWidth, minSize: 24 });
        drawText(ctx, `${games}, ${wins}`, box.x + 16, box.y + 212, { size: 22, maxWidth, minSize: 18 });
    });

    drawText(ctx, formatSince([player], tr), PAD, H - 26, { size: 20, color: COLORS.muted });
    return canvas.toBuffer("image/png");
}

module.exports = { buildServerImage, buildPosterImage };
