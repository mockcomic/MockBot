const { Song } = require('distube');
const { YtDlpPluginPatched } = require('./YtDlpPluginPatched');
const { videoIdOf } = require('./autoplay');
const queueResume = require('./queueResume');

/**
 * Resolve a user query (URL or plain search terms) and start/queue playback.
 *
 * DisTube v5's built-in search flow needs an info-extractor plugin, which the
 * yt-dlp plugin is not. So plain search terms are resolved manually through
 * yt-dlp's own search syntax (`ytsearch1:<query>`) and the resulting
 * Song/Playlist is handed to DisTube.
 *
 * @param {import('distube').DisTube} distube
 * @param {import('discord.js').VoiceBasedChannel} voiceChannel
 * @param {string} query URL or search terms
 * @param {object} opts { member, textChannel, message }
 * @returns {Promise<import('distube').Song|import('distube').Playlist>} what was queued,
 *          so the caller can confirm the real title instead of echoing the query
 */
async function play(distube, voiceChannel, query, opts = {}) {
    const ytdlp = distube.plugins.find(p => p instanceof YtDlpPluginPatched);
    if (!ytdlp) throw new Error('yt-dlp plugin is not loaded');

    const isUrl = /^https?:\/\//i.test(query);
    const input = isUrl ? query : `ytsearch1:${query}`;

    let resolved = await ytdlp.resolve(input, { member: opts.member }, { allowPlaylist: opts.playlist === true });

    // `ytsearch1:` resolves to a 1-song playlist wrapper — unwrap it so a
    // plain search behaves like a single song, not a playlist. An explicit
    // `--playlist` URL keeps its wrapper: the user asked for the list.
    if (resolved?.songs && !isUrl && !(opts.playlist === true) && resolved.songs.length === 1) {
        resolved = resolved.songs[0];
    }

    await distube.play(voiceChannel, resolved, {
        member: opts.member,
        textChannel: opts.textChannel,
        message: opts.message,
    });

    return resolved;
}

/** True when the query looks like a direct URL (play() auto-picks those). */
function isUrl(query) {
    return /^https?:\/\//i.test(String(query ?? ''));
}

/**
 * Top-N candidate Songs for plain search terms — the data behind the `play`
 * result picker. Throws the same errors play() throws (network, cap, timeout).
 */
async function search(distube, query, limit = 5) {
    const ytdlp = distube.plugins.find(p => p instanceof YtDlpPluginPatched);
    if (!ytdlp) throw new Error('yt-dlp plugin is not loaded');
    if (typeof ytdlp.search !== 'function') throw new Error('the yt-dlp plugin cannot search');
    return ytdlp.search(query, limit);
}

/**
 * Playlist candidates (lightweight descriptors, not Songs) for the same
 * search terms — shown alongside the top songs in the `play` picker.
 */
async function searchPlaylists(distube, query, limit = 3) {
    const ytdlp = distube.plugins.find(p => p instanceof YtDlpPluginPatched);
    if (!ytdlp || typeof ytdlp.searchPlaylists !== 'function') return [];
    return ytdlp.searchPlaylists(query, limit);
}

/**
 * Stop the queue AND hang up the voice connection.
 *
 * DisTube's Queue#stop() only stops the audio player — the VoiceConnection
 * stays alive in the channel (verified in distube/dist/index.js: stop()
 * calls voice.stop(), never voice.leave()). Every "leave the channel" path
 * has to go through the VoiceManager to actually disconnect; its fallback
 * also destroys a connection left behind with no queue (24/7 leftovers).
 */
async function disconnect(distube, queue, guildId) {
    if (queue) await queue.stop().catch(() => {});
    distube.voices.leave(queue?.id ?? guildId);
    // queue.stop() detaches the voice listeners BEFORE voices.leave() emits
    // 'disconnect', so musicBot's queueResume.forget fallback never fires on
    // this path: a queue abandoned by the idle watcher (room empty, songs
    // still queued) kept its restart snapshot and resumeAll replayed it.
    // Forget here so every caller — leave, stop, sleep, voiceIdle, the 24/7
    // parked case — drops the snapshot in one place. Idempotent.
    queueResume.forget(queue?.id ?? guildId);
}

/**
 * Turn a searchPlaylists() descriptor into a real DisTube Playlist (one
 * yt-dlp call) so it can be handed to distube.play().
 */
async function resolvePlaylistDescriptor(distube, descriptor, options = {}) {
    const ytdlp = distube.plugins.find(p => p instanceof YtDlpPluginPatched)
        ?? distube.plugins.find(p => typeof p?.resolve === 'function');
    if (!ytdlp) throw new Error('yt-dlp plugin is not loaded');
    return ytdlp.resolve(descriptor.url, options, { allowPlaylist: true });
}

/**
 * Rebuild a playable Song from a stored minimal entry ({url, name,
 * duration, thumbnail}) — the shared core behind `playlist load` and the
 * queue-resume store. Streams re-resolve through yt-dlp at play time, so a
 * months-old saved url still works as long as the video does.
 */
function rebuildStoredSong(plugin, entry, options) {
    return new Song(
        {
            plugin,
            source: 'yt-dlp',
            playFromSource: true,
            id: videoIdOf(entry.url) ?? undefined,
            name: entry.name,
            url: entry.url,
            isLive: false,
            thumbnail: entry.thumbnail ?? undefined,
            duration: Number.isFinite(entry.duration) ? entry.duration : 0,
            uploader: { name: null, url: null },
        },
        options,
    );
}

/**
 * Split prefix/slash arguments into what to play and how.
 * Pure so the flag parsing is unit-testable.
 *
 * `--playlist` (anywhere before the query) = watch?v=…&list=… links queue the
 * whole list instead of just the video. `!` prefix (prefix commands only) and
 * `--direct`/`direct` slash option = skip the picker.
 *
 * @param {{args?: string[], option?: (name: string) => unknown}} source
 */
function parseInvocation({ args = [], option = () => undefined } = {}) {
    const rest = [...args];
    let playlist = false;
    for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--playlist') {
            rest.splice(i, 1);
            playlist = true;
            i -= 1;
        }
    }
    // Slash: bot.js maps every option value through String(), so the
    // direct/playlist booleans ride the flat args as 'true'/'false' — joining
    // them into the query made `play` with direct:true search for "acdc true"
    // (and playlist:true for "acdc true true"). On slash the query is its own
    // required option; prefix keeps the joined args (and its bang grammar).
    const slashQuery = option('query');
    let query = typeof slashQuery === 'string' && slashQuery.trim()
        ? slashQuery.trim()
        : rest.join(' ').trim();
    let direct = Boolean(option('direct'));
    playlist = playlist || Boolean(option('playlist'));
    if (query.startsWith('!')) { direct = true; query = query.slice(1).trim(); }
    return { query, direct, playlist };
}

/**
 * Insert a song (or a whole list) right after the song that is playing:
 * queue.songs[0] is the current song, so index 1 is "up next". This is the
 * same direct-splice mechanism `remove`/`move` use — DisTube v5 has no
 * insert API. Returns how many songs were inserted.
 *
 * @param {import('distube').Queue} queue
 * @param {object|object[]} song  one Song, or every song of a Playlist
 */
function insertNext(queue, song) {
    const list = Array.isArray(song) ? song : [song];
    queue.songs.splice(1, 0, ...list);
    return list.length;
}

/**
 * Fisher-Yates over a copy — the original array is never touched. Used by
 * `playlist load … shuffle`; the playing song is never in these arrays.
 *
 * @param {Array} arr
 * @returns {Array} a new, shuffled array
 */
function shuffleArray(arr) {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

module.exports = { play, search, searchPlaylists, resolvePlaylistDescriptor, disconnect, rebuildStoredSong, isUrl, parseInvocation, insertNext, shuffleArray };
