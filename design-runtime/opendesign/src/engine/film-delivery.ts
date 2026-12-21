import { codeFilmDefaultAnswers } from './code-film.js';

export const MIN_BROWSER_REPAIR_MS = 3 * 60_000;

const repairRequest = [
  'The player did not receive the complete browser film. Continue the same project and the original request.',
  'Check brief/film-delivery.json and any brief/film-checkpoint.json. Preserve all approved scenes and media.',
  'Finish only the missing deliverables within the authorized scope (only two scenes for a trial).',
  'Verify the scene modules, WAV files and timed subtitles. Write the final browser-film.json in the single film folder.',
  'Do not create another project, render an MP4, or claim completion with a text reply.',
].join(' ');

type FollowUpStage = 'code_film_form_answered' | 'code_film_delivery_repair_requested';

interface FilmDelivery<T> {
  browserFilm: boolean;
  signal: AbortSignal;
  deadline: number;
  firstAssistantId: string;
  collect(): T | undefined;
  readReply(assistantId: string): Promise<string | undefined>;
  followUp(message: string, stage: FollowUpStage): Promise<string>;
}

/** Only successful turns reach here. Never replay a failed dispatch or grant an unanswered request. */
export async function finishFilmDelivery<T>(turn: FilmDelivery<T>): Promise<T | undefined> {
  turn.signal.throwIfAborted();
  const first = turn.collect();
  if (first !== undefined) return first;

  let reply = await turn.readReply(turn.firstAssistantId);
  const answers = reply && codeFilmDefaultAnswers(reply);
  if (answers) {
    turn.signal.throwIfAborted();
    if (turn.deadline <= Date.now()) return undefined;
    const nextId = await turn.followUp(answers, 'code_film_form_answered');
    turn.signal.throwIfAborted();
    const afterForm = turn.collect();
    if (afterForm !== undefined || !turn.browserFilm) return afterForm;
    reply = await turn.readReply(nextId);
  }

  turn.signal.throwIfAborted();
  if (!turn.browserFilm || reply === undefined || /<(?:question-form|ask-question)\b/i.test(reply)
    || turn.deadline - Date.now() < MIN_BROWSER_REPAIR_MS) return undefined;
  await turn.followUp(repairRequest, 'code_film_delivery_repair_requested');
  turn.signal.throwIfAborted();
  return turn.collect();
}
