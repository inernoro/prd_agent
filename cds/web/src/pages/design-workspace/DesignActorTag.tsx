import type { DesignAuthor } from '../../../../src/shared/design-workspace';
import { designPublisherLabel } from './design-ui';

type DisplayAuthor = { label: string; kind?: string };
export type ActorKind = NonNullable<DesignAuthor['kind']>;
export const actorNames: Record<ActorKind, string> = {
  person: '人', 'design-agent': '设计智能体', 'impl-agent': '实现智能体', agent: '智能体',
};

export function actorOf(author: DisplayAuthor): ActorKind {
  if (author.kind === 'person' || author.kind === 'design-agent' || author.kind === 'impl-agent' || author.kind === 'agent') return author.kind;
  return /智能体|claude|codex|agent|授权密钥/i.test(author.label) ? 'agent' : 'person';
}

export function ActorTag({ author }: { author: DisplayAuthor }) {
  const kind = actorOf(author);
  const name = designPublisherLabel(author.label);
  const role = actorNames[kind];
  return <span className="dw-fl-who" data-kind={kind}>
    <b>{name}</b>{kind !== 'person' && !name.includes(role) && <em>{role}</em>}
  </span>;
}
