const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { COLOR } = require('../lib/musicFormat');
const { clip } = require('../lib/respond');
const { formatPerms } = require('./userinfo');

/**
 * !roleinfo [@role | name] — what a role grants: colour, hoisting, mention
 * perms, member count, and its (human-readable) permission list.
 */
module.exports = {
    name: 'roleinfo',
    aliases: ['ri', 'role'],
    description: 'Show what a role is and what it grants',
    usage: 'roleinfo [@role | name]',
    category: 'utility',
    data: new SlashCommandBuilder()
        .setName('roleinfo')
        .setDescription('Show details for a role')
        .addRoleOption(o => o.setName('role').setDescription('The role to inspect').setRequired(true)),

    async execute(ctx) {
        const raw = String(ctx.option('role') ?? ctx.args?.[0] ?? '').trim()
            .replace(/^<@&(\d+)>$/, '$1');
        if (!raw) return ctx.reply(`Usage: \`${ctx.config.prefix}roleinfo <@role | name>\``);

        const role = ctx.guild.roles.cache.get(raw)
            ?? ctx.guild.roles.cache.find(r => r.name.toLowerCase() === raw.toLowerCase());
        if (!role) return ctx.reply('❌ No role by that mention or exact name here.');

        const embed = new EmbedBuilder()
            .setColor(role.hexColor === '#000000' ? COLOR.accent : role.hexColor)
            .setTitle(`🎭 @${role.name}`)
            .addFields(
                { name: 'ID', value: `\`${role.id}\``, inline: true },
                { name: 'Colour', value: role.hexColor, inline: true },
                { name: 'Position', value: `${role.position} of ${ctx.guild.roles.cache.size}`, inline: true },
                { name: 'Members', value: String(role.members.size), inline: true },
                { name: 'Mentionable', value: role.mentionable ? 'yes' : 'no', inline: true },
                { name: 'Separate members list', value: role.hoist ? 'yes' : 'no', inline: true },
                { name: 'Managed by integration', value: role.managed ? 'yes' : 'no', inline: true },
                { name: 'Created', value: `<t:${Math.floor(role.createdTimestamp / 1000)}:R>`, inline: true },
                { name: 'Permissions', value: formatPerms(role), inline: false },
            );

        return ctx.reply({ embeds: [embed] });
    },
};
