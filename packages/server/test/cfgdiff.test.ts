import { test } from "node:test";
import * as assert from "node:assert";

import { decodeText, diffCfg, parseCfg, valuesEqual } from "../src/admin/cfgdiff.js";

/**
 * 这份用例集与 agent 的 `CfgDiffTest.java` **语义一一对应**：
 * 两边算出来的键级差异必须一样，否则管理台预览与客户端日志会互相打脸。
 */

test("CfgDiff：嵌套大括号段，同名键靠段路径区分", () => {
  const before = ["general {", "  B:enabled=true", "  I:size=4", "}", "extra {", "  I:size=8", "}"].join("\n");
  const after = ["general {", "  B:enabled=false", "  I:size=4", "}", "extra {", "  I:size=8", "}"].join("\n");
  const d = diffCfg(before, after);
  assert.equal(d.text, true);
  assert.equal(d.changes.length, 1);
  assert.equal(d.changes[0].key, "general.enabled");
  assert.equal(d.changes[0].before, "true");
  assert.equal(d.changes[0].after, "false");
});

test("CfgDiff：方括号段头与点号段路径", () => {
  const before = ["[general]", "B:foo=true", "[general.client]", "I:x=1"];
  const after = ["[general]", "B:foo=true", "[general.client]", "I:x=2"];
  const d = diffCfg(before.join("\n"), after.join("\n"));
  assert.equal(d.changes.length, 1);
  assert.equal(d.changes[0].section, "general.client");
  assert.equal(d.changes[0].before, "1");
  assert.equal(d.changes[0].after, "2");
});

test("CfgDiff：带引号的键名要脱掉引号", () => {
  const before = '"bucketName"=old';
  const after = '"bucketName"=new';
  const d = diffCfg(before, after);
  assert.equal(d.changes.length, 1);
  assert.equal(d.changes[0].key, "bucketName");
  assert.equal(d.changes[0].before, "old");
  assert.equal(d.changes[0].after, "new");
});

test("CfgDiff：S: 多行列表逐项比较", () => {
  const before = ["S:items <", "  a", "  b", ">"].join("\n");
  const after = ["S:items <", "  a", "  c", ">"].join("\n");
  const d = diffCfg(before, after);
  assert.equal(d.changes.length, 1);
  assert.equal(d.changes[0].before, "<a\nb>");
  assert.equal(d.changes[0].after, "<a\nc>");
});

test("CfgDiff：多行列表顺序不同算差异（不是集合）", () => {
  const before = "S:items <\na\nb\n>";
  const after = "S:items <\nb\na\n>";
  assert.equal(diffCfg(before, after).changes.length, 1);
});

test("CfgDiff：浮点按 1e-6 相对误差，1.0 与 1.0000001 视为相同", () => {
  assert.equal(valuesEqual("1.0", "1.0000001"), true);
  assert.equal(valuesEqual("1.0", "0.5"), false);
  // 相对误差判据：1e6 与 1e6+1 只差 1e-6，仍在容差内
  assert.equal(valuesEqual("1000000", "1000001"), true);
  // 差到 2e-6 就不算相等
  assert.equal(valuesEqual("1000000", "1000002"), false);
});

test("CfgDiff：布尔只与 0/1 互等，2 不等于 true", () => {
  assert.equal(valuesEqual("true", "1"), true);
  assert.equal(valuesEqual("false", "0"), true);
  assert.equal(valuesEqual("2", "true"), false);
  assert.equal(valuesEqual("2", "1"), false);
});

test("CfgDiff：类型前缀不参与比较（B:true 与 true 等价）", () => {
  const before = "B:allow=true";
  const after = "allow=true";
  assert.equal(diffCfg(before, after).changes.length, 0);
});

test("CfgDiff：二进制 / 非 UTF-8 不解码", () => {
  assert.equal(decodeText(Buffer.from([0x61, 0x00, 0x62])), null);
  // GBK 的「中文」不是合法 UTF-8
  assert.equal(decodeText(Buffer.from([0xd6, 0xd0, 0xce, 0xc4])), null);
  assert.equal(decodeText(Buffer.from("ok", "utf-8")), "ok");
  assert.equal(decodeText(Buffer.alloc(0)), "");
});

test("CfgDiff：注释与空行不算条目", () => {
  const text = ["# 注释", "// 也是注释", "", "I:x=1"].join("\n");
  const entries = parseCfg(text);
  assert.equal(entries?.length, 1);
  assert.equal(entries?.[0].name, "x");
});

test("CfgDiff：输出顺序按新文件出现顺序", () => {
  const before = ["b=2", "a=1", "c=3"].join("\n");
  const after = ["c=30", "a=10", "b=20"].join("\n");
  const d = diffCfg(before, after);
  assert.deepEqual(d.changes.map((c) => c.key), ["c", "a", "b"]);
});

test("CfgDiff：新增/删除的键不算改写（那是整文件差异）", () => {
  const d = diffCfg("a=1", "a=1\nb=2");
  assert.equal(d.changes.length, 0);
  assert.equal(d.beforeEntries, 1);
  assert.equal(d.afterEntries, 2);
});

test("CfgDiff：段内同名键用 段.键 展示", () => {
  const before = ["[a]", "V=x", "[b]", "V=x"].join("\n");
  const after = ["[a]", "V=y", "[b]", "V=x"].join("\n");
  const d = diffCfg(before, after);
  assert.equal(d.changes.length, 1);
  assert.equal(d.changes[0].key, "a.V");
});
