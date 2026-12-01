/**
 * Renders the model's answer: a small Markdown subset (paragraphs, bullet and
 * numbered lists, **bold**, headings) with [n] citations turned into buttons.
 * Built from React elements, never innerHTML, so model output cannot inject markup.
 */
import { Fragment, type ReactNode } from 'react';

type Props = { text: string; sourceCount: number; onCite: (n: number) => void };

export function Answer({ text, sourceCount, onCite }: Props) {
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushList = () => {
    if (!list) return;
    const items = list.items.map((it, i) => <li key={i}>{inline(it, sourceCount, onCite)}</li>);
    blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
    list = null;
  };

  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      const ordered = !!numbered;
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push((bullet ?? numbered)![1]);
      continue;
    }
    flushList();
    if (!line.trim()) continue;
    const heading = /^#{1,4}\s+(.*)$/.exec(line);
    if (heading) blocks.push(<h4 key={blocks.length}>{inline(heading[1], sourceCount, onCite)}</h4>);
    else blocks.push(<p key={blocks.length}>{inline(line, sourceCount, onCite)}</p>);
  }
  flushList();
  return <div className="answer">{blocks}</div>;
}

function inline(text: string, sourceCount: number, onCite: (n: number) => void): ReactNode[] {
  const out: ReactNode[] = [];
  // Split on **bold** and [1] / [1, 2] / [1][2] citations.
  const re = /\*\*([^*]+)\*\*|\[(\d+(?:\s*,\s*\d+)*)\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(<strong key={out.length}>{m[1]}</strong>);
    else {
      const nums = m[2].split(',').map((s) => Number(s.trim()));
      out.push(
        <Fragment key={out.length}>
          {nums.map((n) =>
            n >= 1 && n <= sourceCount ? (
              <button key={n} className="cite" onClick={() => onCite(n)} title={`Show source ${n}`}>
                {n}
              </button>
            ) : (
              <span key={n} className="cite invalid" title="The model cited a source that does not exist">
                {n}?
              </span>
            ),
          )}
        </Fragment>,
      );
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
