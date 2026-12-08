# nextcloud-mcp-apps

An MCP server for [Nextcloud](https://nextcloud.com) Calendar and Tasks (CalDAV) that does more than
return JSON. When you ask Claude or ChatGPT about your day, it can answer with an interactive view
in the chat: an agenda, a week or month calendar you can drag events on, and your reminders, ready
to tick off.

![Week calendar, a meeting dragged to another day](docs/screenshots/calendar-drag.gif)

![Agenda](docs/screenshots/agenda.png)

| Calendar, week | Calendar, month |
| --- | --- |
| ![Week](docs/screenshots/calendar.png) | ![Month](docs/screenshots/month.png) |

![Reminders](docs/screenshots/reminders.png)

## Why this one

- **The chat gets a UI, not a JSON dump.** Agenda, week and month calendar, reminders — rendered as [MCP Apps](https://modelcontextprotocol.io/extensions/apps) in Claude, ChatGPT and VS Code; a drag or a tick is written straight to Nextcloud, with Undo.
- **Sign-in is Nextcloud's own.** Login Flow v2: the password never reaches this server, 2FA and SSO just work, and revoking access deletes the app password it created.
- **What CalDAV keeps, it shows.** Events and Tasks to-dos read over CalDAV, in the user's timezone; a repeating event keeps its hour across summer time.
- **Two modes.** One Nextcloud for a team or family, or any address for a public server (private networks refused by default) — plus a plain shared-token mode.
- **Tested like production.** 238 tests: unit, live integration against a real Nextcloud, the whole sign-in flow in a browser, and the views end to end in a real MCP Apps host.

## What you get

**Views** ([MCP Apps](https://modelcontextprotocol.io/extensions/apps)). They render inside any
host that supports MCP Apps, including Claude (web and desktop), ChatGPT and VS Code:

| Tool | View |
| --- | --- |
| `nextcloud_show_agenda` | Today and the days after it: the events of each day and the reminders due that day; what is overdue stands at the top |
| `nextcloud_show_calendar` | A week with the hours of the day, or a month. Drag an event to another day or time; the view loads the weeks you scroll on to |
| `nextcloud_show_reminders` | Reminders by due date, list or priority. Tick one off, with Undo |

Changes made in a view are written to Nextcloud at once. Views take their colors and fonts from
the host, in light and dark.

**Tools for the model.** Eleven tools with inputs written for a model:

| | Tools |
| --- | --- |
| Orientation | `nextcloud_workspace_metadata`: the calendars and reminder lists, the defaults, the user's time |
| Events | `nextcloud_list_events`, `nextcloud_get_event`, `nextcloud_create_event`, `nextcloud_update_event`, `nextcloud_delete_event` |
| Reminders | `nextcloud_list_reminders`, `nextcloud_create_reminder`, `nextcloud_update_reminder`, `nextcloud_delete_reminder` |
| Calendars and lists | `nextcloud_manage_calendar`: list, create, rename, recolor, delete |

A day alone (`2026-12-10`) is a whole day, and a time without an offset is in the user's timezone.
A calendar may be named by its title. A repeating event is changed one happening at a time, by the
`recurrence_id` a listing gives. Nothing is deleted without `confirm: true`, and `dry_run` shows what
would go. Every reply ends with hints for the next step.

**In the view.** A drag or a tick is a tool call through the host's app bridge, and can be undone
from the toast. The calendar asks the server for more weeks through an app-only tool,
`nextcloud_ui_events`.

## How it maps onto Nextcloud

- **Events** are the iCalendar objects of Nextcloud Calendar, **reminders** the to-dos of the
  Nextcloud Tasks app. The server speaks CalDAV: what it shows is what the apps show, and the other
  way round.
- **Times** are read and written in the user's timezone. A repeating event keeps its hour across the
  change to summer time. The end of an all-day event is its last day.
- **Deleting** an event or a reminder is for good: Nextcloud has no trash for single items. A
  deleted calendar stays in the calendar trash for 30 days.
- **Alarms** on a reminder count from its due date and move with it when that changes.
- **Limits of Nextcloud.** An account may make ten calendars an hour and have thirty calendars,
  those in the calendar trash included (both are settings of the `dav` app). When a limit is
  reached, the tool says which one and what to do.

## Requirements

- Nextcloud with the Calendar and Tasks apps. Written and tested against Nextcloud 35.
- Node.js 20 or newer, or Docker.
- An account: with sign-in, only that; without it, an app password of the account (Nextcloud →
  Settings → Security → Devices & sessions → Create new app password).

## Run it

### Locally over stdio (Claude Desktop, Claude Code, Cursor, VS Code)

```bash
git clone https://github.com/Nikospy/nextcloud-mcp-apps.git
cd nextcloud-mcp-apps
npm ci && npm run build
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "nextcloud": {
      "command": "node",
      "args": ["/absolute/path/to/nextcloud-mcp-apps/dist/server/cli.js"],
      "env": {
        "NEXTCLOUD_URL": "https://cloud.example.com",
        "NEXTCLOUD_USER": "alice",
        "NEXTCLOUD_APP_PASSWORD": "...",
        "TIMEZONE": "Europe/Berlin"
      }
    }
  }
}
```

### As a remote server with sign-in (Claude web and desktop, ChatGPT, mobile)

Users add the server as a connector, click **Connect**, and sign in to Nextcloud on a page served by
this server. Nobody edits config files or copies tokens.

<p align="center"><img src="docs/screenshots/sign-in.png" width="320" alt="Sign-in page"> <img src="docs/screenshots/sign-in-dark.png" width="320" alt="Sign-in page, dark"></p>

```bash
cp .env.example .env        # set PUBLIC_URL, and NEXTCLOUD_URL for one Nextcloud
docker compose up -d --build
```

Put HTTPS in front of `127.0.0.1:3000` (Caddy, nginx, Cloudflare Tunnel). Then in Claude:
Settings → Connectors → Add custom connector → `https://your-host/mcp`. In ChatGPT: Settings →
Apps & Connectors → Create, same URL, authentication OAuth.

Two modes:

- **One Nextcloud** (`NEXTCLOUD_URL` set): the sign-in starts at once. Good for a team or a family
  on one instance.
- **Any Nextcloud** (`NEXTCLOUD_URL` empty): the page first asks for the Nextcloud address. For a
  public server that people with their own Nextcloud can use. Addresses on private networks are
  refused unless `NEXTCLOUD_ALLOW_PRIVATE=true` (the address is checked to be a Nextcloud first).

<p align="center"><img src="docs/screenshots/sign-in-address.png" width="320" alt="The page that asks for the address"></p>

What happens on sign-in:

- **The sign-in is Nextcloud's own.** The page's button opens Nextcloud in a new tab, where the
  user signs in and allows the access; two-factor codes and single sign-on work as always. The page
  has no JavaScript and finds out by reloading that the sign-in is done. Nextcloud keeps a sign-in
  open for 20 minutes; after that the page says so and offers to start again.
- **The server never sees the Nextcloud password.** Nextcloud gives it an app password for the
  connection, named after the client (`Claude (nextcloud-mcp-apps)`), which is what its consent page
  shows and what stands in Nextcloud under Devices & sessions. It is stored encrypted.
- **Ending the connection deletes that app password** in Nextcloud: when the client revokes the
  connection, when it connects again (the old connection goes), or when a stolen refresh token is
  used. Revoking the app password in Nextcloud ends the connection on the server too.
- **For users who cannot go through the flow**, or who have an app password already: "Use an app
  password instead" on the same page. Make one for this connection: it is deleted with it.

<p align="center">
<img src="docs/screenshots/sign-in-error.png" width="280" alt="A wrong app password is shown in the form">
<img src="docs/screenshots/sign-in-expired.png" width="280" alt="The sign-in expired">
</p>

The assistant gets an access token (1 hour) and a refresh token (30 days, rotated on each use).
Grants live in `DATA_DIR` (`/data` in the image, a volume in `docker-compose.yml`). App passwords
are encrypted with `OAUTH_SECRET`, or with a key generated into `DATA_DIR` on first start. Back up
the volume or set `OAUTH_SECRET`; otherwise users sign in again after the data is lost.

The server implements what MCP clients expect: protected resource and authorization server
metadata, dynamic client registration, client ID metadata documents, PKCE (S256 only), resource
indicators, issuer identification, refresh token rotation and revocation.

### As a remote server with one shared token

For a single user and clients that send headers, skip the sign-in: leave `PUBLIC_URL` empty (or set
`OAUTH=off`) and set `NEXTCLOUD_URL`, `NEXTCLOUD_USER`, `NEXTCLOUD_APP_PASSWORD` and
`MCP_AUTH_TOKEN`. Clients send `Authorization: Bearer <MCP_AUTH_TOKEN>`; Claude custom connectors
accept a static header like this. For a client that can only do OAuth or no authentication, set
`ALLOW_TOKEN_IN_PATH=true` and use `https://your-host/mcp/<MCP_AUTH_TOKEN>` as the URL. Treat that
URL as a secret, because proxies may log it.

Both can run at once: with sign-in on, a request carrying `MCP_AUTH_TOKEN` uses the shared account.

Without Docker: `npm ci && npm run build && node dist/server/cli.js --http`.

### Coming from the previous server

Clients keep connecting where they used its bearer token or its second path: `API_TOKEN` is still
accepted as the name of the token, and `/mcp/streamable` answers where `/mcp` does. The server keeps
no sessions, so a client that sends an `Mcp-Session-Id` from an earlier server gets correct answers.
The tools are new.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `NEXTCLOUD_URL` | none | Base URL of the Nextcloud. A path such as `/index.php/apps/calendar/` or `/remote.php/dav` is dropped. Required for stdio and the shared token; with sign-in it fixes the instance |
| `NEXTCLOUD_USER`, `NEXTCLOUD_APP_PASSWORD` | none | The shared account: required for stdio, and for `MCP_AUTH_TOKEN` over HTTP |
| `TIMEZONE` | system zone | IANA zone for "today", whole days and times without an offset. It applies to every user who signs in |
| `PUBLIC_URL` | none | Public URL of `/mcp`, e.g. `https://mcp.example.com/mcp`. Turns on sign-in; the views' sandbox domain is derived from it |
| `OAUTH` | on with `PUBLIC_URL` | `off` keeps the shared token only |
| `DATA_DIR` | `./data` (`/data` in the image) | Where clients, grants and the generated key are stored |
| `OAUTH_SECRET` | generated key file | Secret for encrypting stored app passwords |
| `NEXTCLOUD_ALLOW_PRIVATE` | `false` | Any-Nextcloud mode: allow addresses on private networks |
| `MCP_AUTH_TOKEN` | none | Bearer token for the shared account over HTTP. `API_TOKEN` is accepted too |
| `ALLOW_TOKEN_IN_PATH` | `false` | Also accept `/mcp/<token>` |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | HTTP bind address (`0.0.0.0` in the Docker image) |
| `ALLOWED_HOSTS` | none | Host header allow-list, against DNS rebinding |
| `TRUST_PROXY` | private ranges | Express `trust proxy` setting, for client IPs in the sign-in limits |
| `UI_DOMAIN` | derived | The views' sandbox domain, set explicitly |
| `CORS_ORIGINS` | none | Origins allowed to call `/mcp` from a browser, for example MCP Inspector |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs go to stderr as JSON |

## Development

```bash
npm test               # unit tests; no Nextcloud needed
npm run test:e2e       # the views in a real MCP Apps host (AppBridge and Playwright)
npm run test:oauth     # sign-in with the official MCP client and Login Flow v2 in a browser
npm run smoke          # the Docker image: build, sign in, restart with the session kept
npm run seed:demo      # a week of meetings, a repeating event and reminder lists
```

`RUN_INTEGRATION=1 npx vitest run tests/core tests/domain` runs the client, the tools and the views
against a Nextcloud given by `NEXTCLOUD_URL`, `NEXTCLOUD_USER` and `NEXTCLOUD_APP_PASSWORD`. The
tests that need a Nextcloud write to it: use a throwaway instance. An official image with SQLite is
enough (the password has to be one that is not in Nextcloud's list of leaked ones):

```bash
docker run -d --name nextcloud-test -p 127.0.0.1:3458:80 nextcloud:35
docker exec -u www-data nextcloud-test php occ maintenance:install --database sqlite --admin-user admin --admin-pass "<password>"
docker exec -u www-data nextcloud-test php occ config:system:set trusted_domains 1 --value 127.0.0.1
docker exec -u www-data -e OC_PASS="<password>" nextcloud-test php occ user:add --password-from-env demo
```

Without two-factor authentication the account password works where the tests ask for an app
password. For `npm run smoke` the container reaches that Nextcloud as `host.docker.internal`, which
it has to trust (`occ config:system:set trusted_domains 2 --value host.docker.internal`); pass both
addresses as `NEXTCLOUD_URL` and `NEXTCLOUD_FROM_CONTAINER`.

The integration suites leave two calendars named `mcp-it` and `mcp-it-tasks` on the instance, and
use few new ones: Nextcloud allows an account only ten an hour (`occ config:app:set dav
rateLimitCalendarCreation --value 200 --type integer` raises it for a test instance).

Layout: `src/server` (MCP server, CalDAV client, tools, view builders, sign-in), `src/shared/views.ts`
(the data contract between server and views), `src/ui` (React views, bundled into a single HTML
resource by Vite).

## License

MIT

<a href="https://glama.ai/mcp/servers/Nikospy/nextcloud-mcp-apps">
  <img src="https://glama.ai/mcp/servers/Nikospy/nextcloud-mcp-apps/badges/score.svg" alt="nextcloud-mcp-apps MCP server score badge" height="20">
</a>
