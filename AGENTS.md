# Rules for work in this repository

## Benchmarks run on GitHub only

Never run a benchmark on the owner's computer, however small: no speed, performance, load or retrieval-quality measurement, and no comparison of models. It can overload the machine and reboot it.

When such a measurement is needed, run it on GitHub Actions:

- Speed: `gh workflow run speed.yml --ref <branch>`. It runs `packages/core/bench/speed.ts`; the figures are in the run summary and its artifacts.
- Anything else: add a workflow started by hand (`workflow_dispatch`) and run it there.

Use invented data only. The repository and its runs are public.

Ordinary tests, typecheck, lint and builds are not benchmarks and may run locally.
