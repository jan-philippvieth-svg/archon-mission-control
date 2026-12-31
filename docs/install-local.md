# Local install

Run Mission Control directly on the machine that runs Archon. This is the simplest setup: the
host-health panel sees Archon's processes without any extra configuration.

1. Install [Bun](https://bun.sh) 1.4.2 or newer and `git` (used only by the recovery patch backup).
2. Get the code and dependencies:

   ```sh
   git clone https://github.com/jan-philippvieth-svg/archon-mission-control.git
   cd archon-mission-control
   bun install --frozen-lockfile --production
   ```
3. Configure:

   ```sh
   cp config/examples/local.json mission-control.config.json
   cp .env.example .env
   ```

   Fill in your Archon codebase ids and workflow names ([connect-archon](connect-archon.md)) and a
   read-only GitHub token ([github-auth](github-auth.md)).
4. Check: `bun run validate` reads Archon, GitHub and the host and changes nothing; it lists your
   Archon codebases as ready-made `projects` entries.
5. Start: `bun run start`, then open `http://127.0.0.1:4310`. It starts read-only
   (`access.readOnly`).

`auth.mode: "local"` has no login and therefore only listens on a loopback address; Mission
Control refuses to start otherwise. To reach it from another machine, use an SSH tunnel
(`ssh -L 4310:127.0.0.1:4310 <host>`) or switch to `token` or `proxy` mode.

State is written to `./data` (or `dataDir`). Keep it out of `/tmp`; Mission Control refuses
temporary directories.

To try it without Archon first: `bun run demo` (synthetic data only).
