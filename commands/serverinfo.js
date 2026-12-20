const { SlashCommandBuilder, EmbedBuilder, Routes } = require('discord.js');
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
        // The cached Guild does not carry four of the fields below: _patch
        // copies none of verification_level, description or
        // premium_subscription_count, and vanityURLCode is only assigned by
        // fetchVanityData(). Ask REST for the raw payload and the vanity
        // code directly; a failure just renders "unknown"/no field.
        let raw = null;
        try {
            raw = await ctx.client.rest.get(Routes.guild(g.id));
        } catch {
            raw = null;
        }
        let vanity = null;
        try {
            vanity = await g.fetchVanityData();
        } catch {
            vanity = null; // no vanity URL here (or no permission to look)
        }
        const verificationLevel = raw?.verification_level ?? null;
        const boosts = raw?.premium_subscription_count ?? g.premiumSubscriptionCount ?? 0;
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
                // ChannelType 10/11/12 are the thread kinds; the forum type
                // is 15. (10 used to be counted as "forums" — it is
                // AnnouncementThread, so a guild with forums read "0".)
                { name: 'Channels', value: `${channels.length} (${byType(0)} text, ${byType(2)} voice, ${byType(15)} forums, ${byType(10) + byType(11) + byType(12)} threads…)`, inline: true },
                { name: 'Roles', value: String(g.roles.cache.size), inline: true },
                { name: 'Boosts', value: `tier ${g.premiumTier} · ${boosts} boosts`, inline: true },
                { name: 'Explicit content', value: String(g.explicitContentFilter ?? 'unknown'), inline: true },
                { name: 'Verification', value: verificationLevel !== null ? `level ${verificationLevel}` : 'unknown', inline: true },
            );
        if (raw?.description) embed.setDescription(clip(raw.description, 400));
        if (vanity?.code) embed.addFields({ name: 'Vanity URL', value: `discord.gg/${vanity.code}`, inline: true });

        return ctx.reply({ embeds: [embed] });
    },
};
