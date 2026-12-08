AURUM V22 USD-only development patch

Files:
- db.ts: SQLite initialization V22 block replaced with USD-only policy.
- 022_usd_referral_accounting_and_hardening.sql: MariaDB migration rewritten to match the same policy.

Behavior:
- Canonical referral campaign is explicitly configured at 200 USD cents bonus and 100 USD cents qualifying floor.
- Referral campaign and referral currency are set to USD.
- SQLite rejects non-USD referral/campaign currency inserts and updates; blank currency is defaulted to USD.
- MariaDB currency columns are NOT NULL DEFAULT 'USD' and have USD-only CHECK constraints.
- Custom campaigns without explicit USD-cent bonus and qualifying minimum are disabled pending configuration.
- Referral rows without an explicit USD-cent amount are marked REQUIRES_CONFIGURATION.
- No amount conversion is performed.
- Legacy bonus_amount_rwf and min_qualifying_task_reward_rwf values are not changed by this V22 patch.
- Purchase commissions and marketing transactions are not used to infer referral bonus currency.
- Demo deactivation remains, with NULL-safe predicates.

Validation performed on this two-file patch:
- SQLite V22 SQL block executed twice against a minimal representative schema: passed.
- Verified the legacy referral amount remained unchanged: passed.
- Verified canonical campaign 200/100 USD cents: passed.
- Verified SQLite rejects non-USD campaign/referral writes: passed.
- Verified blank currency update is restored to USD: passed.
- TypeScript parser reported no syntax-class diagnostics. Full typecheck was blocked by unavailable project dependencies and Node type declarations in this isolated two-file workspace.
- MariaDB 11.4 execution was NOT performed; no MariaDB server/client or full project environment was supplied.

Important:
This is a candidate patch only. It has not been deployed and no database migration has been executed. Review the application referral service and tests to ensure all new referral/reward flows read and write bonus_amount_usd_cents rather than legacy *_rwf fields before approving a full build or staging migration.
