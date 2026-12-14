# Heimdall 🛡️⚡

A self-contained DevOps & engineering agent powered by **Claude Code CLI**. Drive it from **Telegram**, or from a password-protected web chat published only on your tailnet. Use it to inspect Kubernetes clusters, build & push Docker images, edit code, and deploy Helm charts.

---

## Architecture

```text
   Telegram (long-poll)          Browser on your tailnet
            │                              │
            │                    Tailscale Serve (HTTPS)
            │                              │
            ▼                              ▼
┌────────────────────────────────────────────────────────┐
│ Docker Compose Stack                                   │
│                                                        │
│   ┌────────────────────────────────────────────────┐   │
│   │ bifrost (:8080)                                │   │
│   │  AI Gateway translating Anthropic to Gemini    │   │
│   └───────────────────────▲────────────────────────┘   │
│                           │ (http://bifrost:8080)      │
│   ┌───────────────────────┴────────────────────────┐   │
│   │ heimdall                                       │   │
│   │  • Telegram adapter + web UI on 127.0.0.1:8787 │   │
│   │  • Headless Claude Code CLI                    │   │
│   │  • Toolchain: Docker, Kubectl, Helm, Git, Py   │   │
│   └───────────────────────┬────────────────────────┘   │
└───────────────────────────┼────────────────────────────┘
                            ▼
          Mounted Workspace & Cluster Resources
```

---

## Features

- **ChatOps via Telegram**: Command Claude Code from mobile or desktop Telegram using long-polling (no open ports or webhooks required).
- **Web chat on your tailnet**: Same agent in the browser. One password, optional Tailscale login allowlist, and a Compose sidecar that serves HTTPS only inside the tailnet. The web port is loopback and is not published on the host.
- **Gemini via Bifrost**: Routes Claude Code through local Bifrost sidecar to Google Gemini models (`gemini-3.8-flash`, `gemini-4-argon`).
- **DevOps Toolchain**: Pre-installed `docker`, `kubectl`, `helm 3`, `node 22`, `git`, and `python3`.
- **Host Git Mounting**: Mounts your repository from host (`HOST_REPO_PATH`).
- **Container-Isolated PAT**: `GIT_PAT` is stored strictly inside container memory/config (`/root/.git-credentials`) and never touches the host's `.git/config`.
- **In-Memory Encryption**: Encrypts `.env` to `.env.enc` with OpenSSL AES-256; `./start.sh` decrypts directly into memory with zero plaintext credentials on disk.
- **Destructive Action Guardrail**: Asks for user confirmation in chat before running destructive commands (`kubectl delete`, `helm uninstall`, `git push --force`, `rm -rf`, `docker system prune`).

---

## Quick Start

### 1. Clone & Configure

```bash
git clone https://github.com/anoop-dhiman/heimdall.git
cd heimdall/

cp .env.example .env
```

Edit `.env` with your credentials:
- `TELEGRAM_BOT_TOKEN`: From [@BotFather](https://t.me/botfather). Leave empty to run the web UI only.
- `ALLOWED_TELEGRAM_USER_IDS`: Your numeric ID from [@userinfobot](https://t.me/userinfobot).
- `GOOGLE_API_KEY`: Your Gemini API key.
- `HOST_REPO_PATH`: Path to your checked-out repository on the host.
- `GIT_PAT`: Personal Access Token for Git push/pull.
- `KUBECONFIG_BASE64`: Cluster kubeconfig (`cat ~/.kube/config | base64 | tr -d '\n'`) or mount `~/.kube` in `docker-compose.yml`.
- `WEB_PASSWORD_HASH` and `TS_AUTHKEY`: Only for the web chat. Generate the hash with `./hash-password.sh` before encrypting `.env`. See [Web chat](#web-chat).

### 2. Encrypt Secrets & Start

```bash
# Encrypt .env -> .env.enc and shred plaintext file
./encrypt-env.sh

# Decrypt directly into memory and launch stack
./start.sh
```

View logs:
```bash
docker compose logs -f
```

Stop stack:
```bash
./stop.sh
```

### Web chat

Set the hash and auth key in `.env` before `./encrypt-env.sh`. The web UI runs beside Telegram, and each channel keeps its own Claude sessions.

```bash
./hash-password.sh
# Paste the printed scrypt: line into WEB_PASSWORD_HASH

# Optional: only these Tailscale logins may try the password
# WEB_ALLOWED_LOGINS=you@example.com

# Reusable auth key from https://login.tailscale.com/admin/settings/keys
# TS_AUTHKEY=tskey-auth-...
# TS_HOSTNAME=heimdall
```

`./start.sh` launches the Tailscale sidecar when both `WEB_PASSWORD_HASH` and `TS_AUTHKEY` are set. Open `https://<TS_HOSTNAME>.<your-tailnet>.ts.net` and sign in. The same slash commands (`/new`, `/model`, `/cancel`, `/status`, …) work in the composer.

Do not publish port 8787. Tailscale Serve is the only path to the page, and Funnel stays off.

Upgrade images and restart (keeps volumes):
```bash
# Pull the Bifrost image, rebuild Heimdall, recreate containers
./upgrade.sh
```

To edit credentials later:
```bash
./decrypt-env.sh   # Decrypts back to .env
# Edit .env...
./encrypt-env.sh   # Re-encrypts and shreds plaintext
```

---

## Bot Commands

| Command | Description |
|---|---|
| `/sessions` | Interactive session manager with inline buttons to switch, create, and delete Claude sessions |
| `/switch <name>` | Switch active conversation to a session by name (e.g. `/switch k8s-debug`) |
| `/new [name]` | Reset active session, or create and switch to a new named session (`/new <name>`) |
| `/compact [focus]` | Compact conversation context to summarize history and free memory/tokens |
| `/model [alias]` | Show or pin the model for the active session (`/model opus`, `/model clear`) |
| `/current` | Display details for the active session (name, Claude session ID, model, last active) |
| `/delete [name]` | Delete a saved session (or open the delete picker menu) |
| `/status` | View task, active session, Git branch/commit, Kubernetes context, and Docker state |
| `/cancel` | Abort currently running task |
| `/cancelall` | Abort running task and clear the entire queue |
| `/queue` | View messages queued behind the running task |
| `/clearqueue` | Cancel all queued messages |
| `/help` | Show command menu and usage instructions |
