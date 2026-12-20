const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { version } = require('../package.json');
const { canRun, isOwner } = require('../lib/access');
const guildSettings = require('../lib/guildSettings');
const commandToggles = require('../lib/commandToggles');
const { COLOR } = require('../lib/musicFormat');
const { clip } = require('../lib/respond');
const { topics, topicAliases } = require('../lib/helpGuides');

/**
 * Commands that belong to the Music section. Explicit `category` fields win;
 * this map keeps the pre-v3.2 music commands from all needing an edit.
 */
const MUSIC = new Set([
    'play', 'skip', 'previous', 'stop', 'pause', 'queue', 'nowplaying', 'volume',
    'jump', 'repeat', 'remove', 'clear', 'seek', 'shuffle', 'filter',
    'playlist', 'lyrics', 'autoplay', '247', 'leave', 'voteskip', 'sleep',
    'sfx', 'sponsorblock', 'history', 'playnext',
]);

function bucketOf(cmd) {
    if (cmd.category === 'music' || cmd.category === 'utility' || cmd.category === 'staff') return cmd.category;
    if (cmd.ownerOnly || cmd.adminOnly) return 'staff';
    return MUSIC.has(cmd.name) ? 'music' : 'utility';
}

const SECTIONS = [
    ['music', '🎵 Music'],
    ['utility', '🛠️ Utility'],
    ['staff', '🔒 Staff / owner'],
];

/** ApplicationCommandOptionType → a word a human reads in the options field. */
const OPT_TYPE_NAMES = {
    3: 'text', 4: 'number', 5: 'true/false', 6: 'member', 7: 'channel',
    8: 'role', 9: 'any target', 10: 'number', 11: 'file',
};

/**
 * Flatten a slash builder into one line per leaf option (`/play query`,
 * `/sfx play name`), so the detail view can show the slash form of every
 * command without a hand-written string per command.
 */
function slashOptionLines(cmd) {
    const json = cmd.data?.toJSON?.();
    if (!json) return [];
    const lines = [];
    const walk = (options, path) => {
        for (const opt of options ?? []) {
            if (opt.type === 1 || opt.type === 2) {
                walk(opt.options, `${path} ${opt.name}`);
            } else {
                const type = OPT_TYPE_NAMES[opt.type] ?? 'option';
                const required = opt.required ? 'required' : 'optional';
                lines.push(`\`${path} ${opt.name}\` — ${type}, ${required}${opt.description ? ` — ${opt.description}` : ''}`);
            }
        }
    };
    walk(json.options, `/${json.name}`);
    return lines;
}

/** One embed per command: what it is, how to type it, examples, notes. */
function detailEmbed(cmd, prefix) {
    const embed = new EmbedBuilder()
        .setColor(COLOR.accent)
        .setTitle(clip(`🔎 ${cmd.name} — ${cmd.description ?? 'MockBot command'}`, 250));

    const fields = [];
    if (cmd.aliases?.length) {
        fields.push({ name: 'Aliases', value: clip(cmd.aliases.map(a => `\`${a}\``).join(', '), 1024), inline: true });
    }
    fields.push({
        name: 'Usage',
        value: clip(`\`${prefix}${cmd.usage ?? cmd.name}\``, 1024),
        inline: Boolean(cmd.aliases?.length),
    });

    const slashLines = slashOptionLines(cmd);
    if (slashLines.length) {
        fields.push({ name: 'Slash options', value: clip(slashLines.join('\n'), 1024) });
    }
    if (cmd.examples?.length) {
        fields.push({ name: 'Examples', value: clip(cmd.examples.map(e => `\`${e}\``).join('\n'), 1024) });
    }
    if (cmd.notes) {
        fields.push({ name: 'Notes', value: clip(cmd.notes, 1024) });
    }

    return embed.addFields(fields).setFooter({
        text: clip(`MockBot v${version} — \`${prefix}help\` lists every command`, 2048),
    });
}

/** Pack a guide's sections into at most three embeds (field/value limits). */
function topicEmbeds(topic) {
    const embeds = [];
    let current = new EmbedBuilder().setColor(COLOR.accent).setTitle(topic.title);
    let used = 0;
    let fields = 0;

    for (const section of topic.sections) {
        const value = clip(section.body, 1000);
        if (fields >= 2 || used + value.length > 2600) {
            embeds.push(current);
            current = new EmbedBuilder().setColor(COLOR.accent);
            used = 0;
            fields = 0;
        }
        current.addFields({ name: clip(section.title, 256), value });
        used += value.length;
        fields += 1;
    }
    if (fields) embeds.push(current);
    embeds.at(-1).setFooter({ text: clip(`MockBot v${version} — \`${'help <command>'}\` for one command's details`, 2048) });
    return embeds;
}

module.exports = {
    name: 'help',
    aliases: ['h', 'commands'],
    description: 'Show the help message, one command\'s details, or the music guide',
    usage: 'help [command | music]',
    category: 'utility',
    examples: [
        '!help → the command list',
        '!help play → details & examples for one command',
        '!help music → the player guide: loop, playlists, YouTube',
        '/help command:play → the same detail view as slash',
    ],
    notes: 'Every command also works as a slash command. Guides: `music` (aliases `player`, `guide`).',
    data: new SlashCommandBuilder()
        .setName('help')
        .setDescription('Show the help message, one command\'s details, or the music guide')
        .addStringOption(option =>
            option
                .setName('command')
                .setDescription('Command or topic to get details for (e.g. play, playlist, music)')
                .setMaxLength(32),
        ),

    async execute(ctx) {
        // Show the prefix this server actually listens to, not just the global one.
        const prefix = guildSettings.get(ctx.guild?.id).prefix ?? ctx.config.prefix;
        const target = resolveTarget(ctx, ctx.option('command') ?? ctx.args[0] ?? '');

        if (target.kind === 'topic') return ctx.reply({ embeds: topicEmbeds(topics[target.key]) });
        if (target.kind === 'command') return commandDetail(ctx, target.cmd, prefix);
        if (target.kind === 'unknown') {
            return ctx.reply(
                `❓ No command or guide called \`${clip(target.needle, 60)}\`.\n` +
                `Try \`help\` for the list, \`help music\` for the player guide, or \`help play\` for one command's details.`,
            );
        }

        const buckets = { music: [], utility: [], staff: [] };
        const hidden = [];

        // ctx.commands is a Map keyed by name, so entries are already unique.
        for (const cmd of ctx.commands.values()) {
            // Disabled via the portal? The owner still sees everything so a
            // mass-disable never looks like a broken bot to the one person who
            // can switch it back (matching the runCommand owner exemption).
            if (!commandToggles.enabled(cmd.name, ctx.guild?.id) && !isOwner(ctx.user.id)) continue;
            let restrictedLine = null;
            if (cmd.ownerOnly || cmd.adminOnly) {
                // Restricted: show it only to somebody who can actually run it,
                // so the list is a discovery tool rather than a secret.
                const access = await canRun(cmd, ctx);
                if (!access.ok) {
                    hidden.push(cmd.name);
                    continue;
                }
                restrictedLine = `${format(cmd, prefix)} 🔒`;
            }
            buckets[bucketOf(cmd)].push(restrictedLine ?? format(cmd, prefix));
        }

        const body = SECTIONS
            .map(([key, title]) => {
                const lines = buckets[key];
                if (!lines.length) return null;
                return `**${title}**\n${lines.sort((a, b) => a.localeCompare(b)).join('\n\n')}`;
            })
            .filter(Boolean)
            .join('\n\n');

        const footer = hidden.length
            ? `${hidden.length} restricted command(s) hidden from you`
            : isOwner(ctx.user.id)
                ? 'You can see every command'
                : 'Ask a server admin for the restricted commands';

        const head = `Prefix: \`${prefix}\` — every command also works as a slash command.`;
        const tailLines = '🔎 `help <command>` for details & examples · `help music` for the player guide\n\n' +
            '🔒 = restricted to admins or the bot owner.';
        const listBody = body || 'No commands available to you.';
        // Clip the BODY, never the chrome: the guide pointer and the lock
        // legend sit at the ends, and a long command list used to push them
        // past the 4090 description cap and off the embed entirely.
        const budget = Math.max(0, 4090 - head.length - tailLines.length - 4);

        const embed = new EmbedBuilder()
            .setColor(COLOR.accent)
            .setTitle(`MockBot v${version} — Commands`)
            .setDescription(
                // Embed descriptions cap at 4096 chars, not the 2000 of a text
                // message: with every command listed the body blows past 2000
                // and the old default clip cut the list in half.
                `${head}\n\n${clip(listBody, budget)}\n\n${tailLines}`,
            )
            .setFooter({ text: clip(footer, 2048) });

        return ctx.reply({ embeds: [embed] });
    },
};

/**
 * `help <arg>` resolution: guide topic first (so `help music` never collides
 * with a command), then command name, then command alias.
 */
function resolveTarget(ctx, arg) {
    const needle = String(arg ?? '').trim().toLowerCase();
    if (!needle) return { kind: 'list' };

    const topicKey = topics[needle] ? needle : topicAliases[needle];
    if (topicKey) return { kind: 'topic', key: topicKey };

    for (const cmd of ctx.commands.values()) {
        if (cmd.name === needle || cmd.aliases?.some(alias => String(alias).toLowerCase() === needle)) {
            return { kind: 'command', cmd };
        }
    }
    return { kind: 'unknown', needle };
}

/**
 * Detail view for one command. Disabled and restricted commands get the same
 * answers the list and the runner give, so help never leaks what you cannot
 * run anyway.
 */
async function commandDetail(ctx, cmd, prefix) {
    if (!commandToggles.enabled(cmd.name, ctx.guild?.id) && !isOwner(ctx.user.id)) {
        return ctx.reply(`🚫 \`${cmd.name}\` is disabled on this server.`, { ephemeral: true });
    }
    if (cmd.ownerOnly || cmd.adminOnly) {
        const access = await canRun(cmd, ctx);
        if (!access.ok) return ctx.reply(access.reason, { ephemeral: true });
    }
    return ctx.reply({ embeds: [detailEmbed(cmd, prefix)] });
}

function format(cmd, prefix) {
    const aliases = cmd.aliases?.length ? ` (aliases: ${cmd.aliases.join(', ')})` : '';
    const usage = cmd.usage ? `\`${prefix}${cmd.usage}\`` : `\`${prefix}${cmd.name}\``;
    return `**${usage}**${aliases}\n${cmd.description ?? 'No description.'}`;
}