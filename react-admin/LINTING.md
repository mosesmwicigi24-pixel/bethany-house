# Admin linting

`npm run lint` runs ESLint 9 with JavaScript recommended rules, TypeScript
recommended rules and React Hooks rules. TypeScript files rely on the type
checker for undefined names; run `npm run type-check` as well. The lint command
fails on any finding that does not match the checked-in baseline and reports the
number of pre-existing findings. Fatal parse errors always fail.

The baseline was created from main commit `51b91b5a170d38cff89bb01394261c16fb5af9b9`
and contained **1,167 existing findings**. It is a regression gate, not proof
that the entire application is lint-clean. Run `npm run lint -- --all` to list
every finding, including baseline debt; this command exits nonzero while any
finding remains. The baseline stores hashes of the file, rule, severity,
message and surrounding source lines, with duplicate counts. Moving unrelated
lines does not normally change a fingerprint; changing a finding's context may
require the finding to be fixed or reviewed. Identical findings in identical
source contexts in the same file are distinguished only by their count.

When addressing existing lint debt, avoid broadly refreshing the baseline.
Review the `--all` output and intentionally regenerate the baseline only after
reviewing which findings remain, with `node scripts/lint-baseline.mjs
--write-baseline`. Review the baseline diff so no new findings are silently
accepted. Once all debt is resolved, remove the baseline and switch the script
to a direct ESLint command.
