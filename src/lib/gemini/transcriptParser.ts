import { GoogleGenerativeAI } from "@google/generative-ai";
import { execFile } from "child_process";
import { pathToFileURL } from "url";
import fs from "fs";
import path from "path";
import os from "os";

export interface ParsedStudentInfo {
  studentCode: string;
  nameEn: string;
  nameKo?: string | null;
  gradeLevel?: number;
  status?: string;
  birthDate?: string | null;
  entryDate?: string | null;
  graduationDate?: string | null;
  withdrawalDate?: string | null;
  gender?: string | null;
  parentName?: string | null;
  address?: string | null;
  reportedCumGpa?: number | null;
  reportedCredits?: number | null;
}

export interface ParsedCourse {
  courseCode?: string | null;
  courseTitle: string;
  credits: number;
  letterGrade: string;
  percentage?: number | null;
}

export interface ParsedSemester {
  academicYear: string;
  termName: string;
  gradeLevel: number;
  reportedTermGpa?: number | null;
  reportedCumGpa?: number | null;
  courses: ParsedCourse[];
}

export interface ParsedTranscriptResult {
  student: ParsedStudentInfo;
  semesters: ParsedSemester[];
}

interface TermSummary {
  gradeLevel: number;
  gpa: number;
  credits: number;
}

/**
 * Polyfills browser globals required by pdf-parse v2 / pdfjs-dist v5 at module evaluation time
 * in Node.js serverless environments (e.g., Vercel) where native @napi-rs/canvas may not load.
 */
function ensurePdfJsPolyfills(): void {
  const g = globalThis as Record<string, unknown>;

  if (typeof g.DOMMatrix === "undefined") {
    class DOMMatrixPolyfill {
      a = 1;
      b = 0;
      c = 0;
      d = 1;
      e = 0;
      f = 0;

      constructor(init?: number[] | string) {
        if (Array.isArray(init) && init.length >= 6) {
          [this.a, this.b, this.c, this.d, this.e, this.f] = init;
        }
      }

      multiplySelf(other: Partial<DOMMatrixPolyfill>) {
        const oa = other.a ?? 1;
        const ob = other.b ?? 0;
        const oc = other.c ?? 0;
        const od = other.d ?? 1;
        const oe = other.e ?? 0;
        const of = other.f ?? 0;
        const na = this.a * oa + this.c * ob;
        const nb = this.b * oa + this.d * ob;
        const nc = this.a * oc + this.c * od;
        const nd = this.b * oc + this.d * od;
        const ne = this.a * oe + this.c * of + this.e;
        const nf = this.b * oe + this.d * of + this.f;
        this.a = na;
        this.b = nb;
        this.c = nc;
        this.d = nd;
        this.e = ne;
        this.f = nf;
        return this;
      }

      preMultiplySelf(other: Partial<DOMMatrixPolyfill>) {
        const oa = other.a ?? 1;
        const ob = other.b ?? 0;
        const oc = other.c ?? 0;
        const od = other.d ?? 1;
        const oe = other.e ?? 0;
        const of = other.f ?? 0;
        const na = oa * this.a + oc * this.b;
        const nb = ob * this.a + od * this.b;
        const nc = oa * this.c + oc * this.d;
        const nd = ob * this.c + od * this.d;
        const ne = oa * this.e + oc * this.f + oe;
        const nf = ob * this.e + od * this.f + of;
        this.a = na;
        this.b = nb;
        this.c = nc;
        this.d = nd;
        this.e = ne;
        this.f = nf;
        return this;
      }

      translate(tx = 0, ty = 0) {
        return new DOMMatrixPolyfill([this.a, this.b, this.c, this.d, this.e, this.f]).multiplySelf({
          a: 1,
          b: 0,
          c: 0,
          d: 1,
          e: tx,
          f: ty,
        });
      }

      scale(sx = 1, sy = sx) {
        return new DOMMatrixPolyfill([this.a, this.b, this.c, this.d, this.e, this.f]).multiplySelf({
          a: sx,
          b: 0,
          c: 0,
          d: sy,
          e: 0,
          f: 0,
        });
      }

      invertSelf() {
        const det = this.a * this.d - this.b * this.c;
        if (det === 0) return this;
        const na = this.d / det;
        const nb = -this.b / det;
        const nc = -this.c / det;
        const nd = this.a / det;
        const ne = (this.c * this.f - this.d * this.e) / det;
        const nf = (this.b * this.e - this.a * this.f) / det;
        this.a = na;
        this.b = nb;
        this.c = nc;
        this.d = nd;
        this.e = ne;
        this.f = nf;
        return this;
      }

      toFloat64Array() {
        return new Float64Array([this.a, this.b, this.c, this.d, this.e, this.f]);
      }
    }
    g.DOMMatrix = DOMMatrixPolyfill;
  }

  if (typeof g.ImageData === "undefined") {
    g.ImageData = class ImageDataPolyfill {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray | number, width?: number, height?: number) {
        if (typeof data === "number") {
          this.width = data;
          this.height = width ?? 0;
          this.data = new Uint8ClampedArray(this.width * this.height * 4);
        } else {
          this.data = data;
          this.width = width ?? 0;
          this.height = height ?? 0;
        }
      }
    };
  }

  if (typeof g.Path2D === "undefined") {
    g.Path2D = class Path2DPolyfill {
      addPath() {}
      moveTo() {}
      lineTo() {}
      bezierCurveTo() {}
      quadraticCurveTo() {}
      closePath() {}
      rect() {}
    };
  }
}

/**
 * Extracts raw text from a PDF buffer using pdf-parse v2 (pure JS/TS, Vercel-compatible).
 */
export async function extractTextWithPdfParse(pdfBuffer: Buffer): Promise<string> {
  ensurePdfJsPolyfills();
  const { PDFParse } = await import("pdf-parse");

  // Explicitly bind pdf.worker.mjs so Vercel serverless fake worker always resolves it
  const workerCandidates = [
    path.resolve(process.cwd(), "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"),
    path.resolve(process.cwd(), "node_modules/pdf-parse/dist/pdf-parse/cjs/pdf.worker.mjs"),
  ];
  for (const candidate of workerCandidates) {
    if (fs.existsSync(candidate)) {
      PDFParse.setWorker(pathToFileURL(candidate).href);
      break;
    }
  }

  const parser = new PDFParse({ data: pdfBuffer, verbosity: 0 });
  try {
    const result = await parser.getText({
      lineEnforce: true,
      cellSeparator: " ",
    });
    return result.text || "";
  } finally {
    await parser.destroy().catch(() => {});
  }
}

/**
 * Deterministic Gradelink Official Transcript text parser (enhanced TypeScript port of scripts/parse_transcript.py).
 */
export function parseGradelinkText(fullText: string, filename: string): ParsedTranscriptResult {
  const normalized = fullText
    .replace(/\r\n/g, "\n")
    .replace(/\t+/g, " ")
    .replace(/\u00a0/g, " ");

  const filenameMatch = filename.match(/^(\d{4})\s*-\s*([^.]+)\.pdf$/i);
  const studentCode = filenameMatch ? filenameMatch[1].trim() : "0000";
  const nameFromFile = filenameMatch ? filenameMatch[2].trim() : filename.replace(/\.pdf$/i, "");

  // 1. Name & Korean Name
  let nameEn = nameFromFile;
  let nameKo: string | null = null;
  const nameMatch = normalized.match(/Name:\s*([^\n]+?)\s*Birth Date:/i);
  if (nameMatch) {
    const rawName = nameMatch[1].trim();
    const koChars = rawName.match(/[\uAC00-\uD7AF]+/g);
    if (koChars && koChars.length > 0) {
      nameKo = koChars.join(" ");
      nameEn = rawName.replace(/[\uAC00-\uD7AF]+/g, "").replace(/\s+/g, " ").trim();
    } else {
      nameEn = rawName;
    }
  }

  // 2. Birth Date (MM/DD/YYYY -> YYYY-MM-DD)
  let birthDate: string | null = null;
  const bMatch = normalized.match(/Birth Date:\s*(\d{2})\/(\d{2})\/(\d{4})/i);
  if (bMatch) {
    birthDate = `${bMatch[3]}-${bMatch[1]}-${bMatch[2]}`;
  }

  // 3. Gender
  let gender: string | null = null;
  const gMatch = normalized.match(/Gender:\s*(Female|Male|F|M)\b/i);
  if (gMatch) {
    gender = gMatch[1].toUpperCase().startsWith("F") ? "F" : "M";
  }

  // 4. Dates
  let entryDate: string | null = null;
  const eMatch = normalized.match(/Entry Date:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  if (eMatch) {
    entryDate = `${eMatch[3]}-${eMatch[1]}-${eMatch[2]}`;
  }

  let withdrawalDate: string | null = null;
  const wMatch = normalized.match(/Withdrawal Date:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  if (wMatch) {
    withdrawalDate = `${wMatch[3]}-${wMatch[1]}-${wMatch[2]}`;
  }

  let graduationDate: string | null = null;
  const grMatch = normalized.match(/Graduation Date:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  if (grMatch) {
    graduationDate = `${grMatch[3]}-${grMatch[1]}-${grMatch[2]}`;
  }

  // 5. Parent & Address
  let parentName: string | null = null;
  const pMatch = normalized.match(/Parent\/Guardian:\s*([^\n]+?)(?=\s*Address:|\s*City:|$)/);
  if (pMatch) {
    parentName = pMatch[1].trim();
  }

  let address: string | null = null;
  const addrMatch = normalized.match(
    /Address:\s*([^\n]+?)\s*City:\s*([^\n]+?)\s*State:\s*([^\n]+?)(?:\s|$)/
  );
  if (addrMatch) {
    address = `${addrMatch[1].trim()}, ${addrMatch[2].trim()}, ${addrMatch[3].trim()}`;
  }

  // 6. Cumulative Reported GPA & Credits
  let reportedCumGpa: number | null = null;
  let reportedCredits: number | null = null;
  const cumMatch = normalized.match(
    /Un-Weighted\s+Cumulative\s+GPA:\s*([\d.]+)\s+Cumulative\s+Credits:\s*([\d.]+)/i
  );
  if (cumMatch) {
    reportedCumGpa = parseFloat(cumMatch[1]);
    reportedCredits = parseFloat(cumMatch[2]);
  }

  // 7. Summary entries: "Grade Level: 9   GPA: 4.00   Credits: 3.500"
  const termSummaries: TermSummary[] = [];
  const summaryRegex = /Grade Level:\s*(\d+)\s+GPA:\s*([\d.]+)\s+Credits:\s*([\d.]+)/gi;
  let sm: RegExpExecArray | null;
  while ((sm = summaryRegex.exec(normalized)) !== null) {
    termSummaries.push({
      gradeLevel: parseInt(sm[1], 10),
      gpa: parseFloat(sm[2]),
      credits: parseFloat(sm[3]),
    });
  }

  const currentGradeLevel =
    termSummaries.length > 0 ? termSummaries[termSummaries.length - 1].gradeLevel : 11;

  // 8. Semester Blocks
  const semRegex = /(Semester\s+[12]\s+\d{4}-\d{4}|(?:Summer|Winter)\s+Semester\s+\d{4})/gi;
  const semMatches: Array<{ index: number; header: string }> = [];
  let semMatch: RegExpExecArray | null;
  while ((semMatch = semRegex.exec(normalized)) !== null) {
    semMatches.push({ index: semMatch.index, header: semMatch[1].trim() });
  }

  const endIdxGlobal = normalized.search(/Un-Weighted\s+Cumulative\s+GPA/i);
  const endOfSemesters = endIdxGlobal === -1 ? normalized.length : endIdxGlobal;

  const semesters: ParsedSemester[] = [];
  for (let i = 0; i < semMatches.length; i++) {
    const startIdx = semMatches[i].index;
    const endIdx = i + 1 < semMatches.length ? semMatches[i + 1].index : endOfSemesters;
    const block = normalized.slice(startIdx, endIdx);
    const header = semMatches[i].header;

    let termName = "Semester 1";
    let academicYear = "2023-2024";

    const s1 = header.match(/^(Semester\s+[12])\s+(\d{4}-\d{4})$/i);
    if (s1) {
      termName = s1[1].replace(/\s+/g, " ").trim();
      academicYear = s1[2].trim();
    } else {
      const s2 = header.match(/^(Summer|Winter)\s+Semester\s+(\d{4})$/i);
      if (s2) {
        termName = `${s2[1]} Semester`;
        const year = parseInt(s2[2], 10);
        academicYear = `${year - 1}-${year}`;
      }
    }

    const summary = i < termSummaries.length ? termSummaries[i] : null;
    const semGradeLevel = summary ? summary.gradeLevel : currentGradeLevel;
    const reportedTermGpa = summary ? summary.gpa : null;

    const courses: ParsedCourse[] = [];
    const lines = block.split("\n");
    let sawHeader = false;

    for (const rawLine of lines) {
      const lineStr = rawLine.replace(/\s+/g, " ").trim();
      if (!lineStr) continue;
      if (/^--\s*\d+\s+of\s+\d+\s*--$/i.test(lineStr)) continue;

      if (/Class Title|Course Title/i.test(lineStr)) {
        sawHeader = true;
        continue;
      }
      if (/^(Grade\s+Level:|GPA:|Credits:|Grade$)/i.test(lineStr)) continue;
      if (lineStr.startsWith("Un-Weighted")) break;
      if (sawHeader && /^Semester\s+[12]\s+\d{4}-\d{4}/i.test(lineStr)) break;

      // Match: Title Grade Credits (with optional spaces/tabs normalized)
      const cm = lineStr.match(/^(.+?)\s+([A-D][+-]?|F|Pass|P|NM|N\/A|W)\s+([\d.]+)\s*$/i);
      if (cm) {
        const cTitle = cm[1].trim();
        // Skip summary rows that might accidentally match
        if (/^(Grade\s+Level|GPA|Credits|Cumulative|Term)/i.test(cTitle)) continue;
        courses.push({
          courseTitle: cTitle,
          letterGrade: cm[2].trim(),
          credits: parseFloat(cm[3]),
        });
      }
    }

    semesters.push({
      academicYear,
      termName,
      gradeLevel: semGradeLevel,
      reportedTermGpa,
      courses,
    });
  }

  let status = "ENROLLED";
  if (withdrawalDate) {
    status = "WITHDRAWAL";
  } else if (graduationDate) {
    status = "GRADUATED";
  }

  return {
    student: {
      studentCode,
      nameEn,
      nameKo,
      gradeLevel: currentGradeLevel,
      status,
      birthDate,
      gender,
      entryDate,
      graduationDate,
      withdrawalDate,
      parentName,
      address,
      reportedCumGpa,
      reportedCredits,
    },
    semesters,
  };
}

/**
 * Runs local Python pypdf parser as a fallback in development environments.
 */
function runPythonParser(pdfBuffer: Buffer, filename: string): Promise<ParsedTranscriptResult> {
  return new Promise((resolve, reject) => {
    const tempDir = os.tmpdir();
    const tempFile = path.join(
      tempDir,
      `transcript_${Date.now()}_${Math.random().toString(36).substring(7)}.pdf`
    );
    fs.writeFileSync(tempFile, pdfBuffer);

    const scriptPath = path.resolve(process.cwd(), "scripts/parse_transcript.py");

    execFile(
      "python",
      [scriptPath, tempFile, filename],
      { maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        try {
          if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
        } catch {
          // ignore cleanup failure
        }

        if (error) {
          return reject(new Error(stderr || error.message));
        }

        try {
          const result = JSON.parse(stdout);
          resolve(result);
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
  });
}

/**
 * Parses a Gradelink transcript PDF using Gemini Multimodal API.
 */
async function parseWithGemini(
  pdfBuffer: Buffer,
  filename: string
): Promise<ParsedTranscriptResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === "" || apiKey === "your-gemini-api-key") {
    throw new Error("GEMINI_API_KEY not configured");
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: { responseMimeType: "application/json" },
  });

  const pdfBase64 = pdfBuffer.toString("base64");
  const prompt = `Extract the Gradelink Official Transcript from this PDF (filename: "${filename}") into strictly valid JSON matching this exact schema:
{
  "student": {
    "studentCode": "4-digit code from filename (e.g. 1017)",
    "nameEn": "English full name",
    "nameKo": "Korean name if present, else null",
    "gradeLevel": 11,
    "status": "ENROLLED | GRADUATED | WITHDRAWAL",
    "birthDate": "YYYY-MM-DD or null",
    "gender": "M | F | null",
    "entryDate": "YYYY-MM-DD or null",
    "graduationDate": "YYYY-MM-DD or null",
    "withdrawalDate": "YYYY-MM-DD or null",
    "parentName": "string or null",
    "address": "string or null",
    "reportedCumGpa": number or null,
    "reportedCredits": number or null
  },
  "semesters": [
    {
      "academicYear": "YYYY-YYYY (e.g. 2025-2026)",
      "termName": "Semester 1 | Semester 2 | Summer Semester | Winter Semester",
      "gradeLevel": 9,
      "reportedTermGpa": number or null,
      "courses": [
        {
          "courseTitle": "exact course title",
          "letterGrade": "A+, A, A-, B+, B, B-, C+, C, C-, D+, D, D-, F, P, Pass, NM, N/A, or W",
          "credits": 0.5
        }
      ]
    }
  ]
}
For Summer/Winter Semester YYYY, set academicYear to "(YYYY-1)-YYYY" and termName to "Summer Semester" or "Winter Semester".`;

  const result = await model.generateContent([
    prompt,
    {
      inlineData: {
        mimeType: "application/pdf",
        data: pdfBase64,
      },
    },
  ]);

  const responseText = result.response.text();
  const cleanJson = responseText.replace(/```json/gi, "").replace(/```/g, "").trim();
  return JSON.parse(cleanJson) as ParsedTranscriptResult;
}

/**
 * Parses a Gradelink transcript PDF buffer into structured student & semester data.
 * Priority 1: Pure TypeScript pdf-parse v2 + deterministic regex parser (Vercel & local compatible)
 * Priority 2: Local Python pypdf parser (if available)
 * Priority 3: Gemini Multimodal API fallback (requires GEMINI_API_KEY)
 */
export async function parseGradelinkTranscriptPDF(
  pdfBuffer: Buffer,
  filename: string
): Promise<ParsedTranscriptResult> {
  const diagnostics: string[] = [];
  const hasCourses = (r: ParsedTranscriptResult | null | undefined) =>
    Boolean(r && Array.isArray(r.semesters) && r.semesters.some((s) => s.courses?.length > 0));

  // 1. Pure TypeScript pdf-parse v2 parser
  try {
    const text = await extractTextWithPdfParse(pdfBuffer);
    if (text.trim().length > 0) {
      const tsResult = parseGradelinkText(text, filename);
      if (hasCourses(tsResult)) {
        return tsResult;
      }
      const preview = text.replace(/\s+/g, " ").trim().slice(0, 140);
      diagnostics.push(
        `pdf-parse: text extracted (${text.length} chars) but 0 courses matched (semesters=${tsResult.semesters.length}, preview="${preview}")`
      );
    } else {
      diagnostics.push("pdf-parse: extracted empty text (possibly scanned image PDF)");
    }
  } catch (tsErr: unknown) {
    diagnostics.push(
      `pdf-parse: ${tsErr instanceof Error ? tsErr.message : String(tsErr)}`
    );
  }

  // 2. Local Python pypdf parser fallback (only works when python + pypdf exist)
  try {
    const pyResult = await runPythonParser(pdfBuffer, filename);
    if (hasCourses(pyResult)) {
      return pyResult;
    }
    diagnostics.push("python: ran but returned 0 courses");
  } catch (pyErr: unknown) {
    diagnostics.push(
      `python: ${pyErr instanceof Error ? pyErr.message.slice(0, 120) : String(pyErr)}`
    );
  }

  // 3. Gemini API fallback
  try {
    const geminiResult = await parseWithGemini(pdfBuffer, filename);
    if (hasCourses(geminiResult)) {
      return geminiResult;
    }
    diagnostics.push("gemini: returned 0 courses");
  } catch (gErr: unknown) {
    diagnostics.push(
      `gemini: ${gErr instanceof Error ? gErr.message.slice(0, 160) : String(gErr)}`
    );
  }

  console.error(`All transcript parsers failed for ${filename}:`, diagnostics);
  throw new Error(`성적 데이터 추출 실패 [${diagnostics.join(" | ")}]`);
}
