# Philips CV viewer review · CV-6b

Reviewed `reports` on `DEV`, commit `50be72f` against `1e27f6d`. **No P1. Two P2 findings warrant fixes before closing CV-6b.** The examples below use synthetic inputs or mutations of the masked fixture. Paths start at `reports/sme_reports/` unless otherwise indicated.

## P2

### 1. Valid Windows event sources can block the entire report

`philips_cv/privacy.js:46–61`, `philips_cv/cli.js:42`, `philips_cv/tools/build_fixture.js:71`

Give S1 seven covered days with no residual errors, then 110 errors from `os:.NET Runtime` on day eight. Repeat with `os:MSSQL$SQLEXPRESS`. I ran both through the Philips classifier and findings fold. Each produced a valid storm with the code in `first.top_codes` and `last.top_codes`. The daily rows pass the guard. The finding fails because the regex requires an initial letter and excludes `$`. One such finding anywhere in the fleet blocks both the HTML and the fixture, even after it resolves.

The same regex accepts `os:Example Free Text`, which the writer would map to `os:other`. The writer has an exact list in `hhm_rpp_philips/insight/philips_cv/labels_reviewed.js:375–422`. The viewer also flags the reviewed dotted Philips service at line 393 as a host, an existing issue for daily rows.

**Fix** the mismatch with a checked-in copy of the reviewed OS vocabulary plus `os:other`, tested against the writer's list. Limit any host exception to the exact reviewed service token. Keep the general address checks and reject unknown sources. Test both valid storm inputs and the unreviewed phrase.

### 2. Findings can change the ranking beyond the displayed cutoff

`philips_cv/model.js:115–117,131–140,372–393`, `philips_cv/render.js:205`, `philips_cv/verify.js:236–241,358–365`

Take a December 7 snapshot. S1's device clock has reached December 8. It logged one residual error per day December 1–7 and 110 on December 8. The Philips fold evaluates through the last covered device day. I reproduced an open December 8 storm, attention count 1, **zero bands**, and a heading saying evaluation ended December 7. The new finding can move S1 above another reporting system and participate in site marks. Daily rows and coverage stop at the snapshot day, while cards, counts and marks use every stored row. Verification repeats that split.

Even without clock skew, coverage can advance past the last counted row. With counts through December 6 and covered days through December 8, I reproduced an open card with `data_through = 2026-12-08` under “evaluated … through Dec 6.” The writer uses spans, including quiet days, in `hhm_rpp_philips/insight/philips_cv/findings/load.js:5–15`.

**Fix** the evaluation heading to distinguish chart dates from the actual findings coverage. Apply one cutoff policy to counts, marks, cards and bands. For the existing snapshot cutoff, flag systems whose stored state extends beyond it and withhold their affected ranking until the state is representable, or supply a replay at that cutoff. Filtering only future openings would still allow later resolutions and severity increases. Add independent checks for these boundary cases.

## P3

### 3. A system can have bands that the page never draws

`philips_cv/model.js:78,305,392`, `philips_cv/philips_cv.client.js:213–223`

Give S1 daily runs and two tube identities, first seen December 1 and 4, with no error or warning capability. The fold opens `pcv_tube_changed`. I got one card and one band in the model, but only coverage, use and inventory in `v.panels`. The only call to `bandsChart` is in the omitted errors panel. The period count disappears too. Verification compares the band array and passes.

**Fix** by drawing the count and bands in a findings panel when the errors panel is absent. Test a system with just this event in Chromium, including a period outside the event.

### 4. Both “Open findings” tiles can read zero alongside an open card

`philips_cv/render.js:87,182,190`

With one open info-level `pcv_tube_changed` and no other findings, the fleet cell says “1 info” and both tiles say “Open findings 0” with “1 info” below. The model correctly gives `total = 1`, `attention = 0` and `max_severity = null`. The tiles use the attention count under a total-count label.

**Fix** by displaying `open.total` per system and summing it across the fleet. Keep attention for sorting and warning colors. Alternatively, label the tiles “Needs attention” and show info separately. Assert the rendered values for the info-only input.

### 5. Generator changes appear as tube changes on the timeline

`philips_cv/philips_cv.client.js:30,95`, `philips_cv/render.js:191`, `philips_cv/model.js:247–252`

Give S1 a tube serial on December 1 and its first generator serial on December 4. The event rule uses the first serial report across both fields (`hhm_rpp_philips/insight/philips_cv/findings/rules.js:179–185`). It produces `field = "generator_serial"`. The band says “tube changed” and the part tile says “no tube or generator change seen” because inventory uses each field's own first day.

**Fix** the band label to “tube or generator changed” or carry the event field to name the part. Explain the narrower inventory comparison in the tile, or align it with the event rule. Test staggered first reports and a second generator.

### 6. Card verification misses the loss of nullable fields

`philips_cv/verify.js:352–357`, `insights/verify_core.js:16–17`, `insights/page.js:93–96`

Delete `baseline` from a model card whose stored baseline is null. I reproduced zero field differences with the shared checker and “Baseline undefined” in the rendered HTML. The per-field loop passes `undefined` and `null` to a comparison that canonicalizes both to null. This also affects the event's nullable observed and trip counts.

**Fix** by comparing the sorted own keys as well as the field values, or comparing each whole card. Add a probe deleting a null baseline.

### 7. The card-order probe passes without its intended check

`philips_cv/verify.js:353–356,419,447–455`

Reverse two cards with distinct keys and remove the dedicated order assertion. Field comparisons still pair cards by position, so the probe counts as caught. Replaying the positional comparisons alone on one reversed fixture system produced 64 differences. The probe runner accepts any difference.

**Fix** by comparing fields by `(finding_key, opened_at)` and keeping the ordered identity list as the order check. Require the probe to hit the named order difference. The same principle applies to the reporting-order fallback at line 416, which changes severity when only one system reports.

### 8. A missing evidence code can pass verification

`philips_cv/verify.js:381–386`, `philips_cv/render.js:161–163`

Use `last.top_codes = [{code: "730999900", n: 110}]` and omit that code from both the codes table and the model index. The card displays “—”. The first loop visits only existing model entries, and `cmap.has(x)` excludes the missing code from the second check. The current deletion probe leaves the table entry present.

**Fix** by reporting each evidence code absent from the source catalog separately from codes missing in the model. Test both omissions.

## Checks completed

- The GE CT and GE CV fixture HTML hashes matched both entries in `ge_hash_before.txt`. Only Philips opts into `device_days`. I found no other changed GE rendering path or remaining inline-view switch. The five 011 view queries retain their previous production behavior.
- All 42 unit tests passed on Node 16.20.2. The 11 Philips tests also passed in New York, Kolkata and Auckland. All 20 fixture windows matched the stored start day and exclusive end minus one day. SQL converts to UTC before date arithmetic. The cards format device-day strings, and the client payload omits the card instants.
- All three Chromium checks passed with the database helper stubbed in memory to prevent dotenv loading and connections. Card labels and descriptions, embedded JSON and tooltip labels are escaped. The tainted-page test does not hover the tainted band, so that tooltip conclusion is from code inspection.
- Site matching filters the source, excludes self and unknown sites, and uses site, key and opening day. I checked a foreign-source peer and an off-page peer. The latter rendered as plain text. Renumbering every non-null fixture site while preserving equality left HTML byte-identical. The fixture uses site ordinals and masked identities.
- The current writer closes device-derived strings before storing evidence. Labels and descriptions come from the reviewed catalog. I found no current device free-text path. The viewer guard alone accepts more strings than the writer, as in finding 1.
- The verifier reads the base tables independently, derives window days in JavaScript and uses a site self-join. It compares the open-count object and complete band arrays. I reviewed the SQL and probes statically. No database connection, production commands or dotenv reads were used.
