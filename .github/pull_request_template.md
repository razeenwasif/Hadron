## Summary

- What changed and why?

## Checklist

- [ ] `cargo test -p flux-core --lib && cargo test -p flux-core --test net_guard` passes
- [ ] `cargo check -p flux-core --target aarch64-apple-ios` passes (if touching `crates/flux-core`)
- [ ] `npm run typecheck --workspace apps/shell && npm test --workspace apps/shell` passes
- [ ] `npm run perf` passes (all 5 budgets green)
- [ ] `node scripts/oss-audit.mjs && node --test scripts/oss-audit.test.mjs` reports `0` findings
- [ ] Updated `CHANGELOG.md` under `[Unreleased]` if user-facing behavior changed
