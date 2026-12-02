/* 课程与练习的数据契约（与 services/real/learningCourses.ts 的接口一一对应）。
 * 业务判定（练习的对错、复测结果、经验值）全部由服务端给出，前端只展示。 */

export type LessonMediaKind = 'video' | 'pdf' | 'article';
export type LessonStatus = 'done' | 'current' | 'todo';
export type PracticeSkill = 'review' | 'visual' | 'unit' | 'integration';

export interface CourseSummary {
  id: string;
  title: string;
  subtitle: string;
  lessonCount: number;
  /** 每课的编号与短名，课程卡的目录用 */
  lessons: { id: string; shortTitle: string }[];
  minutes: number;
  level: string;
  /** 试运行：真人验收前为 true，学习中心课程卡显示「试运行」 */
  wip?: boolean;
  coverUrl?: string;
  progress: { lessonsDone: number; stepsDone: number; stepsTotal: number; nextLessonId?: string; nextLessonTitle?: string };
  /** 由教程智能体生成时的作者与模板 */
  origin?: { author: string; template: string; templateId: string };
}

export interface VideoChapter { atSec: number; title: string }
export interface TranscriptLine { atSec: number; text: string }

export interface VideoMedia {
  url: string;
  posterUrl?: string;
  durationSec: number;
  chapters: VideoChapter[];
  transcript: TranscriptLine[];
  /** 上次看到的位置，服务端保存 */
  resumeAtSec?: number;
}

export interface PdfMedia {
  title: string;
  /** 原文件，供下载 */
  url: string;
  sizeLabel: string;
  /** 逐页图（服务端在上传时生成），手机与桌面显示一致 */
  pages: { imageUrl: string; title: string }[];
  /** 本课对应的页码区间（从 1 开始，含两端） */
  lessonRange: [number, number];
  lastPage?: number;
}

export type ArticleBlock =
  | { type: 'h2'; id: string; text: string }
  | { type: 'p'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'code'; lang: string; code: string; caption?: string }
  | { type: 'callout'; tone: 'tip' | 'warn'; title: string; text: string }
  | { type: 'figure'; imageUrl: string; caption: string };

export interface ArticleMedia { readMinutes: number; blocks: ArticleBlock[] }

export interface Lesson {
  id: string;
  index: number;
  title: string;
  summary: string;
  /** 本课要点，三条以内，伴读栏常驻 */
  keyPoints: string[];
  minutes: number;
  status: LessonStatus;
  media: { video?: VideoMedia; pdf?: PdfMedia; article?: ArticleMedia };
  /** 没有某种材料时的原因，按材料类型给出（例如本课没有视频，图文已覆盖） */
  missingReason?: Partial<Record<LessonMediaKind, string>>;
  /** 跟着做：每课末尾的操作步骤 */
  steps: TutorialStep[];
  /** 已完成的步骤编号（服务端保存） */
  stepsDone: string[];
  /** 学员在跟着做里填过的内容（服务端保存），键与花括号一致 */
  fields?: Record<string, string>;
}

export interface Course {
  id: string;
  title: string;
  subtitle: string;
  wip?: boolean;
  outcomes: string[];
  lessons: Lesson[];
  origin?: { author: string; template: string; templateId: string };
  /** 发布前预览 */
  draftId?: string;
}

/* ---------------- 跟着做 ---------------- */

export interface TutorialStep {
  id: string;
  title: string;
  /** 做什么 */
  instruction: string;
  /** 做完应该看到什么 */
  expected: string;
  /** 给智能体的话：学员一键复制，粘贴给自己的智能体代劳；花括号里是要替换的内容 */
  agentPrompt?: string;
  /** 「做完应该看到」的示意画面：智能体按这一步生成，作者可换成真实截图 */
  expectedImage?: string;
  /** 这一步对应的讲解：视频里的一段，或教材里的一页。学员在这一步里就地看，不用先看完整课 */
  explain?: { kind: 'video'; atSec: number; untilSec: number; label: string } | { kind: 'pdf'; page: number; label: string };
  /** 这一步要学员写下来、后面步骤会用到的内容（键与「给智能体的话」里的花括号一致） */
  collect?: StepField[];
  /** 需要判断的步骤给一句口诀 */
  tip?: string;
}

/** 一处要学员填写的内容。同一课里同一个键只填一次，后面的步骤自动带上 */
export interface StepField { key: string; label: string; placeholder?: string; multiline?: boolean }

export type RunStageStatus = 'waiting' | 'running' | 'done' | 'failed';

export interface AgentRun {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  stages: { key: string; label: string; status: RunStageStatus; detail?: string }[];
  progress: number;
  elapsedSec: number;
  remainSec?: number;
  estimateBasis: string;
  /** 来自网关返回，不在前端写死 */
  model?: { model: string; platform: string };
  failure?: { message: string; retryable: boolean };
}

/** 贴回结果后，智能体对照「做完应该看到」给出的结论 */
export interface StepCheck {
  id: string;
  run: AgentRun;
  verdict?: 'pass' | 'needs-work';
  notes?: string;
}

/* ---------------- 教程智能体（作者侧） ---------------- */

export interface TutorialTemplate {
  id: string;
  name: string;
  summary: string;
  /** 一句话说明结构，例如「3–5 课，每课：说明 + 跟着做 5–8 步」 */
  structure: string;
  /** 典型形状：几课、每课几步，模板卡用它画结构示意 */
  shape: { lessons: number; steps: number };
}

export interface TutorialSource {
  id: string;
  kind: 'upload' | 'paste' | 'knowledge' | 'sample';
  name: string;
  meta: string;
  status: 'ready' | 'failed';
  error?: string;
}

export interface TutorialFormats { pdf: boolean; video: boolean }

export interface OutlineLesson {
  id: string;
  title: string;
  goal: string;
  stepTitles: string[];
}

export type LessonPart = 'article' | 'steps' | 'pdf' | 'video';

export interface LessonGeneration {
  lessonId: string;
  title: string;
  status: RunStageStatus;
  parts: { kind: LessonPart; status: RunStageStatus | 'skipped'; detail?: string }[];
}

export interface TutorialDraft {
  id: string;
  title: string;
  templateId: string;
  templateName: string;
  sources: TutorialSource[];
  formats: TutorialFormats;
  status: 'outlining' | 'outline' | 'generating' | 'ready' | 'published';
  outline: OutlineLesson[];
  /** 拟大纲或整体生成的运行记录 */
  run?: AgentRun;
  lessons?: LessonGeneration[];
  /** 生成完成后可预览、发布后可学习的课程 */
  courseId?: string;
  publishedAt?: string;
  stats?: { learners: number; finished: number; stuckAt?: string; /** 每课学完的人数，按课序 */ lessonFinished?: number[] };
}

export interface TutorialListItem {
  id: string;
  title: string;
  templateName: string;
  templateId: string;
  status: TutorialDraft['status'];
  lessonCount: number;
  updatedAt: string;
  draftId?: string;
  courseId?: string;
  stats?: TutorialDraft['stats'];
  generating?: { done: number; total: number };
}
