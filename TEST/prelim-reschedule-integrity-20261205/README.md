# Preliminary reschedule follow-up: local evidence (2026-12-05)

Scope: existing `codex/prelim-reschedule-integrity-20261205` worktree only. The isolated Supabase project was `prelim-reschedule-integrity-20261205` (127.0.0.1:59321/59322); Next was 127.0.0.1:59400. No production writes, push, merge or deployment.

## Changes verified

- `20261205111931` SQL: protected rows in affected old/new groups remain unchanged for automatic runs. An admin measurement edit may change only a row whose target/date and before/after assignee and public code exactly match the acknowledged impact. Existing source-version, impact-set, history, permissions, lock and audit checks still run. The live local function contains `protected_violation` and matches this migration's guard logic.
- The assignment upsert now skips a row when assignee, survey code and public code are identical. This prevents a multi-day admin edit from changing `updated_at` on an untouched protected date.
- Reverse planner API: expected protected/stale/fixed/source/preview/permission failures have Korean messages, structured codes and conflict/permission HTTP status. Database `DETAIL` is parsed only for the matching protected code, and code/date/user IDs are validated before display. Unknown failures return a generic Korean 500. The old broad `schemaMissing()` text matcher was narrowed after a public-code constraint fault was incorrectly reported as a missing migration.
- Person assignments: indexed SQL candidate RPC includes recommended date, stored assignment date, target actual single date and `daily_staff` dates, with UUID cursor paging. UI rows include an explicit unassigned pending actual date, preserving old assignment as historical. Filters do not attribute an unassigned row to a person.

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
- Unknown fault injection: a temporary local trigger attempted an invalid public code. API returned safe Korean 500 `REVERSE_PLANNER_FAILED`, with no SQL detail in response; DB unchanged; trigger dropped.
- No authentication: 401; authenticated admin without edit-proof cookie: 403; tampered Preview token: 409 `SOURCE_CHANGED`; stale source fingerprint: 409 `SOURCE_CHANGED`.
- Person API, `SYN485`: old-only date 2026-12-10 showed `historical`, new-only 2026-12-14 showed `pending`/`미배정`, preliminary date 2026-11-23 remained a preliminary row, employee 9102 filter excluded unassigned pending. Actual two-day `daily_staff` new-only 2026-12-14 returned pending and preliminary-role filter returned zero. Local SQL transaction tested new-only single, new-only multi, old-only (each one candidate, rolled back); cursor limit 1 returned two distinct pages. Browser showed `미배정` and `현행 일정 · 배정 미확정` for the new date. Temporary source changes were restored to `SYN485` 2026-12-10, `daily_staff=NULL`, 9102/B.
- Final candidate SQL also treats JSON `null` daily staff as the single-date fallback, matching the current measurement projection. Isolated transaction returned one `SYN485` candidate and rolled back.
- H0454 current-date behavior and other field/phone/multiday cases passed their existing focused unit tests and broader run except the seven failures above. Prior-turn local H0485/H0471 normal move, stale removal, multi-day save and source/token tests remain in the handoff's prior evidence; this turn rechecked affected APIs and DB rows, but did not repeat every prior scenario.

## Remaining evidence limits

- A *natural* new-group protected peer renumber was not driven through the SQL RPC; the controlled fault proves rollback and UI mapping but not that exact opposite scheduling arrangement.
- The other four production stale rows were not queried; their types and impact remain unverified. Production was not altered.
- 500+ candidate pagination was not exercised with 500+ synthetic records; cursor ordering and two distinct pages were verified with `p_limit=1`.

The isolated local DB function was applied with `psql` for verification; this does not mark a migration as deployed. `npx supabase stop --workdir .supabase-local` stopped only the named local project with backup retained. Migrations must still be applied normally in any future environment.
