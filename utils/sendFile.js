const axios = require("axios");
const FormData = require("form-data");

// ─── Réponse différée avec une image, envoyée via axios (contourne undici) ───
// embed : null pour envoyer l'image seule
// components : lignes de boutons à joindre (ActionRowBuilder), facultatif
async function sendFileViaAxios(interaction, embed, imageBuffer, filename, components = []) {
    const form = new FormData();
    form.append('payload_json', JSON.stringify({
        embeds: embed ? [embed.toJSON()] : [],
        components: components.map((row) => row.toJSON()),
    }));
    form.append('files[0]', imageBuffer, filename);

    const url = `https://discord.com/api/v10/webhooks/${interaction.client.user.id}/${interaction.token}/messages/@original`;

    return axios.patch(url, form, {
        headers: form.getHeaders(),
        timeout: 15000,
    });
}

module.exports = { sendFileViaAxios };
