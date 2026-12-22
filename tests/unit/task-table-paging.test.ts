import assert from "node:assert/strict";
import test from "node:test";
import {
  clampPage,
  normalizePageSize,
  pageCountOf,
  pageInfoOf,
  pageSizeOptions,
  paginateRows,
} from "../../src/features/tasks/paging/model";

const rows = Array.from({ length: 23 }, (_, index) => `row-${index + 1}`);

test("页容量归一：合法整数 1..1000 保留，非法/越界回退 200", () => {
  assert.equal(normalizePageSize(10), 10);
  assert.equal(normalizePageSize(500), 500);
  assert.equal(normalizePageSize(1), 1);
  assert.equal(normalizePageSize(1000), 1000);
  assert.equal(normalizePageSize(0), 200);
  assert.equal(normalizePageSize(1001), 200);
  assert.equal(normalizePageSize(12.5), 200);
  assert.equal(normalizePageSize("10"), 200);
  assert.equal(normalizePageSize(undefined), 200);
  assert.equal(normalizePageSize(null, 50), 50);
});

test("页数与夹取：空集合 1 页；页码小于 1 或大于总页数被夹取", () => {
  assert.equal(pageCountOf(0, 10), 1);
  assert.equal(pageCountOf(23, 10), 3);
  assert.equal(pageCountOf(20, 10), 2);
  assert.equal(clampPage(0, 23, 10), 1);
  assert.equal(clampPage(-3, 23, 10), 1);
  assert.equal(clampPage(2, 23, 10), 2);
  assert.equal(clampPage(9, 23, 10), 3);
  assert.equal(clampPage(NaN, 23, 10), 1);
  assert.equal(clampPage(4, 0, 10), 1);
});

test("分页切片：只返回当前页；范围/上下页标志正确", () => {
  const first = paginateRows(rows, 1, 10);
  assert.equal(first.rows.length, 10);
  assert.equal(first.rows[0], "row-1");
  assert.equal(first.rows[9], "row-10");
  assert.deepEqual(first.info, {
    page: 1,
    pageCount: 3,
    pageSize: 10,
    total: 23,
    start: 1,
    end: 10,
    hasPrev: false,
    hasNext: true,
  });

  const last = paginateRows(rows, 3, 10);
  assert.deepEqual(last.rows, ["row-21", "row-22", "row-23"]);
  assert.equal(last.info.start, 21);
  assert.equal(last.info.end, 23);
  assert.equal(last.info.hasPrev, true);
  assert.equal(last.info.hasNext, false);
});

test("删除末页/筛选后页码自动夹取回退；空集合显示 0–0 与 1/1 页", () => {
  const shrunk = paginateRows(rows.slice(0, 11), 3, 10);
  assert.equal(shrunk.info.page, 2);
  assert.equal(shrunk.info.pageCount, 2);
  assert.deepEqual(shrunk.rows, ["row-11"]);
  assert.equal(shrunk.info.hasNext, false);

  const empty = paginateRows([], 5, 10);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.info.page, 1);
  assert.equal(empty.info.pageCount, 1);
  assert.equal(empty.info.start, 0);
  assert.equal(empty.info.end, 0);
  assert.equal(empty.info.hasPrev, false);
  assert.equal(empty.info.hasNext, false);
});

test("页容量变化后页码按新页数夹取", () => {
  const p = paginateRows(rows, 3, 20);
  assert.equal(p.info.pageCount, 2);
  assert.equal(p.info.page, 2);
  assert.equal(p.info.start, 21);
  assert.equal(p.info.end, 23);
  assert.equal(p.info.pageSize, 20);
  assert.equal(pageInfoOf(23, 1, "bad").pageSize, 200);
});

test("页容量选项包含默认集合与当前自定义值并升序", () => {
  assert.deepEqual(pageSizeOptions(200), [10, 20, 50, 100, 200, 500]);
  assert.deepEqual(pageSizeOptions(10), [10, 20, 50, 100, 200, 500]);
  assert.deepEqual(pageSizeOptions(30), [10, 20, 30, 50, 100, 200, 500]);
  assert.deepEqual(pageSizeOptions("bad"), [10, 20, 50, 100, 200, 500]);
});
