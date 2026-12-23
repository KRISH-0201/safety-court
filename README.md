# Safety Court

**Safety Court** is an autonomous, crash-resilient technical debt remediation system built for the Night Shift Hackathon by WeMakeDevs (sponsored by Sonar and Future AGI).

It discovers technical debt issues from SonarQube, evaluates safety and risk before touching code, isolates every fix attempt inside its own Git worktree, verifies fixes with automated tests and re-scans, reverts broken changes, persists checkpoints so a crash or `Ctrl+C` resumes safely, and generates timestamped morning reports without ever auto-merging a Pull Request.

---

## Architecture Overview (Beginner-Friendly)

Think of Safety Court as a careful courtroom assembly line with five specialized agents and a durable checkpoint ledger:

```text
SonarQube (or Mock Dataset)
       |
       v
1. Scout Agent ---> Normalize issues and save checkpoint
       |
       v
2. Judge Agent ---> Score risk; skip security/high-risk issues
       |
       v
3. Fixer Agent ---> Isolated Git worktree; Tirion CLI or mock dry-run
       |
       v
4. Verifier Agent -> Tests and Sonar rescan
       |
       +-- PASS --> 5. Reporter Agent --> Open GitHub PR (never auto-merge)
       |
       +-- FAIL --> Revert changes and record failure
```

### Crash Resilience & Memory
- **Omega SDK Workflow & Checkpointer** (`@future-agi/omega-sdk`, `@future-agi/omega-core`): Orchestrates the multi-step workflow with synchronous durable checkpoints (`state/omega-workflow-runs.json`) and a governed harness (`state/omega-harness`).
- **Atomic Issue Checkpoints** (`src/workflow/checkpoint.ts`): Writes `state/checkpoint.json` using temp-file + `fsync` + atomic rename after every significant transition (`scouted`, `scored`, `skipped`, `fixed`, `verified`, `pr_opened`, `reverted`, `failed`).
- **Failure Memory** (`@future-agi/omega-memory`): Distills failed attempts via `failureMemoryFromToolResult` and stores them through `createMemoryWriteGate` inside `FileMemoryStore` (`state/failure-memory.json`) so future attempts avoid repeating broken edits.
- **Privacy & Cost Guardrails**:
  - Judge can use local Ollama for risk scoring; non-loopback Ollama URLs are rejected.
  - `createOmega({ autoTracing: false })` keeps Omega tracing strictly local.
  - `buildTirionEnv` strips cloud API keys and enables Tirion offline mode with telemetry and trace uploads disabled. Real local Tirion code editing remains experimental and unvalidated end-to-end.

---

## Project Structure

```text
src/
  agents/
    scout.ts          # Issue discovery, normalization, deterministic IDs
    judge.ts          # Risk/complexity evaluation & security skip policy
    fixer.ts          # Isolated worktree setup & Tirion/mock fix invocation
    verifier.ts       # Diff, tsc, npm test, & Sonar rescan verification gate
    reporter.ts       # PR gate (never auto-merge) + Markdown/JSON morning report
  workflow/
    checkpoint.ts     # Atomic JSON checkpoints & Omega FileWorkflowRunStore checkpointer
    pipeline.ts       # Crash-resilient Omega workflow orchestration & signal handling
  integrations/
    sonar.ts          # Mode A mock dataset + Mode B SonarQube Cloud/Server API
    github.ts         # Mode A simulated PR + Mode B GitHub REST API
    tirion.ts         # Privacy-safe Tirion CLI runner + deterministic mock fixer
  memory/
    failure-memory.ts # @future-agi/omega-memory persistent lesson store
  utils/
    logger.ts         # Timestamped logs + JSONL events with secret redaction
    git-worktree.ts   # Safe execFile Git worktree/branch lifecycle & sample fixture
  types.ts            # Shared domain interfaces
  index.ts            # CLI entrypoint
tests/
  safety-court.test.ts    # Automated unit and integration tests (12 tests)
  crash-recovery.test.ts  # Reproducible pull-the-plug SIGKILL recovery test
state/                    # Runtime checkpoints, memory store, sample repo (gitignored)
runs/                     # Historical dry-run logs; not six-hour qualification evidence
reports/                  # Morning Markdown & JSON reports (gitignored)
worktrees/                # Isolated per-issue Git worktrees (gitignored)
```

---

## Setup & Commands

### 1. Install & Build
```powershell
npm install
npm run build
```

### 2. Mode A: Local Dry Run (Works Without Credentials)
Runs end-to-end against a disposable sample Git repository (`state/dry-run-sample-repo`) and a clearly labelled mock SonarQube dataset:
```powershell
npm run dry-run
```
Optional flags:
- `--no-resume`: start a fresh run instead of resuming an unfinished checkpoint.
- `--use-ollama`: consult local Ollama during Judge scoring (requires `ollama serve`).
- `--use-tirion`: invoke the real Tirion CLI instead of the mock fixer. Local Ollama code-edit execution is experimental and has not yet been validated end-to-end.

All simulated dry-run outputs are explicitly tagged `[SIMULATED]` and never claim to modify a real SonarQube server or GitHub repository.

### 3. Mode B: Live Mode
1. Copy `.env.example` to `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Fill in your credentials in `.env` (never commit `.env`):
   - `SONAR_TOKEN`, `SONAR_HOST_URL`, `SONAR_PROJECT_KEY`
   - `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`
   - `TARGET_REPO_PATH` (absolute path to the target Git repository)
   - Ensure the configured local Ollama model is available. Verify Tirion can produce an actual code diff before attempting live remediation.
3. Run:
   ```powershell
   npm run live
   ```
   Or include `--use-ollama` so the Judge also consults `qwen2.5-coder:3b`:
   ```powershell
   node dist/index.js --live --use-ollama
   ```

### 4. Automated Tests & Crash Recovery Test
```powershell
npm test
```
Run only the pull-the-plug crash recovery test:
```powershell
npm run crash-test
```

---

## Local Ollama + Tirion Notes

- Tirion requires an Ollama context window large enough for its base prompt and tools (`num_ctx = 16384`). Safety Court automatically generates an isolated, telemetry-free `TIRION_HOME` config under `state/tirion-home/config/user-settings.toml` with:
  - `[telemetry] enabled = false`
  - `[traces] uploads_enabled = false`
  - `[provider_profiles.ollama] num_ctx = 16384`
  - `base_model = "qwen2.5-coder:3b"`
- If Tirion times out (e.g., on CPU-bound machines) or fails without producing a diff, Safety Court records the failure, respects the 2-attempt maximum, and never claims a fix based solely on text output.
