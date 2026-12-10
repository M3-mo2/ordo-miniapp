# Reviews

Independent reviews, kept as written (findings include the probes that proved them).

- [2026-12-10 — security (adversarial)](2026-12-10-security-review.md) — verdict `SHIP WITH FIXES`.
  Four findings fixed in #10: enforced `frame-ancestors`, per-session + global proxy caps with `429 busy`,
  an `ORDO_JSON_TIMEOUT_MS` deadline (`504`), and a rate budget on the public CSP report sink.
- [2026-12-10 — architecture](2026-12-10-architecture-review.md) — verdict `NEEDS WORK`.
  Four client defects fixed in #9: a clean EOF mid-turn is now a failed turn, the gate screen calls
  `POST /api/gate/check`, a generation guard protects the conversation list, and the 20 MB cap is
  enforced before an upload starts.
