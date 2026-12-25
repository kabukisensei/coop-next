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

test("a statement that follows a SELECT without a semicolon is not hidden by it", () => {
  const nonRead = [
    "SELECT 1\nDISABLE TRIGGER ALL ON DATABASE",
    "SELECT 1\nENABLE TRIGGER ALL ON DATABASE",
    "SELECT 1\nRECEIVE TOP(100) * FROM dbo.q",
    "SELECT 1\nRECEIVE * FROM dbo.q",
    "SELECT a FROM t\nRECEIVE col FROM dbo.q",
    "SELECT 1\nUPDATETEXT dbo.docs.body @p 0 NULL 'x'",
    "SELECT 1\nWRITETEXT dbo.docs.body @p 'x'",
    "SELECT 1\nCHECKPOINT",
    "SELECT 1\nUSE other_db",
    "SELECT 1\nSEND ON CONVERSATION @h MESSAGE TYPE [m] (N'x')",
    "SELECT 1\nSEND ON CONVERSATION (@h)",
    "SELECT 1\nEND CONVERSATION @h",
    "SELECT 1\nEND CONVERSATION 'guid'",
    "SELECT 1\nMOVE CONVERSATION @h TO @g",
    "SELECT 1\nGET CONVERSATION GROUP @g FROM dbo.q",
    "SELECT 1\nADD SENSITIVITY CLASSIFICATION TO dbo.t.c WITH (LABEL = 'x')",
    "SELECT 1\nWAITFOR DELAY '00:00:05'",
    "SELECT 1\nSETUSER 'someone'",
    "SELECT 1\nTHROW 50000, 'x', 1",
    "SELECT 1\nSET NOCOUNT ON",
    "SELECT 1\nRENAME OBJECT dbo.a TO b",
    "SELECT * FROM OPENQUERY([x], 'DELETE FROM dbo.t')",
    "SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;', 'DELETE FROM dbo.t')",
    "SELECT * FROM OPENDATASOURCE('SQLNCLI', 'Data Source=x').db.dbo.t",
    "SELECT NEXT VALUE FOR dbo.seq",
    "SELECT a, NEXT /* c */ VALUE\nFOR dbo.seq AS n FROM t",
  ];
  for (const sql of nonRead) {
    assert.equal(cap(sql, "nonprod"), "write_external", sql);
    assert.equal(cap(sql), "prod_mutation", sql);
  }
});

test("a GO line splits batches before strings and comments are read, as the batch tools split them", () => {
  assert.equal(cap("SELECT 1\nGO 1\nsp_executesql N'DELETE FROM dbo.t'", "nonprod"), "write_external");
  assert.equal(cap("SELECT 1\nGO 2\nsp_executesql N'DELETE FROM dbo.t'"), "prod_mutation");
  assert.equal(cap("SELECT 1 /*\nGO\nDELETE FROM dbo.t -- */", "nonprod"), "write_external");
  assert.equal(cap("SELECT 1 /*\nGO\nDELETE FROM dbo.t -- */"), "prod_mutation");
  assert.equal(cap("SELECT 1 /*\nGO\nDROP TABLE dbo.t -- */", "nonprod"), "destructive");
  assert.equal(cap("SELECT 'a\ngo\nb' AS s", "nonprod"), "write_external");
  assert.equal(cap("SELECT 1\nGO 3\nSELECT 2\r\nGO\r\nSELECT 3"), "read");
});

test("ordinary reads stay reads", () => {
  const reads = [
    "SELECT CASE WHEN a IS NULL THEN 'none' WHEN a > 1 THEN 'many' ELSE 'one' END AS kind FROM dbo.t",
    "SELECT CASE x WHEN 1 THEN 'a' END [k], CASE WHEN 1 = 1 THEN 2 END k2 FROM t",
    "SELECT [Update], [Delete], [Use], [Checkpoint], [End] AS [Receive], \"Send\" FROM gold.audit AS [Insert]",
    "SELECT 'USE x; CHECKPOINT; RECEIVE * FROM q' AS note, N'WAITFOR' AS w",
    "WITH c AS (SELECT a, ROW_NUMBER() OVER (PARTITION BY b ORDER BY d DESC) AS rn FROM t) SELECT * FROM c WHERE rn = 1",
    "WITH a AS (SELECT 1 AS x), b AS (SELECT x FROM a) SELECT x FROM b",
    "SELECT SUM(v) OVER (ORDER BY d ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) running FROM t",
    "SELECT a FROM t1 UNION ALL SELECT a FROM t2 UNION SELECT a FROM t3 EXCEPT SELECT a FROM t4",
    "-- header\nSELECT a /* inline */ FROM t -- trailing\n/* block\nGO inside */",
    "SELECT o.id, c.name customer FROM dbo.orders o LEFT OUTER JOIN dbo.customers c ON c.id = o.cid INNER JOIN x y ON y.a = o.a WHERE o.d BETWEEN '2020-01-01' AND '2021-01-01'",
    "SELECT TOP (10) PERCENT a, COUNT(DISTINCT b) AS n FROM t WITH (NOLOCK) GROUP BY a HAVING COUNT(*) > 1 ORDER BY n DESC",
    "SELECT a FROM t ORDER BY a OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
    "SELECT a, b FROM t FOR JSON PATH, ROOT('r')",
    "SELECT CAST(d AS datetime2) AT TIME ZONE 'UTC' AS d_utc, CONVERT(varchar(10), d, 120) d2, TRY_CONVERT(int, s) i FROM t",
    "SELECT s.name, o.name FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id",
    "SELECT x.* FROM t x CROSS APPLY dbo.f(x.id) y WHERE EXISTS (SELECT 1 FROM u WHERE u.id = x.id)",
    "SELECT STRING_AGG(a, ',') WITHIN GROUP (ORDER BY a) FROM t",
    "SELECT * FROM t PIVOT (SUM(v) FOR k IN ([a], [b])) p",
    "SELECT value FROM OPENJSON(@j)",
    "SELECT @n = COUNT(*) FROM #tmp WHERE name LIKE N'%a%' AND a IN (1, 2) AND b <> -1.5e3",
    "SELECT a FROM t FOR SYSTEM_TIME AS OF '2024-01-01' x",
    "SELECT 1 AS a; SELECT 2 b\nSELECT 3",
  ];
  for (const sql of reads) assert.equal(cap(sql), "read", sql);
});
