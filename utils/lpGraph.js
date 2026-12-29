const { createCanvas } = require("canvas");
require("./fonts"); // polices embarquées, avant tout canvas
const { getChampionKey } = require("./championUtils");
const { getRankOrder } = require("./rankUtils");
const { seasonAt } = require("./seasons");
const { getTranslatorForLanguage, DEFAULT_LANGUAGE } = require("./i18n");
const {
    TITLE, TEXT, MEDIUM, COLORS, RANK_COLORS, PAD,
    veil, drawText, drawParts, drawSplash, shade, withShadow, loadSplash, formatLpDiff, lpColor, rankParts,
} = require("./yearImages");

// ─── Graphique LP : une seule courbe sur un vrai axe de temps ─────────────────
const [W, H] = [1600, 1040];
const PLOT = { left: 250, right: W - PAD, top: 312, bottom: 868 };
const HEADER_H = 280;

const DAY = 86400000;
const SESSION_GAP = DAY / 6; // 4 h sans game = nouvelle session
const PAUSE_MIN = 14 * DAY; // pause en pointillés
const CUT_MIN = 30 * DAY;
const PAUSE_MAX_SHARE = 0.16; // une pause plus longue est raccourcie sur l'axe
const BIG_JUMP = 100; // bien plus que ce qu'une game peut donner ou coûter
const APEX = 8; // Master et plus : pas de division
const DIVISIONS = ["IV", "III", "II", "I"];
const TIERS = [null, "Iron", "Bronze", "Silver", "Gold", "Platinum", "Emerald", "Diamond", "Master"];
const TIMEZONE = "Europe/Paris";

const isRanked = (rank) => getRankOrder(rank).order > 0;
const scoreOf = (rank, lp) => getRankOrder(rank, lp ?? 0).totalScore;
const tierBase = (order) => order * 400 + 100; // score de la division IV à 0 LP

// LP connus seulement, sans remake. Saison de la dernière game : les rangs repartent
// de zéro à chaque saison, les mélanger écraserait la courbe
function fetchGames(playerId, limit) {
    if (!global.db) throw new Error("global.db non initialisé");
    const known = "player_id = ? AND is_remake = 0 AND lp_change IS NOT NULL";
    const latest = global.db.prepare(`SELECT MAX(game_creation) AS t FROM match_history WHERE ${known}`).get(playerId).t;
    const where = `${known} AND game_creation >= ${latest ? seasonAt(latest).start : 0}`;
    return {
        games: global.db.prepare(`
            SELECT rank_before, lp_before, rank_after, lp_after, win, lp_change, champion_name, game_creation AS t
            FROM match_history WHERE ${where} ORDER BY game_creation DESC LIMIT ?
        `).all(playerId, limit).reverse(),
        total: global.db.prepare(`SELECT COUNT(*) AS n FROM match_history WHERE ${where}`).get(playerId).n,
        // Toutes les games connues : une pause se mesure entre elles, même sans LP
        times: global.db.prepare("SELECT game_creation AS t FROM match_history WHERE player_id = ? ORDER BY t").all(playerId).map((g) => g.t),
    };
}

// ─── Données ──────────────────────────────────────────────────────────────────

// → états successifs { t, rank, lp, score }, le premier étant celui d'avant la première game classée
function buildStates(games) {
    const states = [];
    const add = (t, rank, lp, extra) => states.push({ t, rank, lp: lp ?? 0, score: scoreOf(rank, lp), ...extra });
    for (const game of games) {
        const previous = states.at(-1);
        if (isRanked(game.rank_before)) {
            const score = scoreOf(game.rank_before, game.lp_before);
            // LP perdus entre deux games : la seule preuve d'inactivité
            if (!previous || score !== previous.score) add(game.t - 1, game.rank_before, game.lp_before, { between: !!previous });
        }
        if (isRanked(game.rank_after)) add(game.t, game.rank_after, game.lp_after);
    }
    return states;
}

// Plus gros saut de LP qu'une seule game n'explique pas (chute, ou games non enregistrées)
function findJump(states, times) {
    let jump = null;
    for (let i = 1; i < states.length; i++) {
        const [from, to] = [states[i - 1], states[i]];
        const diff = to.score - from.score;
        if (Math.abs(diff) < BIG_JUMP || Math.abs(diff) <= Math.abs(jump?.diff ?? 0)) continue;
        // Début de saison accéléré : une victoire peut rapporter plus de 100 LP
        if (diff > 0 && !to.between && seasonAt(to.t).placements === 1) continue;
        const before = times.filter((t) => t < to.t - 1).at(-1) ?? from.t;
        jump = { from, to, diff, inactivity: diff < 0 && !!to.between, days: Math.floor((to.t - before) / DAY) };
    }
    return jump;
}

// Un point par session (la fin), plus les moments à montrer : 200 games restent une ligne nette
function simplify(states, keep) {
    return states.filter((s, i) => i === 0 || !states[i + 1] || states[i + 1].t - s.t > SESSION_GAP || keep.includes(s));
}

// ─── Échelles ─────────────────────────────────────────────────────────────────

// Temps réel, sauf les très longues pauses, raccourcies pour ne pas écraser le reste
function buildTimeScale(points) {
    const width = PLOT.right - PLOT.left;
    const start = points[0].t;
    const end = Math.max(points.at(-1).t, start + DAY);
    const pieces = [];
    for (let i = 1; i < points.length; i++) pieces.push({ from: points[i - 1].t, to: points[i].t, cut: false });
    if (points.at(-1).t < end) pieces.push({ from: points.at(-1).t, to: end, cut: false });

    let perMs;
    for (let changed = true; changed;) {
        changed = false;
        const cuts = pieces.filter((p) => p.cut).length;
        const real = pieces.reduce((sum, p) => sum + (p.cut ? 0 : p.to - p.from), 0);
        perMs = (width * (1 - cuts * PAUSE_MAX_SHARE)) / real;
        const longest = pieces.filter((p) => !p.cut && p.to - p.from >= CUT_MIN).sort((a, b) => b.to - b.from - (a.to - a.from))[0];
        if (longest && cuts < 3 && (longest.to - longest.from) * perMs > width * PAUSE_MAX_SHARE * 1.25) changed = longest.cut = true;
    }
    let x = PLOT.left;
    for (const piece of pieces) {
        piece.x = x;
        piece.w = piece.cut ? width * PAUSE_MAX_SHARE : (piece.to - piece.from) * perMs;
        x += piece.w;
    }
    const xOf = (t) => {
        const piece = pieces.find((p) => t <= p.to) ?? pieces.at(-1);
        return piece.x + ((t - piece.from) / (piece.to - piece.from || 1)) * piece.w;
    };
    return { xOf, perMs, start, end, cuts: pieces.filter((p) => p.cut) };
}

function buildLpScale(points) {
    const scores = points.map((p) => p.score);
    let [min, max] = [Math.min(...scores), Math.max(...scores)];
    const range = Math.max(120, max - min);
    // En haut, la place de l'étiquette du pic
    [min, max] = [min - range * 0.14, max + range * 0.26];
    return { min, max, yOf: (score) => PLOT.bottom - ((score - min) / (max - min)) * (PLOT.bottom - PLOT.top) };
}

// ─── Dessin ───────────────────────────────────────────────────────────────────

function alpha(hex, opacity) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${opacity})`;
}

function line(ctx, points, { color, width, dash = [] }) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.beginPath();
    points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
    ctx.setLineDash([]);
}

// Un nom par rang, et ses divisions en discret
// → hauteurs des frontières entre rangs
function drawRanks(ctx, { min, max, yOf }, states) {
    const borders = [];
    const best = states.reduce((a, b) => (b.score > a.score ? b : a));
    for (let order = 1; order <= APEX; order++) {
        const base = tierBase(order);
        const next = order === APEX ? Infinity : tierBase(order + 1);
        if (next <= min || base >= max) continue;
        const top = Math.max(PLOT.top, yOf(Math.min(next, max)));
        const bottom = Math.min(PLOT.bottom, yOf(Math.max(base, min)));
        // Rang jamais atteint, à peine visible au bord : rien à montrer
        if (bottom - top < 48 && !states.some((s) => s.score >= base && s.score < next)) continue;
        ctx.fillStyle = alpha(RANK_COLORS[order], 0.06);
        ctx.fillRect(PLOT.left, top, PLOT.right - PLOT.left, bottom - top);
        if (base > min) borders.push(bottom);
        if (base > min) line(ctx, [[PAD, bottom], [PLOT.right, bottom]], { color: alpha(RANK_COLORS[order], 0.45), width: 2 });

        if (bottom - top >= 34) {
            const reached = getRankOrder(best.rank).order;
            const name = order === APEX && reached > APEX ? `${TIERS[APEX]}+` : TIERS[order];
            drawText(ctx, name, PAD, (top + bottom) / 2 + 12, { size: 36, family: MEDIUM, color: RANK_COLORS[order], maxWidth: 145, minSize: 28 });
        }
        // Divisions ; au-dessus de Master, un repère tous les 100 LP
        const count = order === APEX ? Math.ceil((max - base) / 100) : 4;
        for (let i = 0; i < count; i++) {
            const y = yOf(base + i * 100);
            if (i > 0 && y < PLOT.bottom && y > PLOT.top) line(ctx, [[PLOT.left, y], [PLOT.right, y]], { color: "rgba(236, 230, 218, 0.07)", width: 1.5 });
            if (order === APEX) {
                if (i > 0 && y > PLOT.top + 14 && y < PLOT.bottom) drawText(ctx, `${i * 100}`, PLOT.left - 14, y + 9, { size: 28, color: COLORS.muted, align: "right" });
                continue;
            }
            const divTop = Math.max(PLOT.top, yOf(base + (i + 1) * 100));
            const divBottom = Math.min(PLOT.bottom, y);
            if (divBottom - divTop >= 28) drawText(ctx, DIVISIONS[i], PLOT.left - 14, (divTop + divBottom) / 2 + 9, { size: 28, color: COLORS.muted, align: "right" });
        }
    }
    return borders;
}

// Pause raccourcie : le fond s'interrompt et l'axe est coupé
function drawCuts(ctx, cuts) {
    for (const { x, w } of cuts) {
        ctx.fillStyle = veil(0.6);
        ctx.fillRect(x, PLOT.top, w, PLOT.bottom - PLOT.top);
        for (const shift of [-7, 7]) {
            const middle = x + w / 2 + shift;
            line(ctx, [[middle - 6, PLOT.bottom + 14], [middle + 6, PLOT.bottom - 14]], { color: COLORS.muted, width: 3 });
        }
    }
}

const dateText = (t, tr, options) => new Date(t).toLocaleDateString(tr.locale, { timeZone: TIMEZONE, ...options });
const shortDay = (t, tr) => dateText(t, tr, { day: "numeric", month: "short" });

function drawDates(ctx, { xOf, start, end, cuts }, tr) {
    const y = PLOT.bottom + 44;
    const style = { size: 33, color: COLORS.muted, align: "center" };
    const inCut = (x) => cuts.some((c) => x > c.x + 4 && x < c.x + c.w - 4);
    ctx.font = `${style.size}px ${TEXT}`;
    if (end - start > 45 * DAY) {
        // Le nom du mois, au milieu de sa part de l'axe
        const edges = [start];
        const month = new Date(start);
        month.setUTCHours(0, 0, 0, 0);
        month.setUTCDate(1);
        for (;;) {
            month.setUTCMonth(month.getUTCMonth() + 1);
            if (month.getTime() >= end) break;
            edges.push(month.getTime());
        }
        edges.push(end);
        for (let i = 0; i < edges.length - 1; i++) {
            let [from, to] = [xOf(edges[i]), xOf(edges[i + 1])];
            if (i > 0 && !inCut(from)) line(ctx, [[from, PLOT.bottom], [from, PLOT.bottom + 14]], { color: COLORS.muted, width: 2 });
            // Une pause raccourcie n'a pas de mois : seule la partie jouée compte
            for (const cut of cuts) {
                if (from >= cut.x && from < cut.x + cut.w) from = Math.min(to, cut.x + cut.w);
                if (to > cut.x && to <= cut.x + cut.w) to = Math.max(from, cut.x);
            }
            const middle = new Date((edges[i] + edges[i + 1]) / 2);
            const name = ["long", "short"].map((size) => dateText(middle, tr, { month: size })).find((text) => ctx.measureText(text).width + 6 <= to - from);
            if (name) drawText(ctx, name, (from + to) / 2, y, style);
        }
        return;
    }
    const step = [1, 2, 3, 5, 7, 10].find((days) => (end - start) / DAY / days <= 7) ?? 14;
    const noon = new Date(start);
    noon.setUTCHours(11, 0, 0, 0);
    for (let t = noon.getTime(); t <= end; t += step * DAY) {
        const x = xOf(t);
        if (t < start || x < PLOT.left + 40 || x > PLOT.right - 40 || inCut(x)) continue;
        line(ctx, [[x, PLOT.bottom], [x, PLOT.bottom + 14]], { color: COLORS.muted, width: 2 });
        drawText(ctx, shortDay(t, tr), x, y, style);
    }
}

// Découpe la courbe en morceaux : jeu (plein) et pause (pointillés).
// Sans game les LP ne bougent pas : la ligne reste plate puis repart à la game suivante.
function buildPath(points, { xOf, perMs }, { yOf }) {
    const solid = [[]];
    const pauses = [];
    points.forEach((point, i) => {
        const at = [xOf(point.t), yOf(point.score)];
        const previous = points[i - 1];
        if (previous) {
            const y = yOf(previous.score);
            const from = xOf(previous.t);
            const bend = Math.max(from, at[0] - Math.min(14, DAY * perMs));
            if (point.t - previous.t >= PAUSE_MIN) {
                pauses.push({ from, to: bend, y, days: Math.floor((point.t - previous.t) / DAY) });
                solid.push([[bend, y]]);
            } else if (bend > from) solid.at(-1).push([bend, y]);
        }
        solid.at(-1).push(at);
    });
    return { solid: solid.filter((part) => part.length > 1), pauses };
}

function drawCurve(ctx, { solid, pauses }, { min, max, yOf }) {
    // La couleur suit la hauteur : celle du rang traversé
    const color = ctx.createLinearGradient(0, PLOT.bottom, 0, PLOT.top);
    const position = (score) => Math.min(1, Math.max(0, (score - min) / (max - min)));
    const edge = 4 / (PLOT.bottom - PLOT.top); // à 0 LP, on est déjà dans le rang
    for (let order = 1; order <= APEX; order++) {
        const from = position(tierBase(order)) - (tierBase(order) > min ? edge : 0);
        const to = order === APEX ? 1 : position(tierBase(order + 1)) - edge;
        if (to <= 0 || from >= 1) continue;
        color.addColorStop(Math.max(0, from), RANK_COLORS[order]);
        color.addColorStop(Math.max(0, to), RANK_COLORS[order]);
    }
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const part of solid) line(ctx, part, { color, width: 7 });
    for (const { from, to, y } of pauses) line(ctx, [[from, y], [to, y]], { color, width: 4, dash: [1, 13] });
}

// ─── Étiquettes ───────────────────────────────────────────────────────────────

const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

// Essaie des places autour du point et garde la plus libre et la plus proche
function placeLabel(label, { w, h }, samples, taken, borders) {
    let best = null;
    const { x, y } = label;
    for (const gap of [22, 36, 50, 64, 80, 100, 124, 160, 200]) {
        const spots = [
            [x - w / 2, y - gap - h], [x - w * 0.15, y - gap - h], [x - w * 0.85, y - gap - h],
            [x - w / 2, y + gap], [x - w * 0.15, y + gap], [x - w * 0.85, y + gap],
            [x + gap, y - h / 2], [x - gap - w, y - h / 2],
        ];
        spots.forEach(([left, top], i) => {
            const box = {
                x: Math.min(PLOT.right - w - 8, Math.max(PLOT.left + 12, left)),
                y: Math.min(PLOT.bottom - h - 8, Math.max(PLOT.top + 6, top)), w, h,
            };
            const around = { x: box.x - 10, y: box.y - 8, w: w + 20, h: h + 16 };
            const hits = samples.filter(([px, py]) => px > around.x && px < around.x + around.w && py > around.y && py < around.y + around.h).length;
            const covered = taken.reduce((sum, other) => sum + overlap(around, other), 0);
            const crossed = borders.filter((border) => border > box.y - 2 && border < box.y + h + 4).length;
            const wrongSide = label.below ? i < 3 : i > 2 && i < 6;
            const moved = Math.abs(box.x - left) + Math.abs(box.y - top);
            const cost = hits * 120 + covered * 2 + crossed * 100 + gap * 1.3 + moved * 0.3 + (wrongSide ? 20 : 0) + (i > 5 ? 12 : 0);
            if (!best || cost < best.cost) best = { ...box, cost, gap };
        });
    }
    return best;
}

function drawLabels(ctx, labels, path, borders) {
    // Points le long de la courbe, pour que rien ne la recouvre
    const samples = [];
    for (const part of [...path.solid, ...path.pauses.map((p) => [[p.from, p.y], [p.to, p.y]])]) {
        for (let i = 1; i < part.length; i++) {
            const [[ax, ay], [bx, by]] = [part[i - 1], part[i]];
            const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 8));
            for (let k = 0; k <= steps; k++) samples.push([ax + ((bx - ax) * k) / steps, ay + ((by - ay) * k) / steps]);
        }
    }
    const taken = labels.filter((l) => l.dot).map((l) => ({ x: l.x - 14, y: l.y - 14, w: 28, h: 28 }));
    for (const label of labels) {
        const sizes = label.small ? [30, 30] : [38, 31];
        const width = (parts, size) => {
            ctx.font = `${size}px ${size > 30 ? MEDIUM : TEXT}`;
            return parts.reduce((sum, [text]) => sum + ctx.measureText(text).width, 0);
        };
        const widths = label.lines.map((parts, i) => width(parts, sizes[i]));
        const h = label.lines.length === 2 ? sizes[0] + 36 : sizes[0];
        const box = placeLabel(label, { w: Math.max(...widths), h }, samples, taken, borders);
        taken.push({ x: box.x - 12, y: box.y - 10, w: box.w + 24, h: box.h + 20 });
        const center = box.x + box.w / 2;
        // Étiquette éloignée : un trait fin la relie à son point
        if (label.dot && box.gap > 50) {
            const edgeY = box.y > label.y ? box.y - 4 : box.y + box.h + 6;
            const edgeX = Math.min(box.x + box.w - 10, Math.max(box.x + 10, label.x));
            line(ctx, [[label.x, label.y], [edgeX, edgeY]], { color: "rgba(236, 230, 218, 0.4)", width: 2 });
        }
        withShadow(ctx, () => label.lines.forEach((parts, i) => drawParts(ctx, parts, center - widths[i] / 2, box.y + sizes[0] - 6 + i * 36, {
            size: sizes[i], family: sizes[i] > 30 ? MEDIUM : TEXT, maxWidth: W, minSize: sizes[i],
        })));
    }
    for (const { x, y, color, dot } of labels) {
        if (!dot) continue;
        ctx.beginPath();
        ctx.arc(x, y, 12, 0, 2 * Math.PI);
        ctx.fillStyle = COLORS.background;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 8.5, 0, 2 * Math.PI);
        ctx.fillStyle = color;
        ctx.fill();
    }
}

// Début, pic, dernière game, et le grand saut de LP s'il y en a une
function buildLabels({ states, jump, peak, path, xOf, yOf, cuts, tr }) {
    const [first, last] = [states[0], states.at(-1)];
    const at = (state, lines, extra) => ({ x: xOf(state.t), y: yOf(state.score), color: RANK_COLORS[getRankOrder(state.rank).order], dot: true, lines, ...extra });
    const day = (state) => [[shortDay(state.t, tr), COLORS.soft]];
    const labels = [];
    if (peak !== first && peak !== last) labels.push(at(peak, [[[`${tr("graph.peak")} `, COLORS.text], ...rankParts(peak)], day(peak)]));
    const named = (state, key) => (state === peak ? [[`${tr("graph.peak")} `, COLORS.text], ...rankParts(state)] : [[tr(key), COLORS.text]]);
    labels.push(at(last, [named(last, "graph.last"), day(last)], { below: last !== peak, small: last !== peak }));
    labels.push(at(first, first === peak ? [named(first), day(first)] : [[[tr("graph.start"), COLORS.soft]]], { below: first !== peak, small: first !== peak }));
    if (jump) {
        const why = jump.inactivity ? tr("graph.inactivity") : jump.diff < 0 && jump.days >= 2 ? tr("graph.afterBreak", { days: jump.days }) : shortDay(jump.to.t, tr);
        labels.push({
            x: xOf(jump.to.t), y: (yOf(jump.from.score) + yOf(jump.to.score)) / 2,
            lines: [[[formatLpDiff(jump.diff, tr), lpColor(jump.diff)]], [[why, COLORS.soft]]],
        });
    }
    // La plus longue pause explique les pointillés ; une pause raccourcie dit toujours sa durée
    const longest = path.pauses.reduce((a, b) => (b.days > (a?.days ?? 0) ? b : a), null);
    for (const pause of path.pauses) {
        if (pause === longest || cuts.some((c) => c.x === pause.from)) labels.push({ x: (pause.from + pause.to) / 2, y: pause.y, small: true, lines: [[[tr("graph.breakDays", { days: pause.days }), COLORS.muted]]] });
    }
    return labels;
}

function drawHeader(ctx, { name, first, last, splash, tr }) {
    if (splash) {
        const box = { x: 560, y: 0, w: W - 560, h: HEADER_H };
        drawSplash(ctx, splash, box, 0.16);
        ctx.fillStyle = alpha(COLORS.background, 0.35);
        ctx.fillRect(box.x, box.y, box.w, box.h);
        shade(ctx, box, [[0, 1], [0.2, 0.9], [0.5, 0.1], [0.75, 0.5], [1, 0.9]], true);
        shade(ctx, box, [[0, 0.2], [0.4, 0], [1, 1]]);
    }
    const diff = last.score - first.score;
    const sameYear = new Date(first.t).getFullYear() === new Date(last.t).getFullYear();
    const options = { day: "numeric", month: "long", ...(!sameYear && { year: "numeric" }) };
    withShadow(ctx, () => {
        drawText(ctx, name, PAD - 3, 138, { size: 104, family: TITLE, maxWidth: 890, minSize: 56 });
        const progress = [...rankParts(first, COLORS.soft), [" → ", COLORS.muted], ...rankParts(last)];
        drawParts(ctx, progress, PAD, 214, { size: 50, family: MEDIUM, maxWidth: 1000, minSize: 36 });
        drawText(ctx, formatLpDiff(diff, tr), W - PAD, 138, { size: 104, family: TITLE, color: lpColor(diff), align: "right" });
        const since = tr("graph.since", { date: dateText(first.t, tr, options) });
        drawText(ctx, since, W - PAD, 212, { size: 36, family: MEDIUM, align: "right" });
    });
}

/**
 * @param {string|number} playerId
 * @param {number} [maxGames=200] nombre de games affichées
 * @param {{ tr?: Function }} [options] traducteur (langue du serveur, anglais par défaut)
 * @returns {Promise<Buffer>} image PNG
 */
async function generateLPGraph(playerId, maxGames = 200, { tr = getTranslatorForLanguage(DEFAULT_LANGUAGE) } = {}) {
    const { games, total, times } = fetchGames(playerId, maxGames);
    const states = buildStates(games);
    if (states.length < 2) throw new Error(tr("graph.notEnoughData"));
    const player = global.db.prepare("SELECT riot_id FROM players WHERE id = ?").get(playerId);

    const peak = states.reduce((best, s) => (s.score > best.score ? s : best));
    const low = states.reduce((worst, s) => (s.score < worst.score ? s : worst));
    const jump = findJump(states, times);
    const points = simplify(states, [peak, low, jump?.from, jump?.to]);
    const time = buildTimeScale(points);
    const scale = buildLpScale(points);
    const path = buildPath(points, time, scale);

    const played = new Map();
    for (const { champion_name: champion } of games) played.set(champion, (played.get(champion) ?? 0) + 1);
    const favourite = [...played].sort((a, b) => b[1] - a[1])[0][0];
    const splash = await loadSplash(getChampionKey(favourite));

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, W, H);
    drawHeader(ctx, { name: player.riot_id.split("#")[0], first: states[0], last: states.at(-1), splash, tr });
    const borders = drawRanks(ctx, scale, states);
    drawCuts(ctx, time.cuts);
    drawDates(ctx, time, tr);
    drawCurve(ctx, path, scale);
    drawLabels(ctx, buildLabels({ states, jump, peak, path, xOf: time.xOf, yOf: scale.yOf, cuts: time.cuts, tr }), path, borders);

    const wins = games.filter((g) => g.win).length;
    const summary = tr("graph.summary", { games: games.length, last: total > games.length, wins, percent: Math.round((wins / games.length) * 100) });
    drawText(ctx, summary, PAD, H - 40, { size: 40, family: MEDIUM, maxWidth: W - 2 * PAD, minSize: 30 });
    return canvas.toBuffer("image/png");
}

module.exports = { generateLPGraph };
