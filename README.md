# NOCTMAIL

Self-hosted, custom-domain temporary email inbox powered by **Cloudflare Email Routing + Cloudflare Email Worker** and a lightweight **Node.js 22 + SQLite** backend.

Create unlimited instant email addresses on your own domains without opening SMTP port 25 or paying for mail hosting.

---

## Screenshots

### Inbox & Live OTP Reader
![NOCTMAIL Inbox](assets/inbox.png)

### Address History
![NOCTMAIL History](assets/riwayat.png)

### Public REST API
![NOCTMAIL API](assets/api.png)

---

## Features

- **Unlimited Catch-All Addresses:** Use any custom or random address across one or multiple domains (`anything@yourdomain.com`).
- **Real-Time Inbox (SSE):** Incoming emails appear immediately via Server-Sent Events with automatic polling fallback.
- **OTP & Link Extraction:** Automatically detects 4–8 digit verification codes (1-click copy) and clean verification links.
- **Safe Email Viewer:** Sandboxed HTML preview (`<iframe sandbox>`) and clean plain-text fallback view.
- **Persistent Address History:** Email contents auto-expire after a configurable retention period (default 24 hours), while used addresses remain saved in history so they can be reused anytime.
- **Public REST API:** Built-in endpoints for listing messages, long-polling for OTPs (`/api/wait`), streaming events (`/api/events`), and managing address history.
- **Zero Heavy Dependencies:** Uses Node.js 22 built-in `node:http` + `node:sqlite`, with only `postal-mime` for RFC-compliant MIME parsing.
- **100% Cloudflare Free Tier Compatible:** Uses Cloudflare Email Routing + Email Worker (up to 100,000 inbound emails/day on the Free plan).

---

## Architecture

```text
Sender (Gmail, GitHub, etc.)
        │
        ▼
Cloudflare Email Routing (Catch-All: *@yourdomain.com)
        │
        ▼
Cloudflare Email Worker (worker/index.js)
        │  POST /api/inbound (with X-Webhook-Secret)
        ▼
NOCTMAIL Server (Node.js 22 + SQLite)
        │
        ▼
Web UI (Inbox / Riwayat / API) & REST API
```

---

## Requirements

- **Node.js 22.12+** (uses built-in `node:sqlite`)
- **Cloudflare account** (Free plan works) with at least one active domain
- **HTTPS endpoint** pointing to your NOCTMAIL server (e.g., via Cloudflare Tunnel, Caddy, or Nginx)

---

## 1. Server Installation

```bash
# 1. Clone the repository
git clone <your-repo-url> noctmail
cd noctmail

# 2. Install dependency (postal-mime)
npm install

# 3. Create environment config
cp .env.example .env
```

Edit `.env` and set your domains and a strong random `WEBHOOK_SECRET`:

```bash
# Generate a random secret
openssl rand -hex 24
```

Example `.env`:

```env
HOST=0.0.0.0
PORT=8080
DOMAINS=domain1.com,domain2.com
WEBHOOK_SECRET=replace-with-a-long-random-hex-secret
RETENTION_HOURS=24
DB_PATH=./data/tempmail.db
```

Start the server:

```bash
npm start
```

Verify health:

```bash
curl -s http://127.0.0.1:8080/healthz
```

### Running in Production (systemd)

Create `/etc/systemd/system/noctmail.service`:

```ini
[Unit]
Description=NOCTMAIL Custom-Domain Temp Mail
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/noctmail
ExecStart=/usr/bin/node /opt/noctmail/server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now noctmail
```

Expose port `8080` over HTTPS using **Cloudflare Tunnel** (`http://localhost:8080` → `https://mail.yourdomain.com`), **Caddy**, or **Nginx**.

---

## 2. Cloudflare Setup

### Step A — Deploy the Email Worker

You can deploy `worker/index.js` either via **Cloudflare Dashboard** or **Wrangler CLI**.

#### Option 1: Cloudflare Dashboard (No CLI needed)
1. Go to **Workers & Pages → Create → Create Worker** and name it `noctmail-ingest`.
2. Paste the contents of [`worker/index.js`](worker/index.js) and click **Deploy**.
3. Open **Settings → Variables and Secrets** on that Worker and add:
   - `WEBHOOK_URL` (Text): `https://mail.yourdomain.com/api/inbound`
   - `WEBHOOK_SECRET` (Secret): the exact same `WEBHOOK_SECRET` from your server `.env`

#### Option 2: Wrangler CLI
```bash
cd worker
cp wrangler.toml.example wrangler.toml
# Edit wrangler.toml -> set WEBHOOK_URL to your public URL
npx wrangler deploy
npx wrangler secret put WEBHOOK_SECRET
```

### Step B — Enable Email Routing & Catch-All

For each domain you want to receive email on:
1. Open the domain in Cloudflare Dashboard → **Email → Email Routing**.
2. Click **Enable Email Routing** (Cloudflare automatically adds the required MX and SPF records).
3. Go to **Routing rules → Catch-all address**:
   - Set status to **Active**.
   - Click **Edit** → Action: **Send to a Worker** → select **`noctmail-ingest`** → **Save**.

---

## 3. Adding or Removing Domains Later

You do **not** need to create a new Worker when adding more domains.

1. **In Cloudflare:** Open the new domain → **Email → Email Routing** → enable it → set **Catch-all address** to **Send to a Worker (`noctmail-ingest`)**.
2. **On your server:** Edit `.env` and append the domain to `DOMAINS` (comma-separated, no spaces):
   ```env
   DOMAINS=domain1.com,domain2.com,newdomain.com
   ```
3. **Restart the server** (`systemctl restart noctmail` or `pkill -f server.mjs` if using a loop runner) and refresh the web UI.

To remove a domain, remove it from `DOMAINS` in `.env`, restart the server, and disable Catch-All / Email Routing for that domain in Cloudflare.

---

## 4. Configuration Reference

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Listen interface |
| `PORT` | `8080` | HTTP listen port |
| `DOMAINS` | `example.com` | Comma-separated list of active catch-all domains |
| `WEBHOOK_SECRET` | *(required)* | Shared secret verified via `X-Webhook-Secret` header on `/api/inbound` |
| `DELETE_PIN` | *(required)* | PIN required via `X-Delete-Pin` header to delete addresses from history |
| `RETENTION_HOURS` | `24` | Hours before email bodies are auto-deleted (address history is kept) |
| `DB_PATH` | `data/tempmail.db` | SQLite database file path |

---

## 5. REST API Reference

Replace `BASE` with your deployed URL (e.g. `https://mail.yourdomain.com`).

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/healthz` | Server health, active domains, stored email count, uptime |
| `GET` | `/api/domains` | List configured domains |
| `GET` | `/api/messages?email=<addr>` | List up to 50 newest messages with preview and extracted OTP |
| `GET` | `/api/messages/:id` | Fetch full message (HTML, plain text, OTP, extracted links) |
| `GET` | `/api/wait?email=<addr>&q=&timeout=25` | Long-poll up to 25 seconds for a new matching email/OTP |
| `GET` | `/api/events?email=<addr>` | Real-time SSE stream (`hello`, `mail`) |
| `GET` | `/api/addresses` | List saved address history and message counts |
| `POST` | `/api/addresses` | Save/touch an address in history (`{"email":"..."}`) |
| `DELETE` | `/api/addresses?email=<addr>` | Remove an address from history |
| `DELETE` | `/api/messages?email=<addr>` | Clear all messages for an address (keeps address history) |
| `DELETE` | `/api/messages/:id` | Delete a single message |
| `POST` | `/api/inbound` | Protected webhook endpoint for Cloudflare Email Worker |

### Quick `curl` Examples

```bash
BASE="https://mail.yourdomain.com"
EMAIL="demo@domain1.com"

# List inbox messages
curl -s "$BASE/api/messages?email=$EMAIL"

# Wait up to 25s for an incoming verification email / OTP
curl -s "$BASE/api/wait?email=$EMAIL&q=verify&timeout=25"

# List saved address history
curl -s "$BASE/api/addresses"
```

---

## Security Notes

- Never commit `.env` or `data/tempmail.db` to Git (both are listed in `.gitignore`).
- Inbound emails are rendered inside `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` to prevent script execution.
- Because the web UI and public API do not require login by default, anyone who knows or guesses an address can read its inbox. If you want a private personal inbox, place **Cloudflare Access** (Zero Trust) in front of your hostname.

---

## License

MIT
