import { test } from "node:test";
import assert from "node:assert/strict";
import { ArchiveReader, MAX_OPEN_SHIFTS } from "../dist/audit/archive.js";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { decodeRecord, issue } from "../dist/records/codec.js";
import { decodeFrame, encodeFrame, LANE_HEADER_BYTES, readHeader } from "../dist/wire/frame.js";
import { concatenate } from "../dist/wire/bytes.js";
import { applicableFee } from "../dist/records/model.js";
import { ReportTotals } from "../dist/report/summary.js";
import { compareArchives } from "../dist/report/reconcile.js";
import { originRows } from "../dist/report/memo.js";

const till = { kind: "shift", station: "TERRACE", day: 20261210, tariff: 900, operator: "贺师傅" };
const haul = { kind: "shift", station: "TERRACE", day: 20261210, tariff: 1400, operator: "贺师傅" };
const amount = (ticket, plot, feeCents, extra = {}) => ({ kind: "job", ticket, plot, operation: "till",
  areaMilli: 1000, minutes: 30, feeCents, ...extra });

function audit(parts, width = 7, limit) {
  const input = concatenate(parts);
  const reader = new ArchiveReader(limit);
  const events = [];
  for (let offset = 0; offset < input.length; offset += width) {
    events.push(...reader.push(input.subarray(offset, offset + width)));
  }
  events.push(...reader.finish());
  return events;
}

function lane(machine, id, context, records = []) {
  const issuer = new ShiftIssuer(machine, context, id);
  return { issuer, parts: [issuer.start(3), ...records.map(value => issuer.write(value, 3))],
    seal: () => issuer.seal(3) };
}

test("同设备两条线路并行办理，各自编号、费率和封册互不替换", () => {
  const tilling = new ShiftIssuer(4, till, 1);
  const hauling = new ShiftIssuer(4, haul, 2);
  const parts = [
    tilling.start(3),
    hauling.start(3),
    tilling.write(amount("T-1", "P-10", 900), 3),
    hauling.write(amount("T-1", "P-20", 1400), 3),
    hauling.write({ kind: "void", ticket: "T-1", reason: "转运派单取消", previousSequence: 2 }, 3),
    hauling.seal(3),
    tilling.write({ kind: "correction", ticket: "T-1", plot: "P-10", operation: "till",
      areaMilli: 2000, minutes: 31, feeCents: 1800, reason: "补记面积", previousSequence: 2 }, 3),
    tilling.seal(3),
  ];
  const events = audit(parts);
  assert.deepEqual(events.map(e => [e.machine, e.lane, e.kind]),
    [[4, 2, "closed"], [4, 1, "closed"]]);
  const [hauled, tilled] = events;
  assert.deepEqual(hauled.bill.tickets.map(t => [t.ticket, t.voided !== null]),
    [["T-1", true]]);
  assert.equal(hauled.bill.totalCents, 0);
  assert.deepEqual(tilled.bill.tickets.map(t => [t.ticket, t.feeCents, t.voided]),
    [["T-1", 1800, null]]);
  assert.equal(tilled.bill.totalCents, 1800);
  assert.equal(events.filter(e => e.code && e.code !== "DUPLICATE_SHIFT").length, 0);
});

test("线路内的更正和撤销只引用本线路的现行记录", () => {
  const first = new ShiftIssuer(5, till, 1);
  const second = new ShiftIssuer(5, till, 2);
  const headOne = first.start(3);
  const headTwo = second.start(3);
  const one = first.write(amount("T-9", "P-30", 900), 3);
  const two = second.write(amount("T-9", "P-31", 900), 3);
  // 两条线路先签发的都是序号 2；线路二的更正不能落到线路一。
  const amended = second.write({ kind: "correction", ticket: "T-9", plot: "P-31", operation: "till",
    areaMilli: 1500, minutes: 40, feeCents: 1350, reason: "复核", previousSequence: 2 }, 3);
  const tailTwo = second.seal(3);
  const tailOne = first.seal(3);
  const events = audit([headOne, headTwo, one, two, amended, tailTwo, tailOne]);
  const oneClosed = events.find(e => e.kind === "closed" && e.lane === 1);
  const twoClosed = events.find(e => e.kind === "closed" && e.lane === 2);
  assert.equal(oneClosed.bill.tickets[0].feeCents, 900);
  assert.equal(twoClosed.bill.tickets[0].feeCents, 1350);
  assert.equal(twoClosed.bill.tickets[0].effective.sequence, 3);
  assert.equal(events.filter(e => e.kind === "notice").length, 0);
});

test("交叉引用另一线路的记录会被拒绝且隔离只在本线路", () => {
  const left = new ShiftIssuer(6, till, 1);
  const right = new ShiftIssuer(6, till, 2);
  const headLeft = left.start(3);
  const headRight = right.start(3);
  const leftJob = left.write(amount("T-7", "P-40", 900), 3);
  const rightJob = right.write(amount("T-7", "P-41", 900), 3);
  // 线路二用同一票号撤销序号 2 是合法的；线路一没有撤销自身记录。
  const rightVoid = right.write({ kind: "void", ticket: "T-7", reason: "退单", previousSequence: 2 }, 3);
  const rightSeal = right.seal(3);
  const leftSeal = left.seal(3);
  const [rightClosed, leftClosed] = audit([headLeft, headRight, leftJob, rightJob, rightVoid,
    rightSeal, leftSeal]).filter(e => e.kind === "closed");
  assert.equal(rightClosed.bill.totalCents, 0);
  assert.equal(leftClosed.bill.totalCents, 900);
  // 线路一的撤销不能指向线路二序号 3 的凭证
  const detached = new ShiftIssuer(6, till, 3);
  const detachedHead = detached.start(3);
  assert.throws(() => detached.write({ kind: "void", ticket: "T-7", reason: "误撤",
    previousSequence: 3 }, 3), { code: "VOID_REF" });
  assert.equal(detachedHead.length, LANE_HEADER_BYTES + decodeFrame(detachedHead).plain.length + 4);
});

test("已封线路立即入账，另一线路未封或格式错误不影响它", () => {
  const done = lane(7, 1, till, [amount("T-3", "P-50", 900)]);
  const pending = lane(7, 2, haul, [amount("T-3", "P-60", 1400)]);
  done.parts.push(done.seal());
  pending.parts.push(pending.issuer.seal(3));
  // 线路二后续再来一张重复起始凭证：线路二被替换、线路一仍计入。
  const restarted = new ShiftIssuer(7, haul, 2).start(3);
  const result = audit([...done.parts, ...pending.parts, restarted]);
  const totals = new ReportTotals();
  for (const event of result) {
    totals.accept(event);
  }
  const snapshot = totals.snapshot();
  assert.equal(snapshot.closedShifts, 2);
  assert.equal(snapshot.stations[0].cents, 2300);
  assert.equal(snapshot.warnings, 1);
  assert.equal(snapshot.diagnostics[0].code, "UNSEALED");
});

test("第 5 条线路收到容量提示，既有 4 条仍可完成", () => {
  const writers = Array.from({ length: 5 }, (_, index) => new ShiftIssuer(9, till, index + 1));
  const parts = writers.map(writer => writer.start(3));
  parts.push(writers[0].seal(3), writers[1].seal(3), writers[2].seal(3), writers[3].seal(3),
    writers[4].seal(3));
  const result = audit(parts, 4096, 4);
  assert.equal(result[0].code, "SHIFT_LIMIT");
  assert.equal(result[0].lane, 5);
  assert.equal(result.filter(e => e.kind === "closed").length, 4);
  assert.equal(result.filter(e => e.code === "NO_SHIFT").length, 1);
  assert.equal(result.filter(e => e.code === "UNSEALED").length, 0);
  assert.equal(audit(parts, 4096, 5).filter(e => e.kind === "closed").length, 5);
});

test("两条线路同时挂账只在同一线路多份封册时判歧义", () => {
  function both(extra = {}) {
    const a = new ShiftIssuer(11, till, 1);
    const b = new ShiftIssuer(11, haul, 2);
    return [
      a.start(3), b.start(3),
      a.write(amount("T-1", "P-70", 900, extra), 3),
      b.write(amount("T-1", "P-80", 1400, extra), 3),
      a.seal(3), b.seal(3),
    ];
  }
  const left = audit(both());
  const right = audit(both());
  const [tilling, hauling] = compareArchives(left, right);
  assert.equal(tilling.identity.lane, 1);
  assert.equal(tilling.decision, "exact");
  assert.equal(hauling.identity.lane, 2);
  assert.equal(hauling.decision, "exact");

  const amended = audit([
    ...(() => {
      const a = new ShiftIssuer(11, till, 1);
      const b = new ShiftIssuer(11, haul, 2);
      return [a.start(3), b.start(3), a.write(amount("T-1", "P-70", 900), 3),
        b.write(amount("T-1", "P-80", 1400), 3),
        a.write({ kind: "correction", ticket: "T-1", plot: "P-70", operation: "till",
          areaMilli: 2000, minutes: 44, feeCents: 1800, reason: "复核", previousSequence: 2 }, 3),
        a.seal(3), b.seal(3)];
    })(),
  ]);
  const [changedTill, unchangedHaul] = compareArchives(left, amended);
  assert.equal(changedTill.decision, "different-bill");
  assert.equal(unchangedHaul.decision, "exact");

  // 同一设备同一线路的两份不同封册：真正的歧义。
  const duplicateLane = audit([...both(), ...both({ minutes: 55 })]);
  const comparisons = compareArchives(left, duplicateLane);
  assert.deepEqual(comparisons.map(row => [row.identity.lane, row.decision]),
    [[1, "ambiguous"], [2, "ambiguous"]]);
});

test("线路凭证的顺序、费用和来源位置不随读取块大小改变", () => {
  const tillBook = new ShiftIssuer(12, till, 1);
  const haulBook = new ShiftIssuer(12, haul, 2);
  const parts = [
    tillBook.start(3),
    haulBook.start(3),
    tillBook.write(amount("T-2", "P-90", 900), 3),
    haulBook.write(amount("T-2", "P-91", 1400), 3),
    tillBook.write({ kind: "void", ticket: "T-2", reason: "回单撤销", previousSequence: 2 }, 3),
    tillBook.seal(3),
    haulBook.seal(3),
  ];
  const reference = audit(parts, 1);
  const sizes = [2, 3, 28, 24, 25, 4, 27, 64, 1000];
  for (const width of sizes) {
    assert.deepEqual(audit(parts, width), reference, "块长 " + width);
  }
  const totals = new ReportTotals();
  reference.forEach(event => totals.accept(event));
  assert.equal(totals.snapshot().stations[0].cents, 1400);
  const hauled = reference.find(e => e.kind === "closed" && e.lane === 2);
  const tilled = reference.find(e => e.kind === "closed" && e.lane === 1);
  assert.deepEqual(tilled.bill.tickets[0].effective.span.start > 0, true);
  const rows = originRows({ station: "TERRACE", plot: "P-90" }, tilled);
  assert.equal(rows[0].withdrawn, true);
  assert.equal(rows[0].cents, 0);
  assert.equal(rows[0].lane, 1);
});

test("第三版帧头携带线路，旧版帧仍按单一线路核对", () => {
  const v3 = issue({ kind: "shift", ...till }, 3, 1, 3, 9);
  const header = readHeader(v3);
  assert.equal(header.revision, 3);
  assert.equal(header.lane, 9);
  assert.equal(v3.length, LANE_HEADER_BYTES + 4 + decodeFrame(v3).plain.length);
  assert.deepEqual(decodeRecord(decodeFrame(v3)), till);
  const legacy = new ShiftIssuer(3, till);
  const old = legacy.start(2);
  const oldHeader = readHeader(old);
  assert.equal(oldHeader.revision, 2);
  assert.equal(oldHeader.lane, 1);
  assert.throws(() => encodeFrame({ revision: 2, machine: 3, sequence: 1, kind: 1, lane: 2 },
    decodeFrame(old).plain), { code: "LANE_REVISION" });
  assert.throws(() => new ShiftIssuer(3, till, 0).start(3), { code: "LANE" });
  assert.throws(() => new ShiftIssuer(3, till, 2).start(2), { code: "LANE_REVISION" });
});

test("旧版单线路作业册无需迁移，混入新线路后仍分别核对", () => {
  const legacy = new ShiftIssuer(15, till);
  const old = [legacy.start(1), legacy.write(amount("T-5", "P-99", 900), 1), legacy.seal(1)];
  const modern = new ShiftIssuer(15, haul, 2);
  const fresh = [modern.start(3), modern.write(amount("T-5", "P-100", 1400), 3), modern.seal(3)];
  const events = audit([...old, ...fresh]);
  assert.deepEqual(events.map(e => [e.lane, e.kind]), [[1, "closed"], [2, "closed"]]);
  assert.equal(events[0].bill.totalCents, 900);
  assert.equal(events[1].bill.totalCents, 1400);
  assert.equal(applicableFee(haul, { areaMilli: 1000 }), 1400);
});

test("同线路重开册只替换本线路，且不额外占用并发容量", () => {
  const first = new ShiftIssuer(20, till, 1);
  const second = new ShiftIssuer(20, till, 2);
  const parts = [
    first.start(3),
    second.start(3),
    first.write(amount("T-8", "P-110", 900), 3),
    first.write({ kind: "correction", ticket: "T-8", plot: "P-110",
      operation: "till", areaMilli: 1000, minutes: 31, feeCents: 900, reason: "复核",
      previousSequence: 2 }, 3),
    // 同一线路重开新册；线路二仍在办理，容量仍按 2 条线路计。
    new ShiftIssuer(20, till, 1).start(3),
  ];
  const result = audit(parts, 5, 2);
  assert.deepEqual(result.map(e => e.code ?? e.kind), ["DISPLACED_SHIFT", "UNSEALED", "UNSEALED"]);
  assert.deepEqual(result.map(e => e.lane), [1, 1, 2]);
  assert.equal(result.filter(e => e.code === "SHIFT_LIMIT").length, 0);
  assert.equal(MAX_OPEN_SHIFTS, 32);
});

test("转写保留线路身份，旧版目标无法承载第二线路", async () => {
  const { recode } = await import("../dist/io/recode.js");
  const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { receive, byteChunks } = await import("../dist/io/receive.js");
  const { createReadStream } = await import("node:fs");

  const tilling = new ShiftIssuer(13, till, 1);
  const hauling = new ShiftIssuer(13, haul, 2);
  const parts = [
    tilling.start(3),
    hauling.start(3),
    tilling.write(amount("T-4", "P-120", 900), 3),
    hauling.write(amount("T-4", "P-121", 1400), 3),
    tilling.seal(3),
    hauling.seal(3),
  ];
  const folder = await mkdtemp(join(tmpdir(), "qzj-lane-"));
  try {
    const source = join(folder, "source");
    const target = join(folder, "target");
    const legacy = join(folder, "legacy");
    await writeFile(source, concatenate(parts));
    const stats = await recode(source, target, 3);
    assert.equal(stats.sourceBooks, 2);
    assert.equal(stats.writtenFrames, 6);
    const converted = [];
    for await (const event of receive(byteChunks(createReadStream(target)))) {
      if (event.kind === "closed") {
        converted.push(event);
      }
    }
    assert.deepEqual(converted.map(e => [e.lane, e.bill.totalCents]), [[1, 900], [2, 1400]]);
    await assert.rejects(recode(source, legacy, 1), { code: "LANE_REVISION" });
    const roundtrip = await readFile(target);
    assert.equal(roundtrip.length, stats.bytesWritten);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("CLI 交错接收同设备双费率线路：一册先封入账，另一册后补更正", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const folder = await mkdtemp(join(tmpdir(), "qzj-cli-lane-"));
  const run = (...args) => {
    const output = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
    return { status: output.status, rows: output.stdout.trim().split("\n").filter(Boolean).map(JSON.parse),
      stderr: output.stderr };
  };
  try {
    const tilling = new ShiftIssuer(14, till, 1);
    const hauling = new ShiftIssuer(14, haul, 2);
    const first = join(folder, " hauled.workpack");
    const interleaved = concatenate([
      tilling.start(3),
      hauling.start(3),
      tilling.write(amount("T-6", "P-130", 900), 3),
      hauling.write({ kind: "job", ticket: "T-6", plot: "P-131", operation: "haul", areaMilli: 1000,
        minutes: 30, feeCents: 1400 }, 3),
      tilling.write({ kind: "void", ticket: "T-6", reason: "耕整退单", previousSequence: 2 }, 3),
      tilling.seal(3),
      hauling.write({ kind: "correction", ticket: "T-6", plot: "P-131", operation: "haul",
        areaMilli: 2000, minutes: 44, feeCents: 2800, reason: "转运补记", previousSequence: 2 }, 3),
      hauling.seal(3),
    ]);
    await writeFile(first, interleaved);
    const audited = run("audit", first);
    assert.equal(audited.status, 0);
    const closed = audited.rows.filter(row => row.kind === "closed");
    assert.deepEqual(closed.map(row => [row.lane, row.bill.totalCents]), [[1, 0], [2, 2800]]);
    assert.equal(audited.rows.at(-1).stations[0].cents, 2800);
    assert.equal(audited.rows.at(-1).warnings, 0);

    const trace = run("trace", first, "TERRACE", "P-131", "20261210");
    assert.equal(trace.status, 0);
    assert.deepEqual(trace.rows.filter(row => row.kind === "origin").map(row => [row.lane, row.cents]),
      [[2, 2800]]);
    const withdrawn = run("trace", first, "TERRACE", "P-130");
    assert.deepEqual(withdrawn.rows.filter(row => row.kind === "origin").map(row => [row.lane, row.cents]),
      [[1, 0]]);

    const recoded = join(folder, "recoded.workpack");
    const result = run("recode", first, recoded, "2");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /线路/);
    assert.equal(run("recode", first, recoded, "3").status, 0);
    const again = run("audit", recoded);
    assert.deepEqual(again.rows.filter(row => row.kind === "closed").map(row => [row.lane, row.bill.totalCents]),
      [[1, 0], [2, 2800]]);
    assert.equal(run("compare", first, recoded).status, 0);

    // 五条线路并发，容量上限 4 时第 5 条收到提示，前 4 条仍封册入账。
    const many = [];
    const writers = Array.from({ length: 5 }, (_, index) => new ShiftIssuer(21, till, index + 1));
    writers.forEach(writer => many.push(writer.start(3)));
    writers.slice(0, 4).forEach(writer => many.push(writer.seal(3)));
    writers[4].seal(3);
    const limited = join(folder, "limited.workpack");
    await writeFile(limited, concatenate(many));
    const fifth = run("audit", limited, "4");
    assert.equal(fifth.status, 2);
    const limitRow = fifth.rows.find(row => row.code === "SHIFT_LIMIT");
    assert.equal(limitRow.lane, 5);
    assert.equal(fifth.rows.at(-1).closedShifts, 4);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
