const { createCanvas } = require("canvas");
require("./fonts"); // polices embarquées, avant tout canvas
const { getProfileIcon, roundedRectPath } = require("./thumbnailUtils");
const { TITLE, TEXT, MEDIUM, COLORS, PAD, drawText, drawSplash, shade, withShadow, loadSplash } = require("./yearImages");

// ─── Image de /records : la gloire à gauche, la honte à droite ───────────────
// Même style que le bilan de l'année. Premier record de chaque côté en grand,
// avec son champion ; les autres en liste.
//
// La game la plus longue va à gauche si elle est gagnée, à droite si elle est perdue.
// Les séries restent toujours en dernière ligne.
//
// cards = [{ key, win, label, value, player, detail, championName | profileIconId }]
// (championName : record d'une game · profileIconId : série, photo de profil du joueur)
const [W, H] = [1600, 1040];
const ROW_H = 112;
const FACE = 76;
const LIST_BOTTOM = 990;
const SIDES = [
    { title: "glory", color: COLORS.gold, x: 0, w: 770, left: PAD, right: 760, keys: ["bestScore", "kills", "damage", "vision", "duration", "winStreak"] },
    { title: "shame", color: COLORS.down, x: 810, w: 790, left: 830, right: W - PAD, keys: ["deaths", "timeDead", "questionPings", "worstScore", "duration", "lossStreak"] },
];

// Une image indisponible n'empêche pas les records
async function loadPicture(card, patchVersion) {
    if (card.championName) return loadSplash(card.championName);
    if (card.profileIconId == null) return null;
    return getProfileIcon(card.profileIconId, patchVersion).catch(() => null);
}

// Visage du champion (haut du splash art, au centre) ou photo de profil entière
function drawFace(ctx, card, picture, x, y) {
    ctx.save();
    roundedRectPath(ctx, x, y, FACE, FACE, 12);
    ctx.clip();
    if (picture && card.championName) {
        const side = picture.height * 0.56;
        ctx.drawImage(picture, (picture.width - side) / 2, picture.height * 0.03, side, side, x, y, FACE, FACE);
    } else {
        drawSplash(ctx, picture, { x, y, w: FACE, h: FACE });
    }
    ctx.restore();
}

function drawHero(ctx, { title, color, x, w, left, right }, card, picture, h, tr) {
    const box = { x, y: 0, w, h };
    drawSplash(ctx, picture, box, 0.08);
    shade(ctx, box, [[0, 0.45], [0.25, 0.05], [0.5, 0.25], [1, 1]]);
    shade(ctx, box, [[0, 1], [0.3, 0], [0.75, 0], [1, 1]], true);
    withShadow(ctx, () => {
        drawText(ctx, tr(`records.image.${title}`), left, 94, { size: 64, family: TITLE, color });
        drawText(ctx, card.label, left, h - 160, { size: 32, family: MEDIUM });
        const x2 = left + 23 + drawText(ctx, card.value, left - 3, h - 62, { size: 104, family: TITLE, color, maxWidth: 440, minSize: 64 });
        drawText(ctx, card.player, x2, h - 96, { size: 46, family: TITLE, maxWidth: right - x2, minSize: 24 });
        drawText(ctx, card.detail, x2, h - 60, { size: 28, color: COLORS.soft, maxWidth: right - x2, minSize: 20 });
    });
}

function drawRow(ctx, { color, left, right }, card, picture, y) {
    const middle = y + ROW_H / 2;
    ctx.fillStyle = COLORS.line;
    ctx.fillRect(left, y, right - left, 1);
    drawFace(ctx, card, picture, left, middle - FACE / 2);
    const valueWidth = drawText(ctx, card.value, right, middle + 15, { size: 44, family: TITLE, color, align: "right" });
    const x = left + FACE + 20;
    const maxWidth = right - valueWidth - 20 - x;
    drawText(ctx, card.label, x, middle - 7, { size: 30, family: MEDIUM, maxWidth, minSize: 22 });
    drawText(ctx, `${card.player}, ${card.detail}`, x, middle + 27, { size: 26, family: TEXT, color: COLORS.muted, maxWidth, minSize: 20 });
}

async function buildRecordsImage({ cards, footer }, patchVersion, tr) {
    const pictures = new Map(await Promise.all(cards.map(async (card) => [card, await loadPicture(card, patchVersion)])));
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, H);

    for (const side of SIDES) {
        // Un record peut manquer sur un serveur qui débute
        const [hero, ...rows] = side.keys
            .map((key) => cards.find((card) => card.key === key))
            .filter((card) => card && (card.key !== "duration" || card.win === (side.title === "glory")));
        if (!hero) continue;
        const heroH = LIST_BOTTOM - rows.length * ROW_H;
        drawHero(ctx, side, hero, pictures.get(hero), heroH, tr);
        rows.forEach((card, i) => drawRow(ctx, side, card, pictures.get(card), heroH + i * ROW_H));
    }
    drawText(ctx, footer, PAD, 1022, { size: 22, color: COLORS.muted, maxWidth: W - 2 * PAD, minSize: 18 });
    return canvas.toBuffer("image/png");
}

module.exports = { buildRecordsImage };
