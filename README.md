# bifi-qilin-egress

Egress rotation and availability monitoring utility. Dispatch-only GitHub Actions.

- `qilin-probe`: validates a FastVPN profile and checks `/health` from that egress.
- `qilin-egress`: harvests and validates HTTP proxies, publishes a ranked pool.
- `qilin-monitor`: polls target endpoints and records availability metrics.

No credentials or personal data are stored in this repository.
