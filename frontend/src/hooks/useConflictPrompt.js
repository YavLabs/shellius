import { useCallback, useRef, useState } from 'react';

/**
 * One ConflictDialog for the whole Files page, driven by promises:
 *   const answer = await ask({ kind, name, dir, choices, remaining })
 *   → { decision, applyAll }
 * Asks are serialised: a second ask waits until the first is answered, so
 * two uploads finishing their checks at once never stack dialogs.
 */
export default function useConflictPrompt() {
  const [prompt, setPrompt] = useState(null);
  const resolver = useRef(null);
  const chain = useRef(Promise.resolve());

  const ask = useCallback((data) => {
    const run = () =>
      new Promise((resolve) => {
        resolver.current = resolve;
        setPrompt(data);
      });
    const p = chain.current.then(run, run);
    chain.current = p.catch(() => {});
    return p;
  }, []);

  const answer = useCallback((decision, applyAll = false) => {
    const resolve = resolver.current;
    resolver.current = null;
    setPrompt(null);
    resolve?.({ decision, applyAll });
  }, []);

  return { prompt, ask, answer };
}
