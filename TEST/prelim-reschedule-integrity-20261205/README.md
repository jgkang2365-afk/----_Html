# Preliminary reschedule follow-up: local evidence (2026-12-05)

Scope: existing `codex/prelim-reschedule-integrity-20261205` worktree only. The isolated Supabase project was `prelim-reschedule-integrity-20261205` (127.0.0.1:59321/59322); Next was 127.0.0.1:59400. No production writes, push, merge or deployment.

## Changes verified

- `20261205111931` SQL: protected rows in affected old/new groups remain unchanged for automatic runs. An admin measurement edit may change only a row whose target/date and before/after assignee and public code exactly match the acknowledged impact. Existing source-version, impact-set, history, permissions, lock and audit checks still run. The live local function contains `protected_violation` and matches this migration's guard logic.
- The assignment upsert now skips a row when assignee, survey code and public code are identical. This prevents a multi-day admin edit from changing `updated_at` on an untouched protected date.
- Reverse planner API: expected protected/stale/fixed/source/preview/permission failures have Korean messages, structured codes and conflict/permission HTTP status. Database `DETAIL` is parsed only for the matching protected code, and code/date/user IDs are validated before display. Unknown failures return a generic Korean 500. The old broad `schemaMissing()` text matcher was narrowed after a public-code constraint fault was incorrectly reported as a missing migration.
- Person assignments: indexed SQL candidate RPC includes recommended date, stored assignment date, target actual single date and `daily_staff` dates, with UUID cursor paging. UI rows include an explicit unassigned pending actual date, preserving old assignment as historical. Filters do not attribute an unassigned row to a person.
- A 501-plan authenticated API test found that 500 UUIDs in one PostgREST `IN` request exceed the local gateway URL limit (`URI too long`). Plan batches are now 100; the 501-row response completed with 501 unique pending rows in 429 ms. All 501 synthetic plans and targets were deleted afterward; a repeated API query returned zero rows.

## Commands and results

- `Get-Content -Raw -Encoding UTF8 supabase/migrations/20261205111931_protect_unchanged_public_sample_groups.sql | docker exec -i supabase_db_prelim-reschedule-integrity-20261205 psql -v ON_ERROR_STOP=1 -U postgres -d postgres`: applied. Same for `20261205120100_person_assignment_actual_date_candidates.sql`: four indexes and RPC created.
- `npx tsx --test tests/preliminary-survey-usability.test.ts tests/preliminary-survey-reverse-planner.test.ts`: 92/92 pass after the final view/SQL adjustment; see `final-focused-tests.log`.
- `npx tsx --test tests/preliminary-survey-reverse-planner.test.ts`: 79/79 pass on isolated repeat after a parallel-suite timing failure.
- `npx tsx --test <all tests/preliminary-survey*.test.ts>`: current 617, pass 610, fail 7; see `current-preliminary-tests.log`. Exact clean `cd2c03ae7d37bf38f98fc1f7f9ab094cace9b4e9` archive under the same worktree and tool conditions: 612, pass 606, fail 6; see `baseline-preliminary-tests.log`. The common six are static expectation mismatches (multiday list text, policy UI x3, role-separation journal source, disabled legacy automation API). Current-only 13-target batch failure was timing sensitive under parallel load and passed in the focused 79-test rerun; do not count the parallel run as a clean pass.
- `VERCEL=1 npm run build`: pass; see `final-build.log`. `npx tsc --noEmit` after build: pass. `git diff --check`: pass. An earlier typecheck run in parallel with build failed because `.next/types` was being regenerated; the standalone run passed.

## Isolated authenticated API and browser observations

- Admin login and reverse planner GET/Preview: 200; `SYN471` true-confirmed, admin edit proof present. `validate_admin_edit` for 9102/B to 9101/A: 200, two acknowledged policy exceptions and one impact. `save_admin_edit`: 200, appliedCount 1; SQL before 9102/B, after 9101/A. The same API restored 9102/B with 200. No outside DB affected.
- Multi-day admin test: temporarily added 2026-12-14 to `SYN471` and a persisted B/9102 assignment using an isolated repair session. Admin changed only 2026-12-01 to A/9101 through authenticated validate/save (both 200; one public impact). The unchanged 2026-12-14 assignment kept its exact `updated_at`. Admin API restored the first day, then the temporary second assignment and daily-staff source were removed. Final fixture is single-day 2026-12-01, B/9102.
- Protected conflict fault injection: a temporary local trigger changed the protected assignment to a *valid* but unacknowledged code during the same RPC. Save returned 409 `PROTECTED_PUBLIC_SAMPLE_IMPACT` with `SYN471 · 2026-12-01`, code and assignee before/after. The whole row including `updated_at` remained byte-identical. Browser admin panel displayed the same Korean error in its red alert after clicking Save. Trigger was dropped; zero fault triggers remain and fixture is 9102/B. This verifies the guard and UI rollback path, but it is a controlled fault, not a naturally generated new-group renumber.
- Natural new-group case: a synthetic peer `SYN999` was fixed on 2026-12-10 with 9102/B and sorted after `SYN485`; the moving target had an old 2026-12-01 assignment and a confirmed new-day assignee 9102. Normal Preview returned `AUTO_ASSIGNED`/`REPLACE` for the mover (B) and `KEEP_EXISTING` for the peer (preview code BB). Actual Apply/RPC returned 409 `PROTECTED_PUBLIC_SAMPLE_IMPACT`, appliedCount 0, identifying `SYN999 · 2026-12-10` and B→BB. Both persisted assignment rows including `updated_at` and the planner-audit count were identical before and after. The peer, fixed rows, target and plan business values were restored to their prior synthetic values. The first fixture attempt chose another assignee (9101), so it correctly had no protected-group impact; the corrected fixed-assignee case is the protective proof.
- Unknown fault injection: a temporary local trigger attempted an invalid public code. API returned safe Korean 500 `REVERSE_PLANNER_FAILED`, with no SQL detail in response; DB unchanged; trigger dropped.
- No authentication: 401; authenticated admin without edit-proof cookie: 403; tampered Preview token: 409 `SOURCE_CHANGED`; stale source fingerprint: 409 `SOURCE_CHANGED`.
- Person API, `SYN485`: old-only date 2026-12-10 showed `historical`, new-only 2026-12-14 showed `pending`/`미배정`, preliminary date 2026-11-23 remained a preliminary row, employee 9102 filter excluded unassigned pending. Actual two-day `daily_staff` new-only 2026-12-14 returned pending and preliminary-role filter returned zero. Local SQL transaction tested new-only single, new-only multi, old-only (each one candidate, rolled back); cursor limit 1 returned two distinct pages. Browser showed `미배정` and `현행 일정 · 배정 미확정` for the new date. Temporary source changes were restored to `SYN485` 2026-12-10, `daily_staff=NULL`, 9102/B.
- Final candidate SQL also treats JSON `null` daily staff as the single-date fallback, matching the current measurement projection. Isolated transaction returned one `SYN485` candidate and rolled back.
- H0454 current-date behavior and other field/phone/multiday cases passed their existing focused unit tests and broader run except the seven failures above. Prior-turn local H0485/H0471 normal move, stale removal, multi-day save and source/token tests remain in the handoff's prior evidence; this turn rechecked affected APIs and DB rows, but did not repeat every prior scenario.

## Remaining evidence limits

- Production stale rows were classified with SELECT only on the exact `측정일지 관리 시스템` Supabase project, after matching the project ref in the workspace's read-only production environment file. H0179 (11-11→11-10), H0453 (10-22→10-27), H0454 (10-22→10-27) and H0463 (11-04→multiple current days) are all true-confirmed. The first three each retain one current and one stale assignment; H0463 retains five current and one stale assignment and the stale date is fixed. H0485 (12-01→12-10) is not true-confirmed and has no current assignment. No production writes occurred. These protected historical rows were classified, not deleted or reassigned.
- The 501-row test verifies the page boundary, uniqueness and API result, but does not represent production-scale performance. The new indexes have not been deployed to production.

The isolated local DB function was applied with `psql` for verification; this does not mark a migration as deployed. `npx supabase stop --workdir .supabase-local` stopped only the named local project with backup retained. Migrations must still be applied normally in any future environment.

## 2026-12-06 regression contract closeout

Compared with approved HEAD `ad5623fe37ddc0b457e631bc5cea8595595d8afb`. Application code, migrations, and the timed reverse-planner test are unchanged. The Docker, browser, and production SELECT evidence above was reused.

| Prior failure | Current check |
| --- | --- |
| Multiday list expected the old plain-text measurer renderer | The actual React list renders one business row with date-specific public sample assignee/code, participants, and report writer. The DOM test verifies all three dates and the second-date-only filter, including an unassigned day. |
| Policy UI: menu order, OFF/ON panel, and year selector | The three retired UI checks are consolidated into one test for the standalone admin quota menu/page and absence of retired controls. The existing quota load/save test remains. The policy route test now exercises 401/403, invalid or missing activation fields returning 400 before DB access, a valid leap date, and switching OFF. |
| Workbench expected a direct journal-table reference | Workbench uses the shared journal key loader for confirmed status and excludes matching rows from automatic selection. The loader fixture crosses 1,000 rows and verifies code/year/period matching, no sequence-number dependency, and negative cases. |
| Legacy group endpoints incorrectly expected the active PAUSE branch | Direct handler tests cover login and role checks, group GET/POST returning 410 under either policy setting with zero DB calls, and recommend returning PAUSE (403) when OFF or legacy persistence disabled (410) when ON. |
| 13-target batch hit its 2,000 ms wall-clock deadline under parallel-suite load | Node runs one test file at a time to remove competition from other suite files. The unchanged case passed at 533.8805 ms in the full run with 12 assignments and only the final target requiring review. The 9-target timed case also passed at 406.8245 ms. The MASTER's earlier five paired runs passed 5/5 on both revisions (median 713.60 vs 732.51 ms). |

PowerShell, Node v22.18.0, from the approved worktree:

```powershell
& .\node_modules\.bin\tsx.cmd --test --test-concurrency=1 tests/preliminary-survey-list-multiday.test.ts tests/preliminary-survey-policy-ui.test.ts tests/preliminary-survey-role-separation.test.ts tests/preliminary-survey-postsep-current-measurement.test.ts tests/preliminary-survey-target-save-decoupling.test.ts tests/preliminary-survey-v2-automation-pause.test.ts
$prelimTests = @(rg --files tests -g 'preliminary-survey*.test.ts' | Sort-Object)
& .\node_modules\.bin\tsx.cmd --test --test-concurrency=1 --test-reporter=spec @prelimTests
& .\node_modules\.bin\tsc.cmd --noEmit --incremental false
git diff --check
```

The first focused run was 66/67 because an added source matcher was too specific. The corrected test exercised the DOM and the final focused run was 67/67. The full run executed all 42 files and passed **615/615** (zero failures or skips, 97.05 s). The reduction from 617 is entirely the three retired policy UI checks consolidated into one. The suite's serial setting controls test contention. Production-scale performance remains outside this test.
