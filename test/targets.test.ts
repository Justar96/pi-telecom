/**
 * targets — which files a tool call names: every edit grammar omp has, how much of a file a `read`
 * showed, and the paths a shell command mentions. Pure.
 */
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { editedFiles, editTargets, readShown, shellPaths, shellText } from "../src/targets.ts";

const OPEN = "@@" + ":open";
const FIND = "@@" + ":find";

test("editTargets: pi's path, and each of omp's edit grammars", () => {
	assert.deepEqual(editTargets({ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] }), ["src/a.ts"]);
	assert.deepEqual(editTargets({ path: "a.py", edits: [{ op: "update", rename: "b.py", diff: "" }] }), ["a.py", "b.py"]);
	// `path` is what omp took a TOML table in the body for.
	const sloppy = `${OPEN} src/a.toml\n${FIND}\n[dependencies]\n${OPEN} "b c.ts"\n${FIND}\nx\n\\${OPEN} not-a-file`;
	assert.deepEqual(editTargets({ input: sloppy, path: "dependencies" }), ["src/a.toml", "b c.ts"]);
	const patch = "*** Begin Patch\n*** Add File: new.txt\n+x\n*** Update File: src/app.py\n*** Move to: src/main.py\n@@\n *** Delete File: context.txt\n*** Delete File: old.txt\n*** End Patch";
	assert.deepEqual(editTargets({ input: patch }), ["new.txt", "src/app.py", "src/main.py", "old.txt"]);
	assert.deepEqual(editTargets({ input: '[greet.py#A1B2]\nPUT 1.=1:\n+[x#ABCD]\nMV "b c.py"\n[old.py#3C4D]\nREM' }), ["greet.py", "b c.py", "old.py"]);
	assert.deepEqual(editTargets({ input: "# src/jobs.ts\n- rename x\n# src/server.ts\n- drop y" }), ["src/jobs.ts", "src/server.ts"]);
	assert.deepEqual(editTargets({ path: "local://plan.md", content: "x" }), [], "not a file of the project");
	assert.deepEqual(editTargets({ input: "nothing known" }), []);
	assert.deepEqual(editTargets(null), []);
});

test("editedFiles: omp's per-file results, those that failed left out; pi's one path", () => {
	const several = { perFileResults: [{ path: "/r/a.ts", diff: "+x" }, { path: "/r/b.ts", isError: true, errorText: "no match" }] };
	assert.deepEqual(editedFiles({ input: "" }, several, true).map((f) => f.path), ["/r/a.ts"], "written though the call failed");
	assert.deepEqual(editedFiles({ path: "a.ts" }, { patch: "" }, false).map((f) => f.path), ["a.ts"]);
	assert.deepEqual(editedFiles({ path: "a.ts" }, undefined, true), []);
});

test("readShown: the whole file, or which lines of it", () => {
	assert.deepEqual(readShown({ path: "a.ts" }, undefined), { path: "a.ts", lines: null });
	assert.deepEqual(readShown({ path: "a.ts", offset: 11, limit: 10 }, undefined)?.lines, [11, 20]);
	assert.deepEqual(readShown({ path: "a.ts" }, { truncation: { truncated: true, outputLines: 2000 } })?.lines, [1, 2000]);
	const omp = (sel?: string) => readShown({ path: `a.ts${sel ? `:${sel}` : ""}` }, { readTarget: { path: "a.ts", sel } });
	assert.deepEqual(omp(), { path: "a.ts", lines: null });
	assert.deepEqual(omp("50-100")?.lines, [50, 100]);
	assert.deepEqual(omp("50+10")?.lines, [50, 59]);
	assert.deepEqual(omp("50")?.lines, [50, 50]);
	assert.deepEqual(omp("raw")?.lines, null);
	assert.deepEqual(omp("5-16,960-973")?.lines, [1, 0], "not told apart: nothing counts as read");
	assert.equal(readShown({ path: "skill://x" }, undefined), null);
});

test("shellPaths: words, quoted strings, folders a command goes to, and variables it sets", () => {
	const at = (command: string) => shellPaths(command, resolve("/r"));
	assert.ok(at("sed -i 's/a/b/' src/x.ts").includes(resolve("/r/src/x.ts")));
	assert.ok(at("cd ../wt && python3 - <<'EOF'\np='crates/core/src/lib.rs'\nopen(p,'w').write(s)\nEOF").includes(resolve("/wt/crates/core/src/lib.rs")));
	assert.ok(at('B=$HOME/notes; echo hi >> "$B/today log.md"').includes(join(homedir(), "notes/today log.md")));
	assert.ok(at("cat > ~/x.txt <<EOF").includes(join(homedir(), "x.txt")));
	assert.ok(at('sh -c "touch src/new.ts"').includes(resolve("/r/src/new.ts")));
	assert.ok(at("prettier --write app/[id]/page.tsx").includes(resolve("/r/app/[id]/page.tsx")));
	assert.deepEqual(at("curl https://example.com/a.ts; ls -la; echo $UNSET/x.ts; rm src/*.ts"), []);
	const long = Array.from({ length: 3_000 }, (_, i) => `re.sub${i}`).join(" ");
	const paths = at(`${long} src/last.ts`);
	assert.ok(paths.length <= 400 && paths.includes(resolve("/r/src/last.ts")), "bounded, and a path before a dotted word");
	assert.equal(shellText("bash", { command: "ls" }), "ls");
	assert.equal(shellText("read", { path: "a" }), null);
	assert.equal(shellText("constructor", { command: "ls" }), null);
});
