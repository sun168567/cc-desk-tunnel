import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { CopyButton } from './copy.tsx';
import { useReveals, type FindParts } from './ConversationFind.tsx';
import { useT } from './i18n.ts';
import type { DiffRow } from './lineDiff.ts';
import { insideOf } from './paths.ts';
import { inputFind, inputParts, isShort, seen, timeSpan, type InputPart } from './toolInput.ts';
import { useLineDiff } from './useLineDiff.ts';

// Text as it is, but for what could not be seen in it: a sign drawn over that says it (see `seen`), while the
// characters stay for a copy and a find.
function Plain({ text }: { text: string }) {
  return seen(text).map((piece, index) =>
    piece.sign ? (
      <span key={index} className="hidden-sign" data-sign={piece.sign}>
        {piece.text}
      </span>
    ) : (
      <Fragment key={index}>{piece.text}</Fragment>
    ),
  );
}

function Words({ row }: { row: DiffRow }) {
  let at = 0;
  const words: ReactNode[] = [];
  for (const [from, to] of row.marks) {
    words.push(<Plain key={at} text={row.text.slice(at, from)} />);
    words.push(
      <mark key={`m${from}`}>
        <Plain text={row.text.slice(from, to)} />
      </mark>,
    );
    at = to;
  }
  return (
    <>
      {words}
      <Plain text={row.text.slice(at)} />
    </>
  );
}

const wholeLines = (text: string, kind: DiffRow['kind']): DiffRow[] =>
  (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((line) => ({ kind, text: line, marks: [] }));

function Edit({ before, after }: { before: string; after: string }) {
  const compare = useLineDiff(true);
  // The comparison comes a moment later, and not at all when the service was upgraded under an open page or the
  // connection is gone. What is being allowed is in view all the same: all of the old text out, all of the new in.
  const rows = compare
    ? compare.diffRows(before, after)
    : [...wholeLines(before, 'removed'), ...wholeLines(after, 'added')];
  // Where only one of the two ends its last line, that end is what is taken out or put in.
  const uneven = !!before && !!after && before.endsWith('\n') !== after.endsWith('\n');
  const side = before.endsWith('\n') ? 'removed' : 'added';
  const last = uneven ? rows.findLastIndex((row) => row.kind === side) : -1;
  return (
    <pre>
      {rows.map((row, index) => (
        <span key={index} className={`diff-line ${row.kind}`}>
          <Words row={row} />
          {index === last && <span className="hidden-sign" data-sign="\n" />}
        </span>
      ))}
    </pre>
  );
}

const Fields = ({ parts }: { parts: InputPart[] }) => (
  <div className="tool-fields">
    {parts.map((part, index) => (
      <Part key={index} part={part} />
    ))}
  </div>
);

function Part({ part, root }: { part: InputPart; root?: string }) {
  const t = useT();
  if (part.kind === 'described') return null;
  if (part.kind === 'edit')
    return (
      <div className="tool-edit">
        <Edit before={part.before} after={part.after} />
        {part.set && <Fields parts={part.set} />}
      </div>
    );
  if (part.kind === 'path')
    return (
      <p className="tool-path" title={part.text}>
        <Plain text={insideOf(part.text, root) ?? part.text} />
      </p>
    );
  if (part.kind === 'timeout') {
    const { unit, count } = timeSpan(part.ms);
    return <span data-search-ignore>{t(`session:tool.timeout.${unit}`, { count })}</span>;
  }
  if (part.kind === 'background')
    return <span data-search-ignore>{t('session:tool.inBackground')}</span>;
  if (part.kind === 'replaceAll')
    return <span data-search-ignore>{t('session:tool.replaceAll')}</span>;
  if (part.kind === 'field')
    return (
      <div className="tool-field">
        <span className="tool-field-name">{part.name}</span>
        <pre>
          <Plain text={part.text} />
        </pre>
      </div>
    );
  return (
    <pre>
      <Plain text={part.text} />
    </pre>
  );
}

// How tall a text may be that is only looked up: eleven lines and a part of one, with the calls around it in view.
const LOOKED_UP = 200;
// One to be decided on takes what the window leaves once its heading and its answer are in view with it. Under the
// card stand the margins of its group and of the page, 54 px, and 10 px more keep it off the edge.
const UNDER_CARD = 64;
const LEAST = 120;
// The button that opens the rest: as much as this over the height is shown rather than hidden behind it.
const MORE = 30;

// The beginning of a text, and how many lines are left out of view behind a button. It does not scroll by itself:
// within a conversation that does, it would catch the wheel, and hide how much there is.
export function Clipped({
  find,
  fill = false,
  children,
}: {
  // What is in it, for a find to open it.
  find: FindParts;
  fill?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [chosen, setChosen] = useState(false);
  const found = useReveals(find);
  const whole = chosen || found;
  const [cut, setCut] = useState<{ height: number; lines: number } | null>(null);
  useLayoutEffect(() => {
    const element = box.current!;
    const view = element.closest('.conversation');
    const measure = () => {
      let height = LOOKED_UP;
      const card = fill && element.closest<HTMLElement>('.tool');
      if (card && view) {
        const more = element.nextElementSibling as HTMLElement | null;
        const beside = card.offsetHeight - element.offsetHeight - (more?.offsetHeight ?? 0);
        height = Math.max(LEAST, view.clientHeight - beside - UNDER_CARD - MORE);
      }
      const line = parseFloat(getComputedStyle(element.querySelector('pre') ?? element).lineHeight);
      const over = element.scrollHeight - height;
      const next = over > MORE ? { height, lines: Math.ceil(over / line) } : null;
      setCut((now) => (now?.height === next?.height && now?.lines === next?.lines ? now : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (view) observer.observe(view);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [children, fill]);
  const clipped = !!cut && !whole;
  return (
    <>
      <div
        ref={box}
        className={`clipped-text${clipped ? ' clipped' : ''}`}
        style={clipped ? { maxHeight: cut.height } : undefined}
        // A selection drawn on, or the browser's own find, moves what is hidden into view: then it is shown.
        onScroll={(event) => {
          if (!event.currentTarget.scrollTop) return;
          event.currentTarget.scrollTop = 0;
          setChosen(true);
        }}
      >
        {children}
      </div>
      <div className="clipped-more">
        {cut && !found && (
          <button
            type="button"
            aria-expanded={whole}
            onClick={(event) => {
              const button = event.currentTarget;
              setChosen(!whole);
              // The end of a long text goes from above the button: the reader stays with it.
              if (whole) requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
            }}
          >
            {whole ? t('common:collapse') : t('session:tool.more', { count: cut.lines })}
          </button>
        )}
      </div>
    </>
  );
}

export default function ToolInput({
  name,
  input,
  root,
  deciding,
}: {
  name: string;
  input: string;
  // The session's project: a path in it is told from there.
  root?: string;
  // Whether it may run is decided here now.
  deciding: boolean;
}) {
  const t = useT();
  const parts = inputParts(name, input);
  const main = parts?.find(
    (part): part is InputPart & { kind: 'command' | 'content' } =>
      part.kind === 'command' || part.kind === 'content',
  );
  const short = parts?.filter(isShort) ?? [];
  const long = parts?.filter((part) => !isShort(part) && part.kind !== 'described') ?? [];
  // What a tool of its own asks for reads like a letter, where to and about what before the text. A command or an
  // edit is itself what matters, and what else was set for it follows.
  const heading = !!parts?.every((part) => part.kind === 'field');
  const fields = short.length > 0 && <Fields parts={short} />;
  return (
    <div className="tool-input" data-search-content="toolInput">
      <span className="tool-copy">
        <CopyButton
          text={main?.text ?? input}
          label={t(
            main?.kind === 'command'
              ? 'session:tool.copyCommand'
              : main
                ? 'session:tool.copyContent'
                : 'session:tool.copyInput',
          )}
        />
      </span>
      {heading && fields}
      {(long.length > 0 || !parts) && (
        <Clipped fill={deciding} find={inputFind(parts ? long : null, input, root)}>
          {parts ? (
            long.map((part, index) => <Part key={index} part={part} root={root} />)
          ) : (
            <pre>
              <Plain text={input} />
            </pre>
          )}
        </Clipped>
      )}
      {!heading && fields}
    </div>
  );
}
