# HEARTBEAT

Copy to ~/.config/mochibuff/workspace/HEARTBEAT.md and edit.
The daemon runs this checklist every heartbeatMs (default 30 min).
Reply HEARTBEAT_OK = stay quiet; anything else is logged, written to
the daily note, and POSTed to notifyWebhook if configured.

- [ ] Did any queued task fail since the last heartbeat?
- [ ] Is the git working tree dirty with something that looks unfinished?
- [ ] Any TODO/FIXME added today that needs a follow-up task?
