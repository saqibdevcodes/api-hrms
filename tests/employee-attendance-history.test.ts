import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

// Exercise the real controller with an in-memory database, without sending mail or opening connections.
const employee = {
  id: "user_employee", employeeId: "EMP-1", firstName: "Test", lastName: "Employee",
  role: "EMPLOYEE", isActive: true, status: "ACTIVE", department: "Engineering",
  dateOfJoining: new Date("2024-01-01"), createdAt: new Date("2024-01-01"),
  companyMemberships: [], shift: null,
};
const otherEmployee = { ...employee, id: "user_other", employeeId: "EMP-2" };
let rows: any[] = [];
let staging: any[] = [];
let leaves: any[] = [];
let offDays: any[] = [];
let writes = 0;
let lastAttendanceWhere: any;

const inRange = (date: Date, range: any) => !range || (
  (!range.gte || date >= range.gte) && (!range.lt || date < range.lt) && (!range.lte || date <= range.lte)
);
const db = {
  user: {
    findUnique: async () => employee,
    findFirst: async ({ where }: any) => [employee, otherEmployee].find((user) =>
      where.OR.some((condition: any) => condition.id === user.id || condition.employeeId === user.employeeId)),
    findMany: async ({ where }: any) => [employee, otherEmployee].filter((user) => !where.id || user.id === where.id),
  },
  attendance: {
    findUnique: async ({ where }: any) => rows.find((row) => row.id === where.id) || null,
    findFirst: async () => rows.filter((row) => row.employeeId === employee.id)
      .sort((a, b) => a.date.getTime() - b.date.getTime())[0] || null,
    findMany: async ({ where }: any) => {
      lastAttendanceWhere = where;
      return rows.filter((row) => (!where.employeeId || row.employeeId === where.employeeId) && inRange(row.date, where.date));
    },
    upsert: async ({ where, create, update }: any) => {
      writes++;
      let row = rows.find((row) => row.employeeId === where.employeeId_date.employeeId &&
        row.date.getTime() === where.employeeId_date.date.getTime());
      if (row) Object.assign(row, update);
      else {
        row = { id: `attendance-${writes}`, ...create, employee, zktecoRecords: [], checkIn: null, checkOut: null };
        rows.push(row);
      }
      return row;
    },
    update: async ({ where, data }: any) => {
      writes++;
      const row = rows.find((row) => row.id === where.id);
      Object.assign(row, data);
      return row;
    },
  },
  offDay: { findMany: async () => offDays },
  zKTecoAttendanceStaging: { findMany: async () => staging },
  leaveRequest: { findMany: async () => leaves },
  department: { findMany: async () => [] },
};

const Module = require("module") as any;
const originalLoad = Module._load;
Module._load = function (request: string, parent: any, isMain: boolean) {
  const resolved = Module._resolveFilename(request, parent).replaceAll("\\", "/");
  if (resolved.endsWith("/src/lib/prisma.ts")) return { prisma: db };
  if (resolved.endsWith("/src/services/authService.ts")) return {
    AuthService: { getUserProfile: async () => employee, logSecurityEvent: async () => {} },
  };
  if (resolved.endsWith("/src/utils/jwt.ts")) return {
    JwtUtils: {
      extractTokenFromHeader: (header?: string) => header === "Bearer fixture-token" ? "fixture-token" : null,
      verifyAccessToken: () => ({ userId: employee.id }),
    },
  };
  if (resolved.endsWith("/src/services/attendancePolicyService.ts")) {
    return { AttendancePolicyService: { getActivePolicy: async () => null } };
  }
  if (["/services/zktecoService.ts", "/utils/emailService.ts", "/services/attendanceReminderService.ts",
    "/queues/email.jobs.ts", "/services/emailQueueService.ts"].some((suffix) => resolved.endsWith(suffix))) return {};
  return originalLoad.call(this, request, parent, isMain);
};
const { ZKTecoController } = require("../src/controller/zktecoController");

async function call(method: string, query = {}, body = {}, params = {}) {
  let result: any;
  let status = 200;
  const response = {
    status(code: number) { status = code; return this; },
    json(value: any) { result = value; return this; },
  };
  await ZKTecoController[method]({ user: employee, query, body, params }, response);
  assert.ok(result, `${method} returned a response`);
  return { status, body: result };
}

async function testAttendanceRoute() {
  // Run the actual router, authentication middleware, query validators and controller together.
  const express = require("express");
  const { default: routes } = require("../src/routes/zktecoRoutes");
  const app = express();
  app.use("/api/v1/zkteco", routes);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/api/v1/zkteco/attendance/data`;
  const headers = { Authorization: "Bearer fixture-token" };
  const query = `startDate=2026-12-01&endDate=2026-12-31&employeeId=${employee.id}&page=1`;

  try {
    for (const limit of ["-1", "1", "100", "500"]) {
      const response = await fetch(`${base}?${query}&limit=${limit}&scope=personal`, { headers });
      assert.equal(response.status, 200, `Personal attendance accepts limit=${limit} through the route`);
      const body: any = await response.json();
      assert.equal(body.success, true);
      assert.equal(lastAttendanceWhere.employeeId, employee.id);
      assert.equal(lastAttendanceWhere.date.gte.toISOString().slice(0, 10), "2026-12-01");
      assert.equal(lastAttendanceWhere.date.lt.toISOString().slice(0, 10), "2027-01-01");
    }
    for (const scope of ["company", "team", ""]) {
      const response = await fetch(`${base}?${query}&limit=-1&scope=${scope}`, { headers });
      assert.equal(response.status, 400, "Unbounded requests remain restricted to explicit personal scope");
      const body: any = await response.json();
      assert.ok(body.errors.some((error: any) => error.field === "limit"));
    }
    for (const limit of ["0", "-2", "501", "1.5", "abc"]) {
      const response = await fetch(`${base}?${query}&limit=${limit}&scope=personal`, { headers });
      assert.equal(response.status, 400, `Invalid limit=${limit} is still rejected`);
    }
    const unauthorized = await fetch(`${base}?${query}&limit=-1&scope=personal`);
    assert.equal(unauthorized.status, 401, "Authentication still runs before the personal-limit exception");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function main() {
  await testAttendanceRoute();
  const query = { scope: "personal", startDate: "2024-01-01", endDate: "2024-12-31", limit: "-1" };
  let result = await call("getUnmarkedAttendance", query);
  assert.equal(result.status, 200);
  assert.ok(result.body.data.length > 300, "Year range is not truncated at 31 days or 50 rows");
  assert.ok(result.body.data.every((row: any) => row.userId === employee.id));
  assert.ok(result.body.data.some((row: any) => row.date === "2024-12-31"));
  assert.ok(!result.body.data.some((row: any) => row.date === "2024-01-07"), "Sundays are excluded");

  offDays = [{ date: new Date("2024-01-02"), reason: "Holiday" }];
  staging = [{ userId: employee.id, timestamp: new Date("2024-01-03T09:00:00Z") }];
  leaves = [{ employeeId: employee.id, startDate: new Date("2024-01-04"), endDate: new Date("2024-01-04"), leaveType: "ANNUAL", reason: "Approved" }];
  result = await call("getUnmarkedAttendance", { ...query, endDate: "2024-01-06" });
  assert.ok(!result.body.data.some((row: any) => ["2024-01-02", "2024-01-03"].includes(row.date)));
  assert.equal(result.body.data.find((row: any) => row.date === "2024-01-04").status, "ON_LEAVE");
  offDays = []; staging = []; leaves = [];

  result = await call("getUnmarkedAttendance", { scope: "personal", allTime: "true", limit: "-1" });
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
  assert.equal(result.body.summary.startDate, "2024-01-01");
  assert.ok(result.body.data.every((row: any) => row.date <= today && row.date >= "2024-01-01"));
  result = await call("getUnmarkedAttendance", { ...query, startDate: "2099-01-01", endDate: "2099-01-31" });
  assert.equal(result.body.data.length, 0, "Future dates are not unmarked");
  result = await call("getUnmarkedAttendance", { ...query, startDate: "2023-01-01", endDate: "2023-12-31" });
  assert.equal(result.body.data.length, 0, "No missing days before employment");

  const virtualId = `unmarked-${employee.id}-2024-01-05`;
  result = await call("addLateReason", {}, { recordId: virtualId, reason: "Forgot to use the attendance machine" });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.status, "ABSENT");
  assert.equal(rows.length, 1);
  const savedId = result.body.data.id;
  result = await call("getUnmarkedAttendance", { ...query, endDate: "2024-01-06" });
  assert.ok(!result.body.data.some((row: any) => row.date === "2024-01-05"), "Saved reason is not duplicated as a virtual row");
  result = await call("getAttendanceData", { ...query, allTime: "true" });
  assert.equal(result.body.data.records[0].reason, "Forgot to use the attendance machine");
  assert.equal(lastAttendanceWhere.employeeId, employee.id, "All time remains personal");
  assert.equal(lastAttendanceWhere.date, undefined, "All time does not fall back to today/latest");
  assert.equal(result.body.data.pagination.totalPages, 1);
  result = await call("updateLateReason", {}, { reason: "Valid" }, { id: savedId });
  assert.equal(result.status, 200, "Editing uses the same minimum reason length as adding");

  const beforeWrites = writes;
  for (const method of ["addLateReason", "updateLateReason"]) {
    const otherId = `unmarked-${otherEmployee.id}-2024-01-05`;
    result = await call(method, {}, { recordId: otherId, reason: "An unauthorized reason" }, { id: otherId });
    assert.equal(result.status, 403);
    const futureId = `unmarked-${employee.id}-2099-01-05`;
    result = await call(method, {}, { recordId: futureId, reason: "A future reason" }, { id: futureId });
    assert.equal(result.status, 400);
  }
  assert.equal(writes, beforeWrites, "Rejected reasons never write to the database");
  console.log("Employee attendance history regressions passed: route validation, full ranges, personal scope, off days, future dates, reason persistence/editing and authorization.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
