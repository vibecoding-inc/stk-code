import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM_DIR = path.resolve(HERE, "..", "..");
const PATCH_JS = path.join(WASM_DIR, "patch_js.py");
const REAL_FRAGMENTS = path.join(WASM_DIR, "fragments");

function withTempDir(fn) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), "stk-patch-js-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runPatchJs(fragmentsDir, targetFile) {
  try {
    let stdout = execFileSync("python3", [PATCH_JS, fragmentsDir, targetFile], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ""),
      stderr: String(err.stderr || ""),
    };
  }
}

test("patch_js.py applies all real wasm/fragments cleanly to an Emscripten 3.1.64 snippet", () => {
  withTempDir((dir) => {
    let target = path.join(dir, "supertuxkart.js");
    fs.writeFileSync(
      target,
      [
        "var shaders = GLctx.getAttachedShaders(GL.programs[program]);",
        "GL.preDrawHandleClientVertexAttribBindings(count);",
        "var opts=undefined;",
        "ws=new WebSocketConstructor(url,opts);",
      ].join("\n"),
      "utf8"
    );

    let res = runPatchJs(REAL_FRAGMENTS, target);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /applied 5 patch hunk\(s\) successfully/);

    let patched = fs.readFileSync(target, "utf8");
    assert.match(patched, /GLctx\.getAttachedShaders\(GL\.programs\[program\]\) \|\| \[\]/);
    assert.match(patched, /try \{\s*GL\.preDrawHandleClientVertexAttribBindings\(count\)/);
    assert.match(patched, /catch \(e\)/);
    assert.match(patched, /var opts=undefined;var parts = addr\.split\("\/"\);/);
    assert.match(patched, /if \(globalThis\.config\.ws_enabled\)/);
    assert.doesNotMatch(patched, /new WebSocketConstructor/);
  });
});

test("patch_js.py fails fast on unmatched regex, unknown mode, or empty fragment", () => {
  withTempDir((dir) => {
    let frags = path.join(dir, "frags");
    fs.mkdirSync(frags);
    let target = path.join(dir, "target.js");
    fs.writeFileSync(target, "var x = 1;\n", "utf8");

    // 1. Unmatched regex -> non-zero exit
    fs.writeFileSync(path.join(frags, "01_missing.js"), "/* REPLACE\nnot_found_symbol\n*/\nreplacement\n");
    let res1 = runPatchJs(frags, target);
    assert.notEqual(res1.status, 0);
    assert.match(res1.stderr, /regex did not match anything/);

    // 2. Unknown mode -> non-zero exit
    fs.writeFileSync(path.join(frags, "01_missing.js"), "/* BOGUS\nvar x = 1;\n*/\nreplacement\n");
    let res2 = runPatchJs(frags, target);
    assert.notEqual(res2.status, 0);
    assert.match(res2.stderr, /unknown patch mode/);

    // 3. Empty/invalid fragment -> non-zero exit
    fs.writeFileSync(path.join(frags, "01_missing.js"), "// no patch headers here\n");
    let res3 = runPatchJs(frags, target);
    assert.notEqual(res3.status, 0);
    assert.match(res3.stderr, /no valid patch hunks found/);

    // Target file remained untouched on all failures
    assert.equal(fs.readFileSync(target, "utf8"), "var x = 1;\n");
  });
});

test("patch_js.py preserves literal backslashes and supports DELETE in deterministic order", () => {
  withTempDir((dir) => {
    let frags = path.join(dir, "frags");
    fs.mkdirSync(frags);
    let target = path.join(dir, "target.js");
    fs.writeFileSync(target, "DROP_ME; KEEP_ME;\n", "utf8");

    fs.writeFileSync(
      path.join(frags, "01_delete.js"),
      "/* DELETE\nDROP_ME; \n*/\n\n"
    );
    fs.writeFileSync(
      path.join(frags, "02_replace.js"),
      "/* REPLACE\nKEEP_ME;\n*/\nconst re = /\\d+\\1/;\n"
    );

    let res = runPatchJs(frags, target);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(target, "utf8"), "const re = /\\d+\\1/;\n");
  });
});
