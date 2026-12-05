# Repository Guidelines

- Start with `HANDOFF.md` if it exists (local only, not in git). It holds the goal, the reference implementation and the acceptance checks.
- Everything committed is in English and contains no personal paths, hostnames or e-mail addresses.
- Stack: TypeScript, `@modelcontextprotocol/server` v2 with Express, MCP Apps views in React bundled by Vite into one HTML resource, Vitest, Playwright for E2E.
- Commit after each verified stage; do not push.
- Tests that need a live Nextcloud run only with `RUN_INTEGRATION=1`, `RUN_E2E=1` or `RUN_OAUTH=1`, against a throwaway instance.
