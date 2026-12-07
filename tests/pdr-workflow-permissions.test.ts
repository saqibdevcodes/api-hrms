// tests/pdr-workflow-permissions.test.ts
//
// End-to-end API regression suite for PDR permissions, role/rank/assignment
// isolation, all 3 return paths, merged director statuses, field/stage
// protection, partial deadline updates, manager/director reassignment, and
// multiple PDRs for the same employee.
// Runs against the real Express router, auth middleware, validators,
// controller, and service with an in-memory Prisma stub (zero DB touches):
//   npx tsx tests/pdr-workflow-permissions.test.ts

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.DATABASE_URL = process.env.DATABASE_URL || "mysql://test:test@localhost:3306/test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || "test-cookie-secret";
process.env.COMPANY_DOMAIN = process.env.COMPANY_DOMAIN || "http://localhost:5173";

// ─── In-memory users & PDR store ──────────────────────────────────────────────

const USERS: Record<string, any> = {
  u_hr: {
    id: "u_hr", email: "hr@iris.test", role: "HR", userRank: "LINE_MANAGER",
    isActive: true, hasSystemAccess: true, firstName: "Hina", lastName: "HR",
    officialEmail: "hr@iris.test", department: "Human Resources", position: "HR Lead",
  },
  u_admin: {
    id: "u_admin", email: "admin@iris.test", role: "ADMIN", userRank: "EMPLOYEE",
    isActive: true, hasSystemAccess: true, firstName: "Ali", lastName: "Admin",
    officialEmail: "admin@iris.test", department: "Admin", position: "Admin",
  },
  u_super: {
    id: "u_super", email: "super@iris.test", role: "SUPERADMIN", userRank: null,
    isActive: true, hasSystemAccess: true, firstName: "Sara", lastName: "Super",
    officialEmail: "super@iris.test", department: "Executive", position: "Super Admin",
  },
  u_dir1: {
    id: "u_dir1", email: "dir1@iris.test", role: "EMPLOYEE", userRank: "DIRECTOR",
    isActive: true, hasSystemAccess: true, firstName: "Danish", lastName: "Director",
    officialEmail: "dir1@iris.test", department: "Executive", position: "Managing Partner",
  },
  u_dir2: {
    id: "u_dir2", email: "dir2@iris.test", role: "EMPLOYEE", userRank: "DIRECTOR",
    isActive: true, hasSystemAccess: true, firstName: "Dina", lastName: "OtherDir",
    officialEmail: "dir2@iris.test", department: "Executive", position: "Managing Partner",
  },
  u_lm1: {
    id: "u_lm1", email: "lm1@iris.test", role: "EMPLOYEE", userRank: "LINE_MANAGER",
    isActive: true, hasSystemAccess: true, firstName: "Laila", lastName: "Manager1",
    officialEmail: "lm1@iris.test", department: "Tech", position: "Lead",
  },
  u_lm2: {
    id: "u_lm2", email: "lm2@iris.test", role: "EMPLOYEE", userRank: "LINE_MANAGER",
    isActive: true, hasSystemAccess: true, firstName: "Luqman", lastName: "Manager2",
    officialEmail: "lm2@iris.test", department: "Tech", position: "Lead",
  },
  u_emp: {
    id: "u_emp", email: "emp@iris.test", role: "EMPLOYEE", userRank: "EMPLOYEE",
    isActive: true, hasSystemAccess: true, firstName: "Emaan", lastName: "Emp",
    officialEmail: "emp@iris.test", department: "Human Resources", position: "HR Coordinator",
  },
};

function makePdr(overrides: Partial<any> = {}) {
  return {
    id: 1,
    userId: "u_emp",
    companyId: "comp_1",
    company: { id: "comp_1", name: "Iris Main", isDefault: true },
    creation_date: new Date("2026-01-10T00:00:00Z"),
    pdr_cycle: "2026 Annual",
    pdrCycleId: 1,
    pdr_timeline: null,
    linemanager_id: "u_lm1",
    director_id: "u_dir1",
    overallStatus: "CREATED_BY_HR",
    emp_status: "PENDING",
    linemanager_status: "PENDING",
    director_status: "PENDING",
    hr_status: "PENDING",
    isCompleted: false,
    completedAt: null,
    lastModifiedBy: "u_hr",
    lastModifiedAt: new Date("2026-01-10T00:00:00Z"),
    employeePortalClosesAt: new Date("2020-01-01T00:00:00Z"), // old closed date must NOT block!
    employeePortalClosedBy: "u_hr",
    training_required: false,
    training_description: null,
    promotion_recommended: false,
    promotion_description: null,
    director_overall_comment: null,
    employeeAccessDeadline: null,
    employeeAccessNoRestriction: true,
    hrEmployeeApprovalDeadline: null,
    hrEmployeeApprovalNoRestriction: true,
    managerAccessDeadline: null,
    managerAccessNoRestriction: true,
    hrManagerApprovalDeadline: null,
    hrManagerApprovalNoRestriction: true,
    directorReviewDeadline: null,
    directorReviewNoRestriction: true,
    employeeAcknowledgementDeadline: null,
    employeeAcknowledgementNoRestriction: true,
    createdAt: new Date("2026-01-10T00:00:00Z"),
    updatedAt: new Date("2026-01-10T00:00:00Z"),
    ...overrides,
  };
}

let pdrs: any[] = [];
let qualities: any[] = [];
let goals: any[] = [];
let overallComments: any[] = [];
let comments: any[] = [];
let transitions: any[] = [];
let nextId = 100;

function attachRelations(pdr: any) {
  return {
    ...pdr,
    user: USERS[pdr.userId] || null,
    linemanager: pdr.linemanager_id ? USERS[pdr.linemanager_id] : null,
    director: pdr.director_id ? USERS[pdr.director_id] : null,
    comments: comments.filter((c) => c.pdr_id === pdr.id),
    personalQualities: qualities.filter((q) => q.pdr_id === pdr.id),
    goalsTasks: goals.filter((g) => g.pdr_id === pdr.id),
    overallComments: overallComments.filter((o) => o.pdr_id === pdr.id),
    transitions: transitions.filter((t) => t.pdrId === pdr.id),
  };
}

function matchWhere(row: any, where: any): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === "AND") {
      const list = Array.isArray(v) ? v : [v];
      if (!list.every((sub) => matchWhere(row, sub))) return false;
      continue;
    }
    if (k === "OR") {
      const list = Array.isArray(v) ? v : [v];
      if (!list.some((sub) => matchWhere(row, sub))) return false;
      continue;
    }
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v && !(v as any).in.includes(row[k])) return false;
      if ("not" in v && row[k] === (v as any).not) return false;
      if ("notIn" in v && (v as any).notIn.includes(row[k])) return false;
    } else if (row[k] !== v) {
      return false;
    }
  }
  return true;
}

const prismaStub: any = {
  user: {
    findUnique: async ({ where }: any) => USERS[where.id] || null,
    findMany: async ({ where }: any = {}) =>
      Object.values(USERS).filter((u) => matchWhere(u, where)),
  },
  pdrCycle: {
    findMany: async () => [
      { id: 1, name: "2024 Annual", startDate: new Date("2024-01-01T00:00:00Z"), endDate: new Date("2024-12-31T00:00:00Z"), isActive: false },
      { id: 2, name: "2025 Annual", startDate: new Date("2025-01-01T00:00:00Z"), endDate: new Date("2025-12-31T00:00:00Z"), isActive: true },
    ],
  },
  pdr: {
    findUnique: async ({ where }: any) => {
      const found = pdrs.find((p) => p.id === where.id);
      return found ? attachRelations(found) : null;
    },
    findMany: async ({ where }: any = {}) =>
      pdrs.filter((p) => matchWhere(p, where)).map(attachRelations),
    count: async ({ where }: any = {}) =>
      pdrs.filter((p) => matchWhere(p, where)).length,
    update: async ({ where, data }: any) => {
      const idx = pdrs.findIndex((p) => p.id === where.id);
      if (idx === -1) throw new Error("PDR not found");
      pdrs[idx] = { ...pdrs[idx], ...data };
      return attachRelations(pdrs[idx]);
    },
  },
  pdrPersonalQuality: {
    findFirst: async ({ where }: any) =>
      qualities.find((q) => q.pdr_id === where.pdr_id && q.employee_type === where.employee_type) || null,
    create: async ({ data }: any) => {
      const row = { id: nextId++, ...data };
      qualities.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const idx = qualities.findIndex((q) => q.id === where.id);
      qualities[idx] = { ...qualities[idx], ...data };
      return qualities[idx];
    },
  },
  pdrGoalsTask: {
    findMany: async ({ where }: any) => goals.filter((g) => g.pdr_id === where.pdr_id),
    create: async ({ data }: any) => {
      const row = { id: nextId++, ...data };
      goals.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const idx = goals.findIndex((g) => g.id === where.id);
      goals[idx] = { ...goals[idx], ...data };
      return goals[idx];
    },
    deleteMany: async ({ where }: any) => {
      goals = goals.filter((g) => {
        if (g.pdr_id !== where.pdr_id) return true;
        if (where.id?.in) return !where.id.in.includes(g.id);
        return false;
      });
    },
  },
  pdrOverallComment: {
    findFirst: async ({ where }: any) =>
      overallComments.find((o) => o.pdr_id === where.pdr_id && o.employee_type === where.employee_type) || null,
    create: async ({ data }: any) => {
      const row = { id: nextId++, ...data };
      overallComments.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const idx = overallComments.findIndex((o) => o.id === where.id);
      overallComments[idx] = { ...overallComments[idx], ...data };
      return overallComments[idx];
    },
  },
  pdrComment: {
    create: async ({ data }: any) => {
      const row = { id: nextId++, datetime: new Date(), ...data };
      comments.push(row);
      return row;
    },
    findUnique: async ({ where }: any) => {
      const c = comments.find((x) => x.id === where.id);
      if (!c) return null;
      return { ...c, pdr: pdrs.find((p) => p.id === c.pdr_id) };
    },
    update: async ({ where, data }: any) => {
      const idx = comments.findIndex((x) => x.id === where.id);
      comments[idx] = { ...comments[idx], ...data };
      return comments[idx];
    },
  },
  pdrStatusTransition: {
    create: async ({ data }: any) => {
      const row = { id: nextId++, createdAt: new Date(), ...data };
      transitions.push(row);
      return row;
    },
    findFirst: async ({ where }: any) =>
      transitions.find((t) => t.pdrId === where.pdrId && t.toStatus === where.toStatus) || null,
  },
  $transaction: async (fn: any) => fn(prismaStub),
};

// Stub modules before loading routes/controller/service
function installModuleStub(suffix: string, exports: unknown) {
  const Module = require("module") as any;
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    try {
      const resolved: string = Module._resolveFilename(request, parent).replace(/\\/g, "/");
      if (resolved.endsWith(suffix)) return exports;
    } catch {
      /* ignore */
    }
    return originalLoad.call(this, request, parent, isMain);
  };
}

installModuleStub("src/lib/prisma.ts", { prisma: prismaStub });
installModuleStub("src/index.ts", { getSocketManager: () => ({}) });
installModuleStub("src/queues/email.jobs.ts", {
  queuePdrCreatedEmail: async () => {},
  queuePdrStatusEmail: async () => {},
});
installModuleStub("src/services/notificationService.ts", {
  NotificationService: class {
    async sendPdrCreatedNotification() {}
    async sendPdrSubmittedToHRNotification() {}
    async sendPdrAcknowledgementRequiredNotification() {}
    async sendPdrEmployeeSectionApprovedNotification() {}
    async sendPdrManagerSectionApprovedNotification() {}
    async sendPdrRevertedToEmployeeNotification() {}
    async sendPdrRevertedToManagerNotification() {}
    async sendPdrManagerPendingNotification() {}
    async sendPdrDirectorReviewedNotification() {}
    async sendPdrCompletedNotification() {}
    async sendPdrDisagreedNotification() {}
    async sendPdrDeadlinesUpdatedNotification() {}
  },
});

const RATINGS_5 = {
  communication: 5, innovation: 5, work_ethics: 5, teamwork: 5, maturity: 5,
  initiative: 5, self_management: 5, customer_focus: 5, sense_of_responsibilities: 5,
  accountability: 5, work_knowledge: 5, attendance: 5, leadership: 5,
};

async function reqJson(
  port: number,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: any = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode || 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const { default: pdrRoutes } = require("../src/routes/pdrRoutes");
  const { JwtUtils } = require("../src/utils/jwt");
  const express = (await import("express")).default;

  const app = express();
  app.use(express.json());
  app.use("/api/v1/pdr", pdrRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const tokenOf = (uid: string) =>
    JwtUtils.generateAccessToken({
      userId: USERS[uid].id,
      email: USERS[uid].email,
      role: USERS[uid].role,
    });

  const tests: Array<[string, () => Promise<void>]> = [];
  const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

  // Reset helper
  function resetState() {
    pdrs = [
      // PDR #1: Employee u_emp in 2026 Annual / comp_1 (LM=u_lm1, Dir=u_dir1)
      makePdr({ id: 1, userId: "u_emp", pdr_cycle: "2026 Annual", companyId: "comp_1", linemanager_id: "u_lm1", director_id: "u_dir1", overallStatus: "CREATED_BY_HR" }),
      // PDR #2: SAME employee u_emp in 2025 Annual / comp_2 (LM=u_lm2, Dir=u_dir2)
      makePdr({ id: 2, userId: "u_emp", pdr_cycle: "2025 Annual", companyId: "comp_2", linemanager_id: "u_lm2", director_id: "u_dir2", overallStatus: "EMPLOYEE_PENDING" }),
      // PDR #3: u_lm1 in 2026 Annual / comp_1 (LM=u_dir1) -> makes u_emp an indirect report of u_dir1 in 2026/comp_1 only
      makePdr({ id: 3, userId: "u_lm1", pdr_cycle: "2026 Annual", companyId: "comp_1", linemanager_id: "u_dir1", director_id: "u_dir2", overallStatus: "HR_APPROVED_MANAGER" }),
      // PDR #4: Ready for director via EMPLOYEE_ACKNOWLEDGED (merged status #2)
      makePdr({ id: 4, userId: "u_lm2", pdr_cycle: "2026 Annual", companyId: "comp_1", linemanager_id: "u_lm1", director_id: "u_dir1", overallStatus: "EMPLOYEE_ACKNOWLEDGED" }),
    ];
    qualities = [];
    goals = [];
    overallComments = [];
    comments = [];
    transitions = [];
  }

  test("1. D2 & D3: ADMIN and SUPERADMIN both access GET /pdr and GET /pdr/:id", async () => {
    resetState();
    for (const uid of ["u_hr", "u_admin", "u_super"]) {
      const list = await reqJson(port, "GET", "/api/v1/pdr", tokenOf(uid));
      assert.equal(list.status, 200, `${uid} list should be 200`);
      assert.equal(list.body.data.length, 4, `${uid} should see all 4 PDRs`);

      const detail = await reqJson(port, "GET", "/api/v1/pdr/1", tokenOf(uid));
      assert.equal(detail.status, 200, `${uid} detail should be 200`);
      assert.equal(detail.body.data.id, 1);
    }
  });

  test("2. Multiple PDRs & D8: Line Manager hierarchy is scoped per (cycle, company)", async () => {
    resetState();
    // u_lm1 manages u_emp on PDR #1 (2026/comp_1), NOT on PDR #2 (2025/comp_2)
    const ok1 = await reqJson(port, "GET", "/api/v1/pdr/1", tokenOf("u_lm1"));
    assert.equal(ok1.status, 200);
    const denied2 = await reqJson(port, "GET", "/api/v1/pdr/2", tokenOf("u_lm1"));
    assert.equal(denied2.status, 403, "u_lm1 must NOT access u_emp's PDR #2 from another cycle/company");

    // u_dir1 manages u_lm1 on PDR #3 (2026/comp_1), so u_dir1 CAN see indirect subordinate PDR #1 (2026/comp_1)
    const indirectOk = await reqJson(port, "GET", "/api/v1/pdr/1", tokenOf("u_dir1"));
    assert.equal(indirectOk.status, 200);
    // u_dir1 must NOT see u_emp's PDR #2 (2025/comp_2)
    const indirectDenied = await reqJson(port, "GET", "/api/v1/pdr/2", tokenOf("u_dir1"));
    assert.equal(indirectDenied.status, 403);
  });

  test("3. Single-field employeePortalClosesAt is removed & does NOT block employee", async () => {
    resetState();
    // PDR #1 has employeePortalClosesAt in 2020 — employee must STILL be able to start filling!
    const res = await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_emp"), {});
    assert.equal(res.status, 200);
    assert.equal(res.body.data.overallStatus, "EMPLOYEE_PENDING");

    // Old bulk close route must be gone (404)
    const removed = await reqJson(port, "PATCH", "/api/v1/pdr/bulk/employee-portal-close", tokenOf("u_hr"), {
      pdrIds: [1], closeMode: "NOW",
    });
    assert.equal(removed.status, 404);
  });

  test("4. D9 + Field & Stage protection: HR is read-only; goal IDs & ratings preserved", async () => {
    resetState();
    await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_emp"), {});

    // HR tries to edit employee's PDR via save-form -> 403!
    const hrEdit = await reqJson(port, "POST", "/api/v1/pdr/1/save-form", tokenOf("u_hr"), {
      employeeType: "EMPLOYEE",
      part1: { ratings: RATINGS_5, employeeRemarks: "hack" },
    });
    assert.equal(hrEdit.status, 403, "HR must be read-only on others' PDR form fields");

    // Employee saves Part 1 + Part 2 (and tries to smuggle managerRecommendations -> ignored!)
    const empSave = await reqJson(port, "POST", "/api/v1/pdr/1/save-form", tokenOf("u_emp"), {
      employeeType: "EMPLOYEE",
      part1: { ratings: RATINGS_5, employeeRemarks: "My self assessment" },
      part2: {
        goals: [{ task: "Deliver Q1 roadmap", employee_self_rating: 6, linemanager_rating: 7 }],
        employeeRemarks: "Goal remarks",
      },
      managerRecommendations: { trainingRequired: true, promotionRecommended: true },
      directorOverallComment: "Spoofed director comment",
    });
    assert.equal(empSave.status, 200);
    assert.equal(pdrs[0].promotion_recommended, false, "Employee must not set managerRecommendations");
    assert.equal(pdrs[0].director_overall_comment, null, "Employee must not set directorOverallComment");
    assert.equal(goals.length, 1);
    const originalGoalId = goals[0].id;
    assert.equal(goals[0].employee_self_rating, 6);
    assert.equal(goals[0].linemanager_rating, 0, "Employee save must not set linemanager_rating");

    // Advance to MANAGER_PENDING
    await reqJson(port, "POST", "/api/v1/pdr/1/submit", tokenOf("u_emp"), {});
    // Employee tries to edit after submission -> 403!
    const empLateEdit = await reqJson(port, "POST", "/api/v1/pdr/1/save-form", tokenOf("u_emp"), {
      part1: { ratings: RATINGS_5, employeeRemarks: "Late edit" },
    });
    assert.equal(empLateEdit.status, 403, "Employee must not edit after submission");

    await reqJson(port, "POST", "/api/v1/pdr/1/approve", tokenOf("u_admin"), {});
    await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_lm1"), {});

    // Manager saves rating on the goal — must preserve goal ID, task text, and employee_self_rating!
    const mgrSave = await reqJson(port, "POST", "/api/v1/pdr/1/save-form", tokenOf("u_lm1"), {
      part1: { ratings: RATINGS_5, managerRemarks: "Good job" },
      part2: {
        goals: [{ id: originalGoalId, task: "Altered text should be ignored", employee_self_rating: 1, linemanager_rating: 5 }],
        managerRemarks: "Met targets",
      },
      managerRecommendations: { trainingRequired: true, trainingDescription: "Leadership" },
    });
    assert.equal(mgrSave.status, 200);
    assert.equal(goals[0].id, originalGoalId, "Goal ID must be preserved");
    assert.equal(goals[0].task, "Deliver Q1 roadmap", "Manager must not overwrite employee goal text");
    assert.equal(goals[0].employee_self_rating, 6, "Manager must not overwrite employee self-rating");
    assert.equal(goals[0].linemanager_rating, 5);
    assert.equal(pdrs[0].training_required, true);
  });

  test("5. All 3 Return Paths + D6 + D7 (Disagree ONLY after Manager, NOT after Director)", async () => {
    resetState();
    // Path 1: HR -> Employee revert
    await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_emp"), {});
    await reqJson(port, "POST", "/api/v1/pdr/1/submit", tokenOf("u_emp"), {});
    const rev1 = await reqJson(port, "POST", "/api/v1/pdr/1/revert", tokenOf("u_hr"), {
      message: "Please expand your Q1 achievements section.",
    });
    assert.equal(rev1.status, 200);
    assert.equal(rev1.body.data.overallStatus, "HR_REVERTED_TO_EMPLOYEE");
    await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_emp"), {});
    await reqJson(port, "POST", "/api/v1/pdr/1/submit", tokenOf("u_emp"), {});
    await reqJson(port, "POST", "/api/v1/pdr/1/approve", tokenOf("u_super"), {});

    // Path 2: HR -> Manager revert
    await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_lm1"), {});
    await reqJson(port, "POST", "/api/v1/pdr/1/submit", tokenOf("u_lm1"), {});
    const rev2 = await reqJson(port, "POST", "/api/v1/pdr/1/revert", tokenOf("u_admin"), {
      message: "Please clarify your manager rating rationale.",
    });
    assert.equal(rev2.status, 200);
    assert.equal(rev2.body.data.overallStatus, "HR_REVERTED_TO_MANAGER");

    // Path 3: Employee disagrees at EMPLOYEE_ACKNOWLEDGING -> HR sends to Manager -> Manager revises -> Employee acknowledges
    pdrs[0].overallStatus = "EMPLOYEE_ACKNOWLEDGING";
    const dis = await reqJson(port, "POST", "/api/v1/pdr/1/acknowledge", tokenOf("u_emp"), {
      disagree: true,
      comment: "Rating on Goal 1 does not reflect completed deliverables.",
    });
    assert.equal(dis.status, 200);
    assert.equal(dis.body.data.overallStatus, "EMPLOYEE_DISAGREED");

    const hrSendBack = await reqJson(port, "POST", "/api/v1/pdr/1/revert", tokenOf("u_hr"), {
      message: "Employee disagreed; please review and revise.",
    });
    assert.equal(hrSendBack.status, 200);
    assert.equal(hrSendBack.body.data.overallStatus, "EMPLOYEE_REVERT_TO_MANAGER");

    const mgrStartRev = await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_lm1"), {});
    assert.equal(mgrStartRev.status, 200);
    assert.equal(mgrStartRev.body.data.overallStatus, "MANAGER_REVISING");

    const mgrFinishRev = await reqJson(port, "POST", "/api/v1/pdr/1/submit", tokenOf("u_lm1"), {});
    assert.equal(mgrFinishRev.status, 200);
    assert.equal(mgrFinishRev.body.data.overallStatus, "EMPLOYEE_ACKNOWLEDGING");

    // Employee acknowledges (before Director) -> EMPLOYEE_ACKNOWLEDGED
    const empAck1 = await reqJson(port, "POST", "/api/v1/pdr/1/acknowledge", tokenOf("u_emp"), {
      disagree: false,
    });
    assert.equal(empAck1.status, 200);
    assert.equal(empAck1.body.data.overallStatus, "EMPLOYEE_ACKNOWLEDGED");

    // Director reviews from EMPLOYEE_ACKNOWLEDGED -> DIRECTOR_REVIEWING -> DIRECTOR_REVIEWED
    const dirStart = await reqJson(port, "POST", "/api/v1/pdr/1/director-review", tokenOf("u_dir1"), {});
    assert.equal(dirStart.status, 200);
    assert.equal(dirStart.body.data.overallStatus, "DIRECTOR_REVIEWING");

    const dirDone = await reqJson(port, "POST", "/api/v1/pdr/1/director-review", tokenOf("u_dir1"), {
      comment: "Approved by Managing Partner.",
    });
    assert.equal(dirDone.status, 200);
    assert.equal(dirDone.body.data.overallStatus, "DIRECTOR_REVIEWED");

    // D6: HR MUST NOT mark DIRECTOR_REVIEWED as completed!
    const hrComplete = await reqJson(port, "POST", "/api/v1/pdr/1/approve", tokenOf("u_hr"), {});
    assert.equal(hrComplete.status, 400, "HR must NOT mark PDR as completed");

    // D7: Employee MUST NOT disagree after Director review!
    const lateDisagree = await reqJson(port, "POST", "/api/v1/pdr/1/acknowledge", tokenOf("u_emp"), {
      disagree: true,
      comment: "Trying to disagree after director",
    });
    assert.equal(lateDisagree.status, 400, "Employee cannot disagree after Director review");

    // Employee acknowledges after Director -> COMPLETED
    const finalAck = await reqJson(port, "POST", "/api/v1/pdr/1/acknowledge", tokenOf("u_emp"), {
      disagree: false,
    });
    assert.equal(finalAck.status, 200);
    assert.equal(finalAck.body.data.overallStatus, "COMPLETED");
    assert.equal(finalAck.body.data.isCompleted, true);
  });

  test("6. D5 + Merged Director Statuses: Director sees & reviews BOTH HR_APPROVED_MANAGER and EMPLOYEE_ACKNOWLEDGED; HR blocked; Admin/SuperAdmin can override", async () => {
    resetState();
    // u_dir1 is director_id on PDR #4 (EMPLOYEE_ACKNOWLEDGED); let's also set u_dir1 on PDR #3 (HR_APPROVED_MANAGER)
    pdrs[2].director_id = "u_dir1";

    const dirList = await reqJson(port, "GET", "/api/v1/pdr", tokenOf("u_dir1"));
    assert.equal(dirList.status, 200);
    const dirQueueIds = dirList.body.directorPdrLists.directorReviewPdrs.map((p: any) => p.id).sort();
    assert.deepEqual(dirQueueIds, [3, 4], "Director must see BOTH HR_APPROVED_MANAGER (#3) and EMPLOYEE_ACKNOWLEDGED (#4)");

    // Regular HR cannot perform director review -> 403
    const hrDir = await reqJson(port, "POST", "/api/v1/pdr/4/director-review", tokenOf("u_hr"), {});
    assert.equal(hrDir.status, 403, "Regular HR must NOT perform director review");

    // Unassigned director (u_dir2) cannot review PDR #4 -> 403
    const otherDir = await reqJson(port, "POST", "/api/v1/pdr/4/director-review", tokenOf("u_dir2"), {});
    assert.equal(otherDir.status, 403, "Unassigned director must NOT perform director review");

    // Admin/SuperAdmin CAN override director review
    const adminDir = await reqJson(port, "POST", "/api/v1/pdr/3/director-review", tokenOf("u_admin"), {});
    assert.equal(adminDir.status, 200);
    assert.equal(adminDir.body.data.overallStatus, "DIRECTOR_REVIEWING");

    const superDir = await reqJson(port, "POST", "/api/v1/pdr/3/director-review", tokenOf("u_super"), {
      comment: "SuperAdmin override review",
    });
    assert.equal(superDir.status, 200);
    assert.equal(superDir.body.data.overallStatus, "DIRECTOR_REVIEWED");
  });

  test("7. Partial deadline updates preserve other phases & expired phase deadline blocks", async () => {
    resetState();
    const d1 = "2027-05-01T10:00:00.000Z";
    const d2 = "2027-06-01T10:00:00.000Z";
    // Set employeeAccess deadline
    await reqJson(port, "PATCH", "/api/v1/pdr/1/deadlines", tokenOf("u_hr"), {
      phaseDeadlines: { employeeAccess: { noRestriction: false, deadline: d1 } },
    });
    assert.equal(pdrs[0].employeeAccessNoRestriction, false);

    // Now update ONLY managerAccess deadline -> must preserve employeeAccess!
    await reqJson(port, "PATCH", "/api/v1/pdr/1/deadlines", tokenOf("u_admin"), {
      phaseDeadlines: { managerAccess: { noRestriction: false, deadline: d2 } },
    });
    assert.equal(pdrs[0].employeeAccessNoRestriction, false, "employeeAccess restriction must be preserved");
    assert.equal(new Date(pdrs[0].employeeAccessDeadline).toISOString(), d1);
    assert.equal(pdrs[0].managerAccessNoRestriction, false);
    assert.equal(new Date(pdrs[0].managerAccessDeadline).toISOString(), d2);
    // PDR #2 for same employee must be untouched!
    assert.equal(pdrs[1].employeeAccessNoRestriction, true);

    // Set past deadline on employeeAccess -> blocks start-filling!
    await reqJson(port, "PATCH", "/api/v1/pdr/1/deadlines", tokenOf("u_hr"), {
      phaseDeadlines: { employeeAccess: { noRestriction: false, deadline: "2020-01-01T00:00:00.000Z" } },
    });
    const blocked = await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_emp"), {});
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.message, /deadline has passed/i);
  });

  test("8. HR/Admin/SuperAdmin can change Line Manager & Director per PDR ID", async () => {
    resetState();
    // Regular employee cannot change assignments -> 403
    const denied = await reqJson(port, "PATCH", "/api/v1/pdr/1/assignments", tokenOf("u_emp"), {
      linemanagerId: "u_lm2",
    });
    assert.equal(denied.status, 403);

    // Self-assignment rejected -> 400
    const selfAssign = await reqJson(port, "PATCH", "/api/v1/pdr/1/assignments", tokenOf("u_hr"), {
      linemanagerId: "u_emp",
    });
    assert.equal(selfAssign.status, 400);

    // HR reassigns PDR #1 to u_lm2 and u_dir2 -> PDR #2 remains untouched
    const ok = await reqJson(port, "PATCH", "/api/v1/pdr/1/assignments", tokenOf("u_hr"), {
      linemanagerId: "u_lm2",
      directorId: "u_dir2",
    });
    assert.equal(ok.status, 200);
    assert.equal(pdrs[0].linemanager_id, "u_lm2");
    assert.equal(pdrs[0].director_id, "u_dir2");
    assert.equal(pdrs[1].linemanager_id, "u_lm2"); // unchanged
  });

  test("9. GET /pdr/cycles returns latest cycle first (including distinct pdr.pdr_cycle)", async () => {
    resetState();
    const res = await reqJson(port, "GET", "/api/v1/pdr/cycles", tokenOf("u_emp"));
    assert.equal(res.status, 200);
    const names = res.body.data.map((c: any) => c.name);
    assert.equal(names[0], "2026 Annual", "Latest cycle from pdr.pdr_cycle must come first");
    assert.deepEqual(names, ["2026 Annual", "2025 Annual", "2024 Annual"]);
  });

  test("10. GET /pdr/assignable-reviewers returns LINE_MANAGER and DIRECTOR (even without employeeId)", async () => {
    resetState();
    const denied = await reqJson(port, "GET", "/api/v1/pdr/assignable-reviewers", tokenOf("u_emp"));
    assert.equal(denied.status, 403);

    const ok = await reqJson(port, "GET", "/api/v1/pdr/assignable-reviewers", tokenOf("u_hr"));
    assert.equal(ok.status, 200);
    const lmIds = ok.body.data.lineManagers.map((u: any) => u.id).sort();
    const mpIds = ok.body.data.managingPartners.map((u: any) => u.id).sort();
    assert.deepEqual(lmIds, ["u_hr", "u_lm1", "u_lm2"]);
    assert.deepEqual(mpIds, ["u_dir1", "u_dir2"]);
  });

  test("11. Stale-tab conflict protection returns 409 when expectedLastModifiedAt is outdated", async () => {
    resetState();
    await reqJson(port, "POST", "/api/v1/pdr/1/start-filling", tokenOf("u_emp"), {});
    const staleTimestamp = "2020-01-01T00:00:00.000Z";
    const conflict = await reqJson(port, "POST", "/api/v1/pdr/1/save-form", tokenOf("u_emp"), {
      part1: { ratings: RATINGS_5, employeeRemarks: "Stale tab" },
      expectedLastModifiedAt: staleTimestamp,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "PDR_CONFLICT");

    // Saving with current lastModifiedAt succeeds
    const freshTimestamp = pdrs[0].lastModifiedAt.toISOString();
    const ok = await reqJson(port, "POST", "/api/v1/pdr/1/save-form", tokenOf("u_emp"), {
      part1: { ratings: RATINGS_5, employeeRemarks: "Fresh tab" },
      expectedLastModifiedAt: freshTimestamp,
    });
    assert.equal(ok.status, 200);
  });

  let failed = 0;
  try {
    console.log("PDR workflow & permissions regression suite");
    for (const [name, fn] of tests) {
      try {
        await fn();
        console.log(`  ✔ ${name}`);
      } catch (err) {
        failed++;
        console.error(`  ✘ ${name}`);
        console.error(err);
      }
    }
  } finally {
    server.close();
  }

  if (failed > 0) {
    process.exit(1);
  }
  console.log("\nAll PDR workflow & permissions tests passed ✅");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
