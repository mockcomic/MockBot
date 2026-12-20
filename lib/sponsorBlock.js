const { videoIdOf } = require('./autoplay');
const guildSettings = require('./guildSettings');

/**
 * SponsorBlock segment skipping for streamed songs.
 *
 * yt-dlp's `--sponsorblock-remove` rewrites a downloaded file, which a
 * streaming bot does not have. Instead we ask the public SponsorBlock API
 * (sponsor.ajay.app) for the segment list when a song starts and poll once
 * a second: when playback enters a segment, `queue.seek()` jumps past it —
 * the same mechanism `seek` uses, so the stream restarts at the skip point.
 *
 * Opt-in per server (guildSettings.sponsorBlock, default from
 * config.music.sponsorBlockByDefault). Guards: no live streams, only videos
 * over MIN_DURATION seconds, at most MAX_SEGMENTS skips (an auto-flagged
 * mess should not become a strobe), and any failure — network, schema, a
 * denied seek — leaves normal playback alone. Failures are logged: the old
 * build swallowed every one, which is how the API domain rotted away
 * (sponsor.ajhen.press, dead DNS) with the whole feature silently off.
 */

const API = 'https://sponsor.ajay.app/api/skipSegments';
const CATEGORIES = ['sponsor', 'selfpromo'];   // intro/outro left alone on purpose
const MIN_DURATION = 30;
const MAX_SEGMENTS = 10;
const POLL_MS = 1000;
const HIT_BEFORE = 0.5;   // treat "0.5s before the segment" as inside it
const PAD_AFTER = 0.5;    // land this far past the segment end

/**
 * @param {object} config live config object (runtimeConfig-mutated)
 * @returns {{ setup: Function, fetchSegments: Function, enabledFor: Function }}
 */
module.exports = function setupSponsorBlock(distube, { config } = {}) {
    /** @type {Map<string, {timer: NodeJS.Timeout, song: object, segments: number[][]}>} */
    const watchers = new Map();

    function enabledFor(guildId) {
        const value = guildSettings.get(guildId).sponsorBlock;
        if (value === true || value === false) return value;
        return Boolean(config?.music?.sponsorBlockByDefault);
    }

    async function fetchSegments(videoId) {
        // The API (wiki.sponsor.ajay.app/w/API_Docs) wants `videoID` plus one
        // REPEATABLE `category` param per type; `?url=…` or a JSON-stringified
        // category list both answer 400. A 404 means "no segments for this
        // video" — the common case, not a failure worth a log line.
        const params = new URLSearchParams({ videoID: String(videoId) });
        for (const category of CATEGORIES) params.append('category', category);
        const res = await fetch(`${API}?${params.toString()}`, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) {
            if (res.status !== 404) console.warn(`[sponsorblock] API HTTP ${res.status} for video ${videoId}`);
            return [];
        }
        const data = await res.json().catch(() => null);
        if (!Array.isArray(data)) {
            console.warn(`[sponsorblock] unexpected API response for video ${videoId} — not an array`);
            return [];
        }
        // GET answers a flat array of {segment: [start, end], UUID, category, …}.
        const segments = data
            .filter(s => Array.isArray(s?.segment) && s.segment.length === 2 && s.segment.every(n => Number.isFinite(n)))
            .map(s => [Math.max(0, s.segment[0]), Math.max(0, s.segment[1])])
            .filter(([start, end]) => end > start)
            .sort((a, b) => a[0] - b[0]);
        if (data.length && !segments.length) {
            console.warn(`[sponsorblock] video ${videoId}: ${data.length} entries, 0 usable segments — check the response shape`);
        }
        return segments;
    }

    function stop(guildId) {
        const w = watchers.get(String(guildId));
        if (w) {
            clearInterval(w.timer);
            watchers.delete(String(guildId));
        }
    }

    function start(queue, song) {
        const guildId = String(queue.id);
        stop(guildId);
        if (!enabledFor(guildId) || song?.isLive || (song?.duration ?? 0) < MIN_DURATION) return;

        const videoId = videoIdOf(song.url);
        if (!videoId) return;

        fetchSegments(videoId).then(segments => {
            if (!segments.length || segments.length > MAX_SEGMENTS) return;
            // The song may have changed while the API call was in flight.
            if (queue.songs[0] !== song) return;

            const timer = setInterval(() => {
                try {
                    // Stop when this song is gone (skipped, finished, queue dead).
                    if (queue.songs[0] !== song || queue.paused || queue.stopped) {
                        if (queue.songs[0] !== song || queue.stopped) return stop(guildId);
                        return; // paused: hold position, resume checking later
                    }
                    const at = queue.currentTime;
                    const hit = segments.find(
                        ([start, end]) => at >= start - HIT_BEFORE && at < end && end < queue.songs[0].duration,
                    );
                    if (!hit) return;
                    // A rejected seek escapes the surrounding sync try, so the
                    // rejection has to reach stop() through the promise chain
                    // or a permanently-failing seek repeats every POLL_MS.
                    Promise.resolve()
                        .then(() => queue.seek(Math.min(hit[1] + PAD_AFTER, queue.songs[0].duration - 1)))
                        .catch(() => stop(guildId));
                } catch {
                    stop(guildId);
                }
            }, POLL_MS);
            timer.unref();
            watchers.set(guildId, { timer, song, segments });
        }).catch(err => console.warn(`[sponsorblock] fetch failed for video ${videoId}: ${err?.message ?? err}`));
    }

    function setup() {
        // One combined listener per event (not extra ones) so the shared
        // DisTube emitter's listener budget stays where musicBot.js set it.
        distube
            .on('playSong', (queue, song) => start(queue, song))
            .on('finish', queue => stop(String(queue.id)))
            .on('disconnect', queue => stop(String(queue.id)));
    }

    return { setup, fetchSegments, enabledFor, stop, watchers };
};

module.exports.CATEGORIES = CATEGORIES;
