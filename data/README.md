# Runtime state directory.
#
# The bot writes here instead of the repository root so `update` (git pull) can
# never touch it:
#   feedback.txt / feedback.sqlite — one record per `feedback` command (SQLite
#                                    when better-sqlite3 loaded; feedback.txt
#                                    is imported to feedback.txt.imported once)
#   reaction-roles.json   — menus this bot posted (v2: per-message records)
#   watch.json            — `watch add` live-stream followers (Twitch/YouTube)
#   history.json          — play history (recently played, most played/skipped)
#   queue-resume.json     — queue snapshots so a restart re-queues what was playing
#   pending-restart.json  — `update`/`reboot` warning record → "back up" announce
#   sounds/               — soundboard clips (sfx add)
#   logs/mockbot.log      — persistent file log (+ rotated archives) read by `logs`
#   guilds.json           — per-guild settings (prefix, 247, autoplay, voteSkip, modlog)
#   playlists.json        — `playlist save` snapshots, per guild
#   reminders.json        — pending `remind` entries (absolute timestamps)
#   runtime-config.json   — web-portal overrides layered over config.json
#   command-toggles.json  — which commands are on/off, globally and per guild
#   usage.json            — command use counters (per guild + overall)
#   audit.log             — every change made through the web portal
#
# Everything in this folder is gitignored except this file.
