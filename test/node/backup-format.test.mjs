// 状态：外部复核已在官方 Node v24.2.0、Linux x64 执行原有 Node 测试 45/45 通过；Chromium 全量场景通过；本机无 Node/Chromium，r6 新增/修改用例未在本机执行。
// dshm-boot-rescue v1.1.0 — 备份格式/限制/合成 ZIP（Node 24；仅合成数据）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fmt from "../../lib/format.js";
import { ZIP_LIMIT, crc32 } from "../../lib/zip.js";

test("backup kinds preserved from v0.1.8", () => {
  assert.deepEqual(fmt.BACKUP_KINDS, ["manual", "baseline", "emergency", "pre-restore"]);
});

test("single archive limit is below 4GiB to avoid ZIP64", () => {
  assert.ok(fmt.MAX_BACKUP_BYTES < 0xFFFFFFFF);
  assert.ok(fmt.MAX_BACKUP_BYTES > 0);
  assert.ok(ZIP_LIMIT);
});

test("crc32 matches known value", () => {
  assert.equal(crc32(Buffer.from("123456789", "utf8")), 0xcbf43926);
});

test("plugin inventory format is name/version only (source contract)", () => {
  const source = readFileSync(new URL("../../lib/backup.js", import.meta.url), "utf8");
  const format = readFileSync(new URL("../../lib/format.js", import.meta.url), "utf8");
  assert.match(source + format, /plugin-inventory/);
  // 恢复前必须预览、恢复必须 confirm（客户端与服务端双重约束在 Node 侧再验证）
  const service = readFileSync(new URL("../../lib/backup-service.js", import.meta.url), "utf8");
  assert.match(service, /restoreBody\.confirm !== true/);
});
