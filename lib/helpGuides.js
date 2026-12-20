/**
 * Narrative help guides for `help <topic>`, kept out of commands/help.js so
 * the guide copy is reviewable in one place. A topic is `{ title, sections }`
 * where each section becomes one embed field; help.js packs the sections into
 * at most three embeds and clips every field to the Discord limit.
 *
 * Guide text describes real behaviour — when a command changes, its section
 * here changes with it (the smoke suite pins the shape, not the prose).
 */

const topics = {
    music: {
        title: '🎵 MockBot music guide',
        sections: [
            {
                title: 'Getting started',
                body: 'Join a voice channel, then `play <url | search terms>`.\n' +
                    '• A **video URL** plays straight away.\n' +
                    '• **Plain search terms** show a picker: the top 5 songs plus up to 3 📄 playlist matches — choose one (it expires after 3 minutes).\n' +
                    '• `play! <terms>` (or the slash `direct` option) skips the picker and auto-plays the top result.\n' +
                    'Every playing-song message carries buttons: ⏸ pause ·  skip · 🔀 shuffle · 🔁 loop · 📄 queue.',
            },
            {
                title: 'Looping & repeat',
                body: '`repeat off|song|queue` — alias `loop`:\n' +
                    '• `song` — repeat the current song forever\n' +
                    '• `queue` — repeat the whole queue\n' +
                    '• `off` — normal playback\n' +
                    'The 🔁 button on the player embeds cycles the same three modes: Off → This Song → All Queue → Off.\n' +
                    'The current mode shows in every status line and in the now-playing footer.',
            },
            {
                title: 'Queue control',
                body: '`queue [page]` — 10 rows per page with ◀ ▶ buttons; row 1 (▶) is the song playing now.\n' +
                    '`nowplaying` — progress bar, requester, up next, plus the control buttons.\n' +
                    '`jump <n>` — go to queue position `n` (`2` = next song, `-1` = previous in history).\n' +
                    '`remove <n|all>` · `move <from> <to>` · `clear` · `shuffle` · `seek <seconds|mm:ss>` · `previous` · `volume <0-150>`.\n' +
                    '`skip` — instant for the song’s requester, the owner, or the only listener; otherwise a listener-majority vote (`voteskip on|off`).\n' +
                    '`playnext <url>` — drop a song (or a whole playlist) in at position 2, right after the current one.',
            },
            {
                title: 'Saved playlists',
                body: '`playlist save <name>` stores the current queue — up to 200 songs, 20 lists per server. Names are up to 32 characters: letters, numbers, spaces, `-` and `_` (case-insensitive). Add `replace` to overwrite an existing list.\n' +
                    '`playlist load <name>` — join a voice channel first; loading starts playback straight away. Add `shuffle` to play the list in random order.\n' +
                    '`playlist list` · `playlist show <name>` · `playlist delete <name>`.\n' +
                    'Lists store plain URLs, so a months-old saved list still plays — the stream re-resolves when the song starts.',
            },
            {
                title: 'Playing a YouTube playlist',
                body: 'Three ways:\n' +
                    '1. Paste a **full playlist link** (`…&list=…`) into `play` — every entry is queued.\n' +
                    '2. A **single-video link from a playlist** plus `--playlist` (prefix) or the `playlist` option (slash) queues the whole list instead of just that video.\n' +
                    '3. **Search terms** → pick the 📄 entry in the picker; all of its songs get queued.\n' +
                    'Note: `play! <terms>` / `direct` auto-picks *songs* only — for a playlist use the picker or a URL.\n' +
                    'Each yt-dlp lookup is bounded (120 s for a playlist/search, 32 MB of output), so a stalled list reports an error instead of hanging the queue.',
            },
            {
                title: 'Extras & per-server settings',
                body: '`autoplay on` — when the queue ends, queue a related song from the YouTube radio mix.\n' +
                    '`247` — stay in voice when the room empties; `leave` disconnects anyway. `sleep <minutes|queue|off>` — auto-leave later.\n' +
                    '`sfx <name>` — soundboard clips (`sfx add horn` + attach an mp3/ogg; files live in `data/sounds/`).\n' +
                    '`sponsorblock on` — skip sponsor/self-promo segments on VODs. `filter <name>` — bassboost, nightcore and more (`filter list`).\n' +
                    '`lyrics` — Genius lyrics for the playing song. `history` — this server’s recent plays + most-played tracks.\n' +
                    'Server rules: `dj role @DJ` limits queue control to that role (the song’s requester and Manage-Server staff always pass); `dj channel #music` limits `play`, `playlist load` and `sfx` to one channel.',
            },
        ],
    },
};

/** Words that also resolve to a topic (`help player` → the music guide). */
const topicAliases = {
    player: 'music',
    guide: 'music',
    guides: 'music',
};

module.exports = { topics, topicAliases };