const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { COLOR } = require('../lib/musicFormat');
const { clip } = require('../lib/respond');

/**
 * !serverinfo — the server and the bot's stay in it, including how long
 * MockBot has been a member (the "server uptime" people usually mean: time
 * since the guild was created, plus the bot's own join age and process
 * uptime, each with a self-updating Discord timestamp).
 */
module.exports = {
    name: 'serverinfo',
    aliases: ['si', 'guildinfo', 'serveruptime'],
    description: 'Server details: creation, boosts, counts, moderation, and how long the bot has been here',
    usage: 'serverinfo',
    category: 'utility',
    data: new SlashCommandBuilder().setName('serverinfo').setDescription('Show server stats and how long the bot has been a member'),

    async execute(ctx) {
        const g = ctx.guild;
        const owner = await g.fetchOwner().catch(() => null);
        const counts = {
            members: g.memberCount,
            humans: g.memberCount - g.members.cache.filter(m => m.user?.bot).size,
            bots: g.members.cache.filter(m => m.user?.bot).size,
        };
        const channels = [...g.channels.cache.values()];
        const byType = t => channels.filter(c => c.type === t).length;
        const icon = g.iconURL({ size: 256 });
        const ts = ms => `<t:${Math.floor(ms / 1000)}:f> · <t:${Math.floor(ms / 1000)}:R>`;

        const embed = new EmbedBuilder()
            .setColor(COLOR.accent)
            .setTitle(`🏛️ ${clip(g.name, 200)}`)
            .setThumbnail(icon)
            .addFields(
                { name: 'ID', value: `\`${g.id}\``, inline: true },
                { name: 'Owner', value: owner ? `<@${owner.id}>` : 'unknown', inline: true },
                { name: 'Created', value: ts(g.createdTimestamp), inline: false },
                { name: 'MockBot joined', value: ts(g.members.me?.joinedTimestamp ?? Date.now()), inline: false },
                { name: 'Members', value: `${counts.members} (~${counts.humans} humans, ${counts.bots} bots, cached)`, inline: true },
                { name: 'Channels', value: `${channels.length} (${byType(0)} text, ${byType(2)} voice, ${byType(10)} forums, ${byType(11)} threads…)`, inline: true },
                { name: 'Roles', value: String(g.roles.cache.size), inline: true },
                { name: 'Boosts', value: `tier ${g.premiumTier} · ${g.premiumSubscriptionCount ?? 0} boosts`, inline: true },
                { name: 'Explicit content', value: String(g.explicitContentFilter ?? 'unknown'), inline: true },
                { name: 'Verification', value: String(g.verificationSystemChannel ? `level ${g.verificationLevel} (${g.verificationSystemChannel})` : `level ${g.verificationLevel}`), inline: true },
            );
        if (g.description) embed.setDescription(clip(g.description, 400));
        if (g.vanityURLCode) embed.addFields({ name: 'Vanity URL', value: `discord.gg/${g.vanityURLCode}`, inline: true });

        return ctx.reply({ embeds: [embed] });
    },
};
