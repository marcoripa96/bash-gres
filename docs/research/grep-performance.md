# Fast grep over many blobs in PostgreSQL

Research notes for `grep()` (`lib/core/grep.ts`). Date: 2026-12-09.

Labels used throughout:

- **[Source]**: stated by the cited primary source (PostgreSQL docs or source code, a project's own docs or code, or the author's design write-up).
- **[Measured]**: an experiment run for this note on the bench database (details below).
- **[Inference]**: my own reasoning, not stated by a source.

PostgreSQL source links point at `REL_18_STABLE`. The bench server runs 18.7.

## Bench setup for the [Measured] numbers

- Server: PostgreSQL 18.7 in Docker on `due` (12 cores).
- Data: workspace `bench-grep`, 24,410 blobs holding 135 MB of text (62 MB after pglz compression). 20,000 of the blobs are pglz-compressed and TOASTed.
- Table size: the `fs_blobs` heap is 12 MB, 177 MB including TOAST and indexes. A second workspace, `bench-other`, adds 20,000 small blobs.
- Pattern: `rex` occurs in exactly 20,000 of the 24,410 bench-grep blobs, on 1,513,720 lines. `qqqzzz` occurs nowhere and is used to force a full scan.
- Method: plain `psql` with `\timing` on warm caches. Every run is a single sample, so read differences under about 15% as noise.
- Session: connected as superuser, so RLS was bypassed. Parallel runs set `parallel_setup_cost = 0` and `min_parallel_table_scan_size = 0` in the session.
- Limits: all writes went to temp tables. The scripts are not part of the repo.

---

## Summary: recommendations ranked by payoff and effort

| # | Recommendation | Expected payoff | Effort |
|---|---|---|---|
| 1 | **Make the full-scan branch able to run in parallel.** Today it cannot, because the statement carries a `set_config` CTE. | About 3x on the scan cases: `LIKE` 516 → 163 ms, full scan 816 → 233 ms, `-c` 923 → 281 ms with 6 workers [Measured] | Medium |
| 2 | **Drop the `count(*) OVER ()` window from `SPLIT_LINES`** whenever the phantom last line cannot change the answer, and correct for it with a constant instead. | `-c` 1.48 s → 0.83 s on one core [Measured]; about 0.28 s combined with #1 | Low |
| 3 | **Use `strpos`/`LIKE` for literal patterns, never a regex**, and do not use `regexp_count`/`regexp_matches` for per-line counting. | `regexp_count(content,'(?n)^.*rex')` costs 2.7 s, against 0.83 s for split + `strpos` [Measured] | None (confirms the current design) |
| 4 | **Cache per-blob grep results keyed by `(blob hash, pattern, flags)`.** Blobs are immutable and shared across versions. | Repeat greps skip most of the content read; the number depends on the workload [Inference] | Medium |
| 5 | **Recompress existing blobs to lz4** with a rewrite, not `ALTER … SET COMPRESSION` alone. | Full scan 510 → 369 ms; detoast cost about 230 → 80 ms per 135 MB [Measured] | Low (a data migration) |
| 6 | **Let the trigram index serve RLS roles** through a `SECURITY DEFINER` probe function owned by a `BYPASSRLS` role that applies the workspace filter itself. | Rare patterns under RLS drop from a full scan to a few ms [Inference, from the planner source] | Medium; needs a privileged role at setup |
| 7 | Store per-blob newline offsets (`int4[]`) and a line count, computed once per blob. | Enables `-n` from match positions and `-c -v` without a split; `width_bucket` binary search costs about 9 ms for 24k lookups [Measured]. Pure SQL has no cheap "all match positions" function, so the big payoff needs native code [Inference] | Medium to high |
| 8 | PGroonga, ParadeDB, zoekt-style positional index, or per-line rows. | Not recommended for now; reasons in §3 and §5 | High |

**Correctness finding (verify before relying on whole-content tests).**
- What PostgreSQL does [Source]: in newline-sensitive mode only `.` and bracket expressions using `^` stop at newlines. `\D` and `\W` "will match a newline regardless of this mode" ([docs §9.7.3.6](https://www.postgresql.org/docs/current/functions-matching.html#POSIX-MATCHING-RULES)).
- What I measured: `E'a\nb' ~ '(?n)a\sb'`, `'(?n)a[[:space:]]b'`, `'(?n)a\Wb'` and `'(?n)a\Db'` all return **true**, while `'(?n)a[^x]b'` returns false.
- Why it matters for grep [Inference]: `grep-pattern.ts` maps grep's `\s`/`\W` straight to ARE's `\s`/`\W`. It also claims "`.` and negated brackets never cross a newline, whether the subject is a line or a whole file". Paths that test the whole content can therefore report files where no single line matches:
  - `-l` / `-L`;
  - `-c` with `-m 1`;
  - the trigram probe.

  The fix would map `\s` to `[^\S\n]`-style brackets, or reject newline-matching classes on the whole-content path.
- Same family of issue for the regex rewrites in §2 [Measured]: `\A` and `\Z` anchor to the whole string, not to each line.

### Recommendation 1 in detail: parallel full scans

What blocks a parallel plan today:

1. **The `set_config` CTE.**
   - `runGrep` uses `withReadOnlyWorkspace`, which wraps the statement in `_ws AS MATERIALIZED (SELECT set_config(...))` (`lib/core/filesystem/base/state.ts`).
   - `set_config` has `proparallel = 'u'` [Measured, `pg_proc`].
   - "The query uses any function marked PARALLEL UNSAFE" prevents any parallel plan for the whole query [Source: [when-can-parallel-query-be-used](https://www.postgresql.org/docs/current/when-can-parallel-query-be-used.html)].
   - Reproduced [Measured]: the same `LIKE` count gets `Gather`, 2 workers, 250 ms without the CTE. With the CTE it gets a plain `Seq Scan` at 590 ms.
   - Fix: run grep in an explicit transaction whose first statement sets the GUCs, which `runInWorkspace` already does for writes. The cost is BEGIN/COMMIT round trips, small next to a 200+ ms scan [Inference].
   - The RLS policy uses `current_setting`, which is parallel safe (`proparallel = 's'`) [Measured]. Workers receive the leader's GUC state (`SerializeGUCState` / `RestoreGUCState` in [parallel.c L388, L1528](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/transam/parallel.c#L388)) [Source]. A `SET LOCAL app.workspace_id` therefore reaches the workers [Inference from source].

2. **The planner rarely chooses a parallel plan for `fs_blobs`.** Two causes:
   - **Workers are sized from the main heap only.** `compute_parallel_worker` sizes workers by `heap_pages` against `min_parallel_table_scan_size` (default 8 MB), one more worker per 3x of size ([allpaths.c L4468](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/optimizer/path/allpaths.c#L4468)) [Source]. Content lives in TOAST, so the heap is 12 MB for 135 MB of text, and the default plan gets at most 1 worker [Inference from source + Measured sizes].
     - Fix: set `ALTER TABLE fs_blobs SET (parallel_workers = N)`. "If not set, the system will determine a value based on the relation size" [Source: [CREATE TABLE](https://www.postgresql.org/docs/current/sql-createtable.html)].
   - **Matching cost is invisible to the planner.** The planner charges `LIKE` and detoasting as ordinary operator costs (`textlike` has the default cost of 1 for internal functions [Source: [CREATE FUNCTION, COST](https://www.postgresql.org/docs/current/sql-createfunction.html)]). The 1000-unit `parallel_setup_cost` then looks expensive next to a 12 MB heap.
     - Fix: lower `parallel_setup_cost` with `SET LOCAL` in the grep transaction [Inference].

3. **Plan shape: keep the per-blob work below the Gather.**
   - **Avoid correlated subplans.** "Plan nodes that reference a correlated SubPlan" and "Scans of common table expressions" are always parallel restricted [Source: [parallel-safety](https://www.postgresql.org/docs/current/parallel-safety.html)].
     - The planner treats lateral references from a subquery as `PARAM_EXEC` params, which are parallel restricted ([clauses.c L943-950](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/optimizer/util/clauses.c#L943)) [Source].
     - Measured: a `CROSS JOIN LATERAL (SELECT count(*) FROM string_to_table(b.content, …))` always ran *above* the Gather, so the leader did all the splitting (906 ms, no gain).
     - Measured: the same work as a function RTE, `FROM fs_blobs b, string_to_table(b.content, E'\n') l(line) … GROUP BY b.hash`, ran inside the workers (`Partial HashAggregate`), 949 → 289 ms.
   - **CTEs are fine if the Gather sits inside them.** A `MATERIALIZED` CTE can contain its own Gather (measured `CTE x -> Gather -> Parallel Seq Scan`). The `row_security_active` and `to_regclass` one-time filters stay parallel safe [Measured].
   - **Visibility join.** `DISTINCT ON` over `fs_entries ⨝ version_ancestors`, hash-joined to `fs_blobs` and filtered by `LIKE`, ran as a parallel scan of `fs_blobs` with the visible set hashed per worker: 751 → 516 ms [Measured].
     - A plain hash join builds the inner side "in full by every cooperating process", unlike a parallel hash [Source: [parallel-plans](https://www.postgresql.org/docs/current/parallel-plans.html)].
     - With that much visible-set work per worker, this query gained less than the bare scan did [Inference].
   - **Bad row estimates.** The pattern-estimate problem the code already works around shows up here too [Measured]. With `LIKE '%rex%'` estimated at 1 row, the planner picked a nested loop that ran 18 s, against 0.75 s for a hash join. The parallel rewrite must keep the planner off estimate-driven nested loops.

4. **When parallelism does not help** [Inference]:
   - Lines mode with a small `LIMIT` and a common pattern. The serial path-order scan already stops early, while a parallel hash join produces unsorted rows that need a Sort before the LIMIT.
   - Parallel pays off for `-l`, `-L`, `-c`, and for rare patterns that force a full scan.

---

## 1. Parallel query

### What the sources say

- **When parallel plans are not generated** [Source: [when-can-parallel-query-be-used](https://www.postgresql.org/docs/current/when-can-parallel-query-be-used.html)]:
  - `max_parallel_workers_per_gather` is 0.
  - The query writes data or locks rows, including inside a CTE.
  - "The query might be suspended during execution": `DECLARE CURSOR` and PL/pgSQL `FOR x IN query LOOP` never use a parallel plan.
  - The query uses a `PARALLEL UNSAFE` function ("user-defined functions are marked PARALLEL UNSAFE by default").
  - The query runs inside another parallel query.
- **When a Gather runs with no workers** [Source: same page]:
  - No worker slots are free under `max_worker_processes` / `max_parallel_workers`.
  - The client sends an Execute message with a non-zero fetch count, which "can only occur when using a client that does not rely on libpq".
  - [Inference] Check that postgres.js / `pg` do not use a row limit on grep's statement. Neither does by default, unless a cursor/stream API is used.
- **`LIMIT`** is not on the list [Source: same page]. A LIMIT does not forbid a parallel plan, but it changes costing [Inference].
- **Always parallel restricted** (allowed only above the Gather) [Source: [parallel-safety](https://www.postgresql.org/docs/current/parallel-safety.html)]:
  - CTE scans;
  - temp table scans;
  - most foreign scans;
  - "Plan nodes that reference a correlated SubPlan".
- **Function labels.** Functions must be `PARALLEL UNSAFE` if they "make persistent changes to settings" [Source: same page]. That is why `set_config` is unsafe.
- **Parallel safety of the functions grep uses** [Measured, `pg_proc.proparallel`]:

| Function | proparallel |
|---|---|
| `textlike` (`~~`), `texticlike` (`~~*`), `textregexeq` (`~`), `texticregexeq` (`~*`) | `s` |
| `strpos`, `position`, `string_to_table`, `regexp_count`, `regexp_matches`, `regexp_instr`, `regexp_like`, `octet_length`, `current_setting`, `row_security_active`, `to_regclass` | `s` |
| `set_config` | `u` |

- **Worker count** [Source: [allpaths.c `compute_parallel_worker`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/optimizer/path/allpaths.c#L4468)]: the `parallel_workers` reloption wins. Otherwise it is 0 below `min_parallel_table_scan_size`, then one worker more per 3x of heap pages, capped by `max_parallel_workers_per_gather`.
- **How a parallel seq scan divides the work** [Source: [parallel-plans](https://www.postgresql.org/docs/current/parallel-plans.html)]:
  - "the table's blocks will be divided into ranges and shared among the cooperating processes".
  - PG 14 began "allocating blocks in groups to parallel workers" [Source: [PG 14 release notes](https://www.postgresql.org/docs/release/14.0/)].
- **Parallel aggregation** uses `Partial Aggregate` / `Finalize Aggregate`. It is not supported when an aggregate uses `DISTINCT` or `ORDER BY` [Source: [parallel-plans](https://www.postgresql.org/docs/current/parallel-plans.html)].
- **Leader role.** The leader "must also read all of the tuples generated by the workers", so it does little scanning when many tuples come back [Source: [how-parallel-query-works](https://www.postgresql.org/docs/current/how-parallel-query-works.html)].
  - [Inference] Aggregate per blob in the workers (count, or bool for `-l`). Do not ship line rows through the Gather.

### Measured worker scaling

Times in ms, warm.

| Workers | `LIKE '%rex%'` count (20k hits) | `LIKE '%qqqzzz%'` (full scan) | `-c` via function RTE + `strpos` |
|---|---|---|---|
| 0 | 516 | 816 | 923 |
| 1 | 319 | 484 | 563 |
| 2 | 245 | 354 | 428 |
| 4 | 204 | 280 | 339 |
| 6 | 163 | 233 | 281 |
| 8 | 164 | 241 | 301 |

[Inference] Scaling flattens past 4–6 workers. Part of the reason is that the scan also evaluates `LIKE` on the other workspace's rows: the planner ordered `content ~~ …` before `workspace_id = …` in the filter. On a multi-tenant table a seq scan reads every tenant's blobs, so the scan's cost follows table size, not workspace size. A parallel index scan on `fs_blobs_pkey (workspace_id, hash)` would scope it. Btree supports parallel index scans, gated by `min_parallel_index_scan_size` [Source: [runtime-config-query](https://www.postgresql.org/docs/current/runtime-config-query.html)].

### PL/pgSQL and SECURITY DEFINER functions

PG 14 "Allow[s] plpgsql's `RETURN QUERY` to execute its query using parallelism" [Source: [PG 14 release notes](https://www.postgresql.org/docs/release/14.0/); `exec_prepare_plan(..., CURSOR_OPT_PARALLEL_OK)` at [pl_exec.c L3605](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/pl/plpgsql/src/pl_exec.c#L3605)]. So a function wrapper (see §4) does not by itself rule out parallelism. The *calling* statement is serial if the function is `PARALLEL UNSAFE`, which is the default; the inner `RETURN QUERY` still plans in parallel [Inference from source].

---

## 2. Faster per-line counting in SQL

### Measured costs

Serial, 24,410 blobs, pattern `rex`. Every method returned the same total, 1,513,720.

| Method | Time |
|---|---|
| Current `SPLIT_LINES` (`string_to_table … WITH ORDINALITY` + `count(*) OVER ()` + `strpos`) | 1,477 ms |
| Same without the window (`string_to_table` + `strpos`) | 832 ms |
| `unnest(string_to_array(content, E'\n'))` + `strpos` | 1,307 ms |
| `regexp_count(content, '(?n)^.*rex')` | 2,712 ms |
| `regexp_count(content, '(?n)^.*?rex')` | 2,413 ms |
| `regexp_matches(content, '(?n)^.*rex', 'g')`, rows counted | 2,987 ms |
| `regexp_count(content, 'rex')` (occurrences, not lines) | 5,033 ms |
| Per-line rows in a temp table, `strpos` + `GROUP BY` | 530 ms (`LIKE`: 445 ms, `~`: 1,475 ms); table is 2.0 M rows, 271 MB |
| `string_to_table` with `line ~ '(?n)rex'` instead of `strpos` | 1,633 ms |

Plain scans with no line split, for scale (`fs_blobs`, serial):
- `LIKE` with 20k hits: 516–660 ms.
- `LIKE` with no hit (full read): 816 ms.

**Takeaways:**

1. **The window function costs about 45% of `-c`** [Measured]. Grep's phantom-line rule ("a final newline ends the last line") can be enforced without it:
   - `string_to_table('', E'\n')` returns 0 rows and `string_to_table(E'a\n', E'\n')` returns 2 [Measured]. The only extra piece is a final `''` after a trailing newline.
   - That piece is selected only when `(pattern matches '') XOR invert` [Inference].
   - The pattern side is a constant: compute it once with `'' ~ are`, or in JS.
   - When it is false, as for every pattern containing a required character, the plain split is exact for `-c`, `-l`/`-L` and plain line output.
   - When it is true, subtract 1 from the count where the content ends in `E'\n'`.
   - Context output (`-A`/`-B`) can still print the phantom line, so keep the window there, or use `max(n)` and filter `n < last OR line <> ''` [Inference].
2. **PostgreSQL regex is the slow part.** Counting lines through `regexp_count` with a line-anchored rewrite is 3x slower than split + `strpos`, and even split + `~` is 2x slower than split + `strpos` [Measured].
   - `strpos` uses a Boyer-Moore-Horspool search ([varlena.c L66](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/varlena.c#L66)) [Source].
   - [Inference] Keep `strpos` for literals. For regexes, prefilter whole content (`content ~ re`) before splitting. The current `mayMatch` CASE already does this.
3. **`regexp_count` with `'(?n)^.*(?:P)'` gives the right line count for most patterns, but not all** [Measured]. Over 8 strings × 12 patterns, it differed from the split-and-test reference in two cases:
   - **Empty-matching patterns** (`x*`, `^`, `$`, `^$`, `.*`, `(?:)`) on content ending with `\n`, or on `''`: it counts one extra line.
     - The docs say `^` matches "the empty string after … a newline" in newline-sensitive mode [Source: [functions-matching §9.7.3.6](https://www.postgresql.org/docs/current/functions-matching.html#POSIX-MATCHING-RULES)], so `^` also matches at end of string after the final newline [Inference consistent with measurement].
   - **`\A` / `\Z`**: these "continue to match beginning or end of string *only*" [Source: same], so a whole-content count differs from per-line semantics.
   - `regexp_matches(..., 'g')` behaves the same way, and is slower.
   - **What the docs do not specify** [Source: [functions-matching §9.7.3.1](https://www.postgresql.org/docs/current/functions-matching.html)]: they state no overlap or empty-match rule for `regexp_count`. They only say it "counts the number of places where a POSIX regular expression pattern matches a string".
   - Non-overlapping counting is what makes `^.*P` count one per line [Inference + Measured agreement on 1,513,720].
4. **Counting newlines before match positions** needs every match position. In pure SQL the only routes are:
   - `regexp_instr(s, re, 1, N)`, which restarts the search for each N, so it is quadratic [Inference];
   - a `regexp_matches` loop, which returns no positions.

   Not worth it without native code. With stored newline offsets (§5), mapping a position to a line is a binary search via `width_bucket(pos, offsets_array)`, which is a binary search in [arrayfuncs.c L6731ff](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/arrayfuncs.c#L6731) [Source]. 24k lookups took 9 ms [Measured].
5. **Per-line `LIKE` via `position`/`strpos`** is what the code already does. `LIKE '%x%'` on per-line rows was slightly faster than `strpos` (445 vs 530 ms) [Measured, single sample].

### Regex semantics relevant to these rewrites

All [Source: [functions-matching](https://www.postgresql.org/docs/current/functions-matching.html)]:

- **Newline-sensitive mode** (`n`, or the embedded `(?n)`): `.` and bracket expressions using `^` never match newline. `^`/`$` also match after/before a newline. `\A`/`\Z` match only at string ends. `\D` and `\W` match a newline in any mode.
- **Embedded options** "can appear only at the start of an ARE", so the `(?n)` prefix must stay first, and wrapping user patterns in `(?:…)` must go after it.
- **Partial modes:** `p` affects `.` and brackets but not `^`/`$`; `w` does the reverse.
- **Safety:** "regular expressions can be contrived that take arbitrary amounts of time and memory … it is advisable to impose a statement timeout". `LIKE` is "safer to use with possibly-hostile pattern sources".

### TOAST and compression

- **Measured on temp copies with forced recompression** (`content || ''`):

| Storage | Size (heap + TOAST) | Detoast only (`octet_length(content \|\| '')`) | `LIKE` full scan | `strpos` full scan |
|---|---|---|---|---|
| pglz | 72 MB | 330–341 ms | 510 ms | 420 ms |
| lz4 | 101 MB | 183 ms | 369 ms | 244 ms |
| EXTERNAL (uncompressed) | 145 MB | 99 ms | 295 ms | 184 ms |

- **Why an earlier lz4 test can show no change** [Source: [ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html)]: `SET COMPRESSION` "does not cause the table to be rewritten". With `INSERT ... SELECT`, "values from the source table are not necessarily detoasted, so any previously compressed data may retain its existing compression method".
  - Reproduced [Measured]: the first copy without `|| ''` stayed pglz in all three tables, at 72 MB each.
  - Check with `pg_column_compression(content)`.
  - [Inference] If the earlier lz4 test was done that way, the blobs never changed format.
- **`EXTERNAL`** "will make substring operations on wide text … faster" [Source: [TOAST](https://www.postgresql.org/docs/current/storage-toast.html)]. That benefit is for `substr`, not for full matching.
- [Inference] `strpos` beats `LIKE` by about 25–35% on full scans of the same data, so for the full-scan `-l` path, `strpos(content, lit) > 0` is the faster literal test. The `LIKE` form is needed only where the trigram index must match the operator.

---

## 3. Index structures

| System | Exact substring? | Exact regex? | Line numbers / positions | Postgres extension? |
|---|---|---|---|---|
| pg_trgm GIN | Candidate filter + recheck | Candidate filter + recheck | No | Yes (contrib) |
| pg_bigm | Recheck, except single-bigram keywords | No regex support | No | Yes |
| PGroonga | Index-exact under Groonga normalization (LIKE still rechecked) | Only literal / `\A lit` / `lit \z` use the index | Byte offsets, no lines | Yes, PG 12–18; not crash safe by default |
| ParadeDB pg_search | Phrase on fixed ngram with positions | Per token only | Byte offsets, no lines | Yes, PG 15+, AGPL |
| zoekt | Positional trigrams + content check | Filter + Go regexp | Yes, stored newline offsets | No |
| Code Search (Cox) | Filter + grep | Filter + grep | Counted during grep | No |
| Blackbird | Sparse grams + verification | Filter + verification | Ranges from verification | No |
| livegrep | Suffix array | Suffix-array ranges + RE2 per line | Counted from content | No |

Details per system follow.

**pg_trgm** [Source]:
- GIN/GiST support `LIKE`, `ILIKE`, `~`, `~*`. "a pattern with no extractable trigrams will degenerate to a full-index scan" ([pgtrgm](https://www.postgresql.org/docs/current/pgtrgm.html)).
- Results are always rechecked: `gin_trgm_triconsistent` sets `*recheck = true` ([trgm_gin.c](https://github.com/postgres/postgres/blob/master/contrib/pg_trgm/trgm_gin.c)). The regex NFA is "lossy" and "false positives are removed via recheck" ([trgm_regexp.c](https://github.com/postgres/postgres/blob/master/contrib/pg_trgm/trgm_regexp.c)).
- Third-party reference (Hexops, PG 13): 9.7 M files, 82 GiB of text, about 19 GiB GIN index. 52% of 19,936 queries ran under 500 ms and 99% under 30 s. Slow queries correlated with "Rows Removed by Index Recheck" ([devlog](https://devlog.hexops.org/2021/postgres-regex-search-over-10000-github-repositories/)).
- [Inference] For a pattern in 82% of files, no trigram index can help: every candidate must be read. That makes this a scan-speed problem (§1, §2), not an index problem.

**pg_bigm** [Source: [docs](https://github.com/pgbigm/pg_bigm/blob/master/docs/pg_bigm_en.md), [bigm_gin.c](https://github.com/pgbigm/pg_bigm/blob/master/bigm_gin.c)]:
- 2-gram GIN index; indexes `LIKE` only, with no regex index.
- `pg_bigm.enable_recheck` (default on) "must be enabled if you want to obtain the correct search result".
- The recheck is skipped only when "only one bigram was extracted, no duplicates were removed, and the pattern contains neither space characters nor unescaped '_'".
- Its advantage over pg_trgm is 1–2 character keywords, rated "Fast" vs "Slow"; the docs give no timings.
- No function in its SQL scripts is marked `LEAKPROOF` (grep of the install scripts).
- PostgreSQL License.

**PGroonga** [Source]:
- The overview says it "works without Recheck" ([overview](https://pgroonga.github.io/overview/)). But `LIKE` via the index sets `xs_recheck` because `%%` matches normalized text ([like](https://pgroonga.github.io/reference/operators/like.html); `pgroonga.c`).
- The regex operator `&~` uses Onigmo (Ruby syntax) on normalized text. Only "some simple patterns" use the index; the rest are a sequential scan inside Groonga ([&~](https://pgroonga.github.io/reference/operators/regular-expression-v2.html)). Groonga lists the indexable forms as a literal, `\Aliteral` and `literal\z` ([groonga regex](https://groonga.org/docs/reference/regular_expression.html)).
- Positions: `pgroonga_match_positions_byte` returns `{offset,length}` byte pairs for keywords, not regexes ([docs](https://pgroonga.github.io/reference/functions/pgroonga-match-positions-byte.html)).
- "not crash safe": a crash during an update may require `REINDEX`. The experimental `pgroonga_crash_safer` uses Groonga's own WAL ([crash-safe](https://pgroonga.github.io/reference/crash-safe.html)).
- Its operator functions are declared `LEAKPROOF` ([pgroonga.sql](https://github.com/pgroonga/pgroonga/blob/6d34940b56d0188b0e53ea5d1419b4c7521d380d/data/pgroonga.sql)), so its index stays usable under RLS.
- Benchmark on English Wikipedia (about 5.3 M rows, about 33 GiB; old versions, PG 9.6): about 39 GB index vs 7.6 GB for pg_trgm. Query "animation" took about 173 ms vs about 44 s with pg_trgm ([benchmark](https://pgroonga.github.io/reference/pgroonga-versus-textsearch-and-pg-trgm.html)).

**ParadeDB pg_search** [Source]:
- Regex is token-level: Rust `regex`, no lazy quantifiers or `\b` ([regex](https://www.paradedb.com/docs/reference/full-text/regex)).
- Exact substring needs an ngram tokenizer with min = max and `positions=true`, queried as a phrase ([ngrams](https://www.paradedb.com/docs/reference/tokenizers/available-tokenizers/ngrams)).
- `pdb.snippet_positions` returns byte offsets ([highlight](https://www.paradedb.com/docs/reference/full-text/highlight)).
- AGPL-3.0 ([repo](https://github.com/paradedb/paradedb)).
- PG 15+; needs `shared_preload_libraries` ([PGXN](https://pgxn.org/dist/pg_search/0.23.3/pg_search/README.html)).
- The docs report no benchmark numbers.

**zoekt** [Source: [design.md](https://github.com/sourcegraph/zoekt/blob/main/doc/design.md), source at `d3b208e`]:
- Trigram postings store byte offsets. A substring query intersects two trigrams' postings and checks "that they are found at the right distance apart", then confirms against content ([matchiter.go](https://github.com/sourcegraph/zoekt/blob/d3b208e5cdb0eb319522b29b777a8bd14905731d/index/matchiter.go)).
- A regex becomes a superset trigram tree, then Go regexp runs on the candidates ([matchtree.go](https://github.com/sourcegraph/zoekt/blob/d3b208e5cdb0eb319522b29b777a8bd14905731d/index/matchtree.go)).
- Line numbers come from per-file newline offsets stored at index time and searched by binary search ([write.go](https://github.com/sourcegraph/zoekt/blob/d3b208e5cdb0eb319522b29b777a8bd14905731d/index/write.go), [contentprovider.go](https://github.com/sourcegraph/zoekt/blob/d3b208e5cdb0eb319522b29b777a8bd14905731d/index/contentprovider.go)).
- Sizes: index "about 3x the corpus size" (2x offsets + 1x content); RAM about 1.2x corpus; uint32 offsets cap a shard at about 1 GB.

**Russ Cox / Google Code Search** [Source: [regexp4](https://swtch.com/~rsc/regexp/regexp4.html), [codesearch](https://github.com/google/codesearch)]:
- Each regex gets `emptyable`/`exact`/`prefix`/`suffix`/`match` sets, turned into an AND/OR trigram query. The index yields "a set of candidate documents", then "the full regular expression search" runs on them.
- Postings hold file IDs only ([index/read.go](https://github.com/google/codesearch/blob/74a12a911a79b901d1158c48d011b2da1b090fc9/index/read.go)). Line numbers are counted during the grep pass ([regexp/match.go](https://github.com/google/codesearch/blob/74a12a911a79b901d1158c48d011b2da1b090fc9/regexp/match.go)).
- Numbers: Linux 3.1.3 is 420 MB with a 77 MB index. `hello world` narrowed 36,972 files to 25, taking 0.01 s vs 1.96 s brute force.

**GitHub Blackbird** [Source: [GitHub blog, 2023-02-06](https://github.blog/2023-02-06-the-technology-behind-githubs-new-code-search/)]:
- Trigrams gave too many false positives at their scale; follow masks "saturate too quickly". They use sparse grams (variable length, chosen by bigram weights).
- Candidates are checked "to validate matches and detect ranges".
- Corpus: 115 TB, about 28 TB unique, about 25 TB index. Ingest about 120k docs/s. p99 about 100 ms per shard, about 640 QPS per 64-core host. Their ripgrep estimate is about 0.6 GB/s/core.

**livegrep** [Source: [blog](https://blog.nelhage.com/2015/02/regular-expression-search-with-suffix-arrays/), [README](https://github.com/livegrep/livegrep/blob/master/README.md)]:
- Suffix array over line-deduplicated source. Regex pieces map to suffix-array ranges, and RE2 verifies on the containing line (found with `memchr`). Line numbers are counted from content.
- Index "usually 3-5x the size of the indexed text", memory-mapped.

**[Inference] What applies here:**
- Every production code-search system keeps a verification step and makes it cheap. None answers arbitrary regexes exactly from the index alone.
- No Postgres extension I found offers a positional character-n-gram index matching PG ARE semantics.
- PGroonga comes closest for literals, but changes semantics (normalization, Ruby regex), weakens crash safety, and adds a large index (about 5x pg_trgm in its own benchmark).
- For the case asked about (pattern in about 80% of files), an index cannot beat reading the matching files. The wins are in §1 (cores), §2 (cheaper per-line work) and caching (§5).
- The pieces worth borrowing are zoekt's stored newline offsets (§5) and Cox's query construction. pg_trgm's regex support already implements a form of the latter.

---

## 4. RLS and leakproof

### Why the trigram index is skipped under RLS

- **What the planner does** [Source]:
  - `match_clause_to_index` rejects a clause when `!restriction_is_securely_promotable(rinfo, index->rel)` ([indxpath.c L2603-2608](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/optimizer/path/indxpath.c#L2603)).
  - That test passes only if the clause's `security_level <= rel->baserestrict_min_security` or the clause is leakproof ([restrictinfo.c L416-434](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/optimizer/util/restrictinfo.c#L416)).
  - The docs state it directly: "an index scan cannot be selected for queries on security barrier views (or tables with row-level security policies) if an operator used in the WHERE clause is associated with the operator family of the index, but its underlying function is not marked LEAKPROOF" ([rules-privileges](https://www.postgresql.org/docs/current/rules-privileges.html)).
- **Catalog flags** [Measured, `pg_proc.proleakproof`]:
  - Not leakproof: `textlike`, `texticlike`, `textregexeq`, `texticregexeq`, `strpos`, `string_to_table`, the `regexp_*` functions.
  - Leakproof: `texteq`, `byteaeq`.
- **Effect on grep** [Inference]: the policy's `workspace_id = current_setting(...)` can still be an index qual on the first column. The pattern cannot, so the "probe" reads every blob of the workspace, which is why `grep.ts` turns it off under `row_security_active`.

### Options

1. **`security_barrier` view.**
   - Does not help: the same leakproof rule applies, and such views "may perform far worse" ([rules-privileges](https://www.postgresql.org/docs/current/rules-privileges.html)) [Source].
   - RLS already provides the barrier behaviour: policy expressions are "evaluated for each row prior to any conditions or functions coming from the user's query", except leakproof ones ([ddl-rowsecurity](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)) [Source].

2. **`SECURITY DEFINER` function that applies the workspace filter itself.** The most practical safe option [Inference].
   - What the docs say [Source]:
     - A `SECURITY DEFINER` function runs "with the privileges of the user that owns it" ([CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html)).
     - Superusers and `BYPASSRLS` roles "always bypass" RLS; table owners bypass it unless `FORCE ROW LEVEL SECURITY` is set ([ddl-rowsecurity](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)). `setup()` sets FORCE, so the owner must be a `BYPASSRLS` role, or FORCE must be dropped for the owner.
   - How it would work [Inference]:
     - The function, e.g. `grep_probe(pattern text, limit int) RETURNS SETOF bytea`, reads `current_setting('app.workspace_id')` itself and runs `WHERE workspace_id = that AND content LIKE pattern`. Inside, no RLS applies, so the trigram index is usable.
     - The function scopes rows by the same GUC the policy trusts, so it reveals nothing the policy would not.
     - It returns only blob hashes; the caller then joins them back through RLS-protected `fs_entries`/`fs_blobs`.
   - Hygiene the docs require [Source: CREATE FUNCTION, "Writing SECURITY DEFINER Functions Safely"]:
     - `SET search_path = <schema>, pg_temp`;
     - `REVOKE ALL … FROM PUBLIC`, then grant execute to the app role, in one transaction.
   - Cost [Inference]: a PL/pgSQL `RETURN QUERY` can still plan its query in parallel (PG 14+, §1). A SQL `SECURITY DEFINER` function is not inlined, so the planner sees it as opaque with a default 1000-row estimate (`ROWS`). The function must be marked `PARALLEL SAFE` or the outer statement turns serial.
   - Caveat [Inference]: this does not stop an attacker who can set `app.workspace_id` arbitrarily, but neither does the existing policy. The trust model is unchanged.

3. **Marking a wrapper `LEAKPROOF`.**
   - "This option can only be set by the superuser" [Source: [CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html)].
   - For the index to use it, the wrapper must be the function behind an operator in the index's operator class. That means a custom opclass, a copy of `gin_trgm_ops` with the new operator at the LIKE strategy, and an index on that opclass [Inference].
   - The wrapper is only truly leakproof if it can never raise an error that depends on row data in any argument position. `textlike` raises "LIKE pattern must not end with escape character" depending on the *pattern* argument ([like_match.c L162-164](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/like_match.c#L162)) [Source].
     - An attacker who passes the protected `content` as the pattern learns whether some invisible row ends in a backslash [Inference].
     - The docs' definition excludes exactly this: "a function which throws an error message for some argument values but not others … is not leakproof" [Source].
   - A safe wrapper would have to swallow errors, which needs PL/pgSQL with an exception block: slow and not inlinable. It would also have to accept no attacker-chosen pattern from table data, which the type system cannot enforce [Inference].
   - Timing is also a channel for regexes: "regular expressions can be contrived that take arbitrary amounts of time" [Source: functions-matching]. The docs treat covert channels as out of scope even for barrier views ([rules-privileges](https://www.postgresql.org/docs/current/rules-privileges.html)) [Source].

4. **`ALTER FUNCTION texticlike LEAKPROOF`** (or `textlike`, `textregexeq`).
   - Needs superuser [Source: as above].
   - Unsafe for the reason above: both functions raise data-dependent errors on their pattern argument (`textregexeq`: "invalid regular expression: %s", [regexp.c L223](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/regexp.c#L223)), and any role could call `'x' ILIKE content` over RLS-hidden rows [Inference from source].
   - Operational risk [Inference]: pg_dump does not dump built-in catalog objects, so the change silently disappears after dump/restore or `pg_upgrade`. It also affects every database user and every RLS table, not just `fs_blobs`.
   - Not recommended.

5. **Run grep's probe as a role without RLS.** For example, an instance option that uses an owner connection without FORCE for the probe statement only.
   - Equivalent to option 2 but moves trust into the application [Inference].

---

## 5. Other structural approaches

- **Per-line rows (`fs_blob_lines(hash, n, line)`)** [Measured on a temp table]:
  - Size: 2.02 M rows, 271 MB, twice the content.
  - `-c` with `strpos`: 530 ms serial (445 ms with `LIKE`), against 832 ms for split-on-the-fly.
  - Rare-pattern full scan: 287 ms, against 184–244 ms for `strpos` over uncompressed or lz4 blobs.
  - [Inference] Gains are modest. Write cost and storage double, and every blob write fans out to about 80 rows on this data. A per-line trigram index would give exact line hits, but its index size grows with rows.
  - Not worth it unless line-level index hits on *rare* patterns become the bottleneck, which they are not (a few ms today).
- **Precomputed line-offset arrays** (`int4[]` of newline byte offsets per blob):
  - Measured: 19 MB for this corpus, built in 1.3 s.
  - `width_bucket(pos, offsets)` gives a line number by binary search: 24,410 lookups in 9 ms.
  - Same idea as zoekt's `newLinesIndices` [Source, §3].
  - [Inference] They pay off only with match *positions*. PG has no cheap "all match positions" SRF (`regexp_instr` with N restarts), so in pure SQL this helps:
    - `-b` byte offsets;
    - `-c -v` (total lines minus matching lines);
    - reading only a window of lines around a known position via `substr` on `EXTERNAL` storage ([TOAST](https://www.postgresql.org/docs/current/storage-toast.html): "fetch only the required parts").
  - The big win, `-n` without a split, needs a C function or an app-side pass.
- **Materialized line counts** (`line_count int` per blob) [Inference]:
  - Cheap to compute at write time.
  - Gives `-c -v` as `line_count - matching`, `wc -l` for free, and an exact "file has no lines" test.
  - Small payoff for the grep cases measured here.
- **Caching per-blob results** [Inference]:
  - `fs_blobs` rows are content-addressed by `(workspace_id, hash)` and never change, and versions share blobs. A cache keyed by `(workspace_id, hash, pattern, flags) → (matches bool, match_count int, maybe line numbers int4[])` never needs invalidation, only eviction.
  - Repeated agent greps (the common case: the same pattern across versions or after small edits) would read only new blobs.
  - Cost: a write path during a read (it must be an unlogged or separate table, written outside RLS-scoped read-only handles), plus an eviction policy.
  - Simpler variant: an app-side LRU keyed the same way.
- **Smaller content to scan** [Inference]: the per-byte cost is dominated by detoast plus matching (§2 TOAST table). lz4 cuts the detoast share by about 60% (330 → 183 ms per 135 MB). Uncompressed `EXTERNAL` cuts it further but doubles TOAST size.

---

## Sources

- **PostgreSQL docs:**
  - [when-can-parallel-query-be-used](https://www.postgresql.org/docs/current/when-can-parallel-query-be-used.html)
  - [parallel-safety](https://www.postgresql.org/docs/current/parallel-safety.html)
  - [parallel-plans](https://www.postgresql.org/docs/current/parallel-plans.html)
  - [how-parallel-query-works](https://www.postgresql.org/docs/current/how-parallel-query-works.html)
  - [runtime-config-query](https://www.postgresql.org/docs/current/runtime-config-query.html)
  - [CREATE TABLE](https://www.postgresql.org/docs/current/sql-createtable.html)
  - [ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html)
  - [CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html)
  - [ddl-rowsecurity](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
  - [rules-privileges](https://www.postgresql.org/docs/current/rules-privileges.html)
  - [functions-matching](https://www.postgresql.org/docs/current/functions-matching.html)
  - [storage-toast](https://www.postgresql.org/docs/current/storage-toast.html)
  - [pgtrgm](https://www.postgresql.org/docs/current/pgtrgm.html)
  - [PG 14 release notes](https://www.postgresql.org/docs/release/14.0/)
- **PostgreSQL source** (`REL_18_STABLE`):
  - `optimizer/path/allpaths.c`
  - `optimizer/path/indxpath.c`
  - `optimizer/util/restrictinfo.c`
  - `optimizer/util/clauses.c`
  - `access/transam/parallel.c`
  - `pl/plpgsql/src/pl_exec.c`
  - `utils/adt/like_match.c`
  - `utils/adt/regexp.c`
  - `utils/adt/varlena.c`
  - `utils/adt/arrayfuncs.c`
  - `contrib/pg_trgm/trgm_gin.c`
  - `contrib/pg_trgm/trgm_regexp.c`
- **Other systems:** the links are in §3.
