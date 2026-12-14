# Agent Deck

A self-hosted web cockpit to run several [Claude Code](https://claude.com/claude-code) agents per project on a VPS, from any browser.

Projects on the left, up to 24 agents per project in the middle, a file tree and editor on the right. Agents live in tmux sessions, so they survive page reloads, server restarts and even reboots.

> The interface is currently in French. Contributions for i18n are welcome.

## Features

- **Up to 24 agents per project** (4 by default, adjustable per project), each in its own terminal, with resume of previous conversations.
- **Persistent sessions**: agents run in tmux and keep working while you're away. Reopen the browser and pick up where they are.
- **Attention badges and notifications** when an agent finishes or waits for an answer.
- **Team view**: one card per agent (Agent Deck number ↔ Claude session name, state, task, last exchanges) and a live feed of the messages agents send each other, across one project or all of them. Click a party to jump to that agent.
- **Task label in each agent header**: Haiku sums up what the agent is working on (refreshed every few prompts); click it to write your own.
- **Claude and Codex side by side**: each slot can run Claude Code or [OpenAI Codex CLI](https://github.com/openai/codex) (tested with 0.177.4), with the same unattended mode, agent prompt, state badges, resume after restart, task label, team view and `deck` commands. A badge in each terminal header says which one runs. Several Codex accounts (one `CODEX_HOME` each, under `~/.codex-accounts`), signed in with the device-code flow, with plan usage read from Codex itself. See "How Codex is launched" below.
- **Several Claude accounts** with plan usage bars (same data as `/usage` in Claude Code); each agent is pinned to the account you chose, never switched automatically.
- **GitHub integration** (`gh`): clone any repo you have access to in one click, accept pending repository invitations, or create a new repo straight from the UI. Each project's top bar has a one-click **Invite** button that adds your usual collaborator to the project's GitHub repo (your most frequent collaborator by default, or the `invitee` handle set in `data/config.json`).
- **Free agent**: a scratch space for general questions, outside any project.
- **File tree + Monaco editor** with git status and diff view; upload files by drag and drop.
- **Paste or drop files into a terminal**: the file lands in the project and its path is typed for the agent.
- **Voice control** (optional, needs an OpenAI key): talk to your agents, get spoken replies.
- Single-user, token-protected, listens on localhost only.

## Requirements

- A Linux server (tested on Ubuntu 22.04/24.04) with Node.js 20+, tmux, git, jq and the GitHub CLI (`gh`). The installer takes care of these on Debian/Ubuntu.
- A Claude subscription (Pro/Max) or API access, logged in through Claude Code.

## Install

```bash
git clone https://github.com/pejisdev/agentdeck.git ~/agentdeck
~/agentdeck/install.sh
```

The script installs the dependencies, creates a `systemd` service (`agentdeck.service`) and prints the URL and the access token. The server only listens on `127.0.0.1:7700`. To reach it:

```bash
# SSH tunnel from your machine
ssh -N -L 7700:127.0.0.1:7700 user@your-server
# then open http://localhost:7700/?token=<token>
```

or put a reverse proxy / Cloudflare Tunnel with HTTPS in front of it.

Then, in the UI: **Comptes Claude → Se connecter**, and **+ Ajouter un projet → Connecter GitHub** to clone your repos.

## Configuration

Everything lives in `data/` (git-ignored):

| File | Content |
|---|---|
| `data/config.json` | project roots, accounts, commands, auto-resume, voice settings |
| `data/token` | the access token (regenerate by deleting it and restarting) |
| `data/secrets.env` | `OPENAI_API_KEY=...` for voice transcription and speech |

Useful environment variables: `PORT` (default 7700), `HOST` (default 127.0.0.1).

### Opening terminal links in another browser (Windows)

A web page always opens links in the browser that shows it, so an Agent Deck installed as an app from Brave or Chrome opens every link there. To send them to Firefox instead, set `"windowsLinkHandler": true` in `data/config.json`, restart the service, then on the Windows PC download and run `http://localhost:7700/windows/agentdeck-links.cmd` once. It registers an `agentdeck-open:` protocol for the current user that hands the link to Firefox. The browser asks once to allow it. Other clients (Linux, macOS, phone) keep the normal behaviour.

## Security notes

- **Agents are launched with `--dangerously-skip-permissions` by default.** This is deliberate: the cockpit is meant for unattended work on a dedicated VPS. Don't run it on a machine holding anything you're not ready to let an agent touch. You can change the commands in `data/config.json`.
- The web UI gives full terminal access to whoever holds the token. Keep it behind SSH or an authenticated HTTPS proxy. Never expose port 7700 directly.
- Claude credentials stay in `~/.claude` (and `~/.claude-accounts/<name>` for extra accounts) on the server.

## How it works

- `server.js`: Express + WebSocket server. Spawns `tmux` sessions on a dedicated socket (`agentdeck`), attaches them to the browser through `node-pty` and xterm.js.
- `hooks/`: small Claude Code hooks, installed into `~/.claude/settings.json` at startup, that report agent state (working / waiting / done) and the current conversation id.
- `public/`: vanilla JS front end, no build step.

## How Codex is launched

`codex --dangerously-bypass-approvals-and-sandbox --no-daemon -C <project>` plus `-c` overrides: the agent prompt as
`developer_instructions` (added to Codex's own instructions), the project marked trusted (no trust screen), the update
check off, a terminal title carrying the run state (`Working` / `Ready` / `Action Required`, read by Agent Deck), and
Agent Deck's state hooks (SessionStart, UserPromptSubmit, Stop) together with their trust hashes. These hooks live in the
`-c` layer, so Agent Deck never writes to `~/.codex/config.toml`. Conversations are read from
`$CODEX_HOME/sessions/**/rollout-*.jsonl` and resumed with `codex resume <id>`. Code: `codex.js`.

## License

MIT
