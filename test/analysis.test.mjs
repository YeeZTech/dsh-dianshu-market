/**
 * lib/analysis.js 测试——CSV 解析、格式识别、列画像、SQLite 装载查询。
 * Tests for the analysis module: parsing, profiling, SQL loading.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  detectFormat, parseDelimited, sniffDelimiter, jsonToRows, jsonlToRows,
  profileColumns, inspectFile, loadToSqlite, runQuery, sanitizeIdent, fmtBytes,
} from "../lib/analysis.js";

test("parseDelimited：引号、转义引号、CRLF、BOM", () => {
  assert.deepEqual(parseDelimited('a,b\n1,"x,y""q"\n'), [["a", "b"], ["1", 'x,y"q']]);
  assert.deepEqual(parseDelimited('a,b\r\n1,2\r\n'), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(parseDelimited('\uFEFFa,b\n1,2'), [["a", "b"], ["1", "2"]]);
});

test("sniffDelimiter：制表符优先", () => {
  assert.equal(sniffDelimiter("a\tb\tc"), "\t");
  assert.equal(sniffDelimiter("a,b,c"), ",");
});

test("detectFormat：扩展名 + 内容嗅探", () => {
  assert.equal(detectFormat("x.csv"), "csv");
  assert.equal(detectFormat("x.tsv"), "tsv");
  assert.equal(detectFormat("x.json"), "json");
  assert.equal(detectFormat("x.jsonl"), "jsonl");
  assert.equal(detectFormat("x", '{"a":1}\n{"a":2}'), "jsonl");
  assert.equal(detectFormat("x", '{"a":1}'), "json");
  assert.equal(detectFormat("x", "a\tb\n1\t2"), "tsv");
  assert.equal(detectFormat("x", "a,b\n1,2"), "csv");
  assert.equal(detectFormat("x", "plain text"), "txt");
});

test("jsonToRows：键并集 + 嵌套 JSON 字符串化 + 标量数组", () => {
  assert.deepEqual(jsonToRows([{ a: 1, b: { c: 2 } }, { a: 2 }]).rows, [["a", "b"], ["1", '{"c":2}'], ["2", ""]]);
  assert.deepEqual(jsonToRows([1, 2]).rows, [["value"], ["1"], ["2"]]);
});

test("jsonlToRows：坏行跳过", () => {
  assert.deepEqual(jsonlToRows('{"a":1}\nbad line\n{"a":2}').rows, [["a"], ["1"], ["2"]]);
});

test("profileColumns：number 类型、空值、min/max、distinct 溢出", () => {
  const rows = [["n", "t"], ["1", "x"], ["2.5", ""], ["3", "y"], ["4", "z"]];
  const cols = profileColumns(rows);
  assert.equal(cols[0].type, "number");
  assert.equal(cols[0].min, 1);
  assert.equal(cols[0].max, 4);
  assert.equal(cols[1].nulls, 1);
  const big = [["v"], ...Array.from({ length: 60 }, (_, i) => [String(i)])];
  assert.equal(profileColumns(big)[0].distinct, "50+");
});

test("inspectFile：CSV 全链路", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-inspect-"));
  const f = path.join(dir, "orders.csv");
  fs.writeFileSync(f, 'id,amount\n1,10.5\n2,\n3,20\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const info = inspectFile(f);
  assert.equal(info.format, "csv");
  assert.equal(info.rowCount, 3);
  assert.equal(info.columns.length, 2);
  assert.equal(info.columns[1].nulls, 1);
});

test("sanitizeIdent / fmtBytes", () => {
  assert.equal(sanitizeIdent("订单 2024/x"), "订单_2024_x");
  assert.equal(sanitizeIdent("2024"), "_2024");
  assert.equal(fmtBytes(2097152), "2.00 MiB");
  assert.equal(fmtBytes(512), "512 B");
});

test("loadToSqlite + runQuery：CSV 装载后可 SQL 聚合", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sql-"));
  const f = path.join(dir, "sales.csv");
  fs.writeFileSync(f, "city,amount\nSH,100\nBJ,50\nSH,25\n");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { db, tables } = loadToSqlite([{ name: "sales", filePath: f }]);
  assert.equal(tables[0].rowCount, 3);
  const { rows } = runQuery(db, "SELECT city, SUM(CAST(amount AS REAL)) AS total FROM sales GROUP BY city ORDER BY total DESC");
  assert.deepEqual({ ...rows[0] }, { city: "SH", total: 125 });
  assert.throws(() => runQuery(db, "DROP TABLE sales"), /只读/);
  assert.throws(() => runQuery(db, "SELECT 1; SELECT 2"), /多条语句/);
  const capped = runQuery(db, "SELECT * FROM sales", { maxRows: 2 });
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.truncated, true);
  db.close();
});
