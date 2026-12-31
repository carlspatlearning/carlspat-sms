import { PaymentStatus, StudentStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { ApiError } from "../utils/apiError";

export interface FeeBalance {
  studentId: string;
  termId: string;
  expected: number;
  waived: number;
  siblingDiscount: number;
  paid: number;
  outstanding: number;
  fullyPaid: boolean;
  items: { category: string; amount: number; dueDate: string | null }[];
}

/**
 * Compute a student's fee position for a term:
 *   expected = Σ fee structure for the student's class + term
 *   outstanding = expected − waivers − successful payments
 */
async function getTermOnlyBalance(studentId: string, termId: string): Promise<FeeBalance> {
  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: { id: true, schoolId: true, classRoomId: true, parentId: true, status: true },
  });
  if (!student) throw ApiError.notFound("Student not found");

  // Class fees remain billed when a student receives an extra fee item.
  // An individual item in the same category overrides that one class amount.
  const [studentItems, waivers, payments] = await Promise.all([
    prisma.studentFeeItem.findMany({
      where: { studentId, termId },
      include: { category: true },
    }),
    prisma.feeWaiver.aggregate({ where: { studentId, termId }, _sum: { amount: true } }),
    prisma.payment.aggregate({
      where: { studentId, termId, status: PaymentStatus.SUCCESS },
      _sum: { amount: true },
    }),
  ]);

  type LineItem = { amount: { toNumber(): number } | number; category: { name: string }; dueDate?: Date | null };
  const classItems = student.classRoomId
      ? await prisma.feeStructure.findMany({
          where: { termId, classRoomId: student.classRoomId },
          include: { category: true },
        })
      : [];
  const individualCategories = new Set(studentItems.map((item) => item.categoryId));
  const items: LineItem[] = [
    ...classItems.filter((item) => !individualCategories.has(item.categoryId)),
    ...studentItems,
  ];

  const expected = items.reduce((sum, s) => sum + (typeof s.amount === "number" ? s.amount : s.amount.toNumber()), 0);
  let siblingDiscount = 0;
  if (student.status === StudentStatus.ACTIVE && student.parentId) {
    const activeSiblings = await prisma.student.count({
      where: { schoolId: student.schoolId, parentId: student.parentId, status: StudentStatus.ACTIVE },
    });
    if (activeSiblings >= 3) {
      const tuition = items
        .filter((item) => /^tuition\b/i.test(item.category.name.trim()))
        .reduce((sum, item) => sum + (typeof item.amount === "number" ? item.amount : item.amount.toNumber()), 0);
      siblingDiscount = Math.round(tuition * 10) / 100;
    }
  }
  const waived = Number(waivers._sum.amount ?? 0) + siblingDiscount;
  const paid = Number(payments._sum.amount ?? 0);
  const outstanding = Math.max(0, expected - waived - paid);

  return {
    studentId,
    termId,
    expected,
    waived,
    siblingDiscount,
    paid,
    outstanding,
    fullyPaid: outstanding <= 0,
    items: items.map((s) => ({
      category: s.category.name,
      amount: typeof s.amount === "number" ? s.amount : s.amount.toNumber(),
      dueDate: s.dueDate ? s.dueDate.toISOString() : null,
    })),
  };
}

/** Read-only carryover. Historical fee and payment rows stay in their original terms. */
export async function getFeeBalance(studentId: string, termId: string): Promise<FeeBalance> {
  const balance = await getTermOnlyBalance(studentId, termId);
  const carried = await getCarryForwardBalance(studentId, termId);
  if (carried <= 0) return balance;

  const expected = balance.expected + carried;
  const outstanding = Math.max(0, expected - balance.waived - balance.paid);
  return {
    ...balance,
    expected,
    outstanding,
    fullyPaid: outstanding <= 0,
    items: [{ category: "Outstanding from previous terms", amount: carried, dueDate: null }, ...balance.items],
  };
}

export async function getCarryForwardBalance(studentId: string, termId: string): Promise<number> {
  const term = await prisma.term.findUnique({
    where: { id: termId },
    select: { schoolId: true, sessionId: true, startDate: true, isCurrent: true },
  });
  if (!term?.isCurrent) return 0;

  const previousTerms = await prisma.term.findMany({
    where: { schoolId: term.schoolId, sessionId: term.sessionId, startDate: { lt: term.startDate } },
    select: { id: true },
  });
  let carried = 0;
  for (const previous of previousTerms) {
    // A pupil who had no score in a term had not yet joined for fee carryover
    // purposes. Do not bill a newly admitted pupil for that earlier term.
    const hadScore = await prisma.score.count({ where: { studentId, termId: previous.id } });
    if (hadScore === 0) continue;
    const historical = await getTermOnlyBalance(studentId, previous.id);
    carried += historical.outstanding;
  }
  return carried;
}

export const REPORT_CARD_LOCK_MESSAGE =
  "Results can only be viewed when outstanding school fees have been paid in full.";

/**
 * Business rule: report cards are inaccessible while any balance is outstanding.
 * Staff (admin/teacher/accountant) bypass the lock; parents/students do not.
 */
export async function assertReportCardUnlocked(studentId: string, termId: string): Promise<FeeBalance> {
  const balance = await getFeeBalance(studentId, termId);
  if (!balance.fullyPaid) {
    throw ApiError.paymentRequired(REPORT_CARD_LOCK_MESSAGE);
  }
  return balance;
}
