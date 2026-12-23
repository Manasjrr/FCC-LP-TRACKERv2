const axios = require("axios");
const { createCanvas, loadImage } = require("canvas");
require("./fonts"); // polices embarquées, avant tout canvas
const { getChampionIcon, getProfileIcon, roundedRectPath } = require("./thumbnailUtils");
const { getCenteredSplashUrl } = require("./championUtils");
const { getRankOrder } = require("./rankUtils");
const { assignTitles } = require("./yearStats");

// ─── Images du bilan de l'année : serveur (un titre par joueur) et affiche d'un joueur ───
const W = 1000;
const TEXT = "Arimo, Arial, sans-serif";
const DISPLAY = "Anton, Arimo, Arial, sans-serif";

const COLORS = {
    background: "#111318",
    poster: "#0c0d12",
    card: "#1e2129",
    climber: "#2a2618",
    noIcon: "#3f4147",
    text: "#f2f3f5",
    muted: "#a3a9b5",
    gold: "#f1c40f",
    up: "#2ecc71",
    down: "#e74c3c",
};

// Le canvas n'a pas toujours les espaces insécables (séparateur de milliers en français)
const clean = (text) => String(text).replace(/[\u00a0\u202f]/g, " ");

function fit(ctx, text, maxWidth) {
    text = clean(text);
    if (ctx.measureText(text).width <= maxWidth) return text;
    while (text.length > 1 && ctx.measureText(`${text}…`).width > maxWidth) text = text.slice(0, -1);
    return `${text}…`;
}

// → largeur du texte dessiné
function drawText(ctx, text, x, y, { font, color = COLORS.text, align = "left", maxWidth = W }) {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    text = fit(ctx, text, maxWidth);
    ctx.fillText(text, x, y);
    ctx.textAlign = "left";
    return ctx.measureText(text).width;
}

// Texte sur 2 lignes au plus
function wrap(ctx, text, maxWidth) {
    const lines = [""];
    for (const word of clean(text).split(" ")) {
        const line = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
        if (lines.length < 2 && lines.at(-1) && ctx.measureText(line).width > maxWidth) lines.push(word);
        else lines[lines.length - 1] = line;
    }
    return lines.map((line) => fit(ctx, line, maxWidth));
}

function drawIcon(ctx, icon, fallback, x, y, size, radius) {
    ctx.save();
    roundedRectPath(ctx, x, y, size, size, radius);
    ctx.clip();
    if (icon) {
        ctx.drawImage(icon, x, y, size, size);
    } else {
        ctx.fillStyle = COLORS.noIcon;
        ctx.fillRect(x, y, size, size);
        drawText(ctx, fallback.slice(0, 1).toUpperCase(), x + size / 2, y + size * 0.66, {
            font: `bold ${Math.round(size * 0.45)}px ${TEXT}`, color: COLORS.muted, align: "center",
        });
    }
    ctx.restore();
}

// Une image indisponible n'empêche pas le bilan
const orNull = (promise) => promise.catch(() => null);
const profileIcon = (player, patchVersion) =>
    (player.icon == null ? null : orNull(getProfileIcon(player.icon, patchVersion)));

function formatDuration(seconds, tr) {
    const hours = Math.floor(seconds / 3600);
    if (hours > 0 && hours < 10) return tr("year.hoursMinutes", { hours, minutes: String(Math.floor((seconds % 3600) / 60)).padStart(2, "0") });
    return hours ? tr("year.hours", { count: hours.toLocaleString(tr.locale) }) : tr("year.minutes", { count: Math.floor(seconds / 60) });
}

// 372 → "+372 LP"
const formatLpDiff = (diff, tr) => `${diff > 0 ? "+" : diff < 0 ? "-" : ""}${Math.abs(diff).toLocaleString(tr.locale)} LP`;
const lpColor = (diff) => (diff > 0 ? COLORS.up : diff < 0 ? COLORS.down : COLORS.muted);

const formatDay = (date, tr) => new Date(date).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" });

function formatSince(players, tr) {
    const first = Math.min(...players.map((p) => p.firstGame));
    return tr("year.since", {
        date: new Date(first).toLocaleDateString(tr.locale, { timeZone: "Europe/Paris", day: "numeric", month: "long", year: "numeric" }),
    });
}

function drawClimber(ctx, player, icon, { x, y, w, h }, tr) {
    roundedRectPath(ctx, x, y, w, h, 14);
    ctx.fillStyle = COLORS.climber;
    ctx.fill();
    // Contour entièrement à l'intérieur du bandeau
    roundedRectPath(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 13);
    ctx.lineWidth = 3;
    ctx.strokeStyle = COLORS.gold;
    ctx.stroke();

    drawIcon(ctx, icon, player.name, x + 18, y + 21, 99, 14);
    const diffWidth = drawText(ctx, formatLpDiff(player.lpDiff, tr), x + w - 28, y + 101, {
        font: `80px ${DISPLAY}`, color: COLORS.up, align: "right",
    });
    const textX = x + 135;
    const maxWidth = w - 135 - 28 - diffWidth - 24;
    drawText(ctx, tr("year.climber"), textX, y + 40, { font: `bold 21px ${TEXT}`, color: COLORS.gold, maxWidth });
    drawText(ctx, player.name, textX, y + 78, { font: `bold 34px ${TEXT}`, maxWidth });
    drawText(ctx, `${formatRank(player.start)} → ${formatRank(player.current)}`, textX, y + 110, { font: `21px ${TEXT}`, color: COLORS.muted, maxWidth });
}

// ─── Bilan du serveur ─────────────────────────────────────────────────────────
async function buildServerImage({ players, guildName, year, tr, patchVersion }) {
    const PAD = 26;
    const GAP = 14;
    const TOP_Y = 288;
    const ROW_H = 141;
    const COL_W = (W - 2 * PAD - GAP) / 2;

    const titles = assignTitles(players);
    // Plus gros gain de LP de l'année : bandeau au-dessus des titres
    const climber = players.reduce((best, p) => (p.lpDiff > (best?.lpDiff ?? 0) ? p : best), null);
    const ROWS_Y = TOP_Y + (climber ? ROW_H + GAP : 0);
    const icons = await Promise.all(players.map((p) => profileIcon(p, patchVersion)));

    const rows = Math.ceil(titles.length / 2);
    const canvas = createCanvas(W, ROWS_Y + rows * (ROW_H + GAP) + 44);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, canvas.height);

    drawText(ctx, guildName, PAD, 104, { font: `64px ${DISPLAY}`, maxWidth: 700 });
    drawText(ctx, tr("year.title", { year }), W - PAD, 104, { font: `bold 26px ${TEXT}`, color: COLORS.muted, align: "right" });

    // Totaux du serveur
    const total = (key) => players.reduce((sum, p) => sum + p[key], 0);
    const number = (n) => n.toLocaleString(tr.locale);
    const totals = [
        [number(total("games")), "games"],
        [formatDuration(total("seconds"), tr), "played"],
        [number(total("kills")), "kills"],
        [number(total("deaths")), "deaths"],
    ];
    const boxW = (W - 2 * PAD - 3 * GAP) / 4;
    totals.forEach(([value, key], i) => {
        const x = PAD + i * (boxW + GAP);
        roundedRectPath(ctx, x, 142, boxW, 124, 14);
        ctx.fillStyle = COLORS.card;
        ctx.fill();
        drawText(ctx, value, x + 20, 212, { font: `56px ${DISPLAY}`, color: COLORS.gold, maxWidth: boxW - 40 });
        drawText(ctx, tr(`year.labels.${key}`), x + 20, 245, { font: `20px ${TEXT}`, color: COLORS.muted, maxWidth: boxW - 40 });
    });

    if (climber) drawClimber(ctx, climber, icons[players.indexOf(climber)], { x: PAD, y: TOP_Y, w: W - 2 * PAD, h: ROW_H }, tr);

    // Un titre par joueur
    titles.forEach(({ player, key, vars }, i) => {
        const x = PAD + (i % 2) * (COL_W + GAP);
        const y = ROWS_Y + Math.floor(i / 2) * (ROW_H + GAP);
        roundedRectPath(ctx, x, y, COL_W, ROW_H, 14);
        ctx.fillStyle = COLORS.card;
        ctx.fill();
        drawIcon(ctx, icons[i], player.name, x + 18, y + 21, 99, 14);

        const textX = x + 135;
        const maxWidth = COL_W - 135 - 14;
        const text = tr(`year.titles.${key}.text`, vars.day ? { ...vars, day: formatDay(vars.day, tr) } : vars);
        ctx.font = `18px ${TEXT}`;
        const lines = wrap(ctx, text, maxWidth);
        const top = y + (lines.length > 1 ? 42 : 53); // bloc centré en hauteur
        drawText(ctx, tr(`year.titles.${key}.name`), textX, top, { font: `bold 28px ${TEXT}`, color: COLORS.gold, maxWidth });
        const nameWidth = drawText(ctx, player.name, textX, top + 29, { font: `bold 21px ${TEXT}`, maxWidth: maxWidth - 100 });
        if (player.lpDiff != null) {
            drawText(ctx, formatLpDiff(player.lpDiff, tr), textX + nameWidth + 12, top + 29, { font: `bold 19px ${TEXT}`, color: lpColor(player.lpDiff), maxWidth: 100 });
        }
        lines.forEach((line, j) => drawText(ctx, line, textX, top + 55 + j * 23, { font: `18px ${TEXT}`, color: COLORS.muted, maxWidth }));
    });

    drawText(ctx, formatSince(players, tr), W / 2, canvas.height - 24, { font: `18px ${TEXT}`, color: COLORS.muted, align: "center" });
    return canvas.toBuffer("image/png");
}

// ─── Affiche d'un joueur ──────────────────────────────────────────────────────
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

async function loadSplash(championKey) {
    const res = await axios.get(getCenteredSplashUrl(championKey), { responseType: "arraybuffer", timeout: 8000 });
    return loadImage(Buffer.from(res.data));
}

async function buildPosterImage({ player, guildName, year, tr, patchVersion }) {
    const H = 1134;
    const PAD = 50;
    const SPLASH_H = 760;
    const COL_W = (W - 2 * PAD) / 3;

    const top = player.champions.slice(0, 3);
    const [splash, ...icons] = await Promise.all([
        orNull(loadSplash(top[0].key)),
        ...top.map((c) => orNull(getChampionIcon(c.key, patchVersion))),
    ]);

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.poster;
    ctx.fillRect(0, 0, W, H);

    // Splash art : remplit la zone, champion au centre (image déjà centrée par Riot)
    if (splash) {
        const scale = Math.max(W / splash.width, SPLASH_H / splash.height);
        ctx.drawImage(splash, (W - splash.width * scale) / 2, 0, splash.width * scale, splash.height * scale);
        ctx.fillStyle = COLORS.poster;
        ctx.fillRect(0, SPLASH_H, W, H - SPLASH_H);
    }
    const shade = (y0, y1, from, to) => {
        const gradient = ctx.createLinearGradient(0, y0, 0, y1);
        gradient.addColorStop(0, `rgba(12, 13, 18, ${from})`);
        gradient.addColorStop(1, `rgba(12, 13, 18, ${to})`);
        ctx.fillStyle = gradient;
        ctx.fillRect(0, y0, W, y1 - y0);
    };
    shade(0, 110, 0.6, 0);
    shade(300, SPLASH_H, 0, 1);

    ctx.shadowColor = "rgba(0, 0, 0, 0.9)";
    ctx.shadowBlur = 12;
    drawText(ctx, guildName, PAD, 68, { font: `bold 26px ${TEXT}`, maxWidth: 600 });
    drawText(ctx, tr("year.title", { year }), W - PAD, 68, { font: `bold 26px ${TEXT}`, align: "right" });

    // Pseudo : le plus grand possible sur une ligne
    let size = 150;
    for (; size > 60; size -= 5) {
        ctx.font = `${size}px ${DISPLAY}`;
        if (ctx.measureText(player.name).width <= W - 2 * PAD) break;
    }
    drawText(ctx, player.name, PAD - 3, 540, { font: `${size}px ${DISPLAY}`, maxWidth: W - 2 * PAD });

    // Rang de départ → rang d'arrivée, total de LP à droite, pic en dessous
    let ranksWidth = W - 2 * PAD;
    if (player.lpDiff != null) {
        ranksWidth -= 24 + drawText(ctx, formatLpDiff(player.lpDiff, tr), W - PAD, 632, {
            font: `64px ${DISPLAY}`, color: lpColor(player.lpDiff), align: "right",
        });
    }
    if (player.current) {
        const ranks = [player.start, player.current].filter(Boolean).map((r) => formatRank(r)).join(" → ");
        let rankSize = 34;
        do ctx.font = `bold ${rankSize}px ${TEXT}`;
        while (ctx.measureText(ranks).width > ranksWidth && --rankSize > 24);
        drawText(ctx, ranks, PAD, 598, { font: `bold ${rankSize}px ${TEXT}`, color: COLORS.gold, maxWidth: ranksWidth });
        drawText(ctx, formatPeak(player, tr), PAD, 633, { font: `bold 23px ${TEXT}`, maxWidth: ranksWidth });
    } else {
        drawText(ctx, tr("year.unranked"), PAD, 598, { font: `bold 34px ${TEXT}`, color: COLORS.gold });
    }
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;

    ctx.fillStyle = COLORS.gold;
    ctx.fillRect(PAD, 662, W - 2 * PAD, 4);

    const number = (n) => n.toLocaleString(tr.locale);
    const percent = (wins, games) => tr("year.percent", { value: Math.round((wins / games) * 100) });
    [
        [number(player.games), "games"],
        [formatDuration(player.seconds, tr), "played"],
        [percent(player.wins, player.games), "winrate"],
        [number(player.kills), "kills"],
        [number(player.deaths), "deaths"],
        [formatDuration(player.dead, tr), "dead"],
    ].forEach(([value, key], i) => {
        const x = PAD + (i % 3) * COL_W;
        const y = 772 + Math.floor(i / 3) * 131;
        drawText(ctx, value, x, y, { font: `72px ${DISPLAY}`, maxWidth: COL_W - 20 });
        drawText(ctx, tr(`year.labels.${key}`), x, y + 30, { font: `21px ${TEXT}`, color: COLORS.muted, maxWidth: COL_W - 20 });
    });

    top.forEach((champion, i) => {
        const x = PAD + i * COL_W;
        drawIcon(ctx, icons[i], champion.name, x, 970, 80, 12);
        const maxWidth = COL_W - 80 - 24;
        drawText(ctx, champion.name, x + 94, 994, { font: `bold 24px ${TEXT}`, maxWidth });
        drawText(ctx, tr("year.championGames", { count: champion.games }), x + 94, 1021, { font: `20px ${TEXT}`, color: COLORS.muted, maxWidth });
        drawText(ctx, tr("year.championWins", { percent: percent(champion.wins, champion.games) }), x + 94, 1046, { font: `20px ${TEXT}`, color: COLORS.muted, maxWidth });
    });

    drawText(ctx, formatSince([player], tr), PAD, H - 30, { font: `18px ${TEXT}`, color: COLORS.muted });
    return canvas.toBuffer("image/png");
}

module.exports = { buildServerImage, buildPosterImage };
