// Only the server relay runs here. Capture the declaration bb would receive
// and supply both generations of create context and the host's replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BbPluginApi, PluginEnvironmentProviderDeclaration } from "@get-bb/plugin-sdk";
import { type CloneResource, cloneHostContract, providerInputsSchema } from "../src/clone/contract.ts";
import { registerCloneProvider } from "../src/clone/provider.ts";
import { Refusal } from "../src/kv.ts";

const approved = { folder: "/resolved", text: '{"bring":[{"as":"lib","path":"../lib"}],"setup":"prepare"}', hash: "a".repeat(64) };
const path = "/host/data/clones/env_sample-1/resolved";
const resource: CloneResource = {
  kind: "cow-clone", version: 1, path, branch: "topic/new",
  source: { path: approved.folder, as: null, head: "abc123", dirty: false, branched: true },
  bring: [], counts: { total: { entries: 2, chunks: 1, files: 0, excluded: 0, skipped: 0, ms: 1 }, parts: [] },
  helper: "fake", totalMs: 1, warnings: [], setups: 1, workspace: { folder: approved.folder, hash: approved.hash },
};
const made = { status: "created", path, resource, reused: false };
const explicit = {
  ...resource, path: "/clones/thr_example-2/explicit", branch: "topic/old", workspace: null, setups: 0,
  source: { ...resource.source, path: "/explicit", branched: false },
};

interface Registration {
  apiVersion?: number;
  id: string;
  inputs?: unknown;
  create(context: unknown): ReturnType<PluginEnvironmentProviderDeclaration["create"]>;
  remove(context: unknown): ReturnType<PluginEnvironmentProviderDeclaration["remove"]>;
}

function fixture() {
  const events: string[] = [];
  const calls: { method: string; input: unknown; options: { signal: AbortSignal } }[] = [];
  const notices: unknown[] = [];
  const registrations: Registration[] = [];
  const controller = new AbortController();
  const host = {
    async call(method: string, input: unknown, options: { signal: AbortSignal }) {
      events.push(method);
      calls.push({ method, input, options });
      return host.reply();
    },
    reply: (): unknown => made,
  };
  const bb = {
    pluginId: "sample",
    hosts: {
      experimental_client({ contract }: { contract: typeof cloneHostContract }) {
        assert.equal(contract, cloneHostContract);
        return { call: host.call };
      },
    },
    experimental_environments: { register(provider: Registration) { registrations.push(provider); } },
    sdk: { threads: { list: async () => { events.push("thread"); return [{ title: "Example" }]; } } },
  };
  const workspaces = {
    async folderOf(folder: string) { events.push(`folder ${folder}`); return approved.folder; },
    async approvedFor(folder: string) { events.push(`approved ${folder}`); return approved; },
    async forRemoval(folder: string | null) { events.push(`removal ${folder}`); return folder === null ? null : approved; },
    async noteHeld(notice: unknown) { notices.push(notice); },
  };
  registerCloneProvider(bb as BbPluginApi, workspaces);
  assert.equal(registrations.length, 1);
  const [provider] = registrations;
  const common = {
    host: { id: "machine" }, pathKey: "env_sample-1", signal: controller.signal,
    report: { step() {}, log() {} },
  };
  const v2 = {
    ...common, environment: { id: "env_sample", name: "Sample", projectId: "proj_sample" },
    inputs: { workspace: "/alias", bring: ["lib"] },
    async branchName() { events.push("branch"); return "topic/new"; },
    async setup(folder: string) { events.push(`setup ${folder}`); },
  };
  const v1 = {
    ...common, thread: { id: "thr_example" }, pathKey: "thr_example-2",
    inputs: { source: "/explicit" }, suggestedBranchName: "topic/old",
    async experimental_claimPath(folder: string) { events.push(`claim ${folder}`); return true; },
  };
  return { provider, host, workspaces, events, calls, notices, controller, v1, v2 };
}

test("v2 uses the approved file before asking for a branch and starts core setup once on the host path", async () => {
  const { provider, events, calls, v2 } = fixture();
  assert.equal(provider.apiVersion, 2);
  assert.equal(provider.id, "sample-clone");
  assert.equal(provider.inputs, providerInputsSchema);
  assert.ok(!("locate" in provider) && !("experimental_existingPath" in provider));
  assert.deepEqual(await provider.create(v2), { status: "created", path, ownsPath: true, mergeBaseBranch: "abc123", resource });
  assert.deepEqual(events, ["folder /alias", "approved /resolved", "branch", "clone_create", `setup ${path}`]);
  assert.equal(calls[0].options.signal, v2.signal);
  assert.deepEqual(calls, [{
    method: "clone_create",
    input: { pathKey: v2.pathKey, branch: "topic/new", inputs: null, workspace: { approved, pick: ["lib"] } },
    options: { hostId: "machine", signal: v2.signal, timeoutMs: 30 * 60 * 1000 },
  }]);
});

test("v2 sets up the same host path once per create for a fresh explicit clone and a retry", async () => {
  const { provider, host, events, calls, v1, v2 } = fixture();
  const context = {
    ...v2, inputs: { source: "/explicit" },
    suggestedBranchName: v1.suggestedBranchName, experimental_claimPath: v1.experimental_claimPath,
  };
  const clone = { ...explicit, path: "/host/data/clones/env_sample-1/explicit", branch: "topic/new" };
  for (const reused of [false, true]) {
    host.reply = () => ({ ...made, path: clone.path, resource: clone, reused });
    assert.deepEqual(await provider.create(context), { status: "created", path: clone.path, ownsPath: true, resource: clone });
    assert.deepEqual(events.splice(0), ["branch", "clone_create", `setup ${clone.path}`]);
    assert.deepEqual(calls.at(-1)?.input, {
      pathKey: v2.pathKey, branch: "topic/new", workspace: null,
      inputs: { source: "/explicit", bring: [], exclude: [], readOnly: [], includeSecrets: false },
    });
  }
});

test("v1 relays explicit inputs with the suggested branch and claims even an already completed clone for this key", async () => {
  const { provider, host, events, calls, v1 } = fixture();
  host.reply = () => ({ ...made, path: explicit.path, resource: explicit, reused: true });
  assert.deepEqual(await provider.create(v1), { status: "created", path: explicit.path, ownsPath: true, resource: explicit });
  assert.deepEqual(events, ["clone_create", `claim ${explicit.path}`]);
  assert.deepEqual(calls[0].input, {
    pathKey: v1.pathKey, branch: "topic/old", workspace: null,
    inputs: { source: "/explicit", bring: [], exclude: [], readOnly: [], includeSecrets: false },
  });
});

test("a workspace cannot supply its own commands or proceed after approval refusal", async () => {
  const { provider, workspaces, events, v2 } = fixture();
  const bad = await provider.create({ ...v2, inputs: { ...v2.inputs, setup: "extra" } });
  assert.equal(bad.status, "failed");
  assert.deepEqual(events, []);
  workspaces.approvedFor = async () => { throw new Refusal("not_approved", "No approval.", "Review it."); };
  assert.deepEqual(await provider.create(v2), { status: "failed", message: "No approval. Review it." });
  assert.deepEqual(events, ["folder /alias"]);
});

test("branch resolution failure never falls back to the v1 suggestion", async () => {
  const { provider, events, v1, v2 } = fixture();
  const result = await provider.create({ ...v1, ...v2, async branchName() { throw new Error("no branch"); } });
  assert.deepEqual(result, { status: "failed", message: "no branch" });
  assert.deepEqual(events, ["folder /alias", "approved /resolved"]);
});

test("a failed clone or invalid resource never starts setup", async () => {
  for (const reply of [{ status: "failed", message: "no clone" }, { ...made, resource: {} }]) {
    const { provider, host, events, v2 } = fixture();
    host.reply = () => reply;
    assert.equal((await provider.create(v2)).status, "failed");
    assert.deepEqual(events, ["folder /alias", "approved /resolved", "branch", "clone_create"]);
  }
});

test("failed setup does not retry with v1, and a v1 claim conflict is still refused", async () => {
  const { provider, events, v1, v2 } = fixture();
  const result = await provider.create({ ...v1, ...v2, async setup() { throw new Error("setup refused"); } });
  assert.deepEqual(result, { status: "failed", message: "setup refused" });
  assert.deepEqual(events, ["folder /alias", "approved /resolved", "branch", "clone_create"]);
  v1.experimental_claimPath = async () => false;
  assert.deepEqual(await provider.create(v1), { status: "failed", message: `${path} is already in use by another environment.` });
});

test("v1 claims and reports a completed clone when cancellation races the successful host reply", async () => {
  const { provider, controller, host, events, v1 } = fixture();
  host.reply = () => {
    controller.abort(new Error("cancelled"));
    return { ...made, path: explicit.path, resource: explicit };
  };
  assert.deepEqual(await provider.create(v1), { status: "created", path: explicit.path, ownsPath: true, resource: explicit });
  assert.deepEqual(events, ["clone_create", `claim ${explicit.path}`]);
});

test("v1 still propagates cancellation when the host reports failure", async () => {
  const { provider, controller, host, events, v1 } = fixture();
  const reason = new Error("cancelled");
  host.reply = () => {
    controller.abort(reason);
    return { status: "failed", message: "no clone" };
  };
  await assert.rejects(provider.create(v1), (error) => error === reason);
  assert.deepEqual(events, ["clone_create"]);
});

test("v2 cancellation while resolving the branch or awaiting the host propagates without setup or cleanup", async () => {
  for (const stage of ["branch", "host rejected", "host finished"]) {
    const { provider, controller, host, events, v2 } = fixture();
    const reason = new Error("cancelled");
    if (stage === "branch") v2.branchName = async () => { controller.abort(reason); return "late"; };
    else host.reply = () => {
      controller.abort(reason);
      if (stage === "host rejected") throw reason;
      return made;
    };
    await assert.rejects(provider.create(v2), (error) => error === reason);
    assert.deepEqual(events, ["folder /alias", "approved /resolved", ...(stage === "branch" ? [] : ["branch", "clone_create"])]);
  }
});

test("removal uses current approval and only the key, including held clones with no thread", async () => {
  const { provider, host, events, calls, notices, v2 } = fixture();
  const held = { id: "held_sample", path: "/held/sample", reasons: ["unsaved"] };
  host.reply = () => ({ status: "removed", existed: true, killed: 0, teardowns: [], held });
  const stale = { ...resource, workspace: { folder: approved.folder, hash: "b".repeat(64) } };
  assert.deepEqual(await provider.remove({ ...v2, hostId: "machine", path: "/ignored", resource: stale }), { status: "removed" });
  assert.deepEqual(events, ["removal /resolved", "clone_remove"]);
  assert.deepEqual(calls, [{
    method: "clone_remove", input: { pathKey: v2.pathKey, approved, label: { threadId: null, title: null } },
    options: { hostId: "machine", signal: v2.signal, timeoutMs: 60 * 60 * 1000 },
  }]);
  assert.deepEqual(notices, [{ id: held.id, reasons: held.reasons, threadId: null }]);
});

test("cleanup after an incomplete create needs no resource and preserves a thread label and removal failure", async () => {
  const { provider, host, events, calls, v1 } = fixture();
  const failed = { status: "failed", message: "removal failed" };
  host.reply = () => failed;
  const cleanup = { pathKey: v1.pathKey, path: null, resource: null, report: v1.report, signal: v1.signal };
  assert.equal((await provider.remove({ ...cleanup, hostId: null })).status, "failed");
  assert.deepEqual(events, []);
  assert.deepEqual(await provider.remove({ ...cleanup, hostId: "machine" }), failed);
  assert.deepEqual(events, ["removal null", "thread", "clone_remove"]);
  assert.deepEqual(calls[0].input, { pathKey: v1.pathKey, approved: null, label: { threadId: "thr_example", title: "Example" } });
});
