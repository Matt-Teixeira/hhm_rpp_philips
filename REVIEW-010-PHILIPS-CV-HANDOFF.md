# Review handoff (pointer): migration 010, Philips CV schema — run from this repo

The commit under review is **not in this repo**. It is in the GE repo on the same machine:

- Repo: `/home/matt-teixeira/hep3/hhm_rpp_ge`, branch `dev`, commit **`dfd5dea`**
  ("Migration 010: Philips CV schema (+ runner refuses it without C1-Philips)").
- The full handoff: **`/home/matt-teixeira/hep3/hhm_rpp_ge/REVIEW-010-PHILIPS-CV-HANDOFF.md`**. Read it and
  follow it exactly, with the path rules below.

## Path rules (this replaces "in this repo" in the full handoff)

- Look at the commit with `git -C /home/matt-teixeira/hep3/hhm_rpp_ge log --oneline -3` and
  `git -C /home/matt-teixeira/hep3/hhm_rpp_ge show dfd5dea`. If `dev`'s HEAD there is not `dfd5dea`, say so
  and stop.
- Files named in the full handoff (`migrations/…`, `insight/…`) are under `/home/matt-teixeira/hep3/hhm_rpp_ge/`.
- The design (`PLAN-PHILIPS-CV-INSIGHTS.md` §8.2–§8.4, §8.6, §8.10) and the earlier design reviews
  (`REVIEW-CV12-DESIGN-CODEX.md`, `REVIEW-CV12-DESIGN-CODEX-2.md`) are in **this** repo
  (`/home/matt-teixeira/hep3/hhm_rpp_philips`).
- Rehearsal evidence: `/home/matt-teixeira/philips_cv_evidence/cv12/m010/` (`rehearse.sh`, `rehearse.log`,
  `stubs.sql`).
- **Write your findings to `/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-010-PHILIPS-CV-CODEX.md`** (this
  repo). Edit nothing else. No commit.

All other rules of the full handoff apply: read-only, no database / Redis / device connection, no `.env`,
SQL written but not run if a prod number is needed, and don't open `~/philips_cv_evidence/src/` or
`out/db_*.json` (PHI).
