# Contributing

## Report a bypass

The most useful thing you can send is a page that gets attacker text past Blinders. Open a
[bypass report](https://github.com/hareld10/blinders/issues/new?template=bypass.yml) with a minimal HTML page and
the snapshot or answer that shows the leak. Check the known gaps in [`docs/SECURITY.md`](docs/SECURITY.md)
first: relay from unmarked text and flips inside an attacker's own region are already measured.

## Set up

Node 20.10 or later and pnpm 10.

```sh
pnpm install
./scripts/fetch-model.sh   # Kev-0.6B q4 into .models/ (~375 MB); tests that need it skip without it
pnpm build
pnpm typecheck
pnpm test
```

The MCP tests drive headless Chromium: run `pnpm --filter @blinders/mcp exec playwright install chromium` once.
The extension's end-to-end test needs the model: `pnpm --filter @blinders/extension test:e2e`.

## Where things go

- **A real site masks wrong.** Site rules live in `packages/core/src/mask/sites.ts`; generic region rules in
  `packages/core/src/mask/rules.ts`. Add a fixture under `packages/core/test/fixtures/` and a test.
- **A new attack family or placement.** The corpus generator is `bench/src/corpus/`. Regenerate with
  `pnpm --filter @blinders/bench corpus` and keep `bench/test/corpus.test.ts` passing.
- **The contract between packages** is `packages/core/src/types.ts`, specified in
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Change the spec with the code.

## Pull requests

Keep them small and include a test. Any change to masking or to what an answer may contain needs a test that
would fail if attacker text reached the agent. Run `pnpm typecheck && pnpm test` before you push.

By contributing you agree that your contribution is licensed under Apache-2.0.
