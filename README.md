ProxyPay is a service that bridges Mobile Money (like MTN, Vodafone, etc.) with
  Stellar blockchain. It handles financial transactions, payment processing, and reconciliation
  between mobile money providers and Stellar.
  
  The project includes:
  
  - Core API: Express.js backend for processing payments and transactions
  - Blockchain integration: Stellar SDK integration for on-chain operations
  - Mobile Money providers: Integration with services like Africa's Talking
  - Payment processing: Transaction handling, ledger management, reconciliation
  - Database: PostgreSQL with migrations for schema management
  - Job queue: Bull for async task processing
  - Monitoring/Logging: Pino for logging, Datadog tracing, Prometheus metrics
  - Authentication: SAML, OAuth2 (Google), JWT
  - Testing: Jest, Playwright E2E, Pact contract testing, Load testing with K6
  - Smart contracts: Soroban WebAssembly contracts (Cargo/Rust)
  - SDKs: Auto-generated OpenAPI SDKs for clients
  - DevOps: Docker, Kubernetes, Terraform, Cloud Run deployment

## Handsoff notes

<!-- handsoff-issue-1045 -->
- #1045: Webhook delivery not idempotent on the receiver side

<!-- handsoff-issue-1046 -->
- #1046: No timeout on webhook delivery requests

<!-- handsoff-issue-1012 -->
- #1012: Status state machine allows invalid transitions

<!-- handsoff-issue-1033 -->
- #1033: Rate limit key collision between users and IPs

<!-- handsoff-issue-1035 -->
- #1035: Recovery endpoint rate limit window too generous

<!-- handsoff-issue-1015 -->
- #1015: Double-entry ledger entry posting without balance validation

<!-- handsoff-issue-1019 -->
- #1019: Amount precision lost in parseFloat for balance checks
