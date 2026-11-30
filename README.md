<div align="center">

# Code-Harness

**A sandbox and a browser in the same place, so your agent can test your web app directly.**
The agent writes and runs code in the sandbox, launches the app, and opens it in a real browser running right next to it.

[![release images](https://github.com/yeaung276/agent-harness/actions/workflows/release-images.yml/badge.svg)](https://github.com/yeaung276/agent-harness/actions/workflows/release-images.yml)
[![npm](https://img.shields.io/npm/v/@code-harness/sdk?label=%40code-harness%2Fsdk)](https://www.npmjs.com/package/@code-harness/sdk)
[![docs](https://img.shields.io/badge/docs-github%20pages-blue)](https://yeaung276.github.io/agent-harness/)
[![license](https://img.shields.io/badge/license-Apache--2.0-green)](LICENSE)

[Documentation](https://yeaung276.github.io/agent-harness/) ·
[API](https://yeaung276.github.io/agent-harness/api.html) ·
[SDK](https://yeaung276.github.io/agent-harness/sdk.html) ·
[Integrations](https://yeaung276.github.io/agent-harness/integrations.html)

</div>

---

## What it does

Code-Harness is a self-hosted server that hands out **workspaces**. A workspace is a directory of files with its own sandbox and browser:

- **Sandbox**: runs shell commands and one long-running app per workspace, confined with [bubblewrap](https://github.com/containers/bubblewrap) in its own namespaces and cgroup, with CPU, memory and process limits.
- **App preview**: each launched app gets a public URL through the built-in proxy, by subdomain or signed cookie, over HTTP and WebSocket. An idle app stops and starts again on the next request.
- **Browser**: a Chromium page next to the sandbox that opens the app on localhost and returns pages as text with numbered refs to click and type into, plus screenshots and optional video recording. Free browsers on the public internet are available too.
- **Network rules**: an allow and deny list per workspace, by host name or IPv4 range, enforced with DNS and nftables.
- **Files**: read, write, edit, glob, grep, and zip upload under `/workspace`.
- **Activity log**: every sandbox and browser call is recorded per workspace and shown in the web app.
- **Multi-worker**: one stateless server and any number of worker pods. Each workspace is placed on the worker with the most free memory, and server-to-worker calls use mTLS.

Agents use it through the REST API at `/api/v1`, or through the TypeScript SDK [`@code-harness/sdk`](sdk/js). The SDK's sandbox works as a [deepagents](https://github.com/langchain-ai/deepagentsjs) backend and comes with LangChain middleware. People use the web app to manage workspaces, browsers, machines and API tokens.

## Architecture

```
     Agents (SDK · LangChain · REST)              Users' browsers
              │ /api/v1 · Bearer token                 │ app URL
              ▼                                        ▼
┌─ server pod · APP_MODE=server ───────────────────────────────────┐
│     API + web app :PORT                  proxy :PROXY_PORT       │
│              └────── placement controller ──────┘                │
└──────┬─────────────────────────┬──────────────────────┬──────────┘
       │                         │                      │ mTLS
       ▼                         ▼                      ▼
┌─ Postgres ─────────┐  ┌─ Redis ───────────┐  ┌─ worker pod · APP_MODE=worker ─┐
│ users · tokens     │  │ placement keys    │◄─┤ sandbox (bwrap) ── app :port   │
│ workspaces         │  │ worker stats      │  │ Chromium ──► localhost:port    │
│ activities         │  └───────────────────┘  └────────────────────────────────┘
└────────────────────┘                            worker-1, worker-2, …
```

A workspace's sandbox and browser sessions always run on the same worker, so the browser reaches the app on localhost and the app's port never leaves the pod. See [Architecture](https://yeaung276.github.io/agent-harness/) for placement, networking and security.

## Getting started

Requirements: [Bun](https://bun.sh) 1.4.3, Docker and openssl.

```sh
git clone https://github.com/yeaung276/agent-harness.git
cd agent-harness
bun install

cp harness/.env.example harness/.env
# set DATA_ENCRYPTION_KEY in harness/.env to the output of: openssl rand -hex 32
bun run ca:create          # adds WORKER_JOIN_SECRET, WORKER_CA_KEY and WORKER_CA_CERT to harness/.env

docker run -d --name harness-postgres -p 5432:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=app postgres:17-alpine
docker run -d --name harness-redis -p 6379:6379 redis:8-alpine

bun run migrate:harness
DATABASE_URL=postgres://postgres:postgres@localhost:5432/app bun run user:create you@example.com
bun run dev:harness        # the server, on http://localhost:3000
```

Log in at http://localhost:3000 with the email and password you just created.

### A worker

A worker is the same app with `APP_MODE=worker`. It runs the sandboxes and browser sessions. Start it in another terminal, on another port:

```sh
bunx playwright-core install chromium
cd harness
APP_MODE=worker WORKER_NAME=worker-0 SERVER_URL=http://localhost:3000 PORT=3001 bun src/index.ts
```

With `NODE_ENV=development` the worker skips registration and serves plain HTTP. It appears on the **Machines** page once it reports its stats.

> [!WARNING]
> With the default `SANDBOX_MODE=none`, workspace code runs unconfined on your machine. `SANDBOX_MODE=bwrap` confines it, and needs Linux with bubblewrap and a delegated cgroup v2 tree. The worker image sets `SANDBOX_MODE=bwrap`.

### First call

Create a token on the **API tokens** page, then:

```sh
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/me
```

## Using the SDK

```sh
npm install @code-harness/sdk
```

```ts
import { Client } from "@code-harness/sdk"

const client = new Client({ baseUrl: "http://localhost:3000", token: process.env.CODE_HARNESS_TOKEN })

const sandbox = await client.createSandbox({ name: "hello" })
await sandbox.write("/workspace/index.js", `require("http").createServer((_, res) => res.end("hi")).listen(process.env.PORT)`)
const { url } = await sandbox.launch({ command: "node index.js", port: 3000 })

const page = await sandbox.browser.navigate("/")
console.log(url, page.text) // "hi"

await sandbox.close()
```

With deepagents and LangChain:

```ts
import { createDeepAgent } from "deepagents"
import { Client, createCodeHarnessMiddleware } from "@code-harness/sdk"

const sandbox = await new Client().createSandbox({ name: "todo-app" })
const agent = createDeepAgent({
  model: "anthropic:claude-sonnet-5-5",
  backend: sandbox,
  middleware: [createCodeHarnessMiddleware({ sandbox })],
})
await agent.invoke({ messages: [{ role: "user", content: "Build a todo app with Express and check it works in the browser" }] })
```

See the [SDK reference](https://yeaung276.github.io/agent-harness/sdk.html) and [Integrations](https://yeaung276.github.io/agent-harness/integrations.html).

## Configuration

The app reads its settings from the environment, or from `harness/.env` in development. The main ones:

| Variable | Default | Description |
|---|---|---|
| `APP_MODE` | `server` | `server` runs the API, web app and proxy; `worker` runs sandboxes and browsers. |
| `PORT` | `3000` | API and web app port. |
| `PROXY_PORT` | `3001` | Port that serves workspace apps. |
| `PROXY_URL` | `http://localhost:3001` | Public URL that workspace apps are served under. |
| `PROXY_MODE` | `subdomain` | How a request names its workspace: `subdomain` or `cookie`. |
| `DATABASE_URL` | | Postgres connection string. Required. |
| `REDIS_URL` | | Redis connection string. Required. |
| `DATA_ENCRYPTION_KEY` | | 64 hex characters, encrypts workspace env values. Required. |
| `WORKSPACES_DIR` | `/workspaces` | Where workspace files are stored. |
| `SANDBOX_MODE` | `none` | `bwrap` confines workspace code; `none` doesn't. |
| `SANDBOX_MEMORY_MAX_MB` / `SANDBOX_CPU_MAX` / `SANDBOX_PIDS_MAX` | `1024` / `2` / `512` | Limits for each sandbox. |
| `SANDBOX_IDLE_MS` | `900000` | An app with no traffic for this long is stopped. |
| `BROWSER_IDLE_MS` | `300000` | A browser session with no calls for this long is closed. |
| `WORKER_JOIN_SECRET` | | Shared by the server and workers to seal registration. |
| `WORKER_CA_KEY` / `WORKER_CA_CERT` | | Server only. Signs worker and server certificates for mTLS. |
| `WORKER_NAME` / `SERVER_URL` | | Worker only. Its name and the server to register with. |

Every setting is defined in [harness/src/config.ts](harness/src/config.ts).

## Deployment

Each release builds two images:

- `ghcr.io/yeaung276/agent-harness-server`
- `ghcr.io/yeaung276/agent-harness-default-worker`

The tags are `latest`, `sha-<commit>` and `v<version>`. [deploy/k8s](deploy/k8s) has a Kustomize base and an example overlay: the server runs as a Deployment, the workers as a StatefulSet, and workspace files live on a shared volume. Copy `deploy/k8s/example`, fill in `secret.env` and the worker CA, set the image tags, then:

```sh
kubectl apply -k deploy/k8s/example
```

The server applies database migrations when it starts. Create users with `bun run user:create` against the same database.

## Documentation

The full documentation is at **https://yeaung276.github.io/agent-harness/**.

| Page | Covers |
|---|---|
| [Architecture](https://yeaung276.github.io/agent-harness/) | Server and workers, proxy, placement, sandboxes, networks, browsers, security |
| [API](https://yeaung276.github.io/agent-harness/api.html) | REST endpoints, authentication, request and response schemas |
| [SDK](https://yeaung276.github.io/agent-harness/sdk.html) | `@code-harness/sdk`: Client, Sandbox, Browser |
| [Integrations](https://yeaung276.github.io/agent-harness/integrations.html) | deepagents backend and LangChain middleware |
| [Commands](https://yeaung276.github.io/agent-harness/commands.html) | `user:create`, `migrate:harness`, `ca:create`, development commands |
| [Schema](https://yeaung276.github.io/agent-harness/schema.html) | Postgres tables |
| [Cache keys](https://yeaung276.github.io/agent-harness/cache-keys.html) | Redis keys |

The docs are static HTML in [docs/](docs). `bun run docs` serves them on http://127.0.0.1:8000, and the server serves them at `/docs`.

## Development

```
harness/      the server and worker app (Bun, Fastify, Drizzle, Playwright)
sdk/js/       @code-harness/sdk
docs/         the documentation site
deploy/k8s/   Kustomize base and example overlay
scripts/      user:create, ca:create, docs
```

```sh
bun run --filter harness test   # unit tests; the bwrap ones are skipped
bun run test:harness            # every test, inside a privileged Linux container
bun run format                  # prettier on every .ts file
```

`bun install` sets up a pre-commit hook that formats the staged `.ts` files and runs the unit tests.

## Contributing

Issues and pull requests are welcome. Before opening a pull request:

1. Run `bun run test:harness` and make sure it passes.
2. Update the page in [docs/](docs) that describes the behaviour you changed.
3. Write commit messages as `type: what changed`, with a type such as `feat`, `fix`, `docs` or `ci`.

Releases are made from `main`. A new `version` in `harness/package.json` publishes the images and a GitHub release, and a new `version` in `sdk/js/package.json` publishes the SDK to npm.

## Security

Please don't report vulnerabilities in public issues. Use [Report a vulnerability](https://github.com/yeaung276/agent-harness/security/advisories/new) in the repository's Security tab instead.

## License

[Apache License 2.0](LICENSE)
