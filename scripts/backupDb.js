// ─── Sauvegarde de la base (lancée chaque nuit par cron) ─────────────────────
// node scripts/backupDb.js <dossier> [base]
// Copie players.db sans arrêter le bot, la vérifie, puis garde les 7 dernières.
// Si la copie échoue ou est abîmée, les anciennes sauvegardes ne sont pas touchées.
//
// Restaurer : arrêter le bot, supprimer players.db-wal et players.db-shm,
// copier la sauvegarde à la place de players.db, relancer le bot.
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const KEEP = 7;
const NAME = /^players-\d{4}-\d{2}-\d{2}\.db$/;

async function main() {
    const [folder, source = path.join(__dirname, "..", "players.db")] = process.argv.slice(2);
    if (!folder) throw new Error("dossier de sauvegarde manquant");
    fs.mkdirSync(folder, { recursive: true });

    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
    const target = path.join(folder, `players-${date}.db`);
    const temp = `${target}.tmp`;
    fs.rmSync(temp, { force: true });

    try {
        const db = new Database(source, { readonly: true, fileMustExist: true });
        await db.backup(temp);
        db.close();

        const copy = new Database(temp);
        copy.pragma("journal_mode = DELETE"); // un seul fichier, sans -wal à côté
        const check = copy.pragma("integrity_check", { simple: true });
        const games = copy.prepare("SELECT COUNT(*) AS n FROM match_history").get().n;
        copy.close();
        if (check !== "ok") throw new Error(`copie abîmée : ${check}`);
        if (!games) throw new Error("copie sans aucune game");

        fs.renameSync(temp, target);
        const old = fs.readdirSync(folder).filter((f) => NAME.test(f)).sort().slice(0, -KEEP);
        for (const file of old) fs.rmSync(path.join(folder, file));
        console.log(`${new Date().toISOString()} OK ${path.basename(target)} (${games} games, ${old.length} ancienne(s) supprimée(s))`);
    } finally {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(temp + suffix, { force: true });
    }
}

main().catch((error) => {
    console.error(`${new Date().toISOString()} ECHEC ${error.message}`);
    process.exit(1);
});
