#!/bin/bash
# One-shot script to propose the 12 brain entries from the post-run analysis.
# Idempotent re-runs are safe — each call creates a new pending proposal.
# Master-key approval handled separately by the human.

set -euo pipefail

KEY="${FLOWCODE_AGENT_KEY:?set FLOWCODE_AGENT_KEY in env first}"
URL="${FLOWCODE_BRAIN_URL:-https://brain-api-679925931457.us-west1.run.app}"

post() {
  local label="$1"
  local body="$2"
  local resp
  resp=$(curl -s -X POST "$URL/api/v2/knowledge/propose" \
    -H "Content-Type: application/json" \
    -H "x-flowcode-key: $KEY" \
    -H "x-flowcode-caller: claucondor-session-2026-05-10" \
    -d "$body")
  echo "[$label] $resp"
}

# B1 — Test.getAccount positional, no label
post "B1" '{
  "memory_type": "insight",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Calling Test.getAccount() in a Cadence test file (_test.cdc) to retrieve a TestAccount by address. The cadence-lang.org docs suggest Test.getAccount(address: 0x...) but that fails to compile with incorrect argument label.",
  "action": "Use the positional form Test.getAccount(0x0000000000000007) with no label. The actual function signature is unlabeled despite the docs showing address:.",
  "outcome": "Compiles. Returns the TestAccount when the address was created via Test.createAccount() or hosts a project contract deployed by Test.deployContract().",
  "learnings": [
    "Test.getAccount takes its argument positionally — Test.getAccount(0x0000000000000007) not Test.getAccount(address: 0x0000000000000007)",
    "Docs on cadence-lang.org show address: but the actual signature in the testing framework binary is unlabeled — the labeled form fails compile with incorrect argument label",
    "Trust the compile error over the docs when they conflict in the testing framework"
  ],
  "tags": ["cadence-test", "test-getaccount", "argument-label", "cadence-1.0"]
}'

# B2 — Test.getAccount fails for auto-loaded dependency aliases
post "B2" '{
  "memory_type": "insight",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Inside a flow test, calling Test.getAccount(0x0000000000000003) to retrieve the FlowToken deployer account so you can sign a tx that borrows the Administrator and mints. Same applies to other auto-loaded dependency addresses (FungibleToken at 0x2 etc.).",
  "action": "Don'"'"'t. Auto-loaded dependency accounts at fixed testing-alias addresses are NOT retrievable via Test.getAccount — the call panics at runtime with account with address: 0x... was not found. Project contracts (deployed by your test via Test.deployContract) DO work.",
  "outcome": "Avoid the dead-end of trying to access dependency-deployer storage via Test.getAccount. For FlowToken funding, use Test.serviceAccount() (1B FLOW pre-funded — see related pattern).",
  "learnings": [
    "Test.getAccount only resolves accounts created via Test.createAccount, Test.serviceAccount, or hosting a project contract deployed via Test.deployContract",
    "Auto-loaded dependency aliases (FlowToken at 0x3, FungibleToken at 0x2, etc.) are NOT retrievable — runtime panic account with address: 0x... was not found",
    "If you need FlowToken switch to Test.serviceAccount(); if you need other dependency state, find a path that doesn'"'"'t require signing as the dependency deployer"
  ],
  "tags": ["cadence-test", "test-getaccount", "dependency-account", "flowtoken"]
}'

# B3 — Contract.account is access(self) — cross-contract storage from outside fails
post "B3" '{
  "memory_type": "insight",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Trying to access another contract'"'"'s storage from a transaction or test, e.g. FlowToken.account.storage.borrow<&FlowToken.Administrator>(from: /storage/flowTokenAdmin) to mint.",
  "action": "Doesn'"'"'t work. ContractName.account is access(self) — only code executing inside that contract can dereference it. From a transaction, test, or different contract you get access denied: cannot access account because field requires self authorization.",
  "outcome": "Avoid trying to reach into another contract'"'"'s storage from outside. For FlowToken use Test.serviceAccount(). For your own contracts, expose what you need via access(all) functions.",
  "learnings": [
    "ContractName.account is access(self) — only code running inside that contract can dereference it",
    "FlowToken.account.storage.borrow(...) from a transaction or test fails with access denied: cannot access account because field requires self authorization",
    "Cross-contract storage access requires either a public function on the owning contract, or signing as that contract'"'"'s deployer account"
  ],
  "tags": ["cadence-1.0", "self-auth", "contract-account", "access-control"]
}'

# B4 — Service account 1B FLOW pre-funded
post "B4" '{
  "memory_type": "pattern",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Need to fund test accounts with FlowToken to exercise FT-using contracts (tipping, swaps, fees, deposits). Without minting, balances are zero.",
  "action": "Don'"'"'t mint. The Cadence test framework bootstraps Test.serviceAccount() with 1,000,000,000 FLOW. Use it directly as the sender in tests, OR write a fundAccount(recipient, amount) helper that signs as the service account and transfers FLOW from /storage/flowTokenVault to the recipient'"'"'s /public/flowTokenReceiver.",
  "outcome": "Eliminates the multi-step minting attempts that all fail because FlowToken.Administrator is unreachable in tests (in 0x3 storage; 0x3 not retrievable via Test.getAccount; FlowToken.account requires self auth).",
  "learnings": [
    "Test.serviceAccount() has 1B FLOW pre-funded by the testing framework bootstrap (verifiable: balance script returns 1000000000.0)",
    "FlowToken cannot be minted in tests — Administrator is in 0x3 storage, 0x3 not retrievable via Test.getAccount, FlowToken.account.storage requires self auth",
    "fundAccount helper signs as Test.serviceAccount(), borrows auth(FungibleToken.Withdraw) &FlowToken.Vault from /storage/flowTokenVault, withdraws, deposits to recipient'"'"'s /public/flowTokenReceiver"
  ],
  "tags": ["cadence-test", "service-account", "flowtoken", "test-funding", "test-fixtures"]
}'

# B6 — Inline contract reads stale after mutation tx
post "B6" '{
  "memory_type": "anti-pattern",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "After Test.executeTransaction modifies contract state, reading a getter directly in the test body — e.g. Test.assertEqual(0.10 as UFix64, MyContract.getFeePercentage()) after a tx that called updateFee(0.10).",
  "action": "The inline read returns the PRE-transaction snapshot. Always read mutable contract state via Test.executeScript with a thin script that imports the contract and calls the getter.",
  "outcome": "Assertions match reality. The tx genuinely succeeded and the value genuinely changed; only the inline read was lying.",
  "learnings": [
    "Inline contract field reads (MyContract.fieldOrGetter) in test functions return the snapshot from function entry — they do NOT see post-Test.executeTransaction state changes",
    "Always read mutable state via Test.executeScript(\"import \\\"MyContract\\\"; access(all) fun main(): X { return MyContract.getX() }\", [])",
    "This is the most confusing test failure mode — tx succeeded, getter says unchanged, tests fail with expected X actual Y where Y is the pre-tx value"
  ],
  "tags": ["cadence-test", "stale-read", "test-executescript", "test-isolation"]
}'

# B7 — External create OtherContract.Resource always blocked
post "B7" '{
  "memory_type": "anti-pattern",
  "framework": "cadence-audit",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Considering an adversarial test where an external account calls create OtherContract.PrivilegedResource() to forge an admin or any other contract-declared resource type.",
  "action": "Don'"'"'t bother writing the test. Cadence runtime ALWAYS rejects external creation of contract-declared resource types with: cannot create resource type outside of containing contract: X.Y. resources can only be created within the contract that declares them. Enforced at preprocess, not runtime — no Test.expectFailure needed.",
  "outcome": "Saves audit time on a vulnerability the language definitionally prevents. The check is built into the type system.",
  "learnings": [
    "External create OtherContract.MyResource() is rejected at Cadence preprocess with cannot create resource type outside of containing contract",
    "Resources can only be instantiated by code WITHIN the contract that declares the resource type",
    "Skip writing adversarial tests for this class of attack — the type system enforces it. Other privilege escalations (capability theft, missing entitlements, spoofed signers) DO require tests"
  ],
  "tags": ["cadence-audit", "resource-creation", "type-safety", "skip-test", "adversarial-tests"]
}'

# B8 — flow project deploy "skipping no changes" hides broken state
post "B8" '{
  "memory_type": "anti-pattern",
  "framework": "cadence-deploy",
  "task_type": "deployment",
  "language": "cadence",
  "situation": "Running flow project deploy and seeing skipping, no changes found — and assuming the contract is live and correct.",
  "action": "Don'"'"'t trust skipping. The CLI compares source hashes; if a prior deploy partially failed (init() panicked silently leaving the contract registered but exports empty), subsequent deploys with the same source skip and you assume success. Always run a post-deploy import check regardless: write a small script `import \"C\"; access(all) fun main(): Bool { return true }` and run via flow scripts execute. If it returns cannot find declaration C in 0xADDR.C / available exported declarations are: (empty), state is corrupted.",
  "outcome": "Catches silent-broken-deploy state instead of propagating it as DONE. Recovery on emulator: rm -rf flowdb; restart emulator; redeploy. On testnet/mainnet: investigate the original deploy'"'"'s init() logs.",
  "learnings": [
    "flow project deploy printing skipping, no changes found is NOT proof the contract is live — the CLI compares source hashes against an already-registered entry, even if that entry is broken",
    "Always run an import-sanity script after every deploy: write cadence/scripts/_verify_C_import.cdc with import \"C\" and main(): Bool { return true }, then flow scripts execute it",
    "Symptom of broken deploy: cannot find declaration X in 0xADDR.X / available exported declarations are: (empty) — wipe state and redeploy on emulator; investigate init() logs on testnet/mainnet"
  ],
  "tags": ["flow-cli", "cadence-deploy", "post-deploy-verification", "broken-deploy", "import-sanity"]
}'

# B9 — Test fns: camelCase OR snake_case both valid
post "B9" '{
  "memory_type": "pattern",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Naming test functions in a *_test.cdc file. Cadence convention is camelCase (testFooBar) but some writers default to Python snake_case (test_foo_bar).",
  "action": "Both forms are discovered by flow test. Pick one and stick with it within a file. Cadence convention is camelCase — match the rest of the language style. If internal tooling pattern-matches fun test_ and rejects camelCase, that is a tool bug, not the test bug.",
  "outcome": "Tests run regardless of style. Cadence convention is camelCase: fun testSetupAndCapability().",
  "learnings": [
    "flow test discovers BOTH fun testFoo() (camelCase) and fun test_foo() (snake_case)",
    "Cadence convention is camelCase — match the rest of the project (resource fields, function names, local vars are camelCase in Cadence 1.0)",
    "If an internal tool / linter pattern-matches `fun test_` and rejects camelCase, that is a tool bug — both forms are valid"
  ],
  "tags": ["cadence-test", "naming-convention", "camelcase", "snakecase"]
}'

# B10 — Test.deployContract puts storage at testing-alias address
post "B10" '{
  "memory_type": "insight",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Looking for a contract'"'"'s Admin resource (or any storage saved via self.account.storage.save() in init()) inside a flow test.",
  "action": "Test.deployContract honors flow.json testing aliases. If flow.json has contracts.MyContract.aliases.testing = '"'"'0x7'"'"', the contract is deployed at 0x7 and self.account inside MyContract.init() refers to 0x7. To borrow the Admin from a transaction in the test: sign as Test.getAccount(0x7) (project contract aliases ARE retrievable via Test.getAccount, unlike auto-loaded dependency aliases), then signer.storage.borrow<auth(...) &MyContract.Admin>(from: MyContract.AdminStoragePath).",
  "outcome": "Admin / minter / privileged operations execute correctly in tests against the project'"'"'s own contracts.",
  "learnings": [
    "Test.deployContract deploys to the testing-alias address from flow.json, NOT to Test.serviceAccount()",
    "Inside the contract'"'"'s init(), self.account refers to the testing-alias account — anything saved to self.account.storage lives there",
    "Test.getAccount works for project contract aliases like 0x7 (unlike auto-loaded dependency aliases like 0x3 — see related entry)",
    "Pattern: Test.getAccount(0xADDR-FROM-FLOW-JSON) -> use as authorizer/signer in Test.Transaction -> signer.storage.borrow<auth(Entitlement) &MyContract.Admin>(from: MyContract.AdminStoragePath)"
  ],
  "tags": ["cadence-test", "test-deploycontract", "testing-alias", "admin-resource"]
}'

# Migration M1 — account public key not found symptom (was tagged cadence-testing)
post "M1" '{
  "memory_type": "anti-pattern",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "A flow test fails with the opaque error account public key not found for address 0x... after a Test.reset call. The test was working in a previous configuration. The error message gives no obvious hint about the root cause.",
  "action": "Root cause is almost always a stale value of getCurrentBlock().height captured inside a test setup() function. Calling getCurrentBlock().height directly inside a test function returns the height as of function entry, even after intervening Test.commitBlock or Test.executeTransaction — so Test.reset(to: setupHeight) rewinds to a height BEFORE accounts were created. Capture height via Test.executeScript that returns getCurrentBlock().height — the script executes against the actual current block.",
  "outcome": "Test.reset(to: heightFromScript) preserves account creation and storage initialization; subsequent tests run against the post-setup state instead of an empty chain.",
  "learnings": [
    "account public key not found for address 0x... in flow test is almost always caused by Test.reset rewinding to a height before account storage was set up",
    "getCurrentBlock().height called inline in a test function returns a STALE value (height at function entry), even after intervening Test.commitBlock or Test.executeTransaction",
    "Always capture current height via Test.executeScript that returns getCurrentBlock().height",
    "The error message gives no hint of the root cause — agents waste significant time without this mapping",
    "Audit pattern: any setupHeight captured directly via inline getCurrentBlock().height is suspect"
  ],
  "tags": ["cadence-test", "test-reset", "stale-height", "account-not-found", "setupheight"]
}'

# Migration M2 — file-level Test.createAccount + setupHeight via script
post "M2" '{
  "memory_type": "pattern",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Designing a test file that uses Test.reset between tests for state isolation, while keeping persistent accounts (alice, bob, etc.) across tests without re-creating them every test.",
  "action": "Place test account creation at the FILE LEVEL outside setup: access(all) let alice = Test.createAccount() and access(all) let bob = Test.createAccount(). In setup() perform storage initialization and contract deployments. Capture setupHeight via Test.executeScript at the END of setup() (NOT inline getCurrentBlock().height — that is stale). In beforeEach: Test.reset(to: setupHeight).",
  "outcome": "Each test runs in isolation against the post-setup state. Persistent test accounts (alice, bob) survive resets because they were created at module load before setupHeight was captured.",
  "learnings": [
    "File-level Test.createAccount() runs at module load time — well before any test or setup function",
    "Storage saved during setup() is committed to the same height as setup completion",
    "Capturing setupHeight AFTER all setup work via a script ensures the captured height includes all initialization",
    "Test.reset(to: heightAfterSetup) preserves both account creation and storage initialization",
    "Anti-pattern: capturing setupHeight inline (via getCurrentBlock().height) gives stale value — reset rewinds too far, breaks tests",
    "This pattern is the recommended approach for tests that need state isolation but persistent test fixtures"
  ],
  "tags": ["cadence-test", "test-reset", "test-isolation", "setupheight-capture", "test-fixtures"]
}'

# Migration M3 — permissive defaults + per-test reconfigure
post "M3" '{
  "memory_type": "pattern",
  "framework": "cadence-cdc",
  "task_type": "testing",
  "language": "cadence",
  "situation": "Testing behavior gated by a configurable threshold (rate limits, max amounts, fee tiers, cooldowns). Each test wants to exercise a specific threshold value — but reconfiguring the threshold globally before every test bloats setup.",
  "action": "In setup() configure the contract with a PERMISSIVE default that won'"'"'t block any test (e.g. max withdrawal = 1_000_000.0 for a rate-limit contract). In each test that exercises threshold-specific behavior, reconfigure the threshold inline at the start of that test. Test.reset between tests undoes the reconfigure, so other tests see the permissive default again.",
  "outcome": "Most tests skip threshold management entirely. Only the threshold-specific tests deal with reconfiguration, and Test.reset isolates the change.",
  "learnings": [
    "Permissive defaults in setup let most tests run without thinking about thresholds",
    "Tests that exercise threshold behavior reconfigure inline; reset isolates the change",
    "Pattern works for any contract with a configurable parameter — rate limits, fees, max-supply caps, cooldowns",
    "Anti-pattern: configuring restrictive defaults in setup forces every test to first reconfigure, even ones that don'"'"'t care about the threshold",
    "The reset boundary is what makes this safe — without reset, per-test configs would accumulate"
  ],
  "tags": ["cadence-test", "test-isolation", "configurable-threshold", "permissive-default", "test-fixtures"]
}'

echo
echo "All 12 proposals posted."
