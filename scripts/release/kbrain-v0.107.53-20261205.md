# K-brain v0.107.53 integration — 2026-12-05

Upgrade the desktop backend from `v0.107.51` (`8c75c88b83c40c738dc96fb128b7af3f96963bec`) to the latest published stable release checked on 2026-12-05, `v0.107.53` (`a7073afadd78e9d03dcf39d1441e0eeaf0656777`). Both upstream Windows asset digests are pinned in `kbrain.lock.json`; production binaries are built from the pinned source with the product patch stack.

Upstream v0.107.52 adds child sessions, parent/child conversation reads, delegated reports, and role assignments. v0.107.53 corrects child permission inheritance and shared session approvals. This integration updates the backend; it does not add desktop controls for every new upstream capability.

## Patch compatibility

All 20 product patches are retained. Four require updated contexts or conflict resolution; the other 16 remain byte-for-byte unchanged:

- `openagent-roles.patch`: preserve upstream family conversation access, StartSession registration and read-only-role filtering while keeping openAgent's local-tool restrictions and disabled SSH manager.
- `openagent-live-permissions.patch`: preserve waiter context and the upstream options/detail payload together with the existing explicit eligibility for live always-mode changes.
- `openagent-session-lifetime.patch`: retain openAgent's stop/background cancellation and wake hold; also retain clearing named roles and holding child-report runs.
- `openagent-joined-turn-recovery.patch`: retain atomic terminal/run-release publication while preserving upstream delegated completion, parent reports and session-summary notifications. Summary notifications run after releasing the runtime lock.

Nine upstream permission/child-session tests are added to every tested source build. The regression check failed before the release filter was expanded and passed afterward. Installation acceptance now checks the running upgraded/reinstalled backend's version and source revision against the release lock.

## Local validation

- Release tooling: 84 tests passed. Backend version-injection adversarial regression passed.
- Desktop/backend integration and UI contract regressions: 137 tests passed, including real new-backend session mutation/deletion/reconnect.
- Changed upstream backend tests: 156 top-level cases, 241 parent/subtest passes, zero failures.
- Existing openAgent backend regression: 397 parent/subtest passes, one explicitly gated desktop-image-renderer skip, zero failures.
- Session suite: 228 passes. Resource suite: 36 passes, one platform-specific skip. Protocol suite: 48 passes.
- Permission suite: initial run selected WSL bash and failed two environment-propagation cases (72 passes, two failures, three platform skips). With native Windows Git Bash, the unchanged complete permission suite passed 74 cases with three platform skips. Both initial and control evidence are retained.
- Fresh checkout of the locked source, sequential application of all 20 checked patches, expanded release tests, and both Windows sidecar builds passed.
- Real new-backend smoke passed: v0.107.53/revision identity, health/protocol, provider controls and routing, Codex compatibility, and clean parent-disconnect shutdown.

Raw local evidence is under `tmp/backend-update-20261205` relative to the parent workspace. Publication and actual installed upgrade results are recorded separately with the application release.

## Scope limits

This is targeted integration validation, not a newly passing complete Go or Rust test run. Historical unrelated Go fixture/contract failures, CSS size and five source-file budget overruns are not closed by this upgrade. Installation acceptance preserves a real setting, WebView localStorage and a sentinel file; it does not exercise real conversation-database migration or the in-app updater download/restart UI.
