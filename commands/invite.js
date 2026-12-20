const { SlashCommandBuilder } = require('discord.js');
const { clip } = require('../lib/respond');

/**
 * !invite — a link to bring someone here. Uses the vanity URL when the guild
 * has one, otherwise creates (or reuses) a never-expiring invite for the
 * current channel; needs Create Invite, which every regular member usually
 * has.
 */
module.exports = {
    name: 'invite',
    description: 'Get an invite link to this server',
    usage: 'invite',
    category: 'utility',
    data: new SlashCommandBuilder().setName('invite').setDescription('Get an invite link to this server'),

    async execute(ctx) {
        // vanityURLCode is only assigned by fetchVanityData() — the cached
        // Guild reads null even when a vanity URL exists, so ask for it.
        // No vanity (or no MANAGE_GUILD to look) just falls through.
        const vanity = await ctx.guild.fetchVanityData?.().catch(() => null);
        if (vanity?.code) {
            return ctx.reply(`🔗 discord.gg/${vanity.code}`);
        }
        const invite = await ctx.channel.createInvite({
            maxAge: 0,
            maxUses: 0,
            unique: false,
            reason: `Invite requested by ${ctx.user.tag ?? ctx.user.id}`,
        }).catch(() => null);
        if (!invite) {
            return ctx.reply("❌ I need **Create Invite** permission here to make a link.");
        }
        return ctx.reply(`🔗 ${clip(invite.url, 500)} — permanent link to <#${ctx.channel.id}>`);
    },
};
