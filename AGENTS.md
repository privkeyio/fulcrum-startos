# AGENTS.md

This is a StartOS service-package repository — it builds a `.s9pk` for StartOS.

Develop it inside a StartOS packaging workspace created by `start-cli s9pk init-workspace`,
which provides the packaging guide and agent context one level up. If you're reading this in a
bare clone with no workspace, the full guide is at <https://docs.start9.com/packaging>.

**Start every task at the recipe index** — `../start-technologies/projects/start-sdk/docs/src/recipes.md`
(or <https://docs.start9.com/packaging/recipes.html>). It maps an intent ("prompt the user to create
admin credentials", "expose a web UI") to the constructs, the reference pages, and a named production
package to copy. Find the recipe before you read this package's neighbours: a package you reach by
grepping may be non-conformant, and the recipe outranks it.

Freshly scaffolded? Work the
[New Package Checklist](../start-technologies/projects/start-sdk/docs/src/new-package-checklist.md)
(or <https://docs.start9.com/packaging/new-package-checklist.html>) from top to bottom. It is a
guide page, not a file in this repo — read it, don't copy it in.

Keep `README.md` (technical reference for an AI support or administering agent) and
`instructions.md` (end-user docs) in sync with your changes. This file restates neither:
whoever changes the package has both, so it carries only what they don't — repo mechanics,
a change that looks right and is not, where the next thing gets added, a naming trap, a
build or test invocation particular to this repo.

**Fix a defect you spot rather than reporting it** — you have the package open and the
context to be sure. File **a GitHub issue on this repo** only when the call isn't yours to
make: you can't pin the cause down, two defensible fixes exist, or it's too large to ride on
the work in hand. An open issue is a report, not a queue — implement one when you're asked
to or when it's labelled `Approved`, then close it with `Closes #<n>`.

Don't record work in the repo instead: no `TODO.md`, no `NOTES.md`, no `PLAN.md`. What you
verified, tried, and decided belongs in the commit message and the PR body.

## This repo

- **Prefill the Configure form with only the keys its spec declares — never spread the whole config.** `fulcrum.conf`'s `banner` key is the _path_ to `banner.txt`, so a spread puts that path in the textarea and the next save writes it into the banner.
- **`main` must `const` the config _after_ writing `bitcoind` into it**, or that write registers as a change and the daemon restarts itself on every start.
- **`peering` and `announce` stay pinned false** — either would advertise this server to the public Electrum network.
- **Leave Start9's `release.yml`, `tagAndRelease.yml` and `syncNext.yml` out when merging their master.** They publish to Start9's registries on a tag or master push and keep a `next` branch in sync. This fork releases by hand to its own registry.
- **The bitcoind version range is a Knots-flavor floor, unlike Start9's per-major Core ranges.** Merging Start9's `dependencies.ts` brings back Core lines that never serve extended headers, so keep `>=#knots:...` when resolving it.
- **`npm test` runs `tests/` with Node's own runner on the TypeScript as is (Node 23.6 or later).** That is why `startos/snapshotState.ts` imports nothing from the SDK: keep the snapshot swap's file operations there, and the StartOS side in `snapshot.ts`.
