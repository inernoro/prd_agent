// Store question indices, not chapter indices. A chapter may not have a question.
type Answers = Record<number, { attempts: number; passed: boolean; choice?: number }>;
export type PracticeProgress = {
  index: number;
  active: boolean;
  answers: Answers;
  review?: Answers;
  // A single previously passed chapter can be tried again without replacing a recorded answer.
  repeat?: { index: number; answers: Answers };
  finished: boolean;
};
export const blankPractice = (): PracticeProgress => ({ index: 0, active: false, answers: {}, finished: false });

export function wrongQuestions(answers: Answers, count: number) {
  return Array.from({ length: count }, (_, i) => i).filter(i => answers[i]?.attempts > 1);
}

export function remainingQuestions(progress: PracticeProgress, count: number) {
  const all = Array.from({ length: count }, (_, i) => i);
  const group = progress.review ? wrongQuestions(progress.answers, count) : all;
  const answers = progress.review ?? progress.answers;
  // Continue forward, then wrap to the questions skipped by a chapter jump.
  return [...group.filter(i => i > progress.index), ...group.filter(i => i <= progress.index)]
    .filter(i => !answers[i]?.passed);
}

export function restorePractice(key: string, choices: number[]): PracticeProgress {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!saved || typeof saved.active !== 'boolean' || !Number.isInteger(saved.index) ||
      saved.index < 0 || saved.index >= choices.length) return blankPractice();
    const read = (data: Answers, indices: number[]) => {
      const answers: Answers = {};
      for (const i of indices) {
        const item = data?.[i];
        if (!item || typeof item.passed !== 'boolean' || !Number.isSafeInteger(item.attempts) || item.attempts < 1) continue;
        const choice = item.choice;
        answers[i] = { attempts: item.attempts, passed: item.passed,
          choice: choice !== undefined && Number.isInteger(choice) && choice >= 0 && choice < choices[i] ? choice : undefined };
      }
      return answers;
    };
    const answers = read(saved.answers, choices.map((_, i) => i));
    const missed = wrongQuestions(answers, choices.length);
    const review = saved.review && missed.length && (saved.repeat?.index === saved.index || missed.includes(saved.index))
      && choices.every((_, i) => answers[i]?.passed)
      ? read(saved.review, missed) : undefined;
    const repeat = saved.repeat?.index === saved.index && answers[saved.index]?.passed
      ? { index: saved.index as number, answers: read(saved.repeat.answers, [saved.index]) } : undefined;
    const progress = { answers, review, repeat, active: saved.active, index: saved.index, finished: false };
    progress.finished = saved.finished === true && (!repeat || !!repeat.answers[saved.index]?.passed)
      && !remainingQuestions(progress, choices.length).length;
    return progress;
  } catch {
    return blankPractice();
  }
}
