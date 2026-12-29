import { useId, type CSSProperties } from 'react';

/** 手绘题字。每个字一块字模，发起时仍逐字按原来的笔形、尺寸和位置飞向星球。 */
const ink: Record<string, string> = {
  一: 'M-5 57 Q7 58 20 55 C39 51 69 44 88 43 Q97 43 101 48 Q98 51 89 51 Q63 50 17 63 Q8 66 -5 57 M-10 57 Q11 60 41 51 Q20 58 9 60Z M38 55 Q70 48 96 51 Q70 50 38 55',
  念: `M48 4 Q57 5 60 10 L57 14 Q41 34 5 45 C20 36 39 22 46 10Z
    M52 14 Q73 30 99 32 Q94 36 81 38 Q75 39 52 16Z
    M39 30 Q55 26 56 33 Q55 37 51 37 L44 35 L48 34Z
    M24 45 Q38 45 59 38 Q65 36 71 42 Q58 54 46 60 L56 44 Q44 47 34 50 Q29 51 24 45Z
    M18 63 C21 76 11 90 7 81 Q6 77 10 75Z
    M30 60 C24 81 46 84 67 81 Q76 80 71 65 Q89 80 82 86 C72 94 21 93 25 72 Q26 65 30 60Z
    M42 60 Q60 62 55 72 Q50 75 42 60 M73 54 C88 55 97 66 90 70 Q86 72 82 65Z`,
  起: `M27 8 Q33 4 40 11 L35 26 L42 22 Q55 22 48 28 L34 32 L30 43 L46 37 Q55 39 50 43 Q32 47 12 55 L5 50 Q12 50 24 45 L27 34 L19 36 L12 32 L28 28Z
    M26 49 Q35 47 35 53 L32 59 Q51 51 44 59 L30 64 L27 76 L19 72Z
    M12 58 Q18 56 21 62 Q12 83 -1 91 Q12 71 12 58Z
    M17 69 C43 80 62 84 110 78 L100 84 L105 83 Q92 90 75 91 Q50 93 15 72Z
    M54 18 Q63 18 79 11 Q85 8 91 15 L78 34 Q86 37 72 39 L56 43 L53 53 C50 65 69 61 78 58 Q84 57 86 41 Q89 52 94 57 C98 66 51 74 47 61 Q45 59 51 37 Q54 41 71 34 L78 18 L60 23Z`,
  万: `M1 26 C19 28 59 14 85 12 Q93 12 98 17 Q94 21 85 20 Q48 23 16 34 Q7 35 1 26Z
    M40 29 Q51 25 54 32 L47 45 L70 37 Q76 35 82 43 C76 57 72 79 57 91 Q53 94 50 90 L40 72 Q54 81 58 75 C64 66 68 54 70 45 L49 51 L45 48 C35 69 13 86 -5 92 Q36 59 40 29Z
    M39 32 Q34 54 14 74 Q30 57 39 32Z`,
  象: `M39 3 L48 8 L43 14 L63 9 L70 13 L54 27 L76 22 Q81 20 86 26 L76 41 Q82 44 72 44 L52 47 L47 51
    C61 61 63 84 47 96 Q43 98 33 81 Q46 89 49 79 L50 72 Q23 92 3 87 Q35 77 48 62 Q26 79 5 76 Q36 64 44 55 Q24 67 8 65 Q31 56 40 49 L26 52 Q22 58 20 52 L17 33 L24 36 L48 29 L56 16 L38 20 Q23 32 9 33 Q35 14 39 3Z
    M26 39 L26 48 L43 43 L44 34Z M52 33 L49 42 L69 38 L74 28Z
    M74 46 Q88 46 81 52 L62 59 Q73 67 101 73 Q85 79 79 77 Q69 75 54 54 L59 57 Q72 50 74 46Z`,
  生: `M49 4 Q59 3 63 11 L57 33 L74 28 Q86 30 77 35 L56 40 L52 55 L68 50 Q75 49 76 55 L51 61 L47 80
    C65 77 82 74 92 76 L105 82 Q89 80 65 84 Q87 80 111 84 Q70 80 15 94 L4 88 L38 81 L42 63 Q28 68 24 62 L43 57 L47 41 L26 45 L23 42 Q16 53 4 58 Q22 35 23 20 Q30 20 33 28 L25 40 L48 35 Q53 11 49 4Z`,
  '，': 'M17 61 L19 68 L24 70 L18 72 L15 82 L14 73 L8 71 L15 69Z',
  '。': 'M27 74 L29 81 L36 83 L29 85 L26 94 L25 85 L18 83 L25 81Z',
};

export function Brush({ char, index }: { char: string; index: number }) {
  const id = useId();
  return <i className="emw-brush" data-mark={char} style={{ '--ink-order': index } as CSSProperties}>
    {char}<svg aria-hidden="true" viewBox="0 0 100 100">
      <defs><linearGradient id={id} x2=".26" y2="1">
        <stop stopColor="var(--emw-paper)" stopOpacity={index < 4 ? .94 : .74} />
        <stop offset=".46" stopColor="currentColor" /><stop offset="1" stopColor={index < 4 ? 'currentColor' : 'var(--emw-blast)'} />
      </linearGradient></defs>
      <path fillRule="evenodd" d={ink[char]} fill={`url(#${id})`} />
      <path className="emw-brush-shine" fill="var(--emw-paper)" fillRule="evenodd" d={ink[char]} />
    </svg>
  </i>;
}
export function Inscription() {
  return <h1 data-tour-id="emergence-hero-title" className="emw-inscription" aria-label="一念起，万象生。">
    {['一念起，', '万象生。'].map((line, row) => <span key={line}>
      {[...line].map((char, index) => <Brush char={char} key={char} index={4 * row + index} />)}
    </span>)}
  </h1>;
}
