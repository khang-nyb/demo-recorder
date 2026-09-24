# <project> demo presets

<!-- Copy into the project repo as docs/demo-preset.md and fill it in during the first demo. -->

## Stack
- App URL: `http://localhost:<port>` (how it starts: `<command>`, dir `<path>`; hot reload? yes/no)
- Other services it needs (API, auth, DB, queue) + how to check each is up (`curl …` → 200).
- Things a demo may change (config files, DB rows) + how to back up / restore them.

## Login
- `demo_auth { loginUrl: "…", username/password: from <file/section — never paste secrets here>, submitTarget: {…}, successUrlNotContains: "…" }`
- Or: no login needed.

## Screens & selectors
- <Screen>: how to open it; key buttons/fields as demo_* targets (prefer role+name; note duplicates that need within/hasText/nth).
- Forms: required fields that keep "Next"/"Save" disabled.
- Auto-loading parts to wait for (`demo_wait {state:"enabled"}` / a text).

## Data that demos well
- Filters / IDs / accounts that show the feature clearly (and ones to avoid: empty, huge, sensitive).

## Slow spots (fast-forward these)
- <step>: ~<seconds> s → `fastForward: <N>`
