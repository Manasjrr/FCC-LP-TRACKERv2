// ─── Salon des récaps d'un serveur ───────────────────────────────────────────
// Le salon de notifications le plus utilisé, sinon un salon où le bot peut écrire
function findRecapChannel(guild) {
    const channelUsage = global.db.prepare(`
        SELECT channel_id, COUNT(*) AS usage_count
        FROM player_guilds
        WHERE guild_id = ? AND active = 1 AND channel_id IS NOT NULL
        GROUP BY channel_id
        ORDER BY usage_count DESC
    `).all(guild.id);

    for (const { channel_id } of channelUsage) {
        const ch = guild.channels.cache.get(channel_id);
        if (ch?.permissionsFor(guild.members.me)?.has(['SendMessages', 'EmbedLinks'])) {
            return ch;
        }
    }

    // Fallback si aucun canal de monitoring trouvé
    const fallbackNames = ['lol', 'league', 'league-of-legends', 'gaming', 'general', 'général', 'main'];
    return guild.channels.cache.find(ch =>
        ch.type === 0
        && fallbackNames.includes(ch.name.toLowerCase())
        && ch.permissionsFor(guild.members.me)?.has(['SendMessages', 'EmbedLinks'])
    ) ?? guild.channels.cache.find(ch =>
        ch.type === 0
        && ch.permissionsFor(guild.members.me)?.has(['SendMessages', 'EmbedLinks'])
    ) ?? null;
}

module.exports = { findRecapChannel };
