# Changelog

All notable changes to the AURUM Platform are documented in this file.
Versioning follows Semantic Versioning (`MAJOR.MINOR.PATCH`) synchronized across `package.json`, `src/version.ts`, `release-metadata.json`, `RELEASE_MANIFEST.md`, and the release ZIP archives.

## [1.3.6] - 2026-11-29 (V26)
### Changed
- **Super Admin Manual Wallet Credit Approval Control (Migration 026 — `2026.11.29_v26_wallet_credit_approval_mode`):** Added persistent `WALLET_CREDIT_APPROVAL_MODE` setting (`SINGLE` or `DUAL`, defaulting to `DUAL` via non-overwriting `INSERT IGNORE`), Super Admin UI & API control (`GET`/`PUT`/`PATCH /api/admin/wallets/settings/credit-approval-mode`), and creation-time `requires_dual_approval` snapshot enforcement in `decideWalletAdjustment()` exclusively for queued `MANUAL_CREDIT` adjustments above `WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS`. Enforces strict separation of duties in both `SINGLE` and `DUAL` modes (both the initiating administrator and wallet beneficiary receive HTTP 403 on self-approval/rejection) while keeping manual debits, compensating reversals (`WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL`), withdrawals, and company funding governance independent. Live MariaDB 11.4.13 verification for V26 remains `NOT_EXECUTED` pending test server availability.
- AURUM v1.3.6 (V25): Wallet final hardening and financial acceptance — Migration 023 deposit event ON DELETE RESTRICT immutability, canonical withdrawal/payout-item deduplication across AURUM_WALLET_RECON_V3, Treasury Reconciliation and analytics, complete manual deposit, payout reversal and balance sheet test verification, and synchronized release artifacts.

## [1.3.5] - 2026-11-24
### Changed
- AURUM v1.3.5: Hardened Migration 022 historical CDF/RWF/UNKNOWN currency classification and pre-migration audit reporting, verified USD-cent referral lifecycle ($2.00 = 200 cents), removed remaining demo frontend translation keys, verified static MariaDB 11.4 DDL parity & V1–V23 SHA-256 checksums (`TEST-163` live MariaDB execution was `NOT_EXECUTED` in the v1.3.5 container build), and synchronized release manifest reporting.
- AURUM v1.3.5 Wallet Completion & Financial Reconciliation (Migration 023): Added member manual USD deposit workflow (`PENDING_REVIEW` queue, duplicate payment reference blocking, private authenticated evidence storage in `uploads/deposit-evidence/`, mandatory-reason finance review, notification, and `wallet_deposit_events`), repaired `verifyWalletLedgerInvariants()` (`AURUM_WALLET_RECON_V2` reconciling available, promotional, reserved payout, `total_paid_earnings`, withdrawals, `payout_items`, and withdrawal events), added post-settlement `REVERSE_PAYOUT` (`COMPLETED -> REVERSED`) and Friday batch `FOR UPDATE` item locking, hardened dual-approval debit idempotency and `VERIFIED_EXTERNAL_FUNDING` external reference validation, and added Admin Treasury Reconciliation separating Actual External Cash Held from Customer & Client Liabilities.

## [1.3.4] - 2026-11-24
### Changed
- Resolve all v1.3.3 defects: remove active demo frontend/backend code and navigation, introduce currency-safe USD referral accounting columns (Migration 022) with legacy RWF/CDF preservation, fix MariaDB 11.4 DDL/ENUM compatibility (Migrations 015 & 021), enforce partial migration HALT & --resume-partial recovery, and execute complete 228-test + live MariaDB 11.4.14 verification.

## [1.3.3] - 2026-11-24
### Changed
- AURUM v1.3.3: USD-only operational currency enforcement, historical CDF/RWF and ref_camp_default preservation, complete demo removal, registration password complexity alignment, and trilingual FR/LN/EN completion (Migration 021).

## [1.3.2] - 2026-11-24
### Changed
- AURUM v1.3.2: USD-only operational currency enforcement across all financial APIs/services/UI, historical CDF/RWF preservation, and automated USD-01..USD-09 test suite

## [1.3.1] - 2026-11-19
### Changed
- AURUM RC 1.3.1: Dedicated User Management module, RBAC security hardening, admin-initiated password reset, Remember Me sessions, and redesigned AuthModal.

## [1.3.0] - 2026-11-19
### Changed
- AURUM v1.3.0 — Database-Driven RBAC & Dynamic Sidebar (V16), Full Trilingual FR/EN/LN Localization (V17), Organizational Departments & Assignment History (V18-V19), User Management Lifecycle, Password Reset & Scoped Delegation (V20), and Verified V1-V20 Migration Chain

## [1.2.3] - 2026-11-18
### Changed
- AURUM v1.2.3 — 8-Layer Database-Side Staging Reset Protection, Server Identity Verification, Schema Migrations Width/012 Compatibility Fixes & Live MariaDB 11.4 Migration 014 Acceptance

## [1.2.2] - 2026-11-18
### Changed
- AURUM v1.2.2 — Production Demo-Reset Protection, Per-Account Staging Credentials & Forced Rotation, Dedicated ROLE_DEMO_ADMIN RBAC, 4-Class Directory Evidence Governance & Demo Ledger Reconciliation

## [1.2.1] - 2026-11-18
### Changed
- AURUM DRC v1.2.1 Kinshasa launch population, 50 sample tasks across 10 categories, Kinshasa business directory with CSV import & governance, and strictly isolated demo financial ledger

## [1.2.0] - 2026-11-18
### Changed
- Complete DRC Kinshasa localization, CDF/RWF currency segregation, 10-category interactive demo marketplace UX upgrades, and verified v1.2.0 release packages.

## [1.1.0] - 2026-11-18
### Added
- **Company Funding & Reserve Management Workflow:** Multi-admin allocation lifecycle (`DRAFT -> PENDING_VERIFICATION -> PENDING_APPROVAL -> ACTIVE`, plus `REJECTED`, `SUSPENDED`, `DEPLETED`, `CLOSED`) with strict 3-way separation of duties (`creator/submitter !== verifier`, `approver !== creator/submitter/verifier`).
- **Database Migration 011 (`2026.06.15_v11_company_funding_workflow`):** Additive MariaDB 11.4 schema extending `company_funds` with accounting buckets (`reserved_amount`, `spent_amount`, `released_amount`, `adjusted_amount`), evidence/governance actors, immutable `company_fund_transactions`, and `company_fund_events` (`ON DELETE RESTRICT`).
- **Backend Controls (`src/server/companyFundingService.ts`, `src/server/routes.ts`):** Atomic task budget reservation, QA-approval spend posting, company task cancellation reserve release, conservation reconciliation checks (`allocated = remaining + reserved + spent + adjusted`), and strict domain isolation.
- **Admin Console UI (`src/components/AdminCompanyFundingTab.tsx`, `src/components/AdminDashboard.tsx`):** Role-gated **Company Funding & Reserve Management** tab, allocation registration & inspection drawer, contextual separation-of-duties controls, Company Tasks cancel/release panel, and version display in the console header.
- **Automated Versioning & Release Synchronization (`scripts/release.mjs`, `npm run release`):** Repeatable release pipeline building versioned cPanel, Development, and Database Migration ZIP packages into `releases/v<VERSION>/`, generating `RELEASE_MANIFEST.md` and `CHECKSUMS.sha256`, preserving rollback archives, and updating `DevReleaseDownloader` and `/api/health`.
- **Automated Test Expansion (`TEST-109`–`TEST-132`):** Full verification of company funding governance, concurrency, ledger reconciliation, domain isolation, MariaDB 11.4 DDL parity, and version synchronization.

## [1.0.0] - 2026-06-01
### Added
- Baseline AURUM Paid Tasks platform (`V1`–`V10`), including member tasks, client prepaid funding, Friday payout engine, wallet financial & withdrawal settlement controls (`007`–`008`), fraud status compatibility (`009`), and 10% immediate purchase-based referral commissions with `REVERSAL_PENDING` resolution workflow (`010`).
