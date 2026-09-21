import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// 실제 검사기를 공백·한글 경로에서 실행한다. 누락된 경로를 성공으로 넘기면 실패한다.
test("모듈 검사는 Windows와 URL 인코딩 경로에서 실제 파일을 검사한다", () => {
  const root = mkdtempSync(join(tmpdir(), "fire-lane graph 검사 "));
  mkdirSync(join(root, "tools"));
  mkdirSync(join(root, "web", "js"), { recursive:true });
  const checker = join(root, "tools", "js_graph_check.mjs");
  copyFileSync(new URL("../tools/js_graph_check.mjs", import.meta.url), checker);
  const source = join(root, "web", "js", "entry.js");
  writeFileSync(source, "export const value = 1;\n");
  const good = spawnSync(process.execPath, [checker], { encoding:"utf8" });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /1개 모듈/);
  writeFileSync(source, "export const value = {{{;\n");
  const bad = spawnSync(process.execPath, [checker], { encoding:"utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /문법/);
});
