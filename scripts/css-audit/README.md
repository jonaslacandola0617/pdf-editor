# CSS audit tools

Evidence-based tooling used to retire the legacy override stylesheets. Everything here is a
developer tool: nothing is imported by the app.

| Script | Purpose |
|---|---|
| `screens.cjs` | Drives the real app through ~40 UI states in dark and light (home, every workflow mode, navigator panels, all Document tools, modals, tools pane, form filling, tablet, mobile, several desktop widths) and saves screenshots. Can also record CSS rule usage and cascade winners. |
| `diff.py` | Pixel-compares two screenshot directories, ignoring pixels that are unstable between two baseline captures. Needs Pillow (`pip install pillow`). |
| `prune-rules.cjs` | Removes rules that never applied **and** reference class/id names that no longer exist in the source. |
| `prune-declarations.cjs` | Removes declarations that matched elements but always lost the cascade to a later rule. |
| `cdp.cjs` | Chrome DevTools Protocol helpers (rule-usage tracking, cascade-winner analysis). |

All scripts are dry runs unless you pass `--apply`.

## 1. Visual regression check (any CSS change)

```bash
npm run build && npx vite preview --port 4181 &           # production build
# Capture the baseline TWICE from the same build so unstable pixels can be masked
node scripts/css-audit/screens.cjs --out /tmp/audit/base1
node scripts/css-audit/screens.cjs --out /tmp/audit/base2

# ...change CSS, rebuild, restart preview...
node scripts/css-audit/screens.cjs --out /tmp/audit/cand
python3 scripts/css-audit/diff.py /tmp/audit/cand /tmp/audit/base1 /tmp/audit/base2
```

Known noise: on mobile the first page can settle at one of two scroll offsets, so
`*-mobile-wb.png` / `*-mobile-panels.png` may differ even between identical builds.

## 2. Pruning dead CSS

Rule usage and winner data must be recorded against the **dev** server (Vite injects styles
inline there, which is how they are matched back to files in `src/`):

```bash
npx vite --port 4182 &

# Usage from the full browser suite (Playwright starts its own dev server on 4173)
CSS_COV_DIR=/tmp/audit/usage-tests npx playwright test --project=chromium --trace off

# Usage + cascade winners from the screenshot flows (winners are slow: ~10 minutes)
node scripts/css-audit/screens.cjs --out /tmp/audit/dev --base-url http://127.0.0.1:4182 \
  --usage /tmp/audit/usage-screens.json --winners /tmp/audit/winners.json

# Dead rules (never applied AND selector names gone from the code)
node scripts/css-audit/prune-rules.cjs --usage /tmp/audit/usage-tests --usage /tmp/audit/usage-screens.json
# Always-overridden declarations
node scripts/css-audit/prune-declarations.cjs --winners /tmp/audit/winners.json
# add --apply to either to write the changes
```

After applying: `npm run build`, rerun section 1 and the whole browser suite.

## What the checks do not cover

- States that neither the tests nor the screenshot flows reach (error dialogs, rarely used managers).
  The rule pruner is conservative about this (it needs the class names to be gone from the code);
  the declaration pruner is not, so always rerun the full suite afterwards.
- `:hover`, `:focus`, `:active` and similar rules are never pruned.
- Only Chromium is analysed.
