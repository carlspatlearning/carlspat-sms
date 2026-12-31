import { Router } from "express";
import { PaymentStatus, Role } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { asyncHandler } from "../middleware/error";
import { authenticate, authorize, STAFF } from "../middleware/auth";
import { currentSchoolId, requireActiveSchool } from "../middleware/tenant";
import { getCarryForwardBalance, getFeeBalance } from "../services/feeService";
import { expensesInTerm } from "../utils/expenseScope";

const router = Router();
router.use(authenticate, requireActiveSchool);

// GET /dashboard/stats — headline analytics for staff dashboards
router.get(
  "/stats",
  authorize(...STAFF),
  asyncHandler(async (req, res) => {
    const schoolId = currentSchoolId(req);
    const term = await prisma.term.findFirst({
      where: { isCurrent: true, schoolId },
      include: { session: true },
    });

    const [totalStudents, totalTeachers, totalParents, totalClasses] = await Promise.all([
      prisma.student.count({ where: { schoolId, status: "ACTIVE" } }),
      prisma.teacher.count({ where: { schoolId } }),
      prisma.parent.count({ where: { schoolId } }),
      prisma.classRoom.count({ where: { schoolId } }),
    ]);

    // Attendance rate over the last 30 days
    const since = new Date(Date.now() - 30 * 86400000);
    const attendance = await prisma.attendance.groupBy({
      by: ["status"],
      where: { date: { gte: since }, student: { schoolId } },
      _count: { _all: true },
    });
    const att = (s: string) => attendance.find((a) => a.status === s)?._count._all ?? 0;
    const attTotal = att("PRESENT") + att("LATE") + att("ABSENT");
    const attendanceRate = attTotal ? Math.round(((att("PRESENT") + att("LATE")) / attTotal) * 1000) / 10 : 0;

    // Fee collection for the current term — only computed for finance roles
    const canSeeFinance = ([Role.SUPER_ADMIN, Role.ADMIN, Role.ACCOUNTANT] as Role[]).includes(req.auth!.role);
    let feeStats: { expected: number; collected: number; waived: number; outstanding: number; collectionRate: number } | null = null;
    let finance: { income: number; expenditure: number; balance: number } | null = null;
    if (term && canSeeFinance) {
      const students = await prisma.student.findMany({
        where: { schoolId, status: "ACTIVE" },
        select: { id: true, classRoomId: true, parentId: true },
      });
      const studentIds = students.map((s) => s.id);

      const [structures, itemsByStudent, waiversByStudent, paidByStudent, allPaid, expenditureAgg, categoriesById] =
        await Promise.all([
          prisma.feeStructure.groupBy({
            by: ["classRoomId", "categoryId"],
            where: { schoolId, termId: term.id },
            _sum: { amount: true },
          }),
          // Individual amounts replace only the matching class category.
          prisma.studentFeeItem.groupBy({
            by: ["studentId", "categoryId"],
            where: { termId: term.id, studentId: { in: studentIds } },
            _sum: { amount: true },
          }),
          prisma.feeWaiver.groupBy({
            by: ["studentId"],
            where: { termId: term.id, studentId: { in: studentIds } },
            _sum: { amount: true },
          }),
          prisma.payment.groupBy({
            by: ["studentId"],
            where: { termId: term.id, status: PaymentStatus.SUCCESS, studentId: { in: studentIds } },
            _sum: { amount: true },
          }),
          // Cash actually received this term, including from students who have
          // since graduated. This is income, not fee collection.
          prisma.payment.aggregate({
            where: { schoolId, termId: term.id, status: PaymentStatus.SUCCESS },
            _sum: { amount: true },
          }),
          prisma.expense.aggregate({
            where: { schoolId, ...expensesInTerm(term) },
            _sum: { amount: true },
          }),
          prisma.feeCategory.findMany({ where: { schoolId }, select: { id: true, name: true } }),
        ]);

      const perClass = new Map<string, Map<string, number>>();
      for (const row of structures) {
        const fees = perClass.get(row.classRoomId) ?? new Map<string, number>();
        fees.set(row.categoryId, Number(row._sum.amount ?? 0));
        perClass.set(row.classRoomId, fees);
      }
      const sumBy = (rows: { studentId: string; _sum: { amount: unknown } }[]) =>
        new Map(rows.map((r) => [r.studentId, Number(r._sum.amount ?? 0)]));
      const ownItems = new Map<string, Map<string, number>>();
      for (const row of itemsByStudent) {
        const fees = ownItems.get(row.studentId) ?? new Map<string, number>();
        fees.set(row.categoryId, Number(row._sum.amount ?? 0));
        ownItems.set(row.studentId, fees);
      }
      const waivedFor = sumBy(waiversByStudent);
      const paidFor = sumBy(paidByStudent);
      const tuitionCategories = new Set(categoriesById.filter((category) => /^tuition\b/i.test(category.name.trim())).map((category) => category.id));
      const activeByParent = new Map<string, number>();
      for (const student of students) {
        if (student.parentId) activeByParent.set(student.parentId, (activeByParent.get(student.parentId) ?? 0) + 1);
      }

      let expected = 0;
      let waived = 0;
      let collected = 0;
      let outstanding = 0;
      for (const s of students) {
        const categories = new Map(s.classRoomId ? perClass.get(s.classRoomId) : undefined);
        for (const [categoryId, amount] of ownItems.get(s.id) ?? []) categories.set(categoryId, amount);
        const currentTermFees = [...categories.values()].reduce((sum, amount) => sum + amount, 0);
        const billed = currentTermFees + await getCarryForwardBalance(s.id, term.id);
        const tuition = [...categories].filter(([categoryId]) => tuitionCategories.has(categoryId)).reduce((sum, [, amount]) => sum + amount, 0);
        const siblingDiscount = s.parentId && (activeByParent.get(s.parentId) ?? 0) >= 3 ? Math.round(tuition * 10) / 100 : 0;
        const discount = (waivedFor.get(s.id) ?? 0) + siblingDiscount;
        const paid = paidFor.get(s.id) ?? 0;
        expected += billed;
        waived += discount;
        collected += paid;
        // Floor each student at zero before summing: a family in credit must not
        // cancel out a family in debt, or the school looks fully paid up when
        // dozens still owe.
        outstanding += Math.max(0, billed - discount - paid);
      }

      const collectable = expected - waived;
      const expenditure = Number(expenditureAgg._sum.amount ?? 0);
      const income = Number(allPaid._sum.amount ?? 0);
      feeStats = {
        expected,
        collected,
        waived,
        outstanding,
        collectionRate: collectable > 0 ? Math.round((collected / collectable) * 1000) / 10 : 0,
      };
      finance = { income, expenditure, balance: income - expenditure };
    }

    // Academic performance: average score % per class for the current term
    let classPerformance: { classRoomId: string; className: string; average: number; students: number }[] = [];
    if (term) {
      const classes = await prisma.classRoom.findMany({
        where: { schoolId },
        select: { id: true, name: true, _count: { select: { students: { where: { status: "ACTIVE" } } } } },
        orderBy: { level: "asc" },
      });
      const maxTotalAgg = await prisma.assessmentType.aggregate({
        where: { schoolId, isActive: true },
        _sum: { maxScore: true },
      });
      const maxTotal = maxTotalAgg._sum.maxScore ?? 100;
      for (const c of classes) {
        const agg = await prisma.score.aggregate({
          where: { termId: term.id, student: { schoolId, classRoomId: c.id } },
          _avg: { score: true },
          _count: { _all: true },
        });
        // _avg is per-assessment; scale to percentage of subject total
        const perAssessmentAvg = agg._avg.score ?? 0;
        const assessmentCount = await prisma.assessmentType.count({ where: { schoolId, isActive: true } });
        const average = agg._count._all
          ? Math.round(((perAssessmentAvg * assessmentCount) / maxTotal) * 1000) / 10
          : 0;
        classPerformance.push({ classRoomId: c.id, className: c.name, average, students: c._count.students });
      }
    }

    res.json({
      success: true,
      data: {
        currentTerm: term ? { id: term.id, name: term.name, session: term.session.name } : null,
        totals: { students: totalStudents, teachers: totalTeachers, parents: totalParents, classes: totalClasses },
        attendanceRate,
        ...(feeStats !== null ? { fees: feeStats, finance } : {}),
        classPerformance,
      },
    });
  })
);

// GET /dashboard/me — lightweight stats for parent/student dashboards
router.get(
  "/me",
  asyncHandler(async (req, res) => {
    // Parents and students reach their own records through their own user id,
    // so the school filter here is about the term, which is school-specific.
    const term = await prisma.term.findFirst({
      where: { isCurrent: true, schoolId: currentSchoolId(req) },
      include: { session: true },
    });
    const role = req.auth!.role;

    if (role === Role.PARENT) {
      const parent = await prisma.parent.findUnique({
        where: { userId: req.auth!.sub },
        include: { students: { include: { classRoom: { select: { name: true } } } } },
      });
      const children = [];
      for (const s of parent?.students ?? []) {
        const balance = term ? await getFeeBalance(s.id, term.id) : null;
        children.push({
          id: s.id,
          name: `${s.firstName} ${s.lastName}`,
          admissionNo: s.admissionNo,
          className: s.classRoom?.name ?? "—",
          passportUrl: s.passportUrl,
          outstanding: balance?.outstanding ?? 0,
          fullyPaid: balance?.fullyPaid ?? false,
        });
      }
      return res.json({ success: true, data: { currentTerm: term, children } });
    }

    if (role === Role.STUDENT) {
      const student = await prisma.student.findUnique({
        where: { userId: req.auth!.sub },
        include: { classRoom: { select: { id: true, name: true } } },
      });
      const balance = student && term ? await getFeeBalance(student.id, term.id) : null;
      return res.json({
        success: true,
        data: {
          currentTerm: term,
          student: student
            ? {
                id: student.id,
                admissionNo: student.admissionNo,
                className: student.classRoom?.name ?? "—",
                outstanding: balance?.outstanding ?? 0,
                fullyPaid: balance?.fullyPaid ?? false,
              }
            : null,
        },
      });
    }

    res.json({ success: true, data: { currentTerm: term } });
  })
);

export default router;
