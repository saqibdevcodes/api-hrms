// controllers/pdrController.ts
import { Response } from "express";
import { PdrOverallStatus } from "@prisma/client";
import { AuthenticatedRequest } from "../types/auth";
import { PdrService } from "../services/pdrService";
import {
  generatePdrExport,
  getExportPreview,
  parseExportFilters,
} from "../services/pdrExportService";
import { prisma } from "../lib/prisma";
import { NotificationService } from "../services/notificationService";
export class PdrController {
  private static isHrLike(req: AuthenticatedRequest) {
    return ["HR", "ADMIN", "SUPERADMIN"].includes(req.user?.role || "");
  }

  private static isAdminOrSuperAdmin(req: AuthenticatedRequest) {
    return ["ADMIN", "SUPERADMIN"].includes(req.user?.role || "");
  }

  private static resolveEditableRoleForStage(
    pdr: any,
    req: AuthenticatedRequest,
  ): "EMPLOYEE" | "MANAGER" | "DIRECTOR" | null {
    if (!req.user || pdr.isCompleted) return null;

    const status = pdr.overallStatus as PdrOverallStatus;
    const isOwner = pdr.userId === req.user.id;
    const isLineManager = pdr.linemanager_id === req.user.id;
    const isDirector = pdr.director_id === req.user.id;
    const isAdminOverride = PdrController.isAdminOrSuperAdmin(req);

    const employeeStages: PdrOverallStatus[] = [
      PdrOverallStatus.CREATED_BY_HR,
      PdrOverallStatus.EMPLOYEE_PENDING,
      PdrOverallStatus.HR_REVERTED_TO_EMPLOYEE,
    ];
    if (isOwner && employeeStages.includes(status)) {
      return "EMPLOYEE";
    }

    const managerStages: PdrOverallStatus[] = [
      PdrOverallStatus.HR_APPROVED_EMPLOYEE,
      PdrOverallStatus.MANAGER_PENDING,
      PdrOverallStatus.HR_REVERTED_TO_MANAGER,
      PdrOverallStatus.EMPLOYEE_REVERT_TO_MANAGER,
      PdrOverallStatus.MANAGER_REVISING,
    ];
    if (isLineManager && managerStages.includes(status)) {
      return "MANAGER";
    }

    const directorStages: PdrOverallStatus[] = [
      PdrOverallStatus.HR_APPROVED_MANAGER,
      PdrOverallStatus.EMPLOYEE_ACKNOWLEDGED,
      PdrOverallStatus.DIRECTOR_REVIEWING,
    ];
    if ((isDirector || isAdminOverride) && directorStages.includes(status)) {
      return "DIRECTOR";
    }

    return null;
  }

  private static assertCanAccessPhase(
    pdr: any,
    req: AuthenticatedRequest,
    phase: "employeeAccess" | "hrEmployeeApproval" | "managerAccess" | "hrManagerApproval" | "directorReview" | "employeeAcknowledgement",
  ) {
    if (!req.user) {
      throw new Error("Unauthorized");
    }

    const isHrLike = PdrController.isHrLike(req);
    const isAdminOverride = PdrController.isAdminOrSuperAdmin(req);
    const isOwner = pdr.userId === req.user.id;
    const isLineManager = pdr.linemanager_id === req.user.id;
    const isDirector = pdr.director_id === req.user.id;

    if (phase === "employeeAccess" && !isOwner) {
      throw new Error("Only the assigned employee can perform this PDR action");
    }

    if ((phase === "hrEmployeeApproval" || phase === "hrManagerApproval") && !isHrLike) {
      throw new Error("Only HR or Admin can perform this PDR action");
    }

    if (phase === "managerAccess" && !isLineManager) {
      throw new Error("Only the assigned line manager can perform this PDR action");
    }

    if (phase === "directorReview" && !isDirector && !isAdminOverride) {
      throw new Error("Only the assigned director or Admin/SuperAdmin can perform this PDR action");
    }

    if (phase === "employeeAcknowledgement" && !isOwner) {
      throw new Error("Only the assigned employee can acknowledge this PDR");
    }

    PdrService.assertPhaseOpen(pdr, phase);
  }

  /**
   * Preview the PDR export result size for the selected filters.
   * Used by the export dialog to show "X employees • Y PDR records".
   */
  static async getExportPreview(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      try {
        PdrController.assertExportAccess(req);
      } catch (error: any) {
        return res.status(error.statusCode || 403).json({
          success: false,
          message: error.message || "Not authorized",
        });
      }

      const filters = parseExportFilters(req.body || {});
      const preview = await getExportPreview(filters);

      res.status(200).json({ success: true, data: preview });
    } catch (error: any) {
      console.error("❌ Error previewing PDR export:", error);
      res.status(500).json({
        success: false,
        message: error.message || "Failed to preview PDR export",
      });
    }
  }

  /**
   * Export PDR records to a professional Excel workbook (HR/Admin only).
   */
  static async exportPdrs(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      try {
        PdrController.assertExportAccess(req);
      } catch (error: any) {
        return res.status(error.statusCode || 403).json({
          success: false,
          message: error.message || "Not authorized",
        });
      }

      const filters = parseExportFilters(req.body || {});
      const generatedByName = `${req.user.email}`;
      const exportFile = await generatePdrExport(
        filters,
        generatedByName,
      );

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${exportFile.filename}"`,
      );
      res.setHeader("X-Export-Record-Count", String(exportFile.recordCount));
      res.setHeader("X-Export-Employee-Count", String(exportFile.employeeCount));
      res.status(200).end(exportFile.buffer);
    } catch (error: any) {
      console.error("❌ Error exporting PDRs:", error);
      const status = error.statusCode || 500;
      res.status(status).json({
        success: false,
        message: error.message || "Failed to export PDR data",
      });
    }
  }

  private static assertExportAccess(req: AuthenticatedRequest) {
    const role = req.user?.role || "";
    if (!["HR", "ADMIN", "SUPERADMIN"].includes(role)) {
      const error: any = new Error(
        "You are not authorized to export PDR data",
      );
      error.statusCode = 403;
      throw error;
    }
  }

  /**
   * Get selectable PDR cycles.
   */
  static async getCycles(req: AuthenticatedRequest, res: Response) {
    try {
      const cycles = await PdrService.getCycles();
      res.status(200).json({ success: true, data: cycles });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch PDR cycles",
      });
    }
  }

  /**
   * Get assignable Line Managers and Managing Partners (DIRECTOR rank) for PDR reassignment.
   */
  static async getAssignableReviewers(req: AuthenticatedRequest, res: Response) {
    try {
      const data = await PdrService.getAssignableReviewers();
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch assignable reviewers",
      });
    }
  }

  /**
   * Create a new PDR cycle.
   */
  static async createCycle(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const cycle = await PdrService.createCycle({
        ...req.body,
        createdBy: req.user.id,
      });

      res.status(201).json({
        success: true,
        message: "PDR cycle created successfully",
        data: cycle,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message || "Failed to create PDR cycle",
      });
    }
  }

  /**
   * Get all PDRs (filtered by user role)
   */
  static async getAllPdrs(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const page = parseInt((req.query.page as string) || "1", 10);
      const limit = parseInt((req.query.limit as string) || "10", 10);
      const status = req.query.status as PdrOverallStatus | undefined;
      const cycle = req.query.cycle as string | undefined;
      const section = req.query.section as "mine" | "team" | "all" | undefined;
      const department = req.query.department as string | undefined;
      const companyId = req.query.companyId as string | undefined;
      const search = req.query.search as string | undefined;
      const includeSummary =
        req.query.includeSummary === "true" || req.query.includeSummary === "1";

      const result = await PdrService.getPdrsForUser(
        req.user.id,
        req.user.role,
        req.user.userRank,
        { page, limit, status, cycle, section, department, companyId, search, includeSummary },
      );

      res.status(200).json(result);
    } catch (error: any) {
      console.error("❌ Error fetching PDRs:", error);
      res.status(500).json({
        message: "Failed to fetch PDR records",
        error: error.message,
      });
    }
  }

  /**
   * Get single PDR by ID
   */
  static async getPdrById(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);

      const pdr = await PdrService.getPdrById(
        pdrId,
        req.user.id,
        req.user.role,
        req.user.userRank,
      );

      res.status(200).json({ success: true, data: pdr });
    } catch (error: any) {
      console.error("❌ Error fetching PDR:", error);
      const status = error.message === "Access denied to this PDR" ? 403 : 500;
      res.status(status).json({
        success: false,
        message: error.message || "Failed to fetch PDR",
      });
    }
  }

  /**
   * Create PDR for specific employee (HR only)
   */
  static async createPdr(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const { userId, companyId, linemanagerId, directorId, pdrCycle, pdrCycleId, phaseDeadlines } = req.body;

      if (!linemanagerId) {
        return res.status(400).json({
          success: false,
          message: "linemanagerId is required",
        });
      }

      if (!userId || !companyId || !pdrCycle) {
        return res.status(400).json({
          success: false,
          message: "userId, companyId and pdrCycle are required",
        });
      }

      const pdr = await PdrService.createPdr(
        {
          userId,
          companyId,
          linemanager_id: linemanagerId,
          directorId,
          pdrCycle,
          pdrCycleId,
          phaseDeadlines,
        },
        req.user.id,
      );

      res.status(201).json({
        success: true,
        message: "PDR created successfully",
        data: pdr,
      });
    } catch (error: any) {
      console.error("❌ Error creating PDR:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to create PDR",
      });
    }
  }

  /**
   * Create bulk PDRs (HR only)
   */
  static async createBulkPdrs(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const { pdrCycle, pdrCycleId, companyId, departmentId, userIds, phaseDeadlines } = req.body;

      if (!pdrCycle || !companyId) {
        return res.status(400).json({
          success: false,
          message: "pdrCycle and companyId are required",
        });
      }


      const results = await PdrService.createBulkPdrs(
        pdrCycle,
        req.user.id,
        departmentId,
        Array.isArray(userIds) ? userIds : undefined,
        pdrCycleId,
        phaseDeadlines,
        companyId,
      );

      res.status(201).json({
        success: true,
        message: "Bulk PDR creation completed",
        data: results,
      });
    } catch (error: any) {
      console.error("❌ Error creating bulk PDRs:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to create bulk PDRs",
      });
    }
  }

  /**
   * Update line manager and/or director assignments for a specific PDR (HR/Admin/SuperAdmin only)
   */
  static async updatePdrAssignments(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { linemanagerId, directorId } = req.body as {
        linemanagerId?: string | null;
        directorId?: string | null;
      };

      if (linemanagerId === undefined && directorId === undefined) {
        return res.status(400).json({
          success: false,
          message: "Provide linemanagerId and/or directorId to update",
        });
      }

      const updatedPdr = await PdrService.updatePdrAssignments(
        pdrId,
        { linemanagerId, directorId },
        req.user.id,
      );

      res.status(200).json({
        success: true,
        message: "PDR assignments updated successfully",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error updating PDR assignments:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to update PDR assignments",
      });
    }
  }

  /**
   * Start filling PDR (Employee or Manager)
   */
  static async startFilling(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { comment } = req.body;

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      // Determine target status based on current status
      let targetStatus: PdrOverallStatus;

      if (
        pdr.overallStatus === PdrOverallStatus.CREATED_BY_HR ||
        pdr.overallStatus === PdrOverallStatus.HR_REVERTED_TO_EMPLOYEE
      ) {
        targetStatus = PdrOverallStatus.EMPLOYEE_PENDING;
        PdrController.assertCanAccessPhase(pdr, req, "employeeAccess");
      } else if (
        pdr.overallStatus === PdrOverallStatus.HR_APPROVED_EMPLOYEE ||
        pdr.overallStatus === PdrOverallStatus.HR_REVERTED_TO_MANAGER
      ) {
        targetStatus = PdrOverallStatus.MANAGER_PENDING;
        PdrController.assertCanAccessPhase(pdr, req, "managerAccess");
      } else if (
        pdr.overallStatus === PdrOverallStatus.EMPLOYEE_REVERT_TO_MANAGER
      ) {
        targetStatus = PdrOverallStatus.MANAGER_REVISING;
        PdrController.assertCanAccessPhase(pdr, req, "managerAccess");
      } else {
        return res.status(400).json({
          success: false,
          message: "Invalid status for starting to fill",
        });
      }

      // Determine effective role: if user is the PDR owner, they act as EMPLOYEE
      // Otherwise, use their actual role/rank
      // HR with LINE_MANAGER rank can fill manager sections (use LINE_MANAGER)
      let effectiveRole: string;
      if (pdr.userId === req.user.id) {
        // User is filling their own PDR - they are the EMPLOYEE
        effectiveRole = "EMPLOYEE";
      } else if (
        pdr.linemanager_id === req.user.id
      ) {
        // User is the line manager OR HR with LINE_MANAGER rank filling manager section
        // Use LINE_MANAGER for filling manager sections
        effectiveRole = "LINE_MANAGER";
      } else {
        // Unreachable in practice (the phase guard above already restricts
        // employeeAccess to the owner and managerAccess to the assigned line
        // manager). Use the functional role — a global userRank must never
        // drive PDR authorization.
        effectiveRole = req.user.role;
      }

      const updatedPdr = await PdrService.transitionStatus(
        {
          pdrId,
          userId: req.user.id,
          userRole: effectiveRole,
          userRank: req.user.userRank || undefined,
          comment,
        },
        targetStatus,
      );

      res.status(200).json({
        success: true,
        message: "PDR filling started",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error starting PDR filling:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to start PDR filling",
      });
    }
  }

  /**
   * Submit PDR (Employee or Manager submits to HR)
   */
  static async submitPdr(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { comment } = req.body;

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      // Determine target status
      let targetStatus: PdrOverallStatus;

      if (pdr.overallStatus === PdrOverallStatus.EMPLOYEE_PENDING) {
        targetStatus = PdrOverallStatus.EMPLOYEE_SUBMITTED_TO_HR;
        PdrController.assertCanAccessPhase(pdr, req, "employeeAccess");
      } else if (pdr.overallStatus === PdrOverallStatus.MANAGER_PENDING) {
        targetStatus = PdrOverallStatus.MANAGER_SUBMITTED_TO_HR;
        PdrController.assertCanAccessPhase(pdr, req, "managerAccess");
      } else if (pdr.overallStatus === PdrOverallStatus.MANAGER_REVISING) {
        // After revising (triggered by employee disagreement), manager sends back to employee for acknowledgment
        targetStatus = PdrOverallStatus.EMPLOYEE_ACKNOWLEDGING;
        PdrController.assertCanAccessPhase(pdr, req, "managerAccess");
      } else {
        return res.status(400).json({
          success: false,
          message: "Invalid status for submission",
        });
      }

      // Determine effective role: if user is the PDR owner, they act as EMPLOYEE
      // HR with LINE_MANAGER rank submitting manager section uses LINE_MANAGER role
      let effectiveRole: string;
      if (pdr.userId === req.user.id) {
        effectiveRole = "EMPLOYEE";
      } else if (
        pdr.linemanager_id === req.user.id
      ) {
        // User is the line manager OR HR with LINE_MANAGER rank submitting manager section
        effectiveRole = "LINE_MANAGER";
      } else {
        // Unreachable in practice (phase guards above). See startFilling note.
        effectiveRole = req.user.role;
      }

      const updatedPdr = await PdrService.transitionStatus(
        {
          pdrId,
          userId: req.user.id,
          userRole: effectiveRole,
          userRank: req.user.userRank || undefined,
          comment,
        },
        targetStatus,
      );

      res.status(200).json({
        success: true,
        message: "PDR submitted successfully",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error submitting PDR:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to submit PDR",
      });
    }
  }

  /**
   * HR Approve PDR
   */
  static async approvePdr(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { comment } = req.body;

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      // Determine workflow step
      let targetStatus: PdrOverallStatus;

      if (pdr.overallStatus === PdrOverallStatus.EMPLOYEE_SUBMITTED_TO_HR) {
        PdrController.assertCanAccessPhase(pdr, req, "hrEmployeeApproval");
        // First transition to reviewing
        await PdrService.transitionStatus(
          {
            pdrId,
            userId: req.user.id,
            userRole: req.user.role === "HR" ? "HR" : req.user.role,
            userRank: req.user.userRank || undefined,
            comment: "Starting review",
          },
          PdrOverallStatus.HR_REVIEWING_EMPLOYEE,
        );
        targetStatus = PdrOverallStatus.HR_APPROVED_EMPLOYEE;
      } else if (pdr.overallStatus === PdrOverallStatus.HR_REVIEWING_EMPLOYEE) {
        PdrController.assertCanAccessPhase(pdr, req, "hrEmployeeApproval");
        targetStatus = PdrOverallStatus.HR_APPROVED_EMPLOYEE;
      } else if (
        pdr.overallStatus === PdrOverallStatus.MANAGER_SUBMITTED_TO_HR
      ) {
        PdrController.assertCanAccessPhase(pdr, req, "hrManagerApproval");
        await PdrService.transitionStatus(
          {
            pdrId,
            userId: req.user.id,
            userRole: req.user.role === "HR" ? "HR" : req.user.role,
            userRank: req.user.userRank || undefined,
            comment: "Starting review",
          },
          PdrOverallStatus.HR_REVIEWING_MANAGER,
        );
        targetStatus = PdrOverallStatus.HR_APPROVED_MANAGER;
      } else if (pdr.overallStatus === PdrOverallStatus.HR_REVIEWING_MANAGER) {
        PdrController.assertCanAccessPhase(pdr, req, "hrManagerApproval");
        targetStatus = PdrOverallStatus.HR_APPROVED_MANAGER;
      } else {
        return res.status(400).json({
          success: false,
          message: "Invalid status for approval",
        });
      }

      // HR/Admin/SuperAdmin role is used regardless of userRank for HR operations
      const updatedPdr = await PdrService.transitionStatus(
        {
          pdrId,
          userId: req.user.id,
          userRole: req.user.role,
          userRank: req.user.userRank || undefined,
          comment,
        },
        targetStatus,
      );

      res.status(200).json({
        success: true,
        message: "PDR approved successfully",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error approving PDR:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to approve PDR",
      });
    }
  }

  /**
   * HR Revert PDR
   */
  static async revertPdr(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { message, comment } = req.body;

      if (!message) {
        return res.status(400).json({
          success: false,
          message: "Revert message is required",
        });
      }

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      let targetStatus: PdrOverallStatus;
      let sentTo: string;

      if (
        pdr.overallStatus === PdrOverallStatus.EMPLOYEE_SUBMITTED_TO_HR ||
        pdr.overallStatus === PdrOverallStatus.HR_REVIEWING_EMPLOYEE
      ) {
        PdrController.assertCanAccessPhase(pdr, req, "hrEmployeeApproval");
        targetStatus = PdrOverallStatus.HR_REVERTED_TO_EMPLOYEE;
        sentTo = "EMPLOYEE";
      } else if (
        pdr.overallStatus === PdrOverallStatus.MANAGER_SUBMITTED_TO_HR ||
        pdr.overallStatus === PdrOverallStatus.HR_REVIEWING_MANAGER
      ) {
        PdrController.assertCanAccessPhase(pdr, req, "hrManagerApproval");
        targetStatus = PdrOverallStatus.HR_REVERTED_TO_MANAGER;
        sentTo = "LINE_MANAGER";
      } else if (pdr.overallStatus === PdrOverallStatus.EMPLOYEE_DISAGREED) {
        PdrController.assertCanAccessPhase(pdr, req, "hrManagerApproval");
        targetStatus = PdrOverallStatus.EMPLOYEE_REVERT_TO_MANAGER;
        sentTo = "LINE_MANAGER";
      } else {
        return res.status(400).json({
          success: false,
          message:
            "Invalid status for revert. PDR must be submitted, under review, or disagreed by employee.",
        });
      }

      // Create revert message using PdrComment
      await PdrService.sendRevertMessage(
        pdrId,
        req.user.id,
        req.user.role,
        sentTo,
        message,
        pdr.overallStatus,
      );

      // Transition status
      // Use HR/Admin/SuperAdmin role for revert operations
      const updatedPdr = await PdrService.transitionStatus(
        {
          pdrId,
          userId: req.user.id,
          userRole: req.user.role,
          userRank: req.user.userRank || undefined,
          comment: comment || `Reverted with message: ${message}`,
          revertMessage: message,
        },
        targetStatus,
      );

      res.status(200).json({
        success: true,
        message: "PDR reverted successfully",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error reverting PDR:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to revert PDR",
      });
    }
  }

  /**
   * Employee Acknowledge PDR
   */
  static async acknowledgePdr(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { comment, disagree } = req.body;

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      let targetStatus: PdrOverallStatus;

      if (pdr.overallStatus === PdrOverallStatus.DIRECTOR_REVIEWED) {
        if (disagree) {
          return res.status(400).json({
            success: false,
            message:
              "Disagreement is only allowed after manager assessment, not after Director review.",
          });
        }
        PdrController.assertCanAccessPhase(pdr, req, "employeeAcknowledgement");
        targetStatus = PdrOverallStatus.COMPLETED;
      } else if (pdr.overallStatus === PdrOverallStatus.EMPLOYEE_ACKNOWLEDGING) {
        PdrController.assertCanAccessPhase(pdr, req, "employeeAcknowledgement");
        if (disagree) {
          targetStatus = PdrOverallStatus.EMPLOYEE_DISAGREED;
          if (comment && comment.trim()) {
            await PdrService.sendRevertMessage(
              pdrId,
              req.user.id,
              "EMPLOYEE",
              "HR",
              comment.trim(),
              pdr.overallStatus,
            );
          }
        } else {
          // If director has already reviewed this PDR, acknowledging completes it;
          // otherwise move to EMPLOYEE_ACKNOWLEDGED so Director can review it.
          const directorReviewedBefore =
            Boolean(pdr.director_overall_comment?.trim()) ||
            Boolean(
              await prisma.pdrStatusTransition.findFirst({
                where: {
                  pdrId,
                  toStatus: PdrOverallStatus.DIRECTOR_REVIEWED,
                },
                select: { id: true },
              }),
            );
          targetStatus = directorReviewedBefore
            ? PdrOverallStatus.COMPLETED
            : PdrOverallStatus.EMPLOYEE_ACKNOWLEDGED;
        }
      } else {
        return res.status(400).json({
          success: false,
          message: "Invalid status for acknowledgment",
        });
      }

      // Employee acknowledges - use EMPLOYEE role regardless of actual role
      const updatedPdr = await PdrService.transitionStatus(
        {
          pdrId,
          userId: req.user.id,
          userRole: "EMPLOYEE", // Employee acknowledgment always uses EMPLOYEE role
          userRank: req.user.userRank || undefined,
          comment,
        },
        targetStatus,
      );

      res.status(200).json({
        success: true,
        message: disagree
          ? "Disagreement recorded"
          : "PDR acknowledged successfully",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error acknowledging PDR:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to acknowledge PDR",
      });
    }
  }

  /**
   * Director Review PDR
   */
  static async directorReview(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { comment } = req.body;

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      const isAssignedDirector = pdr.director_id === req.user.id;
      const isAdminOverride = PdrController.isAdminOrSuperAdmin(req);

      if (!isAssignedDirector && !isAdminOverride) {
        return res.status(403).json({
          success: false,
          message:
            "Only the assigned Director/Managing Partner or Admin/SuperAdmin can perform director review.",
        });
      }

      let targetStatus: PdrOverallStatus;

      if (
        pdr.overallStatus === PdrOverallStatus.HR_APPROVED_MANAGER ||
        pdr.overallStatus === PdrOverallStatus.EMPLOYEE_ACKNOWLEDGED
      ) {
        PdrController.assertCanAccessPhase(pdr, req, "directorReview");
        targetStatus = PdrOverallStatus.DIRECTOR_REVIEWING;
      } else if (pdr.overallStatus === PdrOverallStatus.DIRECTOR_REVIEWING) {
        PdrController.assertCanAccessPhase(pdr, req, "directorReview");
        targetStatus = PdrOverallStatus.DIRECTOR_REVIEWED;
      } else {
        return res.status(400).json({
          success: false,
          message: "Invalid status for director review",
        });
      }

      // Persist director overall comment if provided
      if (comment && comment.trim()) {
        await prisma.pdr.update({
          where: { id: pdrId },
          data: {
            director_overall_comment: comment.trim(),
            lastModifiedBy: req.user.id,
            lastModifiedAt: new Date(),
          },
        });
      }

      const effectiveRole = isAssignedDirector ? "DIRECTOR" : req.user.role;

      const updatedPdr = await PdrService.transitionStatus(
        {
          pdrId,
          userId: req.user.id,
          userRole: effectiveRole,
          userRank: req.user.userRank || undefined,
          comment,
        },
        targetStatus,
      );

      res.status(200).json({
        success: true,
        message: "Director review submitted successfully",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error in director review:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to submit director review",
      });
    }
  }

  /**
   * Delete PDR (HR only)
   */
  static async deletePdr(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);

      const result = await PdrService.deletePdr(pdrId);

      res.status(200).json(result);
    } catch (error: any) {
      console.error("❌ Error deleting PDR:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to delete PDR",
      });
    }
  }

  /**
   * Get PDR Statistics (for dashboard)
   */
  static async getPdrStatistics(req: AuthenticatedRequest, res: Response) {
    try {
      const cycle = req.query.cycle as string | undefined;
      const departmentId = req.query.departmentId as string | undefined;
      const companyId = req.query.companyId as string | undefined;

      const stats = await PdrService.getPdrStatistics({ cycle, departmentId, companyId });

      res.status(200).json({
        success: true,
        data: stats,
      });
    } catch (error: any) {
      console.error("❌ Error fetching PDR statistics:", error);
      res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch statistics",
      });
    }
  }

  /**
   * Update PDR content (comments, qualities, goals, etc.)
   */
  static async updatePdrContent(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      const { personalQualities, goalsTasks, comments, overallComments } =
        req.body;

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      if (pdr.isCompleted) {
        return res.status(400).json({
          success: false,
          message: "Cannot modify completed PDR",
        });
      }

      const editableRole = PdrController.resolveEditableRoleForStage(pdr, req);
      if (!editableRole) {
        return res.status(403).json({
          success: false,
          message: "You are not allowed to edit this PDR at its current stage",
        });
      }

      const phase =
        editableRole === "EMPLOYEE"
          ? "employeeAccess"
          : editableRole === "MANAGER"
            ? "managerAccess"
            : "directorReview";
      PdrController.assertCanAccessPhase(pdr, req, phase);

      const results: any = {};

      if (personalQualities && (editableRole === "EMPLOYEE" || editableRole === "MANAGER")) {
        results.personalQualities = await PdrService.savePersonalQualities({
          pdrId,
          employeeType: editableRole,
          ratings: personalQualities.ratings,
          comment: personalQualities.comment || "",
        });
      }

      if (goalsTasks && (editableRole === "EMPLOYEE" || editableRole === "MANAGER")) {
        results.goalsTasks = await PdrService.saveGoalsTasks({
          pdrId,
          goals: goalsTasks,
          actorType: editableRole,
        });
      }

      if (overallComments && (editableRole === "EMPLOYEE" || editableRole === "MANAGER")) {
        results.overallComments = await PdrService.saveOverallComment({
          pdrId,
          employeeType: editableRole,
          comment: overallComments.comment,
        });
      }

      if (comments) {
        results.comment = await PdrService.addComment({
          pdrId,
          employeeType: editableRole,
          pdrStatusType: pdr.overallStatus,
          description: comments,
        });
      }

      res.status(200).json({
        success: true,
        message: "PDR content updated successfully",
        data: results,
      });
    } catch (error: any) {
      console.error("❌ Error updating PDR content:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to update PDR content",
      });
    }
  }

  /**
   * Save PDR form data (Part 1 and Part 2)
   */
  static async savePdrFormData(req: AuthenticatedRequest, res: Response) {
    try {
      console.log("🔵 Incoming PDR Save Request:");
      console.log("Params:", req.params);
      console.log("User:", req.user);
      console.log("Body:", req.body);

      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const pdrId = parseInt(req.params.id, 10);
      // const { employeeType, part1, part2, managerRecommendations, directorOverallComment } = req.body;
      const {
        employeeType,
        part1,
        part2,
        managerRecommendations,
        directorOverallComment,
        pdr_timeline,
        comment,
        expectedLastModifiedAt,
      } = req.body;

      const pdr = await prisma.pdr.findUnique({ where: { id: pdrId } });

      if (!pdr) {
        return res.status(404).json({
          success: false,
          message: "PDR not found",
        });
      }

      if (pdr.isCompleted) {
        return res.status(400).json({
          success: false,
          message: "Cannot modify completed PDR",
        });
      }

      // Optimistic concurrency guard: reject stale screens so an older tab
      // cannot silently overwrite newer saved work.
      if (expectedLastModifiedAt && pdr.lastModifiedAt) {
        const expectedMs = new Date(expectedLastModifiedAt).getTime();
        const actualMs = new Date(pdr.lastModifiedAt).getTime();
        if (!Number.isNaN(expectedMs) && Math.abs(actualMs - expectedMs) > 1000) {
          return res.status(409).json({
            success: false,
            code: "PDR_CONFLICT",
            message:
              "This PDR was updated in another session. Please refresh the page before saving.",
          });
        }
      }

      // Derive editing role strictly from assignment + current PDR stage
      // (never trust arbitrary client employeeType; HR is read-only on others' PDRs)
      const actualEmployeeType = PdrController.resolveEditableRoleForStage(pdr, req);

      if (!actualEmployeeType) {
        return res.status(403).json({
          success: false,
          message: "You are not allowed to edit this PDR at its current stage",
        });
      }

      const phase =
        actualEmployeeType === "EMPLOYEE"
          ? "employeeAccess"
          : actualEmployeeType === "MANAGER"
            ? "managerAccess"
            : "directorReview";
      PdrController.assertCanAccessPhase(pdr, req, phase);

      // Save form data
      const result = await PdrService.savePdrFormData({
        pdrId,
        userId: req.user.id,
        employeeType: actualEmployeeType,
        part1,
        part2,
        managerRecommendations,
        directorOverallComment,
        pdr_timeline,
        comment,
      });

      res.status(200).json({
        success: true,
        message: "PDR form data saved successfully",
        data: result,
      });
    } catch (error: any) {
      console.error("❌ Error saving PDR form data:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to save PDR form data",
      });
    }
  }

  /**
   * Resolve a PDR comment (mark as addressed)
   */
  static async resolveComment(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const commentId = parseInt(req.params.commentId, 10);

      const existing = await prisma.pdrComment.findUnique({
        where: { id: commentId },
        include: { pdr: true },
      });

      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Comment not found",
        });
      }

      const pdr = existing.pdr;
      const canResolve =
        PdrController.isHrLike(req) ||
        pdr.userId === req.user.id ||
        pdr.linemanager_id === req.user.id ||
        pdr.director_id === req.user.id;

      if (!canResolve) {
        return res.status(403).json({
          success: false,
          message: "Access denied to this PDR comment",
        });
      }

      const comment = await prisma.pdrComment.update({
        where: { id: commentId },
        data: {
          isResolved: true,
          resolvedAt: new Date(),
        },
      });

      res.status(200).json({
        success: true,
        message: "Comment marked as resolved",
        data: comment,
      });
    } catch (error: any) {
      console.error("❌ Error resolving comment:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to resolve comment",
      });
    }
  }



  static async updatePdrDeadlines(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }
      const pdrId = parseInt(req.params.id, 10);
      const { phaseDeadlines, pdr_timeline } = req.body;
      const updatedPdr = await PdrService.updatePdrDeadlines(
        pdrId,
        phaseDeadlines,
        pdr_timeline,
      );
      res.status(200).json({
        success: true,
        message: "PDR deadlines updated successfully",
        data: updatedPdr,
      });
    } catch (error: any) {
      console.error("❌ Error updating PDR deadlines:", error);
      res.status(400).json({
        success: false,
        message: error.message || "Failed to update PDR deadlines",
      });
    }
  }

 



}
