export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth/session";
import { parseGradelinkTranscriptPDF } from "@/lib/gemini/transcriptParser";
import { classifySubjectCategory } from "@/lib/gpa/classifier";
import { convertGradeToPoint, recalculateStudentGPAs } from "@/lib/gpa/calculator";

const MAX_FILES = 50;
const MAX_FILE_SIZE_BYTES = 4 * 1024 * 1024; // 4MB per PDF (fits Vercel 4.5MB payload limit)
const PDF_MAGIC_HEADER = "%PDF-";

interface UploadResultItem {
  filename: string;
  studentCode: string;
  nameEn: string;
  status: "SUCCESS" | "FAILED";
  semestersUpdated?: number;
  error?: string;
}

function parseOptionalDate(dateStr?: string | null): Date | undefined {
  if (!dateStr) return undefined;
  const parsed = new Date(dateStr);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function isValidPdfBuffer(buffer: Buffer): boolean {
  if (buffer.length < 5) return false;
  return buffer.subarray(0, 5).toString("ascii") === PDF_MAGIC_HEADER;
}

export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
    }

    if (session.role !== "ADMIN" && session.role !== "COUNSELOR") {
      return NextResponse.json(
        { error: "권한이 없습니다. 관리자 또는 상담교사만 성적표를 업로드할 수 있습니다." },
        { status: 403 }
      );
    }

    const formData = await request.formData();
    const rawFiles = formData.getAll("files");
    const files = rawFiles.filter((item): item is File => item instanceof File);

    if (files.length === 0) {
      return NextResponse.json(
        { error: "업로드할 성적표 PDF 파일을 선택해주세요." },
        { status: 400 }
      );
    }

    if (files.length > MAX_FILES) {
      return NextResponse.json(
        { error: `한 번에 최대 ${MAX_FILES}개의 PDF 파일만 업로드할 수 있습니다.` },
        { status: 400 }
      );
    }

    const results: UploadResultItem[] = [];
    let successCount = 0;
    let failedCount = 0;

    for (const file of files) {
      const filename = file.name;
      const filenameMatch = filename.match(/^(\d{4})\s*-\s*([^.]+)\.pdf$/i);
      const fallbackCode = filenameMatch ? filenameMatch[1].trim() : "";
      const fallbackName = filenameMatch
        ? filenameMatch[2].trim()
        : filename.replace(/\.pdf$/i, "");

      if (!filename.toLowerCase().endsWith(".pdf")) {
        failedCount++;
        results.push({
          filename,
          studentCode: fallbackCode || "N/A",
          nameEn: fallbackName,
          status: "FAILED",
          error: "PDF 파일(.pdf)만 업로드할 수 있습니다.",
        });
        continue;
      }

      if (file.size === 0 || file.size > MAX_FILE_SIZE_BYTES) {
        failedCount++;
        results.push({
          filename,
          studentCode: fallbackCode || "N/A",
          nameEn: fallbackName,
          status: "FAILED",
          error:
            file.size === 0
              ? "빈 파일입니다."
              : "파일 크기가 4MB 제한을 초과했습니다 (Vercel 요청 용량 제한).",
        });
        continue;
      }

      try {
        const arrayBuffer = await file.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        if (!isValidPdfBuffer(buffer)) {
          throw new Error("유효한 PDF 파일 형식이 아닙니다.");
        }

        const parsed = await parseGradelinkTranscriptPDF(buffer, filename);
        const studentInfo = parsed.student;
        const resolvedCode = (studentInfo.studentCode || fallbackCode).trim();

        if (!resolvedCode || resolvedCode === "0000") {
          throw new Error(
            "학번을 식별할 수 없습니다. 파일명을 '학번 - 영문이름.pdf' 형식으로 맞춰주세요."
          );
        }

        const validSemesters = (parsed.semesters || []).filter(
          (sem) => Array.isArray(sem.courses) && sem.courses.length > 0
        );

        if (validSemesters.length === 0) {
          throw new Error("성적표에서 유효한 학기/과목 정보를 찾지 못했습니다.");
        }

        // Determine highest grade level across existing & newly parsed semesters
        const existingStudent = await prisma.student.findUnique({
          where: { studentCode: resolvedCode },
          select: { id: true, gradeLevel: true, status: true },
        });

        let maxGrade = Math.max(
          existingStudent?.gradeLevel ?? 9,
          studentInfo.gradeLevel ?? 9
        );
        for (const sem of validSemesters) {
          if (sem.gradeLevel && sem.gradeLevel > maxGrade && sem.gradeLevel <= 12) {
            maxGrade = sem.gradeLevel;
          }
        }
        maxGrade = Math.min(12, Math.max(9, maxGrade));

        const resolvedStatus = studentInfo.withdrawalDate
          ? "WITHDRAWAL"
          : studentInfo.graduationDate
          ? "GRADUATED"
          : existingStudent?.status || studentInfo.status || "ENROLLED";

        const birthDate = parseOptionalDate(studentInfo.birthDate);
        const entryDate = parseOptionalDate(studentInfo.entryDate);
        const graduationDate = parseOptionalDate(studentInfo.graduationDate);
        const withdrawalDate = parseOptionalDate(studentInfo.withdrawalDate);

        // Upsert student basic info
        const student = await prisma.student.upsert({
          where: { studentCode: resolvedCode },
          update: {
            nameEn: studentInfo.nameEn || fallbackName,
            ...(studentInfo.nameKo ? { nameKo: studentInfo.nameKo } : {}),
            gradeLevel: maxGrade,
            status: resolvedStatus,
            ...(birthDate ? { birthDate } : {}),
            ...(studentInfo.gender ? { gender: studentInfo.gender } : {}),
            ...(entryDate ? { entryDate } : {}),
            ...(graduationDate ? { graduationDate } : {}),
            ...(withdrawalDate ? { withdrawalDate } : {}),
            ...(studentInfo.parentName ? { parentName: studentInfo.parentName } : {}),
            ...(studentInfo.address ? { address: studentInfo.address } : {}),
          },
          create: {
            studentCode: resolvedCode,
            nameEn: studentInfo.nameEn || fallbackName,
            nameKo: studentInfo.nameKo || null,
            gradeLevel: maxGrade,
            status: resolvedStatus,
            birthDate: birthDate ?? null,
            gender: studentInfo.gender || null,
            entryDate: entryDate ?? null,
            graduationDate: graduationDate ?? null,
            withdrawalDate: withdrawalDate ?? null,
            parentName: studentInfo.parentName || null,
            address: studentInfo.address || null,
          },
        });

        // Fetch existing semesters for this student once (minimizes roundtrips over Supabase pooler)
        const existingSemesters = await prisma.semesterRecord.findMany({
          where: { studentId: student.id },
          include: { courses: true },
        });
        const existingSemesterMap = new Map(
          existingSemesters.map((s) => [`${s.academicYear}__${s.termName}`, s])
        );

        // Upsert each semester & replace courses atomically per semester (avoids Prisma 5s interactive tx timeout)
        for (const sem of validSemesters) {
          const semGradeLevel =
            sem.gradeLevel && sem.gradeLevel >= 9 && sem.gradeLevel <= 12
              ? sem.gradeLevel
              : maxGrade;

          const semKey = `${sem.academicYear}__${sem.termName}`;
          const existingSemester = existingSemesterMap.get(semKey);

          // Preserve any manual Credit Make-up records by courseTitle
          const makeupMap = new Map<
            string,
            {
              isCreditMakeup: boolean;
              adjustedGrade: string | null;
              adjustedGradePoint: number | null;
              makeupReason: string | null;
            }
          >();
          if (existingSemester) {
            for (const existingCourse of existingSemester.courses) {
              if (existingCourse.isCreditMakeup) {
                makeupMap.set(existingCourse.courseTitle.trim().toLowerCase(), {
                  isCreditMakeup: true,
                  adjustedGrade: existingCourse.adjustedGrade,
                  adjustedGradePoint: existingCourse.adjustedGradePoint,
                  makeupReason: existingCourse.makeupReason,
                });
              }
            }
          }

          const semRecord = existingSemester
            ? await prisma.semesterRecord.update({
                where: { id: existingSemester.id },
                data: {
                  gradeLevel: semGradeLevel,
                  reportedTermGpa: sem.reportedTermGpa ?? existingSemester.reportedTermGpa,
                },
              })
            : await prisma.semesterRecord.create({
                data: {
                  studentId: student.id,
                  academicYear: sem.academicYear,
                  termName: sem.termName,
                  gradeLevel: semGradeLevel,
                  reportedTermGpa: sem.reportedTermGpa ?? null,
                },
              });

          const coursesData = sem.courses.map((course) => {
            const title = course.courseTitle.trim();
            const category = classifySubjectCategory(title);
            const { gradePoint, includeInGpa } = convertGradeToPoint(course.letterGrade);
            const preserved = makeupMap.get(title.toLowerCase());
            const parsedCredits =
              typeof course.credits === "number" &&
              Number.isFinite(course.credits) &&
              course.credits >= 0 &&
              course.credits <= 5.0
                ? course.credits
                : 0.5;

            return {
              semesterRecordId: semRecord.id,
              courseTitle: title,
              category,
              credits: parsedCredits,
              originalGrade: course.letterGrade.trim(),
              unweightedGradePoint: gradePoint,
              includeInGpa,
              isCreditMakeup: preserved?.isCreditMakeup ?? false,
              adjustedGrade: preserved?.adjustedGrade ?? null,
              adjustedGradePoint: preserved?.adjustedGradePoint ?? null,
              makeupReason: preserved?.makeupReason ?? null,
            };
          });

          if (existingSemester) {
            await prisma.$transaction([
              prisma.courseGrade.deleteMany({
                where: { semesterRecordId: semRecord.id },
              }),
              prisma.courseGrade.createMany({
                data: coursesData,
              }),
            ]);
          } else {
            await prisma.courseGrade.createMany({
              data: coursesData,
            });
          }
        }

        // Recalculate all semester & cumulative GPAs from single source of truth
        const allSemesters = await prisma.semesterRecord.findMany({
          where: { studentId: student.id },
          include: { courses: true },
        });

        const calcResult = recalculateStudentGPAs(
          allSemesters.map((s) => ({
            id: s.id,
            academicYear: s.academicYear,
            termName: s.termName,
            courses: s.courses.map((c) => ({
              id: c.id,
              category: c.category,
              credits: c.credits,
              originalGrade: c.originalGrade,
              unweightedGradePoint: c.unweightedGradePoint,
              isCreditMakeup: c.isCreditMakeup,
              adjustedGrade: c.adjustedGrade,
              adjustedGradePoint: c.adjustedGradePoint,
              includeInGpa: c.includeInGpa,
            })),
          }))
        );

        await prisma.$transaction([
          ...calcResult.updatedSemesters.map((uSem) =>
            prisma.semesterRecord.update({
              where: { id: uSem.id },
              data: {
                termGpa: uSem.termGpa,
                termCoreGpa: uSem.termCoreGpa,
                termCredits: uSem.termCredits,
              },
            })
          ),
          prisma.student.update({
            where: { id: student.id },
            data: {
              cumulativeGpa: calcResult.cumulativeGpa,
              coreCumulativeGpa: calcResult.coreCumulativeGpa,
              cumulativeCredits: calcResult.cumulativeCredits,
            },
          }),
        ]);

        successCount++;
        results.push({
          filename,
          studentCode: resolvedCode,
          nameEn: student.nameEn,
          status: "SUCCESS",
          semestersUpdated: validSemesters.length,
        });
      } catch (fileErr: unknown) {
        console.error(`Transcript upload failed for ${filename}:`, fileErr);
        failedCount++;
        results.push({
          filename,
          studentCode: fallbackCode || "N/A",
          nameEn: fallbackName,
          status: "FAILED",
          error:
            fileErr instanceof Error
              ? fileErr.message
              : "성적표 파싱 또는 DB 저장 중 오류가 발생했습니다.",
        });
      }
    }

    return NextResponse.json({
      success: failedCount === 0,
      totalFiles: files.length,
      successCount,
      failedCount,
      results,
    });
  } catch (error: unknown) {
    console.error("Transcript batch upload error:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "성적표 일괄 파싱 처리 중 서버 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
