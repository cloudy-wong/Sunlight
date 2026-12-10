<p align="center">
  <a href="README.md"><b>English</b></a> ·
  <a href="README.zh-CN.md">Chinese</a>
</p>

<h1 align="center">Sunlight</h1>

<p align="center">
  <em>An Obsidian workbench for tasks, queries, journals, projects, and knowledge capture.</em>
</p>

<p align="center">
  <code>Obsidian 1.10.2+</code> ·
  <code>MIT</code> ·
  <code>v0.10.0 alpha</code> ·
  <code>Desktop + Mobile</code>
</p>

---

> **Alpha · 0.10.0** — the core flows work, but settings keys, commands, and view names may change in minor releases. Back up your vault before upgrading.

## Screenshots

<p align="center">
  <img src="docs/assets/workbench.png" width="860" alt="Sunlight workbench: 14 domains in one workspace">
</p>

| Tasks stay ordinary notes | Clients ranked by overdue follow-up |
|---|---|
| <img src="docs/assets/tasks-table.png" width="420" alt="Task table reading notes and properties"> | <img src="docs/assets/crm.png" width="420" alt="Client follow-up list sorted by overdue days"> |

*0.10 UI: the workbench gathers all 14 domains; the task table reads ordinary notes and properties and filters in place; the CRM list ranks clients by how overdue a follow-up is.*

Sunlight brings **14 feature domains** into one Obsidian workspace: tasks, database-style queries, daily notes, projects, research, PDF annotations, Canvas, and more. It is **offline-first**: networking is off by default, there is no telemetry, and your vault content stays on your device unless you explicitly enable a network feature.

## Why Sunlight

Most Obsidian setups grow into a pile of plugins, each with its own view and data model. Sunlight keeps the data as ordinary notes and properties, then adds the views and automation on top:

- **Notes stay notes.** Tasks, sources, clients, and media are regular Markdown notes with frontmatter, backlinks, and graph visibility.
- **One workbench, many domains.** A task table, a project board, a Gantt timeline, a query view, and domain panels share the same index.
- **Quiet by default.** No account, no cloud, no analytics. Network access is opt-in and limited to a documented allowlist.
- **Desktop and mobile.** The same plugin runs on both, with narrow-screen layouts for the main views.

## Features

Sunlight is organized into 14 domains. Seven are enabled by default; the rest are opt-in while they stabilize.

| Enabled by default | Opt-in / experimental |
|---|---|
| **Tasks** — table, board, Gantt, dependencies, recurring rules | **Academic writing** — citations, outline, slides, static export |
| **Queries** — query blocks and views on top of `.base` | **Documents & publishing** — publish checklist, static export |
| **Capture** — URI, clipboard, web clips | **Life OS** — sleep, activity, finance, trend dashboards |
| **Journal** — daily-note templates, weather fields, periodic notes | **Personal CRM** — last contact, “who to reach out to” |
| **Projects** — project panel, templates, aggregate views | **PDF margin notes** — read-only PDFs, page-anchored annotations |
| **Library** — media and collection schemas, sort/filter | **Canvas** — writing control room, idea collision board |
| **Automation** — save hooks, formatting rules, last-updated | — |

The main entry point is the **Sunlight** command group in the command palette (the current UI copy is Chinese, so the workbench command appears under that group). Domain cards on the workbench open the matching command, or a scoped workbench when the domain has no dedicated command.

## Installation

Requires **Obsidian 1.10.2 or later**. Desktop and mobile are both supported (`isDesktopOnly: false`).

### Community plugins

Sunlight is published in the Obsidian community plugin directory (search for **Sunlight** under **Settings → Community plugins → Browse**). The directory can lag behind the latest release (currently **0.10.0**); if it shows an older version, use BRAT or a manual install.

### BRAT (recommended for the alpha)

1. Install and enable [BRAT](https://github.com/TfTHacker/obsidian42-brat).
2. Add `cloudy-wong/Sunlight` as a beta plugin.
3. Select version `0.10.0`, install, and enable it.

### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the [0.10.0 release](https://github.com/cloudy-wong/Sunlight/releases/tag/0.10.0).
2. Put them in `<your-vault>/.obsidian/plugins/sunlight/`.
3. Restart Obsidian and enable **Sunlight** under **Settings → Community plugins**.

Back up your vault before upgrading. Sunlight only writes vault files and its own `data.json`.

## Privacy & network

- **Zero network by default.** `privacy.networkEnabled` is `false`; a fresh install makes no network requests.
- **Zero telemetry.** No analytics, crash reporting, or usage data. No Sentry, GA, or equivalent. Vault content is never uploaded.
- **Opt-in allowlist.** After enabling the master switch, the only network paths are:
  - `api.ouraring.com` (HTTPS) for Oura, which also requires `privacy.ouraEnabled`; this release defaults to file import;
  - user-initiated web clips, fetching only the `http`/`https` URL you confirm;
  - a host allowlist reserved for future self-hosted Life OS proxy support (not configurable in 0.10.0);
  - `api.open-meteo.com` (HTTPS) for journal weather and `{{weather}}`, and only when `privacy.weatherCity` is set (since 0.10.0). The city is resolved locally (built-in list or `lat,lon`); only coordinates and the date are sent.
- **Turn it off.** **Settings → Sunlight → Privacy → Allow network**. Clear the weather city to stop weather requests; all network paths stop immediately, no restart required.

See [`docs/privacy.md`](docs/privacy.md) for the full policy.

## Known limitations (0.10.0 alpha)

- The API, settings keys, and view names may change in minor releases. Back up first.
- Runtime i18n (`t()` + the `zh-CN` pack) landed in 0.9.3; additional locale packs are planned for v1.1.
- Oura direct sync is experimental and off by default; file import (JSON/CSV) is the recommended path.
- Obsidian Publish has no public deployment API. Sunlight provides a publish checklist and local static export, not automatic deployment.
- PDF margin notes do not modify the PDF file. The mobile margin view's first-paint gap was fixed in 0.9.3: the first annotation is visible on the first screen. The annotated-copy command is covered by desktop tests; real-device verification (A5) is still pending.
- Weather is off by default. Since 0.9.8 the weather-city setting ships in the public build; after enabling network and setting a city, new journal notes and folder templates fetch open-meteo weather; leaving the city empty sends no request.
- The community directory may lag behind the latest release (0.10.0); BRAT and manual installs track the current version.

## Development

```bash
git clone https://github.com/cloudy-wong/Sunlight.git
cd Sunlight
pnpm install
pnpm build        # produces main.js and styles.css
pnpm test
pnpm lint
```

Tested with Node.js 24 and pnpm 12. The plugin targets Obsidian `1.10.2+` and builds with esbuild.

## License

MIT — see [`LICENSE`](LICENSE). Author: Cloudy Wong.

[Privacy policy](docs/privacy.md) · [Chinese README](README.zh-CN.md)
