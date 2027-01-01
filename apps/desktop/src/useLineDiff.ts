import { useEffect, useState } from 'react';

// The comparison comes with the editor's own library, a seventh of the program: loaded once an edit is shown, as
// the file panel loads it for a file.
type LineDiff = typeof import('./lineDiff.ts');
let loaded: LineDiff | undefined;

export function useLineDiff(wanted: boolean) {
  const [module, setModule] = useState(loaded);
  useEffect(() => {
    if (!wanted || module) return;
    let shown = true;
    void import('./lineDiff.ts').then(
      (value) => {
        loaded = value;
        if (shown) setModule(value);
      },
      () => {},
    );
    return () => {
      shown = false;
    };
  }, [wanted, module]);
  return module;
}
