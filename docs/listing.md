# Sunlight · Community listing copy

> Copy for the Obsidian community plugin directory. All text is English-only.
> Character limits: short description 200, long description 1000, categories 3.
> Drafted for `0.10.0`; keep in sync with `manifest.json`.

## Short description

```text
An offline-first workbench that brings tasks, queries, journals, projects, research, and capture into one vault — 14 modular domains, networking off by default.
```

Characters: 160 / 200.

## Long description

```text
A local-first workbench for tasks, queries, journals, projects, and capture in one calm workspace. Tasks are ordinary notes, so the table, board, and Gantt timeline always read the same source. Query notes with a small SQL-like syntax on top of Bases, keep daily notes and projects in view, and bring research, PDF margin notes, media, clients, and health logs into one place — without turning the vault into a database you cannot read.

Fourteen modular domains share one index: tasks, queries, capture, journal, projects, library, automation, academic writing, documents, PDF annotations, Canvas, web clips, Life OS, and a personal CRM. Enable only what you need.

Sunlight is local-first: no account, no telemetry, no cloud, and networking stays off until you enable it. Desktop and mobile share one plugin, with narrow-screen layouts for the main views. 0.9.x is an alpha — back up your vault; settings and view names may still change.
```

Characters: 939 / 1000.

## Categories

1. **Tasks** — primary
2. **Project management**
3. **Research**

## Payment

Free.

## Screenshot plan (desktop 1200×800, 3:2)

| # | View | What it should show | Suggested caption |
|---|---|---|---|
| 1 | Task table | 12–15 rows, status filter set to `todo`, priority/due/owner columns visible | “Tasks stay ordinary notes, with a table you can edit in place.” |
| 2 | Task board | Three columns (`todo` / `doing` / `done`), one card mid-drag | “Drag a card to change status; the table and Gantt see the same write.” |
| 3 | Gantt | 6–8 bars with one dependency arrow and a one-day shift | “Dependencies shift the timeline when a predecessor moves.” |
| 4 | Query block | A `sunlight-query` block with `from` / `where` / `sort` and a result table | “Database-style queries compile to `.base`; no second data model.” |
| 5 | Workbench / privacy | Workbench entry view plus the Privacy settings panel with network off | “Local-first by default: no account, no telemetry, networking opt-in.” |

Mobile (900×1600, 9:16): task list, board column, journal, capture sheet, settings — capture after desktop set is approved.

Current repository assets (0.10 UI, light theme, 1440-wide captures downscaled to 1200):

- `docs/assets/workbench.png` — 1200×700, workbench with all 14 domains;
- `docs/assets/tasks-table.png` — 1200×700, task table filtered in place;
- `docs/assets/crm.png` — 1200×467, client list ranked by overdue days.

The listing form expects 1200×800 (3:2) — crop or add 1–2 more views (board, Gantt, Life OS) and pad to 1200×800 before upload. The old `table.png`, `filter.png`, and `demo.gif` were retired in 0.10.0.

## Notes for reviewers

- **Network**: `privacy.networkEnabled` defaults to `false`; a fresh install makes no requests. The only opt-in paths are Oura (file import by default), user-confirmed web clips, and a host allowlist reserved for future self-hosted proxy support (not configurable in 0.10.0).
- **Telemetry**: none. No analytics, crash reporting, or usage data.
- **Vault enumeration**: the workbench builds an in-memory index from vault files so tables, queries, and boards can render. Nothing leaves the vault.
- **Clipboard**: read only when the user runs a capture command; no background polling.
- **Node `fs`**: none. Release `main.js` contains no `fs` import. QA harness logs are written through an injected writer, and `.base` reads/writes go through `vault.adapter`; normal plugin use stays inside the vault API.
- **Release assets**: `main.js`, `manifest.json`, `styles.css`; from `0.9.2` the release workflow generates GitHub artifact attestations for all three.

## Submission checklist

- [ ] `manifest.json` description is English, does not contain “Obsidian”, does not start with “Sunlight”, ends with a period.
- [ ] Root `README.md` is English-only (Chinese lives in `README.zh-CN.md`).
- [ ] No `!important` in `styles.css`; no partially supported CSS features.
- [ ] Release workflow has `id-token: write` + `attestations: write` and `actions/attest-build-provenance@v2`.
- [ ] Screenshots are 1200×800 (desktop) and 900×1600 (mobile), PNG/JPEG, under 5 MB.
- [ ] Listing uses the copy above; categories: Tasks, Project management, Research; payment: Free.
- [ ] Re-run “Check for new releases” after publishing the `0.10.0` release.
