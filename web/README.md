# Takos Git Web SPA

Browser UI for Takos Git built with **Solid**, **Vite**, and **Tailwind CSS v4**. Built assets are embedded into `dist/worker.js` at build time (or served via `env.ASSETS` in development) under a strict CSP (`script-src 'self'`, no inline scripts, system font stack, no external CDNs).

## Layout

```text
web/
  index.html            # Root mount and module entrypoint (Worker owns CSP headers)
  vite.config.ts        # solid() + tailwindcss(); dev proxy to :8787
  src/
    index.tsx           # <Router root={AppShell}> and lazy-loaded route table
    styles.css          # Tailwind v4 design tokens (light/dark via data-theme)
    lib/                # Icons, safeHref, a11y, timeout, formatting, theme helpers
    api/                # Typed same-origin cookie-auth wrappers over /api/v1 and /api/auth
    ui/                 # Shared UI primitives (buttons, boxes, forms, diffs, safe Markdown)
    store/              # Session, toast, confirm dialog, and tab-scoped recovery state
    app/                # AppShell, TopBar, Footer, RepoLayout
    views/              # Feature views: home, code, issues, pulls, actions, releases, settings
```

## UI Primitives (`src/ui`)

Exports `Button`, `ButtonLink`, `IconButton`, `Link`, `ExternalLink`, `Box` (`BoxHeader`, `BoxRow`, `BoxFooter`), `Card`, `UnderlineNav`, `Tabs`, `Avatar`, `Label`, `ColorLabel`, `StateLabel`, `VisibilityBadge`, `Spinner`, `LoadingBlock`, `EmptyState`, `Banner`, `ToastHost`, `ConfirmDialogHost`, `Dialog`, `Menu`, `Pagination`, `RelativeTime`, `Breadcrumb`, `Field`, `TextInput`, `Textarea`, `Select`, `Markdown` (safe renderer with no `innerHTML`), `CodeBlock`, `Mono`, `Sha`, `DiffView`, `FileDiffView`, `Icons`, `useToast`, and `useConfirmDialog`.

## API Client (`src/api`)

| Module | Exports | Backing Surface |
| --- | --- | --- |
| `client.ts` | `api`, `getPage`, `repoPath`, `downloadUrl`, `ApiError` | HTTP verbs, cursor pagination, error envelope |
| `auth.ts` | `fetchSession`, `signInHref`, `signOut` | OIDC browser session |
| `repos.ts` | `reposApi` | Repository CRUD and code browser (tree, blob, commits, compare, branches, tags, raw) |
| `issues.ts` | `issuesApi` | Issues, comments, labels, milestones |
| `pulls.ts` | `pullsApi` | Pull requests, diffs, files, commits, reviews, merge, conflict resolution |
| `releases.ts` | `releasesApi` | Releases and release assets |
| `actions.ts` | `actionsApi` | Workflows, runs, jobs, logs, artifacts, secrets |
| `checks.ts` | `checksApi` | Check runs and commit statuses |
| `admin.ts` | `collaboratorsApi`, `branchProtectionApi`, `webhooksApi`, `orgMembersApi` | Repository and organization settings |

Core contract types (`Role`, `Visibility`, `RepositoryDto`, `SCOPES`, pagination, error envelope) are imported directly from `src/contract/v1.ts` via `src/api/contract.ts`. Feature DTOs are mirrored in `src/api/types.ts` to keep Worker runtime dependencies out of browser bundles.

## Development and Build

Run from the repository root:

```sh
bun run dev          # Start local Worker + SQLite/filesystem server on :8787
bun run dev:web      # Start Vite dev server proxying /api, /git, /mcp, /healthz to :8787
                     # (override target with TAKOS_GIT_WORKER_URL)
bun run build:web    # Build hashed assets to web/dist/
bun run build        # Build web/dist/ and embed it into dist/worker.js
bun run check:web    # Typecheck web/ (tsc --noEmit)
bun run test:web     # Run web unit tests
```
