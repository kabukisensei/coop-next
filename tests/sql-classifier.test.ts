import test from "node:test";
import assert from "node:assert/strict";
import { classifySqlQuery, maskSqlLiterals } from "../packages/policy/src/index.ts";

const cap = (sql: string, env: "nonprod" | "production" = "production") =>
  classifySqlQuery(sql, env).effectiveCapability;

test("a comment marker inside a string or bracket does not hide the rest of the line", () => {
  assert.equal(cap("SELECT '--'; DROP TABLE dbo.x"), "prod_mutation");
  assert.equal(cap("SELECT '--'; DROP TABLE dbo.x", "nonprod"), "destructive");
  assert.equal(cap("SELECT [--], 1; DELETE FROM t"), "prod_mutation");
  assert.equal(cap("SELECT \"--\" AS c; UPDATE t SET a = 1"), "prod_mutation");
  assert.equal(cap("SELECT '/*'; DELETE FROM t; SELECT '*/'"), "prod_mutation");
  assert.equal(cap("SELECT N'it''s -- fine'; TRUNCATE TABLE t"), "prod_mutation");
});

test("SELECT ... INTO creates a table and is a write", () => {
  assert.equal(cap("SELECT * INTO dbo.copy FROM src", "nonprod"), "write_external");
  assert.equal(cap("WITH c AS (SELECT 1 AS a) SELECT a INTO #t FROM c", "nonprod"), "write_external");
});

test("a batch is a read only when every statement is a read", () => {
  assert.equal(cap("SELECT 1; SELECT 2;"), "read");
  assert.equal(cap("SELECT 1\nGO\nSELECT 2"), "read");
  assert.equal(cap("SELECT 1; WAITFOR DELAY '00:00:05'", "nonprod"), "write_external");
  assert.equal(cap("SELECT 1; USE other_db", "nonprod"), "write_external");
  assert.equal(cap("SELECT 1; DBCC FREEPROCCACHE", "nonprod"), "write_external");
});

test("keywords inside strings and quoted names are not statements", () => {
  assert.equal(cap("SELECT 'DROP TABLE x' AS note"), "read");
  assert.equal(cap("SELECT [Update], [Delete] FROM gold.audit"), "read");
  assert.equal(cap("SELECT * FROM t -- DROP TABLE t\nWHERE a = 1"), "read");
  assert.equal(cap("/* outer /* nested */ still comment */ SELECT 1"), "read");
});

test("an unterminated string, identifier or comment fails closed", () => {
  assert.equal(cap("SELECT 'open"), "prod_mutation");
  assert.equal(cap("SELECT [open", "nonprod"), "write_external");
  assert.equal(cap("SELECT 1 /* open /* nested */", "nonprod"), "write_external");
  assert.equal(maskSqlLiterals("SELECT 'a''b' -- c"), "SELECT ''  ");
});

test("a -- comment ends at a lone CR, a CRLF or an LF, as SQL Server ends it", () => {
  assert.equal(cap("SELECT 1 --x\rDELETE FROM t"), "prod_mutation");
  assert.equal(cap("SELECT 1 --x\rDELETE FROM t", "nonprod"), "write_external");
  assert.equal(cap("SELECT 1 --x\r\nDELETE FROM t"), "prod_mutation");
  assert.equal(cap("SELECT 1 --x\nDELETE FROM t"), "prod_mutation");
  assert.equal(cap("SELECT 1 --x\rDROP TABLE t", "nonprod"), "destructive");
  assert.equal(maskSqlLiterals("SELECT 1 --x\rSELECT 2"), "SELECT 1  \rSELECT 2");
  assert.equal(cap("SELECT 1 -- DROP TABLE t\rWHERE 1 = 1"), "read");
});

test("a CR inside a string literal or a block comment ends nothing", () => {
  assert.equal(cap("SELECT 'a --x\rDELETE FROM t' AS note"), "read");
  assert.equal(cap("SELECT 'a\r-- b'; DELETE FROM t"), "prod_mutation");
  assert.equal(cap("SELECT 1 /* --x\rDELETE FROM t */"), "read");
  assert.equal(cap("SELECT 1 /* --x\r */ DELETE FROM t"), "prod_mutation");
});
