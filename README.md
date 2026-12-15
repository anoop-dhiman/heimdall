# Heimdall 🛡️⚡

A self-contained DevOps & engineering agent powered by **Claude Code CLI**, driven from a password-protected web chat. This branch (`minimal-web`) has no Telegram and no Tailscale: the web UI is the only way in, it is served only over HTTPS with **mandatory client certificates**, and the page loads nothing from the internet (no CDN, no web fonts), so it fits an isolated network. Claude's own model calls go through the Bifrost sidecar, which needs to reach your Gemini endpoint. Use it to inspect Kubernetes clusters, build & push Docker images, edit code, and deploy Helm charts.

---

## Architecture

```text
   Browser with a client certificate
                  │
                  │ HTTPS (mutual TLS)
                  ▼
┌────────────────────────────────────────────────────────┐
│ Docker Compose Stack                                   │
│                                                        │
│   ┌────────────────────────────────────────────────┐   │
│   │ proxy (Caddy)                                  │   │
│   │  Published on WEB_HOST_BIND:8443               │   │
│   │  Rejects clients without a certificate         │   │
│   └───────────────────────┬────────────────────────┘   │
│                           ▼  Unix socket (volume)      │
│   ┌────────────────────────────────────────────────┐   │
│   │ heimdall (web UI on a socket, no web port)     │   │
│   │  • Headless Claude Code CLI                    │   │
│   │  • Toolchain: Docker, Kubectl, Helm, Git, Py   │   │
│   └───────────┬────────────────────────┬───────────┘   │
│               ▼ http://bifrost:8080    │               │
│   ┌───────────────────────────┐        │               │
│   │ bifrost                   │        │               │
│   │  Anthropic -> Gemini      │        │               │
│   └───────────────────────────┘        │               │
└────────────────────────────────────────┼───────────────┘
                                         ▼
                    Mounted Workspace & Cluster Resources
```

The proxy reaches Heimdall through a Unix socket in a volume that only these two containers mount (read-only for the proxy). Heimdall opens no web port on any network, so no other container can connect to it, and the two restart independently. Heimdall talks to Bifrost over the Compose network, and Bifrost cannot reach the web UI.

---

## Features

- **Web chat**: One password (stored only as a scrypt hash), session commands in the composer, markdown replies, light and dark themes.
- **Two locks on the door**: A browser needs a certificate from your private CA to even complete the TLS handshake, and then the password to sign in.
- **Gemini via Bifrost**: Routes Claude Code through the local Bifrost sidecar to Google Gemini models (`gemini-3.8-flash`, `gemini-4-argon`).
- **DevOps Toolchain**: Pre-installed `docker`, `kubectl`, `helm 3`, `node 22`, `git`, and `python3`.
- **Host Git Mounting**: Mounts your repository from the host (`HOST_REPO_PATH`).
- **Container-Isolated PAT**: `GIT_PAT` is stored strictly inside the container and never touches the host's `.git/config`.
- **In-Memory Encryption**: Encrypts `.env` to `.env.enc` with OpenSSL AES-256; `./start.sh` decrypts directly into memory with zero plaintext credentials on disk.
- **Destructive Action Guardrail**: Asks for confirmation in chat before running destructive commands (`kubectl delete`, `helm uninstall`, `git push --force`, `rm -rf`, `docker system prune`).

---

## Quick Start

### 1. Clone & Configure

```bash
git clone https://github.com/anoop-dhiman/heimdall.git
cd heimdall/
git switch minimal-web

cp .env.example .env
./hash-password.sh
# Paste the printed scrypt: line into WEB_PASSWORD_HASH
```

Edit `.env` with your settings:
- `WEB_PASSWORD_HASH`: Required. Heimdall does not start without it.
- `GOOGLE_API_KEY`: Your Gemini API key.
- `HOST_REPO_PATH`: Path to your checked-out repository on the host.
- `GIT_PAT`: Personal Access Token for Git push/pull.
- `KUBECONFIG_BASE64`: Cluster kubeconfig (`cat ~/.kube/config | base64 | tr -d '\n'`) or mount `~/.kube` in `docker-compose.yml`.

### 2. Create the certificates (required)

`./start.sh` and `./upgrade.sh` refuse to run until these exist.

```bash
# A private CA and a server certificate for every name or address you will type in the browser
./gen-certs.sh init heimdall.internal 10.0.0.5

# One certificate per person or device; prints the import password once
./gen-certs.sh client anoop-laptop
```

Files land in `certs/` (gitignored). On each browser machine:
1. Trust `certs/ca.crt` as a root certificate, so the browser accepts the server certificate.
2. Import `certs/client-<name>.p12` with the password the script printed, so the browser can present it.

Then open `https://<name>:8443`. A browser without the certificate cannot get past the handshake.

The proxy is published on `WEB_HOST_BIND:WEB_HOST_PORT`, which defaults to `127.0.0.1:8443` (this machine only). Set `WEB_HOST_BIND` to an internal interface address to serve other hosts. Never publish it on a public interface. Anyone who gets in can run commands with the tools in this container, including the mounted Docker socket and kubeconfig.

Keep `certs/ca.key` somewhere safe. It signs new client certificates, and the running stack never reads it. To lock out a lost device, move `certs/` aside and run both commands again, then re-import the new certificates.

### 3. Encrypt Secrets & Start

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

### Run without Docker

```bash
./hash-password.sh
WEB_PASSWORD_HASH='scrypt:…' WEB_SECURE_COOKIE=0 node src/index.mjs
```

This listens on plain HTTP at `127.0.0.1:8787` with no proxy and no client certificate, so use it for development on your own machine only. It uses the `claude` on your `PATH`. `WORKSPACE_DIR` (default `/workspace`) is where Claude works, and `SESSIONS_DIR` (default `~/.claude`) holds the session list.

---

## Sign-in protection

- Client certificates are checked by the proxy before any request reaches Heimdall. Only TLS 1.3 is accepted. TLS 1.3 encrypts the client certificate during the handshake, so its name is not visible on the wire. The server name the browser asks for (for example `heimdall.internal`) is still visible.
- The login cookie is `HttpOnly`, `Secure`, and `SameSite=Strict`, lasts 12 hours, and is held in memory, so a restart signs everyone out.
- Eight wrong passwords lock sign-in for a minute. Behind the proxy every client shares one address, so the lockout applies to everyone for that minute.
- State-changing requests must carry the `X-Heimdall-Request` header.
- Message text is kept out of the logs. The spawn line shows `<prompt: N chars>`, and failed starts log the error message only. The text is still stored in the chat history and visible to `ps` inside the container while Claude runs.
- There is one operator account and one set of sessions, stored in `web-sessions.json` inside the `claude_sessions` volume.

---

## Chat commands

Type `/` in the composer to see these.

| Command | Description |
|---|---|
| `/sessions` | List sessions and show which is active |
| `/new [name]` | Create and switch to a named session, or clear the active one when no name is given |
| `/switch <name>` | Switch to another session |
| `/delete <name>` | Delete a saved session |
| `/current` | Show the active session |
| `/model [alias]` | Show or pin the model for the active session (`/model opus`, `/model clear`) |
| `/compact [focus]` | Compact conversation context to summarize history and free tokens |
| `/status` | View task, session, Git branch/commit, Kubernetes context, and Docker state |
| `/cancel` | Abort the running task |
| `/cancelall` | Abort the running task and clear the queue |
| `/queue` | View messages queued behind the running task |
| `/clearqueue` | Cancel all queued messages |
| `/help` | Show the command list |

One task runs at a time. A message sent while a task is running waits in the queue, and session changes wait until the task finishes or is cancelled.
