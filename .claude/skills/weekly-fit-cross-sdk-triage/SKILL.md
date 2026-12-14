---
name: weekly-fit-cross-sdk-triage
description: Triage the FIT failures that hit more than one SDK in the week's FIT health wrap-up, and post the result to Slack.
---
Each Monday the FIT Bot posts a weekly health summary ("FIT weekly · YYYY-Www") in #sdk-team-lair (`G9682CWN7`). Triage the failures that week that affect **multiple SDKs**, and post the result in that summary's thread.

Unless told otherwise, triage the last full week (Monday to Sunday) before today. If the user gives a summary link, use that week.

The analysis doesn't need the Monday post: always do it. Only the posting waits for it (see Posting).

## Scope
- Only include issues that affect two or more SDKs. Leave out single-SDK issues for now; this may change as confidence builds.
- Only look at the week in question. Use the latest failing night per SDK; don't trawl history.
- Follow the `triage-fit-test-failures` skill for how to triage each group. In particular, look into every group in some detail.

## Finding the cross-SDK failures
1. Look for the week's FIT Bot post: `slack_read_channel` on `G9682CWN7` (recent messages; match "FIT weekly · YYYY-Www"). If it's there, read its thread. If not, carry on; note that it's missing.
2. Get the health data: `git clone -q --depth 1 -b site https://github.com/couchbaselabs/fit-health.git $CLAUDE_JOB_DIR/tmp/site` (use a scratch dir).
3. Run `python3 -I .claude/skills/weekly-fit-cross-sdk-triage/cross-sdk.py <site-dir> [YYYY-Www] --details`.
   - It lists every test that failed on 2+ SDKs that week. It works from the per-SDK reports, so it runs before the week's wrap-up is built.
   - For each SDK it gives the last failing night's GHA run URL, the S3 archive, situational score reasons, and `changeAnalysis`.
   - See `specs/health.md` ("The report", "Across SDKs") for what the fields mean.
4. Group the tests by likely shared cause, e.g. the same test class, the same preset (CNG, Capella, Capella PE), or the same start date. A start date shared across SDKs usually points to a driver commit or an environment change.
   - Check `driverChanges` on each test.
   - `git fetch` `~/dev/transactions-fit-performer` first, then look at origin/master.
   - Look at fit-cli's own git log around that date.
   - Tests whose history is `nnnn…ffff` are newly running, not regressions.

## Triaging
- Use one subagent per group, in parallel, and run them in the background. Give each:
  - the tests and SDKs involved;
  - 2–4 archive URIs from different SDKs (fetch with `bun run archive fetch <s3-uri>`);
  - the GHA run URLs;
  - the suspect commits.
- Ask each subagent for:
  - what the test checks, with `file:line`;
  - the actual failure message;
  - the bucket and its confidence;
  - what fixed any SDKs that recovered.
- Capella cluster problems need a DataDog link. When the FIT/SIT driver created the cluster, take the cloud-id from the driver log and use `src/cluster/cluster-create/capella-debug-links.ts`.
- Cross-reference Jira but never file new issues (see the user's triage memory).
  - Use targeted `summary ~` JQL across the SDK projects: JVMCBC, NCBC, GOCBC, CXXCBC, JSCBC, PYCBC, RSCBC, plus SDKQE for driver and infra.
  - Verify every key you cite with a lookup.

## The report
Use these buckets, in this order:
- ✅ Fixed / improving
- 🐞 SDK gaps
- 🎭 Performer
- 🧪 Driver
- ☁️ Infra

Rules for the content:
- Keep it concise and readable, under 5000 characters per Slack message.
- Wording: FIT is communal. Driver and infra bugs need everyone to chip in. Say once, lightly, that "driver"/"infra" is where the failure sits, not who should fix it. Don't hammer it, and don't imply non-SDK items can be ignored.
- State confidence where it's below high. Say which SDKs a cause was confirmed on, rather than generalising.
- Cite GHA run URLs, Jira keys, test names and `file:line`. Never cite local paths.
- End with a line of example runs, plus the DataDog link if there is one.

Write the draft to `$CLAUDE_JOB_DIR/tmp/` before posting.

## Posting
0. Check #sdk-team-lair (`G9682CWN7`) for the week's FIT Bot post. If it isn't there yet, post nothing, not even #the-fit-stop. Still send the DM draft (step 1), and tell the user posting is deferred until the Monday update appears. When they come back (or approve), check again; post once it's there.
1. Unless the user says to post directly, first send the draft to the user's own Slack DM for review (the logged-in user's id, per the Slack tool description), then wait for approval.
2. Once approved, post it in two places:
   - **Weekly summary thread:** reply in the FIT Bot summary thread in `G9682CWN7` with the full report, without any "draft" marker.
   - **#the-fit-stop (`C05LNBVQRE3`):** post a short top-level message, about 4 lines: the title, the 2–3 headline items, and an invitation to pick up driver and infra items. Then post the full body as a reply in its thread. That reply also links the weekly report page (`https://<health-site>/health/weekly/<YYYY-Www>/`, linked from the FIT Bot post).
3. Report all the message links back to the user.
