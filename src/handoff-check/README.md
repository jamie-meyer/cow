# Isolated local handoff fixture

No live entrypoint, runner or transport is included. Use one private fixture per
local Cow repository. The trusted harness owns the selection, preparation,
observations and in-memory history. The page can cancel a choice or submit a
signed envelope. Keep the runner, selection methods and observations off the page.

1. In the isolated page, call `const page = await createCheckKey()` from
   [intent.ts](intent.ts) in a WebCrypto context. Keep the private key there.
2. During trusted setup call `const { check, fingerprint } = await enrollCheck(page.key, repository, prepare)`
   from [the test helper](../../test/handoff-check-fixture.ts) with the public
   key. Use a stable nonzero lowercase SHA-256 digest identifying this one
   local repository. Omitting `prepare` gives the unavailable control.
3. From trusted Git data call `check.select({ commit, tree, testBlob, lockBlob })`.
   These are the full lowercase Git object IDs of the selected commit, its
   tree, `test/place.test.ts` and `package-lock.json`. Publish the returned
   view. Call `select` again on every refresh or context change, even back to
   the same commit. Use `select(null)` to clear the choice on teardown.
4. Load [Cow's CSS](../cow.css) and render the named
   [HandoffCheck](HandoffCheck.tsx) export with `view` and these `actions`.
   The private driver handles `cancel` and `submit` on the trusted side as
   shown below. Publish fresh views after each change. Never expose `check`
   to the browser.

   ```tsx
   // Trusted driver
   const cancel = (id: string) => publish(check.cancel(id));
   async function submit(envelope: Envelope) {
     const pending = check.submit(envelope);
     publish(check.read());
     publish(await pending);
   }

   // Page with only these two callbacks
   const sign = (target: Target) => page.sign(target, fingerprint);
   <HandoffCheck view={view} actions={{ sign, cancel, submit }} />
   ```

5. Choose **Review check**. Enter on the default Cancel or Escape cancels.
   Tab to **Sign and run once** and press Enter, or click it. Each retry
   requires another review. Never resubmit automatically.

## Trusted adapter

Implement [Prepare](check.ts) only in the lead's existing sandbox. Accept
only its pinned Cow repository. Export the exact commit into a fresh disposable
copy and independently verify all four Git IDs. Copy the already installed
dependency and preserve the existing sandbox restrictions. Return `actual`
with the observed identity plus the request's local scope, command and ID,
`runPlace()` and `dispose()`. Clean up partial preparations on rejection.
The fixture awaits disposal even for a mismatch or interrupted run.

`runPlace()` must start only `node --test test/place.test.ts` immediately
in that copy, with fixed arguments, no shell, no color and piped output.
Return `{ id, at, ms, code, signal, complete, stdout, stderr }` for that child.
Use the request ID, `Date.now()` at start, elapsed whole milliseconds through
close, actual exit code and signal (null when absent), and both complete UTF-8
streams. Throw or set `complete: false` for startup errors, interruptions,
timeouts or truncated capture. The fixture accepts only the 29-test Node 26
report with LF endings, at most 65,536 stdout code units and empty stderr. This is
evidence from a trusted observation. Repository code can itself print text.
