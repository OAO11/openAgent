# v0.1.26 verification closeout — 2026-12-05

Product commit: `a026a9d92db88a1a76f077c2881c52c96e483513`.
Backend: locked upstream `8c75c88b83c40c738dc96fb128b7af3f96963bec` plus all 20 release patches.

This branch adds verification tooling and records. It does not change the product version or its source on main.

## Results

- Rust: 1,100 ordinary tests passed; all six previously ignored tests were subsequently executed successfully. Combined: 1,106 passed, zero failed. Documentation test command succeeded with zero cases. The planning fixture was exercised through creation, idempotency, export/import and shutdown; both browser E2E tests ran with isolated profiles.
- Real installation acceptance: **39 checks passed** in Actions run **47464428415**, commit `53db9bb4`, artifact `installed-release-acceptance`. Verified actual published installers, signatures, startup/IPC/backend health, refusal to upgrade a running application, 0.1.25 -> 0.1.26 installation, settings/localStorage/sentinel persistence, graceful exit and backend cleanup, retained-data uninstall/reinstall, and explicit data-removing uninstall.
- Windows Go environment control: **68 passed, two explicitly gated tests skipped, zero failed** in run **47465501490**, commit `fd152ed7`, artifact `windows-go-environment`. Skips: administrator account lifecycle opt-in and WSL opt-in. This does not assert support for a local user whose runtime sandbox probe reports insufficient permissions.
- Startup CSS remains over budget: 85,657 gzip bytes vs a 74,969-byte limit. Five source files remain above their recorded maintenance budgets.

## Go failure audit

The untouched full release-source run failed: 47 packages passed, nine failed, five had no tests/skipped; test events including parent/subtests were 6,939 pass, 970 fail and 122 skip. The 970 failing events aggregate to 75 top-level failing tests. Both previously excluded large-checkpoint tests ran and passed.

All 75 failing groups were investigated:

| Cause | Groups | Evidence/control |
| --- | ---: | --- |
| Local Windows permissions or execution policy | 26 | Unchanged tests pass on the ephemeral Windows runner |
| Shell selection or timing assumptions | 6 | Three repetitions with native Git Bash pass |
| Terminal colour and checkout line endings | 29 | Tests pass with neutral colour environment and exact LF fixture bytes |
| Analyzer fixture line endings | 1 | Exact Git object bytes restore annotation replacement; three repetitions pass |
| Changed product contract, stale fixture | 5 | Compaction, failover opt-in, disabled SSH capability, cancellation/wake policy, and nonempty final reply |
| Windows attachment path JSON escaping | 1 | Correctly escaped expected JSON passes; original assertion also fails upstream |
| Upstream Windows TUI fixture assumptions | 7 | Reproduced on the unpatched locked upstream with canonical LF fixtures |

Thus 62 groups have environment/checkout controls, while 13 contract/platform fixture groups require formal test updates. **The original complete Go suite is not green.** Temporary diagnostic fixture changes were not applied to the production patch stack, and controlled passes do not replace original failures.

The seven upstream TUI groups are `TestSurfaceGoldens`, `TestPermEditScopesAndPreviewStates`, `TestDashboardGoldens`, `TestDashboardGroupByWorkspace`, `TestGoldenViews`, `TestThemeProbeImages`, and `TestThemePickerCustomGolden`. Their assumptions include HOME vs USERPROFILE, native path separators, Unix `/tmp`, and resulting layout differences. No golden files were regenerated to hide differences.

Canonical bytes matter: Windows `core.autocrlf=true` affects checkout and archive output. The diagnostic fixture extraction used `git -c core.autocrlf=false archive`; the Windows control checkout also disables conversion explicitly. Initial failed control attempts were retained in local evidence.

## Remaining work and acceptance limits

Formal fixes remain for the Go harness/fixtures, CSS size and the five oversized files. Run the complete Go suite again after those changes. Targeted control results cannot be added to initial totals to manufacture a passing full run.

The installation test specifically preserved a real setting, WebView localStorage, and a sentinel file. It did not seed a real user conversation database migration, nor drive the application's update-download/restart UI. The installer UPDATE path and signed update payload were verified.

Local handoff evidence is in `tmp/verification-20261205` relative to the parent workspace, including `verification-report.md`, `completion-summary.json`, `go-failure-classification.json`, `go-statistics.json`, raw logs, fixture diffs, browser screenshots and downloaded Actions artifacts. The v0.1.26 delivery record has a dated supplement; its historical release-time claims were preserved.
