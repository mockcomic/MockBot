const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { COLOR } = require('../lib/musicFormat');
const { clip } = require('../lib/respond');

/**
 * !userinfo [@user | id] — who this member is, from the data the gateway
 * already sent us: no extra fetches, nothing that needs privileged intents.
 * Dates use Discord timestamp tags so they render local (and relative) in
 * every client.
 */

const MENTION_RE = /^<@!?(\d{17,20})>$/;
const ID_RE = /^\d{17,20}$/;

/** Resolve the target from a slash option, mention, raw id, or reply. */
async function resolveTarget(ctx) {
    // A member-fetch miss does not mean "no such account": banned/kicked
    // users are simply not members, so fall back to the bare User. execute()
    // answers with the account alone instead of silently rendering the
    // caller, which made a failed lookup indistinguishable from !userinfo
    // with no argument.
    const asMember = async id => {
        const fetched = await ctx.guild.members.fetch(id).catch(() => null);
        if (fetched) return fetched;
        return await ctx.client?.users?.fetch(id).catch(() => null);
    };
    const raw = ctx.option?.('user');
    if (raw) {
        const target = await asMember(String(raw.id ?? raw));
        if (target) return target;
    }
    const arg = String(ctx.args?.[0] ?? '').trim();
    if (arg) {
        const id = arg.match(MENTION_RE)?.[1] ?? (ID_RE.test(arg) ? arg : null);
        if (id) {
            const target = await asMember(id);
            if (target) return target;
        }
    }
    // Replying to someone's message targets their message (prefix UX). The
    // reference carries ids only (discord.js: Message#reference), so resolve
    // the referenced message through its channel to reach the author.
    const reference = ctx.message?.reference;
    if (!arg && reference?.messageId) {
        const channel = ctx.guild?.channels?.cache.get(reference.channelId)
            ?? await ctx.guild?.channels.fetch(reference.channelId).catch(() => null);
        const referenced = channel?.messages
            ? await channel.messages.fetch(reference.messageId).catch(() => null)
            : null;
        if (referenced?.author) {
            const fetched = await ctx.guild.members.fetch(referenced.author.id).catch(() => null);
            return fetched ?? referenced.author;
        }
    }
    return ctx.member ?? ctx.user;
}

function formatPerms(member) {
    const bits = member.permissions.bitfield;
    // Administrator swallows the whole list.
    if ((bits & PermissionFlagsBits.Administrator) === PermissionFlagsBits.Administrator) {
        return 'Administrator';
    }
    const names = member.permissions.toArray();
    if (!names.length) return 'No permissions';
    // Split camel case BEFORE lowercasing ("ManageMessages" -> "manage messages").
    return clip(names.map(n => n.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()).sort().join(', '), 1000);
}

async function execute(ctx) {
    const target = await resolveTarget(ctx);
    // A bare User (fetch failed) still deserves an answer — it is an
    // account, just not a member here.
    const isMember = 'roles' in (target ?? {});
    if (!target) return ctx.reply('❌ I could not find that member. Use a mention or ID.');

    const user = isMember ? target.user : target;
    const flags = [];
    if (user.bot) flags.push('🤖 Bot');
    if (isMember && target.pending) flags.push('⏳ Pending verification');
    if (isMember && target.communicationDisabledUntilTimestamp && target.communicationDisabledUntilTimestamp > Date.now()) {
        flags.push(`🔇 Timed out until <t:${Math.floor(target.communicationDisabledUntilTimestamp / 1000)}:f>`);
    }

    const embed = new EmbedBuilder()
        .setColor(COLOR.accent)
        .setAuthor({ name: flags.length ? flags.join(' · ') : 'Server member' })
        .setTitle(`${user.displayName ?? user.username} (${user.tag ?? user.id})`)
        .setThumbnail(user.displayAvatarURL({ size: 256 }))
        .addFields(
            { name: 'Mention', value: `<@${user.id}>`, inline: true },
            { name: 'ID', value: `\`${user.id}\``, inline: true },
            { name: 'Account created', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:f> · <t:${Math.floor(user.createdTimestamp / 1000)}:R>`, inline: false },
        );

    if (isMember) {
        const roles = target.roles.cache
            .filter(r => r.id !== ctx.guild.id) // @everyone
            .sort((a, b) => b.position - a.position);
        const topRole = target.roles.highest.id !== ctx.guild.id
            ? `<@&${target.roles.highest.id}>`
            : 'none';
        embed.addFields(
            { name: 'Joined server', value: `<t:${Math.floor(target.joinedTimestamp / 1000)}:f> · <t:${Math.floor(target.joinedTimestamp / 1000)}:R>`, inline: false },
            { name: 'Highest role', value: topRole, inline: true },
            { name: 'Voice channel', value: target.voice?.channel ? `<#${target.voice.channel.id}>` : 'not connected', inline: true },
            { name: `Roles (${roles.size})`, value: roles.size ? clip(roles.map(r => `<@&${r.id}>`).join(' '), 1000) : 'none', inline: false },
            { name: 'Permissions', value: formatPerms(target), inline: false },
        );
        if (target.nickname) embed.setDescription(`Nickname: **${clip(target.nickname, 96)}**`);
    } else {
        embed.setDescription('Not a member of this server — showing the account only.');
    }

    return ctx.reply({ embeds: [embed] });
}

module.exports = {
    name: 'userinfo',
    aliases: ['ui', 'whois', 'member'],
    description: 'Show details for you or another member (mention, ID, or reply to their message)',
    usage: 'userinfo [@user | id]',
    category: 'utility',
    data: new SlashCommandBuilder()
        .setName('userinfo')
        .setDescription('Show account and membership details for a user')
        .addUserOption(o => o.setName('user').setDescription('Who to look up (default: you)')),
    execute,
    // Exported for the smoke suite (pure formatting, no Discord needed).
    formatPerms,
    MENTION_RE,
};
