const { createCanvas } = require("canvas");
require("./fonts"); // police embarquée, avant tout canvas
const { getChampionIcon, getProfileIcon, roundedRectPath } = require("./thumbnailUtils");

// ─── Image de /records : une carte par record, sur deux colonnes ─────────────
// Discord réduit l'image de moitié environ : tailles de texte choisies pour
// rester lisibles une fois réduites.
//
// cards = [{ label, value, player, detail, championName | profileIconId }]
// (championName : record d'une game · profileIconId : série, photo de profil du joueur)

const W = 1000;
const PAD = 20;
const GAP = 14;
const CARD_W = (W - 2 * PAD - GAP) / 2;
const CARD_H = 142;
const ICON = 104;
const FONT = "Arimo, Arial, sans-serif";

const COLORS = {
    background: "#111318",
    card: "#1e2129",
    noIcon: "#3f4147",
    text: "#f2f3f5",
    muted: "#a3a9b5",
    value: "#f1c40f",
};

// Le canvas n'a pas toujours les espaces insécables (séparateur de milliers en français)
const clean = (text) => String(text).replace(/[\u00a0\u202f]/g, " ");

function drawText(ctx, text, x, y, maxWidth, font, color) {
    ctx.font = `${font} ${FONT}`;
    ctx.fillStyle = color;
    text = clean(text);
    if (ctx.measureText(text).width > maxWidth) {
        while (text.length > 1 && ctx.measureText(`${text}…`).width > maxWidth) text = text.slice(0, -1);
        text += "…";
    }
    ctx.fillText(text, x, y);
}

function drawCard(ctx, card, icon, x, y) {
    roundedRectPath(ctx, x, y, CARD_W, CARD_H, 14);
    ctx.fillStyle = COLORS.card;
    ctx.fill();

    const iconX = x + (CARD_H - ICON) / 2;
    const iconY = y + (CARD_H - ICON) / 2;
    ctx.save();
    roundedRectPath(ctx, iconX, iconY, ICON, ICON, 14);
    ctx.clip();
    if (icon) {
        ctx.drawImage(icon, iconX, iconY, ICON, ICON);
    } else {
        // Icône indisponible : première lettre du pseudo
        ctx.fillStyle = COLORS.noIcon;
        ctx.fillRect(iconX, iconY, ICON, ICON);
        ctx.textAlign = "center";
        drawText(ctx, card.player.slice(0, 1).toUpperCase(), iconX + ICON / 2, iconY + ICON / 2 + 16, ICON, "bold 46px", COLORS.muted);
        ctx.textAlign = "left";
    }
    ctx.restore();

    const textX = iconX + ICON + 20;
    const maxWidth = x + CARD_W - 14 - textX;
    drawText(ctx, card.label, textX, y + 34, maxWidth, "20px", COLORS.muted);
    drawText(ctx, card.value, textX, y + 71, maxWidth, "bold 36px", COLORS.value);
    drawText(ctx, card.player, textX, y + 100, maxWidth, "bold 23px", COLORS.text);
    drawText(ctx, card.detail, textX, y + 126, maxWidth, "20px", COLORS.muted);
}

async function buildRecordsImage(cards, patchVersion) {
    // Une icône manquante n'empêche pas l'image
    const icons = await Promise.all(cards.map(async (card) => {
        try {
            if (card.championName) return await getChampionIcon(card.championName, patchVersion);
            if (card.profileIconId != null) return await getProfileIcon(card.profileIconId, patchVersion);
        } catch { /* icône indisponible : première lettre du pseudo */ }
        return null;
    }));

    const rows = Math.ceil(cards.length / 2);
    const canvas = createCanvas(W, 2 * PAD + rows * CARD_H + (rows - 1) * GAP);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    cards.forEach((card, i) => {
        drawCard(ctx, card, icons[i], PAD + (i % 2) * (CARD_W + GAP), PAD + Math.floor(i / 2) * (CARD_H + GAP));
    });
    return canvas.toBuffer("image/png");
}

module.exports = { buildRecordsImage };
