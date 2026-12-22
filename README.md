# pi-subagent

Native subagent runtime for [Pi](https://pi.dev).

This repository is in active implementation and qualification. The supported
host target is macOS on Apple Silicon; the guest remains Linux under Gondolin.
Other hosts may pass build checks but are not supported or release-qualified.

## Goal

Provide one reusable implementation for delegated Pi agents:

- native in-process Pi `AgentSession`s with explicit resource projection;
- one Gondolin Linux micro-VM per active attempt;
- VM-backed built-in tools with fail-closed host-write containment;
- exact host-brokered public-network tools whose credentials remain in the Pi
  seat;
- read-only checkout access for readers and private worktrees for writers;
- host-owned models, credentials, Git handoffs, persistence, and cleanup;
- cancellation, classified failure, backoff, fresh-VM retry/resume, and reconciliation;
- cumulative runtime/provider-cost/optional-total-token budgets, 70%/90% convergence steering,
  and bounded artifacts with full cache-usage telemetry;
- a typed service used by both the model-facing tool and workflow engines.

Active attempts stop when the Pi seat exits or reloads. Their session and
workspace state persist for explicit resume in a fresh VM. The initial runtime
does not provide detached execution or survival across seat exit.

`pi-subagent` owns physical agent execution. It does not schedule workflow
stages or define delivery policy.

## Operator UX

Use `/subagents` for the current-project run inspector. It provides bounded
Overview, Activity, Result, and Technical tabs, live status updates, state-valid
actions projected by the service, search/filtering, current/all-project scope,
retention preview, and separate ongoing/needs-action widget lines. Interrupted
runs can be explicitly abandoned after cleanup proof; cleanup-blocked runs must
reconcile first. During an active parent turn, `Alt+S` opens the inspector
without submitting editor input; steer/follow-up appear only after the child
session reports control readiness. Direct commands use the same service
authority:

```text
/subagents list [--all]
/subagents show|status <run-prefix>
/subagents logs|wait <run-prefix>
/subagents steer|follow-up|stop <run-prefix>
/subagents retry|resume|reconcile|abandon <run-prefix>
/subagents release-workspace <run-prefix>
/subagents export-output <run-prefix> <destination>
/subagents export-handoff <run-prefix> <destination>
/subagents pin|unpin <run-prefix>
/subagents prune [--apply]
```

The package also ships the `subagents` operating skill
(`skills/subagents/SKILL.md`), declared through `pi.skills`, which tells a
calling model what the `subagent` tool accepts, how workspace isolation is
inferred, and what a worktree handoff requires from a human.

The project does not provide backwards compatibility. Public contracts and
persisted formats may change incompatibly; consumers must use the exact supported
contract revision. The current contract revision is 11.

## Agent definitions

Named agents are Markdown files with strict YAML frontmatter in
`<getAgentDir()>/agents/*.md` or, for trusted projects, `<cwd>/.pi/agents/*.md`.
The file name must match `name`. Every declared value is a ceiling that a launch
request may narrow but never widen:

```yaml
---
name: reviewer
model:
  provider: github-copilot
  id: gpt-5.6-luna
  thinking: low
allowedModels: [github-copilot/gpt-5.6-luna:low, inherit]
tools: [read, grep]
preloadSkills: []
contextScopes: [project]
workspaceModes: [read-only]
memoryBytes: 2147483648
limits:
  cumulativeRuntimeMs: 600000
  attemptTimeoutMs: 300000
  totalTokens: 1000000
  cost: 10
  outputBytes: 1048576
  workspaceWriteBytes: 0
  retries: 1
  resumes: 1
---
Agent prompt.
```

`memoryBytes` is optional and bounds the attempt VM's memory. It defaults to
1 GiB, a workload floor (the image itself boots in far less), and must be a
multiple of 64 MiB from
1 GiB to 4 GiB; a request above the agent ceiling fails preflight. Raise it for
memory-hungry guest toolchains such as a full-repository `tsc --noEmit`. Guest
vCPU count is fixed at one. Host memory exposure is the VM capacity slot count
times the per-run grant.

At most `maxSlots` attempt VMs run at once on the host, across every seat. It
defaults to 16 and is set in `<agentDir>/subagents/settings.json`:

```json
{ "maxSlots": 8 }
```

The value must be an integer from 1 to 32; an invalid file stops the extension
from loading. All seats on a host must use the same value: the first records it
in `<agentDir>/subagents/capacity/policy.json`, and a seat with a different
setting refuses to run attempts until the setting matches or that file is
removed while no seat runs. When every slot is busy an attempt waits up to 10
minutes for one, uncharged to its timeout, and then fails with the `capacity`
failure code.

Guest package-manager caches are redirected outside the workspace
(`XDG_CACHE_HOME=/var/cache/pi-subagent`) onto the attempt's 4 GiB copy-on-write
root disk, which also holds `/tmp` and is discarded at VM close, so they spend
neither guest memory nor `workspaceWriteBytes` and never appear in a handoff
patch. When a writing attempt does exhaust
`workspaceWriteBytes`, guest writes fail with `EDQUOT` and the attempt records
the `workspace-budget` failure code.

Ignored dependency directories (`node_modules` at the root and in each npm
`workspaces` member) are bind-mounted onto the guest root disk, so installs do
not cross the workspace mount and never reach the host. A project with a
`package-lock.json` gets a warm checkpoint: the first attempt runs a
model-free `npm ci` in a throwaway VM and checkpoints its disk under
`<agentDir>/subagents/checkpoints` (20 GiB, least recently used evicted), and
later attempts with the same lockfile boot with `node_modules` already
installed.

Every guest file tool call is bounded at 300 s and returns an error naming the
bound when it expires, and a search rooted at `/` is refused. `bash` is bounded
only by its own `timeout` (expiry closes the VM) and the attempt deadline.

A service request may set `workspace.startAt` to a handoff commit whose parent
is HEAD and that a `refs/pi-subagent/handoffs/...` ref points at. The host
checks the workspace out at that commit in either mode and squashes the result
into one commit on HEAD; the guest has no `git` and never applies a handoff.

## Models

A launch runs on exactly one model, and a request says where it comes from in
one of three ways.

**Pinned.** The request states an `ExactModelRequest` — provider, id, and
thinking level. Use this when the work needs a specific model and must not drift
with whatever the seat happens to be set to.

**The definition's default.** The request says nothing about a model and the
definition's own `model` pin applies. A definition that hands the choice to the
host (its `allowedModels` lists `inherit` or `host`) may omit the pin; a request
against it must then name a model:

```text
model required: definition names no default model; the request must name one
```

**Inherited.** The request states the literal `"inherit"`, and the launch runs on
the model the person is working with in the host session, at that session's
thinking level. pi-subagent has no view of the seat, so a host registers one
provider and pi-subagent asks it at preflight:

```ts
import { registerSessionModelProvider } from "@vegardx/pi-subagent/session-model-provider";

const unregister = registerSessionModelProvider(pi.events, () => ({
	provider: ctx.model.provider,
	id: ctx.model.id,
	thinking: ctx.thinkingLevel,
}));
```

Exactly one provider may be registered; a second registration is refused. With
no provider, or a provider with no session model to give, an inherited request
is refused rather than guessed at:

```text
model inherit: no session model to inherit
```

The compiled launch plan never carries `"inherit"`. It records the resolved
exact model and, in `modelSource`, which of the three ways supplied it —
`request`, `template`, or `inherited` — so the persisted record says where the
model came from. A retry or resume reruns the plan's recorded model, not
whatever the session has moved on to.

**Where the fence lives.** A definition's `allowedModels` fences which models
launches against it may use. An exact entry admits exactly that
`provider/id:thinking`. The entry `inherit` admits whatever the host session
answers with — any registered model, any thinking level — so for an inherited
model the fence is the host's own choice of session model, not the definition.
A definition that does not carry `inherit` refuses an inherited request and says
what it does admit:

```text
model exceeds ceiling: anthropic/opus-5:high (template admits github-copilot/gpt-5.6-luna:low, not inherit)
```

The entry `host` hands the fence for an exact model to the host. A consumer that
resolves roles through the host's own model router sends the exact model it got;
its shipped definitions cannot list every model every host has, so they list
`host` instead. The host registers one admission provider, and preflight asks it
about any requested exact model the definition does not list exactly:

```ts
import { registerModelAdmissionProvider } from "@vegardx/pi-subagent/model-admission-provider";

const unregister = registerModelAdmissionProvider(pi.events, (model) =>
	router.admits(model.provider, model.id, model.thinking),
);
```

An exact entry never consults the host. Exactly one provider may be registered;
a second registration is refused, and an answer that is not a boolean fails
closed. A host that says no, or no provider at all, refuses the launch by name:

```text
model exceeds ceiling: anthropic/opus-5:high (template admits host, host does not admit it)
model exceeds ceiling: anthropic/opus-5:high (template admits host, no host model admission provider answered)
```

`host` covers exact models only; an inherited request still needs `inherit`.
The launch plan records which entry admitted its model in `modelAdmission` —
`exact`, `inherit`, or `host` — so the persisted record says whether the
definition or the host stood behind it.

The model-facing `subagent` tool accepts `"inherit"` in its own `model`
parameter and resolves it through the same provider at the call.

## Ceilings

Two ceilings bound a launch, and a launch may only narrow them.

The **agent definition's allowance** is the first: every frontmatter value above
is a maximum, and a request that asks for a tool, model, workspace mode, limit,
or memory grant the definition does not declare fails preflight. `allowedModels`
is the one place a definition can hand that choice on, by admitting `inherit`
or `host`.

The **host ceiling** is the second. A host whose own mode restricts what it may
do (a read-only review mode, say) must be able to bound what it delegates, or
delegation becomes a way around the mode. `SubagentRequest.ceiling` states that
bound in this runtime's vocabulary — workspace modes and tool names, never the
host's own mode names — and the effective allowance is the agent's allowance
intersected with it. An absent `ceiling`, or an absent sub-field, is no bound on
that axis. The compiled launch plan records the ceiling it applied.

Because the model-facing `subagent` tool builds its own requests, a host
registers the ceiling once instead of injecting a field:

```ts
import { registerDelegationCeilingProvider } from "@vegardx/pi-subagent/ceiling-provider";

const unregister = registerDelegationCeilingProvider(pi.events, () => ({
	workspaceModes: ["read-only"],
	tools: ["read", "grep", "find", "ls"],
}));
```

The tool consults the provider at every launch. Exactly one provider may be
registered; a second registration is refused. A refusal names the bound it hit:

```text
workspace mode exceeds host ceiling: worktree (host allows read-only)
tool exceeds host ceiling: write
```

## Package

The npm package ships compiled ESM and declarations:

```ts
import { createSubagentService } from "@vegardx/pi-subagent";
import piSubagentExtension from "@vegardx/pi-subagent/extension";
import { acquireSubagentService } from "@vegardx/pi-subagent/service-provider";
import { registerDelegationCeilingProvider } from "@vegardx/pi-subagent/ceiling-provider";
import { registerSessionModelProvider } from "@vegardx/pi-subagent/session-model-provider";
import { registerModelAdmissionProvider } from "@vegardx/pi-subagent/model-admission-provider";
```

The extension registers its lazy service provider on Pi's process-local event
bus. On first service acquisition it discovers named agents from
`<getAgentDir()>/agents/*.md` and, for trusted projects,
`<cwd>/.pi/agents/*.md`; project definitions override equal global names.
Trusted peer extensions can acquire that exact service instance through the
provider export. A consumer that ships its own agent definitions names their
absolute directories in `SubagentRequest.agentRoots`; those definitions resolve
under `package` scope ahead of discovery, so a definition's own templates always
win and a project or global agent of the same name cannot shadow one. With no consumer loaded, registration does not initialize
Gondolin or alter standalone subagent behavior.

Pi loads the declared extension from `dist/extension.js`. The supported release
line requires Pi `>=1.4.0 <2`, Node.js 23.6 or newer, and macOS Apple Silicon
with the qualified Gondolin/QEMU stack.

## Documentation

- [Glossary](docs/glossary.md)
- [Architecture](docs/architecture.md)
- [Contracts](docs/contracts.md)
- [Authority model](docs/authority.md)
- [Persistence and recovery](docs/persistence.md)
- [Failure taxonomy](docs/failures.md)
- [Threat model](docs/threat-model.md)
- [Acceptance inventory](docs/acceptance.md)
- [Implementation research](docs/research.md)
- [Research source ledger](docs/research-sources.md)
- [Implementation plan](docs/implementation-plan.md)
- [macOS arm64 Gondolin qualification](docs/qualification/gondolin-0.15.0-darwin-arm64.md)
- [Roadmap](docs/roadmap.md)

## Relationship to pi-workflow

[`pi-workflow`](https://github.com/vegardx/pi-workflow) consumes the registered
`SubagentService` through the typed service-provider export. It checks the exact
runtime contract before starting work and never creates, replaces, or shuts down
the physical execution service. Revision 7 adds the `vmMemoryCeiling` and
`workspaceBudgetRefusal` features and the `workspace-budget` failure code; a
consumer pinned to revision 6 must move to 7, because persisted state and the
feature set are not backwards compatible. Revision 10 adds `workspaceStartAt`,
so a consumer can require by name that work starts at a handoff. Release 0.18
adds `resumeAtHandoff` within revision 10: `resume(runId, { continueFromHandoff:
true, message })` continues a finished worktree run's session at its latest
handoff. Revision 11 raises the guest memory floor and default to 1 GiB, so a
plan or definition below it is refused and revision 10 state is not read.
Revision 12 reports the host's `capacity.maxSlots` so a consumer can cap
fan-out, adds `capacityWait` and the `capacity` failure code, and reports
`usageComplete: true` for attempts that ended before a model session existed.
Revision 13 adds `hostModelAdmission`: a definition may list `host` in
`allowedModels`, and the launch plan records `modelAdmission`.

## License

MIT
