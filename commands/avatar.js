const { SlashCommandBuilder } = require('discord.js');
const { clip } = require('../lib/respond');
const { MENTION_RE } = require('./userinfo');

/**
 * !avatar [@user] — the full-size picture. Guild member avatars fall back to
 * the default avatar URL, which displayAvatarURL already resolves.
 */
module.exports = {
    name: 'avatar',
    aliases: ['pfp', 'av'],
    description: 'Show a user avatar at full size',
    usage: 'avatar [@user]',
    category: 'utility',
    data: new SlashCommandBuilder()
        .setName('avatar')
        .setDescription('Show a user avatar at full size')
        .addUserOption(o => o.setName('user').setDescription('Whose avatar (default: you)')),

    async execute(ctx) {
        const raw = String(ctx.option('user')?.id ?? ctx.args?.[0] ?? '').trim();
        const id = raw.match(MENTION_RE)?.[1] ?? (/^\d{17,20}$/.test(raw) ? raw : null);
        let target = ctx.user;
        if (id) {
            target = await ctx.guild?.members?.fetch(id).catch(() => null)
                ?? await ctx.client.users.fetch(id).catch(() => null)
                ?? ctx.user;
        }
        const url = target.displayAvatarURL({ size: 1024, extension: 'png' });
        const name = target.displayName ?? target.user?.displayName ?? target.user?.username ?? target.username ?? 'you';
        return ctx.reply(`🖼️ **${clip(name, 80)}**\n${url}`);
    },
};
