<div align="center">

# 🗺️ NexusInfra — Roadmap & TODO

![MVP](https://img.shields.io/badge/panel-feature--complete-16a34a?style=flat-square)
![Phase](https://img.shields.io/badge/next-Phase_5_·_Production-3b82f6?style=flat-square)
![Editions](https://img.shields.io/badge/editions-community_·_hosted-8b5cf6?style=flat-square)
![Tests](https://img.shields.io/badge/tests-971_passing-6e9f18?style=flat-square)
![Open issues](https://img.shields.io/github/issues/Tombomeke-Studios/NexusInfra?style=flat-square)

</div>

Working checklist and roadmap, grouped per branch. Conventions and the iteration loop live in
[CLAUDE.md](CLAUDE.md); every actionable item carries its GitHub issue ref `(#N)`.

**Legend** — `[x]` done · `[ ]` to do · ✅ merged · 📋 backlog · 🐛 bug

---

## Progress overview

| Phase | Focus | Status |
|---|---|:--:|
| **1 · Foundation** | Monorepo, `shared` event contract, Control Room, CI, docs | ✅ Done |
| **2 · Core** | Node Agent (Docker lifecycle), Orchestrator (registry · placement · lifecycle) | ✅ Done |
| **3 · Dashboard (MVP)** | React/Vite panel · stub JWT login · deploy loop end to end | ✅ Done |
| **3+ · Panel functional + UX** | Every mock tab made real (files/db/backups/schedules/subusers/console/nodes/games) + tooltips, intro, prefs, node detail | ✅ Done |
| **4 · Billing (2 editions)** | Open-core split (community vs hosted) + Billing Bridge ↔ FinVault, usage-based charging | ✅ Done (#144–#150) |
| **5 · Production** | Multi-node, metrics, security hardening, Postgres, API Gateway | 📋 Backlog |
| **6 · Sharing + releases** | Accounts · per-server authorization · invitations · teams · role-aware panel · per-edition release pipeline | ✅ Done (#173–#179) |
| **7 · Say only what we do** | Close the gap between what the panel claims and what it does — mock tabs, dead buttons, unreachable APIs | ✅ Done (#217–#224) |
| **8 · Accounts & security** | Login rate limit · password reset · session revocation · API tokens · 2FA · ownership transfer | ✅ Done (#225–#230) |
| **9 · Depth** | Templates · backup retention · port pools · node migration · SFTP · notifications · list scale · CLI | 📋 Backlog (#231–#240) |

---

## Current state

> **⚠️ "Every tab is real" was too generous.** A repo sweep (2026-08-26) found the **Network** and
> **Startup** tabs still rendering hardcoded mock data, a Reinstall button that only toasts
> "not wired yet", an audit trail nobody can read, and the account/user-admin APIs with no page
> calling them. Phase 7 (#217–#224) closes exactly that gap. Everything below this line is accurate
> for the tabs it names.
>
> **The panel is otherwise feature-complete and those tabs are real — verified live.**
> `docker-compose up` brings up RabbitMQ + Control Room + Node Agent + Orchestrator + dashboard; the
> dashboard is at **http://localhost:8095** (sign in as `admin@local` / `ADMIN_PASSWORD`). The node-agent mounts the Docker
> socket, so all container operations run against real containers.
>
> **Verified live end to end (via the API against a real `nginx:alpine` container):** deploy → running →
> stop/start/restart; **file** list/read/**write**/mkdir/**new-file**/rename/delete; **console exec**
> (`docker exec`, with a tracked `cwd` and working `cd`); **databases** (spins up a real `postgres:16`/
> mysql container per DB); **backups** (real tar snapshot); **node** register/deregister + location;
> **live logs (SSE)** + **live stats (`docker stats`)** in the console/header.
>
> **Ports** — Control Room `9000` · Node Agent `9100` · Orchestrator `9200` · Billing Bridge `9300`
> (hosted only) · API Gateway `9400` · dashboard `8095` (Docker) / `5173` (Vite dev).
>
> **Phase 4 billing is complete (#144–#150)** — one codebase, two editions via
> `NEXUS_EDITION=community|hosted` (default `community`). Community is the standalone manager with no
> billing/FinVault; hosted adds resource-scaled usage pricing, plan quotas, a prepaid credit wallet
> topped up via FinVault, a monthly cycle runner and suspend-on-empty-balance. Design:
> **[docs/billing.md](docs/billing.md)**.
>
> **Also since:** interactive **xterm.js terminal** over a JWT-authenticated WebSocket (#71), the
> **API Gateway** HTTP core (#20 — CORS, rate limiting, JWT, reverse proxy), **Delete server** wired end
> to end (#156), Control Room health surfaced in the panel (#157) plus **uptime % / transitions** (#165).
>
> **✅ Verified live (community edition, from the release bundle):** the whole stack started from
> published-image compose, every service reported `edition: community`, and the sharing flow was
> walked end to end against a real `nginx:alpine` container — a stranger got **404** (not 403), an
> **operator stopped and started the container for real** while being refused files-write, backups,
> databases, subusers, delete and node registration, a **viewer** was refused control but could still
> look, and **revoking access took effect on the next request**. Self-registration was refused in
> community, and the served dashboard bundle contained **no billing code**.
>
>  **Hosted, verified against FinVault's own code (#298):** payload encryption both ways, a confirmation
> sent through FinVault's gateway crediting a real balance, a wrong key failing visibly, and the monthly
> cycle suspending a real server. **Not yet possible:** a complete top-up — FinVault does not consume
> NexusInfra's `payment.request` (#351). The terminal's PTY/WebSocket path and the gateway proxy have
> since been run end to end (#69, #20).
>
> **Phase 6 is complete (#173–#179) — the panel is multi-user and both editions are shippable.**
> Real accounts replace the single hardcoded login, and **every** server route is now authorized:
> before this, any signed-in user could stop, delete or open a root shell in anyone's container.
> Access comes from ownership, a per-server invitation, or team membership, with roles
> **viewer → operator → admin → owner**; no access answers 404 rather than 403 so server ids cannot
> be probed. Invitations can be sent to people who have no account yet and stay inert until claimed.
> The panel splits **My servers** / **Shared with me** and offers only actions the caller's role
> allows. Model: **[docs/security.md](docs/security.md)**.
>
> **Releases.** Tagging `vX.Y.Z` publishes `nexusinfra-<service>:X.Y.Z-{community,hosted}` to GHCR and
> attaches **one archive** containing both editions plus an installer (#191). **The image decides its
> edition** (#189): pulling `:hosted` is enough, and a service asked to run as the edition it was not
> built for exits rather than half-enabling billing. The community dashboard genuinely **does not
> contain** the billing code, checked against the built bundle at image-build time (#190).
> See **[docs/deployment.md](docs/deployment.md)**.
>
> **Next up — Phase 5 production hardening.** Remaining work is mostly environment-dependent
> (multi-node, Postgres, metrics, HTTPS) or blocked on FinVault (#17 real JWT).
>
> **Rebuild reminder:** after merging dashboard/service changes, the running `:8095` stack serves a
> stale image until you `docker compose up -d --build <service>`. (Cost us a "the background isn't
> there" scare — it was a 30h-old image.)

---

## Backlog
### `feature/LS/credentials` — an encrypted credentials store, and private registries

- [x] `registries.manage` (admin scope) and `registries.use` platform permissions; owner and admin hold both — `orchestrator/src/platform.ts` (#566)
- [x] Secrets the panel gives back, sealed with AES-256-GCM under `SECRETS_KEY` (key fingerprint + associated data, `SECRETS_KEY_PREVIOUS` rotation); no valid key = feature off — `orchestrator/src/secretBox.ts` (#565)
- [x] One `Credential` store (kinds `registry` now, `git`/`dns` reserved as a set), with who added/changed it and when it was last tested and used — migration `20261208100000_add_credentials` (#565)
- [x] `/registries`: add (tested first — a refusal is not saved, unreachable saved with a warning), change, test, remove; the secret is write-only; resealed at start after a rotation; community only — `orchestrator/src/registryRoutes.ts`, `registryAuth.ts`, `credentials.ts` (#566)
- [x] `SECRETS_KEY` generated by the installers and the all-in-one image, passed by the community bundle, a System page row — `deploy/install.sh`, `install.ps1`, `allinone/…/nexusinfra-init` (#565)
- [x] The Registries card on the System page: one line per login, Test, Remove, add behind a fold — `dashboard/src/components/RegistriesCard.tsx` (#567)
- [x] A server names a login (`registryCredentialId`, cleared when the login is removed; activity lines); attaching or changing one, or the image under one, needs `registries.use` and a login for the image's registry — migration `20261208100100_add_server_registry_login`, `orchestrator/src/api.ts` (#568)
- [x] The agent pulls with a login over its internal HTTP API (202 + polling), in memory only; never in a broker command — `node-agent/src/pullRoutes.ts` (#568)
- [x] Pull with the login before every start (create, start, reconcile restart, a move's target); an update pulls first and sends `prePulled`; an old agent is told to update — `orchestrator/src/registryPull.ts` (#568)
- [x] Image status with the login; an image's tags with a login — `GET /registries/:id/tags` (#568)
- [x] The Login dropdown in the wizard's *Add another image* (tags from the registry) and in Settings; the remove confirm names the servers — `dashboard/src/components/RegistryLoginSelect.tsx` (#569)
- [x] The card's add form wraps on a phone (#567)
- [x] An image typed in the wizard's search is offered its login too; none fitting → a hint to the System page — `pages/NewDeployment.tsx` (#569)
- [ ] An edit form for a stored login in the Registries card (the API's `PATCH /registries/:id` exists)
### `feature/finvault-compose` — run NexusInfra beside FinVault from source

- [x] The development compose builds every image as community, so a hosted stack exits at start (#427) 🐛
- [x] Run NexusInfra beside FinVault from source with one compose overlay (#428)

### Panel features → functional (make the mock UI real)

Each mock behavior in the ported design becomes real, one issue + branch at a time.

- [x] Persist full deployment config (limits, restart, env, kind) (#106)
- [x] Enforce resource limits / restart policy / OOM at container start (#107)
- [x] File management API + real Files tab (#108)
- [x] Server databases — provision real DBs (#109)
- [x] Server backups — snapshot & restore volumes (#110)
- [x] Server schedules — cron tasks (#111)
- [x] Subusers — per-server access management (invite/role/revoke); **enforced since #175** (#112)
- [x] Node provisioning — register/deregister real nodes (#113)
- [x] Game servers — real game images + startup (#114)

### Panel UX & customisation

Make the panel understandable and tailorable — the options should explain themselves.

- [x] Contextual help: hover/focus tooltips explaining every option (#122)
- [x] First-run onboarding / guided intro — nodes especially (#123)
- [x] User preferences: form defaults + customisation, persisted (#124)

### Phase 3+ — Live server console (logs · exec · stats) — done

- [x] Node Agent: stream container logs (SSE) (#66) · Dashboard live logs (#70) — done in #115
- [x] Node Agent: per-container resource stats (docker stats) (#67) · Dashboard live stats (#72)
- [x] Node Agent: exec/console into a container (`POST /exec`, one-shot `sh -c`) (#68) — Console command input is real
- [x] Dashboard: node detail view (resource history) (#125)

_(The persistent-PTY terminal #69/#71 and the API Gateway #20 are listed under "remaining console /
gateway work" above.)_

### Phase 4 — Billing, as two editions (open-core) — ✅ done

> **Decision:** one codebase, `NEXUS_EDITION=community|hosted` (default community). Community = the
> standalone manager we have now (no billing/FinVault). Hosted = the imagined hosting-provider scenario
> with usage billing. Full design, data model, pricing, wallet + suspend flow: **[docs/billing.md](docs/billing.md)**.
> Build the slices **in order** (each is a normal feature branch + PR):

- [x] Edition flag `community|hosted` across services + `GET /config`; dashboard hides/shows billing (#144)
- [x] `shared`: add `billing.server.suspend` + `invoice.generate` events (envelope/encryption unchanged) (#145)
- [x] `billing-bridge` service: pricing/quotas (pure, tested) + persistence + runtime tracking + credit wallet + top-up flow (#146)
- [x] `billing-bridge`: monthly cycle runner — charge credit → suspend on short balance → `invoice.generate` (#147)
- [x] Orchestrator: enforce plan quotas (max servers/databases) + consume `billing.server.suspend` → stop servers (#148)
- [x] Dashboard: **Billing** page (balance, top-up via FinVault, usage breakdown, history) — hosted only (#149)

### Phase 3+ — remaining console / gateway work

- [x] WebSocket transport for a persistent exec/terminal session (JWT) (#69) — the terminal is a WebSocket end to end, through the gateway too; logs/stats stay server-sent events, which the gateway now streams instead of buffering (a second transport for a one-way stream would be two things to keep working)
- [x] Dashboard: full interactive terminal (xterm.js, persistent PTY) for a server (#71)
- [x] API Gateway: JWT validation, routing, WebSocket proxy (#20) — CORS, rate limit, JWT, streaming reverse proxy, WebSocket upgrades, API tokens passed through; verified live (terminal, SSE logs/stats, `nexusctl`)
- [ ] Sign in with FinVault — one identity across the two products (#377) — was "replace stub login with real FinVault JWT"; the stub login went with #174 and the old issue ref pointed at something else. Needs a decision on the flow before any code; until then accounts are linked by confirmed email address (#351, #367)

### Phase 6 — Multi-user sharing + two shippable editions

> **The two products, made real.** NexusInfra ships as a **standalone self-hosted panel**
> (community) and a **multi-tenant hosted instance** (hosted, FinVault billing on). Two things block
> both: there are no real users (one hardcoded `admin`, and *no authorization at all* — every valid
> JWT can stop, delete or open a root terminal in anyone's container), and there is no release
> pipeline. Roles are **admin / operator / viewer** above the owner; sharing works per-server **and**
> via teams; accounts are local, with signup policy following the edition.
> Build **in order** — each is a feature branch + PR.

- [x] Edition flag never reached the orchestrator — `/config` always said `community` (#173) 🐛
- [x] Real user accounts — password login, edition-dependent signup, no anonymous fallback (#174)
- [x] Access control — per-server roles enforced on every deployment route + the terminal WS (#175)
- [x] Subuser invites bound to real accounts (pending until claimed) + `operator` role (#176)
- [x] Teams — account-level sharing of servers (#177)
- [x] Role-aware dashboard — "Shared with me" + actions gated by permission (#178)
- [x] Release pipeline — per-edition images on GHCR + `deploy/{community,hosted}` bundles (#179)
- [x] Per-edition images decide their own edition; mismatch refuses to start (#189)
- [x] Dashboard built per edition — community ships no billing code, verified against the bundle (#190)
- [x] One release archive with an installer for POSIX + Windows (#191)
- [x] Nest the image names under one `nexusinfra` namespace (#200)
- [x] Document every image for people who assemble their own stack (#201)
- [x] All-in-one image per edition — `nexusinfra-community` / `nexusinfra-hosted` (#203)
- [x] Slim the service images — Prisma CLI + engine targets (#192) — migrations moved into `orchestrator-migrate` / `billing-bridge-migrate` images that compose runs first; the runtime has no CLI and refuses an unmigrated database. On Node 24, as `docker images` reports: orchestrator 594 → 425 MB, billing-bridge 582 → 416 MB. The engine targets were already only the shipped platform (`native`), so narrowing them saved nothing
- [x] Gateway test failed intermittently — the token was signed twice (#208) 🐛
- [x] Slim the all-in-one — build tooling no longer ships to users, 1.07 GB → 915 MB (#204)
- [x] Document the release installer, and link it from the README (#210)

### Phase 7 — Say only what we do (`feature/panel-truthfulness`)

> **The panel promises more than it delivers.** A repo sweep found two server tabs still rendering
> hardcoded mock data, a button that only fires a "not wired yet" toast, an audit trail that is
> written and never read, and two working API surfaces (account + user admin) that no page calls.
> None of this is new work in the product sense — it is closing the gap between what the UI claims
> and what the code does. Build **in order**; each is a feature branch + PR.

- [x] Network tab is hardcoded — render real port allocations, drop the fake SFTP host (#217) 🐛
- [x] Startup tab invents environment variables — show the server's own (#218) 🐛
- [x] "Reinstall server" is a no-op — removed; Start already recreates from config (#219) 🐛

**Second sweep — the panel fabricates telemetry.** Worse than the tabs: when a real stream fails,
the panel does not say so, it *invents plausible data*. A broken node shows drifting meters and
scrolling log lines describing events that never happened.

- [x] Live CPU/RAM/network are invented when the stats stream fails (#250) 🐛
- [x] The console invents log lines when the log stream fails (#251) 🐛
- [x] Player count and TPS are fabricated for every game server (#252) 🐛 — tiles removed
- [x] Kill button is a no-op — unlike Reinstall, this one is worth building (#253) 🐛
- [x] Placement picker is ignored — a pinned node is silently overruled (#254) 🐛
- [x] The startup command field is never sent anywhere (#255) 🐛 — field removed
- [x] Feature limit sliders (databases/backups) are never sent or enforced (#256) 🐛 — section removed
- [x] Node maintenance mode exists only in the browser tab — servers still land there (#258) 🐛
- [x] Node cards invent a vCPU count and a committed-resources meter (#261) 🐛
- [x] Uploading a binary file silently corrupts it — bytes now travel raw (#263) 🐛
- [x] A server's config cannot be edited after creation — `PATCH /deployments/:id` (#220)
- [x] Account settings page — change your own password (`/me` exists, nothing calls it) (#221)
- [x] Admin user management page — list/create accounts without curl (#222)
- [x] Expose the deployment audit trail + an Activity tab (#223)
- [x] Team routes check membership by hand — move them behind the guard layer (#224)

### Phase 8 — Accounts & security hardening

> Everything here is about what happens **after** the password: recovery, revocation, second
> factors, and the machine-to-machine path. The panel hands out root shells; today a single
> password with no rate limit is the whole defence.

- [x] Login is not rate limited on the orchestrator — nginx proxies past the gateway (#225) 🐛
- [x] Password reset flow — admin-driven; the email variant waits on the notification service (#226)
- [x] Self-service password reset by email — single-use 30-minute links built from `PANEL_URL`, same answer for every address, sessions ended (#344)
- [x] Sessions cannot be revoked — a deleted user's token stays valid (#227)
- [x] API tokens for scripted/CI access, scoped and revocable (#228)
- [x] Two-factor authentication (TOTP) + recovery codes (#229)
- [x] Transfer server ownership — an owner who leaves orphans their servers (#230)

### Phase 9 — Features that follow from what exists

- [x] Server templates ("eggs") — recipes with typed, validated variables; replaced `gameSpec.ts` (#231)
- [x] Minecraft egg: NeoForge + pick the game version from a list instead of typing it (#311)
- [x] Every published port was mapped as TCP, so the UDP game servers were unreachable (#313) 🐛
- [x] Add Minecraft Bedrock and Palworld eggs (#315)
- [x] The Valheim egg pointed at an image the project no longer publishes from (#317)
- [x] Add Terraria, Factorio, Satisfactory, Project Zomboid and Enshrouded eggs — with length/shape rules for string variables (#384)
- [x] Generate a random default password per server instead of a fixed `changeme` in the eggs (#388)
- [x] Import an existing server directory into the panel (#268)
- [x] Backup retention, download, and off-site (S3) targets (#232)
- [x] Port allocation management per node — pool, conflicts, primary port (#233)
- [x] Migrate a server to another node (#234)
- [x] Real SFTP access per server, honouring the file permissions (#235)
- [x] Show how much disk each server uses — data volumes + container layer, per server and per node (with data no server owns) (#347)
- [ ] Enforce a per-server disk quota where the filesystem supports it (#278) — needs XFS project quotas on the volume directories, not `StorageOpt` (which caps only the writable layer since data moved to volumes, #324); see the issue
- [x] Notification service — mail/webhook on crash, suspend, node offline (#236)
- [x] Search, filter and pagination on the Servers list (#237)
- [x] Bulk actions on multiple servers (#238)
- [x] Update a deployment's container image (pull + recreate) (#239)
- [x] `nexusctl` — a CLI client for the panel (#240)
- [x] Live player count and server status for game servers — Minecraft SLP, Bedrock RakNet ping, Steam A2S_INFO (#382)

### 🐛 Bugs / fixes (open)

- [x] Every image ran on Node 18, out of support since April 2025, and CI tested on Node 20 — images, CI and release now all run Node 24 (#432) 🐛
- [ ] SFTP in the shipped images runs without ssh2's native crypto, ~40x slower — the slim images have no compiler, so the addon is never built (#433) 🐛
- [x] The Java heap and the RAM limit are two settings for the same memory (#308)
- [x] A server's memory limit could not be changed after creation, so neither could its Java heap — Settings now has a Resources editor that shows the heap following the limit (#381) 🐛
- [x] The Overview counted only percentage caps as committed, so servers sized in MB looked free (#383) 🐛
- [x] The New Deployment form guesses the placement node itself, and can guess wrong (#309) 🐛
- [x] Servers list shows invented limits and labels every egg server as an app (#318) 🐛
- [x] A stopped server keeps the id of a container that no longer exists (#321) 🐛
- [x] Stopping a server deleted its data — it now lives in named volumes owned by the server (#324) 🐛
- [x] Restoring a backup nested it inside the directory instead of replacing it (#327) 🐛
- [x] Starting a stopped server could move it to a node without its data (#329) 🐛
- [x] A server that died on its own was shown as running forever — the agent now watches Docker events (#332) 🐛
- [x] A missing backup archive answered with the node's host path (`ENOENT …/bk_….tar`) (#339) 🐛
- [x] Backing up a server with no data directory failed with Docker's "no such container" (#342) 🐛

- [x] Delete server button is a no-op — wire `DELETE /deployments/:id` end to end (#156)
- [x] Node Agent internal API was unauthenticated + host-published — token-guard it (#169)
- [x] Control Room not surfaced/up in the running stack — verify it starts + show its health in the panel (#157)
- [x] A server name with a space never starts — derive a Docker-safe container name (#286)
- [x] One failing async route kills the whole Orchestrator process — add an error boundary (#294)
- [x] Deleting a running server races its own stop event and violates a foreign key (#293)
- [x] Release bundles cannot start: `container_name` contains a slash (#291)
- [x] The hosted billing-bridge image contradicts its own edition stamp (#292)
- [x] IO priority makes every container start fail on hosts without `io.weight` — detect and skip it (#288)

### 🚀 First deployment round (v0.4.0) — found by smoke-testing the release bundles

- [x] Uploading a file over 1 MB through the panel fails with 413 (#389) 🐛

- [x] Deleting a server leaves its backup archives on the node (#390) 🐛

- [x] Release bundles cannot turn on mail, password reset, 2FA enforcement, off-site backups or proxy trust (#391) 🐛

- [x] Release bundles publish internal ports on every interface, and 9000 collides with common tools (#392) 🐛

- [x] Out of the box every panel user shares one login rate-limit bucket (#401) 🐛

- [x] Every service prints the broker password to its log when it connects (#394) 🐛 — `redactUrl` (shared) replaces the password before the URL reaches a log line

- [x] Heartbeats flood every service's log twice a second (#395) 🐛 — routine heartbeat publishes and consumes are no longer logged (`logsTraffic`); failures still are

- [x] Local image builds send stale `dist/` and `node_modules` into the image (#396) 🐛 — `.dockerignore` at the root and in `dashboard/` keep build output, dependencies, `.env`, local databases and tooling metadata out of the context

- [x] The panel answers 502 after the orchestrator container is recreated (#403) 🐛

### Panel — replace the browser's own dialogs

- [x] Replace all 16 `window.confirm` / `window.prompt` calls with in-app dialogs (#299)

### 🏨 Hosted edition — what is missing (`edition:hosted`)

Found while running the hosted release bundle live for the first time (2026-08-26). Community is in
far better shape than hosted; these are the gaps between "the code exists" and "a customer could use
it". Every item carries the `edition:hosted` label on GitHub.

- [x] The credit balance never refreshes on its own — a stale balance is a wrong answer stated with confidence (#296)
- [x] Creating a server is never charged and the form shows no plan entitlements (RAM ceiling, storage, backups, databases) (#297) — memory ceiling across an account's servers + backups-per-server ceiling, shown in the form with a one-click fit, enforced against the owner's plan; the charging model stated in the form and on the Billing page. Storage deliberately not modelled: it cannot be enforced (#278)
- [x] The FinVault integration has never been exercised end to end — written, not verified; a mismatched message key fails *silently* (#298) — run against FinVault's own code: encryption, confirmations and the cycle-to-suspend path work; a double-delivered confirmation credited twice (fixed); a wrong key now shows as *Not confirmed*
- [x] The top bar overflowed between 900px and ~1300px for a hosted administrator — it now folds when it does not fit, measured (#352) 🐛
- [x] FinVault never acts on NexusInfra's `payment.request`, so a top-up cannot complete (#351) 🐛 — the request now names the payer by the account's email; FinVault (its #89, #90) turns it into a payment request the customer pays or declines in the FinVault apps and answers with our reference. A failed top-up says why; one the broker never took fails at once
- [x] The Billing Bridge forgot who owned a server when it restarted, and stopped billing it (#364) 🐛 — owner and size are stored; a start reported twice opens one interval; a resize reaches billing
- [x] Prepaid credit was not enforced — an account with no credit ran servers for a month, and could restart a suspended one (#365) 🐛 — creating and starting need credit (402, owner's standing); running servers are suspended within five minutes of the credit running out; the Billing page shows what is left to spend. Servers are not restarted automatically after a top-up, on purpose
- [x] The Billing page's cycle usage counted every hour a server ever ran, not this cycle's (#366) 🐛
- [x] The Billing Bridge's HTTP API was unauthenticated — anyone who could reach its port could read any wallet or start a top-up for anyone (#372) 🐛 — internal token on every route but `/health` and `/metrics`, one `bridgeFetch` in the Orchestrator, CORS removed
- [x] The monthly invoice event was published to nobody, and did not say whose it was (#375) — it carries the address the account topped up with; FinVault (its #94) records it as a hosting statement under the customer's receipts
- [x] Verify a customer's email address at signup in the hosted edition (#367) — a self-registration is mailed a single-use link and cannot top up until it is opened; only where `SMTP_URL` and `PANEL_URL` are set (nothing is gated otherwise); administrator-made accounts and completed password resets count as confirmed
- [x] Plans a customer can choose between, and a provider's view of their customers (#369) — administrators define, edit and retire plans; a customer switches on the Billing page when their servers fit; runtime is charged at the rate of the plan it ran under; a Customers page lists every account with plan, usage and balance, and adjusts credit by hand with a reason the customer sees
- [x] Warn a customer before their credit runs out, and show how long it will last (#379) — the standing says how many hours what is left lasts at the running servers' rate (free hours first), shown under *Left to spend*; under `LOW_CREDIT_HOURS` (default 24) the account gets one `credit.low` notification per dip, remembered across a restart; the event is not offered in the community edition
- [x] A server stopped for lack of credit looked like any other stopped server (#380) 🐛 — the suspension is recorded with the server and shown as *suspended* in the Servers list, the drawer and the server's page, saying whose credit ran out, until a start that passes the credit check
- [x] Make the community build's stub aliases actually match their imports (#393) 🐛 — the stubbed modules are listed in `dashboard/editionStubs.ts` and matched on the specifier as written; a test checks every import is caught, and a community build with the `BILLING_INCLUDED` gates forced open still passes `verify-edition.mjs`
- [x] The hosted `billing-bridge` image contradicts its own edition stamp and cannot start (#292)
- [x] A top-up says it is waiting in FinVault without saying for which address — name the address the request went to, and link to FinVault (#435) 🐛
- [x] Temporary admin test tools for hosted billing: move time forward, set an account's free hours and hourly rate (#439) — `BILLING_TEST_TOOLS=true` on the orchestrator and the bridge; remove once billing is tested
- [x] Top up by scanning an EPC QR code with the FinVault app (#436) — beside the email request, not instead of it: an RF creditor reference in the QR, paid by reference in FinVault (its #112) by whoever scans it; a changed amount is refused. `FINVAULT_MERCHANT_NAME`/`_IBAN` turn it on
- [x] Let a top-up be paid from a named FinVault address or by QR only (#445) — the form asks *my FinVault account* (an address field, prefilled) or *a QR code*; a QR-only top-up sends FinVault no address (its #117); every request names the account it credits; the ledger records where each went
- [x] A System page: every part's version, a warning when they disagree, and which optional features are on and why (#447) — plus a reload banner when a browser tab outlives an update
- [x] Services never reconnect to RabbitMQ after the broker restarts (#448) 🐛 — consumers stopped silently, nodes showed offline and server status froze until each service was restarted; now reconnects with backoff and re-registers every consumer
- [x] Remove the cursor-following effects from the panel (#449) — aura and trail, card spotlight, magnetic buttons and the background network's reaction to the pointer; the drifting background and click ripples stay
- [x] `docs/billing.md` is missing from the documentation ownership table (#248)

> **Labels.** Issues now carry `edition:community`, `edition:hosted` or `edition:both` alongside
> their `type:*` label, so it is clear at a glance which product an item belongs to. Almost
> everything is `edition:both` — one codebase — which is exactly why the hosted-only gaps above were
> easy to lose sight of.

### Small cleanups / follow-ups

- [x] Remove the default DB engine from Preferences (engine is chosen at creation) (#150)

### Phase 5 — Production hardening (`feature/production`)

- [x] Multi-node: agent calls route to the owning node (#171); **verified live** with two agents on two separate Docker daemons — exec, files, backups and restore reach the right node, and a server moved between them (#234) (#21)
- [x] Node Agent: offline event queue / replay on reconnect (#167 — in-memory outbox for lifecycle reports) + restart on crash — both bundles restart it, and the documented `docker run` for a second node now does too (#357)
- [x] Backups in the release bundles were lost when the node agent's container was recreated (#357) 🐛 — the image keeps them on a declared volume; every compose file and the second-node example mount it
- [x] Control Room: uptime % / history (#165), DLQ monitoring (#243), and alerting — node offline/recovered and crashes are notified by webhook or email (#236)
- [x] Metrics: Grafana dashboards over the Prometheus metrics, one compose profile away — InfluxDB dropped, #246 made it redundant (#355)
- [x] Prometheus `/metrics` on every service — the cheap half of the above (#246)
- [~] Security: service-to-service auth (#169 — **done**, token-guarded agent API) + rate limiting (done in the gateway, #20) + internal-token rotation without downtime (#430, `INTERNAL_API_TOKEN_PREVIOUS`, see [docs/security.md](docs/security.md#rotating-the-internal-token)); secrets-at-rest and mTLS/HTTPS still to do
- [x] Production docker-compose + deployment docs; migrate SQLite → PostgreSQL via Prisma (#241) — PostgreSQL supported beside SQLite (the default): both clients generated, chosen by `DATABASE_URL`; a `postgres` profile in every compose file; `sqlite-to-postgres.mjs` moves an installation; CI runs the database suite on both and replays the PostgreSQL migrations
- [x] Integration tests: RabbitMQ / DB-backed end to end — a CI job with a broker service container (#242)
- [x] Nothing watches the dead-letter queue — surfaces DLQ depth in the panel (#243)
- [x] Node Agent does not reconcile containers after its own crash (#244)
- [x] Document TLS termination / reverse proxy — the installer ships plain HTTP (#245)
- [x] Accessibility + small-screen audit of the panel (keyboard, focus, reduced motion) (#247) — axe clean (WCAG 2 A/AA) on every page and server tab in both themes, and inside open dialogs; no sideways scroll at 375px; focus trapped in and restored from modals; reduced motion stops every animation

### Small cleanups / follow-ups (open)

- [x] `docs/billing.md` is missing from the documentation ownership table in CLAUDE.md (#248)
- [x] Two file-permission tests could not pass on Windows — the mode is asserted only where modes exist (#368)
- [x] The PostgreSQL schema guards never ran on Windows — the sync script exited 0 without doing anything, and the migration check could not start Prisma (#361) 🐛
- [x] The port backfill handed a clashing port to the newer server instead of the one holding it — it walked the list newest first; its test only passed when both servers shared a millisecond (#358) 🐛

### 📝 Panel feedback round (2026-12-03) — no issues yet

From a walk through the panel. Each item gets its issue when its group is promoted to a branch.

_Danger zones and recent activity moved to `fix/LS/panel-quick-wins` below._

**Server settings**
- [ ] Edit ports row by row in the Network tab (container port → host port, protocol, pool-aware) instead of the JSON textarea in Settings
- [ ] Edit environment variables as a virtual `.env` file (`KEY=value` lines, comments, bad line pointed at), keeping template-required variables protected
- [ ] Give a server its own LAN IP — e.g. the in-house `192.168.0.50–59` range instead of the node's `192.168.0.229`. Plan: a Docker **macvlan** network per node, an IP pool in the node's Settings tab (like the port pool), refuse addresses already in use on the LAN (`.50` is Gitea), "automatic (node IP)" stays the default; pick the address in the wizard and the Network tab. Mind that a node cannot reach its own macvlan containers without a shim interface. (Alternative considered: bind published ports to an IP aliased on the node — less code, manual host setup per IP.)

**Accounts (Users page)**
_Editing and deleting an account moved to `feature/LS/platform-roles` below._
- [ ] "Require 2FA" checkbox: the account must set up 2FA (#229) at its next sign-in

**Size presets**
- [ ] Replace the fixed Small / Medium / Large (`wizard.ts`, browser-only prefs) with presets users create and name themselves, stored server-side; a server references its preset, so editing a preset changes every server using it (the panel says how many); deleting one in use detaches those servers to custom values

**New Deployment wizard — more sources** (an epic: needs an image build step on the node agent)
- [ ] Upload a `Dockerfile` (with build context) and/or a `compose.yml`
- [ ] Build from a git link (URL, optional branch and path)

**Last — its own branch, after everything above** (touches nearly every file; one slip breaks things)
- [ ] Rename "servers" to "containers" across the panel — decide then whether routes (`/servers`), API paths and the *server role* vocabulary follow or only the UI copy changes

### `feature/fleet-add-node` — install a node from the panel through NexusFleet (fleet-support; Tom confirmed the design, K22 in NexusFleet, on 2026-12-09)
- [x] Runner client for NexusFleet's `nexusfleet-runner` (#522) — `orchestrator/src/fleetRunner.ts`
- [x] Start and follow an install job: `GET /nodes/install/ssh-key`, `POST /nodes/install` (a 20-minute `write admin` token for the caller), `GET /nodes/install/:jobId` (revokes it when done); feature `fleet-install` in `/config` when `FLEET_RUNNER_URL` is set; System page row (#522) — `orchestrator/src/fleetInstall.ts`
- [x] `nexusfleet-runner` service in profile `fleet` in both bundles (#522)
- [x] The New node form installs through NexusFleet when the feature is on (#522) — `dashboard/src/components/FleetInstallForm.tsx`
- [x] Document the optional NexusFleet install in "Adding a machine" (#522) — `docs/images.md`
- [x] Guard the install routes with the platform permission `nodes.manage` (the role table replaced `requirePlatformAdmin`)
- [x] Show the install in a dialog of its own: option cards, a one-line key with Copy, a step list with progress, the error with its Fix set apart; a hidden install is still followed on the New node tile (#579)
- [x] Install several machines at once (`POST /nodes/install/batch`, up to 10) and give a queued job's token the time it waits (#579)
- [x] A guide page on adding nodes (`/guide/nodes`): what happens, key or password side by side, what a machine needs, fixing a failed install; the dialog's copy cut down to match (#579)

### `feature/fleet-agent-security` — agents behind TLS, a token per node, per-node broker users (fleet-support; Tom approved on 2026-12-14, K34/K35 in NexusFleet)
- [x] Let an administrator give the orchestrator an extra CA for agent URLs: `NODE_EXTRA_CA_CERTS` + a read-only `certs/` folder in the compose files (#581)
- [x] Give each node its own agent token instead of the shared `INTERNAL_API_TOKEN` (#582) — `orchestrator/src/agentToken.ts`, `POST`/`DELETE /nodes/:id/agent-token`, agent `AGENT_TOKEN`
- [x] Document the broker facts a per-node RabbitMQ user relies on (#583) — `docs/security.md`
- [x] Let an agent run with a broker user that cannot configure the shared exchanges (#603)
- [x] Route server commands to the node they are for, and believe a node's reports only about its own servers (#604)
- [x] Trust the CA of one node's agent through the API, without a file or a restart (#608) — `orchestrator/src/agentCa.ts`, `PUT`/`DELETE /nodes/:id/agent-ca`

### Final Work — the MVP for the March showcase

> The Final Work (EhB, 2026–2027) turns NexusInfra, FinVault and NexusWatch into one ecosystem you
> manage from anywhere. **The showcase in March is the deadline** — nothing is built after it — so
> everything in this group is the MVP from the proposal, and the group below starts only when it is done.
> Owners as agreed in the proposal: Liam (web panel + infrastructure), Laila & Quinten (iOS builds),
> Tom (NexusWatch); everyone helps where needed. Open: who builds the Android app itself.

**Mobile app, Android and iOS (`feature/mobile-app`)** — one Expo + React Native codebase builds both.
Build in order: the scaffold and the client come first, everything else sits on them.

- [ ] Scaffold the mobile app workspace (`mobile/`) — Expo + React Native like FinVault, so its theme engine, biometrics and EAS build setup carry over
- [ ] Mobile API client against the gateway (`:9400`): sign in, JWT session, API tokens (#228)
- [ ] Servers list on mobile: status, CPU and RAM — read the existing SSE stats stream from React Native
- [ ] Start, stop and restart from the app, offering only what the server role allows (`dashboard/src/permissions.ts` rules)
- [ ] Live player count and server status for game servers on mobile (`GET /deployments/:id/query`, #382)
- [ ] Push notification channel: register a device token under `/me/notifications` and deliver crash, node-offline and `credit.low` through Expo push — the notifier knows webhook and email only (#236)
- [ ] Fingerprint sign-in on mobile, the way FinVault's `src/biometrics.ts` does it
- [ ] Open FinVault's top-up screen from a `credit.low` notification (needs FinVault's deep link) — hosted
- [ ] iOS build of the app from the same codebase, tested on a real iPhone (Expo Go for development; installing a build needs an Apple developer account)

**Web panel (`feature/panel-polish`)**

- [ ] Finish the panel's look and the web functionality that is still missing — the web panel stays the full management environment beside the app

**The chain, end to end (`feature/ecosystem`)**

- [ ] Add NexusWatch to the combined stack — NexusInfra and FinVault already run together through `docker-compose.finvault.yml` (#428)
- [ ] Demo seed script for the showcase scenario: a customer rents a game server, credit runs low, a notification arrives, they top up in FinVault and the server keeps running while NexusWatch records it all
- [ ] Shared design tokens across the three products (FinVault `docs/design-system.md`, NexusInfra and NexusWatch themes) — one recognisable family, each keeping its own project colour

### Final Work — only once the MVP is done (still before March)

- [ ] Logs and console on mobile
- [ ] Create a server from the app, picking from the eggs
- [ ] One sign-in across the products — design the flow first, as #377 asks
- [ ] Sign in the app by scanning a QR code shown in the panel — mints a scoped, revocable API token, so nobody types a password on a phone
- [ ] Home-screen widget with the status of your servers
- [ ] Auto-stop an idle game server: no players for N minutes (from #382) stops it and notifies the owner; opt-in per server — in hosted it stops paying for an empty server
- [ ] Show cost in euros before a server is created and on each running server (per hour and estimated per month, at the plan's rate) — hosted
- [ ] Surface a container's own Docker `HEALTHCHECK` state (starting / healthy / unhealthy) beside *running*, and notify on unhealthy
- [ ] Crash-loop protection: a server that crashes N times in M minutes is stopped and flagged instead of restarting forever
- [ ] Correlation id on the event envelope (optional field, additive) so one top-up or deploy can be followed across NexusInfra, FinVault and NexusWatch — wire contract: ship together with FinVault's half

---

### `feature/LS/site-upload` — a website's files at setup

- [x] Folder upload endpoint: `PUT /deployments/:id/files/archive` takes a tar, streamed gateway → orchestrator → agent → putArchive, checked entry by entry (files and folders only, relative, no `..`, no links/devices/extended headers), owner and mode set by the server, capped by `MAX_ARCHIVE_BYTES` (256 MB) / `MAX_ARCHIVE_ENTRIES` (10 000), needs `file.write` — `node-agent/src/archive.ts`, `fileRoutes.ts`; `orchestrator/src/api.ts`; `gateway/src/routes.ts` (#559)
- [x] Catalogue web roots on the static and PHP sites, nginx and Apache (not WordPress), in `GET /apps`; a PHP site's uploads belong to the image's `application` user (1000:1000) — `orchestrator/src/catalogue.ts` (#560)
- [x] Wizard: an optional folder or .zip on the Source step (picker or drop; a .zip unpacked in the browser, one top folder stripped), *Clear the web root first* on by default; after Create the server's page uploads it once the server runs, on one progress line — `dashboard/src/siteUpload.ts`, `components/SiteUpload.tsx`, `pages/NewDeployment.tsx` (#561)
- [x] An empty PHP site gets a placeholder `index.php` saying where its files go (sent the same way, from the wizard) (#562)
- [x] Files tab: a website opens at its web root; *Upload folder* / *Upload .zip* beside *Upload*, confirmed on one line with *Clear this folder first* off — `pages/ServerDetail.tsx` (#563)

### `fix/LS/system-page-wrap` — the System page scrolled sideways on a phone

- [x] A feature's setting names are separated by spaces, so a feature with several (the reverse proxy's four ports) wraps on a phone instead of pushing the page 167 px past the screen — `dashboard/src/pages/System.tsx` (#571)

### `feature/LS/capacity-active` — node capacity counts active servers, stopped ones shown as reserved

- [x] Committed RAM/CPU, available and `overCommitted` follow servers that hold their cap (`holdsCapacity`: running, pending, crashed with a restart policy); `ramReservedMb` / `cpuCoresReserved` / `overReserved` cover every server — `orchestrator/src/capacity.ts`, `GET /nodes` (#573)
- [x] Node card: committed meters show active servers, a small grey *+6.5 GB stopped* beside them when stopped servers add any — `pages/Overview.tsx`, `statsView.ts` (#574)
- [x] Wizard hardware preview: stopped servers hatched after the active ones and this one (not counted), red only when active + this one overflow, otherwise *Fits, unless its stopped servers start too* — `components/wizard/HardwarePreview.tsx`, `wizard.ts` (#575)

### `feature/LS/container-groups` — container groups: servers that run together

Shared group volumes and config files, and creating a group from a compose file (`feature/LS/compose-import`), are later branches. Sharing a group waits for teams v2.

- [x] Run options per server — command, entrypoint, user, working directory, healthcheck — checked by the orchestrator and again by the agent; the agent passes Docker's health events on as `server.health` (#585)
- [x] A group's members share one network on its node, each reachable by its service name; a running server joins it live (#586)
- [x] Groups in the API: create (`servers.create`), rename, add a new or existing server (same node, same owner), change a member's service name and start order, take one out — every group action needs that permission on every member; migration `20261208110000_add_container_groups` (#587)
- [x] A group lives on one node: moving one member is refused (#588)
- [x] Start a group in order (after its dependencies run, or are healthy; a cycle refused), stop it in reverse, restart = stop then start; a failed step stops the sequence and the group shows *partial* (#589)
- [x] Delete a group with its servers, or ungroup them (their group hostnames stop working) (#590)
- [x] The System page warns when a node's group, database and proxy networks near Docker's default address pools (#591)
- [x] Servers list: a group is one folded line with its running count and Start/Stop; open, one line per member (hostname, status, health, ports) (#592)
- [x] Group page: members and start order, delete or ungroup in a danger zone; a member's page says which group it is in (#593)
- [x] New Deployment: *Add to group*, which fixes the node; the server's Settings tab sets its run options and healthcheck (#594)
- [x] Start order from dropdowns — *Right away*, *After db starts*, *After db is healthy* (only for a server with a healthcheck), *+ and after…* for more — in the wizard, a member's *Change* and *Add an existing server* (#595)
- [x] Group page in tabs like a server's: Stats (live totals, history per member and summed), Logs (every member's tail, filter by server), Environment (shared variables; a server's own value wins) — migration `20261208120000_add_group_extras` (#596)
- [x] Back up and restore a whole group (one server backup per member; restore starts what is stopped, restores each, then restarts the group in order) and schedule a group's start, stop, restart or backup (#597)
- [x] Servers page as boxes: one per group and *Unassigned*, rows as the main table; drag a box to reorder (kept per account, `PUT /me/group-order`, migration `20261209100000_add_group_order`), drag a server into a group (hostname + start order asked; another node offers a move first) or to Unassigned (Undo); *Move to…* menu on every handle (#598)
- [x] Dragging shows a see-through copy and where it lands: the boxes move aside while a box is dragged, a box a server is dragged over says *joins …*; one pointer-event drag for mouse, pen and finger (#599)
- [x] Group page polish: Start / Restart / Stop in one row, *Ungroup* before *Delete* in the danger zone, the member rows set apart on a phone (#600)


## Done

### `feature/LS/custom-roles` — platform roles, part 2 of 2: custom roles — merged in #556

Platform roles only; team roles come with teams v2. Server roles stay fixed, and caps wait for allocations.

- [x] Permissions come from a role table that code passes in or the process holds (`roleTable`, `canOnPlatform(role, p, table)`); new `roles.manage` (owner + admin, admin scope for tokens); the subset rule — you give a role, or touch an account that has one, only when you hold all its permissions; custom roles rank below admin; an unknown role holds nothing — `orchestrator/src/platform.ts` (#551)
- [x] One table for every platform role (slug, name, permissions; the four built-ins seeded), read into the process's role table at start, after every change and once a minute (`loadRoleTable`) — migration `20261207150000_add_platform_roles` (#551)
- [x] Create, edit and delete roles (`/roles`): owner and admin locked, observer and user editable but never deleted, only permissions you hold, on hosted the user role never gets `accounts.*`, `roles.manage` or `billing.admin`; deleting a role in use moves its accounts to a role you pick (user by default) — `orchestrator/src/platformRoles.ts`, `roleRoutes.ts` (#551)
- [x] Accounts page: a Roles list, one line per role (name, permissions, accounts), edited in a fold with the permissions grouped and the ones you do not hold greyed out, a warning when editing User, delete in a danger zone with the replacement picker; the account role dropdown lists custom roles — `dashboard/src/components/PlatformRoles.tsx`, `rolesView.ts`, `pages/Users.tsx` (#552)
- [x] Role editor: *Select all* / *Clear all* for the whole list and per permission group, ticking only what the editor may give (never a greyed-out box: one you do not hold, or one the role can never get) — `dashboard/src/rolesView.ts` (`selectAllToggle`), `components/PlatformRoles.tsx` (#552)
- [x] Split node visibility: `nodes.view` (the node pages, who holds which port), `nodes.stats` (resource history, disk by server) and `nodes.network` (address, agent URL, connection and link, proxy fields) — the last two add to `nodes.view` and are never held without it; admin scope for tokens; the member view unchanged; every role that held `nodes.view` gets both (migration `20261207160000_split_node_permissions`); the node page shows the Stats tab and the address line by permission; the role editor keeps a permission with the one it adds to — `orchestrator/src/platform.ts`, `nodeView.ts`, `api.ts`, `dashboard/src/pages/NodeDetail.tsx`, `rolesView.ts` (#553)
- [x] Store which role new accounts get: one row naming it, seeded `user`, its foreign key refusing to delete that role; carried in the role table (`defaultRole`) — migration `20261207170000_add_default_platform_role` (#554)
- [x] New accounts get the default role: a hosted sign-up, and an account made without a role (held to the same rules); `/me` says it as `defaultRole`; the default role is never deleted, and a deleted role's accounts go to it unless another is named; the first-run owner stays owner — `orchestrator/src/users.ts`, `auth.ts`, `platformRoles.ts`, `roleRoutes.ts` (#554)
- [x] Choose the default role (`PUT /roles/default`, `roles.manage`): never owner or admin, only a role whose permissions you all hold; `GET /roles` says `isDefault`/`canMakeDefault`; on hosted the account/role/billing rule follows the default — the default role never gets those permissions and a role holding them cannot be made the default — `orchestrator/src/platformRoles.ts` (`defaultRoleProblem`), `roleRoutes.ts` (#554)
- [x] Accounts page: a *Default* badge on the default role's line, *Make default for new accounts* in a role's fold (disabled with a hint when not allowed, hidden without `roles.manage`; Liam 2026-12-07: moved into the role's danger zone with an explanation and a confirmation), the "every new account gets this role" warning on the default role, the new-account form and a deleted role's replacement starting on the default — `dashboard/src/components/PlatformRoles.tsx`, `rolesView.ts`, `pages/Users.tsx` (#554)
- [x] Role writes one at a time: create, edit, delete and a new default queue in the process and re-read the role table before checking, so on hosted two overlapping changes cannot leave the default role holding account administration — `orchestrator/src/roleRoutes.ts` (`oneRoleWriteAtATime`) (#554)
- [x] Moving to PostgreSQL accepts a freshly migrated target again: the built-in roles and the default-role row its migrations seed are replaced by the source's; any other table with rows is still refused — `shared/src/copyDatabase.ts` (`MIGRATION_SEEDED_MODELS`), `scripts/sqlite-to-postgres.mjs` (#555)

### `fix/LS/servers-limits-column` — the Servers list scrolled sideways

- [x] Drop the Limits column from the Servers list: at 1440 px and wider it pushed the table 69 px past its card, so the list scrolled sideways; a server's caps stay on its own page — `dashboard/src/pages/Servers.tsx` (and the now unused `formatLimits`) (#557)

### `feature/LS/platform-roles` — platform roles, part 1 of 2 merged in #550

Part 2 — roles an owner defines from the same permissions — is its own branch later.

- [x] Code asks for a platform permission, never a role name: `platform.ts` holds the matrix, `requirePlatformPermission(p)` guards the routes, `GET /me` answers `permissions`, the panel shows admin controls by permission (`platformAccess.ts`) (#545)
- [x] The platform role is read from the account on every request, not from the token — a change takes effect at once (#545)
- [x] Several owners; rank rules: owners touched only by themselves (step down, never the last owner), admins only by an owner, nobody disables or deletes themselves; `GET /users` answers what the caller may do per row (#546)
- [x] Change an account's name, address and role (`PATCH /users/:id`); a new address carries its shares, invitations and email channels (#547)
- [x] Disable and enable an account: sign-in, API tokens and SFTP refused, sessions ended, servers keep running — migration `20261207120000_add_user_disabled` (#547)
- [x] Delete an account, its servers and teams handed to an owner picked first (`DELETE /users/:id`, 409 says what it holds) (#547)
- [x] Observer role: sees nodes, accounts and every server's status, stats, logs and settings — never env values, files, console or terminal; creates and owns nothing (#548)
- [x] Accounts page: one line per account (name, address, badges), folded settings — name, address, role, reset password, disable, delete with handover in a danger zone; *New account* behind a button (#549) — `dashboard/src/pages/Users.tsx`

### `feature/LS/remember-device` — fewer 2FA prompts, a longer sign-in, and an expired session that goes to the login page merged in #544

- [x] An expired or ended session goes straight to the login page ("Your session has expired"), and back to the same page after signing in; an open tab goes there by itself when the session runs out. 401s that mean "signed out" carry `code: 'session_expired'`, so a wrong password on a form never signs anyone out (#540) — `dashboard/src/session.ts`, `api.ts`, `components/RequireAuth.tsx`, `pages/Login.tsx`; `orchestrator/src/auth.ts`
- [x] "Remember this device for 7 days" under the 2FA code: skips the code only (never the password), at most 7 days from when it was ticked, `TOTP_REMEMBER_DAYS` (1–7, 0 = off) shortens it; the secret lives in an httpOnly cookie, the server keeps only its digest (#542) — `orchestrator/src/rememberDevice.ts`, `auth.ts`, migration `20261207090000_add_remembered_devices`, `dashboard/src/pages/Login.tsx`
- [x] A remembered device is forgotten on a password change or reset, 2FA turned off, a recovery code used, and "sign out everywhere"; the Account page lists them (two-factor card) with *Forget* and *Forget all* (#543) — `orchestrator/src/auth.ts` (`/me/devices`), `dashboard/src/pages/Account.tsx`
- [x] "Keep me signed in" at sign-in: a 7-day session instead of 12 hours, fixed from sign-in, ended by the same things as any session (#541) — `orchestrator/src/auth.ts` (`KEEP_SIGNED_IN_TTL`), `dashboard/src/pages/Login.tsx`

### `feature/LS/proxy-entry-ports` — a domain on ports of your choosing merged in #539

- [x] A route is one entry port of a domain, HTTP or HTTPS per route (80 always HTTP, 443 always HTTPS); a new domain gets :80 HTTP and :443 HTTPS, both or neither; a domain may go to different servers on different ports, once per port (#531) — migration `20261206120000_add_proxy_entry_ports` splits each existing route into those two, `domainConflict` in `orchestrator/src/proxyRoutes.ts`
- [x] The ports beside 80 and 443 are worked out from the routes (at most 20) and opened on every entry node; a port no route used yet is refused when the forwarding or game port or anything on an entry node holds it (#531) — `extraEntryPorts`, `newPortProblem`, `entryPortBusy`
- [x] Agent: a router per route with its own TLS, mixed HTTP and HTTPS on one entry point, extra ports published on entry nodes only, and forwarding carries the entry port (`X-Nexusinfra-Entry`, set by the entry node, stripped by the internal node); a route from an older orchestrator is read as :80 HTTP + :443 HTTPS (#531) — `node-agent/src/proxy.ts`
- [x] Proxy tab and a server's Domains card: adding a domain asks its name only; domains folded to their name, open one line per route (server, entry port and protocol, container port, LAN only) sorted by server, a **+** beside the name for another entry port, each line changed in place or removed; the Proxy tab filters by server (#533) — `components/ProxyCards.tsx` (`DomainGroups`), `pages/Proxy.tsx`, `proxyView.ts`
- [x] Every route has a protocol — HTTP, HTTPS, Minecraft, TCP or UDP — so one name carries a website and game servers side by side (80 HTTP, 443 HTTPS, 25565 Minecraft fixed; any other port says); migration `20261206180000_add_proxy_route_protocol` (`tls` → `protocol`, Minecraft routes onto :25565); `routeConflict` replaces the whole-name rule (#532) — `orchestrator/src/proxyRoutes.ts` 🐛 the + was missing on a Minecraft domain (#534)
- [x] Raw TCP and UDP forwarding: a TCP/UDP port goes to one server for every name (refused when taken), TCP and UDP may share a number, UDP is never LAN only; Traefik `t<port>`/`u<port>` routers, another node's server at the host port it publishes (#532) — `node-agent/src/proxy.ts`
- [x] The game router listens on every Minecraft entry port, not only 25565 (#532) — `node-agent/src/gameRouter.ts` (`gameListenPorts`)
- [x] Panel: protocol on every route line and the add form, the port always asked, the + on every domain, `TCP + UDP` as one line, conflicts said before saving (#533, #534) — `components/ProxyCards.tsx`, `proxyView.ts`
- [x] Proxy tab nodes as one line each (name, role, address, status), settings folded and explained behind a (?) (#535) — `pages/Proxy.tsx` (`ProxyNode`)
- [x] Proxy tab on a phone: the add form in rows (server; port and protocol; container port and LAN only; buttons), a domain breaks only after a dot (#536) — `components/ProxyCards.tsx`, `components.css`
- [x] New Deployment offers Application first (then Website, Game server), as in Preferences — the default type was already Application (#537) — `pages/NewDeployment.tsx`, `pages/Preferences.tsx`
- [x] Servers tab: the page no longer shifts sideways when the list makes it scroll (`scrollbar-gutter: stable` on every page); every row as tall as one with buttons; on a phone the search and status filter share a line, a long name wraps flush left and the kind badge is left out (#538) — `pages/Servers.tsx`, `index.css`, `components.css`

### `feature/LS/env-editor` — environment variables as a real editor (and what deploying Fluxer showed) merged in #530
- [x] "Use this image" in *Add another image* reloaded the page and started the wizard over: the form sat inside the wizard's form, and a nested form's submit never reaches React 🐛 (#524) — `components/wizard/ImagePicker.tsx`
- [x] Paste a whole image reference (`ghcr.io/org/app:tag`) into *Add another image* and the registry, image and tag fill themselves (#524) — `wizard.ts` `splitImageReference`
- [x] Viewers see a server's variable names only, never the values 🔒 (#525) — `orchestrator/src/envVars.ts`, `withEnvFor` in `api.ts`
- [x] Check variable names and values on create and edit (#525)
- [x] Mark variables secret (masked in the panel); catalogue secrets and database passwords are secret from the start — migration `20261205120000_add_secret_env_keys` (#525)
- [x] Catalogue apps: their own variables locked, extra ones allowed (#525)
- [x] Environment changes in the activity log (names only) (#525)
- [x] `.env` editor on the Startup tab and in the wizard: rows, *Edit as .env*, paste or import a `.env` file, *Save and restart* (#525) — `components/EnvEditor.tsx`, `envFile.ts`; the JSON textarea left Settings
- [x] How long a server gets to shut down, per server (Docker's 10 s killed Fluxer, which asks for 130 s, mid-write) — shared `stopTimeout.ts`, the container's `StopTimeout`, Settings → *Time to shut down* (#526)
- [x] Change an existing domain's container port and LAN only, instead of removing and adding it again (#527) — `PATCH /deployments/:id/routes/:routeId`, *Change* on the Domains card and in each row of the Proxy tab
- [x] Domains card on a phone: the table wrapped a domain every few letters and pushed the delete button out of the card — now a list that folds onto two lines 🐛 (#527) — `components/ProxyCards.tsx`
- [x] The "?" help bubbles opened half their width to the right and then jumped into place: the shared `pop` animation replaced their centring while it ran 🐛 (#529) — `components.css` `info-hint-pop`
- [x] Servers table scrolled sideways at every width but ~700 px, and the page with it from 900–1280 px (its hidden "Actions" label escaped the table's scroll box): long image names cut with a title, columns dropped by width (container < 1400, limits and age < 1150, image < 860), icon-only actions on a phone 🐛 (#529) — `pages/Servers.tsx`, `.table-wrap { position: relative }`
- [x] Administrators may use a port outside a node's range: the refusal says which ports (`code: port_outside_range`), and *Continue anyway* in the wizard, Settings and Move sends it again with `allowPortsOutsideRange`; logged per server, taken ports still refused (#528, part of #520) — `portPool.ts`, `components/PortRangeOverride.ts`

### `feature/LS/reverse-proxy` — built-in reverse proxy, part A (routes; certificates are part B) merged in #506
- [x] Run a Traefik per node from the agent, by role (entry / internal / off); no Docker socket, no API, unprivileged, read-only; routes in a watched file on a volume (#508) — `node-agent/src/proxy.ts`, `proxyRoutes.ts`, `DockerodeRuntime.applyProxy`
- [x] Cluster-wide: entry nodes answer for every domain and forward to the server's node over its forwarding port (`PROXY_FORWARD_PORT`, entry nodes' addresses only), so a server that moves keeps its domain and DNS (#509)
- [x] Give each routed server a network it shares with the proxy only, joined on every start (#508)
- [x] Store routes (domain → server + container port, LAN only by default) and node proxy settings; hand every proxy its whole picture on change, agent start, routed server start and every 5 minutes (#508) — `orchestrator/src/proxyRoutes.ts`, migration `20261203120000_add_reverse_proxy`
- [x] LAN-only routes by source address at the entry node, with per-node LAN ranges (private ranges by default) (#508)
- [x] Proxy tab for the whole cluster and a Domains card on a server's Settings tab (admins, community) (#510) — `dashboard/src/pages/Proxy.tsx`, `components/ProxyCards.tsx`
- [x] Find a node's proxy address itself (#509) — `node-agent/src/hostAddress.ts`
- [x] Minecraft Java servers by domain, all on one port (#511) — `node-agent/src/gameRouter.ts`
- [x] New websites, apps and Minecraft servers can be reached by a domain only, with no published port (#512)
- [x] Publish the proxy on IPv4 only, so LAN only cannot be passed over IPv6 (#513)
- [x] Reverse proxy row on the System page (#510)
- [x] Give a game a free port when its standard one is outside the node's port range (#514) — `orchestrator/src/portAllocation.ts`

### `fix/LS/port-range-kept` — a server keeps saving with a port outside a range set later merged in #507
- [x] A port a server already holds on its node is not checked against a port range set after it took it, as `PATCH /nodes/:id/ports` promises — before, every later save of the server (its description too) was refused (#515) — `orchestrator/src/portPool.ts`

### `fix/LS/panel-quick-wins` — danger zones and the Overview's recent activity (from the 2026-12-03 round) merged in #505
- [x] Word the Overview's recent activity as events ("has crashed", not "is crashed"), timed and ordered by each server's last change rather than its creation (#501) 🐛 — `activity.ts`
- [x] Link each server in the recent activity to its page (#502)
- [x] Move a node's Deregister out of the header into a danger zone on its Settings tab (#503) — shared `DangerZone` component, used by Teams too
- [x] Give a server's deletion the danger-zone layout on its Settings tab, shown only with `server.delete` (#504)

### `feature/LS/wizard-images` — images beyond the catalogue in the New Deployment wizard merged in #500
- [x] Search Docker Hub when the image picker's catalogue has no match (#498) — `imageSearch.ts`, `GET /images/search` (community images only when asked) + `GET /images/tags`
- [x] Add an image from another registry in the New Deployment wizard (#499) — public images; registries that need a login come later

### `feature/LS/new-wizard` — New Deployment wizard, websites and apps merged in #497
- [x] Offer websites and popular apps with their current versions (#492) — `catalogue.ts`, `imageVersions.ts` (Docker Hub ∩ endoflife.date), `GET /apps`, create with `appId` + optional database
- [x] Turn New Deployment into a step-by-step wizard (#493) — fixed-size card, image picker with bundled logos, size presets in Preferences, hardware preview
- [x] Refuse a host port another container on the node already publishes (#494) 🐛 — agent `GET /ports/in-use`
- [x] Stop showing catalogue apps as game servers in the server list (#495) 🐛
- [x] Let a size in Preferences be cleared and retyped (#496) 🐛

### `feature/agent-link` — agent links for nodes behind NAT (fleet-support, NexusFleet K11)
- [x] Agent link: let a node agent connect outbound to the control plane (#416) — `AGENT_LINK_URL`/`AGENT_LINK_TOKEN`, `connection: outbound` nodes, `POST /nodes/:id/link-token`, gateway `/agent-link`, `features: ["agent-link"]`; see [docs/agent-link.md](docs/agent-link.md)
- [x] Handle socket errors on agent links (#424) — a reset link was an uncaught exception in the orchestrator, and failed CI once in `link.test.ts`

### `feature/fleet-support` — merged in #412 (what NexusFleet needs to add nodes from another machine)
- [x] Let node agents on other machines reach the broker (#409) — `BROKER_BIND` (default `127.0.0.1`) and `BROKER_PORT` in both bundles
- [x] Generate the broker credentials in the installer (#410) — `RABBITMQ_USER=nexusinfra` and a random `RABBITMQ_PASS`, appended by both installers
- [x] Ask the installers where to publish the broker (#414) — both ask for an IPv4 address, write `BROKER_BIND`, and print the agents' `RABBITMQ_URL` without the password
- [x] Answer 404 when deleting a node that does not exist (#411) 🐛

### `feature/files-console-ux` — merged in #143 (fixes)

- [x] Fix false "New folder" API error (empty-body 2xx); add **New file**; console shows **cwd** + `cd` works (#142)

### `feature/subusers` — merged in #140 · `feature/console-exec` — #139 · `feature/node-detail` — #138

- [x] Subusers management (#112) · real Console `docker exec` (#68) · node detail view (#125)

### `feature/node-location-label` — merged in #136 (panel UX)

- [x] Node "Region" → free-form "Location" label (self-hosted; no fixed cloud regions) (#135)

### `feature/user-preferences` — merged in #130 (panel UX)

- [x] User preferences — customisable New Deployment defaults, persisted; seeds the forms (#124)

### `feature/onboarding-intro` — merged in #127 (panel UX)

- [x] First-run onboarding / guided intro — nodes-first, re-openable from Help (#123)

### `feature/contextual-help` — merged in #126 (panel UX)

- [x] Contextual help — accessible hover/focus tooltips explaining every option (#122)

### `feature/subusers` — merged in #140 (make the mock UI real)

- [x] Subusers — per-server access management (invite/role/revoke); enforced since #175 (#112)

### `feature/console-exec` — merged in #139 (make the mock UI real)

- [x] Console command input is real — one-shot `docker exec` (`sh -c`) with output (#68)

### `feature/node-detail` — merged in #138 (panel UX)

- [x] Node detail view — live meters + session sparkline, hosted deployments, deregister (#125)

### `feature/node-provisioning` — merged in #137 (make the mock UI real)

- [x] Node provisioning — register/deregister real nodes + persisted location label (#113, #135)

### `feature/game-servers` — merged in #133 (make the mock UI real)

- [x] Game servers — real game images (Minecraft/Valheim/Rust/CS2) + startup env/port (#114)

### `feature/server-schedules` — merged in #132 (make the mock UI real)

- [x] Server schedules — cron-driven restart/backup tasks, CRUD + run-now (#111)

### `feature/server-backups` — merged in #131 (make the mock UI real)

- [x] Server backups — tar snapshot/restore of a server's data volume, list/delete (#110)

### `feature/server-databases` — merged in #121 (make the mock UI real)

- [x] Server databases — provision real per-server engine containers, list/delete (#109)

### `feature/file-management` — merged in #120 (make the mock UI real)

- [x] File management API + real Files tab — CRUD over the container filesystem (#108)

### `feature/enforce-limits` — merged in #119 (make the mock UI real)

- [x] Enforce resource limits / restart policy / OOM at container start (#107)

### `feature/persist-config` — merged in #118 (make the mock UI real)

- [x] Persist full deployment config — typed resource limits, restart policy, kind (#106)

### `feature/live-stats` — merged in #117 (live per-server stats)

- [x] Node Agent: per-container resource stats (`GET /stats/:containerId`, SSE) (#67)
- [x] Orchestrator: proxy `GET /deployments/:id/stats` to the owning node agent
- [x] Dashboard: header meters stream real `docker stats`, mock fallback (#72)

### `feature/live-logs` — merged in #115 (first functional slice)

- [x] Node Agent: stream container logs (`GET /logs/:containerId`, SSE) (#66)
- [x] Orchestrator: proxy `GET /deployments/:id/logs` to the owning node agent (part of #69)
- [x] Dashboard: Console tab streams real logs, falls back to mock (#70)

### `feature/design-polish` — merged in #101

- [x] Cursor aura trail + FX parity (#93) · toast heading + message (#99) · option/tab hover states (#100)
- [x] Live streaming console (#96) · navigable Files tree (#97) · interactive detail actions (#98)
- [x] New Deployment headroom + game form (#95) · Overview live meters + add-node form + node actions (#94)

### `feature/design-copy` — merged in #92

- [x] Foundation: aurora/grid tokens + keyframes + range sliders (#74) · aurora background (#75)
- [x] Interaction layer — ripple/burst/spotlight/magnetic + richer toasts (#91)
- [x] Screens: Login (#76), shell (#77), Overview (#78), New Deployment (#79), Servers (#80)
- [x] Server detail (#81) + tabs: Console (#82), Files (#83), Databases (#84), Backups (#85),
      Network (#86), Schedules (#87), Subusers (#88), Startup (#89), Settings (#90)

### `feature/ui-animations` — merged in #65

- [x] Motion foundation (#57) · route transitions (#58) · Overview count-up + stagger (#59)
- [x] Servers row stagger (#60) · toast + drawer enter/exit (#61) · hover/press micro-interactions (#62)

### 🐛 Fixes (recent)

- [x] Port the missing background node-network canvas from the design (#128, merged #129)
- [x] Node Agent removes a leftover same-named container before start (idempotent) (#63, merged #64)

### `feature/start-server` — merged in #55

- [x] Start (re-run) a stopped/crashed deployment from the panel — `POST /deployments/:id/start` + action (#54)
- [x] Node Agent removes the container on stop (frees name/ports, enables clean start) (#52)

### 🐛 Fixes

- [x] Dashboard 501 in some browsers: move published port off 8090 → 8095 (#39, merged #40)
- [x] Orchestrator container crashed: Prisma engine on Alpine → Debian slim + openssl (#36, merged #37)

### `feature/ui-overhaul` — merged in #51

- [x] Design tokens + light/dark theme (#41) · base component styles (#42)
- [x] Restyled shell (#43), Login (#44), Overview (#45), New Deployment (#46), Servers (#47)
- [x] Restart endpoint + action (#48) · deployment detail drawer (#49) · toasts (#50)

### `feature/dashboard` — merged in #35

- [x] Web dashboard scaffold (Vite + React + TypeScript) + workspace wiring (#15)
- [x] Test + lint tooling — Vitest/jsdom, Testing Library (#27)
- [x] Typed Orchestrator API client (#28)
- [x] Orchestrator: stub JWT `/auth/login` + `requireAuth` middleware (#26)
- [x] App shell — routing + nav layout (#29)
- [x] Login page + token storage + auth guard (#30)
- [x] Server overview page — node health tiles + active count (#16)
- [x] New Deployment form page (#31)
- [x] Servers list page with status polling + stop (#32)
- [x] Dashboard Dockerfile + docker-compose service (#33)
- [x] Run docs — README, api.md auth, CLAUDE map (#34)

### `feature/orchestrator` — merged in #25

- [x] Persistence layer for nodes and deployments (#14)
- [x] Orchestrator: node registry (#11)
- [x] Orchestrator: deployment API with resource-aware node selection (#12)
- [x] Orchestrator: server lifecycle event handling (#13)

### `feature/node-agent` — merged in #24

- [x] Node Agent: Docker container lifecycle via Docker API (#9)
- [x] Node Agent: heartbeat and resource reporting (#10)

### `feature/ci` — merged in #23

- [x] Add GitHub Actions CI workflow (build + test) (#6)
- [x] Add ESLint configuration for all workspaces (#7)
- [x] Scaffold docs/ (architecture, security, deployment, api) (#8)

### `feature/foundation` — merged in #22

- [x] Add CLAUDE.md workflow rules and TODO.md task tracking (#5)
- [x] Scaffold TypeScript monorepo tooling (#1)
- [x] Build shared messaging package wire-compatible with FinVault (#2)
- [x] Build Control Room heartbeat monitoring service (#3)
- [x] Write repo README quickstart (#4)
