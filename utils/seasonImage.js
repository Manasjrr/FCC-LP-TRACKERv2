const { createCanvas } = require("canvas");
const { roundedRectPath } = require("./thumbnailUtils");
const { getRankOrder } = require("./rankUtils");
const {
    TITLE, MEDIUM, COLORS, PAD,
    drawText, drawParts, drawSplash, drawFace, drawGuildName, shade, withShadow, loadSplashes,
    formatPlayerLp, formatSince, lpColor, rankParts,
} = require("./yearImages");

// ─── Classement final d'une saison ────────────────────────────────────────────
// À gauche le premier du serveur, à droite tous les joueurs par rang
const W = 1600;
const HERO_W = 700;
const LIST_X = 740;
const LIST_W = W - LIST_X - PAD;
const LIST_Y = 60;
const FACE = 76;

const scoreOf = ({ current }) => getRankOrder(current.rank, current.lp).totalScore;

// D'où partent les LP affichés : rang final de la saison d'avant, sinon premier rang connu
function startParts({ start, lpSeason, lpEstimated }, tr) {
    if (!start) return [];
    const [before, after] = (lpSeason ? tr("season.previous", { season: lpSeason, rank: "|" }) : tr("season.start", { rank: "|" })).split("|");
    // Départ estimé : le rang seul, les LP seraient trop précis
    const rank = lpEstimated ? [["≈ ", COLORS.soft], rankParts(start)[0]] : rankParts(start, COLORS.soft);
    return [[before, COLORS.soft], ...rank, [after, COLORS.soft]];
}

// players : stats de getYearStats, tous classés
async function buildSeasonImage({ players, guildName, season, tr }) {
    const ranking = [...players].sort((a, b) => scoreOf(b) - scoreOf(a));
    const rowH = Math.min(150, Math.max(96, 920 / ranking.length));
    const H = Math.max(1040, Math.round(LIST_Y + ranking.length * rowH + PAD));
    const splashes = await loadSplashes(ranking.map((p) => p.champions[0].key));
    const splashOf = (player) => splashes.get(player.champions[0].key);
    const [first] = ranking;

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, H);

    const hero = { x: 0, y: 80, w: HERO_W, h: 960 };
    drawSplash(ctx, splashOf(first), hero);
    shade(ctx, hero, [[0, 1], [0.2, 0], [0.42, 0], [0.68, 0.8], [1, 1]]);
    shade(ctx, hero, [[0, 0], [0.7, 0], [1, 1]], true);
    drawGuildName(ctx, guildName, 560);
    withShadow(ctx, () => {
        const maxWidth = 600;
        drawText(ctx, tr("season.title", { season }), PAD, 140, { size: 32, family: MEDIUM });
        drawText(ctx, tr("season.first"), PAD, 756, { size: 36, family: MEDIUM, color: COLORS.gold, maxWidth });
        drawText(ctx, first.name, PAD - 3, 864, { size: 116, family: TITLE, maxWidth, minSize: 48 });
        drawParts(ctx, rankParts(first.current), PAD, 948, { size: 64, family: TITLE, maxWidth, minSize: 40 });
    });

    ranking.forEach((player, i) => {
        const y = LIST_Y + i * rowH;
        const middle = y + rowH / 2;
        if (i) {
            ctx.fillStyle = COLORS.line;
            ctx.fillRect(LIST_X, Math.round(y), LIST_W, 1);
        }
        drawText(ctx, String(i + 1), LIST_X + 22, middle + 15, { size: 42, family: TITLE, color: i ? COLORS.muted : COLORS.gold, align: "center" });

        const faceX = LIST_X + 62;
        ctx.save();
        roundedRectPath(ctx, faceX, middle - FACE / 2, FACE, FACE, 12);
        ctx.clip();
        drawFace(ctx, splashOf(player), { x: faceX, y: middle - FACE / 2, w: FACE, h: FACE });
        ctx.restore();

        const x = faceX + FACE + 24;
        let maxWidth = W - PAD - x;
        if (player.lpDiff != null) {
            maxWidth -= 24 + drawText(ctx, formatPlayerLp(player, tr), W - PAD, middle + 13, { size: 38, family: TITLE, color: lpColor(player.lpDiff), align: "right" });
        }
        const nameWidth = drawText(ctx, player.name, x, middle - 5, { size: 36, family: TITLE, maxWidth: maxWidth * 0.56, minSize: 24 });
        drawParts(ctx, rankParts(player.current), x + nameWidth + 16, middle - 5, { size: 30, family: MEDIUM, maxWidth: maxWidth - nameWidth - 16, minSize: 20 });
        drawParts(ctx, startParts(player, tr), x, middle + 31, { size: 27, maxWidth, minSize: 20 });
    });
    drawText(ctx, formatSince(players, tr), LIST_X, H - 26, { size: 22, color: COLORS.muted, maxWidth: LIST_W, minSize: 18 });
    return canvas.toBuffer("image/png");
}

module.exports = { buildSeasonImage };
