/**
 * Integration test for the core business rule:
 * report cards are locked while school fees are outstanding.
 * Prisma is mocked so the test runs without a database.
 */
import request from "supertest";

const mockPrisma = {
  school: { findUnique: jest.fn() },
  student: { findUnique: jest.fn(), count: jest.fn() },
  score: { count: jest.fn() },
  term: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
  studentFeeItem: { findMany: jest.fn().mockResolvedValue([]) },
  feeStructure: { findMany: jest.fn() },
  feeWaiver: { aggregate: jest.fn() },
  payment: { aggregate: jest.fn() },
  auditLog: { create: jest.fn().mockResolvedValue({}) },
};

jest.mock("../src/lib/prisma", () => ({ prisma: mockPrisma }));
jest.mock("../src/services/resultService", () => ({
  computeStudentResult: jest.fn().mockResolvedValue({ subjects: [{ subject: "English" }] }),
}));

import { createApp } from "../src/app";
import { signAccessToken } from "../src/utils/jwt";
import { Role } from "@prisma/client";
import { getFeeBalance, REPORT_CARD_LOCK_MESSAGE } from "../src/services/feeService";

const app = createApp();
const parentToken = signAccessToken({ sub: "parent-user-1", role: Role.PARENT, schoolId: "school-1" });
const adminToken = signAccessToken({ sub: "admin-user-1", role: Role.ADMIN, schoolId: "school-1" });

function arrange({ paid }: { paid: number }) {
  // Student lookup used both by the access guard and the balance calculator
  mockPrisma.student.findUnique.mockResolvedValue({
    id: "student-1",
    schoolId: "school-1",
    userId: null,
    classRoomId: "class-1",
    parent: { userId: "parent-user-1" },
  });
  mockPrisma.feeStructure.findMany.mockResolvedValue([
    { amount: 45000, category: { name: "Tuition Fee" }, dueDate: null },
    { amount: 5000, category: { name: "Development Levy" }, dueDate: null },
  ]);
  mockPrisma.feeWaiver.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
  mockPrisma.payment.aggregate.mockResolvedValue({ _sum: { amount: paid } });
  mockPrisma.term.findFirst.mockResolvedValue({ id: "term-1", schoolId: "school-1" });
  mockPrisma.school.findUnique.mockResolvedValue({ id: "school-1", isActive: true, subscriptionStatus: "ACTIVE", subscriptionEndsAt: null });
}

beforeEach(() => jest.clearAllMocks());

describe("Report card fee lock", () => {
  it("blocks a parent with an outstanding balance (402 + required message)", async () => {
    arrange({ paid: 30000 }); // 20,000 outstanding
    const res = await request(app)
      .get("/api/v1/report-cards/student-1/access?termId=term-1")
      .set("Authorization", `Bearer ${parentToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.allowed).toBe(false);
    expect(res.body.data.outstanding).toBe(20000);
    expect(res.body.data.message).toBe(REPORT_CARD_LOCK_MESSAGE);
  });

  it("returns 402 when a locked parent requests the report data", async () => {
    arrange({ paid: 0 });
    const res = await request(app)
      .get("/api/v1/report-cards/student-1/data?termId=term-1")
      .set("Authorization", `Bearer ${parentToken}`);
    expect(res.status).toBe(402);
    expect(res.body.message).toBe(REPORT_CARD_LOCK_MESSAGE);
  });

  it("allows the parent once fees are fully paid", async () => {
    arrange({ paid: 50000 });
    const res = await request(app)
      .get("/api/v1/report-cards/student-1/access?termId=term-1")
      .set("Authorization", `Bearer ${parentToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.allowed).toBe(true);
    expect(res.body.data.outstanding).toBe(0);
  });

  it("lets staff bypass the lock so the school can prepare reports", async () => {
    arrange({ paid: 0 });
    const res = await request(app)
      .get("/api/v1/report-cards/student-1/access?termId=term-1")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.allowed).toBe(true);
  });

  it("blocks a parent who is not linked to the student", async () => {
    arrange({ paid: 50000 });
    mockPrisma.student.findUnique.mockResolvedValue({
      id: "student-1",
      schoolId: "school-1",
      userId: null,
      classRoomId: "class-1",
      parent: { userId: "someone-else" },
    });
    const res = await request(app)
      .get("/api/v1/report-cards/student-1/access?termId=term-1")
      .set("Authorization", `Bearer ${parentToken}`);
    expect(res.status).toBe(403);
  });
});

describe("Student results fee lock", () => {
  it("hides scores from a parent with outstanding fees", async () => {
    arrange({ paid: 30000 });
    const res = await request(app)
      .get("/api/v1/results/student/student-1")
      .set("Authorization", `Bearer ${parentToken}`);
    expect(res.status).toBe(402);
    expect(res.body.message).toBe(REPORT_CARD_LOCK_MESSAGE);
    expect(res.body.data).toBeUndefined();
  });

  it("shows results after payment in full", async () => {
    arrange({ paid: 50000 });
    const res = await request(app)
      .get("/api/v1/results/student/student-1")
      .set("Authorization", `Bearer ${parentToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.subjects).toHaveLength(1);
  });

  it("keeps staff access to results while fees are outstanding", async () => {
    arrange({ paid: 0 });
    const res = await request(app)
      .get("/api/v1/results/student/student-1")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
  });
});

describe("Read-only fee carryover", () => {
  it("includes unpaid earlier fees in the current term without writing records", async () => {
    arrange({ paid: 0 });
    mockPrisma.term.findUnique.mockResolvedValue({ schoolId: "school-1", sessionId: "2026-2027", startDate: new Date("2027-01-01"), isCurrent: true });
    mockPrisma.term.findMany.mockResolvedValue([{ id: "prior-term" }]);
    mockPrisma.score.count.mockResolvedValue(1);
    mockPrisma.feeStructure.findMany.mockImplementation(({ where }: { where: { termId: string } }) =>
      Promise.resolve(where.termId === "prior-term"
        ? [{ amount: 10000, category: { name: "Tuition Fee" }, dueDate: null }]
        : [{ amount: 20000, category: { name: "Tuition Fee" }, dueDate: null }])
    );
    mockPrisma.payment.aggregate.mockImplementation(({ where }: { where: { termId: string } }) =>
      Promise.resolve({ _sum: { amount: where.termId === "prior-term" ? 6000 : 1000 } })
    );

    const balance = await getFeeBalance("student-1", "current-term");
    expect(balance.expected).toBe(24000);
    expect(balance.outstanding).toBe(23000);
    expect(balance.items[0]).toMatchObject({ category: "Outstanding from previous terms", amount: 4000 });
    expect(mockPrisma.term.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ sessionId: "2026-2027" }),
    }));
    expect(mockPrisma.studentFeeItem.findMany).toHaveBeenCalledTimes(2);
  });

  it("does not carry an earlier term for a new pupil without scores in that term", async () => {
    arrange({ paid: 0 });
    mockPrisma.term.findUnique.mockResolvedValue({ schoolId: "school-1", sessionId: "2026-2027", startDate: new Date("2027-01-01"), isCurrent: true });
    mockPrisma.term.findMany.mockResolvedValue([{ id: "prior-term" }]);
    mockPrisma.score.count.mockResolvedValue(0);

    const balance = await getFeeBalance("student-1", "current-term");
    expect(balance.expected).toBe(50000);
    expect(balance.items.some((item) => item.category === "Outstanding from previous terms")).toBe(false);
    expect(mockPrisma.studentFeeItem.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("Student fee additions", () => {
  it("keeps class fees when an extra student category is assigned", async () => {
    arrange({ paid: 0 });
    mockPrisma.studentFeeItem.findMany.mockResolvedValueOnce([
      { categoryId: "transport", amount: 3000, category: { name: "Transport" } },
    ]);
    mockPrisma.feeStructure.findMany.mockResolvedValueOnce([
      { categoryId: "tuition", amount: 45000, category: { name: "Tuition Fee" } },
      { categoryId: "development", amount: 5000, category: { name: "Development Levy" } },
    ]);
    mockPrisma.term.findUnique.mockResolvedValueOnce(null);
    const balance = await getFeeBalance("student-1", "term-1");
    expect(balance.expected).toBe(53000);
    expect(balance.items.map((item) => item.category)).toEqual(["Tuition Fee", "Development Levy", "Transport"]);
  });
});

describe("Family tuition discount", () => {
  it("discounts tuition only for each active pupil when a parent has three active pupils", async () => {
    arrange({ paid: 0 });
    mockPrisma.student.findUnique.mockResolvedValue({
      id: "student-1", schoolId: "school-1", classRoomId: "class-1",
      parentId: "parent-1", status: "ACTIVE",
    });
    mockPrisma.student.count.mockResolvedValue(3);
    mockPrisma.term.findUnique.mockResolvedValue({ schoolId: "school-1", sessionId: "session-1", startDate: new Date("2026-09-01"), isCurrent: true });
    mockPrisma.term.findMany.mockResolvedValue([]);
    const balance = await getFeeBalance("student-1", "term-1");
    expect(balance.expected).toBe(50000);
    expect(balance.siblingDiscount).toBe(4500);
    expect(balance.outstanding).toBe(45500);
    expect(mockPrisma.student.count).toHaveBeenCalledWith({
      where: { schoolId: "school-1", parentId: "parent-1", status: "ACTIVE" },
    });
  });

  it("does not discount tuition with only two active pupils", async () => {
    arrange({ paid: 0 });
    mockPrisma.student.findUnique.mockResolvedValue({
      id: "student-1", schoolId: "school-1", classRoomId: "class-1",
      parentId: "parent-1", status: "ACTIVE",
    });
    mockPrisma.student.count.mockResolvedValue(2);
    mockPrisma.term.findUnique.mockResolvedValue({ schoolId: "school-1", sessionId: "session-1", startDate: new Date("2026-09-01"), isCurrent: true });
    mockPrisma.term.findMany.mockResolvedValue([]);
    const balance = await getFeeBalance("student-1", "term-1");
    expect(balance.siblingDiscount).toBe(0);
    expect(balance.outstanding).toBe(50000);
  });
});
