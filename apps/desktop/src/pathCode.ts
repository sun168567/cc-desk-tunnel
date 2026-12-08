import { hostPath } from '@cc-desk-tunnel/protocol';

// Claude Code refers to a file as its path in inline code, `src/app.ts:42`, as it is told to ("Reference code as
// `file_path:line_number`"), and Codex is told the same. Such code reads as a link to the file, as a Markdown link
// to it does (see links.ts, which says where it leads). What only looks like a path is left alone: a web address or
// another scheme's, words with spaces, a command line, an assignment, a package, a MIME type, a number, a version,
// or a path with an ellipsis standing for what it leaves out (`/…/users/x`). Whether there is such a file where the
// link would lead is for the conversation to find out (see `codeLink` in links.ts).

// A line, a column, or a range of lines at the end of a path: a.ts:12, a.ts:12:3, a.ts:12-20, a.ts#L12, a.ts#L12C3, a.ts#L12-L20.
const position = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-L?\d+)?)$/;
// The kinds of file a name alone, with no folder, is taken to be; not those that read as a property in code
// (console.log, process.env).
const EXTENSIONS = new Set(
  (
    'ts tsx js jsx mjs cjs mts cts json jsonc json5 md mdx markdown txt rst csv tsv ' +
    'py pyi ipynb rs go java kt kts scala swift m mm c h cc cpp cxx hpp hh cs fs vb rb php pl lua r dart ' +
    'sh bash zsh fish ps1 psm1 psd1 bat cmd ' +
    'yml yaml toml ini cfg conf xml plist html htm css scss sass less vue svelte astro ' +
    'sql prisma graphql gql proto lock gradle cmake mk make ' +
    'png jpg jpeg gif webp svg ico bmp avif pdf zip gz tgz'
  ).split(' '),
);
const MIME = /^(?:application|audio|font|image|model|multipart|text|video)\/[\w.+-]+$/i;

export function pathLike(code: string) {
  const written = code.trim();
  if (written.length < 2 || written.length > 400 || /\s|[`<>|*?"{}$;,=…]/.test(written))
    return false;
  // A path on another computer, or on the service, comes after its host as scp writes it (device-laptop:/D:/x).
  const text = hostPath(written)?.path ?? written;
  // A drive letter is one letter; any longer scheme is another kind of address.
  if (/^[a-z][a-z\d+.-]+:/i.test(text)) return false;
  if (/^[@-]/.test(text) || MIME.test(text)) return false;
  const path = text.replace(position, '');
  if (!path || /^\.+[\\/]?$/.test(path) || /(?:^|[\\/])\.{3,}(?:[\\/]|$)/.test(path)) return false;
  const parts = path.split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) ?? '';
  if (/[\\/]/.test(path)) return parts.length > 0 && !/^\d+$/.test(name);
  // A name alone: a file with a known extension, or a dotfile such as .env or .gitignore.
  const dot = name.lastIndexOf('.');
  if (dot === 0) return /^\.[\w-]+$/.test(name);
  return (
    dot > 0 && /^[\p{L}\p{N}_.-]+$/u.test(name) && EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
  );
}

type Node = { type: string; value?: string; url?: string; children?: Node[]; data?: object };
// What the link's element carries, for RichText to tell it from a link the reply wrote.
const CODE_PATH = { hProperties: { dataCodePath: true } };

// A remark plugin: inline code that is a path becomes a link to it, its code kept as the link's text.
export function remarkPathCode() {
  const walk = (node: Node) => {
    if (node.type === 'link' || node.type === 'linkReference' || !node.children) return;
    node.children = node.children.map((child) =>
      child.type === 'inlineCode' && child.value && pathLike(child.value)
        ? { type: 'link', url: child.value.trim(), children: [child], data: CODE_PATH }
        : (walk(child), child),
    );
  };
  return (tree: Node) => walk(tree);
}
