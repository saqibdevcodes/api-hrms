// services/pdrService.ts
import {
  PdrOverallStatus,
  PdrStatus,
  UserRank,
  Role,
  Prisma,
} from "@prisma/client";
import { prisma } from "../lib/prisma";
import {
  queuePdrCreatedEmail,
  queuePdrStatusEmail,
} from "../queues/email.jobs";

import { getSocketManager } from "../index";

import { NotificationService } from "../services/notificationService";

type TeamHierarchyNode = {
  pdr: Prisma.PdrGetPayload<{
    include: {
      user: {
        select: {
          id: true;
          firstName: true;
          lastName: true;
          userRank: true;
          email: true;
        };
      };
    };
  }>;
  children: TeamHierarchyNode[];
};

const pdrInclude = {
  company: {
    select: {
      id: true,
      name: true,
      isDefault: true,
    },
  },
  user: {
    select: {
      id: true,
      employeeId: true,
      firstName: true,
      lastName: true,
      officialEmail: true,
      position: true,
      department: true,
    },
  },
  linemanager: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      officialEmail: true,
    },
  },
  director: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      officialEmail: true,
    },
  },
  comments: {
    where: {
      commentType: "REVERT",
      isResolved: false,
    },
    orderBy: { datetime: "desc" as const },
  },
};

export interface PdrCreationData {
  userId: string;
  companyId: string;
  /** Stored on `pdr.linemanager_id`. */
  linemanager_id?: string;
  directorId?: string;
  pdrCycle: string;
  pdrCycleId?: number;
  phaseDeadlines?: PdrPhaseDeadlinesInput;
}

export interface PdrPhaseDeadlineInput {
  noRestriction?: boolean;
  deadline?: string | Date | null;
}

export interface PdrPhaseDeadlinesInput {
  employeeAccess?: PdrPhaseDeadlineInput;
  hrEmployeeApproval?: PdrPhaseDeadlineInput;
  managerAccess?: PdrPhaseDeadlineInput;
  hrManagerApproval?: PdrPhaseDeadlineInput;
  directorReview?: PdrPhaseDeadlineInput;
  employeeAcknowledgement?: PdrPhaseDeadlineInput;
}

export type PdrPhaseKey =
  | "employeeAccess"
  | "hrEmployeeApproval"
  | "managerAccess"
  | "hrManagerApproval"
  | "directorReview"
  | "employeeAcknowledgement";

export interface PdrTransitionData {
  pdrId: number;
  userId: string;
  userRole: string;
  userRank?: string; // Add userRank to interface
  comment?: string;
  /** HR revert message shown in notification email */
  revertMessage?: string;
}

export interface PdrOverallSummary {
  total: number;
  completed: number;
  pending: number;
  inProgress: number;
}

export class PdrService {
  private static toDateOrNull(value?: string | Date | null): Date | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new Error("Invalid PDR deadline date");
    }
    return date;
  }

  private static mapPhaseDeadlines(deadlines?: PdrPhaseDeadlinesInput) {
    const stage = (key: keyof PdrPhaseDeadlinesInput) => {
      const value = deadlines?.[key];
      const noRestriction = value?.noRestriction !== false;
      return {
        noRestriction,
        deadline: noRestriction ? null : this.toDateOrNull(value?.deadline),
      };
    };

    const employeeAccess = stage("employeeAccess");
    const hrEmployeeApproval = stage("hrEmployeeApproval");
    const managerAccess = stage("managerAccess");
    const hrManagerApproval = stage("hrManagerApproval");
    const directorReview = stage("directorReview");
    const employeeAcknowledgement = stage("employeeAcknowledgement");

    return {
      employeeAccessNoRestriction: employeeAccess.noRestriction,
      employeeAccessDeadline: employeeAccess.deadline,
      hrEmployeeApprovalNoRestriction: hrEmployeeApproval.noRestriction,
      hrEmployeeApprovalDeadline: hrEmployeeApproval.deadline,
      managerAccessNoRestriction: managerAccess.noRestriction,
      managerAccessDeadline: managerAccess.deadline,
      hrManagerApprovalNoRestriction: hrManagerApproval.noRestriction,
      hrManagerApprovalDeadline: hrManagerApproval.deadline,
      directorReviewNoRestriction: directorReview.noRestriction,
      directorReviewDeadline: directorReview.deadline,
      employeeAcknowledgementNoRestriction: employeeAcknowledgement.noRestriction,
      employeeAcknowledgementDeadline: employeeAcknowledgement.deadline,
    };
  }

  private static buildPartialPhaseDeadlinesUpdate(
    deadlines?: PdrPhaseDeadlinesInput,
  ): Record<string, Date | boolean | null> {
    if (!deadlines) return {};
    const fieldMap: Record<
      keyof PdrPhaseDeadlinesInput,
      { noRestriction: string; deadline: string }
    > = {
      employeeAccess: {
        noRestriction: "employeeAccessNoRestriction",
        deadline: "employeeAccessDeadline",
      },
      hrEmployeeApproval: {
        noRestriction: "hrEmployeeApprovalNoRestriction",
        deadline: "hrEmployeeApprovalDeadline",
      },
      managerAccess: {
        noRestriction: "managerAccessNoRestriction",
        deadline: "managerAccessDeadline",
      },
      hrManagerApproval: {
        noRestriction: "hrManagerApprovalNoRestriction",
        deadline: "hrManagerApprovalDeadline",
      },
      directorReview: {
        noRestriction: "directorReviewNoRestriction",
        deadline: "directorReviewDeadline",
      },
      employeeAcknowledgement: {
        noRestriction: "employeeAcknowledgementNoRestriction",
        deadline: "employeeAcknowledgementDeadline",
      },
    };

    const update: Record<string, Date | boolean | null> = {};
    for (const key of Object.keys(fieldMap) as (keyof PdrPhaseDeadlinesInput)[]) {
      const value = deadlines[key];
      if (!value) continue;
      const noRestriction = value.noRestriction !== false;
      update[fieldMap[key].noRestriction] = noRestriction;
      update[fieldMap[key].deadline] = noRestriction
        ? null
        : this.toDateOrNull(value.deadline);
    }
    return update;
  }

  static assertPhaseOpen(pdr: any, phase: PdrPhaseKey) {
    const config: Record<PdrPhaseKey, { noRestriction: string; deadline: string; label: string }> = {
      employeeAccess: {
        noRestriction: "employeeAccessNoRestriction",
        deadline: "employeeAccessDeadline",
        label: "Employee filling",
      },
      hrEmployeeApproval: {
        noRestriction: "hrEmployeeApprovalNoRestriction",
        deadline: "hrEmployeeApprovalDeadline",
        label: "HR employee approval",
      },
      managerAccess: {
        noRestriction: "managerAccessNoRestriction",
        deadline: "managerAccessDeadline",
        label: "Manager filling",
      },
      hrManagerApproval: {
        noRestriction: "hrManagerApprovalNoRestriction",
        deadline: "hrManagerApprovalDeadline",
        label: "HR manager approval",
      },
      directorReview: {
        noRestriction: "directorReviewNoRestriction",
        deadline: "directorReviewDeadline",
        label: "Director review",
      },
      employeeAcknowledgement: {
        noRestriction: "employeeAcknowledgementNoRestriction",
        deadline: "employeeAcknowledgementDeadline",
        label: "Employee acknowledgement",
      },
    };

    const phaseConfig = config[phase];
    if (pdr[phaseConfig.noRestriction]) return;

    const deadline = pdr[phaseConfig.deadline] ? new Date(pdr[phaseConfig.deadline]) : null;
    if (!deadline) return;

    if (new Date() > deadline) {
      throw new Error(`${phaseConfig.label} deadline has passed`);
    }
  }

  static getPhaseForStatus(status: PdrOverallStatus): PdrPhaseKey | null {
    if (
      ([
        PdrOverallStatus.CREATED_BY_HR,
        PdrOverallStatus.EMPLOYEE_PENDING,
        PdrOverallStatus.HR_REVERTED_TO_EMPLOYEE,
      ] as PdrOverallStatus[]).includes(status)
    ) {
      return "employeeAccess";
    }

    if (
      ([
        PdrOverallStatus.EMPLOYEE_SUBMITTED_TO_HR,
        PdrOverallStatus.HR_REVIEWING_EMPLOYEE,
      ] as PdrOverallStatus[]).includes(status)
    ) {
      return "hrEmployeeApproval";
    }

    if (
      ([
        PdrOverallStatus.HR_APPROVED_EMPLOYEE,
        PdrOverallStatus.MANAGER_PENDING,
        PdrOverallStatus.HR_REVERTED_TO_MANAGER,
        PdrOverallStatus.EMPLOYEE_REVERT_TO_MANAGER,
        PdrOverallStatus.MANAGER_REVISING,
      ] as PdrOverallStatus[]).includes(status)
    ) {
      return "managerAccess";
    }

    if (
      ([
        PdrOverallStatus.MANAGER_SUBMITTED_TO_HR,
        PdrOverallStatus.HR_REVIEWING_MANAGER,
      ] as PdrOverallStatus[]).includes(status)
    ) {
      return "hrManagerApproval";
    }

    if (
      ([
        PdrOverallStatus.HR_APPROVED_MANAGER,
        PdrOverallStatus.EMPLOYEE_ACKNOWLEDGED,
        PdrOverallStatus.DIRECTOR_REVIEWING,
      ] as PdrOverallStatus[]).includes(status)
    ) {
      return "directorReview";
    }

    if (
      ([
        PdrOverallStatus.DIRECTOR_REVIEWED,
        PdrOverallStatus.EMPLOYEE_ACKNOWLEDGING,
      ] as PdrOverallStatus[]).includes(status)
    ) {
      return "employeeAcknowledgement";
    }

    return null;
  }

  static async getCycles() {
    const [dbCycles, distinctPdrCycles] = await Promise.all([
      prisma.pdrCycle.findMany({
        orderBy: [{ isActive: "desc" }, { startDate: "desc" }, { id: "desc" }],
      }),
      prisma.pdr.findMany({
        where: { pdr_cycle: { not: null } },
        distinct: ["pdr_cycle"],
        select: { pdr_cycle: true },
      }),
    ]);

    const seen = new Set<string>(dbCycles.map((c) => c.name));
    const combined: any[] = [...dbCycles];

    for (const row of distinctPdrCycles) {
      const name = row.pdr_cycle?.trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        combined.push({
          id: 0,
          name,
          description: null,
          startDate: null,
          endDate: null,
          isActive: true,
        });
      }
    }

    const extractYear = (name: string) => {
      const match = name.match(/\b(20\d{2})\b/);
      return match ? Number(match[1]) : 0;
    };

    const effectiveTime = (item: { startDate?: Date | string | null; name?: string | null }) => {
      if (item.startDate) {
        const ts = new Date(item.startDate).getTime();
        if (!Number.isNaN(ts)) return ts;
      }
      const yr = extractYear(item.name || "");
      return yr ? Date.UTC(yr, 0, 1) : 0;
    };

    combined.sort((a, b) => {
      const aTime = effectiveTime(a);
      const bTime = effectiveTime(b);
      if (aTime !== bTime) return bTime - aTime;
      const aYear = extractYear(a.name || "");
      const bYear = extractYear(b.name || "");
      if (aYear !== bYear) return bYear - aYear;
      if (Boolean(a.isActive) !== Boolean(b.isActive)) return a.isActive ? -1 : 1;
      return String(b.name || "").localeCompare(String(a.name || ""));
    });

    return combined;
  }

  static async getAssignableReviewers() {
    const users = await prisma.user.findMany({
      where: {
        isActive: true,
        userRank: { in: [UserRank.LINE_MANAGER, UserRank.DIRECTOR] },
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        officialEmail: true,
        email: true,
        userRank: true,
        role: true,
      },
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    });

    return {
      lineManagers: users.filter((u) => u.userRank === UserRank.LINE_MANAGER),
      managingPartners: users.filter((u) => u.userRank === UserRank.DIRECTOR),
    };
  }

  static async createCycle(data: {
    name: string;
    description?: string;
    startDate?: string | Date | null;
    endDate?: string | Date | null;
    createdBy?: string;
  }) {
    const name = data.name.trim();
    if (!name) {
      throw new Error("Cycle name is required");
    }

    const startDate = this.toDateOrNull(data.startDate);
    const endDate = this.toDateOrNull(data.endDate);

    if (startDate && endDate && startDate > endDate) {
      throw new Error("Cycle start date must be before end date");
    }

    return prisma.pdrCycle.create({
      data: {
        name,
        description: data.description?.trim() || null,
        startDate,
        endDate,
        createdBy: data.createdBy,
      },
    });
  }

  /**
   * Split `users.manager` into candidates (single email or comma/semicolon-separated).
   */
  private static parseManagerFieldTokens(managerField: string): string[] {
    return managerField
      .split(/[,;\n\r]+/)
      .map((s) => s.replace(/[\u200B-\u200D\uFEFF]/g, "").trim())
      .filter((s) => s.length > 0);
  }

  /** Substrings from a token that might be an email (`users.email`, `officialEmail`, `personalEmail`). */
  private static emailCandidatesFromToken(token: string): string[] {
    const t = token.trim();
    if (!t) return [];
    const uniq = new Set<string>();
    const extracted = Array.from(
      t.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g),
      (m) => m[0],
    );
    for (const e of extracted) uniq.add(e);
    if (t.includes("@")) uniq.add(t);
    if (uniq.size === 0) uniq.add(t);
    return [...uniq];
  }

  /** Case-insensitive match on login `email`, `officialEmail`, and `personalEmail` (see `employeeController`). */
  private static async lookupUserByEmailAcrossColumns(
    emailLike: string,
  ): Promise<string | undefined> {
    const normalized = emailLike.trim();
    if (!normalized || !normalized.includes("@")) return undefined;
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users
      WHERE LOWER(TRIM(IFNULL(email, ''))) = LOWER(TRIM(${normalized}))
         OR LOWER(TRIM(IFNULL(officialEmail, ''))) = LOWER(TRIM(${normalized}))
         OR LOWER(TRIM(IFNULL(personalEmail, ''))) = LOWER(TRIM(${normalized}))
      LIMIT 1
    `;
    return rows[0]?.id;
  }

  /** Resolve one token to `users.id` (primary key first, then any known email columns, then employeeId). */
  private static async resolveSingleManagerToken(
    token: string,
  ): Promise<string | undefined> {
    if (!token?.trim()) return undefined;
    const t = token.trim();

    const byId = await prisma.user.findUnique({
      where: { id: t },
      select: { id: true },
    });
    if (byId) return byId.id;

    const forEmailAttempts = this.emailCandidatesFromToken(t);
    for (const candidate of forEmailAttempts) {
      const byExact = await prisma.user.findUnique({
        where: { email: candidate },
        select: { id: true },
      });
      if (byExact) return byExact.id;

      const byAnyColumn = await this.lookupUserByEmailAcrossColumns(candidate);
      if (byAnyColumn) return byAnyColumn;
    }

    const byEmp = await prisma.user.findFirst({
      where: { employeeId: t },
      select: { id: true },
    });
    return byEmp?.id;
  }

  /**
   * Map `users.manager` to a `users.id` for `pdr.linemanager_id`.
   * Stores supervisor email(s): one for EMPLOYEE, comma-separated for LINE_MANAGER.
   * Tries every token until one matches (first missing user in list no longer blocks later emails).
   */
  private static async resolveManagerFieldToLineManagerUserId(
    managerField: string | null | undefined,
  ): Promise<string | undefined> {
    if (!managerField?.trim()) return undefined;
    const tokens = this.parseManagerFieldTokens(managerField);
    for (const token of tokens) {
      const id = await this.resolveSingleManagerToken(token);
      if (id) return id;
    }
    return undefined;
  }

  /**
   * Status transition map - defines valid transitions and who can make them
   */
  private static statusTransitions: Record<
    PdrOverallStatus,
    { nextStatus: PdrOverallStatus; allowedRoles: string[] }[]
  > = {
    CREATED_BY_HR: [
      {
        nextStatus: PdrOverallStatus.EMPLOYEE_PENDING,
        allowedRoles: ["EMPLOYEE", "HR"],
      },
    ],
    EMPLOYEE_PENDING: [
      {
        nextStatus: "EMPLOYEE_SUBMITTED_TO_HR",
        allowedRoles: ["EMPLOYEE"],
      },
    ],

    EMPLOYEE_FILLING: [
      {
        nextStatus: "EMPLOYEE_SUBMITTED_TO_HR",
        allowedRoles: ["EMPLOYEE"],
      },
    ],
    EMPLOYEE_SUBMITTED_TO_HR: [
      {
        nextStatus: PdrOverallStatus.HR_REVIEWING_EMPLOYEE,
        allowedRoles: ["HR"],
      },
      {
        nextStatus: PdrOverallStatus.HR_REVERTED_TO_EMPLOYEE,
        allowedRoles: ["HR"],
      },
    ],
    HR_REVIEWING_EMPLOYEE: [
      {
        nextStatus: PdrOverallStatus.HR_APPROVED_EMPLOYEE,
        allowedRoles: ["HR"],
      },
      {
        nextStatus: PdrOverallStatus.HR_REVERTED_TO_EMPLOYEE,
        allowedRoles: ["HR"],
      },
    ],
    HR_REVERTED_TO_EMPLOYEE: [
      {
        nextStatus: PdrOverallStatus.EMPLOYEE_PENDING,
        allowedRoles: ["EMPLOYEE"],
      },
    ],
    HR_APPROVED_EMPLOYEE: [
      {
        nextStatus: PdrOverallStatus.MANAGER_PENDING,
        allowedRoles: ["LINE_MANAGER", "HR"],
      },
    ],
    MANAGER_FILLING: [
      {
        nextStatus: PdrOverallStatus.MANAGER_SUBMITTED_TO_HR,
        allowedRoles: ["LINE_MANAGER"],
      },
    ],
    MANAGER_PENDING: [
      {
        nextStatus: PdrOverallStatus.MANAGER_SUBMITTED_TO_HR,
        allowedRoles: ["LINE_MANAGER"],
      },
    ],
    MANAGER_SUBMITTED_TO_HR: [
      {
        nextStatus: PdrOverallStatus.HR_REVIEWING_MANAGER,
        allowedRoles: ["HR"],
      },
      {
        nextStatus: PdrOverallStatus.HR_REVERTED_TO_MANAGER,
        allowedRoles: ["HR"],
      },
    ],
    HR_REVIEWING_MANAGER: [
      {
        nextStatus: PdrOverallStatus.HR_APPROVED_MANAGER,
        allowedRoles: ["HR"],
      },
      {
        nextStatus: PdrOverallStatus.HR_REVERTED_TO_MANAGER,
        allowedRoles: ["HR"],
      },
    ],
    HR_REVERTED_TO_MANAGER: [
      {
        nextStatus: PdrOverallStatus.MANAGER_PENDING,
        allowedRoles: ["LINE_MANAGER"],
      },
    ],
    HR_APPROVED_MANAGER: [
      {
        nextStatus: PdrOverallStatus.DIRECTOR_REVIEWING,
        allowedRoles: ["DIRECTOR", "ADMIN", "SUPERADMIN"],
      },
    ],
    DIRECTOR_REVIEWING: [
      {
        nextStatus: PdrOverallStatus.DIRECTOR_REVIEWED,
        allowedRoles: ["DIRECTOR", "ADMIN", "SUPERADMIN"],
      },
    ],
    DIRECTOR_REVIEWED: [
      {
        nextStatus: PdrOverallStatus.COMPLETED,
        allowedRoles: ["EMPLOYEE"],
      },
    ],
    EMPLOYEE_ACKNOWLEDGING: [
      {
        nextStatus: PdrOverallStatus.EMPLOYEE_ACKNOWLEDGED,
        allowedRoles: ["EMPLOYEE"],
      },
      { nextStatus: PdrOverallStatus.COMPLETED, allowedRoles: ["EMPLOYEE"] },
      {
        nextStatus: PdrOverallStatus.EMPLOYEE_DISAGREED,
        allowedRoles: ["EMPLOYEE"],
      },
    ],
    EMPLOYEE_DISAGREED: [
      {
        nextStatus: PdrOverallStatus.EMPLOYEE_REVERT_TO_MANAGER,
        allowedRoles: ["HR"],
      },
    ],
    EMPLOYEE_REVERT_TO_MANAGER: [
      {
        nextStatus: PdrOverallStatus.MANAGER_REVISING,
        allowedRoles: ["LINE_MANAGER"],
      },
    ],
    MANAGER_REVISING: [
      {
        nextStatus: PdrOverallStatus.EMPLOYEE_ACKNOWLEDGING,
        allowedRoles: ["LINE_MANAGER"],
      },
    ],
    EMPLOYEE_ACKNOWLEDGED: [
      {
        nextStatus: PdrOverallStatus.DIRECTOR_REVIEWING,
        allowedRoles: ["DIRECTOR", "ADMIN", "SUPERADMIN"],
      },
    ],
    COMPLETED: [], // No transitions from completed state
  };

  /**
   * Create PDR for a specific employee
   */
  static async createPdr(data: PdrCreationData, createdBy: string) {
    // Check for duplicate PDR in the same cycle
    const existingPdr = await prisma.pdr.findUnique({
      where: {
        userId_pdr_cycle_companyId: {
          userId: data.userId,
          pdr_cycle: data.pdrCycle,
          companyId: data.companyId,
        },
      },
    });

    if (existingPdr) {
      throw new Error(
        `PDR already exists for this employee, company, and cycle`,
      );
    }

    // Get user details to find line manager and director
    const user = await prisma.user.findUnique({
      where: { id: data.userId },
      select: {
        id: true,
        manager: true,
        companyMemberships: { where: { companyId: data.companyId }, select: { companyId: true } },
      },
    });

    if (!user) {
      throw new Error("User not found");
    }
    if (user.companyMemberships.length === 0) {
      throw new Error("Employee is not assigned to the selected company");
    }

    // Line manager: explicit `linemanager_id` (HR) when it is a real `users.id`;
    // otherwise treat value like `manager` (email / id / employeeId).
    // If omitted, derive from `User.manager` (single or comma-separated emails).
    let linemanagerId = data.linemanager_id?.trim() || undefined;
    if (linemanagerId) {
      const exists = await prisma.user.findUnique({
        where: { id: linemanagerId },
        select: { id: true },
      });
      if (!exists) {
        linemanagerId =
          (await this.resolveSingleManagerToken(linemanagerId)) ?? undefined;
      }
    } else {
      linemanagerId = await this.resolveManagerFieldToLineManagerUserId(
        user.manager,
      );
    }
    if (linemanagerId) {
      const managerMembership = await prisma.companyEmployee.findUnique({
        where: {
          companyId_userId: { companyId: data.companyId, userId: linemanagerId },
        },
        select: { userId: true },
      });
      if (!managerMembership) {
        throw new Error("Selected line manager is not assigned to the selected company");
      }
    }

    // Find director if not provided
    let directorId = data.directorId;
    if (!directorId) {
      const director = await prisma.user.findFirst({
        where: {
          userRank: UserRank.DIRECTOR,
          companyMemberships: { some: { companyId: data.companyId } },
        },
      });
      directorId = director?.id;
    }
    if (directorId) {
      const directorMembership = await prisma.companyEmployee.findUnique({
        where: {
          companyId_userId: { companyId: data.companyId, userId: directorId },
        },
        select: { userId: true },
      });
      if (!directorMembership) {
        throw new Error("Selected director is not assigned to the selected company");
      }
    }

    let cycleId = data.pdrCycleId;
    if (cycleId) {
      const cycle = await prisma.pdrCycle.findUnique({
        where: { id: cycleId },
        select: { id: true, name: true },
      });
      if (!cycle) {
        throw new Error("Selected PDR cycle was not found");
      }
      if (!data.pdrCycle) {
        data.pdrCycle = cycle.name;
      }
    } else {
      const cycle = await prisma.pdrCycle.findUnique({
        where: { name: data.pdrCycle },
        select: { id: true },
      });
      cycleId = cycle?.id;
    }

    const pdr = await prisma.pdr.create({
      data: {
        userId: data.userId,
        companyId: data.companyId,
        pdr_cycle: data.pdrCycle,
        pdrCycleId: cycleId,
        linemanager_id: linemanagerId,
        director_id: directorId,
        overallStatus: PdrOverallStatus.CREATED_BY_HR,
        lastModifiedBy: createdBy,
        ...this.mapPhaseDeadlines(data.phaseDeadlines),
      },
      include: {
        user: {
          select: {
            id: true,
            employeeId: true,
            firstName: true,
            lastName: true,
            officialEmail: true,
          },
        },
        linemanager: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            officialEmail: true,
          },
        },
        director: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            officialEmail: true,
          },
        },
      },
    });

    await queuePdrCreatedEmail(pdr.id.toString());

    // In-app notification: employee + line manager
    try {
      const socketManager = getSocketManager();
      const notificationService = new NotificationService(socketManager);
      const employeeName = `${pdr.user.firstName} ${pdr.user.lastName}`;
      await notificationService.sendPdrCreatedNotification(
        pdr.user.id,
        employeeName,
        pdr.pdr_cycle ?? "",
        pdr.linemanager?.id,
      );
    } catch (notificationError) {
      console.error("Error sending PDR created notification:", notificationError);
    }

    return pdr;
  }

  /**
   * Create PDRs for all employees in a department or all employees
   */
  static async createBulkPdrs(
    pdrCycle: string,
    createdBy: string,
    departmentId?: string,
    userIds?: string[],
    pdrCycleId?: number,
    phaseDeadlines?: PdrPhaseDeadlinesInput,
    companyId?: string,
  ) {
    if (!companyId) throw new Error("Company is required");
    const whereClause: any = {
      role: Role.EMPLOYEE,
      isActive: true,
      hasSystemAccess: true,
      companyMemberships: { some: { companyId } },
    };

    if (userIds?.length) {
      whereClause.id = { in: [...new Set(userIds)] };
    }

    if (departmentId) {
      whereClause.departmentId = departmentId;
    }

    const employees = await prisma.user.findMany({
      where: whereClause,
      select: { id: true },
    });

    const results = {
      created: [] as any[],
      skipped: [] as any[],
      errors: [] as any[],
    };

    const users = [] as string[];

    for (const employee of employees) {
      try {
        // `linemanager_id` FK → `users.id`; resolved from `users.manager` in `createPdr`.
        const pdr = await this.createPdr(
          {
            userId: employee.id,
            companyId,
            pdrCycle,
            pdrCycleId,
            phaseDeadlines,
          },
          createdBy,
        );
        results.created.push(pdr);
        users.push(employee.id);

      } catch (error: any) {
        if (error.message.includes("already exists")) {
          results.skipped.push({ userId: employee.id, reason: error.message });
        } else {
          results.errors.push({ userId: employee.id, error: error.message });
        }
      }
    }

      // Individual per-employee notifications are already sent inside createPdr above.



    return results;
  }

  /**
   * Validate if user can perform transition
   *
   * Manager and director transitions are PDR-assignment-scoped: the actor
   * must be the person the PDR actually assigns (`linemanager_id` /
   * `director_id`). A global userRank alone never authorises them.
   * HR keeps its existing override through the explicit "HR" allowedRoles.
   */
  static canTransition(
    currentStatus: PdrOverallStatus,
    targetStatus: PdrOverallStatus,
    userRole: string,
    userRank?: string,
    assignment?: {
      actorId: string;
      linemanager_id?: string | null;
      director_id?: string | null;
    },
  ): boolean {
    const transitions = this.statusTransitions[currentStatus];
    if (!transitions) return false;

    const validTransition = transitions.find(
      (t) => t.nextStatus === targetStatus,
    );
    if (!validTransition) return false;

    const allowedRoles = validTransition.allowedRoles;
    const isHR =
      userRole === "HR" || userRole === "ADMIN" || userRole === "SUPERADMIN";
    const isAdminOverride =
      userRole === "ADMIN" || userRole === "SUPERADMIN";

    // Check if transition allows Admin/SuperAdmin override (e.g., director review)
    if (
      (allowedRoles.includes("ADMIN") || allowedRoles.includes("SUPERADMIN")) &&
      isAdminOverride
    ) {
      return true;
    }

    // Check if transition requires HR role (HR, ADMIN, SUPERADMIN)
    if (allowedRoles.includes("HR") && isHR) {
      return true;
    }

    const requiresManager = allowedRoles.includes("LINE_MANAGER");
    const requiresDirector = allowedRoles.includes("DIRECTOR");

    if (requiresManager || requiresDirector) {
      // Assignment-scoped responsibility (see doc comment above).
      if (assignment) {
        return requiresManager
          ? assignment.linemanager_id === assignment.actorId
          : assignment.director_id === assignment.actorId;
      }
      // Legacy fallback for callers that provide no assignment context.
      return requiresManager
        ? userRank === "LINE_MANAGER"
        : userRank === "DIRECTOR" || userRole === "DIRECTOR";
    }

    // Check other roles
    return allowedRoles.some((role) => role === userRole);
  }

  /**
   * Transition PDR to next status
   */
  static async transitionStatus(
    data: PdrTransitionData,
    targetStatus: PdrOverallStatus,
  ) {
    const pdr = await prisma.pdr.findUnique({
      where: { id: data.pdrId },
      include: { user: true },
    });

    if (!pdr) {
      throw new Error("PDR not found");
    }

    if (pdr.isCompleted) {
      throw new Error("Cannot modify completed PDR");
    }

    // Validate transition
    const canTransition = this.canTransition(
      pdr.overallStatus,
      targetStatus,
      data.userRole,
      data.userRank, // Pass userRank separately
      {
        actorId: data.userId,
        linemanager_id: pdr.linemanager_id,
        director_id: pdr.director_id,
      },
    );

    if (!canTransition) {
      throw new Error(
        `Invalid transition from ${pdr.overallStatus} to ${targetStatus} for role ${data.userRole}`,
      );
    }

    // Update PDR status and create transition record
    const updatedPdr = await prisma.$transaction(async (tx: any) => {
      // Create transition record
      await tx.pdrStatusTransition.create({
        data: {
          pdrId: data.pdrId,
          fromStatus: pdr.overallStatus,
          toStatus: targetStatus,
          changedBy: data.userId,
          changedByRole: data.userRole,
          comment: data.comment,
        },
      });

      // Update PDR status
      const updated = await tx.pdr.update({
        where: { id: data.pdrId },
        data: {
          overallStatus: targetStatus,
          lastModifiedBy: data.userId,
          isCompleted: targetStatus === PdrOverallStatus.COMPLETED,
          completedAt:
            targetStatus === PdrOverallStatus.COMPLETED
              ? new Date()
              : undefined,
        },
        include: {
          user: {
            select: {
              id: true,
              employeeId: true,
              firstName: true,
              lastName: true,
              officialEmail: true,
            },
          },
          linemanager: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              officialEmail: true,
            },
          },
          director: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              officialEmail: true,
            },
          },
        },
      });

      return updated;
    });

    const fromStatus = pdr.overallStatus;
    await queuePdrStatusEmail({
      pdrId: data.pdrId,
      targetStatus,
      fromStatus,
      revertMessage: data.revertMessage,
    });

    // In-app notifications per target status
    try {
      const socketManager = getSocketManager();
      const notificationService = new NotificationService(socketManager);
      const employeeName = `${updatedPdr.user.firstName} ${updatedPdr.user.lastName}`;
      const cycle = updatedPdr.pdr_cycle;
      const employeeUserId = updatedPdr.user.id;
      const lineManagerUserId = updatedPdr.linemanager?.id;
      const directorUserId = updatedPdr.director?.id;

      switch (targetStatus) {
        case PdrOverallStatus.EMPLOYEE_SUBMITTED_TO_HR:
          await notificationService.sendPdrSubmittedToHRNotification(
            employeeName,
            "EMPLOYEE",
            cycle,
          );
          break;

        case PdrOverallStatus.MANAGER_SUBMITTED_TO_HR:
          await notificationService.sendPdrSubmittedToHRNotification(
            employeeName,
            "MANAGER",
            cycle,
          );
          break;

        case PdrOverallStatus.EMPLOYEE_ACKNOWLEDGING:
          await notificationService.sendPdrAcknowledgementRequiredNotification(
            employeeUserId,
            cycle,
          );
          break;

        case PdrOverallStatus.HR_APPROVED_EMPLOYEE:
          if (lineManagerUserId) {
            await notificationService.sendPdrEmployeeSectionApprovedNotification(
              lineManagerUserId,
              employeeName,
              cycle,
            );
          }
          break;

        case PdrOverallStatus.HR_APPROVED_MANAGER:
          if (directorUserId) {
            await notificationService.sendPdrManagerSectionApprovedNotification(
              directorUserId,
              employeeName,
              cycle,
            );
          }
          break;

        case PdrOverallStatus.HR_REVERTED_TO_EMPLOYEE:
          await notificationService.sendPdrRevertedToEmployeeNotification(
            employeeUserId,
            cycle,
            data.revertMessage,
          );
          break;

        case PdrOverallStatus.HR_REVERTED_TO_MANAGER:
          if (lineManagerUserId) {
            await notificationService.sendPdrRevertedToManagerNotification(
              lineManagerUserId,
              employeeName,
              cycle,
              data.revertMessage,
            );
          }
          break;

        case PdrOverallStatus.MANAGER_PENDING:
          if (lineManagerUserId) {
            await notificationService.sendPdrManagerPendingNotification(
              lineManagerUserId,
              employeeName,
              cycle,
              false,
            );
          }
          break;

        case PdrOverallStatus.MANAGER_REVISING:
          if (lineManagerUserId) {
            await notificationService.sendPdrManagerPendingNotification(
              lineManagerUserId,
              employeeName,
              cycle,
              true,
            );
          }
          break;

        case PdrOverallStatus.DIRECTOR_REVIEWED:
          await notificationService.sendPdrDirectorReviewedNotification(
            employeeUserId,
            cycle,
          );
          break;

        case PdrOverallStatus.COMPLETED:
          await notificationService.sendPdrCompletedNotification(
            employeeUserId,
            employeeName,
            cycle,
          );
          break;

        case PdrOverallStatus.EMPLOYEE_DISAGREED:
          await notificationService.sendPdrDisagreedNotification(
            employeeName,
            cycle,
          );
          break;

        default:
          break;
      }
    } catch (notificationError) {
      console.error(
        "Error sending PDR transition notification:",
        notificationError,
      );
    }

    return updatedPdr;
  }

  /**
   * Send revert message (HR to Employee/Manager) using PdrComment
   */
  static async sendRevertMessage(
    pdrId: number,
    sentBy: string,
    sentByRole: string,
    sentTo: string,
    message: string,
    currentStatus: string,
  ) {
    const revertComment = await prisma.pdrComment.create({
      data: {
        pdr_id: pdrId,
        employee_type: sentByRole,
        pdr_status_type: currentStatus,
        description: message,
        commentType: "REVERT",
        sentTo: sentTo,
        isResolved: false,
      },
    });

    return revertComment;
  }

  /**
   * Get PDRs for a specific user (based on their role)
   */
  /**
   * PDR counts for a scope (not affected by status/cycle/pagination filters).
   * pending = not started (CREATED_BY_HR)
   * inProgress = all other non-completed PDRs
   */
  static async getPdrSummary(
    scopeWhere: Record<string, unknown>,
  ): Promise<PdrOverallSummary> {
    const [total, completed, pending, inProgress] = await Promise.all([
      prisma.pdr.count({ where: scopeWhere }),
      prisma.pdr.count({ where: { ...scopeWhere, isCompleted: true } }),
      prisma.pdr.count({
        where: {
          ...scopeWhere,
          isCompleted: false,
          overallStatus: {
            in: [PdrOverallStatus.CREATED_BY_HR, PdrOverallStatus.EMPLOYEE_PENDING],
          },
        },
      }),
      prisma.pdr.count({
        where: {
          ...scopeWhere,
          isCompleted: false,
          overallStatus: {
            notIn: [PdrOverallStatus.CREATED_BY_HR, PdrOverallStatus.EMPLOYEE_PENDING],
          },
        },
      }),
    ]);

    return { total, completed, pending, inProgress };
  }

  /**
   * Scope for summary cards — mirrors HR section tabs / Admin employee list.
   * Returns null when summary should not be computed.
   */
  private static buildSummaryScopeWhere(
    userId: string,
    userRole: Role,
    _userRank?: UserRank,
    section?: "mine" | "team" | "all",
  ): Record<string, unknown> | null {
    const isHR = userRole === Role.HR;
    const isAdmin = userRole === Role.ADMIN || userRole === Role.SUPERADMIN;

    if (isHR || isAdmin) {
      if (section === "mine") {
        return { userId };
      }
      if (section === "team") {
        return {
          AND: [{ linemanager_id: userId }, { userId: { not: userId } }],
        };
      }
      return {};
    }

    return null;
  }

  /**
   * Returns all PDR IDs visible to a line manager via direct or recursive
   * subordinate assignments, strictly scoped per (pdr_cycle, companyId) so
   * managing someone in one cycle/company never leaks their PDRs from other
   * cycles or companies.
   */
  private static async getLineManagerHierarchyPdrIds(
    managerId: string,
  ): Promise<number[]> {
    const visiblePdrIds = new Set<number>();
    const directPdrs = await prisma.pdr.findMany({
      where: { linemanager_id: managerId },
      select: {
        id: true,
        userId: true,
        pdr_cycle: true,
        companyId: true,
      },
    });

    // Group frontier by (pdr_cycle, companyId)
    const scopeQueue = new Map<
      string,
      { pdr_cycle: string | null; companyId: string; managerIds: Set<string> }
    >();

    for (const pdr of directPdrs) {
      visiblePdrIds.add(pdr.id);
      const key = `${pdr.companyId}::${pdr.pdr_cycle ?? ""}`;
      let bucket = scopeQueue.get(key);
      if (!bucket) {
        bucket = {
          pdr_cycle: pdr.pdr_cycle,
          companyId: pdr.companyId,
          managerIds: new Set<string>(),
        };
        scopeQueue.set(key, bucket);
      }
      bucket.managerIds.add(pdr.userId);
    }

    for (const bucket of scopeQueue.values()) {
      const visitedManagers = new Set<string>([managerId]);
      let frontier = [...bucket.managerIds].filter((id) => !visitedManagers.has(id));

      while (frontier.length > 0) {
        for (const id of frontier) visitedManagers.add(id);

        const nextPdrs = await prisma.pdr.findMany({
          where: {
            linemanager_id: { in: frontier },
            companyId: bucket.companyId,
            pdr_cycle: bucket.pdr_cycle,
          },
          select: {
            id: true,
            userId: true,
          },
        });

        const nextFrontier = new Set<string>();
        for (const pdr of nextPdrs) {
          visiblePdrIds.add(pdr.id);
          if (!visitedManagers.has(pdr.userId)) {
            nextFrontier.add(pdr.userId);
          }
        }
        frontier = [...nextFrontier];
      }
    }

    return [...visiblePdrIds];
  }

  private static async getTeamHierarchy(
    managerId: string,
    scope?: { companyId: string; pdr_cycle: string | null },
    visited = new Set<string>([managerId]),
  ): Promise<TeamHierarchyNode[]> {
    const directReports = await prisma.pdr.findMany({
      where: {
        linemanager_id: managerId,
        ...(scope && {
          companyId: scope.companyId,
          pdr_cycle: scope.pdr_cycle,
        }),
      },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            userRank: true,
            email: true,
          },
        },
      },
    });

    return Promise.all(
      directReports.map(
        async (pdr): Promise<TeamHierarchyNode> => {
          if (visited.has(pdr.userId)) {
            return { pdr, children: [] };
          }
          const branchVisited = new Set(visited);
          branchVisited.add(pdr.userId);
          return {
            pdr,
            children: await this.getTeamHierarchy(
              pdr.userId,
              { companyId: pdr.companyId, pdr_cycle: pdr.pdr_cycle },
              branchVisited,
            ),
          };
        },
      ),
    );
  }

  static async getPdrsForUser(
    userId: string,
    userRole: Role,
    userRank?: UserRank,
    filters?: {
      page?: number;
      limit?: number;
      status?: PdrOverallStatus;
      cycle?: string;
      section?: "mine" | "team" | "all"; // Section filter for HR users
      department?: string; // New department filter
      companyId?: string;
      includeSummary?: boolean;
      search?: string;
    },
  ) {
    const page = filters?.page || 1;

    const rawLimit = filters?.limit || 10;
    const isUnlimited = rawLimit === -1;


    // When unlimited, don't pass skip/take to Prisma
    const take = isUnlimited ? undefined : rawLimit;
    const skip = isUnlimited ? undefined : (page - 1) * rawLimit;

    // const limit = filters?.limit || 10;    

    let baseWhereClause: any = {};
    const isHR = userRole === Role.HR; // HR role only
    const isAdmin = userRole === Role.ADMIN || userRole === Role.SUPERADMIN;

    const buildCommonFilterAnd = () => {
      const AND: any[] = [];

      if (filters?.status) {
        AND.push({ overallStatus: filters.status });
      }

      if (filters?.cycle) {
        AND.push({ pdr_cycle: filters.cycle });
      }

      if (filters?.companyId) {
        AND.push({ companyId: filters.companyId });
      }

      if (filters?.department) {
        AND.push({
          user: {
            department: filters.department,
          },
        });
      }

      if (filters?.search?.trim()) {
        const search = filters.search.trim();

        AND.push({
          OR: [
            {
              pdr_cycle: {
                contains: search,
              },
            },
            {
              user: {
                firstName: {
                  contains: search,
                },
              },
            },
            {
              user: {
                lastName: {
                  contains: search,
                },
              },
            },
            {
              user: {
                officialEmail: {
                  contains: search,
                },
              },
            },
          ],
        });
      }

      return AND;
    };

    const applyCommonFilters = (scopeWhere: any) => {
      const commonFilters = buildCommonFilterAnd();

      if (commonFilters.length === 0) {
        return scopeWhere;
      }

      if (!scopeWhere || Object.keys(scopeWhere).length === 0) {
        return { AND: commonFilters };
      }

      return {
        AND: [scopeWhere, ...commonFilters],
      };
    };

    // Section-based filtering for HR, ADMIN, and SUPERADMIN users
    if (isHR || isAdmin) {
      if (filters?.section === "mine") {
        baseWhereClause.userId = userId;
      } else if (filters?.section === "team") {
        baseWhereClause.AND = [
          { linemanager_id: userId },
          { userId: { not: userId } },
        ];
      }
      // section === "all" or omitted: full access to all PDRs
    } else {
      // Non-HR/Admin users: visibility is strictly scoped per PDR assignment
      // + cycle/company-scoped line-manager hierarchy.
      if (userRole === Role.EMPLOYEE) {
        const hierarchyPdrIds = await this.getLineManagerHierarchyPdrIds(userId);

        baseWhereClause.OR = [
          // Own PDRs
          { userId: userId },

          // Cycle/company-scoped direct & indirect subordinate PDRs
          ...(hierarchyPdrIds.length
            ? [{ id: { in: hierarchyPdrIds } }]
            : []),

          // Director-assignment PDRs — visible in BOTH merged pre-director
          // statuses (HR_APPROVED_MANAGER & EMPLOYEE_ACKNOWLEDGED) as well as
          // DIRECTOR_REVIEWING.
          {
            director_id: userId,
            overallStatus: {
              in: [
                PdrOverallStatus.HR_APPROVED_MANAGER,
                PdrOverallStatus.EMPLOYEE_ACKNOWLEDGED,
                PdrOverallStatus.DIRECTOR_REVIEWING,
              ],
            },
          },
        ];
      }
    }

    const whereClause = applyCommonFilters(baseWhereClause);

    const [pdrs, total] = await Promise.all([
      prisma.pdr.findMany({
        where: whereClause,
        ...(skip !== undefined && { skip }),
        ...(take !== undefined && { take }),
        orderBy: {
          user: {
            firstName: "asc",
          },
        },
        include: pdrInclude,
      }),
      prisma.pdr.count({ where: whereClause }),
    ]);

    let teamHierarchy = [] as TeamHierarchyNode[];

    if (userRank === UserRank.LINE_MANAGER) {
      teamHierarchy = await this.getTeamHierarchy(userId);
    }

    let directorPdrLists:
      | {
          ownPdrs: typeof pdrs;
          directorReviewPdrs: typeof pdrs;
          lineManagerReviewPdrs: typeof pdrs;
        }
      | undefined;

    // Assignment-scoped work queues for non-HR users (any rank): the three
    // lists are keyed on the PDR's explicit linemanager_id / director_id,
    // so a user who is line manager on one PDR and director on another sees
    // each PDR under the responsibility the assignment actually gives them.
    if (userRole === Role.EMPLOYEE) {
      const [ownPdrs, directorReviewPdrs, lineManagerReviewPdrs] =
        await Promise.all([
          prisma.pdr.findMany({
            where: applyCommonFilters({
              userId,
            }),
            orderBy: {
              user: {
                firstName: "asc",
              },
            },
            include: pdrInclude,
          }),
          prisma.pdr.findMany({
            where: applyCommonFilters({
              director_id: userId,
              userId: { not: userId },
              overallStatus: {
                in: [
                  PdrOverallStatus.DIRECTOR_REVIEWING,
                  PdrOverallStatus.HR_APPROVED_MANAGER,
                  PdrOverallStatus.EMPLOYEE_ACKNOWLEDGED,
                ],
              },
            }),
            orderBy: {
              user: {
                firstName: "asc",
              },
            },
            include: pdrInclude,
          }),
          prisma.pdr.findMany({
            where: applyCommonFilters({
              linemanager_id: userId,
              userId: { not: userId },
            
              overallStatus: {
                in: [
                  PdrOverallStatus.HR_APPROVED_EMPLOYEE,
                  PdrOverallStatus.MANAGER_PENDING,
                  PdrOverallStatus.HR_REVERTED_TO_MANAGER,
                  PdrOverallStatus.MANAGER_REVISING,
                  PdrOverallStatus.EMPLOYEE_REVERT_TO_MANAGER,
                ],
              },
            }),
            orderBy: {
              user: {
                firstName: "asc",
              },
            },
            include: pdrInclude,
          }),
        ]);

      directorPdrLists = {
        ownPdrs,
        directorReviewPdrs,
        lineManagerReviewPdrs,
      };
    }

    const isPrivilegedViewer =
      userRole === Role.HR ||
      userRole === Role.ADMIN ||
      userRole === Role.SUPERADMIN;

    const result: {
      data: typeof pdrs;
      pagination: {
        currentPage: number;
        totalPages: number;
        totalRecords: number;
        limit: number;
      };
      teamHierarchy?: TeamHierarchyNode[];
      summary?: PdrOverallSummary;
      directorPdrLists?: {
        ownPdrs: typeof pdrs;
        directorReviewPdrs: typeof pdrs;
        lineManagerReviewPdrs: typeof pdrs;
      };
    } = {
      data: pdrs,
      pagination: {
        currentPage: isUnlimited ? 1 : page,
        totalPages: isUnlimited ? 1 : Math.ceil(total / rawLimit),
        totalRecords: total,
        limit: isUnlimited ? total : rawLimit,
      }
    };

    if (isPrivilegedViewer && filters?.includeSummary) {
      const scopeWhere = this.buildSummaryScopeWhere(
        userId,
        userRole,
        userRank,
        filters?.section,
      );
      if (scopeWhere !== null) {
        result.summary = await this.getPdrSummary(scopeWhere);
      }
    }

    if (teamHierarchy.length > 0) {
      result.teamHierarchy = teamHierarchy;
    }

    if (directorPdrLists) {
      result.directorPdrLists = directorPdrLists;
    }

    return result;
  }

  /**
   * Get single PDR with full details
   */
  static async getPdrById(
    pdrId: number,
    userId: string,
    userRole: Role,
    _userRank?: UserRank,
  ) {
    const pdr = await prisma.pdr.findUnique({
      where: { id: pdrId },
      include: {
        company: {
          select: {
            id: true,
            name: true,
            isDefault: true,
          },
        },
        user: true,
        linemanager: true,
        director: true,
        comments: {
          orderBy: { datetime: "desc" },
        },
        personalQualities: {
          orderBy: { datetime: "desc" },
        },
        goalsTasks: {
          orderBy: { datetime: "desc" },
        },
        overallComments: {
          orderBy: { datetime: "desc" },
        },
        transitions: {
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!pdr) {
      throw new Error("PDR not found");
    }

    let canViewViaHierarchy = false;

    if (
      userRole === Role.EMPLOYEE &&
      pdr.userId !== userId &&
      pdr.linemanager_id !== userId &&
      pdr.director_id !== userId
    ) {
      const visiblePdrIds = await this.getLineManagerHierarchyPdrIds(userId);
      canViewViaHierarchy = visiblePdrIds.includes(pdr.id);
    }

    const hasAccess =
      userRole === Role.SUPERADMIN ||
      userRole === Role.ADMIN ||
      userRole === Role.HR ||
      pdr.userId === userId ||
      pdr.linemanager_id === userId ||
      pdr.director_id === userId ||
      canViewViaHierarchy;

    if (!hasAccess) {
      throw new Error("Access denied to this PDR");
    }

    return pdr;
  }

  /**
   * Delete PDR (HR only)
   */
  static async deletePdr(pdrId: number) {
    const pdr = await prisma.pdr.findUnique({
      where: { id: pdrId },
    });

    if (!pdr) {
      throw new Error("PDR not found");
    }

    if (pdr.isCompleted) {
      throw new Error("Cannot delete completed PDR");
    }

    await prisma.$transaction(async (tx) => {
      await tx.pdrComment.deleteMany({ where: { pdr_id: pdrId } });
      await tx.pdrPersonalQuality.deleteMany({ where: { pdr_id: pdrId } });
      await tx.pdrGoalsTask.deleteMany({ where: { pdr_id: pdrId } });
      await tx.pdrOverallComment.deleteMany({ where: { pdr_id: pdrId } });
      await tx.pdrStatusTransition.deleteMany({ where: { pdrId } });
      await tx.pdr.delete({ where: { id: pdrId } });
    });

    return { success: true, message: "PDR deleted successfully" };
  }


  /**
   * Get PDR statistics for dashboard
   */
  static async getPdrStatistics(filters?: {
    cycle?: string;
    departmentId?: string;
    companyId?: string;
  }) {
    const whereClause: any = {};
    if (filters?.cycle) {
      whereClause.pdr_cycle = filters.cycle;
    }
    if (filters?.companyId) {
      whereClause.companyId = filters.companyId;
    }
    if (filters?.departmentId) {
      whereClause.user = { departmentId: filters.departmentId };
    }

    const [
      total,
      completed,
      pendingAtEmployee,
      pendingAtManager,
      pendingAtDirector,
      pendingAtHR,
    ] = await Promise.all([
      prisma.pdr.count({ where: whereClause }),
      prisma.pdr.count({ where: { ...whereClause, isCompleted: true } }),
      prisma.pdr.count({
        where: {
          ...whereClause,
          overallStatus: {
            in: [
              PdrOverallStatus.EMPLOYEE_PENDING,
              PdrOverallStatus.EMPLOYEE_ACKNOWLEDGING,
            ],
          },
        },
      }),
      prisma.pdr.count({
        where: {
          ...whereClause,
          overallStatus: {
            in: [
              PdrOverallStatus.MANAGER_PENDING,
              PdrOverallStatus.MANAGER_REVISING,
            ],
          },
        },
      }),
      prisma.pdr.count({
        where: {
          ...whereClause,
          overallStatus: PdrOverallStatus.DIRECTOR_REVIEWING,
        },
      }),
      prisma.pdr.count({
        where: {
          ...whereClause,
          overallStatus: {
            in: [
              PdrOverallStatus.HR_REVIEWING_EMPLOYEE,
              PdrOverallStatus.HR_REVIEWING_MANAGER,
            ],
          },
        },
      }),
    ]);

    return {
      total,
      completed,
      pending: total - completed,
      pendingAtEmployee,
      pendingAtManager,
      pendingAtDirector,
      pendingAtHR,
      completionRate: total > 0 ? ((completed / total) * 100).toFixed(2) : "0",
    };
  }

  /**
   * Save PDR Personal Qualities (Part 1)
   */
  static async savePersonalQualities(
    data: {
      pdrId: number;
      employeeType: string; // "EMPLOYEE" or "MANAGER"
      ratings: {
        communication: number;
        innovation: number;
        work_ethics: number;
        teamwork: number;
        maturity: number;
        initiative: number;
        self_management: number;
        customer_focus: number;
        sense_of_responsibilities: number;
        accountability: number;
        work_knowledge: number;
        attendance: number;
        leadership: number;
      };
      comment: string;
    },
    db: any = prisma,
  ) {
    // Check if entry already exists for this PDR and employee type
    const existing = await db.pdrPersonalQuality.findFirst({
      where: {
        pdr_id: data.pdrId,
        employee_type: data.employeeType,
      },
    });

    if (existing) {
      // Update existing
      return await db.pdrPersonalQuality.update({
        where: { id: existing.id },
        data: {
          communication: data.ratings.communication,
          innovation: data.ratings.innovation,
          work_ethics: data.ratings.work_ethics,
          teamwork: data.ratings.teamwork,
          maturity: data.ratings.maturity,
          initiative: data.ratings.initiative,
          self_management: data.ratings.self_management,
          customer_focus: data.ratings.customer_focus,
          sense_of_responsibilities: data.ratings.sense_of_responsibilities,
          accountability: data.ratings.accountability,
          work_knowledge: data.ratings.work_knowledge,
          attendance: data.ratings.attendance,
          leadership: data.ratings.leadership,
          comment: data.comment,
          datetime: new Date(),
        },
      });
    } else {
      // Create new
      return await db.pdrPersonalQuality.create({
        data: {
          pdr_id: data.pdrId,
          employee_type: data.employeeType,
          communication: data.ratings.communication,
          innovation: data.ratings.innovation,
          work_ethics: data.ratings.work_ethics,
          teamwork: data.ratings.teamwork,
          maturity: data.ratings.maturity,
          initiative: data.ratings.initiative,
          self_management: data.ratings.self_management,
          customer_focus: data.ratings.customer_focus,
          sense_of_responsibilities: data.ratings.sense_of_responsibilities,
          accountability: data.ratings.accountability,
          work_knowledge: data.ratings.work_knowledge,
          attendance: data.ratings.attendance,
          leadership: data.ratings.leadership,
          comment: data.comment,
          datetime: new Date(),
        },
      });
    }
  }

  /**
   * Save PDR Goals and Tasks (Part 2) while preserving existing goal IDs and
   * protecting the other party's rating column.
   */
  static async saveGoalsTasks(
    data: {
      pdrId: number;
      actorType?: "EMPLOYEE" | "MANAGER";
      goals: {
        id?: number | string;
        task: string;
        employee_self_rating: number;
        linemanager_rating: number;
      }[];
    },
    db: any = prisma,
  ) {
    const existingGoals = await db.pdrGoalsTask.findMany({
      where: { pdr_id: data.pdrId },
      orderBy: { id: "asc" },
    });
    const existingById = new Map<number, any>(
      existingGoals.map((g: any) => [g.id, g]),
    );

    const validGoals = data.goals.filter(
      (goal) => goal.task && goal.task.trim() !== "",
    );

    if (data.actorType === "MANAGER") {
      // Manager can only update linemanager_rating on existing goals —
      // never overwrite employee task text, employee_self_rating, or delete goals.
      const updatedGoals = [];
      for (const goal of validGoals) {
        const numericId =
          typeof goal.id === "number"
            ? goal.id
            : typeof goal.id === "string" && /^\d+$/.test(goal.id)
              ? Number(goal.id)
              : null;
        const match =
          (numericId !== null ? existingById.get(numericId) : undefined) ||
          existingGoals.find(
            (eg: any) => eg.task.trim() === goal.task.trim(),
          );
        if (match) {
          const updated = await db.pdrGoalsTask.update({
            where: { id: match.id },
            data: {
              linemanager_rating: Number(goal.linemanager_rating) || 0,
              datetime: new Date(),
            },
          });
          updatedGoals.push(updated);
        }
      }
      return updatedGoals;
    }

    // EMPLOYEE (or legacy untyped): preserve existing goal IDs & any existing
    // linemanager_rating when updating in place; delete only goals removed by employee.
    const keptIds = new Set<number>();
    const savedGoals = [];

    for (const goal of validGoals) {
      const numericId =
        typeof goal.id === "number"
          ? goal.id
          : typeof goal.id === "string" && /^\d+$/.test(goal.id)
            ? Number(goal.id)
            : null;
      const existing = numericId !== null ? existingById.get(numericId) : undefined;

      if (existing) {
        keptIds.add(existing.id);
        const updated = await db.pdrGoalsTask.update({
          where: { id: existing.id },
          data: {
            task: goal.task.trim(),
            employee_self_rating: Number(goal.employee_self_rating) || 0,
            linemanager_rating:
              data.actorType === "EMPLOYEE"
                ? existing.linemanager_rating
                : Number(goal.linemanager_rating) || 0,
            datetime: new Date(),
          },
        });
        savedGoals.push(updated);
      } else {
        const created = await db.pdrGoalsTask.create({
          data: {
            pdr_id: data.pdrId,
            task: goal.task.trim(),
            employee_self_rating: Number(goal.employee_self_rating) || 0,
            linemanager_rating:
              data.actorType === "EMPLOYEE"
                ? 0
                : Number(goal.linemanager_rating) || 0,
            datetime: new Date(),
          },
        });
        keptIds.add(created.id);
        savedGoals.push(created);
      }
    }

    const removedIds = existingGoals
      .map((g: any) => g.id)
      .filter((id: number) => !keptIds.has(id));
    if (removedIds.length > 0) {
      await db.pdrGoalsTask.deleteMany({
        where: { pdr_id: data.pdrId, id: { in: removedIds } },
      });
    }

    return savedGoals;
  }

  /**
   * Add a general comment to the PDR
   */
  static async addComment(
    data: {
      pdrId: number;
      employeeType: string;
      pdrStatusType: string;
      description: string;
      commentType?: string;
      sentTo?: string;
    },
    db: any = prisma,
  ) {
    return await db.pdrComment.create({
      data: {
        pdr_id: data.pdrId,
        employee_type: data.employeeType,
        pdr_status_type: data.pdrStatusType,
        description: data.description,
        commentType: data.commentType || "GENERAL",
        sentTo: data.sentTo || null,
        isResolved: false,
      },
    });
  }

  /**
   * Save PDR Overall Comment
   */
  static async saveOverallComment(
    data: {
      pdrId: number;
      employeeType: string; // "EMPLOYEE" or "MANAGER"
      comment: string;
    },
    db: any = prisma,
  ) {
    // Check if entry already exists
    const existing = await db.pdrOverallComment.findFirst({
      where: {
        pdr_id: data.pdrId,
        employee_type: data.employeeType,
      },
    });

    if (existing) {
      return await db.pdrOverallComment.update({
        where: { id: existing.id },
        data: {
          comment: data.comment,
          datetime: new Date(),
        },
      });
    } else {
      return await db.pdrOverallComment.create({
        data: {
          pdr_id: data.pdrId,
          employee_type: data.employeeType,
          comment: data.comment,
          datetime: new Date(),
        },
      });
    }
  }

  /**
   * Save complete PDR form data atomically with strict per-role field protection
   */
  static async savePdrFormData(data: {
    pdrId: number;
    userId: string;
    employeeType: "EMPLOYEE" | "MANAGER" | "DIRECTOR" | string;
    part1?: {
      ratings: {
        communication: number;
        innovation: number;
        work_ethics: number;
        teamwork: number;
        maturity: number;
        initiative: number;
        self_management: number;
        customer_focus: number;
        sense_of_responsibilities: number;
        accountability: number;
        work_knowledge: number;
        attendance: number;
        leadership: number;
      };
      employeeRemarks?: string;
      managerRemarks?: string;
    };
    part2?: {
      goals: {
        id?: number | string;
        task: string;
        employee_self_rating: number;
        linemanager_rating: number;
      }[];
      employeeRemarks?: string;
      managerRemarks?: string;
    };
    // Manager-only recommendations (not visible to employee)
    managerRecommendations?: {
      trainingRequired: boolean;
      trainingDescription?: string;
      promotionRecommended: boolean;
      promotionDescription?: string;
    };
    // Director's overall PDR comment
    directorOverallComment?: string;
    // PDR timeline (employee selectable)
    pdr_timeline?: string;
    // Optional comment to record along with this save
    comment?: string;
  }) {
    return await prisma.$transaction(async (tx: any) => {
      const updateData: any = {
        lastModifiedBy: data.userId,
        lastModifiedAt: new Date(),
      };

      // Timeline: ONLY employee can set this
      if (data.pdr_timeline !== undefined && data.employeeType === "EMPLOYEE") {
        updateData.pdr_timeline = data.pdr_timeline;
      }

      // Manager recommendations: ONLY manager can set these
      if (data.managerRecommendations && data.employeeType === "MANAGER") {
        updateData.training_required =
          data.managerRecommendations.trainingRequired;
        updateData.training_description =
          data.managerRecommendations.trainingDescription || null;
        updateData.promotion_recommended =
          data.managerRecommendations.promotionRecommended;
        updateData.promotion_description =
          data.managerRecommendations.promotionDescription || null;
      }

      // Director overall comment: ONLY director (or admin override) can set this
      if (
        data.directorOverallComment !== undefined &&
        data.employeeType === "DIRECTOR"
      ) {
        updateData.director_overall_comment = data.directorOverallComment;
      }

      const updatedPdr = await tx.pdr.update({
        where: { id: data.pdrId },
        data: updateData,
      });

      const results: any = {};

      // Save Part 1 ONLY for EMPLOYEE or MANAGER (never DIRECTOR)
      if (
        data.part1 &&
        (data.employeeType === "EMPLOYEE" || data.employeeType === "MANAGER")
      ) {
        results.personalQualities = await this.savePersonalQualities(
          {
            pdrId: data.pdrId,
            employeeType: data.employeeType,
            ratings: data.part1.ratings,
            comment:
              data.employeeType === "EMPLOYEE"
                ? data.part1.employeeRemarks || ""
                : data.part1.managerRemarks || "",
          },
          tx,
        );
      }

      // Save Part 2 ONLY for EMPLOYEE or MANAGER (never DIRECTOR)
      if (
        data.part2 &&
        (data.employeeType === "EMPLOYEE" || data.employeeType === "MANAGER")
      ) {
        results.goalsTasks = await this.saveGoalsTasks(
          {
            pdrId: data.pdrId,
            actorType: data.employeeType,
            goals: data.part2.goals,
          },
          tx,
        );

        if (
          data.employeeType === "EMPLOYEE" &&
          data.part2.employeeRemarks !== undefined
        ) {
          results.employeeOverallComment = await this.saveOverallComment(
            {
              pdrId: data.pdrId,
              employeeType: "EMPLOYEE",
              comment: data.part2.employeeRemarks,
            },
            tx,
          );
        }

        if (
          data.employeeType === "MANAGER" &&
          data.part2.managerRemarks !== undefined
        ) {
          results.managerOverallComment = await this.saveOverallComment(
            {
              pdrId: data.pdrId,
              employeeType: "MANAGER",
              comment: data.part2.managerRemarks,
            },
            tx,
          );
        }
      }

      // Save optional comment if provided
      if (data.comment && data.comment.trim()) {
        results.comment = await this.addComment(
          {
            pdrId: data.pdrId,
            employeeType: data.employeeType,
            pdrStatusType: updatedPdr.overallStatus || "UNKNOWN",
            description: data.comment.trim(),
            commentType: "GENERAL",
          },
          tx,
        );
      }

      return results;
    });
  }

  /**
   * Update line manager and/or director assignments for a specific PDR
   */
  static async updatePdrAssignments(
    pdrId: number,
    data: {
      linemanagerId?: string | null;
      directorId?: string | null;
    },
    modifiedBy: string,
  ) {
    const pdr = await prisma.pdr.findUnique({
      where: { id: pdrId },
      select: {
        id: true,
        userId: true,
        companyId: true,
        isCompleted: true,
        pdr_cycle: true,
        linemanager_id: true,
        director_id: true,
        user: {
          select: {
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    if (!pdr) {
      throw new Error("PDR not found");
    }
    if (pdr.isCompleted) {
      throw new Error("Cannot change assignments on a completed PDR");
    }

    const updateData: any = {
      lastModifiedBy: modifiedBy,
      lastModifiedAt: new Date(),
    };

    if (data.linemanagerId !== undefined) {
      const lmId = data.linemanagerId ? data.linemanagerId.trim() : null;
      if (lmId) {
        if (lmId === pdr.userId) {
          throw new Error("Employee cannot be assigned as their own line manager");
        }
        const lmUser = await prisma.user.findUnique({
          where: { id: lmId },
          select: { id: true, isActive: true },
        });
        if (!lmUser) {
          throw new Error("Selected line manager was not found");
        }
      }
      updateData.linemanager_id = lmId;
    }

    if (data.directorId !== undefined) {
      const dirId = data.directorId ? data.directorId.trim() : null;
      if (dirId) {
        if (dirId === pdr.userId) {
          throw new Error("Employee cannot be assigned as their own director");
        }
        const dirUser = await prisma.user.findUnique({
          where: { id: dirId },
          select: { id: true, isActive: true },
        });
        if (!dirUser) {
          throw new Error("Selected director was not found");
        }
      }
      updateData.director_id = dirId;
    }

    const updatedPdr = await prisma.pdr.update({
      where: { id: pdrId },
      data: updateData,
      include: pdrInclude,
    });

    // Notify newly assigned Line Manager / Managing Partner
    try {
      const socketManager = getSocketManager();
      const notificationService = new NotificationService(socketManager);
      const employeeName = pdr.user
        ? `${pdr.user.firstName || ""} ${pdr.user.lastName || ""}`.trim() || "Employee"
        : "Employee";
      const cycleName = pdr.pdr_cycle ?? "";

      if (
        updateData.linemanager_id &&
        updateData.linemanager_id !== pdr.linemanager_id
      ) {
        await notificationService.sendPdrManagerPendingNotification(
          updateData.linemanager_id,
          employeeName,
          cycleName,
        );
      }

      if (
        updateData.director_id &&
        updateData.director_id !== pdr.director_id
      ) {
        await notificationService.sendPdrManagerSectionApprovedNotification(
          updateData.director_id,
          employeeName,
          cycleName,
        );
      }
    } catch (notificationError) {
      console.error(
        "Error sending PDR reassignment notification:",
        notificationError,
      );
    }

    return updatedPdr;
  }

  static async updatePdrDeadlines(
    pdrId: number,
    phaseDeadlines?: PdrPhaseDeadlinesInput,
    pdr_timeline?: string,
  ) {
    const pdr = await prisma.pdr.findUnique({
      where: { id: pdrId },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            officialEmail: true,
            department: true,
          },
        },
        linemanager: { select: { id: true } },
        director: { select: { id: true } },
      },
    });
    if (!pdr) {
      throw new Error("PDR not found");
    }
    if (pdr.isCompleted) {
      throw new Error("Cannot modify deadlines on a completed PDR");
    }
    const deadlineData = this.buildPartialPhaseDeadlinesUpdate(phaseDeadlines);
    const updatedPdr = await prisma.pdr.update({
      where: { id: pdrId },
      data: {
        ...deadlineData,
        ...(pdr_timeline !== undefined && { pdr_timeline }),
        lastModifiedAt: new Date(),
      },
      include: pdrInclude,
    });

    // Notify all parties whose deadline may have changed
    try {
      const socketManager = getSocketManager();
      const notificationService = new NotificationService(socketManager);
      const employeeName = `${pdr.user.firstName} ${pdr.user.lastName}`;
      const recipientIds = [
        pdr.user.id,
        pdr.linemanager?.id,
        pdr.director?.id,
      ].filter((id): id is string => Boolean(id));

      await notificationService.sendPdrDeadlinesUpdatedNotification(
        recipientIds,
        employeeName,
        pdr.pdr_cycle ?? "",
      );
    } catch (notificationError) {
      console.error(
        "Error sending PDR deadlines updated notification:",
        notificationError,
      );
    }

    return updatedPdr;
  }


}
