# Heimdall 🛡️⚡

A self-contained DevOps & engineering agent powered by **Claude Code CLI**, driven from a web chat that runs from a local file on your machine. This branch (`minimal-web`) has no Telegram and no Tailscale. Every message is sealed end to end under a key derived from one secret you type, so the network path in between does not have to be trusted, and nothing is loaded from the internet (no CDN, no web fonts). Claude's own model calls go through the Bifrost sidecar, which needs to reach your Gemini endpoint. Use it to inspect Kubernetes clusters, build & push Docker images, edit code, and deploy Helm charts.

---

## Architecture

```text
   Local client file (opened from disk, holds no secret)
                  │
                  │ sealed messages: OPAQUE sign-in, then AES-256-GCM
                  │ (carried by any web server you put in front)
                  ▼
┌────────────────────────────────────────────────────────┐
│ Docker Compose Stack                                   │
│                                                        │
│   ┌────────────────────────────────────────────────┐   │
│   │ heimdall                                       │   │
│   │  • Sealed protocol on WEB_HOST_BIND:8787       │   │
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

Heimdall serves no page and no plain API: only the four sealed-protocol paths, and every failure is a bare `400` or `500`. It has no TLS of its own. Bind it to loopback (the default) and let a web server you already run carry it, or use any other path you like; the sealed channel does not depend on what carries it. Heimdall talks to Bifrost over the Compose network.

---

## Features

- **Web chat**: One secret (the server stores no password and no hash of it), session commands in the composer, markdown replies, light and dark themes, all in a local client file.
- **Terminal client**: `./heimdall-cli.sh [server-url]` (the local instance by default) for an interactive session or one-shot `-p "prompt"` use, over the same sealed channel.
- **End-to-end secret**: One secret signs you in and derives the keys that seal every message. The server stores no password and no hash of it.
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
./set-secret.sh
# Paste the two printed lines (WEB_OPAQUE_SETUP, WEB_OPAQUE_RECORD) into .env
```

Edit `.env` with your settings:
- `WEB_OPAQUE_SETUP` and `WEB_OPAQUE_RECORD`: Required. Heimdall does not start without both. See "Local client and end-to-end encryption" below.
- `GOOGLE_API_KEY`: Your Gemini API key.
- `HOST_REPO_PATH`: Path to your checked-out repository on the host.
- `GIT_PAT`: Personal Access Token for Git push/pull.
- `KUBECONFIG_BASE64`: Cluster kubeconfig (`cat ~/.kube/config | base64 | tr -d '\n'`) or mount `~/.kube` in `docker-compose.yml`.

Heimdall is published on `WEB_HOST_BIND:WEB_HOST_PORT`, which defaults to `127.0.0.1:8787` (this machine only). Set `WEB_HOST_BIND` to an internal interface address only if your web server runs on another host. Never publish it on a public interface. Anyone who can sign in can run commands with the tools in this container, including the mounted Docker socket and kubeconfig.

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
./set-secret.sh          # prints WEB_OPAQUE_SETUP and WEB_OPAQUE_RECORD
WEB_OPAQUE_SETUP='…' WEB_OPAQUE_RECORD='…' node src/index.mjs
```

This listens on plain HTTP at `127.0.0.1:8787` and serves only the sealed protocol, on your own machine (build a client with `node src/build-client.mjs http://127.0.0.1:8787/`). It uses the `claude` on your `PATH`. `WORKSPACE_DIR` (default `/workspace`) is where Claude works, and `SESSIONS_DIR` (default `~/.claude`) holds the session list.

---

## Putting a web server in front

Heimdall needs nothing from the web server except a path. For example, to reach it at `https://example.com/heimdall/web/` from nginx, which already terminates TLS for the domain:

```nginx
location /heimdall/web/ {
    proxy_pass http://127.0.0.1:8787/;
}
```

The trailing slash removes the prefix. No other setting is needed: the live stream is not buffered (Heimdall marks it `X-Accel-Buffering: no`) and pings every 20 seconds, which stays under nginx's default read timeout. If nginx runs on another host, set `WEB_HOST_BIND` to an internal address on the Heimdall host. Then build the client with the public address: `./build-client.sh https://example.com/heimdall/web/`.

What to expect on a shared domain:

- The web server's TLS settings apply, and it sees sizes, timing and addresses, but never content.
- Other pages on the same domain cannot use your session: there is no cookie, and the channel keys live only in the local client file. They could still send login attempts, which count toward the lockout.
- Nothing in front of Heimdall checks who is calling, so anyone who can reach the path can start sign-in attempts (see "Guessing").

---

## Local client and end-to-end encryption

TLS only protects each hop. A web server that terminates TLS in front of Heimdall, or a proxy your employer trusts on your machine, can read everything. The sealed channel protects the two ends instead, so the transport does not have to be trusted.

**One secret, no password on the server.** You choose one secret. It signs you in and it derives the keys that seal every message. Heimdall stores no password, no hash of it, and no key made from it. It stores two values from OPAQUE ([RFC 9807](https://www.rfc-editor.org/rfc/rfc9807)): its own OPAQUE keys (`WEB_OPAQUE_SETUP`) and a registration record (`WEB_OPAQUE_RECORD`) that only your secret can open. OPAQUE is an augmented password-authenticated key exchange. The secret never leaves your browser, not even blinded in a form the server could test guesses against. Both sides prove they know the secret, and the proof also yields a fresh 512-bit session key. The client checks the server's proof before it sends its own, so a server that does not hold your registration is refused before anything testable is sent.

From that session key, HKDF-SHA-256 derives separate keys for each direction and for the event stream. Every message is sealed with AES-256-GCM under a key per direction and a counter, so altered, replayed, reordered, or removed messages are rejected. Messages are padded to 512-byte blocks, and every call goes to one path, so the wire shows neither what you sent nor which operation it was. The OPAQUE implementation is [`@serenity-kit/opaque`](https://github.com/serenity-kit/opaque) (Rust, compiled to WebAssembly, with a published security review), vendored unmodified in `src/vendor/` with its hash in `OPAQUE-SOURCE.txt`. The glue code (framing, counters, lockout) is this repository's and has not been independently reviewed.

**Why the client is a local file.** The page's JavaScript would otherwise arrive over the transport you do not trust, and whoever sits in the middle could swap it for code that captures your secret. The local client is one HTML file you keep on your machine. Heimdall never serves it, and its content-security policy allows only its own scripts and one server address. It holds no secret, so it needs no special care beyond not letting someone replace it.

1. `./set-secret.sh` asks for your secret twice (12 characters or more, without echo) and prints `WEB_OPAQUE_SETUP=...` and `WEB_OPAQUE_RECORD=...`. Put both lines in `.env` and run `docker compose up -d --build heimdall`. Heimdall now serves no page and no plain API. To change the secret later, run `./set-secret.sh --rotate`, which keeps the setup and prints a new record.
2. `./build-client.sh https://example.com/heimdall/web/` writes `heimdall-client.html` with the server address inside and nothing else that is private.
3. Open that file from disk and type your secret. A channel lasts 12 hours or until Heimdall restarts or you sign out; reloading the page asks for the secret again, because nothing is kept in the browser.

The server address can be a path on a shared domain (see the section above). The web server forwards the sealed messages; it sees sizes and timing, not content.

### Terminal client

`./heimdall-cli.sh` is the same client for the terminal. It uses the same OPAQUE sign-in and sealed channel as the browser file. It needs either Node 22 or Docker on the machine you connect from, and no install step: with Node it runs `src/cli.mjs` directly, and without Node it builds and runs a small container (`Dockerfile.cli`, about 235 MB, no dependencies, runs as a non-root user with a read-only filesystem and no capabilities). The image is tagged with a hash of the client files, so it is rebuilt when they change. Set `HEIMDALL_CLI_DOCKER=1` to use the container even when Node is installed.

To use it from a machine that has only Docker, copy this repository (or just `heimdall-cli.sh`, `Dockerfile.cli`, `Dockerfile.cli.dockerignore`, and `src/cli.mjs`, `src/channel-client.mjs`, `src/build-client.mjs`, `src/opaque-params.mjs`, `src/vendor/`) and run the script. In container mode a local address (including the default) is pointed at the host for you, as `host.docker.internal`. For another setup, set `HEIMDALL_DOCKER_NETWORK` (for example `host` on Linux, or Heimdall's compose network with `http://heimdall:8787/ --allow-insecure-http`).

```bash
./heimdall-cli.sh                                              # the local instance, http://127.0.0.1:8787/
./heimdall-cli.sh https://example.com/heimdall/web/            # a remote one
./heimdall-cli.sh https://example.com/heimdall/web/ -p "which pods are failing?"
echo "summarize the last deploy" | HEIMDALL_SECRET=... ./heimdall-cli.sh https://example.com/heimdall/web/
```

- The secret is asked for with hidden input. For scripts, set `HEIMDALL_SECRET` (it is then visible to your shell history and process environment, so prefer the prompt for interactive use). With no URL argument it connects to `http://127.0.0.1:8787/`, where `docker compose up` publishes Heimdall; `HEIMDALL_URL` changes that default.
- In a session, type messages and server commands (`/help`, `/sessions`, `/switch`, `/model`, `/status`, and so on) exactly as in the browser. `/clear` clears the screen, `/exit`, Ctrl+D, or Ctrl+C leaves (Ctrl+C first clears what you were typing). Leaving never stops a task: it belongs to the server and keeps running, and when you start the client again it attaches to it: it shows how long the task has been running, the tool calls it has made so far (the last 20), any text already produced, and the queued messages, then continues live from there and prints the answer when it finishes. Type `/cancel` in a session to stop a task. With `-p`, Ctrl+C also just detaches (exit code 130) and the task carries on.
- When a session opens it shows the last 4 messages in full, as written and with their line breaks and times, so you can see where you left off. `/history [n|all]` prints more (10 by default) at any point, and `--history <n|all>` or `HEIMDALL_HISTORY` changes how many show on opening (`0` shows none). The server keeps the last 80 messages of a session.
- Tool calls show live as `▸ Bash  command`. The answer text appears when the task finishes (Claude Code only sends it then), the same as in the browser; if the server does send partial text, the client prints it as it arrives. Replies are printed as plain text, not rendered markdown. Messages you type while a task runs are queued by the server. A multi-line paste is sent as one message.
- With `-p` (or a prompt piped on stdin) it sends one message and exits. The answer goes to stdout and tool and status lines go to stderr, so `-p ... > answer.txt` captures only the answer. The exit code is 1 if the task failed or was canceled.
- Plain `http://` is accepted only for this machine, unless you pass `--allow-insecure-http`. The same lockout applies as for the browser: eight wrong secrets lock sign-in for a minute.
- The session ends after 12 hours or a server restart; start the client again to sign in. The terminal client and the browser can be open at once and share the same sessions.

**Guessing.** A guess can only be tested by running a login against Heimdall, and only the client can tell whether it worked. So every login start counts as an attempt and only a finished login gives it back: eight wrong secrets lock sign-in for a minute. The lockout is shared by everyone (a web server in front hides who is calling), so anyone who can reach the path can keep you locked out, and the number of guesses anyone can try is limited to about eight a minute in total. If that matters, restrict who can reach the path (an allowlist or a network boundary at the web server). Offline guessing is only possible for someone who obtains both `WEB_OPAQUE_SETUP` and `WEB_OPAQUE_RECORD` (a copy of `.env` has both), so keep `.env` private and use a long secret. The key stretching (Argon2id, 64 MiB) slows each guess further.

What this does not hide: message sizes (in 512-byte steps), timing, and the two addresses. It does not protect a machine that is already compromised, or the leg from Heimdall to Google.

---

## Sign-in and error behavior

- There is no cookie, no session store, and no password or hash on the server. A signed-in channel exists only in memory, lasts 12 hours, and ends when Heimdall restarts.
- Eight login starts that do not finish lock sign-in for a minute. A web server in front hides who is calling, so the lockout applies to everyone for that minute.
- Errors say nothing about the service. Heimdall answers every failure with a bare `400` (the request was not acceptable, for any reason) or `500` (something broke), with no body and no content type. A wrong secret, a locked sign-in, a stale session, a bad message, and an unknown path all look the same. The reason goes only to the server log, and never includes message text. Inside the sealed channel the client's own messages (for example "Wrong password") are produced in your browser, not sent by the server.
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
